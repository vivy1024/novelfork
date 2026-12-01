/**
 * 世界地图数据模型（阶段 3A）。
 *
 * 唯一权威文件是每书一份 `<bookRoot>/story/world-map.json`，schemaVersion=1。
 * 设计取向：全部实体都是可序列化的确定性数据，空间查询引擎（spatial-query.ts）
 * 基于这些纯数据做可复现计算；视觉锚点字段为阶段 4 预留，不参与寻路。
 */

import { z } from "zod";

// ---------------------------------------------------------------------------
// 基础枚举
// ---------------------------------------------------------------------------

/** 出行方式：影响速度与地形适配。飞剑/坐骑之外的步行、骑行、御剑、舟车为网文常见档。 */
export const TRAVEL_MODES = ["walk", "ride", "flight", "boat"] as const;
export type TravelMode = (typeof TRAVEL_MODES)[number];

export const TRAVEL_MODE_LABELS: Readonly<Record<TravelMode, string>> = {
  walk: "步行",
  ride: "骑行",
  flight: "御剑飞行",
  boat: "舟车水路",
};

export const LOCATION_KINDS = ["capital", "city", "sect", "dungeon", "wilderness", "landmark", "port", "custom"] as const;
export type WorldLocationKind = (typeof LOCATION_KINDS)[number];

export const TERRAIN_TYPES = ["road", "mountain", "sea", "air", "portal", "secret", "blocked"] as const;
export type WorldRouteTerrain = (typeof TERRAIN_TYPES)[number];

export const TERRAIN_LABELS: Readonly<Record<WorldRouteTerrain, string>> = {
  road: "官道/陆路",
  mountain: "山路",
  sea: "海路",
  air: "空路",
  portal: "传送阵",
  secret: "密道",
  blocked: "封锁",
};

export const FACTION_STANCES = ["ally", "neutral", "rival", "war", "vassal"] as const;
export type FactionStance = (typeof FACTION_STANCES)[number];

export const FACTION_STANCE_LABELS: Readonly<Record<FactionStance, string>> = {
  ally: "同盟",
  neutral: "中立",
  rival: "敌对竞争",
  war: "交战",
  vassal: "附庸",
};

// ---------------------------------------------------------------------------
// 比例尺
// ---------------------------------------------------------------------------

export const WORLD_MAP_DISTANCE_UNITS = ["km", "li", "day_walk"] as const;
export type WorldMapDistanceUnit = (typeof WORLD_MAP_DISTANCE_UNITS)[number];

/**
 * 比例尺配置。pixelsPerUnit 是画布坐标（像素）与真实单位的换算：
 * 图上 1 个单位距离 = pixelsPerUnit 像素。默认速度表单位是「每小时多少 scale.unit」，
 * 用来在缺少显式 travelHoursByMode 时按距离折算耗时。
 */
export const WorldMapScaleSchema = z.object({
  unit: z.enum(WORLD_MAP_DISTANCE_UNITS).default("km"),
  /** 每单位（scale.unit）在画布上对应的像素数，必须为正。 */
  pixelsPerUnit: z.number().positive().default(1),
  /**
   * 各出行方式的默认速度（单位：scale.unit / 小时）。
   * 数值偏写实参考：步行 4km/h、骑行 15km/h、舟车 8km/h、御剑（虚构）默认很高。
   */
  travelSpeeds: z.object({
    walk: z.number().positive(),
    ride: z.number().positive(),
    flight: z.number().positive(),
    boat: z.number().positive(),
  }).strict(),
}).strict();

export type WorldMapScale = z.infer<typeof WorldMapScaleSchema>;

export function createDefaultWorldMapScale(): WorldMapScale {
  return {
    unit: "km",
    pixelsPerUnit: 1,
    travelSpeeds: {
      walk: 4,
      ride: 15,
      flight: 120,
      boat: 8,
    },
  };
}

// ---------------------------------------------------------------------------
// 区域（大洲/域/板块）
// ---------------------------------------------------------------------------

export const WorldRegionSchema = z.object({
  id: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2_000).optional(),
  color: z.string().trim().max(40).optional(),
  /** 画布上的区域外接框（像素坐标），用于区域圈选渲染；可缺省。 */
  bounds: z.object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().positive(),
    height: z.number().positive(),
  }).strict().optional(),
  parentRegionId: z.string().trim().min(1).max(120).optional(),
  /** 对应经纬条目 id（locations/世界模型分类），保证设定单一权威。 */
  jingweiEntryId: z.string().trim().min(1).max(120).optional(),
}).strict();

export type WorldRegion = z.infer<typeof WorldRegionSchema>;

// ---------------------------------------------------------------------------
// 地点节点
// ---------------------------------------------------------------------------

export const WorldLocationVisualAnchorSchema = z.object({
  palette: z.array(z.string().trim().min(1).max(40)).max(8).optional(),
  atmosphere: z.string().trim().max(400).optional(),
  imageUrl: z.string().trim().max(600).optional(),
  promptHint: z.string().trim().max(600).optional(),
}).strict();

export const WORLD_MAP_BASEMAP_MODES = ["earth", "fantasy", "custom-image", "free"] as const;
export type WorldMapBasemapMode = (typeof WORLD_MAP_BASEMAP_MODES)[number];

export const FANTASY_LANDFORM_PRESETS = ["continent", "nine-provinces", "archipelago", "twin-continents", "inland-sea"] as const;
export type FantasyLandformPreset = (typeof FANTASY_LANDFORM_PRESETS)[number];

export const WORLD_MAP_VISUAL_STYLES = ["parchment", "ink", "modern"] as const;
export type WorldMapVisualStyle = (typeof WORLD_MAP_VISUAL_STYLES)[number];

export const EarthTilesConfigSchema = z.object({
  enabled: z.boolean().default(false),
  urlTemplate: z.string().trim().max(400).regex(/^https:\/\/.*\{z\}.*\{x\}.*\{y\}/u, "在线瓦片模板必须是包含 {z}、{x}、{y} 的 https:// URL"),
  attribution: z.string().trim().min(1).max(200),
  maxZoom: z.number().int().min(1).max(19).default(12),
}).strict();

export type EarthTilesConfig = z.infer<typeof EarthTilesConfigSchema>;

export const GeoBoundsSchema = z.object({
  west: z.number().min(-180).max(180),
  south: z.number().min(-85).max(85),
  east: z.number().min(-180).max(180),
  north: z.number().min(-85).max(85),
}).strict();

export type GeoBounds = z.infer<typeof GeoBoundsSchema>;

/** 底图配置：决定画布底层呈现（真实地球 / 程序化架空大陆 / 自定义底图 / 自由拓扑）。 */
export const WorldMapBasemapSchema = z.object({
  mode: z.enum(WORLD_MAP_BASEMAP_MODES).default("earth"),
  style: z.enum(WORLD_MAP_VISUAL_STYLES).default("modern"),
  /** 架空大陆模式：确定性随机种子与形制参数，仅占几十字节即可复现整片大陆。 */
  fantasySeed: z.number().int().min(1).max(2_147_483_647).default(42109),
  fantasyPreset: z.enum(FANTASY_LANDFORM_PRESETS).default("nine-provinces"),
  /** 海平面水位 [0.25, 0.72]，越高海域越大。 */
  seaLevel: z.number().min(0.25).max(0.72).default(0.46),
  /** 是否在陆地上叠加势力领地柔和染色。 */
  showFactionTerritories: z.boolean().default(true),
  /** 可选：作者自备 HTTPS XYZ 瓦片源（等距圆柱条带重投影叠加，离线降级本地矢量）。 */
  earthTiles: EarthTilesConfigSchema.optional(),
  /** 自定义底图文件名（位于 `<bookRoot>/story/world-map-assets/<fileName>`）。 */
  customImageFile: z.string().trim().min(1).max(200).optional(),
  /** 统一媒体资产库底图 ID（位于 `<bookRoot>/story/media-assets/`，Slice 2C）。 */
  customImageAssetId: z.string().trim().regex(/^ma_[a-z0-9]+_[a-f0-9]{8}$/u).optional(),
  customImageWidth: z.number().int().min(100).max(16_000).optional(),
  customImageHeight: z.number().int().min(100).max(16_000).optional(),
  /** 世界坐标系尺寸（用于地球投影、架空大陆与自定义底图对齐）。 */
  worldWidth: z.number().int().min(600).max(8_000).default(2_000),
  worldHeight: z.number().int().min(400).max(6_000).default(1_000),
}).strict();

export type WorldMapBasemap = z.infer<typeof WorldMapBasemapSchema>;

/**
 * 新建地图的默认底图（阶段 0 返工后）：空白自由画布 "free"，
 * 不再默认真实地球（仙侠世界被丢到北美正是默认 earth 引起的）。
 * 注意：`WorldMapBasemapSchema.mode` 的 zod 缺省仍保留 "earth" 不动——
 * 那是「旧文档反序列化」的兼容语义：basemap 对象存在但缺 mode 的文档全部诞生于
 * earth 为唯一底图的时代，必须继续按 earth 解析；「新建默认」只由本函数决定。
 */
export function createDefaultWorldMapBasemap(): WorldMapBasemap {
  return {
    mode: "free",
    style: "modern",
    fantasySeed: 42109,
    fantasyPreset: "nine-provinces",
    seaLevel: 0.46,
    showFactionTerritories: true,
    worldWidth: 2_000,
    worldHeight: 1_000,
  };
}

export const MapProvenanceSchema = z.object({
  source: z.enum(["author", "ai", "layout"]),
  status: z.enum(["confirmed", "needs-review"]),
  toolUseId: z.string().trim().max(120).optional(),
  reason: z.string().trim().max(400).optional(),
}).strict();

export type MapProvenance = z.infer<typeof MapProvenanceSchema>;

export const WorldLocationGeoSchema = z.object({
  lat: z.number().min(-85).max(85),
  lng: z.number().min(-180).max(180),
}).strict();

export type WorldLocationGeo = z.infer<typeof WorldLocationGeoSchema>;

export const LocationDisclosureOverrideSchema = z.object({
  rumoredFromChapter: z.number().int().positive().optional(),
  revealedFromChapter: z.number().int().positive().optional(),
}).strict();

export type LocationDisclosureOverride = z.infer<typeof LocationDisclosureOverrideSchema>;

export const LocationRelativePinSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
}).strict();

export type LocationRelativePin = z.infer<typeof LocationRelativePinSchema>;

export const LocationSubmapSchema = z.object({
  frameWidth: z.number().int().min(400).max(8_000).default(1_000),
  frameHeight: z.number().int().min(300).max(6_000).default(700),
  basemap: WorldMapBasemapSchema.optional(),
  /** 可选地理范围（设置后允许该子图采用 earth 模式，并以 geo 作为子地点坐标唯一权威源）。 */
  geoBounds: GeoBoundsSchema.optional(),
}).strict();

export type LocationSubmap = z.infer<typeof LocationSubmapSchema>;

export const WorldLocationNodeSchema = z.object({
  id: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(200),
  kind: z.enum(LOCATION_KINDS),
  /** 画布坐标（像素）。 */
  x: z.number().finite(),
  y: z.number().finite(),
  /** 真实地球经纬度（earth 模式下用于 Haversine 真实球面测距与自动投影定位）。 */
  geo: WorldLocationGeoSchema.optional(),
  /** 非地球自定义底图子图内的 0~1 归一化坐标（切换不同分辨率底图时不漂移）。 */
  relativePin: LocationRelativePinSchema.optional(),
  /** 地点包含树父节点（如「议事大殿」→「青云宗」→「青云城」），支持子图钻取与跨层寻路/在场继承。 */
  parentLocationId: z.string().trim().min(1).max(120).optional(),
  regionId: z.string().trim().min(1).max(120).optional(),
  /** 驻留/控制该地点的势力 id（FactionTerritory.id）。 */
  factionId: z.string().trim().min(1).max(120).optional(),
  jingweiEntryId: z.string().trim().min(1).max(120).optional(),
  summary: z.string().trim().max(2_000).optional(),
  tags: z.array(z.string().trim().min(1).max(80)).max(30).optional(),
  visualAnchor: WorldLocationVisualAnchorSchema.optional(),
  /** 节点来源与审核状态；缺省视为作者已确认（保护历史数据坐标不被 AI 覆盖）。 */
  provenance: MapProvenanceSchema.optional(),
  /** 仅未绑定经纬条目的纯地图地点可用的披露章覆写（已绑定经纬时必须在经纬条目里设置）。 */
  disclosure: LocationDisclosureOverrideSchema.optional(),
  /** 钻取进入此地点内部时的子图画幅与独立底图配置。 */
  submap: LocationSubmapSchema.optional(),
}).strict();

export type WorldLocationNode = z.infer<typeof WorldLocationNodeSchema>;
export type WorldLocationVisualAnchor = z.infer<typeof WorldLocationVisualAnchorSchema>;

// ---------------------------------------------------------------------------
// 路径/航线/传送阵
// ---------------------------------------------------------------------------

export const WorldRouteEdgeSchema = z.object({
  id: z.string().trim().min(1).max(120),
  fromLocationId: z.string().trim().min(1).max(120),
  toLocationId: z.string().trim().min(1).max(120),
  label: z.string().trim().max(200).optional(),
  /** false 时只允许 from → to。 */
  bidirectional: z.boolean().default(true),
  /** 路段距离，单位默认随 scale.unit；显式 distanceUnit 覆盖。 */
  distance: z.number().positive(),
  distanceUnit: z.enum(["km", "li"]).optional(),
  /** 各出行方式显式耗时（小时）；存在时优先于「距离/速度×地形系数」折算。 */
  travelHoursByMode: z.partialRecord(z.enum(TRAVEL_MODES), z.number().positive()).optional(),
  terrain: z.enum(TERRAIN_TYPES),
  hazardLevel: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]).optional(),
  blockedReason: z.string().trim().max(400).optional(),
  /** 章节可见性窗口：从第 N 章起 / 到第 M 章止该路线存在（含端点）。 */
  validFromChapter: z.number().int().positive().optional(),
  validUntilChapter: z.number().int().positive().optional(),
  /** 路线来源与审核状态；缺省视为作者已确认。 */
  provenance: MapProvenanceSchema.optional(),
}).strict();

export type WorldRouteEdge = z.infer<typeof WorldRouteEdgeSchema>;

// ---------------------------------------------------------------------------
// 势力领地
// ---------------------------------------------------------------------------

export const FactionRelationSchema = z.object({
  targetFactionId: z.string().trim().min(1).max(120),
  stance: z.enum(FACTION_STANCES),
  note: z.string().trim().max(400).optional(),
}).strict();

export const FactionTerritorySchema = z.object({
  id: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(200),
  jingweiEntryId: z.string().trim().min(1).max(120).optional(),
  color: z.string().trim().min(1).max(40),
  capitalLocationId: z.string().trim().min(1).max(120).optional(),
  controlledLocationIds: z.array(z.string().trim().min(1).max(120)).max(500).default([]),
  relations: z.array(FactionRelationSchema).max(100).optional(),
  summary: z.string().trim().max(2_000).optional(),
}).strict();

export type FactionTerritory = z.infer<typeof FactionTerritorySchema>;
export type FactionRelation = z.infer<typeof FactionRelationSchema>;

// ---------------------------------------------------------------------------
// 角色空间锚点
// ---------------------------------------------------------------------------

export const CharacterLocationPinSchema = z.object({
  id: z.string().trim().min(1).max(120),
  characterName: z.string().trim().min(1).max(200),
  jingweiEntryId: z.string().trim().min(1).max(120).optional(),
  locationId: z.string().trim().min(1).max(120),
  chapterNumber: z.number().int().positive(),
  /** 剧情内时刻（相对基准的小时数），同书一致基准即可；用于瞬移检测。 */
  storyTimeHours: z.number().finite().optional(),
  note: z.string().trim().max(400).optional(),
  /** author=作者显式钉的；derived=章后结算/工具推导的。 */
  source: z.enum(["author", "derived"]),
}).strict();

export type CharacterLocationPin = z.infer<typeof CharacterLocationPinSchema>;

// ---------------------------------------------------------------------------
// 51mazi 风格自由绘图 / 图形 / 矢量图章 / 舆图文字标注层
// ---------------------------------------------------------------------------

export const MAP_STAMP_KINDS = [
  "capital",
  "castle",
  "city",
  "village",
  "sect",
  "palace",
  "mountain",
  "forest",
  "lake",
  "desert",
  "port",
  "battlefield",
  "dragon",
  "portal",
] as const;
export type MapStampKind = (typeof MAP_STAMP_KINDS)[number];

export const MAP_SHAPE_TYPES = ["line", "arrow", "rect", "ellipse", "polygon"] as const;
export type MapShapeType = (typeof MAP_SHAPE_TYPES)[number];

export const WorldMapStrokeAnnotationSchema = z.object({
  id: z.string().trim().min(1).max(120),
  kind: z.literal("stroke"),
  /** 压感点列 [x, y, pressure?]（世界坐标）。 */
  points: z.array(z.tuple([z.number().finite(), z.number().finite()]).or(
    z.tuple([z.number().finite(), z.number().finite(), z.number().min(0).max(1)]),
  )).min(2).max(2_000),
  color: z.string().trim().min(1).max(40),
  size: z.number().min(1).max(80),
  opacity: z.number().min(0.05).max(1).default(0.9),
  tool: z.enum(["pen", "highlighter"]).default("pen"),
}).strict();

export const WorldMapShapeAnnotationSchema = z.object({
  id: z.string().trim().min(1).max(120),
  kind: z.literal("shape"),
  shapeType: z.enum(MAP_SHAPE_TYPES),
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite(),
  height: z.number().finite(),
  /** 多边形顶点（世界坐标，仅 shapeType="polygon" 时使用）。 */
  points: z.array(z.tuple([z.number().finite(), z.number().finite()])).max(200).optional(),
  color: z.string().trim().min(1).max(40),
  fillColor: z.string().trim().max(40).optional(),
  strokeWidth: z.number().min(1).max(24).default(2.5),
  opacity: z.number().min(0.05).max(1).default(0.9),
  roughness: z.number().min(0).max(3).default(1.3),
  seed: z.number().int().min(1).max(2_147_483_647).default(1024),
}).strict();

export const WorldMapStampAnnotationSchema = z.object({
  id: z.string().trim().min(1).max(120),
  kind: z.literal("stamp"),
  stampKind: z.enum(MAP_STAMP_KINDS),
  x: z.number().finite(),
  y: z.number().finite(),
  scale: z.number().min(0.3).max(4).default(1),
  rotation: z.number().min(-360).max(360).default(0),
  label: z.string().trim().max(80).optional(),
  color: z.string().trim().max(40).optional(),
  opacity: z.number().min(0.1).max(1).default(0.95),
}).strict();

export const WorldMapTextAnnotationSchema = z.object({
  id: z.string().trim().min(1).max(120),
  kind: z.literal("text"),
  x: z.number().finite(),
  y: z.number().finite(),
  text: z.string().trim().min(1).max(160),
  fontSize: z.number().min(10).max(96).default(22),
  color: z.string().trim().min(1).max(40),
  style: z.enum(["serif", "sans", "banner"]).default("serif"),
  italic: z.boolean().default(false),
  letterSpacing: z.number().min(0).max(24).default(3),
  opacity: z.number().min(0.1).max(1).default(0.92),
}).strict();

export const WorldMapAnnotationSchema = z.discriminatedUnion("kind", [
  WorldMapStrokeAnnotationSchema,
  WorldMapShapeAnnotationSchema,
  WorldMapStampAnnotationSchema,
  WorldMapTextAnnotationSchema,
]);

export type WorldMapStrokeAnnotation = z.infer<typeof WorldMapStrokeAnnotationSchema>;
export type WorldMapShapeAnnotation = z.infer<typeof WorldMapShapeAnnotationSchema>;
export type WorldMapStampAnnotation = z.infer<typeof WorldMapStampAnnotationSchema>;
export type WorldMapTextAnnotation = z.infer<typeof WorldMapTextAnnotationSchema>;
export type WorldMapAnnotation = z.infer<typeof WorldMapAnnotationSchema>;

// ---------------------------------------------------------------------------
// AI 对话制图多版本底图与人工逐字地名核验（Slice 2C）
// ---------------------------------------------------------------------------

export const MAP_RECOGNITION_STATUSES = ["uncertain", "verified", "mismatch", "missing"] as const;
export type MapRecognitionStatus = (typeof MAP_RECOGNITION_STATUSES)[number];

export const MapLocationRecognitionSchema = z.object({
  locationId: z.string().trim().min(1).max(120),
  expectedName: z.string().trim().min(1).max(200),
  status: z.enum(MAP_RECOGNITION_STATUSES).default("uncertain"),
  note: z.string().trim().max(400).optional(),
  verifiedAt: z.number().int().positive().optional(),
}).strict();

export type MapLocationRecognition = z.infer<typeof MapLocationRecognitionSchema>;

export const MapVersionSchema = z.object({
  versionId: z.string().trim().min(1).max(120),
  assetId: z.string().trim().regex(/^ma_[a-z0-9]+_[a-f0-9]{8}$/u),
  label: z.string().trim().min(1).max(200),
  prompt: z.string().max(12_000).optional(),
  style: z.string().trim().max(400).optional(),
  providerId: z.string().trim().max(120).optional(),
  model: z.string().trim().max(200).optional(),
  includeLocationIds: z.array(z.string().trim().min(1).max(120)).max(200).default([]),
  recognitions: z.array(MapLocationRecognitionSchema).max(200).default([]),
  createdAt: z.number().int().positive(),
  createdBy: z.enum(["author", "ai"]).default("ai"),
}).strict();

export type MapVersion = z.infer<typeof MapVersionSchema>;

export const MapScopeLayerSchema = z.object({
  activeVersionId: z.string().trim().min(1).max(120).optional(),
  versions: z.array(MapVersionSchema).max(60).default([]),
}).strict();

export type MapScopeLayer = z.infer<typeof MapScopeLayerSchema>;

// ---------------------------------------------------------------------------
// 整份地图文档
// ---------------------------------------------------------------------------

export const WorldMapDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  scale: WorldMapScaleSchema,
  /** 底图与视觉风格配置；老文档未提供时自动补齐默认配置（不破坏历史 JSON 兼容）。 */
  basemap: WorldMapBasemapSchema.optional(),
  regions: z.array(WorldRegionSchema).max(300).default([]),
  locations: z.array(WorldLocationNodeSchema).max(2_000).default([]),
  edges: z.array(WorldRouteEdgeSchema).max(4_000).default([]),
  factions: z.array(FactionTerritorySchema).max(300).default([]),
  characterPins: z.array(CharacterLocationPinSchema).max(5_000).default([]),
  /** 作者手绘笔触、手绘几何、矢量图章与舆图文字标注层。 */
  annotations: z.array(WorldMapAnnotationSchema).max(2_000).optional(),
  /** 按层级（"root" 或父地点 locationId）归属的多版本 AI 底图与人工核验表（Slice 2C）。 */
  layers: z.record(z.string().trim().min(1).max(120), MapScopeLayerSchema).optional(),
}).strict().superRefine((doc, ctx) => {
  // 引用完整性与唯一性校验：地图是全书空间设定的唯一权威源，
  // 重复 id / 悬空引用会让寻路与体检算出不可复现的结论，必须在入口处拒收。

  const checkUniqueIds = (
    collection: ReadonlyArray<{ readonly id: string }>,
    label: string,
    pathPrefix: PropertyKey[],
  ) => {
    const firstIndexById = new Map<string, number>();
    collection.forEach((item, index) => {
      const first = firstIndexById.get(item.id);
      if (first === undefined) {
        firstIndexById.set(item.id, index);
        return;
      }
      ctx.addIssue({
        code: "custom",
        path: [...pathPrefix, index, "id"],
        message: `${label} id「${item.id}」重复（与第 ${first + 1} 条相同）；每条${label}的 id 必须唯一。`,
      });
    });
  };

  checkUniqueIds(doc.regions, "区域", ["regions"]);
  checkUniqueIds(doc.locations, "地点", ["locations"]);
  checkUniqueIds(doc.edges, "路线", ["edges"]);
  checkUniqueIds(doc.factions, "势力", ["factions"]);
  checkUniqueIds(doc.characterPins, "角色锚点", ["characterPins"]);
  if (doc.annotations) {
    checkUniqueIds(doc.annotations, "地图绘制元素", ["annotations"]);
  }

  const regionIds = new Set(doc.regions.map((region) => region.id));
  const locationIds = new Set(doc.locations.map((loc) => loc.id));
  const factionIds = new Set(doc.factions.map((faction) => faction.id));

  doc.regions.forEach((region, index) => {
    if (region.parentRegionId !== undefined && !regionIds.has(region.parentRegionId)) {
      ctx.addIssue({
        code: "custom",
        path: ["regions", index, "parentRegionId"],
        message: `区域「${region.name}」的父区域 id「${region.parentRegionId}」在 regions 中不存在。`,
      });
    }
  });

  const locationById = new Map(doc.locations.map((loc) => [loc.id, loc]));
  doc.locations.forEach((loc, index) => {
    if (loc.parentLocationId !== undefined) {
      if (loc.parentLocationId === loc.id) {
        ctx.addIssue({
          code: "custom",
          path: ["locations", index, "parentLocationId"],
          message: `地点「${loc.name}」的 parentLocationId 不能指向自身。`,
        });
      } else if (!locationIds.has(loc.parentLocationId)) {
        ctx.addIssue({
          code: "custom",
          path: ["locations", index, "parentLocationId"],
          message: `地点「${loc.name}」的 parentLocationId「${loc.parentLocationId}」在 locations 中不存在。`,
        });
      } else {
        // 防包含树成环
        const seen = new Set<string>([loc.id]);
        let cursor: string | undefined = loc.parentLocationId;
        while (cursor) {
          if (seen.has(cursor)) {
            ctx.addIssue({
              code: "custom",
              path: ["locations", index, "parentLocationId"],
              message: `地点「${loc.name}」的包含层级形成循环引用。`,
            });
            break;
          }
          seen.add(cursor);
          cursor = locationById.get(cursor)?.parentLocationId;
        }
      }
    }
    if (loc.regionId !== undefined && !regionIds.has(loc.regionId)) {
      ctx.addIssue({
        code: "custom",
        path: ["locations", index, "regionId"],
        message: `地点「${loc.name}」的 regionId「${loc.regionId}」在 regions 中不存在。`,
      });
    }
    if (loc.disclosure !== undefined) {
      if (loc.jingweiEntryId) {
        ctx.addIssue({
          code: "custom",
          path: ["locations", index, "disclosure"],
          message: "已绑定经纬条目，揭示章请在经纬条目里设置",
        });
      } else if (
        loc.disclosure.rumoredFromChapter !== undefined
        && loc.disclosure.revealedFromChapter !== undefined
        && loc.disclosure.rumoredFromChapter >= loc.disclosure.revealedFromChapter
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["locations", index, "disclosure", "rumoredFromChapter"],
          message: `地点「${loc.name}」的传闻起始章必须小于揭示起始章。`,
        });
      }
    }
    if (loc.submap?.geoBounds) {
      const gb = loc.submap.geoBounds;
      if (gb.west >= gb.east || gb.south >= gb.north) {
        ctx.addIssue({
          code: "custom",
          path: ["locations", index, "submap", "geoBounds"],
          message: `地点「${loc.name}」的子图地理范围无效（需满足 west < east 且 south < north）。`,
        });
      }
    }
    if (loc.submap?.basemap?.mode === "earth" && !loc.submap.geoBounds) {
      ctx.addIssue({
        code: "custom",
        path: ["locations", index, "submap", "basemap", "mode"],
        message: `地点「${loc.name}」的子图启用 earth 模式时必须提供 geoBounds。`,
      });
    }
    if (loc.factionId !== undefined && !factionIds.has(loc.factionId)) {
      ctx.addIssue({
        code: "custom",
        path: ["locations", index, "factionId"],
        message: `地点「${loc.name}」的 factionId「${loc.factionId}」在 factions 中不存在。`,
      });
    }
  });

  doc.edges.forEach((edge, index) => {
    for (const [field, endpoint] of [["fromLocationId", edge.fromLocationId], ["toLocationId", edge.toLocationId]] as const) {
      if (!locationIds.has(endpoint)) {
        ctx.addIssue({
          code: "custom",
          path: ["edges", index, field],
          message: `路线「${edge.label ?? edge.id}」的 ${field}「${endpoint}」在 locations 中不存在；悬空端点无法参与寻路。`,
        });
      }
    }
    if (edge.validFromChapter !== undefined && edge.validUntilChapter !== undefined
      && edge.validFromChapter > edge.validUntilChapter) {
      ctx.addIssue({
        code: "custom",
        path: ["edges", index, "validFromChapter"],
        message: `路线「${edge.label ?? edge.id}」的可见窗口颠倒：validFromChapter（${edge.validFromChapter}）必须 ≤ validUntilChapter（${edge.validUntilChapter}）。`,
      });
    }
  });

  doc.factions.forEach((faction, index) => {
    if (faction.capitalLocationId !== undefined && !locationIds.has(faction.capitalLocationId)) {
      ctx.addIssue({
        code: "custom",
        path: ["factions", index, "capitalLocationId"],
        message: `势力「${faction.name}」的都城 id「${faction.capitalLocationId}」在 locations 中不存在。`,
      });
    }
    faction.controlledLocationIds.forEach((locationId, controlledIndex) => {
      if (!locationIds.has(locationId)) {
        ctx.addIssue({
          code: "custom",
          path: ["factions", index, "controlledLocationIds", controlledIndex],
          message: `势力「${faction.name}」控制的地点 id「${locationId}」在 locations 中不存在。`,
        });
      }
    });
    (faction.relations ?? []).forEach((relation, relationIndex) => {
      if (!factionIds.has(relation.targetFactionId)) {
        ctx.addIssue({
          code: "custom",
          path: ["factions", index, "relations", relationIndex, "targetFactionId"],
          message: `势力「${faction.name}」的关系目标 id「${relation.targetFactionId}」在 factions 中不存在。`,
        });
      }
    });
  });

  doc.characterPins.forEach((pin, index) => {
    if (!locationIds.has(pin.locationId)) {
      ctx.addIssue({
        code: "custom",
        path: ["characterPins", index, "locationId"],
        message: `角色锚点「${pin.characterName}」（第 ${pin.chapterNumber} 章）的 locationId「${pin.locationId}」在 locations 中不存在。`,
      });
    }
  });

  if (doc.layers) {
    for (const [scopeKey, layer] of Object.entries(doc.layers)) {
      if (scopeKey !== "root" && !locationIds.has(scopeKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["layers", scopeKey],
          message: `地图版本层级「${scopeKey}」在 locations 中不存在（仅允许 "root" 或已存在地点 ID）。`,
        });
      }
      const versionIds = new Set<string>();
      layer.versions.forEach((ver, verIdx) => {
        if (versionIds.has(ver.versionId)) {
          ctx.addIssue({
            code: "custom",
            path: ["layers", scopeKey, "versions", verIdx, "versionId"],
            message: `层级「${scopeKey}」的版本 ID「${ver.versionId}」重复。`,
          });
        }
        versionIds.add(ver.versionId);
        ver.recognitions.forEach((rec, recIdx) => {
          if (!locationIds.has(rec.locationId)) {
            ctx.addIssue({
              code: "custom",
              path: ["layers", scopeKey, "versions", verIdx, "recognitions", recIdx, "locationId"],
              message: `版本「${ver.versionId}」的核验项指向了不存在的地点 ID「${rec.locationId}」。`,
            });
          }
        });
      });
      if (layer.activeVersionId && !versionIds.has(layer.activeVersionId)) {
        ctx.addIssue({
          code: "custom",
          path: ["layers", scopeKey, "activeVersionId"],
          message: `层级「${scopeKey}」的 activeVersionId「${layer.activeVersionId}」不在 versions 列表中。`,
        });
      }
    }
  }
});

export type WorldMapDocument = z.infer<typeof WorldMapDocumentSchema>;

export function createEmptyWorldMap(): WorldMapDocument {
  return {
    schemaVersion: 1,
    scale: createDefaultWorldMapScale(),
    basemap: createDefaultWorldMapBasemap(),
    regions: [],
    locations: [],
    edges: [],
    factions: [],
    characterPins: [],
  };
}
