/**
 * 「本章变化」：比较相邻两章的世界投影，得出新增 / 移动 / 消失的地点与路线，以及角色走位。
 *
 * - 结构对齐画布协作的 `CanvasChangeSet`（created / changed / removed），前端可直接转成画布高亮；
 * - 地点「移动」= placement（所在图或坐标）变化；改名、改简介不算移动；
 * - 路线按 `edgeVisibleAt` 的章节有效区间出现或消失；端点、地形（含因客观情报变为封锁）或方向变化算「变更」；
 * - 角色位置取各自截至该章的最新锚点，最新锚点所在地点不同即记一次走位；第一次出现记为「入场」（无起点）。
 *
 * 纯函数：无副作用、无 Node 专有导入，前端与服务端共用。
 */

import { diffById, stableStringify } from "../canvas-collab/change-set.js";
import type { CanvasChangeSet } from "../canvas-collab/types.js";
import { edgeVisibleAt } from "./spatial-query.js";
import type { WorldMapDocument, WorldRouteEdge } from "./types.js";
import type { ProjectedCharacterLocation } from "./world-projection.js";

/** 比较所需的最小投影形状（`WorldProjectionResult` / `WorldSnapshot` 均满足）。 */
export interface ChapterProjectionLike {
  readonly asOfChapter?: number;
  readonly map: Pick<WorldMapDocument, "locations" | "edges">;
  readonly characterPositions?: readonly ProjectedCharacterLocation[];
  readonly characterTracks?: Readonly<Record<string, readonly ProjectedCharacterLocation[]>>;
}

export interface ChapterCharacterMove {
  readonly characterName: string;
  /** 上一章末的最新锚点地点；缺省表示此前没有任何位置记录（入场）。 */
  readonly fromLocationId?: string;
  readonly fromLocationName?: string;
  readonly toLocationId: string;
  readonly toLocationName: string;
  /** 新锚点所在章。 */
  readonly chapterNumber: number;
  /** 新锚点已待复核（结算失效）：只是「上次记录」，不能断言仍在此地。 */
  readonly stale?: boolean;
}

export interface ChapterChanges {
  /** 比较起点章；null 表示与空图比较（第 1 章）。 */
  readonly fromChapter: number | null;
  readonly toChapter: number | null;
  readonly locations: CanvasChangeSet;
  readonly routes: CanvasChangeSet;
  readonly characterMoves: readonly ChapterCharacterMove[];
}

export interface ChapterChangesSummary {
  /** 新增地点 + 新出现路线。 */
  readonly added: number;
  /** 移动的地点 + 变更的路线。 */
  readonly moved: number;
  /** 消失的地点 + 失效的路线。 */
  readonly removed: number;
  readonly characterMoves: number;
  readonly total: number;
}

const EMPTY_MAP: Pick<WorldMapDocument, "locations" | "edges"> = { locations: [], edges: [] };

function placementKey(placement: WorldMapDocument["locations"][number]["placement"]): string {
  return placement ? stableStringify(placement) : "tray";
}

function routeKey(edge: WorldRouteEdge): string {
  return stableStringify({
    from: edge.fromLocationId,
    to: edge.toLocationId,
    terrain: edge.terrain,
    bidirectional: edge.bidirectional,
  });
}

function visibleEdges(projection: ChapterProjectionLike | null): WorldRouteEdge[] {
  if (!projection) return [];
  return projection.map.edges.filter((edge) => edgeVisibleAt(edge, projection.asOfChapter));
}

/** 每个角色截至投影章的最新锚点（按章号取最大，同章取轨迹中靠后的一条）。 */
export function latestCharacterAnchors(projection: ChapterProjectionLike | null): Map<string, ProjectedCharacterLocation> {
  const result = new Map<string, ProjectedCharacterLocation>();
  if (!projection) return result;
  const limit = projection.asOfChapter;
  const consider = (point: ProjectedCharacterLocation) => {
    if (limit !== undefined && point.chapterNumber > limit) return;
    const current = result.get(point.characterName);
    if (!current || point.chapterNumber >= current.chapterNumber) result.set(point.characterName, point);
  };
  const tracks = projection.characterTracks ? Object.values(projection.characterTracks) : [];
  if (tracks.length > 0) {
    for (const track of tracks) for (const point of track) consider(point);
  }
  // 轨迹缺失或被裁剪时，用最新位置补齐（同章同角色以轨迹为准）。
  for (const point of projection.characterPositions ?? []) {
    if (!result.has(point.characterName)) consider(point);
  }
  return result;
}

/**
 * 比较前后两章的投影。`prev` 为 null 时与空图比较（第 1 章：截至本章已存在的一切都算新增）。
 */
export function compareChapterProjections(
  prev: ChapterProjectionLike | null,
  next: ChapterProjectionLike | null,
): ChapterChanges {
  const prevMap = prev?.map ?? EMPTY_MAP;
  const nextMap = next?.map ?? EMPTY_MAP;

  const locations = diffById(
    prevMap.locations,
    nextMap.locations,
    (loc) => loc.id,
    (a, b) => placementKey(a.placement) === placementKey(b.placement),
  );
  const routes = diffById(visibleEdges(prev), visibleEdges(next), (edge) => edge.id, (a, b) => routeKey(a) === routeKey(b));

  const before = latestCharacterAnchors(prev);
  const after = latestCharacterAnchors(next);
  const characterMoves: ChapterCharacterMove[] = [];
  for (const name of [...after.keys()].sort((a, b) => a.localeCompare(b, "zh-Hans-CN"))) {
    const to = after.get(name)!;
    const from = before.get(name);
    if (from && from.locationId === to.locationId) continue;
    characterMoves.push({
      characterName: name,
      ...(from ? { fromLocationId: from.locationId, fromLocationName: from.locationName } : {}),
      toLocationId: to.locationId,
      toLocationName: to.locationName,
      chapterNumber: to.chapterNumber,
      ...(to.staleSinceChapter !== undefined ? { stale: true } : {}),
    });
  }

  return {
    fromChapter: prev?.asOfChapter ?? null,
    toChapter: next?.asOfChapter ?? null,
    locations,
    routes,
    characterMoves,
  };
}

export function summarizeChapterChanges(changes: ChapterChanges): ChapterChangesSummary {
  const added = changes.locations.created.length + changes.routes.created.length;
  const moved = changes.locations.changed.length + changes.routes.changed.length;
  const removed = changes.locations.removed.length + changes.routes.removed.length;
  const characterMoves = changes.characterMoves.length;
  return { added, moved, removed, characterMoves, total: added + moved + removed + characterMoves };
}
