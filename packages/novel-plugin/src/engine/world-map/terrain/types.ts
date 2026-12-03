/**
 * 2D 地形图生成管线共享类型契约（Azgaar Fantasy-Map-Generator MIT 管线移植，见 NOTICE）。
 *
 * 约定：
 * - 高度域：0..100（海平面默认 20，>= seaLevel 为陆地，< seaLevel 为海洋）；
 * - 坐标域：逻辑画布 `width × height`（默认 1200 × 800），与 0..1 归一化 `(u, v)` 线性映射；
 * - 笔刷修整存为可复现的 `TerrainHeightPatch[]`，与种子/模板/海平面一起存入 `MapVersion.generationParams`。
 */

export const TERRAIN_TEMPLATES = [
  "continent",
  "nine-provinces",
  "archipelago",
  "twin-continents",
  "inland-sea",
] as const;

export type TerrainTemplateId = (typeof TERRAIN_TEMPLATES)[number];

export const TERRAIN_TEMPLATE_LABELS: Readonly<Record<TerrainTemplateId, string>> = {
  continent: "单一大洲",
  "nine-provinces": "九州四海",
  archipelago: "破碎群岛",
  "twin-continents": "东西双陆",
  "inland-sea": "内海环陆",
};

/** 笔刷高程补丁：存进 MapVersion.generationParams，支持精确复现。 */
export interface TerrainHeightPatch {
  /** 归一化中心坐标 0..1 */
  readonly u: number;
  readonly v: number;
  /** 归一化半径 0.01..0.4 */
  readonly radius: number;
  /** 高度变化量（正=抬高，负=压低，建议 -45..+45） */
  readonly delta: number;
}

export interface TerrainGenerationParams {
  readonly seed: number;
  readonly template: TerrainTemplateId;
  /** 海平面阈值（0..100，默认 20，对齐 Azgaar）。 */
  readonly seaLevel: number;
  /** 目标 Voronoi 网格数（建议 1200..8000，上限 10000 保证 <= 800ms）。 */
  readonly cellCount: number;
  /** 逻辑画布尺寸（默认 1200×800）。 */
  readonly width: number;
  readonly height: number;
  /** 作者手动抬高/压低笔刷补丁列表。 */
  readonly patches: readonly TerrainHeightPatch[];
}

export const DEFAULT_TERRAIN_PARAMS: TerrainGenerationParams = {
  seed: 42109,
  template: "nine-provinces",
  seaLevel: 20,
  cellCount: 3600,
  width: 1200,
  height: 800,
  patches: [],
};

/** 单个 Voronoi 单元的拓扑与高程。 */
export interface TerrainCell {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  /** 高程 0..100 */
  readonly height: number;
  readonly isLand: boolean;
  readonly isCoast: boolean;
  readonly neighbors: readonly number[];
  /** 多边形顶点（画布像素坐标，用于晕渲/填色）。 */
  readonly polygon: readonly (readonly [number, number])[];
}

export interface TerrainHeightmapResult {
  readonly params: TerrainGenerationParams;
  readonly cells: readonly TerrainCell[];
  /** 长度为 cells.length 的高程数组（0..100），用于快速哈希与查询。 */
  readonly heights: Float32Array;
  /** 确定性高程指纹（同种子/同参数必一致）。 */
  readonly heightHash: string;
}

/** 分形平滑后的海岸线闭合多边形路径（SVG path `d`）。 */
export interface TerrainCoastlinePath {
  readonly id: string;
  readonly isIsland: boolean;
  readonly area: number;
  /** 平滑段采用二次贝塞尔 Q / Catmull-Rom 输出的 SVG path。 */
  readonly svgPath: string;
  readonly points: readonly (readonly [number, number])[];
}

export interface TerrainRiverPoint {
  readonly x: number;
  readonly y: number;
  /** 沿程高程（保证单调不增）。 */
  readonly height: number;
  /** 累积流量（用于宽度公式 flux^0.7 / 500）。 */
  readonly flux: number;
  /** 河道渲染半宽（px）。 */
  readonly width: number;
}

export interface TerrainRiver {
  readonly id: string;
  readonly points: readonly TerrainRiverPoint[];
  readonly maxFlux: number;
  /** 变宽河道闭合 SVG 多边形路径（或中心线回退）。 */
  readonly svgPath: string;
  readonly centerLinePath: string;
}

export type TerrainReliefKind = "mountain" | "hill" | "forest";

export interface TerrainReliefIcon {
  readonly id: string;
  readonly kind: TerrainReliefKind;
  readonly x: number;
  readonly y: number;
  /** 相对缩放 0.7..1.45 */
  readonly scale: number;
  /** 底边 y 坐标（已按底边 y 从小到大排序，保证近大远小/前后遮挡正确）。 */
  readonly baseY: number;
}

export type TerrainLabelTier = "region" | "city" | "minor";

export interface TerrainLabelInput {
  readonly id: string;
  readonly text: string;
  readonly tier: TerrainLabelTier;
  /** 锚点（画布像素坐标，如 region 为区域中心，city/minor 为地点坐标）。 */
  readonly x: number;
  readonly y: number;
  /** 优先级越高越不容易被碰撞隐藏（默认 region=100, city=60, minor=30）。 */
  readonly priority?: number;
  /** 区域弧线参考半径（仅 tier="region" 可选）。 */
  readonly spanPx?: number;
}

export interface TerrainPlacedLabel {
  readonly id: string;
  readonly text: string;
  readonly tier: TerrainLabelTier;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly priority: number;
  /** 缩放可见区间（LOD）。 */
  readonly zoomMin: number;
  readonly zoomMax: number;
  /** 区域名沿弧线排布的 SVG `<textPath>` 路径（仅 tier="region"）。 */
  readonly arcSvgPath?: string;
  /** 是否在同级碰撞检测中胜出可见。 */
  readonly visible: boolean;
}

export interface GeneratedTerrainBundle {
  readonly params: TerrainGenerationParams;
  readonly heightmap: TerrainHeightmapResult;
  readonly coastlines: readonly TerrainCoastlinePath[];
  readonly rivers: readonly TerrainRiver[];
  readonly reliefs: readonly TerrainReliefIcon[];
  /** 生成耗时（毫秒）。 */
  readonly elapsedMs: number;
}
