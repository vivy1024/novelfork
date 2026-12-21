/**
 * 世界地图数据模型 v2（分层地图树，schemaVersion=2）。
 *
 * 唯一权威文件仍是每书一份 `<bookRoot>/story/world-map.json`。
 * v2 的核心变化（对照返工计划 §3）：
 * - 一本书不再是「一张画布」，而是一棵 MapNode 地图树：每张图在创建时绑定尺度与图种，
 *   坐标只在所属那张图内有意义（2D 归一化 u/v、星球经纬度、星图 xyz）；
 * - 地点没有 placement 就在「待放置」托盘里，绝不把坐标硬塞进任何画布；
 * - 新增 Voyage（航程）、StageCard（剧情舞台卡）、FactionZone（势力范围多边形）与
 *   archivedMaps（重建/删除的回收站，支撑一步撤销）；
 * - v1（schemaVersion=1）的只读 schema 与无损迁移在 legacy-v1.ts；
 *   本文件保留若干 deprecated 透传字段（x/y/geo/relativePin/submap/layers/basemap），
 *   它们不参与任何 v2 寻路与渲染语义，只为旧前端编译桥接与旧数据无损保留（阶段 7 删除）。
 */

import { z } from "zod";
import { GeoRegistrationSchema } from "./geo-registration.js";

// ---------------------------------------------------------------------------
// 基础枚举
// ---------------------------------------------------------------------------

/** 出行方式：步行、骑行、御剑、舟车之外，v2 增加 ship（飞船/舰船，用于宇宙航程与远洋）。 */
export const TRAVEL_MODES = ["walk", "ride", "flight", "boat", "ship"] as const;
export type TravelMode = (typeof TRAVEL_MODES)[number];

export const TRAVEL_MODE_LABELS: Readonly<Record<TravelMode, string>> = {
  walk: "步行",
  ride: "骑行",
  flight: "御剑飞行",
  boat: "舟车水路",
  ship: "舰船/飞船",
};

export const LOCATION_KINDS = ["capital", "city", "sect", "dungeon", "wilderness", "landmark", "port", "custom"] as const;
export type WorldLocationKind = (typeof LOCATION_KINDS)[number];

/** 路线地形：v2 新增 passage（层间通道）、route-space（星际航线）、jump（跃迁，必须显式耗时）。 */
export const TERRAIN_TYPES = ["road", "mountain", "sea", "air", "portal", "secret", "blocked", "passage", "route-space", "jump"] as const;
export type WorldRouteTerrain = (typeof TERRAIN_TYPES)[number];

/** 程序化架空大陆的形制预设（fantasy-terrain 生成器输入；与底图模式无关，纯引擎概念）。 */
export const FANTASY_LANDFORM_PRESETS = ["continent", "nine-provinces", "archipelago", "twin-continents", "inland-sea"] as const;
export type FantasyLandformPreset = (typeof FANTASY_LANDFORM_PRESETS)[number];

export const TERRAIN_LABELS: Readonly<Record<WorldRouteTerrain, string>> = {
  road: "官道/陆路",
  mountain: "山路",
  sea: "海路",
  air: "空路",
  portal: "传送阵",
  secret: "密道",
  blocked: "封锁",
  passage: "层间通道",
  "route-space": "星际航线",
  jump: "跃迁",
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
// 尺度与图种（建图时绑定，之后只读；绑定表本身在 map-kinds.ts 落地为断言）
// ---------------------------------------------------------------------------

export const SCALE_TIERS = ["galaxy", "star-system", "planet", "continent", "region", "city", "site"] as const;
export type MapScaleTier = (typeof SCALE_TIERS)[number];

export const SCALE_TIER_LABELS: Readonly<Record<MapScaleTier, string>> = {
  galaxy: "星系/银河",
  "star-system": "恒星系",
  planet: "星球",
  continent: "大陆/洲",
  region: "区域",
  city: "城镇",
  site: "场所/建筑",
};

export const MAP_KINDS = ["star-map-3d", "planet-3d", "terrain-2d", "picture-2d", "sketch-2d"] as const;
export type MapKind = (typeof MAP_KINDS)[number];

export const MAP_KIND_LABELS: Readonly<Record<MapKind, string>> = {
  "star-map-3d": "星图（3D）",
  "planet-3d": "星球（3D）",
  "terrain-2d": "地形图（2D）",
  "picture-2d": "图片地图（2D）",
  "sketch-2d": "白纸平面图（2D）",
};

/**
 * 尺度 → 允许的图种（第一个是推荐值）。
 * 只约束「新建/重建」入口（map-write-ops 与路由），不拒绝文档里已存在的组合——
 * v1 迁移过来的根图是 sketch-2d 旧版地图，本身不追求符合新绑定。
 */
export const ALLOWED_KINDS_BY_SCALE: Readonly<Record<MapScaleTier, readonly MapKind[]>> = {
  galaxy: ["star-map-3d"],
  "star-system": ["star-map-3d"],
  planet: ["planet-3d"],
  continent: ["picture-2d", "terrain-2d"],
  region: ["picture-2d", "terrain-2d"],
  city: ["sketch-2d", "picture-2d"],
  site: ["sketch-2d", "picture-2d"],
};

/** 叠层允许的图种（地下、秘境等没有地理约束）。 */
export const STACK_LAYER_ALLOWED_KINDS: readonly MapKind[] = ["sketch-2d", "picture-2d"];

export const MAP_STACK_LAYER_KINDS = ["surface", "underground", "secret-realm", "cave-heaven", "pocket-space", "orbit", "custom"] as const;
export type MapStackLayerKind = (typeof MAP_STACK_LAYER_KINDS)[number];

// ---------------------------------------------------------------------------
// 比例尺
// ---------------------------------------------------------------------------

/** v2 增加 AU（天文单位）与 ly（光年），用于星图上的航线距离标注。 */
export const WORLD_MAP_DISTANCE_UNITS = ["km", "li", "day_walk", "AU", "ly"] as const;
export type WorldMapDistanceUnit = (typeof WORLD_MAP_DISTANCE_UNITS)[number];

/**
 * 比例尺配置。pixelsPerUnit 是 v1 画布坐标的遗留换算，v2 已无画布像素概念但保留字段
 * （旧前端与存量数据兼容）；travelSpeeds 单位是「每小时多少 scale.unit」，
 * ship 故意不给默认值：没设就不做航程检查，只提示「航速未设置」。
 */
export const WorldMapScaleSchema = z.object({
  unit: z.enum(WORLD_MAP_DISTANCE_UNITS).default("km"),
  /** 每单位（scale.unit）在画布上对应的像素数，必须为正（v1 遗留，v2 仅保留兼容）。 */
  pixelsPerUnit: z.number().positive().default(1),
  travelSpeeds: z.object({
    walk: z.number().positive(),
    ride: z.number().positive(),
    flight: z.number().positive(),
    boat: z.number().positive(),
    /** 舰船/飞船巡航速度（scale.unit/小时）。缺省 = 未设置：航程检查跳过，绝不虚构默认数字。 */
    ship: z.number().positive().optional(),
  }).strict(),
}).strict();

export type WorldMapScale = z.infer<typeof WorldMapScaleSchema>;

export function createDefaultWorldMapScale(overrides: Partial<WorldMapScale> = {}): WorldMapScale {
  const base: WorldMapScale = {
    unit: "km",
    pixelsPerUnit: 1,
    travelSpeeds: {
      walk: 4,
      ride: 15,
      flight: 120,
      boat: 8,
    },
  };
  return {
    ...base,
    ...overrides,
    travelSpeeds: {
      ...base.travelSpeeds,
      ...(overrides.travelSpeeds ?? {}),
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
  bounds: z.object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().positive(),
    height: z.number().positive(),
  }).strict().optional(),
  parentRegionId: z.string().trim().min(1).max(120).optional(),
  jingweiEntryId: z.string().trim().min(1).max(120).optional(),
}).strict();

export type WorldRegion = z.infer<typeof WorldRegionSchema>;

// ---------------------------------------------------------------------------
// 通用：经纬度 / 来源 / 披露
// ---------------------------------------------------------------------------

export const WorldLocationVisualAnchorSchema = z.object({
  palette: z.array(z.string().trim().min(1).max(40)).max(8).optional(),
  atmosphere: z.string().trim().max(400).optional(),
  imageUrl: z.string().trim().max(600).optional(),
  promptHint: z.string().trim().max(600).optional(),
}).strict();

export type WorldLocationVisualAnchor = z.infer<typeof WorldLocationVisualAnchorSchema>;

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

/** @deprecated v1 子图归一化坐标；v2 由 placement.pos 取代，仅为无损保留旧数据。 */
export const LocationRelativePinSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
}).strict();

export type LocationRelativePin = z.infer<typeof LocationRelativePinSchema>;

// ---------------------------------------------------------------------------
// 坐标：一个地点只在一张图上有坐标
// ---------------------------------------------------------------------------

/** 2D 图：0–1 归一化坐标，原点左上；换版本/换画幅不漂移。 */
export const Pos2DSchema = z.object({
  u: z.number().min(0).max(1),
  v: z.number().min(0).max(1),
}).strict();
export type Pos2D = z.infer<typeof Pos2DSchema>;

/** 星球：经纬度（等距圆柱语义，lon ∈ [-180,180]，lat ∈ [-85,85]）。 */
export const PosPlanetSchema = z.object({
  lat: z.number().min(-85).max(85),
  lon: z.number().min(-180).max(180),
}).strict();
export type PosPlanet = z.infer<typeof PosPlanetSchema>;

/** 星图：3D 直角坐标，单位跟随所属图的 FrameSpace.unit（AU / ly）。 */
export const PosSpaceSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  z: z.number().finite(),
}).strict();
export type PosSpace = z.infer<typeof PosSpaceSchema>;

export const PosSchema = z.union([Pos2DSchema, PosPlanetSchema, PosSpaceSchema]);
export type Pos = z.infer<typeof PosSchema>;

/** 地点落点：没有 placement 的地点在「待放置」托盘里。 */
export const LocationPlacementSchema = z.object({
  mapId: z.string().trim().min(1).max(120),
  pos: PosSchema,
  /** 落位依据随坐标一起替换；推断状态由 source 派生，不等同于地点本身的审核状态。 */
  source: z.enum(["cbdb", "web", "inferred", "author"]).optional(),
  reference: z.string().trim().min(1).max(400).optional(),
}).strict();
export type LocationPlacement = z.infer<typeof LocationPlacementSchema>;

// ---------------------------------------------------------------------------
// 地点节点
// ---------------------------------------------------------------------------

export const WorldLocationNodeSchema = z.object({
  id: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(200),
  kind: z.enum(LOCATION_KINDS),
  /** 地点包含树父节点（与地图树分开存：地点用 parentLocationId，地图用 parentMapId）。 */
  parentLocationId: z.string().trim().min(1).max(120).optional(),
  /** 落点：缺失即在「待放置」托盘。入口校验要求 maps[placement.mapId].representsLocationId === parentLocationId。 */
  placement: LocationPlacementSchema.optional(),
  /** 飞船、母舰、移动城市（OnlyWorlds 的 vehicle）：本身是地点，也会移动。 */
  isVehicle: z.boolean().optional(),
  /** 可选数值属性（例如场强 1.02 勒），给「按数值着色」专题层用。 */
  attributes: z.record(z.string().trim().min(1).max(80), z.number().finite()).optional(),
  /** v1 earth 模式迁移保留的经纬度：不作为 v2 任何坐标权威，只是日后在星球 3D 上落点的建议。 */
  legacyGeo: WorldLocationGeoSchema.optional(),
  regionId: z.string().trim().min(1).max(120).optional(),
  factionId: z.string().trim().min(1).max(120).optional(),
  jingweiEntryId: z.string().trim().min(1).max(120).optional(),
  summary: z.string().trim().max(2_000).optional(),
  tags: z.array(z.string().trim().min(1).max(80)).max(30).optional(),
  visualAnchor: WorldLocationVisualAnchorSchema.optional(),
  provenance: MapProvenanceSchema.optional(),
  /** 作者在画布上手动摆放过：AI 写入与自动布局不改它的坐标（除非显式 overridePinned）。 */
  pinned: z.boolean().optional(),
  disclosure: LocationDisclosureOverrideSchema.optional(),
  /** 作者逐张核准的试演配图引用。地点可见不代表图片可见；角色、章末与素材版本必须全部匹配。 */
  rehearsalImages: z.array(z.object({
    characterId: z.string().trim().min(1).max(512),
    chapterNumber: z.number().int().positive(),
    assetId: z.string().regex(/^ma_[a-z0-9]+_[a-f0-9]{8}$/u),
    revision: z.number().int().positive(),
  }).strict()).max(200).optional(),

  // ---- deprecated v1 透传字段：不参与 v2 任何语义，仅为无损保留与旧前端编译桥接（阶段 7 删除） ----
  /** @deprecated v1 画布像素坐标；非 earth 迁移时按 worldWidth/worldHeight 换算进 placement，本字段仅旧前端过渡渲染用。 */
  x: z.number().finite().optional(),
  /** @deprecated 同上。 */
  y: z.number().finite().optional(),
  /** @deprecated v1 经纬度（已迁入 legacyGeo）。 */
  geo: WorldLocationGeoSchema.optional(),
  /** @deprecated v1 子图归一化坐标透传。 */
  relativePin: LocationRelativePinSchema.optional(),
  /** @deprecated v1 钻取子图配置透传（v2 由子 MapNode 取代）。 */
  submap: z.record(z.string(), z.unknown()).optional(),
}).strict();

export type WorldLocationNode = z.infer<typeof WorldLocationNodeSchema>;

// ---------------------------------------------------------------------------
// 路径/航线/传送阵/层间通道/跃迁
// ---------------------------------------------------------------------------

export const WorldRouteEdgeSchema = z.object({
  id: z.string().trim().min(1).max(120),
  fromLocationId: z.string().trim().min(1).max(120),
  toLocationId: z.string().trim().min(1).max(120),
  label: z.string().trim().max(200).optional(),
  bidirectional: z.boolean().default(true),
  /** 路段距离，单位默认随 scale.unit；显式 distanceUnit 覆盖（v2 支持 AU/ly/day_walk）。 */
  distance: z.number().positive(),
  distanceUnit: z.enum(WORLD_MAP_DISTANCE_UNITS).optional(),
  /** 各出行方式显式耗时（小时）；存在时优先于「距离/速度×地形系数」折算。jump 地形必须提供。 */
  travelHoursByMode: z.partialRecord(z.enum(TRAVEL_MODES), z.number().positive()).optional(),
  terrain: z.enum(TERRAIN_TYPES),
  hazardLevel: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]).optional(),
  blockedReason: z.string().trim().max(400).optional(),
  validFromChapter: z.number().int().positive().optional(),
  validUntilChapter: z.number().int().positive().optional(),
  provenance: MapProvenanceSchema.optional(),
  /** 作者手工确认过的路线：AI 写入不改它的里程、地形与耗时（除非显式 overridePinned）。 */
  pinned: z.boolean().optional(),
}).strict();

export type WorldRouteEdge = z.infer<typeof WorldRouteEdgeSchema>;

// ---------------------------------------------------------------------------
// 势力领地与势力范围多边形
// ---------------------------------------------------------------------------

export const FactionRelationSchema = z.object({
  targetFactionId: z.string().trim().min(1).max(120),
  stance: z.enum(FACTION_STANCES),
  note: z.string().trim().max(400).optional(),
}).strict();

export type FactionRelation = z.infer<typeof FactionRelationSchema>;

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

/** 势力范围多边形（OnlyWorlds Zone 的思路）：某张图上的有序顶点，带章节有效期。 */
export const FactionZoneSchema = z.object({
  id: z.string().trim().min(1).max(120),
  factionId: z.string().trim().min(1).max(120),
  mapId: z.string().trim().min(1).max(120),
  label: z.string().trim().max(200).optional(),
  /** 有序顶点（2D 归一化 u/v），首尾自动闭合。 */
  points: z.array(Pos2DSchema).min(3).max(400),
  color: z.string().trim().max(40).optional(),
  validFromChapter: z.number().int().positive().optional(),
  validUntilChapter: z.number().int().positive().optional(),
  provenance: MapProvenanceSchema.optional(),
}).strict();

export type FactionZone = z.infer<typeof FactionZoneSchema>;

// ---------------------------------------------------------------------------
// 角色空间锚点
// ---------------------------------------------------------------------------

export const CharacterLocationPinSchema = z.object({
  id: z.string().trim().min(1).max(120),
  characterName: z.string().trim().min(1).max(200),
  jingweiEntryId: z.string().trim().min(1).max(120).optional(),
  locationId: z.string().trim().min(1).max(120),
  chapterNumber: z.number().int().positive(),
  storyTimeHours: z.number().finite().optional(),
  note: z.string().trim().max(400).optional(),
  source: z.enum(["author", "derived"]),
}).strict();

export type CharacterLocationPin = z.infer<typeof CharacterLocationPinSchema>;

// ---------------------------------------------------------------------------
// 航程（宇宙航行，§3.7）
// ---------------------------------------------------------------------------

export const VoyageLegSchema = z.object({
  /** 沿哪条登记航线走（可缺省 = 直线段）。 */
  routeEdgeId: z.string().trim().min(1).max(120).optional(),
  /** 途经点（星图坐标，用于回放轨迹）。 */
  via: z.array(PosSpaceSchema).max(200).optional(),
  mode: z.enum(["cruise", "jump"]),
}).strict();
export type VoyageLeg = z.infer<typeof VoyageLegSchema>;

export const VoyageSchema = z.object({
  id: z.string().trim().min(1).max(120),
  name: z.string().trim().max(200).optional(),
  /** 飞船本身也是地点（isVehicle）。 */
  vesselLocationId: z.string().trim().min(1).max(120).optional(),
  /** 乘员：角色名或经纬条目 id。 */
  passengers: z.array(z.string().trim().min(1).max(200)).max(200).default([]),
  fromLocationId: z.string().trim().min(1).max(120),
  toLocationId: z.string().trim().min(1).max(120),
  departChapter: z.number().int().positive(),
  arriveChapter: z.number().int().positive().optional(),
  /** 剧情时间基准（与 story-time 同一基准的小时数）。 */
  departStoryHours: z.number().finite().optional(),
  durationHours: z.number().positive().optional(),
  legs: z.array(VoyageLegSchema).max(100).default([]),
  provenance: MapProvenanceSchema.optional(),
}).strict();

export type Voyage = z.infer<typeof VoyageSchema>;

// ---------------------------------------------------------------------------
// 剧情舞台卡（换图升级总纲 + 莲花图，§3.8）
// ---------------------------------------------------------------------------

export const StageRivalArcSchema = z.object({
  start: z.string().trim().max(400).optional(),
  develop: z.string().trim().max(400).optional(),
  climax: z.string().trim().max(400).optional(),
  end: z.string().trim().max(400).optional(),
  leadsTo: z.string().trim().max(400).optional(),
}).strict();

export const StageRivalSchema = z.object({
  tier: z.enum(["minor", "major", "final"]),
  name: z.string().trim().min(1).max(200),
  identity: z.string().trim().max(400).optional(),
  grudge: z.string().trim().max(400).optional(),
  arc: StageRivalArcSchema.optional(),
  reward: z.string().trim().max(400).optional(),
}).strict();

export const StageGearSchema = z.object({
  technique: z.string().trim().max(400).optional(),
  weapon: z.string().trim().max(400).optional(),
  armor: z.string().trim().max(400).optional(),
  treasure: z.string().trim().max(400).optional(),
  ranking: z.string().trim().max(400).optional(),
  special: z.string().trim().max(400).optional(),
}).strict();

export const StageCardSchema = z.object({
  id: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(200),
  /** candidate = 拆书/大纲提议待确认；confirmed = 已确认（写前注入只认 confirmed）。 */
  status: z.enum(["candidate", "confirmed"]),
  source: z.enum(["author", "dissect", "outline"]),
  /** 第一张是主图，后面是这个舞台里会跑到的图。 */
  mapIds: z.array(z.string().trim().min(1).max(120)).max(60).default([]),
  /** 莲花图：花瓣舞台指回花芯。 */
  role: z.enum(["main", "hub", "petal"]).default("main"),
  hubStageId: z.string().trim().min(1).max(120).optional(),
  chapterRange: z.object({
    from: z.number().int().positive(),
    to: z.number().int().positive().optional(),
  }).strict(),
  /** 主角境界区间，例如「胎息 → 练气三层」。 */
  protagonistStage: z.string().trim().max(200).optional(),
  powerRange: z.object({
    low: z.string().trim().max(120),
    high: z.string().trim().max(120),
    topCount: z.string().trim().max(120).optional(),
  }).strict().optional(),
  factions: z.array(z.object({
    factionId: z.string().trim().min(1).max(120).optional(),
    name: z.string().trim().min(1).max(200),
    stance: z.string().trim().max(200).optional(),
  }).strict()).max(60).default([]),
  /** 修炼资源在哪。 */
  resources: z.array(z.string().trim().min(1).max(200)).max(60).default([]),
  upgradePath: z.string().trim().max(400).optional(),
  rivals: z.array(StageRivalSchema).max(60).default([]),
  gear: StageGearSchema.optional(),
  coreEvents: z.array(z.string().trim().min(1).max(200)).max(100).default([]),
  /** 换图时给主角留的回原图理由。 */
  returnHook: z.string().trim().max(400).optional(),
  evidenceChapters: z.array(z.number().int().positive()).max(200).default([]),
  provenance: MapProvenanceSchema.optional(),
  /** 作者在检查器中手工修改后自动锁定，AI 写入不再覆盖（缺省 false）。 */
  authorLocked: z.boolean().optional(),
}).strict();

export type StageCard = z.infer<typeof StageCardSchema>;

/** 旧版拆书与大纲自动生成的舞台可能仍标作 candidate；只作当章计划，绝不当作到访证据。 */
export function stageAppliesAt(stage: StageCard, chapter: number): boolean {
  return (stage.status === "confirmed" || stage.source !== "author")
    && stage.chapterRange.from <= chapter && (stage.chapterRange.to ?? Infinity) >= chapter;
}
export type StageRival = z.infer<typeof StageRivalSchema>;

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
// AI 对话制图多版本底图与人工逐字地名核验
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
  /** terrain-2d 的程序生成参数与高程补丁（种子、海平面、笔刷修整记录），保证可复现。 */
  generationParams: z.record(z.string(), z.unknown()).optional(),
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
// 地图节点：坐标系随图种走，建图时定死后只读
// ---------------------------------------------------------------------------

/** 2D 图坐标架：aspect = 宽/高；extentKm 是这张图的实际地理尺寸（直线估算与比例尺用）。 */
export const Frame2DSchema = z.object({
  kind: z.literal("2d"),
  aspect: z.number().positive(),
  extentKm: z.object({
    w: z.number().positive(),
    h: z.number().positive(),
  }).strict().optional(),
  northUp: z.boolean().default(true),
}).strict();
export type Frame2D = z.infer<typeof Frame2DSchema>;

export const FramePlanetSchema = z.object({
  kind: z.literal("planet"),
  radiusKm: z.number().positive(),
  textureKind: z.enum(["bundled-earth", "procedural", "asset"]),
  textureAssetId: z.string().trim().max(120).optional(),
  /** procedural 贴图种子。 */
  textureSeed: z.number().int().min(1).max(2_147_483_647).optional(),
}).strict();
export type FramePlanet = z.infer<typeof FramePlanetSchema>;

export const FrameSpaceSchema = z.object({
  kind: z.literal("space"),
  unit: z.enum(["AU", "ly"]),
  /** 星图半径量级（单位随 unit），用于初始相机与距离环。 */
  extent: z.number().positive(),
}).strict();
export type FrameSpace = z.infer<typeof FrameSpaceSchema>;

export const MapFrameSchema = z.discriminatedUnion("kind", [Frame2DSchema, FramePlanetSchema, FrameSpaceSchema]);
export type MapFrame = z.infer<typeof MapFrameSchema>;

/** 本图在父图上占多大一块：2D 父图存多边形，星球父图存经纬框，星图父图存半径。 */
export const AnchorExtentSchema = z.discriminatedUnion("shape", [
  z.object({
    shape: z.literal("polygon"),
    points: z.array(Pos2DSchema).min(3).max(200),
  }).strict(),
  z.object({
    shape: z.literal("latlon-box"),
    west: z.number().min(-180).max(180),
    south: z.number().min(-85).max(85),
    east: z.number().min(-180).max(180),
    north: z.number().min(-85).max(85),
  }).strict(),
  z.object({
    shape: z.literal("sphere-radius"),
    center: PosSpaceSchema,
    radius: z.number().positive(),
  }).strict(),
]);
export type AnchorExtent = z.infer<typeof AnchorExtentSchema>;

export const MapStackSchema = z.object({
  /** 地表为 0，地下为负数，秘境/洞天为正数。 */
  order: z.number().int().min(-100).max(100),
  layerKind: z.enum(MAP_STACK_LAYER_KINDS),
  label: z.string().trim().min(1).max(80),
  /** 封锁的秘境层：不给层间虚拟边，进入必须走登记的 passage 通道。 */
  sealed: z.boolean().optional(),
}).strict();
export type MapStack = z.infer<typeof MapStackSchema>;

export const MapNodeSchema = z.object({
  id: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(200),
  /** 钻入：上一层是哪张图。 */
  parentMapId: z.string().trim().min(1).max(120).optional(),
  /** 这张图代表哪个地点（根图可以为空）。 */
  representsLocationId: z.string().trim().min(1).max(120).optional(),
  scaleTier: z.enum(SCALE_TIERS),
  /** 图种在建图时定死，之后只读；要换只能走「重建这一层」。 */
  kind: z.enum(MAP_KINDS),
  stack: MapStackSchema.optional(),
  frame: MapFrameSchema,
  /** 仅记录北向平面图与真实地球的配准关系，不替换地点的 placement。 */
  geoRegistration: GeoRegistrationSchema.optional(),
  anchorExtent: AnchorExtentSchema.optional(),
  versions: z.array(MapVersionSchema).max(60).default([]),
  activeVersionId: z.string().trim().min(1).max(120).optional(),
  stageIds: z.array(z.string().trim().min(1).max(120)).max(60).optional(),
  provenance: MapProvenanceSchema.optional(),
  createdAt: z.number().int().positive().optional(),
  /** 「重建这一层」产生的新图记录它替换掉的旧图 id（旧图在 archivedMaps）。 */
  rebuiltFromMapId: z.string().trim().min(1).max(120).optional(),
  /** 归档元数据（仅 archivedMaps 里的图携带）：撤销重建/删除所需的原始落点快照。 */
  archiveMeta: z.object({
    reason: z.enum(["rebuild", "delete"]),
    archivedAt: z.number().int().positive(),
    /** 重建/删除时被改动过落点的地点快照（locationId → 原 placement，null 表示原本在托盘）。 */
    placementSnapshots: z.record(z.string(), LocationPlacementSchema.nullable()).optional(),
    /** 重建时被换算/清空的子图 anchorExtent 快照（childMapId → 原 anchorExtent）。 */
    anchorExtentSnapshots: z.record(z.string(), AnchorExtentSchema.nullable()).optional(),
    /** 重建/删除时被改挂到新图的子图快照（childMapId → 原 parentMapId）。 */
    childReparentSnapshots: z.record(z.string(), z.string().trim().min(1).max(120).optional()).optional(),
    /** 重建产生的新图 id（reason=rebuild 时），撤销重建据此找到要移除的图。 */
    replacementMapId: z.string().trim().min(1).max(120).optional(),
    /** 删除时该图原来的 parentMapId（reason=delete 时），撤销删除据此挂回。 */
    originalParentMapId: z.string().trim().min(1).max(120).optional(),
  }).strict().optional(),
}).strict().refine((map) => !map.geoRegistration || (map.frame.kind === "2d" && map.frame.northUp), {
  path: ["geoRegistration"], message: "地理配准仅适用于北向平面图；星球沿用原经纬度，星图不支持地球配准。",
});

export type MapNode = z.infer<typeof MapNodeSchema>;

// ---------------------------------------------------------------------------
// 整份地图文档（v2）
// ---------------------------------------------------------------------------

export const WORLD_ATLAS_SCHEMA_VERSION = 2;

export const WorldAtlasDocumentSchema = z.object({
  schemaVersion: z.literal(WORLD_ATLAS_SCHEMA_VERSION),
  /** 全书共用的地球参照年代，不替代章节时间，也不把当代底图写入剧情。 */
  futureEarthYear: z.number().int().min(2000).max(9999).optional(),
  scale: WorldMapScaleSchema,
  rootMapId: z.string().trim().min(1).max(120),
  maps: z.array(MapNodeSchema).min(1).max(500),
  /** 重建/删除后的回收站：可一步撤销。 */
  archivedMaps: z.array(MapNodeSchema).max(500).default([]),
  regions: z.array(WorldRegionSchema).max(300).default([]),
  locations: z.array(WorldLocationNodeSchema).max(2_000).default([]),
  edges: z.array(WorldRouteEdgeSchema).max(4_000).default([]),
  factions: z.array(FactionTerritorySchema).max(300).default([]),
  zones: z.array(FactionZoneSchema).max(600).default([]),
  characterPins: z.array(CharacterLocationPinSchema).max(5_000).default([]),
  voyages: z.array(VoyageSchema).max(500).default([]),
  stages: z.array(StageCardSchema).max(200).default([]),
  /** 手绘、图章、文字标注：按图分开存放（key 为 mapId，允许指向 archivedMaps 里的图）。 */
  annotations: z.record(z.string().trim().min(1).max(120), z.array(WorldMapAnnotationSchema).max(2_000)).default({}),
  /** @deprecated v1 层级版本表镜像（world-map-assets 旧前端/旧闭环兼容桥接，阶段 7 删除；权威数据在 MapNode.versions）。 */
  layers: z.record(z.string().trim().min(1).max(120), MapScopeLayerSchema).optional(),
  /** @deprecated v1 底图配置透传，不参与 v2 任何语义。 */
  basemap: z.record(z.string(), z.unknown()).optional(),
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

  checkUniqueIds(doc.maps, "地图", ["maps"]);
  checkUniqueIds(doc.regions, "区域", ["regions"]);
  checkUniqueIds(doc.locations, "地点", ["locations"]);
  checkUniqueIds(doc.edges, "路线", ["edges"]);
  checkUniqueIds(doc.factions, "势力", ["factions"]);
  checkUniqueIds(doc.zones, "势力范围", ["zones"]);
  checkUniqueIds(doc.characterPins, "角色锚点", ["characterPins"]);
  checkUniqueIds(doc.voyages, "航程", ["voyages"]);
  checkUniqueIds(doc.stages, "舞台卡", ["stages"]);

  const activeMapIds = new Set(doc.maps.map((m) => m.id));
  const archivedMapIds = new Set(doc.archivedMaps.map((m) => m.id));
  for (const archived of doc.archivedMaps) {
    if (activeMapIds.has(archived.id)) {
      ctx.addIssue({
        code: "custom",
        path: ["archivedMaps"],
        message: `归档地图「${archived.id}」与在用地图 id 冲突。`,
      });
    }
  }
  const allMapIds = new Set([...activeMapIds, ...archivedMapIds]);

  if (!activeMapIds.has(doc.rootMapId)) {
    ctx.addIssue({
      code: "custom",
      path: ["rootMapId"],
      message: `rootMapId「${doc.rootMapId}」在 maps 中不存在。`,
    });
  }

  const mapById = new Map(doc.maps.map((m) => [m.id, m]));
  const locationIds = new Set(doc.locations.map((loc) => loc.id));
  const regionIds = new Set(doc.regions.map((region) => region.id));
  const factionIds = new Set(doc.factions.map((faction) => faction.id));
  const stageIds = new Set(doc.stages.map((stage) => stage.id));

  // 地图树结构：parentMapId 必须存在、不构成环；根图不得有 parentMapId。
  doc.maps.forEach((mapNode, index) => {
    if (mapNode.parentMapId !== undefined) {
      if (!activeMapIds.has(mapNode.parentMapId)) {
        ctx.addIssue({
          code: "custom",
          path: ["maps", index, "parentMapId"],
          message: `地图「${mapNode.name}」的 parentMapId「${mapNode.parentMapId}」在 maps 中不存在。`,
        });
      } else {
        const seen = new Set<string>([mapNode.id]);
        let cursor: string | undefined = mapNode.parentMapId;
        while (cursor) {
          if (seen.has(cursor)) {
            ctx.addIssue({
              code: "custom",
              path: ["maps", index, "parentMapId"],
              message: `地图「${mapNode.name}」的嵌套层级形成循环引用。`,
            });
            break;
          }
          seen.add(cursor);
          cursor = mapById.get(cursor)?.parentMapId;
        }
      }
    }
    if (mapNode.id === doc.rootMapId && mapNode.parentMapId !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["maps", index, "parentMapId"],
        message: `根图「${mapNode.name}」不能再挂到别的图下面；要加上层请用 wrap-root。`,
      });
    }
    if (mapNode.representsLocationId !== undefined && !locationIds.has(mapNode.representsLocationId)) {
      ctx.addIssue({
        code: "custom",
        path: ["maps", index, "representsLocationId"],
        message: `地图「${mapNode.name}」代表的地点「${mapNode.representsLocationId}」在 locations 中不存在。`,
      });
    }
    if (mapNode.rebuiltFromMapId !== undefined && !archivedMapIds.has(mapNode.rebuiltFromMapId) && !activeMapIds.has(mapNode.rebuiltFromMapId)) {
      ctx.addIssue({
        code: "custom",
        path: ["maps", index, "rebuiltFromMapId"],
        message: `地图「${mapNode.name}」的 rebuiltFromMapId「${mapNode.rebuiltFromMapId}」不存在。`,
      });
    }
    const versionIds = new Set<string>();
    mapNode.versions.forEach((ver, verIdx) => {
      if (versionIds.has(ver.versionId)) {
        ctx.addIssue({
          code: "custom",
          path: ["maps", index, "versions", verIdx, "versionId"],
          message: `地图「${mapNode.name}」的版本 ID「${ver.versionId}」重复。`,
        });
      }
      versionIds.add(ver.versionId);
      ver.recognitions.forEach((rec, recIdx) => {
        if (!locationIds.has(rec.locationId)) {
          ctx.addIssue({
            code: "custom",
            path: ["maps", index, "versions", verIdx, "recognitions", recIdx, "locationId"],
            message: `版本「${ver.versionId}」的核验项指向了不存在的地点 ID「${rec.locationId}」。`,
          });
        }
      });
    });
    if (mapNode.activeVersionId && !versionIds.has(mapNode.activeVersionId)) {
      ctx.addIssue({
        code: "custom",
        path: ["maps", index, "activeVersionId"],
        message: `地图「${mapNode.name}」的 activeVersionId「${mapNode.activeVersionId}」不在 versions 列表中。`,
      });
    }
    (mapNode.stageIds ?? []).forEach((stageId, stageIdx) => {
      if (!stageIds.has(stageId)) {
        ctx.addIssue({
          code: "custom",
          path: ["maps", index, "stageIds", stageIdx],
          message: `地图「${mapNode.name}」关联的舞台卡「${stageId}」在 stages 中不存在。`,
        });
      }
    });
  });

  // 叠层兄弟（同 parentMapId 且同 representsLocationId 且都带 stack）：order 不得重复。
  const stackGroups = new Map<string, Map<string, number>>();
  doc.maps.forEach((mapNode, index) => {
    if (!mapNode.stack) return;
    const groupKey = `${mapNode.parentMapId ?? ""}${mapNode.representsLocationId ?? ""}`;
    const layerKey = `${mapNode.stack.order}`;
    const group = stackGroups.get(groupKey) ?? new Map<string, number>();
    if (group.has(layerKey)) {
      ctx.addIssue({
        code: "custom",
        path: ["maps", index, "stack", "order"],
        message: `地图「${mapNode.name}」的叠层序号 ${mapNode.stack.order} 与同一地点的另一张叠层重复。`,
      });
    }
    group.set(layerKey, index);
    stackGroups.set(groupKey, group);
  });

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
    if (loc.placement !== undefined) {
      const targetMap = mapById.get(loc.placement.mapId);
      if (!targetMap) {
        ctx.addIssue({
          code: "custom",
          path: ["locations", index, "placement", "mapId"],
          message: `地点「${loc.name}」落点指向的地图「${loc.placement.mapId}」不存在；有落点的地点所在图必须是在用地图。`,
        });
      } else {
        if ((targetMap.representsLocationId ?? undefined) !== (loc.parentLocationId ?? undefined)) {
          ctx.addIssue({
            code: "custom",
            path: ["locations", index, "placement", "mapId"],
            message: `地点「${loc.name}」落在「${targetMap.name}」上，但该图代表的地点（${targetMap.representsLocationId ?? "无"}）与其父地点（${loc.parentLocationId ?? "无"}）不一致；请先调整 parentLocationId 或换一张图落位。`,
          });
        }
        // 坐标形状必须匹配所属图的坐标系（frame.kind 就是坐标族）：
        // 2D {u,v} / 星球 {lat,lon} / 星图 {x,y,z}——形状错了坐标就没有任何解释力。
        const posFamily = "u" in loc.placement.pos ? "2d" : "lat" in loc.placement.pos ? "planet" : "space";
        if (posFamily !== targetMap.frame.kind) {
          ctx.addIssue({
            code: "custom",
            path: ["locations", index, "placement", "pos"],
            message: `地点「${loc.name}」的坐标形状（${posFamily}）与图「${targetMap.name}」的坐标系（${targetMap.frame.kind}）不匹配。`,
          });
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
    if (edge.terrain === "jump") {
      const hasExplicitHours = edge.travelHoursByMode !== undefined
        && Object.values(edge.travelHoursByMode).some((hours) => typeof hours === "number" && hours > 0);
      if (!hasExplicitHours) {
        ctx.addIssue({
          code: "custom",
          path: ["edges", index, "travelHoursByMode"],
          message: `跃迁路线「${edge.label ?? edge.id}」必须登记显式耗时（travelHoursByMode）：跃迁没有默认速度，不登记就无法参与寻路。`,
        });
      }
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

  doc.zones.forEach((zone, index) => {
    if (!factionIds.has(zone.factionId)) {
      ctx.addIssue({
        code: "custom",
        path: ["zones", index, "factionId"],
        message: `势力范围「${zone.id}」的 factionId「${zone.factionId}」在 factions 中不存在。`,
      });
    }
    if (!allMapIds.has(zone.mapId)) {
      ctx.addIssue({
        code: "custom",
        path: ["zones", index, "mapId"],
        message: `势力范围「${zone.id}」的 mapId「${zone.mapId}」不存在。`,
      });
    }
    if (zone.validFromChapter !== undefined && zone.validUntilChapter !== undefined
      && zone.validFromChapter > zone.validUntilChapter) {
      ctx.addIssue({
        code: "custom",
        path: ["zones", index, "validFromChapter"],
        message: `势力范围「${zone.id}」的可见窗口颠倒。`,
      });
    }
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

  doc.voyages.forEach((voyage, index) => {
    for (const [field, endpoint] of [["fromLocationId", voyage.fromLocationId], ["toLocationId", voyage.toLocationId]] as const) {
      if (!locationIds.has(endpoint)) {
        ctx.addIssue({
          code: "custom",
          path: ["voyages", index, field],
          message: `航程「${voyage.name ?? voyage.id}」的 ${field}「${endpoint}」在 locations 中不存在。`,
        });
      }
    }
    if (voyage.vesselLocationId !== undefined && !locationIds.has(voyage.vesselLocationId)) {
      ctx.addIssue({
        code: "custom",
        path: ["voyages", index, "vesselLocationId"],
        message: `航程「${voyage.name ?? voyage.id}」的飞船地点「${voyage.vesselLocationId}」在 locations 中不存在。`,
      });
    }
    if (voyage.arriveChapter !== undefined && voyage.arriveChapter < voyage.departChapter) {
      ctx.addIssue({
        code: "custom",
        path: ["voyages", index, "arriveChapter"],
        message: `航程「${voyage.name ?? voyage.id}」的到达章早于出发章。`,
      });
    }
    const edgeIds = new Set(doc.edges.map((edge) => edge.id));
    voyage.legs.forEach((leg, legIndex) => {
      if (leg.routeEdgeId !== undefined && !edgeIds.has(leg.routeEdgeId)) {
        ctx.addIssue({
          code: "custom",
          path: ["voyages", index, "legs", legIndex, "routeEdgeId"],
          message: `航程「${voyage.name ?? voyage.id}」第 ${legIndex + 1} 段引用的航线「${leg.routeEdgeId}」不存在。`,
        });
      }
    });
  });

  doc.stages.forEach((stage, index) => {
    stage.mapIds.forEach((mapId, mapIdx) => {
      if (!allMapIds.has(mapId)) {
        ctx.addIssue({
          code: "custom",
          path: ["stages", index, "mapIds", mapIdx],
          message: `舞台卡「${stage.name}」引用的地图「${mapId}」不存在。`,
        });
      }
    });
    if (stage.hubStageId !== undefined && !stageIds.has(stage.hubStageId)) {
      ctx.addIssue({
        code: "custom",
        path: ["stages", index, "hubStageId"],
        message: `舞台卡「${stage.name}」的花芯舞台「${stage.hubStageId}」在 stages 中不存在。`,
      });
    }
    if (stage.chapterRange.to !== undefined && stage.chapterRange.to < stage.chapterRange.from) {
      ctx.addIssue({
        code: "custom",
        path: ["stages", index, "chapterRange", "to"],
        message: `舞台卡「${stage.name}」的章节范围颠倒。`,
      });
    }
  });

  for (const key of Object.keys(doc.annotations)) {
    // 允许三类键：在用/归档图 id；"root" 顶层别名；"sub:<locationId>" 钻取层级专属键（v1 前端桥接期）。
    if (key === "root") continue;
    if (key.startsWith("sub:") && locationIds.has(key.slice(4))) continue;
    if (!allMapIds.has(key)) {
      ctx.addIssue({
        code: "custom",
        path: ["annotations", key],
        message: `标注分组的键「${key}」无法解析（应为在用/归档图 id、"root"，或 "sub:<地点 id>"）。`,
      });
    }
  }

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

export type WorldAtlasDocument = z.infer<typeof WorldAtlasDocumentSchema>;

/**
 * 现行文档类型与 schema 的通行名：v2 起权威类型是 WorldAtlasDocument，
 * WorldMapDocument 作为别名保留（routes/store/handlers 与测试沿用旧名时不产生歧义）。
 * 注意：前端 world-map-client-types.ts 的 WorldMapDocument 是 v1 形状，来自 legacy-v1.ts，二者不同。
 */
export type WorldMapDocument = WorldAtlasDocument;
export const WorldMapDocumentSchema = WorldAtlasDocumentSchema;

/** 默认根图 id（空图册与迁移后的「旧版地图」根图都用可读稳定 id，便于调试与测试）。 */
export const DEFAULT_ROOT_MAP_ID = "map-root";

export function createDefaultRootMapNode(overrides: Partial<MapNode> = {}): MapNode {
  return {
    id: DEFAULT_ROOT_MAP_ID,
    name: "世界",
    scaleTier: "region",
    kind: "sketch-2d",
    frame: { kind: "2d", aspect: 2, northUp: true },
    versions: [],
    ...overrides,
  };
}

export function createEmptyWorldMap(): WorldAtlasDocument {
  return {
    schemaVersion: WORLD_ATLAS_SCHEMA_VERSION,
    scale: createDefaultWorldMapScale(),
    rootMapId: DEFAULT_ROOT_MAP_ID,
    maps: [createDefaultRootMapNode()],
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

/** createEmptyWorldMap 的语义化别名（v2 文档正名）。 */
export function createEmptyWorldAtlas(): WorldAtlasDocument {
  return createEmptyWorldMap();
}

// ---------------------------------------------------------------------------
// 便捷查询助手（纯函数，供引擎各模块共用）
// ---------------------------------------------------------------------------

export function getMapNodeById(doc: WorldAtlasDocument, mapId: string): MapNode | undefined {
  return doc.maps.find((m) => m.id === mapId);
}

/** 某地點的落点所在图；无落点（托盘）返回 undefined。 */
export function getLocationMap(doc: WorldAtlasDocument, locationId: string): MapNode | undefined {
  const loc = doc.locations.find((l) => l.id === locationId);
  if (!loc?.placement) return undefined;
  return getMapNodeById(doc, loc.placement.mapId);
}

/** 挂在某张图下的直接子图（钻入关系，按文档顺序）。 */
export function getChildMaps(doc: WorldAtlasDocument, mapId: string): MapNode[] {
  return doc.maps.filter((m) => m.parentMapId === mapId);
}

/** 同一地点的叠层兄弟图（同 parentMapId 且同 representsLocationId 且带 stack），按 order 升序。 */
export function getStackSiblingMaps(doc: WorldAtlasDocument, mapId: string): MapNode[] {
  const self = getMapNodeById(doc, mapId);
  if (!self) return [];
  return doc.maps
    .filter((m) =>
      (m.parentMapId ?? "") === (self.parentMapId ?? "")
      && (m.representsLocationId ?? "") === (self.representsLocationId ?? "")
      && m.stack !== undefined)
    .sort((a, b) => (a.stack!.order - b.stack!.order) || a.id.localeCompare(b.id));
}

/** 某张图上落了哪些地点（按文档顺序）。 */
export function getLocationsOnMap(doc: WorldAtlasDocument, mapId: string): WorldLocationNode[] {
  return doc.locations.filter((loc) => loc.placement?.mapId === mapId);
}

/** 「待放置」托盘里的地点（无 placement）。 */
export function getTrayLocations(doc: WorldAtlasDocument): WorldLocationNode[] {
  return doc.locations.filter((loc) => !loc.placement);
}
