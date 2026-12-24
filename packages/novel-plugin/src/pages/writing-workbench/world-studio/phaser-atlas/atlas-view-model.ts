/**
 * M2 只读视图的纯逻辑：缩放分级换算、拾取、轨迹按章过滤、主题色解析结果的结构。
 * Phaser 场景只负责把这些结果画出来，便于 jsdom 单测覆盖。
 */

import type { AtlasSceneLocation, AtlasSceneModel, AtlasSceneRoute, AtlasSceneTrack, AtlasTier } from "./atlas-scene-model";
import { DEFAULT_LOD_THRESHOLDS, type LodThresholds } from "./lod-culling";

/** 压测小样的参考密度：20000 世界单位宽的图上 5000 个地点。 */
const REFERENCE_WORLD_WIDTH = 20_000;
const REFERENCE_LOCATION_COUNT = 5_000;
/** 地点不多时一律全部显示（与旧视图一致），只让标签走避让。 */
export const SMALL_MAP_LOCATION_COUNT = 200;
/**
 * 密度换算后的整体偏置：产品地图的画布（约 1200–1600 宽）远小于压测世界，
 * 同等密度下适度提前显示，标签仍由网格避让控制拥挤。
 */
export const LOD_BIAS = 2.5;

/**
 * 相机缩放 → M0 LOD 缩放口径。按地点密度换算：
 * 同样的屏幕密度，地点越少，越早显示低等级地点。
 */
export function computeLodZoom(cameraZoom: number, worldWidth: number, locationCount: number): number {
  const density = Math.sqrt(Math.max(1, locationCount) / REFERENCE_LOCATION_COUNT);
  return (cameraZoom * worldWidth * LOD_BIAS) / (REFERENCE_WORLD_WIDTH * density);
}

/** `computeLodZoom` 的反函数：LOD 缩放阈值 → 相机缩放。 */
export function cameraZoomForLod(lodZoom: number, worldWidth: number, locationCount: number): number {
  const density = Math.sqrt(Math.max(1, locationCount) / REFERENCE_LOCATION_COUNT);
  return (lodZoom * REFERENCE_WORLD_WIDTH * density) / (Math.max(1, worldWidth) * LOD_BIAS);
}

/**
 * 路线的最小烘焙档位：取路线自身等级与两端地点图标出现阈值中较晚的一个，
 * 避免端点还没显示时路线先画出来，看起来像断线。
 */
export function routeEndpointMinScale(
  route: Pick<AtlasSceneRoute, "tier" | "fromLocationId" | "toLocationId">,
  tierById: ReadonlyMap<string, AtlasTier>,
  worldWidth: number,
  locationCount: number,
): number {
  if (locationCount <= SMALL_MAP_LOCATION_COUNT) return 0;
  const icon = DEFAULT_LOD_THRESHOLDS.iconShowZoom;
  const a = icon[tierById.get(route.fromLocationId) ?? 3];
  const b = icon[tierById.get(route.toLocationId) ?? 3];
  const r = DEFAULT_LOD_THRESHOLDS.routeShowZoom[route.tier];
  // 瓦片档位取不小于缩放的 2 的幂（落在 (z, 2z]），乘 2 才能保证路线出现时端点图标已经可见。
  return 2 * cameraZoomForLod(Math.max(a, b, r), worldWidth, locationCount);
}

export function lodOverridesFor(locationCount: number): Partial<LodThresholds> | undefined {
  if (locationCount > SMALL_MAP_LOCATION_COUNT) return undefined;
  return {
    iconShowZoom: [0, 0, 0, 0],
    routeShowZoom: [0, 0, 0],
    labelShowZoom: DEFAULT_LOD_THRESHOLDS.labelShowZoom.map((z, i) => (i === 0 ? 0 : z * 0.25)) as unknown as LodThresholds["labelShowZoom"],
  };
}

/** 路线等级 → 开始烘焙的瓦片档位（与 LOD 对齐，远看不画小路）。 */
export function routeMinScaleFor(locationCount: number, worldWidth: number): readonly [number, number, number] {
  if (locationCount <= SMALL_MAP_LOCATION_COUNT) return [0, 0, 0];
  const toCamera = (lodZoom: number) => cameraZoomForLod(lodZoom, worldWidth, locationCount);
  const [a, b, c] = DEFAULT_LOD_THRESHOLDS.routeShowZoom;
  return [toCamera(a), toCamera(b), toCamera(c)];
}

/** 在可见地点中拾取离指针最近的一个（半径为世界单位）。 */
export function pickNearestLocation(
  visible: readonly AtlasSceneLocation[],
  worldX: number,
  worldY: number,
  radiusWorld: number,
  worldWidth: number,
  worldHeight: number,
): AtlasSceneLocation | null {
  let best: AtlasSceneLocation | null = null;
  let bestD = radiusWorld * radiusWorld;
  for (const loc of visible) {
    const dx = loc.u * worldWidth - worldX;
    const dy = loc.v * worldHeight - worldY;
    const d = dx * dx + dy * dy;
    if (d <= bestD) {
      bestD = d;
      best = loc;
    }
  }
  return best;
}

/** 时间轴过滤：只保留截至本章（含）的角色足迹；全书规划视图（null/undefined）不过滤。 */
export function filterTracksByChapter(tracks: readonly AtlasSceneTrack[], asOfChapter: number | null | undefined): AtlasSceneTrack[] {
  if (typeof asOfChapter !== "number") return [...tracks];
  const out: AtlasSceneTrack[] = [];
  for (const track of tracks) {
    const points = track.points.filter((p) => p.chapterNumber <= asOfChapter);
    if (points.length > 0) out.push({ characterName: track.characterName, points });
  }
  return out;
}

/** 视图概况：给 HUD 与无障碍文案用。 */
export function summarizeScene(model: AtlasSceneModel): { locations: number; routes: number; regions: number; inferred: number } {
  let inferred = 0;
  for (const loc of model.locations) if (loc.inferred) inferred++;
  return { locations: model.locations.length, routes: model.routes.length, regions: model.regions.length, inferred };
}

/** 地点图标在纹理里的帧名：等级 × 推断（虚线圈）。 */
export function iconFrameFor(loc: Pick<AtlasSceneLocation, "tier" | "inferred">): string {
  return `t${loc.tier}${loc.inferred ? "i" : ""}`;
}

/** 图标透明度：传闻（rumored）半透明，聚焦其他元素时弱化。 */
export function iconAlphaFor(loc: Pick<AtlasSceneLocation, "dimmed" | "disclosureState">): number {
  let alpha = loc.disclosureState === "rumored" ? 0.55 : 1;
  if (loc.dimmed) alpha *= 0.35;
  return alpha;
}
