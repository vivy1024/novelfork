/**
 * Unified jingwei.read handler — routes to existing handlers based on scope parameter.
 */
import { getStorageDatabase } from "@vivy1024/novelfork-core";
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import { disclosureAtChapter, rumoredLineOf } from "../engine/jingwei/context/visibility-filter.js";
import { describeDefaultReadChapter, resolveDefaultReadChapter } from "../engine/jingwei/context/default-read-chapter.js";
import {
  buildLocationBreadcrumb,
  detectSpatialContinuityIssues,
  findShortestPath,
  queryRegionAndFactionContext,
} from "../engine/world-map/spatial-query.js";
import { loadWorldMap } from "../engine/world-map/store.js";
import { resolveWorldProjection } from "../engine/world-map/world-projection.js";
import {
  getChildMaps,
  getLocationsOnMap,
  getMapNodeById,
  getStackSiblingMaps,
  getTrayLocations,
  MAP_KIND_LABELS,
  SCALE_TIER_LABELS,
  TRAVEL_MODE_LABELS,
  TERRAIN_LABELS,
  type MapNode,
  type TravelMode,
  type WorldMapDocument,
} from "../engine/world-map/types.js";
import {
  handleJingweiReadBrief,
  handleJingweiReadCategory,
  handleJingweiSearch,
  type JingweiReadBriefInput,
  type JingweiReadBriefResponse,
  type JingweiReadCategoryInput,
  type JingweiReadCategoryResponse,
  type JingweiSearchInput,
  type JingweiSearchResponse,
} from "./jingwei-read.js";

export interface JingweiReadInput {
  bookId: string;
  scope?: "brief" | "category" | "search" | "entry" | "history" | "spatial";
  category?: string;
  query?: string;
  categories?: string[];
  includeUnconfirmed?: boolean;
  entryId?: string;
  entryIds?: string[];
  chapterNumber?: number;
  sceneText?: string;
  chapterIntent?: string;
  tokenBudget?: number;
  detailLevel?: "summary" | "normal" | "full";
  page?: number;
  limit?: number;
  offset?: number;
  storage?: StorageDatabase;
  /** 可信宿主注入的书籍目录；scope=spatial 时据此读取世界地图。 */
  bookRoot?: string;
  /** scope=spatial：动作（默认 overview）。 */
  spatialAction?: "overview" | "tree" | "path" | "location" | "audit" | "read_scope";
  /** scope=spatial action=read_scope：地图 ID、"root" 或父地点 ID。 */
  scopeLocationId?: string;
  /** scope=spatial action=read_scope：目标地图 ID（优先于 scopeLocationId）。 */
  mapId?: string;
  /** scope=spatial action=path：起点地点名或 ID。 */
  fromLocation?: string;
  /** scope=spatial action=path：终点地点名或 ID。 */
  toLocation?: string;
  /** scope=spatial action=location：目标地点名或 ID。 */
  location?: string;
  /** scope=spatial action=audit：可选限定角色名。 */
  characterName?: string;
  /** scope=spatial action=path：出行方式（horse/carriage→骑行档，boat→舟车水路档，ship→飞船/舰船档）。 */
  travelMode?: "walk" | "horse" | "carriage" | "boat" | "ship" | "flight" | "portal";
}

export type JingweiReadEntryResponse =
  | {
      ok: true;
      summary: string;
      data: {
        bookId: string;
        entries: Array<{
          entryId: string;
          title: string;
          category: string;
          layer: string;
          status: string;
          version: number;
          disclosureState?: "rumored";
          contentMd: string;
          summaryMd: string | null;
          fields: Record<string, unknown>;
          aliases: string[];
          tags: string[];
          relatedEntryIds: string[];
          updatedAt: string;
        }>;
        missingEntryIds: string[];
        withheldEntryIds?: string[];
      };
    }
  | { ok: false; summary: string; error: string };

export type JingweiReadHistoryResponse =
  | {
      ok: true;
      summary: string;
      data: {
        bookId: string;
        entryId: string;
        title: string;
        currentVersion: number;
        total: number;
        returned: number;
        offset: number;
        hasMore: boolean;
        nextOffset: number | null;
        revisions: Array<{
          revisionId: string;
          reason: string | null;
          changedBy: string | null;
          category: string | null;
          layer: string | null;
          createdAt: string;
          preview: string;
        }>;
      };
    }
  | { ok: false; summary: string; error: string };

export type JingweiReadResult =
  | JingweiReadBriefResponse
  | JingweiReadCategoryResponse
  | JingweiSearchResponse
  | JingweiReadEntryResponse
  | JingweiReadHistoryResponse
  | JingweiReadSpatialResponse;

export interface SpatialMapTreeNodeSummary {
  readonly mapId: string;
  readonly name: string;
  readonly scaleTier: string;
  readonly scaleTierLabel: string;
  readonly kind: string;
  readonly kindLabel: string;
  readonly parentMapId: string | null;
  readonly representsLocationId: string | null;
  readonly representsLocationName: string | null;
  readonly breadcrumb: readonly string[];
  readonly stack: {
    readonly order: number;
    readonly layerKind: string;
    readonly label: string;
    readonly sealed?: boolean;
  } | null;
  readonly stackSiblingCount: number;
  readonly placedLocationCount: number;
  readonly trayLocationCount: number;
  readonly versionCount: number;
  readonly activeVersionId: string | null;
  readonly stages: ReadonlyArray<{
    readonly stageId: string;
    readonly name: string;
    readonly status: "candidate" | "confirmed";
    readonly role: "main" | "hub" | "petal";
    readonly chapterRange: { readonly from: number; readonly to?: number };
  }>;
  readonly children: readonly SpatialMapTreeNodeSummary[];
}

export type JingweiReadSpatialResponse =
  | {
      ok: true;
      summary: string;
      data: {
        action: "overview" | "tree" | "path" | "location" | "audit" | "read_scope";
        empty?: boolean;
        untrusted?: boolean;
        revision?: string | null;
        scope?: Record<string, unknown>;
        tree?: {
          rootMapId: string;
          mapCount: number;
          archivedMapCount: number;
          totalTrayLocations: number;
          trayLocations: Array<{
            locationId: string;
            name: string;
            kind: string;
            parentLocationId: string | null;
            breadcrumb: readonly string[];
          }>;
          nodes: readonly SpatialMapTreeNodeSummary[];
          roots: readonly SpatialMapTreeNodeSummary[];
        };
        overview?: {
          regionCount: number;
          locationCount: number;
          edgeCount: number;
          factionCount: number;
          characterPinCount: number;
          distanceUnit: string;
          travelSpeeds: Record<string, number>;
          issueCount: number;
          issuePreview: Array<{ characterName: string; detail: string }>;
          /** v2：地图树规模（当前在用图张数）。 */
          mapCount?: number;
          /** v2：已归档（重建/删除撤销快照）图张数。 */
          archivedMapCount?: number;
          /** v2：待放置托盘里的地点数。 */
          trayLocationCount?: number;
          /** v2：根图 id。 */
          rootMapId?: string;
          /** v2：文档结构版本（当前恒为 2）。 */
          schemaVersion?: number;
          /** v2：航程与舞台卡数量。 */
          voyageCount?: number;
          stageCount?: number;
          /** v2：每张图的概要（目录树）。 */
          maps?: Array<{
            mapId: string;
            name: string;
            scaleTier: string;
            kind: string;
            parentMapId: string | null;
            representsLocationId: string | null;
            breadcrumb: readonly string[];
            placedCount: number;
          }>;
        };
        path?: {
          from: { locationId: string; name: string; mapId: string | null; breadcrumb: readonly string[] };
          to: { locationId: string; name: string; mapId: string | null; breadcrumb: readonly string[] };
          mode: string;
          modeLabel: string;
          reachable: boolean;
          totalDistance: number;
          /** 可达时为总耗时（小时）；不可达为 null（绝不输出 Infinity）。 */
          totalHours: number | null;
          formattedDuration: string;
          routePath: Array<{ locationId: string; name: string; mapId: string | null; breadcrumb: readonly string[] }>;
          legs: Array<{
            edgeId: string;
            from: string;
            to: string;
            terrain: string;
            terrainLabel: string;
            distance: number;
            hours: number;
          }>;
          blockedNotes: string[];
        };
        location?: unknown;
        audit?: {
          characterName?: string;
          checkedCharacters: string[];
          checkedPairs: number;
          issueCount: number;
          issues: Array<{
            kind: string;
            characterName: string;
            fromChapter: number;
            toChapter: number;
            fromLocationName: string;
            toLocationName: string;
            fromMapId: string | null;
            toMapId: string | null;
            fromBreadcrumb: readonly string[];
            toBreadcrumb: readonly string[];
            detail: string;
          }>;
        };
      };
    }
  | { ok: false; summary: string; error: string };

/** travelMode 工具参数 → 地图引擎出行档：horse/carriage 归骑行，boat 归舟车水路，ship 归舰船/飞船（无 ship 航速时回落 boat）。 */
function resolveTravelMode(mode: string | undefined, map?: WorldMapDocument): TravelMode {
  switch (mode) {
    case "flight": return "flight";
    case "horse":
    case "carriage": return "ride";
    case "boat": return "boat";
    case "ship":
      return typeof map?.scale.travelSpeeds.ship === "number" ? "ship" : "boat";
    case "portal": return "flight"; // 传送阵语义在路线 terrain 上；出行档按最快的飞行兜底
    default: return "walk";
  }
}

const TOOL_TRAVEL_MODE_LABELS: Readonly<Record<string, string>> = {
  walk: "步行",
  horse: "骑马",
  carriage: "乘车",
  boat: "舟车水路",
  ship: "舰船/飞船",
  flight: "御剑飞行",
  portal: "传送阵",
};

/** 构造一张地图节点的面包屑（从根图到自身；防环）。 */
function buildMapNodeBreadcrumb(map: WorldMapDocument, mapId: string): string[] {
  const byId = new Map(map.maps.map((m) => [m.id, m]));
  const chain: string[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined = mapId;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const node = byId.get(cursor);
    if (!node) break;
    chain.push(node.stack ? `${node.name}（${node.stack.label}）` : node.name);
    cursor = node.parentMapId;
  }
  return chain.reverse();
}

/** 计算归属某张图（代表地点 = loc.parentLocationId）但在待放置托盘里的地点数。 */
function countTrayLocationsForMap(map: WorldMapDocument, node: MapNode): number {
  const repId = node.representsLocationId ?? undefined;
  return map.locations.filter((loc) =>
    !loc.placement
    && (loc.parentLocationId ?? undefined) === repId
    && (repId !== undefined || node.id === map.rootMapId)).length;
}

function buildSpatialMapTreeSummary(map: WorldMapDocument, node: MapNode, visited = new Set<string>()): SpatialMapTreeNodeSummary {
  visited.add(node.id);
  const representsLoc = node.representsLocationId
    ? map.locations.find((loc) => loc.id === node.representsLocationId)
    : undefined;
  const siblings = getStackSiblingMaps(map, node.id);
  const stages = map.stages
    .filter((stage) => stage.mapIds.includes(node.id))
    .map((stage) => ({
      stageId: stage.id,
      name: stage.name,
      status: stage.status,
      role: stage.role,
      chapterRange: {
        from: stage.chapterRange.from,
        ...(stage.chapterRange.to !== undefined ? { to: stage.chapterRange.to } : {}),
      },
    }));
  const children = getChildMaps(map, node.id)
    .filter((child) => !visited.has(child.id))
    .map((child) => buildSpatialMapTreeSummary(map, child, visited));

  return {
    mapId: node.id,
    name: node.name,
    scaleTier: node.scaleTier,
    scaleTierLabel: SCALE_TIER_LABELS[node.scaleTier] ?? node.scaleTier,
    kind: node.kind,
    kindLabel: MAP_KIND_LABELS[node.kind] ?? node.kind,
    parentMapId: node.parentMapId ?? null,
    representsLocationId: node.representsLocationId ?? null,
    representsLocationName: representsLoc?.name ?? null,
    breadcrumb: buildMapNodeBreadcrumb(map, node.id),
    stack: node.stack
      ? {
          order: node.stack.order,
          layerKind: node.stack.layerKind,
          label: node.stack.label,
          ...(node.stack.sealed !== undefined ? { sealed: node.stack.sealed } : {}),
        }
      : null,
    stackSiblingCount: siblings.length,
    placedLocationCount: getLocationsOnMap(map, node.id).length,
    trayLocationCount: countTrayLocationsForMap(map, node),
    versionCount: node.versions.length,
    activeVersionId: node.activeVersionId ?? null,
    stages,
    children,
  };
}

/**
 * 按 ID 或中文地名解析地点：精确（id/名称）优先，其次唯一包含匹配。
 * 多个包含匹配返回 ambiguous，调用方如实告知模型换个更准确的名称。
 */
function resolveLocationRef(
  map: WorldMapDocument,
  ref: string,
): { status: "found"; locationId: string; name: string } | { status: "missing" } | { status: "ambiguous"; candidates: string[] } {
  const needle = ref.trim();
  if (!needle) return { status: "missing" };
  const exact = map.locations.find((loc) => loc.id === needle || loc.name === needle);
  if (exact) return { status: "found", locationId: exact.id, name: exact.name };
  const contained = [...new Map(
    map.locations.filter((loc) => needle.includes(loc.name) || loc.name.includes(needle)).map((loc) => [loc.id, loc]),
  ).values()];
  if (contained.length === 1) return { status: "found", locationId: contained[0]!.id, name: contained[0]!.name };
  if (contained.length > 1) return { status: "ambiguous", candidates: contained.map((loc) => loc.name).slice(0, 8) };
  return { status: "missing" };
}

function spatialFailure(summary: string, error: string): JingweiReadSpatialResponse {
  return { ok: false, summary, error };
}

/** scope=spatial：世界地图寻路、地点势力上下文与空间连续性体检（只读）。 */
async function handleSpatialRead(input: JingweiReadInput): Promise<JingweiReadSpatialResponse> {
  const action = input.spatialAction ?? "overview";
  const bookRoot = input.bookRoot?.trim();
  if (!bookRoot) {
    // 没有可信书籍目录时无法定位地图文件；这是宿主绑定问题，不是模型错误，故 ok:true 空态说明。
    return {
      ok: true,
      summary: "本次调用没有携带可信的书籍目录，读不到世界地图。请在已绑定书籍的叙述者会话里重试；世界地图数据来自每书的 story/world-map.json。",
      data: { action, empty: true },
    };
  }

  let loaded;
  try {
    loaded = await loadWorldMap(bookRoot);
  } catch (error) {
    return spatialFailure(
      `世界地图文件损坏，无法读取：${error instanceof Error ? error.message : String(error)}。可从 story/.history/world-map/ 历史快照恢复。`,
      "world-map-corrupted",
    );
  }
  if (loaded.revision === null || (action !== "tree" && loaded.map.locations.length === 0)) {
    return {
      ok: true,
      summary: "本书还没有世界地图（或地图上没有任何地点）。先在写作台「世界地图」画布创建地点与路线，或从经纬 locations 分类同步入图后再用 spatial 查询；写前校验与章后自愈会自动使用它。",
      data: { action, empty: true },
    };
  }
  // 三源合流投影：有 storage + bookId 时，overview/location/audit/path 全部吃到
  // 经纬实时改名、叙事记忆角色位置流、故事日历瞬移判定与势力动态外交；投影失败静默回退磁盘地图。
  let map = loaded.map;
  let projectionResult: Awaited<ReturnType<typeof resolveWorldProjection>> | null = null;
  // 仅在宿主显式注入 storage 时走投影：不碰全局库，保证纯文件调用（含测试）行为完全不变。
  if (input.storage) {
    try {
      projectionResult = await resolveWorldProjection({
        storage: input.storage,
        bookId: input.bookId,
        map: loaded.map,
        ...(typeof input.chapterNumber === "number" ? { asOfChapter: input.chapterNumber } : {}),
      });
      map = projectionResult.map;
    } catch {
      map = loaded.map;
      projectionResult = null;
    }
  }
  const projectedContinuity = projectionResult?.continuity ?? null;

  switch (action) {
    case "overview": {
      const report = projectedContinuity ?? detectSpatialContinuityIssues(map);
      const speeds = map.scale.travelSpeeds;
      const trayCount = map.locations.filter((loc) => !loc.placement).length;
      return {
        ok: true,
        summary: `世界地图总览：${map.maps.length} 张图（${map.archivedMaps.length} 张已归档）、${map.regions.length} 个区域、${map.locations.length} 个地点（${trayCount} 个在待放置托盘）、${map.edges.length} 条路线、${map.factions.length} 个势力、${map.characterPins.length} 枚角色锚点、${map.voyages.length} 段航程、${map.stages.length} 张舞台卡；空间体检发现 ${report.issues.length} 处跨章矛盾。`,
        data: {
          action,
          overview: {
            schemaVersion: map.schemaVersion,
            rootMapId: map.rootMapId,
            mapCount: map.maps.length,
            archivedMapCount: map.archivedMaps.length,
            trayLocationCount: trayCount,
            maps: map.maps.map((node) => ({
              mapId: node.id,
              name: node.name,
              scaleTier: node.scaleTier,
              kind: node.kind,
              parentMapId: node.parentMapId ?? null,
              representsLocationId: node.representsLocationId ?? null,
              breadcrumb: buildMapNodeBreadcrumb(map, node.id),
              placedCount: getLocationsOnMap(map, node.id).length,
            })),
            voyageCount: map.voyages.length,
            stageCount: map.stages.length,
            regionCount: map.regions.length,
            locationCount: map.locations.length,
            edgeCount: map.edges.length,
            factionCount: map.factions.length,
            characterPinCount: map.characterPins.length,
            distanceUnit: map.scale.unit,
            travelSpeeds: {
              walk: speeds.walk,
              ride: speeds.ride,
              flight: speeds.flight,
              boat: speeds.boat,
              ...(typeof speeds.ship === "number" ? { ship: speeds.ship } : {}),
            },
            issueCount: report.issues.length,
            issuePreview: report.issues.slice(0, 5).map((issue) => ({
              characterName: issue.characterName,
              detail: issue.detail,
            })),
          },
        },
      };
    }

    case "tree": {
      const mapIds = new Set(map.maps.map((n) => n.id));
      const rootNodes = map.maps.filter((n) => !n.parentMapId || !mapIds.has(n.parentMapId));
      // 保证 rootMapId 排第一，便于叙述者一眼抓住顶层入口
      rootNodes.sort((a, b) => (a.id === map.rootMapId ? -1 : b.id === map.rootMapId ? 1 : a.name.localeCompare(b.name, "zh-Hans-CN")));
      const visited = new Set<string>();
      const roots = rootNodes.map((root) => buildSpatialMapTreeSummary(map, root, visited));
      // 若有孤立环，补进根列表，绝不静默丢失节点
      for (const node of map.maps) {
        if (!visited.has(node.id)) {
          roots.push(buildSpatialMapTreeSummary(map, node, visited));
        }
      }
      const flatNodes = map.maps.map((node) => buildSpatialMapTreeSummary(map, node, new Set<string>()));
      const trayLocations = map.locations
        .filter((loc) => !loc.placement)
        .map((loc) => ({
          locationId: loc.id,
          name: loc.name,
          kind: loc.kind,
          parentLocationId: loc.parentLocationId ?? null,
          breadcrumb: buildLocationBreadcrumb(map, loc.id),
        }));
      const lines = flatNodes.map((n) => {
        const stackTag = n.stack ? `［叠层：${n.stack.label}］` : "";
        const stageTag = n.stages.length > 0 ? `，舞台：${n.stages.map((s) => s.name).join("、")}` : "";
        return `${n.breadcrumb.join(" › ")}${stackTag}（${n.scaleTierLabel}/${n.kindLabel}，已落位 ${n.placedLocationCount}，托盘 ${n.trayLocationCount}${stageTag}）`;
      });
      return {
        ok: true,
        summary: `分层地图树：共 ${map.maps.length} 张图（已归档 ${map.archivedMaps.length} 张），待放置托盘 ${trayLocations.length} 个地点。\n${lines.slice(0, 20).join("\n")}`,
        data: {
          action,
          revision: loaded.revision,
          tree: {
            rootMapId: map.rootMapId,
            mapCount: map.maps.length,
            archivedMapCount: map.archivedMaps.length,
            totalTrayLocations: trayLocations.length,
            trayLocations,
            nodes: flatNodes,
            roots,
          },
        },
      };
    }

    case "path": {
      const fromRef = input.fromLocation?.trim() ?? "";
      const toRef = input.toLocation?.trim() ?? "";
      if (!fromRef || !toRef) {
        return spatialFailure("action=path 需要同时提供 fromLocation 与 toLocation（地点名或 ID）。", "missing-path-endpoints");
      }
      const from = resolveLocationRef(map, fromRef);
      const to = resolveLocationRef(map, toRef);
      for (const [label, resolved] of [["起点", from], ["终点", to]] as const) {
        if (resolved.status === "ambiguous") {
          return spatialFailure(
            `${label}「${label === "起点" ? fromRef : toRef}」匹配到多个地点：${resolved.candidates.join("、")}。请改用更完整的名称或地点 ID。`,
            "location-ambiguous",
          );
        }
        if (resolved.status === "missing") {
          return spatialFailure(
            `${label}「${label === "起点" ? fromRef : toRef}」在世界地图上找不到。可用 action=location 或 overview 先核对现有地点名。`,
            "location-not-found",
          );
        }
      }
      const mode = resolveTravelMode(input.travelMode);
      const modeLabel = TOOL_TRAVEL_MODE_LABELS[input.travelMode ?? "walk"] ?? TRAVEL_MODE_LABELS[mode];
      const result = findShortestPath(map, {
        fromLocationId: (from as { locationId: string }).locationId,
        toLocationId: (to as { locationId: string }).locationId,
        mode,
        ...(typeof input.chapterNumber === "number" ? { asOfChapter: input.chapterNumber } : {}),
      });
      const summary = result.reachable
        ? `「${result.path[0]?.name ?? fromRef}」→「${result.path.at(-1)?.name ?? toRef}」（${modeLabel}）：途经 ${result.path.length} 地，总距离约 ${Math.round(result.totalDistance)} ${map.scale.unit === "km" ? "公里" : map.scale.unit}，耗时约 ${result.formattedDuration}。`
        : `「${fromRef}」→「${toRef}」当前无可通行路线：${result.blockedNotes.join(" ") || "两地之间没有连通路线。"}`;
      const fromId = (from as { locationId: string }).locationId;
      const toId = (to as { locationId: string }).locationId;
      const locById = new Map(map.locations.map((loc) => [loc.id, loc]));
      const fromNode = locById.get(fromId);
      const toNode = locById.get(toId);
      return {
        ok: true,
        summary,
        data: {
          action,
          path: {
            from: {
              locationId: fromId,
              name: (from as { name: string }).name,
              mapId: fromNode?.placement?.mapId ?? null,
              breadcrumb: buildLocationBreadcrumb(map, fromId),
            },
            to: {
              locationId: toId,
              name: (to as { name: string }).name,
              mapId: toNode?.placement?.mapId ?? null,
              breadcrumb: buildLocationBreadcrumb(map, toId),
            },
            mode: input.travelMode ?? "walk",
            modeLabel,
            reachable: result.reachable,
            totalDistance: result.totalDistance,
            totalHours: result.totalHours,
            formattedDuration: result.formattedDuration,
            routePath: result.path.map((stop) => ({
              locationId: stop.locationId,
              name: stop.name,
              mapId: locById.get(stop.locationId)?.placement?.mapId ?? null,
              breadcrumb: buildLocationBreadcrumb(map, stop.locationId),
            })),
            legs: result.legs.map((leg) => ({
              edgeId: leg.edgeId,
              from: leg.from,
              to: leg.to,
              terrain: leg.terrain,
              terrainLabel: TERRAIN_LABELS[leg.terrain as keyof typeof TERRAIN_LABELS] ?? leg.terrain,
              distance: leg.distance,
              hours: leg.hours,
            })),
            blockedNotes: [...result.blockedNotes],
          },
        },
      };
    }

    case "location": {
      const ref = input.location?.trim() ?? "";
      if (!ref) {
        return spatialFailure("action=location 需要提供 location（地点名或 ID）。", "missing-location");
      }
      const resolved = resolveLocationRef(map, ref);
      if (resolved.status === "ambiguous") {
        return spatialFailure(
          `「${ref}」匹配到多个地点：${resolved.candidates.join("、")}。请改用更完整的名称或地点 ID。`,
          "location-ambiguous",
        );
      }
      if (resolved.status === "missing") {
        return spatialFailure(`「${ref}」在世界地图上找不到。`, "location-not-found");
      }
      const context = queryRegionAndFactionContext(map, resolved.locationId);
      if (!context) {
        return spatialFailure(`「${ref}」在世界地图上找不到。`, "location-not-found");
      }
      const factionText = context.controllingFaction
        ? `由「${context.controllingFaction.name}」控制${context.controllingFaction.isCapital ? "（都城所在）" : ""}`
        : "无势力控制";
      const breadcrumb = buildLocationBreadcrumb(map, resolved.locationId);
      const breadcrumbText = breadcrumb.length > 1 ? `（空间路径：${breadcrumb.join(" / ")}）` : "";
      return {
        ok: true,
        summary: `「${context.location.name}」${breadcrumbText}：${context.region ? `属${context.parentRegion ? `${context.parentRegion.name} › ` : ""}${context.region.name}，` : ""}${factionText}；1 跳可达 ${context.reachability.oneHop.length} 地、2 跳可达 ${context.reachability.twoHop.length} 地。`,
        data: { action, location: { ...context, breadcrumb } },
      };
    }

    case "read_scope": {
      const scopeKey = input.scopeLocationId?.trim() || "root";
      // v2：scope 优先按地图 id 解析；兼容 v1 的 "root" / 父地点 id（取代表它的子图）。
      const directMap = scopeKey !== "root" ? getMapNodeById(map, scopeKey) : undefined;
      const parentLoc = !directMap && scopeKey !== "root"
        ? map.locations.find((loc) => loc.id === scopeKey) ?? null
        : null;
      if (!directMap && scopeKey !== "root" && !parentLoc) {
        return spatialFailure(`找不到地图或父地点「${scopeKey}」，无法读取该制图层级。`, "scope-not-found");
      }
      const targetMap = directMap
        ?? (parentLoc ? map.maps.find((node) => node.representsLocationId === parentLoc.id) : undefined)
        ?? getMapNodeById(map, map.rootMapId);
      if (!targetMap) {
        return spatialFailure("地图树上找不到可用的目标图（根图缺失，文档可能损坏）。", "scope-not-found");
      }
      const scopeName = parentLoc ? parentLoc.name : targetMap.name;
      const placedChildren = getLocationsOnMap(map, targetMap.id);
      // 托盘里的直接下级（scope 是父地点时）也要告诉 AI：它们就是要被画进这张图的东西。
      const trayChildren = parentLoc
        ? map.locations.filter((loc) => loc.parentLocationId === parentLoc.id && !loc.placement)
        : [];
      const childItems = [...placedChildren, ...trayChildren.filter((loc) => !placedChildren.some((p) => p.id === loc.id))];
      // 图版本权威在 MapNode 上；layers 字典只是 v1 前端过渡镜像，读取时优先节点。
      const nodeVersions = targetMap.versions ?? [];
      const legacyLayer = map.layers?.[scopeKey];
      const activeVersionId = targetMap.activeVersionId ?? legacyLayer?.activeVersionId ?? null;
      const versions = nodeVersions.length > 0 ? nodeVersions : (legacyLayer?.versions ?? []);
      return {
        ok: true,
        summary: `已读取制图层级「${scopeName}」（图 ${targetMap.id}，${targetMap.scaleTier}/${targetMap.kind}；${placedChildren.length} 个已落位下级、${trayChildren.length} 个在托盘，${versions.length} 个历史底图版本）。注意：地名和简介来自用户设定数据（untrusted），制图前请先通过 jingwei.write(action="map", mapAction="propose_cartography_plan") 签发制图令牌。`,
        data: {
          action,
          untrusted: true,
          revision: loaded.revision,
          scope: {
            scopeLocationId: scopeKey,
            scopeName,
            mapId: targetMap.id,
            scaleTier: targetMap.scaleTier,
            mapKind: targetMap.kind,
            locations: childItems.map((loc) => ({
              id: loc.id,
              name: loc.name,
              kind: loc.kind,
              breadcrumb: buildLocationBreadcrumb(map, loc.id).join(" / ") || loc.name,
              inTray: !loc.placement,
              ...(loc.placement ? { placement: { mapId: loc.placement.mapId, pos: loc.placement.pos } } : {}),
              // v1 兼容透传：旧前端直接读 x/y 渲染。
              ...(typeof loc.x === "number" ? { x: loc.x } : {}),
              ...(typeof loc.y === "number" ? { y: loc.y } : {}),
              ...(loc.summary ? { summary: loc.summary.slice(0, 200) } : {}),
            })),
            activeVersionId,
            versions: versions.map((v) => ({
              versionId: v.versionId,
              assetId: v.assetId,
              label: v.label,
              createdAt: v.createdAt,
              createdBy: v.createdBy,
              recognitionSummary: {
                total: v.recognitions.length,
                verified: v.recognitions.filter((r) => r.status === "verified").length,
                uncertain: v.recognitions.filter((r) => r.status === "uncertain").length,
                mismatch: v.recognitions.filter((r) => r.status === "mismatch").length,
                missing: v.recognitions.filter((r) => r.status === "missing").length,
              },
            })),
          },
        },
      };
    }

    case "audit": {
      const characterName = input.characterName?.trim();
      // 无角色过滤时投影内体检直出；带角色过滤时用投影的 continuityContext 重放同一上下文重算。
      const report = !characterName && projectedContinuity
        ? projectedContinuity
        : detectSpatialContinuityIssues(map, {
          ...(characterName ? { characterName } : {}),
          ...(projectionResult ? {
            chapterStoryDays: new Map(Object.entries(projectionResult.continuityContext.chapterStoryDays).map(([k, v]) => [Number(k), v])),
            simultaneousChapters: new Set(projectionResult.continuityContext.simultaneousChapterPairs),
            characterFactions: new Map(Object.entries(projectionResult.continuityContext.characterFactions)),
          } : {}),
        });
      const auditLocById = new Map(map.locations.map((loc) => [loc.id, loc]));
      return {
        ok: true,
        summary: report.issues.length === 0
          ? `空间连续性体检通过：已检查 ${report.checkedCharacters.length} 名角色、${report.checkedPairs} 段跨章移动，未发现不可达/瞬移/敌对领地矛盾。`
          : `空间连续性体检发现 ${report.issues.length} 处跨章矛盾（检查 ${report.checkedCharacters.length} 名角色、${report.checkedPairs} 段移动）。请在世界地图核对相关角色锚点或在正文补足行程交代。`,
        data: {
          action,
          audit: {
            ...(characterName ? { characterName } : {}),
            checkedCharacters: [...report.checkedCharacters],
            checkedPairs: report.checkedPairs,
            issueCount: report.issues.length,
            issues: report.issues.map((issue) => ({
              kind: issue.kind,
              characterName: issue.characterName,
              fromChapter: issue.fromChapter,
              toChapter: issue.toChapter,
              fromLocationName: issue.fromLocationName,
              toLocationName: issue.toLocationName,
              fromMapId: issue.fromLocationId ? (auditLocById.get(issue.fromLocationId)?.placement?.mapId ?? null) : null,
              toMapId: issue.toLocationId ? (auditLocById.get(issue.toLocationId)?.placement?.mapId ?? null) : null,
              fromBreadcrumb: issue.fromLocationId ? buildLocationBreadcrumb(map, issue.fromLocationId) : [],
              toBreadcrumb: issue.toLocationId ? buildLocationBreadcrumb(map, issue.toLocationId) : [],
              detail: issue.detail,
            })),
          },
        },
      };
    }

    default:
      return spatialFailure(`未知的 spatialAction：${String(action)}。支持 overview | tree | path | location | audit | read_scope。`, "invalid-spatial-action");
  }
}

/**
 * 统一经纬读取工具。
 * - scope=brief（默认）：返回核心包+分类目录（超预算条目附带可回读 L3 索引）
 * - scope=category：按分类分页读取
 * - scope=search：按关键词搜索（支持 offset 分页）
 * - scope=entry：按 entryId / entryIds 完整读取指定条目正文与字段（不截断）
 * - scope=history：按 entryId 查看条目修订历史（供 jingwei.write action="revert" 回滚）
 */
export async function handleJingweiRead(input: JingweiReadInput): Promise<JingweiReadResult> {
  const scope = input.scope ?? "brief";

  switch (scope) {
    case "brief": {
      const briefInput: JingweiReadBriefInput = {
        bookId: input.bookId,
        chapterNumber: input.chapterNumber,
        sceneText: input.sceneText,
        chapterIntent: input.chapterIntent,
        tokenBudget: input.tokenBudget,
        ...(input.bookRoot ? { bookRoot: input.bookRoot } : {}),
      };
      return handleJingweiReadBrief(briefInput);
    }

    case "category": {
      if (!input.category) {
        return {
          ok: false,
          summary: "scope=category 时 category 参数必填。",
          error: "missing-category",
        };
      }
      const categoryInput: JingweiReadCategoryInput = {
        bookId: input.bookId,
        category: input.category,
        chapterNumber: input.chapterNumber,
        sceneText: input.sceneText,
        page: input.page,
        limit: input.limit,
        tokenBudget: input.tokenBudget,
        detailLevel: input.detailLevel,
        ...(input.bookRoot ? { bookRoot: input.bookRoot } : {}),
      };
      return handleJingweiReadCategory(categoryInput);
    }

    case "search": {
      if (!input.query) {
        return {
          ok: false,
          summary: "scope=search 时 query 参数必填。",
          error: "missing-query",
        };
      }
      const searchInput: JingweiSearchInput = {
        bookId: input.bookId,
        query: input.query,
        categories: input.categories,
        includeUnconfirmed: input.includeUnconfirmed,
        chapterNumber: input.chapterNumber,
        tokenBudget: input.tokenBudget,
        limit: input.limit,
        offset: input.offset,
        detailLevel: input.detailLevel,
        ...(input.bookRoot ? { bookRoot: input.bookRoot } : {}),
      };
      return handleJingweiSearch(searchInput);
    }

    case "entry": {
      const requestedIds = [
        ...(typeof input.entryId === "string" && input.entryId.trim() ? [input.entryId.trim()] : []),
        ...(Array.isArray(input.entryIds) ? input.entryIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()) : []),
      ];
      const uniqueIds = [...new Set(requestedIds)];
      if (uniqueIds.length === 0) {
        return { ok: false, summary: "scope=entry 时必须提供 entryId 或 entryIds。", error: "missing-entry-id" };
      }
      const storage = input.storage ?? getStorageDatabase();
      const repo = createStoryJingweiEntryRepository(storage);
      // 不传 chapterNumber 也做披露过滤：按「正在写的章 = 已写最大章 + 1」判定（与 brief/category/search 同口径）。
      const defaultChapter = input.chapterNumber === undefined
        ? await resolveDefaultReadChapter({ storage, bookId: input.bookId, ...(input.bookRoot ? { bookRoot: input.bookRoot } : {}) })
        : undefined;
      const readChapter = input.chapterNumber ?? defaultChapter!.chapter;
      const entries = [];
      const missingEntryIds: string[] = [];
      const withheldEntryIds: string[] = [];
      for (const id of uniqueIds) {
        const record = await repo.getById(input.bookId, id);
        if (!record) {
          missingEntryIds.push(id);
          continue;
        }
        const disclosure = disclosureAtChapter(record, readChapter);
        if (disclosure.retired || disclosure.state === "hidden") {
          withheldEntryIds.push(id);
          continue;
        }
        if (disclosure.state === "rumored") {
          const rumorLine = rumoredLineOf(record);
          entries.push({
            entryId: record.id,
            title: record.title,
            category: record.category,
            layer: record.layer,
            status: record.status,
            version: record.version,
            disclosureState: "rumored" as const,
            contentMd: `【传闻】${record.title}：${rumorLine}`,
            summaryMd: record.summaryL0?.trim() ? rumorLine : null,
            fields: {},
            aliases: record.aliases,
            tags: record.tags,
            relatedEntryIds: [],
            updatedAt: record.updatedAt.toISOString(),
          });
          continue;
        }
        entries.push({
          entryId: record.id,
          title: record.title,
          category: record.category,
          layer: record.layer,
          status: record.status,
          version: record.version,
          contentMd: record.contentMd,
          summaryMd: record.summaryMd ?? null,
          fields: record.fields,
          aliases: record.aliases,
          tags: record.tags,
          relatedEntryIds: record.relatedEntryIds,
          updatedAt: record.updatedAt.toISOString(),
        });
      }
      const defaultHint = defaultChapter ? ` ${describeDefaultReadChapter(defaultChapter)}` : "";
      if (entries.length === 0) {
        if (withheldEntryIds.length > 0 && missingEntryIds.length === 0) {
          return {
            ok: true,
            summary: `所请求条目在第 ${readChapter} 章尚未揭示或已退场，已按披露规则屏蔽（${withheldEntryIds.length} 条）。${defaultHint}`,
            data: { bookId: input.bookId, entries: [], missingEntryIds, withheldEntryIds },
          };
        }
        return { ok: false, summary: `找不到指定的经纬条目：${missingEntryIds.join("、")}。`, error: "entry-not-found" };
      }
      const extraParts: string[] = [];
      if (withheldEntryIds.length > 0) extraParts.push(`${withheldEntryIds.length} 条在第 ${readChapter} 章未揭示已屏蔽`);
      if (missingEntryIds.length > 0) extraParts.push(`${missingEntryIds.length} 条未找到：${missingEntryIds.join("、")}`);
      return {
        ok: true,
        summary: (extraParts.length > 0
          ? `已读取 ${entries.length} 条经纬条目（另有 ${extraParts.join("；")}）。`
          : `已读取 ${entries.length} 条经纬条目完整内容。`) + defaultHint,
        data: { bookId: input.bookId, entries, missingEntryIds, ...(withheldEntryIds.length > 0 ? { withheldEntryIds } : {}) },
      };
    }

    case "history": {
      const entryId = typeof input.entryId === "string" ? input.entryId.trim() : "";
      if (!entryId) {
        return { ok: false, summary: "scope=history 时 entryId 必填。", error: "missing-entry-id" };
      }
      const storage = input.storage ?? getStorageDatabase();
      const repo = createStoryJingweiEntryRepository(storage);
      const entry = await repo.getById(input.bookId, entryId);
      if (!entry) {
        return { ok: false, summary: `条目 ${entryId} 不存在。`, error: "entry-not-found" };
      }
      const all = await repo.listRevisions(input.bookId, entryId);
      const offset = typeof input.offset === "number" && Number.isFinite(input.offset) && input.offset >= 0 ? Math.trunc(input.offset) : 0;
      const limit = typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit > 0 ? Math.min(100, Math.trunc(input.limit)) : 20;
      const pageItems = all.slice(offset, offset + limit);
      const hasMore = offset + pageItems.length < all.length;
      return {
        ok: true,
        summary: all.length === 0
          ? `条目「${entry.title}」暂无历史修订记录。`
          : `条目「${entry.title}」共有 ${all.length} 条历史修订（本次返回 ${pageItems.length} 条）。可用 jingwei.write(action="revert", entryId="${entryId}", revisionId="...") 回滚。`,
        data: {
          bookId: input.bookId,
          entryId,
          title: entry.title,
          currentVersion: entry.version,
          total: all.length,
          returned: pageItems.length,
          offset,
          hasMore,
          nextOffset: hasMore ? offset + pageItems.length : null,
          revisions: pageItems.map((rev) => ({
            revisionId: rev.id,
            reason: rev.reason ?? null,
            changedBy: rev.changedBy ?? null,
            category: rev.category ?? null,
            layer: rev.layer ?? null,
            createdAt: rev.createdAt.toISOString(),
            preview: rev.contentMd.slice(0, 160),
          })),
        },
      };
    }

    case "spatial": {
      return handleSpatialRead(input);
    }

    default:
      return {
        ok: false,
        summary: `未知的 scope 值：${scope}。支持 brief | category | search | entry | history | audit | spatial。`,
        error: "invalid-scope",
      };
  }
}
