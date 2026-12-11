/**
 * v1 世界地图文档（schemaVersion=1）的只读 schema 与无损迁移纯函数（返工计划 §3.10 附录 B）。
 *
 * 迁移规则（一条都不能走样）：
 * - earth 模式：v1 的 x/y 没有任何真实世界含义，全部地点进托盘（placement=undefined），
 *   geo 原样收进 legacyGeo（是日后在星球 3D 上落点的「建议坐标」，不进入 v2 坐标权威）；
 * - custom-image / free / fantasy：u = clamp(x / worldWidth, 0, 1)、v = clamp(y / worldHeight, 0, 1)
 *   迁入根图落点；根图图种按模式分别为 picture-2d / sketch-2d / terrain-2d；
 * - 无 parentLocationId 的地点落到根图；有 parentLocationId 的地点因 v2 落点一致性约束
 *   （落点所在图代表的地点必须等于其 parentLocationId）无法静默落到根图——
 *   它们的精确相对位置由 deprecated 透传字段 x/y/relativePin 无损保留，
 *   是否落到根图由 authors 决定，迁移一律进托盘；
 * - 根图在 earth 模式下是一张空白 sketch-2d「旧版地图」，frame.aspect 取 worldWidth/worldHeight；
 * - regions、edges、factions、characterPins、annotations、layers（v1 层级版本表）全部原样保留：
 *   annotations 并入根图 key；layers 的根层（"root"）版本同时复制进根 MapNode.versions；
 * - 全部 id 与 jingweiEntryId / disclosure / provenance 原封不动。
 *
 * 本文件是纯函数模块：不读盘、不写盘，磁盘备份与内存挂载是 store.ts 的职责。
 */

import { z } from "zod";

import {
  createDefaultWorldMapScale,
  DEFAULT_ROOT_MAP_ID,
  WORLD_ATLAS_SCHEMA_VERSION,
  type LocationRelativePin,
  type MapNode,
  type MapProvenance,
  type MapVersion,
  type Pos2D,
  type WorldAtlasDocument,
  type WorldLocationGeo,
  type WorldLocationVisualAnchor,
} from "./types.js";

// ---------------------------------------------------------------------------
// v1 schema（只读，绝不作为写入目标）
// ---------------------------------------------------------------------------

export const WORLD_MAP_V1_BASEMAP_MODES = ["earth", "fantasy", "custom-image", "free"] as const;
export type WorldMapV1BasemapMode = (typeof WORLD_MAP_V1_BASEMAP_MODES)[number];

/** v1 旧名别名（阶段 5 前端桥接与旧测试使用；新代码一律用 WorldMapV1* 前缀名）。 */
export const WORLD_MAP_BASEMAP_MODES = WORLD_MAP_V1_BASEMAP_MODES;
export type WorldMapBasemapMode = WorldMapV1BasemapMode;
export const WORLD_MAP_VISUAL_STYLES = ["parchment", "ink", "modern"] as const;
export type WorldMapVisualStyle = (typeof WORLD_MAP_VISUAL_STYLES)[number];

const EarthTilesConfigV1Schema = z.object({
  enabled: z.boolean().default(false),
  urlTemplate: z.string().trim().max(400),
  attribution: z.string().trim().min(1).max(200),
  maxZoom: z.number().int().min(1).max(19).default(12),
}).strict();

/**
 * v1 底图配置。zod 缺省 mode 保留 "earth" 不动——那是「旧文档反序列化」的兼容语义：
 * basemap 对象存在但缺 mode 的文档全部诞生于 earth 为唯一底图的时代，必须继续按 earth 解析。
 * （阶段 7 删除整个文件。）
 */
export const WorldMapBasemapSchema = z.object({
  mode: z.enum(WORLD_MAP_V1_BASEMAP_MODES).default("earth"),
  style: z.enum(["parchment", "ink", "modern"]).default("modern"),
  fantasySeed: z.number().int().min(1).max(2_147_483_647).default(42109),
  fantasyPreset: z.enum(["continent", "nine-provinces", "archipelago", "twin-continents", "inland-sea"]).default("nine-provinces"),
  seaLevel: z.number().min(0.25).max(0.72).default(0.46),
  showFactionTerritories: z.boolean().default(true),
  earthTiles: EarthTilesConfigV1Schema.optional(),
  customImageFile: z.string().trim().min(1).max(200).optional(),
  customImageAssetId: z.string().trim().regex(/^ma_[a-z0-9]+_[a-f0-9]{8}$/u).optional(),
  customImageWidth: z.number().int().min(100).max(16_000).optional(),
  customImageHeight: z.number().int().min(100).max(16_000).optional(),
  /** 世界坐标系尺寸：非 earth 迁移时 x/y 按它归一化。 */
  worldWidth: z.number().int().min(600).max(8_000).default(2_000),
  worldHeight: z.number().int().min(400).max(6_000).default(1_000),
}).strict();

export type WorldMapBasemap = z.infer<typeof WorldMapBasemapSchema>;

/** 新建期默认底图（旧语义保留给兼容测试与旧前端桥接；v2 新建不再使用它）。 */
export function createDefaultWorldMapBasemap(): WorldMapBasemap {
  return WorldMapBasemapSchema.parse({ mode: "free" });
}

export const GeoBoundsSchema = z.object({
  west: z.number().min(-180).max(180),
  south: z.number().min(-85).max(85),
  east: z.number().min(-180).max(180),
  north: z.number().min(-85).max(85),
}).strict();
export type GeoBounds = z.infer<typeof GeoBoundsSchema>;

export const LocationSubmapSchema = z.object({
  frameWidth: z.number().int().min(400).max(8_000).default(1_000),
  frameHeight: z.number().int().min(300).max(6_000).default(700),
  basemap: WorldMapBasemapSchema.optional(),
  geoBounds: GeoBoundsSchema.optional(),
}).strict();
export type LocationSubmap = z.infer<typeof LocationSubmapSchema>;

const V1LocationSchema = z.object({
  id: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(200),
  kind: z.enum(["capital", "city", "sect", "dungeon", "wilderness", "landmark", "port", "custom"]),
  x: z.number().finite(),
  y: z.number().finite(),
  geo: z.object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) }).strict().optional(),
  relativePin: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict().optional(),
  parentLocationId: z.string().trim().min(1).max(120).optional(),
  regionId: z.string().trim().min(1).max(120).optional(),
  factionId: z.string().trim().min(1).max(120).optional(),
  jingweiEntryId: z.string().trim().min(1).max(120).optional(),
  summary: z.string().trim().max(2_000).optional(),
  tags: z.array(z.string().trim().min(1).max(80)).max(30).optional(),
  visualAnchor: z.object({
    palette: z.array(z.string().trim().min(1).max(40)).max(8).optional(),
    atmosphere: z.string().trim().max(400).optional(),
    imageUrl: z.string().trim().max(600).optional(),
    promptHint: z.string().trim().max(600).optional(),
  }).strict().optional(),
  provenance: z.object({
    source: z.enum(["author", "ai", "layout"]),
    status: z.enum(["confirmed", "needs-review"]),
    toolUseId: z.string().trim().max(120).optional(),
    reason: z.string().trim().max(400).optional(),
  }).strict().optional(),
  disclosure: z.object({
    rumoredFromChapter: z.number().int().positive().optional(),
    revealedFromChapter: z.number().int().positive().optional(),
  }).strict().optional(),
  submap: LocationSubmapSchema.optional(),
}).strict();

export type WorldMapV1Location = z.infer<typeof V1LocationSchema>;

const V1EdgeSchema = z.object({
  id: z.string().trim().min(1).max(120),
  fromLocationId: z.string().trim().min(1).max(120),
  toLocationId: z.string().trim().min(1).max(120),
  label: z.string().trim().max(200).optional(),
  bidirectional: z.boolean().default(true),
  distance: z.number().positive(),
  distanceUnit: z.enum(["km", "li", "day_walk"]).optional(),
  travelHoursByMode: z.partialRecord(z.enum(["walk", "ride", "flight", "boat"]), z.number().positive()).optional(),
  terrain: z.enum(["road", "mountain", "sea", "air", "portal", "secret", "blocked"]),
  hazardLevel: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]).optional(),
  blockedReason: z.string().trim().max(400).optional(),
  validFromChapter: z.number().int().positive().optional(),
  validUntilChapter: z.number().int().positive().optional(),
  provenance: z.object({
    source: z.enum(["author", "ai", "layout"]),
    status: z.enum(["confirmed", "needs-review"]),
    toolUseId: z.string().trim().max(120).optional(),
    reason: z.string().trim().max(400).optional(),
  }).strict().optional(),
}).strict();

const V1RegionSchema = z.object({
  id: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2_000).optional(),
  color: z.string().trim().max(40).optional(),
  bounds: z.object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().positive(),
    height: z.number().positive(),
  }).strict().optional(),
  parentRegionId: z.string().trim().min(1).max(120).optional(),
  jingweiEntryId: z.string().trim().min(1).max(120).optional(),
}).strict();

const V1FactionSchema = z.object({
  id: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(200),
  jingweiEntryId: z.string().trim().min(1).max(120).optional(),
  color: z.string().trim().min(1).max(40),
  capitalLocationId: z.string().trim().min(1).max(120).optional(),
  controlledLocationIds: z.array(z.string().trim().min(1).max(120)).max(500).default([]),
  relations: z.array(z.object({
    targetFactionId: z.string().trim().min(1).max(120),
    stance: z.enum(["ally", "neutral", "rival", "war", "vassal"]),
    note: z.string().trim().max(400).optional(),
  }).strict()).max(100).optional(),
  summary: z.string().trim().max(2_000).optional(),
}).strict();

const V1CharacterPinSchema = z.object({
  id: z.string().trim().min(1).max(120),
  characterName: z.string().trim().min(1).max(200),
  jingweiEntryId: z.string().trim().min(1).max(120).optional(),
  locationId: z.string().trim().min(1).max(120),
  chapterNumber: z.number().int().positive(),
  storyTimeHours: z.number().finite().optional(),
  note: z.string().trim().max(400).optional(),
  source: z.enum(["author", "derived"]),
}).strict();

const V1ScaleSchema = z.object({
  unit: z.enum(["km", "li", "day_walk"]).default("km"),
  pixelsPerUnit: z.number().positive().default(1),
  travelSpeeds: z.object({
    walk: z.number().positive(),
    ride: z.number().positive(),
    flight: z.number().positive(),
    boat: z.number().positive(),
  }).strict(),
}).strict();

const V1MapVersionSchema = z.object({
  versionId: z.string().trim().min(1).max(120),
  assetId: z.string().trim().regex(/^ma_[a-z0-9]+_[a-f0-9]{8}$/u),
  label: z.string().trim().min(1).max(200),
  prompt: z.string().max(12_000).optional(),
  style: z.string().trim().max(400).optional(),
  providerId: z.string().trim().max(120).optional(),
  model: z.string().trim().max(200).optional(),
  includeLocationIds: z.array(z.string().trim().min(1).max(120)).max(200).default([]),
  recognitions: z.array(z.object({
    locationId: z.string().trim().min(1).max(120),
    expectedName: z.string().trim().min(1).max(200),
    status: z.enum(["uncertain", "verified", "mismatch", "missing"]).default("uncertain"),
    note: z.string().trim().max(400).optional(),
    verifiedAt: z.number().int().positive().optional(),
  }).strict()).max(200).default([]),
  createdAt: z.number().int().positive(),
  createdBy: z.enum(["author", "ai"]).default("ai"),
}).strict();

const V1ScopeLayerSchema = z.object({
  activeVersionId: z.string().trim().min(1).max(120).optional(),
  versions: z.array(V1MapVersionSchema).max(60).default([]),
}).strict();

/**
 * v1 标注层：v1 文档上 annotations 是一整个数组（不按键分组）。
 * 元素 schema 与 v2 相同，迁移时整体并入根图 key。
 */
const V1AnnotationSchema = z.object({
  id: z.string().trim().min(1).max(120),
  kind: z.enum(["stroke", "shape", "stamp", "text"]),
}).loose();

/**
 * v1 整份文档（schemaVersion=1）。loose 模式：v1 中期产物可能有零星额外字段，
 * 迁移只搬运已知字段，但解析不能因未知字段失败——v1 schema 本来就是给人读的。
 */
export const WorldMapV1DocumentSchema = z.object({
  schemaVersion: z.literal(1),
  basemap: WorldMapBasemapSchema,
  scale: V1ScaleSchema,
  regions: z.array(V1RegionSchema).max(300).default([]),
  locations: z.array(V1LocationSchema).max(2_000).default([]),
  edges: z.array(V1EdgeSchema).max(4_000).default([]),
  factions: z.array(V1FactionSchema).max(300).default([]),
  characterPins: z.array(V1CharacterPinSchema).max(5_000).default([]),
  annotations: z.array(V1AnnotationSchema).max(4_000).default([]),
  layers: z.record(z.string().trim().min(1).max(120), V1ScopeLayerSchema).optional(),
}).loose();

export type WorldMapV1Document = z.infer<typeof WorldMapV1DocumentSchema>;

// ---------------------------------------------------------------------------
// 迁移
// ---------------------------------------------------------------------------

export interface V1MigrationResult {
  readonly atlas: WorldAtlasDocument;
  readonly stats: {
    readonly basemapMode: WorldMapV1BasemapMode;
    readonly totalLocations: number;
    /** 落到根图的地点数（仅非 earth 且无 parentLocationId 的地点）。 */
    readonly placedLocations: number;
    /** 因 earth 模式或包含父级而进托盘的地点数。 */
    readonly trayLocations: number;
  };
}

const MODE_TO_ROOT_KIND: Readonly<Record<Exclude<WorldMapV1BasemapMode, "earth">, "picture-2d" | "sketch-2d" | "terrain-2d">> = {
  "custom-image": "picture-2d",
  free: "sketch-2d",
  fantasy: "terrain-2d",
};

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * 无损迁移 v1 → v2（纯函数）。输入是已经过 WorldMapV1DocumentSchema 解析的文档。
 * 永不抛业务错：v1 schema 已保证结构合法，迁移只是搬运与重排。
 */
export function migrateV1ToV2(v1: WorldMapV1Document): V1MigrationResult {
  const isEarth = v1.basemap.mode === "earth";
  const rootKind = isEarth ? "sketch-2d" : MODE_TO_ROOT_KIND[v1.basemap.mode as Exclude<WorldMapV1BasemapMode, "earth">] ?? "sketch-2d";
  const rootAspect = v1.basemap.worldWidth / v1.basemap.worldHeight;

  // v1 根层（"root"）的版本表复制进根 MapNode；location 作用域的版本由 layers 镜像字段无损保留。
  const rootLayer = v1.layers?.["root"];
  const rootVersions: MapVersion[] = (rootLayer?.versions ?? []).map((ver) => ({ ...ver }));

  const rootMap: MapNode = {
    id: DEFAULT_ROOT_MAP_ID,
    name: "旧版地图",
    scaleTier: "region",
    kind: rootKind,
    frame: { kind: "2d", aspect: Math.max(0.1, rootAspect), northUp: true },
    versions: rootVersions,
    ...(rootLayer?.activeVersionId ? { activeVersionId: rootLayer.activeVersionId } : {}),
  };

  // 非根层子图历史版本无损迁移：v1 的 location 作用域 layers（多版本 AI 制图记录）
  // 必须挂到 v2 对应的子图 MapNode 上，否则迁移后作者再也打不开自己画过的子图底图版本。
  // v1 里「有子图」的信号：location.submap 存在，或 layers 里有以该 locationId 为键的非空版本表。
  const layerScopeEntries = Object.entries(v1.layers ?? {}).filter(([key]) => key !== "root");
  const submapLocationIds = new Set<string>();
  for (const loc of v1.locations) {
    if (loc.submap !== undefined) submapLocationIds.add(loc.id);
  }
  for (const [key, layer] of layerScopeEntries) {
    if ((layer.versions?.length ?? 0) > 0) submapLocationIds.add(key);
  }
  const childMaps: MapNode[] = [];
  const locationById = new Map(v1.locations.map((loc) => [loc.id, loc]));
  for (const locationId of submapLocationIds) {
    const loc = locationById.get(locationId);
    if (!loc) continue; // layers 键悬空（v1 数据损坏）时镜像字段仍保留在 doc.layers，不捏造子图
    const scopeLayer = v1.layers?.[locationId];
    const childVersions: MapVersion[] = (scopeLayer?.versions ?? []).map((ver) => ({ ...ver }));
    const submapMode = loc.submap?.basemap?.mode;
    const childKind: MapNode["kind"] = submapMode && submapMode !== "earth"
      ? MODE_TO_ROOT_KIND[submapMode as Exclude<WorldMapV1BasemapMode, "earth">] ?? "sketch-2d"
      : submapMode === "earth" || loc.submap === undefined ? "sketch-2d" : "sketch-2d";
    const subAspect = loc.submap ? loc.submap.frameWidth / Math.max(1, loc.submap.frameHeight) : rootAspect;
    childMaps.push({
      id: `map-v1-sub-${loc.id}`,
      name: `${loc.name}（旧版子图）`,
      parentMapId: rootMap.id,
      representsLocationId: loc.id,
      scaleTier: "site",
      kind: childKind,
      frame: { kind: "2d", aspect: Math.max(0.1, subAspect), northUp: true },
      versions: childVersions,
      ...(scopeLayer?.activeVersionId ? { activeVersionId: scopeLayer.activeVersionId } : {}),
    });
  }

  let placed = 0;
  let tray = 0;
  const childMapByRepresentsId = new Map(childMaps.map((m) => [m.representsLocationId!, m]));
  const locations = v1.locations.map((loc) => {
    const base: Record<string, unknown> = {
      id: loc.id,
      name: loc.name,
      kind: loc.kind,
      // v1 的 x/y/relativePin/submap/geo 原样收进 deprecated 透传字段：旧前端可继续渲染，
      // 任何落点信息都不会因迁移而丢失。
      x: loc.x,
      y: loc.y,
    };
    if (loc.parentLocationId !== undefined) base.parentLocationId = loc.parentLocationId;
    if (loc.relativePin !== undefined) base.relativePin = loc.relativePin as LocationRelativePin;
    if (loc.submap !== undefined) base.submap = JSON.parse(JSON.stringify(loc.submap)) as Record<string, unknown>;
    if (loc.regionId !== undefined) base.regionId = loc.regionId;
    if (loc.factionId !== undefined) base.factionId = loc.factionId;
    if (loc.jingweiEntryId !== undefined) base.jingweiEntryId = loc.jingweiEntryId;
    if (loc.summary !== undefined) base.summary = loc.summary;
    if (loc.tags !== undefined) base.tags = loc.tags;
    if (loc.visualAnchor !== undefined) base.visualAnchor = loc.visualAnchor as WorldLocationVisualAnchor;
    if (loc.provenance !== undefined) base.provenance = loc.provenance as MapProvenance;
    if (loc.disclosure !== undefined) base.disclosure = loc.disclosure;
    if (loc.geo !== undefined) {
      base.geo = loc.geo as WorldLocationGeo;
      base.legacyGeo = loc.geo as WorldLocationGeo;
    }

    if (isEarth) {
      // earth：x/y 没有真实世界含义，一律托盘；geo 已收进 legacyGeo。
      tray += 1;
    } else if (loc.parentLocationId !== undefined) {
      // 有父地点：若父地点迁出了子图（representsLocationId === parentLocationId，落点一致性天然成立），
      // 用 v1 relativePin 把它落回子图；没有 relativePin 或没有子图才进托盘。
      const childMap = childMapByRepresentsId.get(loc.parentLocationId);
      if (childMap && loc.relativePin) {
        base.placement = { mapId: childMap.id, pos: { u: clamp01(loc.relativePin.x), v: clamp01(loc.relativePin.y) } };
        placed += 1;
      } else {
        tray += 1;
      }
    } else {
      const pos: Pos2D = {
        u: clamp01(loc.x / v1.basemap.worldWidth),
        v: clamp01(loc.y / v1.basemap.worldHeight),
      };
      base.placement = { mapId: rootMap.id, pos };
      placed += 1;
    }
    return base;
  });

  // 标注：v1 是单一数组，v2 按图分组——全部并入根图。
  const annotations: Record<string, unknown[]> = {};
  if (v1.annotations.length > 0) {
    annotations[rootMap.id] = v1.annotations.map((ann) => JSON.parse(JSON.stringify(ann)) as unknown);
  }

  // basemap 原样收进 deprecated 透传（含 worldWidth/worldHeight/fantasySeed 等全部参数）。
  const basemapPassthrough = JSON.parse(JSON.stringify(v1.basemap)) as Record<string, unknown>;

  const atlas: WorldAtlasDocument = {
    schemaVersion: WORLD_ATLAS_SCHEMA_VERSION,
    scale: createDefaultWorldMapScale({
      unit: v1.scale.unit,
      pixelsPerUnit: v1.scale.pixelsPerUnit,
      travelSpeeds: { ...v1.scale.travelSpeeds },
    }),
    rootMapId: rootMap.id,
    maps: [rootMap, ...childMaps],
    archivedMaps: [],
    regions: v1.regions.map((region) => ({ ...region })),
    locations: locations as unknown as WorldAtlasDocument["locations"],
    edges: v1.edges.map((edge) => ({ ...edge })),
    factions: v1.factions.map((faction) => ({ ...faction })),
    zones: [],
    characterPins: v1.characterPins.map((pin) => ({ ...pin })),
    voyages: [],
    stages: [],
    annotations: annotations as WorldAtlasDocument["annotations"],
    ...(v1.layers ? { layers: JSON.parse(JSON.stringify(v1.layers)) as WorldAtlasDocument["layers"] } : {}),
    basemap: basemapPassthrough,
  };

  return {
    atlas,
    stats: {
      basemapMode: v1.basemap.mode,
      totalLocations: v1.locations.length,
      placedLocations: placed,
      trayLocations: tray,
    },
  };
}
