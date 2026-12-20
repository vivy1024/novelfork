/**
 * 地图面板内的地点搜索（纯函数）。
 *
 * 匹配字段与服务端全书搜索（engine/book-search.ts「地图」源）一致：名称、标签、简介；
 * 服务端那份依赖磁盘读取且只返回包含匹配，这里在已加载的地图文档上现算并排序：
 * 名称精确 > 名称前缀 > 名称包含 > 标签精确 > 标签包含 > 简介包含；
 * 同档内当前图上的地点优先，其次名称更短、文档顺序靠前。
 *
 * 纯函数：无副作用、无 Node 专有导入。
 */

import type { WorldAtlasDocument, WorldLocationNode } from "./types.js";

export type MapLocationMatchField = "name" | "tag" | "summary";

export interface MapLocationSearchResult {
  readonly locationId: string;
  readonly name: string;
  /** 落点所在图；缺省表示在「待放置」托盘。 */
  readonly mapId?: string;
  /** 所在图名或「待放置」。 */
  readonly placeLabel: string;
  /** 同名地点用父级地点名区分（无父级时退回所在图名）；不重名时缺省。 */
  readonly disambiguation?: string;
  readonly matchField: MapLocationMatchField;
  /** 命中的标签（matchField=tag 时）。 */
  readonly matchedTag?: string;
  /** 排序档位，越小越靠前（0 = 名称精确）。 */
  readonly rank: number;
}

export interface SearchMapLocationsOptions {
  /** 当前图：同档内优先。 */
  readonly currentMapId?: string;
  /** 结果条数上限，默认 20。 */
  readonly limit?: number;
}

export const TRAY_PLACE_LABEL = "待放置";

/** 比较键：去首尾空白、全半角统一、小写。 */
export function normalizeSearchText(text: string): string {
  return text.normalize("NFKC").trim().toLowerCase();
}

function rankLocation(loc: WorldLocationNode, needle: string): { rank: number; field: MapLocationMatchField; tag?: string } | null {
  const name = normalizeSearchText(loc.name);
  if (name === needle) return { rank: 0, field: "name" };
  if (name.startsWith(needle)) return { rank: 1, field: "name" };
  if (name.includes(needle)) return { rank: 2, field: "name" };
  const tags = loc.tags ?? [];
  const exactTag = tags.find((tag) => normalizeSearchText(tag) === needle);
  if (exactTag) return { rank: 3, field: "tag", tag: exactTag };
  const partialTag = tags.find((tag) => normalizeSearchText(tag).includes(needle));
  if (partialTag) return { rank: 4, field: "tag", tag: partialTag };
  if (loc.summary && normalizeSearchText(loc.summary).includes(needle)) return { rank: 5, field: "summary" };
  return null;
}

export function searchMapLocations(
  doc: Pick<WorldAtlasDocument, "locations" | "maps">,
  query: string,
  options: SearchMapLocationsOptions = {},
): MapLocationSearchResult[] {
  const needle = normalizeSearchText(query);
  if (!needle) return [];
  const limit = Math.max(1, Math.trunc(options.limit ?? 20));
  const mapName = new Map(doc.maps.map((map) => [map.id, map.name]));
  const byId = new Map(doc.locations.map((loc) => [loc.id, loc]));

  const hits: Array<{ loc: WorldLocationNode; index: number; rank: number; field: MapLocationMatchField; tag?: string }> = [];
  doc.locations.forEach((loc, index) => {
    const ranked = rankLocation(loc, needle);
    if (ranked) hits.push({ loc, index, ...ranked });
  });

  const onCurrent = (loc: WorldLocationNode) => (options.currentMapId && loc.placement?.mapId === options.currentMapId ? 0 : 1);
  hits.sort((a, b) =>
    a.rank - b.rank
    || onCurrent(a.loc) - onCurrent(b.loc)
    || a.loc.name.length - b.loc.name.length
    || a.index - b.index);

  // 同名判定看全文档（不只是本次命中），避免两个同名地点只命中一个时仍无从区分。
  const nameCount = new Map<string, number>();
  for (const loc of doc.locations) {
    const key = normalizeSearchText(loc.name);
    nameCount.set(key, (nameCount.get(key) ?? 0) + 1);
  }

  return hits.slice(0, limit).map(({ loc, rank, field, tag }) => {
    const mapId = loc.placement?.mapId;
    const placeLabel = mapId ? mapName.get(mapId) ?? mapId : TRAY_PLACE_LABEL;
    const duplicated = (nameCount.get(normalizeSearchText(loc.name)) ?? 0) > 1;
    const parentName = loc.parentLocationId ? byId.get(loc.parentLocationId)?.name : undefined;
    return {
      locationId: loc.id,
      name: loc.name,
      ...(mapId ? { mapId } : {}),
      placeLabel,
      ...(duplicated ? { disambiguation: parentName ?? placeLabel } : {}),
      matchField: field,
      ...(tag ? { matchedTag: tag } : {}),
      rank,
    };
  });
}
