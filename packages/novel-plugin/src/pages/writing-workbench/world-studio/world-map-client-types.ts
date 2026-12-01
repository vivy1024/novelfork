/**
 * 世界地图前端类型契约 —— 直接对齐后端 `engine/world-map` 与 `/api/books/:bookId/world-map` 路由。
 */

import type {
  CharacterLocationPin,
  FactionRelation,
  FactionStance,
  FactionTerritory,
  FantasyLandformPreset,
  MapShapeType,
  MapStampKind,
  TravelMode,
  WorldLocationGeo,
  WorldLocationKind,
  WorldLocationNode,
  WorldMapAnnotation,
  WorldMapBasemap,
  WorldMapBasemapMode,
  WorldMapDocument,
  WorldMapShapeAnnotation,
  WorldMapStampAnnotation,
  WorldMapStrokeAnnotation,
  WorldMapTextAnnotation,
  WorldMapVisualStyle,
  WorldRegion,
  WorldRouteEdge,
  WorldRouteTerrain,
} from "../../../engine/world-map/types";
import type {
  ShortestPathLeg,
  ShortestPathResult,
  SpatialContinuityIssue,
  SpatialContinuityReport,
} from "../../../engine/world-map/spatial-query";
import type { WorldMapHistoryEntry } from "../../../engine/world-map/store";
import type {
  ProjectedCharacterLocation,
  ProjectedFactionRelation,
  WorldProjectionDisclosure,
  WorldProjectionResult,
  WorldTimelineChapterTick,
} from "../../../engine/world-map/world-projection";
import type { DisclosureResolution, DisclosureState } from "../../../engine/disclosure/disclosure-state";

export type {
  CharacterLocationPin,
  DisclosureResolution,
  DisclosureState,
  FactionRelation,
  FactionStance,
  FactionTerritory,
  FantasyLandformPreset,
  MapShapeType,
  MapStampKind,
  ProjectedCharacterLocation,
  ProjectedFactionRelation,
  ShortestPathLeg,
  ShortestPathResult,
  SpatialContinuityIssue,
  SpatialContinuityReport,
  TravelMode,
  WorldLocationGeo,
  WorldLocationKind,
  WorldLocationNode,
  WorldMapAnnotation,
  WorldMapBasemap,
  WorldMapBasemapMode,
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

export interface JingweiSyncCandidate {
  readonly id: string;
  readonly title: string;
  readonly category: string;
}

export interface WorldMapApiGetResponse {
  readonly ok?: boolean;
  readonly map: WorldMapDocument;
  readonly revision: string | null;
  readonly projection?: WorldProjectionResult;
  readonly syncCandidates?: {
    readonly locations: readonly JingweiSyncCandidate[];
    readonly factions: readonly JingweiSyncCandidate[];
  };
}

export interface WorldMapApiProjectionResponse {
  readonly ok?: boolean;
  readonly projection: WorldProjectionResult;
}

export interface WorldMapApiSmartLayoutResponse {
  readonly ok?: boolean;
  readonly map: WorldMapDocument;
  readonly revision: string | null;
  readonly summary: string;
  readonly matchedEarthCities: number;
  readonly addedLocations: number;
  readonly addedEdges: number;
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

export const BASEMAP_MODE_META: Record<WorldMapBasemapMode, { readonly label: string; readonly hint: string }> = {
  earth: { label: "真实地球", hint: "离线全球轮廓 + 城市坐标库 + 球面真实公里测距" },
  fantasy: { label: "架空大陆", hint: "确定性程序化生成大陆、山脉、河流与势力疆域" },
  "custom-image": { label: "自定义底图", hint: "上传自绘/AI 地图图片并支持两点定标尺" },
  free: { label: "自由拓扑", hint: "纯抽象节点网络（副本 / 位面 / 星图）" },
};

export const FANTASY_PRESET_META: Record<FantasyLandformPreset, { readonly label: string }> = {
  "nine-provinces": { label: "九州四海" },
  continent: { label: "单一大洲" },
  archipelago: { label: "破碎群岛" },
  "twin-continents": { label: "东西双陆" },
  "inland-sea": { label: "内海环陆" },
};

export const VISUAL_STYLE_META: Record<WorldMapVisualStyle, { readonly label: string }> = {
  modern: { label: "现代舆图" },
  parchment: { label: "古卷羊皮" },
  ink: { label: "水墨山河" },
};

/**
 * 新建地图的客户端默认底图：与后端 `createDefaultWorldMapBasemap()` 一致，
 * 空白自由画布 "free"，不再默认真实地球（阶段 0 返工）。
 */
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

export interface WorldMapApiSaveResponse {
  readonly ok?: boolean;
  readonly map: WorldMapDocument;
  readonly revision: string | null;
}

export interface WorldMapApiSyncResponse {
  readonly ok?: boolean;
  readonly map: WorldMapDocument;
  readonly revision: string | null;
  readonly addedLocations: readonly WorldLocationNode[];
  readonly addedFactions: readonly FactionTerritory[];
  readonly updatedSummaries?: number;
  readonly changed: boolean;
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
};

export const TERRAIN_META: Record<WorldRouteTerrain, { readonly label: string }> = {
  road: { label: "官道/陆路" },
  mountain: { label: "山路" },
  sea: { label: "海路" },
  air: { label: "空路" },
  portal: { label: "传送阵" },
  secret: { label: "密道" },
  blocked: { label: "封锁中断" },
};

export const FACTION_STANCE_META: Record<FactionStance, { readonly label: string; readonly stroke: string }> = {
  ally: { label: "同盟", stroke: "var(--success, #16a34a)" },
  neutral: { label: "中立", stroke: "var(--muted-foreground, #94a3b8)" },
  rival: { label: "敌对竞争", stroke: "var(--warning, #d97706)" },
  war: { label: "交战", stroke: "var(--destructive, #dc2626)" },
  vassal: { label: "附庸", stroke: "var(--info, #8b5cf6)" },
};

export function createClientEmptyWorldMap(): WorldMapDocument {
  return {
    schemaVersion: 1,
    scale: {
      unit: "km",
      pixelsPerUnit: 1,
      travelSpeeds: { walk: 4, ride: 15, flight: 120, boat: 8 },
    },
    basemap: createClientDefaultBasemap(),
    regions: [],
    locations: [],
    edges: [],
    factions: [],
    characterPins: [],
  };
}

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

export function formatDistanceValue(distance: number | undefined, unit: WorldMapDocument["scale"]["unit"] = "km"): string {
  if (distance === undefined || !Number.isFinite(distance)) return "—";
  const unitLabel = unit === "li" ? "里" : unit === "day_walk" ? "日路程" : "公里";
  if (unit === "km" && distance >= 1000) return `${(distance / 1000).toFixed(2)} 千公里`;
  return `${Number.isInteger(distance) ? distance : distance.toFixed(1)} ${unitLabel}`;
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
