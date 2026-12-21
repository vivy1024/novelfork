/**
 * 架空世界地图 Phaser 渲染场景模型（纯函数，无 WebGL / DOM 依赖）。
 *
 * 输入：`WorldAtlasDocument` + 当前 `MapNode` + 本章 `WorldProjectionResult` + 视角（author / pov）
 * 输出：归一化坐标（0..1）的渲染清单，包含地点、路线、区域、标签、选中/悬停/本章变化高亮与角色轨迹。
 */

import type { CanvasHighlightKind, CanvasHighlightMap } from "../../canvas-kit";
import {
  LOCATION_KIND_META,
  type DisclosureState,
  type MapExplorationState,
  type MapNode,
  type Pos2D,
  type WorldAtlasDocument,
  type WorldLocationKind,
  type WorldLocationNode,
  type WorldProjectionResult,
  type WorldRouteTerrain,
} from "../world-map-client-types";

/** 与压测小样保持一致的四级地点：0 都城 / 1 城 / 2 镇 / 3 村。 */
export type AtlasTier = 0 | 1 | 2 | 3;

export const ATLAS_TIER_NAMES = ["都城", "城", "镇", "村"] as const;

/** 与 `TerrainView.tsx` 中 `DASHED_TERRAINS` 保持一致的虚线地形口径。 */
export const DASHED_TERRAINS: ReadonlySet<WorldRouteTerrain> = new Set([
  "sea",
  "air",
  "portal",
  "secret",
  "blocked",
  "passage",
  "jump",
]);

export type AtlasSelection =
  | { readonly kind: "location"; readonly id: string }
  | { readonly kind: "edge"; readonly id: string }
  | null;

export interface AtlasSceneInput {
  readonly doc: WorldAtlasDocument;
  readonly currentMap: MapNode;
  readonly projection: WorldProjectionResult | null;
  readonly perspectiveMode: "author" | "pov";
  readonly selection?: AtlasSelection;
  readonly hoveredId?: string | null;
  readonly changeHighlights?: CanvasHighlightMap;
  readonly highlightedEdgeIds?: ReadonlySet<string>;
}

export interface AtlasSceneLocation {
  readonly id: string;
  readonly name: string;
  readonly kind: WorldLocationKind;
  readonly tier: AtlasTier;
  /** 地点类型的中文显示名（沿用 `LOCATION_KIND_META`）。 */
  readonly tierName: string;
  /** 披露状态原值（来自当前视角的 `disclosure` 映射）。 */
  readonly disclosureState?: DisclosureState;
  /** 归一化横坐标 u ∈ [0, 1] */
  readonly u: number;
  /** 归一化纵坐标 v ∈ [0, 1] */
  readonly v: number;
  readonly regionId?: string;
  readonly factionId?: string;
  readonly childMapId?: string;
  readonly childMapCount: number;
  readonly selected: boolean;
  readonly hovered: boolean;
  readonly highlight?: CanvasHighlightKind;
  readonly dimmed: boolean;
  /** 落位依据（cbdb / web / inferred / author）；旧数据没有该字段。 */
  readonly placementSource?: string;
  /** 坐标为推断所得（`placement.source === "inferred"`），渲染时用虚线圈区分。 */
  readonly inferred: boolean;
}

export interface AtlasSceneRoute {
  readonly id: string;
  readonly fromLocationId: string;
  readonly toLocationId: string;
  readonly terrain: WorldRouteTerrain;
  /** 路线等级：0 官道/主力通道、1 山路/海路/空路、2 密道/封锁/其他。 */
  readonly tier: 0 | 1 | 2;
  readonly dashed: boolean;
  readonly bidirectional: boolean;
  readonly points: readonly Pos2D[];
  readonly selected: boolean;
  readonly hovered: boolean;
  readonly highlighted: boolean;
  readonly highlight?: CanvasHighlightKind;
  readonly label?: string;
}

export interface AtlasSceneRegion {
  readonly id: string;
  readonly factionId: string;
  readonly label?: string;
  readonly color?: string;
  readonly points: readonly Pos2D[];
}

export interface AtlasSceneLabel {
  readonly id: string;
  readonly text: string;
  readonly tier: AtlasTier;
  readonly priority: number;
  readonly u: number;
  readonly v: number;
  readonly selected: boolean;
  readonly hovered: boolean;
  readonly highlight?: CanvasHighlightKind;
}

export interface AtlasSceneTrackPoint {
  readonly locationId: string;
  readonly chapterNumber: number;
  readonly u: number;
  readonly v: number;
}

export interface AtlasSceneTrack {
  readonly characterName: string;
  readonly points: readonly AtlasSceneTrackPoint[];
}

export interface AtlasSceneModel {
  readonly mapId: string;
  readonly perspectiveMode: "author" | "pov";
  readonly locations: readonly AtlasSceneLocation[];
  readonly routes: readonly AtlasSceneRoute[];
  readonly regions: readonly AtlasSceneRegion[];
  readonly labels: readonly AtlasSceneLabel[];
  readonly tracks: readonly AtlasSceneTrack[];
}

/** 根据现有 `WorldLocationKind` 推导四级地图显示等级。 */
export function deriveLocationTier(kind: WorldLocationKind): AtlasTier {
  switch (kind) {
    case "capital":
      return 0;
    case "city":
    case "port":
      return 1;
    case "sect":
    case "landmark":
      return 2;
    case "dungeon":
    case "wilderness":
    case "custom":
    default:
      return 3;
  }
}

/** 根据路线地形推导路线显示等级（用于缩放分级）。 */
export function deriveRouteTier(terrain: WorldRouteTerrain): 0 | 1 | 2 {
  switch (terrain) {
    case "road":
    case "route-space":
      return 0;
    case "mountain":
    case "sea":
    case "air":
    case "portal":
    case "passage":
    case "jump":
      return 1;
    case "secret":
    case "blocked":
    default:
      return 2;
  }
}

function isPos2D(pos: unknown): pos is Pos2D {
  return (
    typeof pos === "object"
    && pos !== null
    && typeof (pos as Pos2D).u === "number"
    && typeof (pos as Pos2D).v === "number"
    && Number.isFinite((pos as Pos2D).u)
    && Number.isFinite((pos as Pos2D).v)
  );
}

function clampUnit(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/** 读取落位依据；字段由古地名补全写入，旧类型里可能还没有，按宽松结构读取。 */
function readPlacementSource(loc: WorldLocationNode): string | undefined {
  const source = (loc.placement as { readonly source?: unknown } | undefined)?.source;
  return typeof source === "string" && source.trim() ? source : undefined;
}

function buildChildMapIndex(maps: readonly MapNode[]): Map<string, MapNode[]> {
  const index = new Map<string, MapNode[]>();
  for (const map of maps) {
    if (!map.representsLocationId) continue;
    const list = index.get(map.representsLocationId);
    if (list) list.push(map);
    else index.set(map.representsLocationId, [map]);
  }
  return index;
}

function resolvePlacedLocations(
  locations: readonly WorldLocationNode[],
  mapId: string,
): Map<string, { readonly loc: WorldLocationNode; readonly pos: Pos2D }> {
  const placed = new Map<string, { readonly loc: WorldLocationNode; readonly pos: Pos2D }>();
  for (const loc of locations) {
    if (loc.placement?.mapId !== mapId) continue;
    if (!isPos2D(loc.placement.pos)) continue;
    placed.set(loc.id, {
      loc,
      pos: { u: clampUnit(loc.placement.pos.u), v: clampUnit(loc.placement.pos.v) },
    });
  }
  return placed;
}

/** 构建 Phaser 渲染所需的完整场景模型（纯函数）。 */
export function buildAtlasSceneModel(input: AtlasSceneInput): AtlasSceneModel {
  const {
    doc,
    currentMap,
    projection,
    perspectiveMode,
    selection = null,
    hoveredId = null,
    changeHighlights,
    highlightedEdgeIds,
  } = input;

  // 若传入本章投影则优先使用投影过滤后的地图快照，确保视角裁剪（author/pov）生效。
  const effectiveMap = projection?.map ?? doc;
  const disclosureByLocationId =
    perspectiveMode === "pov" && projection?.disclosure?.pov
      ? projection.disclosure.pov.byLocation
      : (projection?.disclosure?.reader ?? {});
  const childExplorationById = new Map<string, MapExplorationState | undefined>(
    (projection?.byMapId?.[currentMap.id]?.childMaps ?? []).map((c) => [c.childMapId, c.exploration]),
  );

  const placedAll = resolvePlacedLocations(effectiveMap.locations, currentMap.id);
  const placedMap = new Map<string, { readonly loc: WorldLocationNode; readonly pos: Pos2D }>();
  for (const [id, entry] of placedAll.entries()) {
    if (perspectiveMode === "pov" && disclosureByLocationId[id]?.state === "hidden") {
      continue;
    }
    placedMap.set(id, entry);
  }
  const childMapIndex = buildChildMapIndex(doc.maps);

  const hasFocus = Boolean(selection || (highlightedEdgeIds && highlightedEdgeIds.size > 0));
  const focusedLocationIds = new Set<string>();
  if (selection?.kind === "location") {
    focusedLocationIds.add(selection.id);
  }

  const routes: AtlasSceneRoute[] = [];
  for (const edge of effectiveMap.edges) {
    const from = placedMap.get(edge.fromLocationId);
    const to = placedMap.get(edge.toLocationId);
    if (!from || !to) continue;

    const selected = selection?.kind === "edge" && selection.id === edge.id;
    const hovered = hoveredId === edge.id;
    const highlighted = Boolean(highlightedEdgeIds?.has(edge.id));
    if (selected || highlighted) {
      focusedLocationIds.add(edge.fromLocationId);
      focusedLocationIds.add(edge.toLocationId);
    }

    routes.push({
      id: edge.id,
      fromLocationId: edge.fromLocationId,
      toLocationId: edge.toLocationId,
      terrain: edge.terrain,
      tier: deriveRouteTier(edge.terrain),
      dashed: DASHED_TERRAINS.has(edge.terrain),
      bidirectional: edge.bidirectional,
      points: [from.pos, to.pos],
      selected,
      hovered,
      highlighted,
      highlight: changeHighlights?.get(edge.id),
      label: edge.label,
    });
  }

  const locations: AtlasSceneLocation[] = [];
  const labels: AtlasSceneLabel[] = [];
  for (const { loc, pos } of placedMap.values()) {
    const tier = deriveLocationTier(loc.kind);
    const childMaps = childMapIndex.get(loc.id) ?? [];
    const primaryChild = childMaps[0];
    const primaryExploration = primaryChild ? childExplorationById.get(primaryChild.id) : undefined;
    const showChildFrame = Boolean(primaryChild && (perspectiveMode !== "pov" || primaryExploration !== "hidden"));
    const selected = selection?.kind === "location" && selection.id === loc.id;
    const hovered = hoveredId === loc.id;
    const highlight = changeHighlights?.get(loc.id);
    const dimmed = hasFocus && !selected && !hovered && !highlight && !focusedLocationIds.has(loc.id);
    const disclosureState = disclosureByLocationId[loc.id]?.state;
    const placementSource = readPlacementSource(loc);

    locations.push({
      id: loc.id,
      name: loc.name,
      kind: loc.kind,
      tier,
      tierName: LOCATION_KIND_META[loc.kind]?.label ?? loc.kind,
      disclosureState,
      u: pos.u,
      v: pos.v,
      regionId: loc.regionId,
      factionId: loc.factionId,
      childMapId: showChildFrame ? primaryChild?.id : undefined,
      childMapCount: showChildFrame ? childMaps.length : 0,
      selected,
      hovered,
      highlight,
      dimmed,
      ...(placementSource ? { placementSource } : {}),
      inferred: placementSource === "inferred",
    });

    labels.push({
      id: loc.id,
      text: loc.name,
      tier,
      priority: tier * 1000 + (childMaps.length > 0 ? -100 : 0),
      u: pos.u,
      v: pos.v,
      selected,
      hovered,
      highlight,
    });
  }

  const factionColorMap = new Map<string, string>();
  for (const faction of effectiveMap.factions) {
    factionColorMap.set(faction.id, faction.color);
  }

  const regions: AtlasSceneRegion[] = [];
  for (const zone of effectiveMap.zones) {
    if (zone.mapId !== currentMap.id) continue;
    if (zone.points.length < 3) continue;
    regions.push({
      id: zone.id,
      factionId: zone.factionId,
      label: zone.label,
      color: zone.color ?? factionColorMap.get(zone.factionId),
      points: zone.points.map((pt) => ({ u: clampUnit(pt.u), v: clampUnit(pt.v) })),
    });
  }

  // 角色轨迹：按角色分组并按章节升序排列，仅保留落在本张图上的点。
  const tracksByChar = new Map<string, AtlasSceneTrackPoint[]>();
  const sourcePins = effectiveMap.characterPins ?? [];
  for (const pin of sourcePins) {
    const target = placedMap.get(pin.locationId);
    if (!target) continue;
    const point: AtlasSceneTrackPoint = {
      locationId: pin.locationId,
      chapterNumber: pin.chapterNumber,
      u: target.pos.u,
      v: target.pos.v,
    };
    const list = tracksByChar.get(pin.characterName);
    if (list) list.push(point);
    else tracksByChar.set(pin.characterName, [point]);
  }

  const tracks: AtlasSceneTrack[] = [];
  for (const [characterName, points] of tracksByChar.entries()) {
    points.sort((a, b) => a.chapterNumber - b.chapterNumber || a.locationId.localeCompare(b.locationId));
    tracks.push({ characterName, points });
  }

  return {
    mapId: currentMap.id,
    perspectiveMode,
    locations,
    routes,
    regions,
    labels,
    tracks,
  };
}
