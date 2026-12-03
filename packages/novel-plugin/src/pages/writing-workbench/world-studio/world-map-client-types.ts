/**
 * 世界地图前端类型契约（v2 分层地图树）—— 直接对齐后端 `engine/world-map` 与 `/api/books/:bookId/world-map` 路由。
 *
 * 兼容说明：旧文件（WorldMapBasemapLayer.tsx、fantasy-map-renderer.ts 等）将在阶段 7 删除，
 * 此处仅为其保留少量 deprecated 透传别名；新外壳与 2D 视图全部使用 v2 强类型。
 */

import {
  ALLOWED_KINDS_BY_SCALE,
  MAP_KIND_LABELS,
  MAP_KINDS,
  MAP_STACK_LAYER_KINDS,
  SCALE_TIER_LABELS,
  SCALE_TIERS,
  STACK_LAYER_ALLOWED_KINDS,
  type AnchorExtent,
  type CharacterLocationPin,
  type FactionRelation,
  type FactionStance,
  type FactionTerritory,
  type FactionZone,
  type FantasyLandformPreset,
  type Frame2D,
  type FramePlanet,
  type FrameSpace,
  type LocationPlacement,
  type MapFrame,
  type MapKind,
  type MapLocationRecognition,
  type MapNode,
  type MapRecognitionStatus,
  type MapScaleTier,
  type MapScopeLayer,
  type MapShapeType,
  type MapStack,
  type MapStackLayerKind,
  type MapStampKind,
  type MapVersion,
  type Pos,
  type Pos2D,
  type PosPlanet,
  type PosSpace,
  type StageCard,
  type StageRival,
  type TravelMode,
  type Voyage,
  type WorldAtlasDocument,
  type WorldLocationGeo,
  type WorldLocationKind,
  type WorldLocationNode,
  type WorldMapAnnotation,
  type WorldMapDistanceUnit,
  type WorldMapDocument,
  type WorldMapShapeAnnotation,
  type WorldMapStampAnnotation,
  type WorldMapStrokeAnnotation,
  type WorldMapTextAnnotation,
  type WorldRegion,
  type WorldRouteEdge,
  type WorldRouteTerrain,
} from "../../../engine/world-map/types";
import type {
  WorldMapBasemap,
  WorldMapBasemapMode,
  WorldMapVisualStyle,
} from "../../../engine/world-map/legacy-v1";
import type {
  ShortestPathLeg,
  ShortestPathResult,
  SpatialContinuityIssue,
  SpatialContinuityReport,
} from "../../../engine/world-map/spatial-query";
import type { WorldMapHistoryEntry } from "../../../engine/world-map/store";
import type {
  MapExplorationState,
  ProjectedActiveVoyage,
  ProjectedCharacterLocation,
  ProjectedFactionRelation,
  ProjectedMapChildFrame,
  ProjectedMapGroup,
  WorldProjectionDisclosure,
  WorldProjectionResult,
  WorldTimelineChapterTick,
} from "../../../engine/world-map/world-projection";
import type { DisclosureResolution, DisclosureState } from "../../../engine/disclosure/disclosure-state";

export {
  ALLOWED_KINDS_BY_SCALE,
  MAP_KIND_LABELS,
  MAP_KINDS,
  MAP_STACK_LAYER_KINDS,
  SCALE_TIER_LABELS,
  SCALE_TIERS,
  STACK_LAYER_ALLOWED_KINDS,
};

export type {
  AnchorExtent,
  CharacterLocationPin,
  DisclosureResolution,
  DisclosureState,
  FactionRelation,
  FactionStance,
  FactionTerritory,
  FactionZone,
  FantasyLandformPreset,
  Frame2D,
  FramePlanet,
  FrameSpace,
  LocationPlacement,
  MapExplorationState,
  MapFrame,
  MapKind,
  MapLocationRecognition,
  MapNode,
  MapRecognitionStatus,
  MapScaleTier,
  MapScopeLayer,
  MapShapeType,
  MapStack,
  MapStackLayerKind,
  MapStampKind,
  MapVersion,
  Pos,
  Pos2D,
  PosPlanet,
  PosSpace,
  ProjectedActiveVoyage,
  ProjectedCharacterLocation,
  ProjectedFactionRelation,
  ProjectedMapChildFrame,
  ProjectedMapGroup,
  ShortestPathLeg,
  ShortestPathResult,
  SpatialContinuityIssue,
  SpatialContinuityReport,
  StageCard,
  StageRival,
  TravelMode,
  Voyage,
  WorldAtlasDocument,
  WorldLocationGeo,
  WorldLocationKind,
  WorldLocationNode,
  WorldMapAnnotation,
  WorldMapBasemap,
  WorldMapBasemapMode,
  WorldMapDistanceUnit,
  WorldMapDocument,
  WorldMapHistoryEntry,
  WorldMapShapeAnnotation,
  WorldMapStampAnnotation,
  WorldMapStrokeAnnotation,
  WorldMapTextAnnotation,
  WorldMapVisualStyle,
  WorldProjectionDisclosure,
  WorldProjectionResult,
  WorldRegion,
  WorldRouteEdge,
  WorldRouteTerrain,
  WorldTimelineChapterTick,
};

// ---------------------------------------------------------------------------
// API 响应 DTO
// ---------------------------------------------------------------------------

export interface JingweiSyncCandidate {
  readonly id: string;
  readonly title: string;
  readonly category: string;
}

export interface WorldMapApiGetResponse {
  readonly ok?: boolean;
  readonly map: WorldAtlasDocument;
  readonly revision: string | null;
  readonly projection?: WorldProjectionResult;
  readonly syncCandidates?: {
    readonly locations: readonly JingweiSyncCandidate[];
    readonly factions: readonly JingweiSyncCandidate[];
  };
}

export interface WorldMapApiProjectionResponse {
  readonly ok?: boolean;
  readonly projection: WorldProjectionResult | null;
  readonly empty?: boolean;
}

export interface WorldMapApiSaveResponse {
  readonly ok?: boolean;
  readonly map: WorldAtlasDocument;
  readonly revision: string | null;
}

export interface WorldMapApiSyncResponse {
  readonly ok?: boolean;
  readonly map: WorldAtlasDocument;
  readonly revision: string | null;
  readonly addedLocations: readonly string[];
  readonly addedFactions: readonly string[];
  readonly updatedSummaries?: number;
  readonly changed: boolean;
}

export interface WorldMapApiRebuildResponse {
  readonly ok?: boolean;
  readonly map: WorldAtlasDocument;
  readonly revision: string | null;
  readonly newMapId?: string;
  readonly migratedPlacements: number;
  readonly trayPlacements: number;
}

export interface WorldMapApiWrapRootResponse {
  readonly ok?: boolean;
  readonly map: WorldAtlasDocument;
  readonly revision: string | null;
  readonly newRootMapId: string;
}

export interface WorldMapApiDeleteMapResponse {
  readonly ok?: boolean;
  readonly map: WorldAtlasDocument;
  readonly revision: string | null;
  readonly reparentedChildMapIds: readonly string[];
  readonly trayLocationIds: readonly string[];
}

export interface WorldMapApiRestoreArchivedResponse {
  readonly ok?: boolean;
  readonly map: WorldAtlasDocument;
  readonly revision: string | null;
}

export interface WorldMapApiBasemapUploadResponse {
  readonly ok?: boolean;
  readonly asset: {
    readonly fileName: string;
    readonly mimeType: string;
    readonly size: number;
    readonly width?: number;
    readonly height?: number;
  };
  readonly url: string;
}

export interface WorldMapApiRouteQueryResponse {
  readonly ok?: boolean;
  readonly kind: "route";
  readonly result: ShortestPathResult;
}

export interface WorldMapApiContinuityQueryResponse {
  readonly ok?: boolean;
  readonly kind: "continuity";
  readonly result: SpatialContinuityReport;
}

export interface WorldMapApiHistoryResponse {
  readonly ok?: boolean;
  readonly history: readonly WorldMapHistoryEntry[];
}

// ---------------------------------------------------------------------------
// 可用图种元数据（全部 5 种图种均已交付：2D 平面、2D 地形、3D 星球、3D 星图）
// ---------------------------------------------------------------------------

export const ENABLED_MAP_KINDS: ReadonlySet<MapKind> = new Set([
  "picture-2d",
  "sketch-2d",
  "terrain-2d",
  "planet-3d",
  "star-map-3d",
]);

/** 兼容导出别名：保留既有引用不破坏类型。 */
export const PHASE2_ENABLED_MAP_KINDS: ReadonlySet<MapKind> = ENABLED_MAP_KINDS;

export const MAP_KIND_META: Readonly<Record<MapKind, {
  readonly label: string;
  readonly description: string;
  readonly enabledInCurrentPhase: boolean;
  readonly plannedPhaseNote?: string;
}>> = {
  "picture-2d": {
    label: "图片地图（2D）",
    description: "AI 生成或上传俯视底图，0–1 归一化标点，换版本零漂移",
    enabledInCurrentPhase: true,
  },
  "sketch-2d": {
    label: "白纸平面图（2D）",
    description: "白纸网格平面，适合城镇、建筑、宗门平面与地下叠层手绘",
    enabledInCurrentPhase: true,
  },
  "terrain-2d": {
    label: "地形图（2D）",
    description: "程序化高程、河流、山脉与地名排布（适合架空大陆）",
    enabledInCurrentPhase: true,
  },
  "planet-3d": {
    label: "星球（3D）",
    description: "可旋转立体星球与经纬框子图（无 WebGL 自动降级平面展开）",
    enabledInCurrentPhase: true,
  },
  "star-map-3d": {
    label: "星图（3D）",
    description: "立体星域、航线与航程轨迹（无 WebGL 自动降级正交俯视）",
    enabledInCurrentPhase: true,
  },
};

export const STACK_LAYER_KIND_LABELS: Readonly<Record<MapStackLayerKind, string>> = {
  surface: "地表",
  underground: "地下/矿井",
  "secret-realm": "秘境",
  "cave-heaven": "洞天",
  "pocket-space": "口袋空间",
  orbit: "轨道/近空",
  custom: "自定义层",
};

export const STAGE_ROLE_LABELS: Readonly<Record<StageCard["role"], string>> = {
  main: "主线舞台",
  hub: "花芯主图",
  petal: "花瓣分支",
};

// ---------------------------------------------------------------------------
// 领域显示元数据
// ---------------------------------------------------------------------------

export const LOCATION_KIND_META: Record<WorldLocationKind, { readonly label: string; readonly tone: string }> = {
  capital: { label: "都城", tone: "amber" },
  city: { label: "城池", tone: "sky" },
  sect: { label: "宗门/组织", tone: "violet" },
  dungeon: { label: "秘境/险地", tone: "rose" },
  wilderness: { label: "荒野", tone: "emerald" },
  landmark: { label: "地标", tone: "indigo" },
  port: { label: "港口/渡口", tone: "cyan" },
  custom: { label: "自定义地点", tone: "slate" },
};

export const TRAVEL_MODE_META: Record<TravelMode, { readonly label: string }> = {
  walk: { label: "步行" },
  ride: { label: "车骑" },
  flight: { label: "御剑/飞行" },
  boat: { label: "舟车/水路" },
  ship: { label: "飞船/星舰" },
};

export const TERRAIN_META: Record<WorldRouteTerrain, { readonly label: string }> = {
  road: { label: "官道/陆路" },
  mountain: { label: "山路" },
  sea: { label: "海路" },
  air: { label: "空路" },
  portal: { label: "传送阵" },
  secret: { label: "密道" },
  blocked: { label: "封锁中断" },
  passage: { label: "层间通道" },
  "route-space": { label: "星际航线" },
  jump: { label: "跃迁航线" },
};

export const FACTION_STANCE_META: Record<FactionStance, { readonly label: string; readonly stroke: string }> = {
  ally: { label: "同盟", stroke: "var(--success)" },
  neutral: { label: "中立", stroke: "var(--muted-foreground)" },
  rival: { label: "敌对竞争", stroke: "var(--warning)" },
  war: { label: "交战", stroke: "var(--destructive)" },
  vassal: { label: "附庸", stroke: "var(--info)" },
};

// ---------------------------------------------------------------------------
// v2 客户端空文档与 2D 坐标辅助函数
// ---------------------------------------------------------------------------

/** 2D 平面图画布基准宽度（像素），高度由 `Math.round(PLANE2D_BASE_WIDTH / aspect)` 算出。 */
export const PLANE2D_BASE_WIDTH = 1600;

export function getPlane2DCanvasSize(mapNode: Pick<MapNode, "frame">): { readonly width: number; readonly height: number } {
  const aspect = mapNode.frame.kind === "2d" && mapNode.frame.aspect > 0 ? mapNode.frame.aspect : 2;
  const clampedAspect = Math.min(4, Math.max(0.4, aspect));
  return {
    width: PLANE2D_BASE_WIDTH,
    height: Math.round(PLANE2D_BASE_WIDTH / clampedAspect),
  };
}

export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(1, Math.max(0, value));
}

/** 0–1 归一化坐标 → 2D 画布像素坐标。 */
export function pos2DToCanvas(pos: Pos2D, width: number, height: number): { readonly x: number; readonly y: number } {
  return {
    x: clampUnit(pos.u) * width,
    y: clampUnit(pos.v) * height,
  };
}

/** 2D 画布像素坐标 → 0–1 归一化坐标。 */
export function canvasToPos2D(x: number, y: number, width: number, height: number): Pos2D {
  return {
    u: clampUnit(width > 0 ? x / width : 0.5),
    v: clampUnit(height > 0 ? y / height : 0.5),
  };
}

/** 判断坐标是否为 2D 归一化坐标。 */
export function isPos2D(pos: Pos | undefined): pos is Pos2D {
  return Boolean(pos && "u" in pos && "v" in pos);
}

/** 获取指定地图上传的自定义底图 URL（通过 annotations/versions 或 basemap 兼容层读取）。 */
export function resolveMapBasemapImageUrl(bookId: string, mapNode: MapNode): {
  readonly kind: "media-asset" | "legacy-basemap-file" | "none";
  readonly url?: string;
  readonly activeVersion?: MapVersion;
} {
  const activeVersion = mapNode.versions.find((ver) => ver.versionId === mapNode.activeVersionId) ?? mapNode.versions[0];
  if (activeVersion?.assetId) {
    return {
      kind: "media-asset",
      url: `/api/books/${encodeURIComponent(bookId)}/media-assets/${encodeURIComponent(activeVersion.assetId)}/content`,
      activeVersion,
    };
  }
  return { kind: "none" };
}

/** 新建地图的客户端空文档（v2 分层地图树，默认空白 sketch-2d 根图）。 */
export function createClientEmptyWorldMap(): WorldAtlasDocument {
  return {
    schemaVersion: 2,
    rootMapId: "map-root",
    scale: {
      unit: "km",
      pixelsPerUnit: 1,
      travelSpeeds: { walk: 4, ride: 15, flight: 120, boat: 8 },
    },
    maps: [
      {
        id: "map-root",
        name: "世界",
        scaleTier: "region",
        kind: "sketch-2d",
        frame: { kind: "2d", aspect: 2, northUp: true },
        versions: [],
        provenance: { source: "author", status: "confirmed" },
        createdAt: Date.now(),
      },
    ],
    archivedMaps: [],
    regions: [],
    locations: [],
    edges: [],
    factions: [],
    zones: [],
    characterPins: [],
    voyages: [],
    stages: [],
    annotations: {},
  };
}

/** 构造一张图的默认坐标系骨架。 */
export function createDefaultFrameForKind(kind: MapKind, scaleTier: MapScaleTier): MapFrame {
  if (kind === "planet-3d") {
    return { kind: "planet", radiusKm: 6371, textureKind: "procedural" };
  }
  if (kind === "star-map-3d") {
    return scaleTier === "galaxy"
      ? { kind: "space", unit: "ly", extent: 50_000 }
      : { kind: "space", unit: "AU", extent: 60 };
  }
  return { kind: "2d", aspect: 2, northUp: true };
}

/** 根据地图的 parentMapId 链生成从根到当前图的面包屑节点序列（防环）。 */
export function buildMapBreadcrumbPath(doc: WorldAtlasDocument, mapId: string): MapNode[] {
  const byId = new Map(doc.maps.map((m) => [m.id, m]));
  const chain: MapNode[] = [];
  const seen = new Set<string>();
  let cursor = byId.get(mapId);
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    chain.push(cursor);
    cursor = cursor.parentMapId ? byId.get(cursor.parentMapId) : undefined;
  }
  return chain.reverse();
}

/**
 * 查询当前地图同位置的所有叠层兄弟（按 stack.order 升序）。
 * 仅当共享同一非空 representsLocationId，或都显式携带 stack 元数据且共享同一 parentMapId + representsLocationId 时
 * 才构成叠层组，避免把同一父图下未绑定地点的普通子图误判为叠层。
 */
export function getMapStackTabs(doc: WorldAtlasDocument, mapId: string): MapNode[] {
  const current = doc.maps.find((m) => m.id === mapId);
  if (!current) return [];
  const hasExplicitLocation = Boolean(current.representsLocationId);
  if (!hasExplicitLocation && !current.stack) return [];
  const siblings = doc.maps.filter((m) => {
    if ((m.parentMapId ?? "") !== (current.parentMapId ?? "")) return false;
    if ((m.representsLocationId ?? "") !== (current.representsLocationId ?? "")) return false;
    if (!hasExplicitLocation && !m.stack) return false;
    return true;
  });
  if (siblings.length <= 1) return [];
  return [...siblings].sort((a, b) => {
    const oa = a.stack?.order ?? 0;
    const ob = b.stack?.order ?? 0;
    return oa - ob || a.id.localeCompare(b.id);
  });
}

// ---------------------------------------------------------------------------
// 格式化与配色辅助
// ---------------------------------------------------------------------------

export function formatDurationHours(hours: number | null | undefined): string {
  if (hours === null || hours === undefined || !Number.isFinite(hours)) return "—";
  if (hours < 1 / 60) return "顷刻";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} 分钟`;
  if (hours >= 48) return `${(hours / 24).toFixed(1)} 天`;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const rest = Math.round(hours - days * 24);
    return rest > 0 ? `${days} 天 ${rest} 小时` : `${days} 天`;
  }
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} 小时`;
}

export function formatDistanceValue(distance: number | undefined, unit: WorldMapDistanceUnit = "km"): string {
  if (distance === undefined || !Number.isFinite(distance)) return "—";
  if (unit === "AU") return `${distance < 10 ? distance.toFixed(2) : distance.toFixed(1)} AU`;
  if (unit === "ly") return `${distance < 10 ? distance.toFixed(2) : distance.toFixed(1)} 光年`;
  const unitLabel = unit === "li" ? "里" : unit === "day_walk" ? "日路程" : "公里";
  if (unit === "km" && distance >= 1000) return `${(distance / 1000).toFixed(2)} 千公里`;
  return `${Number.isInteger(distance) ? distance : distance.toFixed(1)} ${unitLabel}`;
}

/**
 * Azgaar 风格比例尺取整分段（返工计划 §4.5）：
 * 从约 100px 基准长度出发，换算为当前缩放下的 km 距离，再按 10 的幂 × {1, 2, 5} 取整并分成 5 段。
 */
export function computeScaleBar(params: {
  readonly extentWidthKm: number;
  readonly canvasWidthPx: number;
  readonly zoom: number;
  readonly targetPx?: number;
}): {
  readonly totalPx: number;
  readonly totalKm: number;
  readonly segmentKm: number;
  readonly segments: 5;
  readonly label: string;
} {
  const { extentWidthKm, canvasWidthPx, zoom, targetPx = 110 } = params;
  const safeZoom = Math.max(0.05, zoom);
  const kmPerScreenPx = extentWidthKm / (Math.max(1, canvasWidthPx) * safeZoom);
  const rawKm = kmPerScreenPx * targetPx;
  const exp = Math.floor(Math.log10(Math.max(rawKm, 1e-4)));
  const base = 10 ** exp;
  const candidates = [1, 2, 5, 10].map((factor) => factor * base);
  let niceKm = candidates[0]!;
  let bestDiff = Math.abs(niceKm - rawKm);
  for (const candidate of candidates) {
    const diff = Math.abs(candidate - rawKm);
    if (diff < bestDiff) {
      niceKm = candidate;
      bestDiff = diff;
    }
  }
  const totalPx = Math.max(50, Math.min(200, Math.round(niceKm / Math.max(kmPerScreenPx, 1e-9))));
  const formatKm = (km: number): string => {
    if (km < 1) return `${Math.round(km * 1000)} m`;
    if (km >= 1000) return `${Number.isInteger(km / 1000) ? km / 1000 : (km / 1000).toFixed(1)} 千公里`;
    return `${Number.isInteger(km) ? km : km.toFixed(1)} km`;
  };
  return {
    totalPx,
    totalKm: niceKm,
    segmentKm: niceKm / 5,
    segments: 5,
    label: formatKm(niceKm),
  };
}

export function hashHue(seed: string): number {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) >>> 0;
  }
  return hash % 360;
}

export function resolveFactionColor(faction: Pick<FactionTerritory, "id" | "color">): string {
  return faction.color?.trim() ? faction.color : `hsl(${hashHue(faction.id)} 58% 52%)`;
}

export function formatHistoryStamp(savedAt: string): string {
  if (!savedAt) return "未知时间";
  const date = new Date(savedAt);
  if (Number.isNaN(date.getTime())) return savedAt;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// ---------------------------------------------------------------------------
// @deprecated 仅保留给尚未在阶段 7 清理的旧文件编译兼容；新外壳禁止使用
// ---------------------------------------------------------------------------

/** @deprecated 阶段 7 随旧底图文件一并清理。 */
export function createClientDefaultBasemap(): WorldMapBasemap {
  return {
    mode: "free",
    style: "modern",
    fantasySeed: 42109,
    fantasyPreset: "nine-provinces",
    seaLevel: 0.46,
    showFactionTerritories: true,
    worldWidth: 2000,
    worldHeight: 1000,
  };
}
