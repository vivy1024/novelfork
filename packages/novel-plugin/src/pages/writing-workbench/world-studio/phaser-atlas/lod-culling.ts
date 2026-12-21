/**
 * 缩放分级（LOD）与视野裁剪（纯函数）。
 *
 * 远看只显示高等级地点/标签/路线，选中、悬停与本章变化高亮元素始终保留可见。
 */

import type {
  AtlasSceneLabel,
  AtlasSceneLocation,
  AtlasSceneModel,
  AtlasSceneRegion,
  AtlasSceneRoute,
} from "./atlas-scene-model";
import type { Pos2D } from "../world-map-client-types";

export interface AtlasViewport {
  readonly minU: number;
  readonly minV: number;
  readonly maxU: number;
  readonly maxV: number;
  readonly zoom: number;
}

export interface LodThresholds {
  /** 各级地点图标开始显示的缩放阈值（索引 0..3 = 都城/城/镇/村）。 */
  readonly iconShowZoom: readonly [number, number, number, number];
  /** 各级地点标签开始显示的缩放阈值（索引 0..3 = 都城/城/镇/村）。 */
  readonly labelShowZoom: readonly [number, number, number, number];
  /** 各级路线开始显示的缩放阈值（索引 0..2 = 官道/干线/密道）。 */
  readonly routeShowZoom: readonly [number, number, number];
  /** 视野裁剪外扩边距（归一化 u/v），防止边缘图标/线段突兀弹出。 */
  readonly marginU: number;
  readonly marginV: number;
}

/** 与压测小样一致的默认缩放阈值。 */
export const DEFAULT_LOD_THRESHOLDS: LodThresholds = {
  iconShowZoom: [0, 0.11, 0.28, 0.65],
  labelShowZoom: [0, 0.16, 0.42, 0.95],
  routeShowZoom: [0, 0.18, 0.45],
  marginU: 0.02,
  marginV: 0.02,
};

export interface LodCullingResult {
  readonly locations: readonly AtlasSceneLocation[];
  readonly labels: readonly AtlasSceneLabel[];
  readonly routes: readonly AtlasSceneRoute[];
  readonly regions: readonly AtlasSceneRegion[];
}

function pointInBounds(u: number, v: number, minU: number, minV: number, maxU: number, maxV: number): boolean {
  return u >= minU && u <= maxU && v >= minV && v <= maxV;
}

function polylineIntersectsBounds(
  points: readonly Pos2D[],
  minU: number,
  minV: number,
  maxU: number,
  maxV: number,
): boolean {
  let bMinU = Infinity;
  let bMinV = Infinity;
  let bMaxU = -Infinity;
  let bMaxV = -Infinity;
  for (const pt of points) {
    if (pt.u < bMinU) bMinU = pt.u;
    if (pt.v < bMinV) bMinV = pt.v;
    if (pt.u > bMaxU) bMaxU = pt.u;
    if (pt.v > bMaxV) bMaxV = pt.v;
  }
  return !(bMaxU < minU || bMinU > maxU || bMaxV < minV || bMinV > maxV);
}

/**
 * 给定场景模型、相机视野与缩放倍率，返回当前应显示的地点/标签/路线/区域集合。
 */
export function cullAtlasScene(
  model: AtlasSceneModel,
  viewport: AtlasViewport,
  overrides?: Partial<LodThresholds>,
): LodCullingResult {
  const thresholds: LodThresholds = {
    ...DEFAULT_LOD_THRESHOLDS,
    ...overrides,
  };
  const minU = viewport.minU - thresholds.marginU;
  const minV = viewport.minV - thresholds.marginV;
  const maxU = viewport.maxU + thresholds.marginU;
  const maxV = viewport.maxV + thresholds.marginV;
  const { zoom } = viewport;

  const locations = model.locations.filter((loc) => {
    const forceShow = loc.selected || loc.hovered || Boolean(loc.highlight);
    if (!forceShow && zoom < thresholds.iconShowZoom[loc.tier]) return false;
    return pointInBounds(loc.u, loc.v, minU, minV, maxU, maxV);
  });

  const labels = model.labels.filter((label) => {
    const forceShow = label.selected || label.hovered || Boolean(label.highlight);
    if (!forceShow && zoom < thresholds.labelShowZoom[label.tier]) return false;
    return pointInBounds(label.u, label.v, minU, minV, maxU, maxV);
  });

  const routes = model.routes.filter((route) => {
    const forceShow = route.selected || route.hovered || route.highlighted || Boolean(route.highlight);
    if (!forceShow && zoom < thresholds.routeShowZoom[route.tier]) return false;
    return polylineIntersectsBounds(route.points, minU, minV, maxU, maxV);
  });

  const regions = model.regions.filter((region) =>
    polylineIntersectsBounds(region.points, minU, minV, maxU, maxV),
  );

  return { locations, labels, routes, regions };
}
