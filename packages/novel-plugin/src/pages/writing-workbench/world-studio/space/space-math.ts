/**
 * 3D 星球 / 3D 星图共用的纯数学工具（无 three.js / DOM 依赖，可直接单测）。
 *
 * 坐标约定：
 * - 星球：球心在原点、Y 轴朝北极。经纬度 ↔ 直角坐标的换算与 three.js `SphereGeometry` 的 UV 展开一致，
 *   因此等距圆柱贴图（u = 0 对应经度 -180°）可以直接贴上球面，地点标记与贴图严丝合缝。
 * - 星图：数据坐标 `{ x, y, z }` 以 z 为「高度」（俯视平面 = xy 平面），渲染到 three.js（Y 朝上）时
 *   映射为 `(x, z, -y)`，保持右手系且俯视时 +y 朝屏幕上方。
 */

import type { PosPlanet, PosSpace } from "../world-map-client-types";

export type Vec3 = [number, number, number];

const DEG = Math.PI / 180;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 把经度规范到 [-180, 180)；非有限值返回 0。 */
export function normalizeLon(lonDeg: number): number {
  if (!Number.isFinite(lonDeg)) return 0;
  let lon = ((lonDeg + 180) % 360 + 360) % 360 - 180;
  if (Object.is(lon, -0)) lon = 0;
  return lon;
}

/** 两个经度之间的最小角差（度，0–180），用于 ±180° 经线两侧的等价比较。 */
export function lonDelta(a: number, b: number): number {
  const d = Math.abs(normalizeLon(a) - normalizeLon(b));
  return d > 180 ? 360 - d : d;
}

/** 经纬度（度）→ 球面直角坐标。与 three.js SphereGeometry 的 UV 展开一致。 */
export function latLonToCartesian(latDeg: number, lonDeg: number, radius = 1): Vec3 {
  const lat = clamp(latDeg, -90, 90) * DEG;
  const phi = (lonDeg + 180) * DEG;
  const cosLat = Math.cos(lat);
  return [
    -Math.cos(phi) * cosLat * radius,
    Math.sin(lat) * radius,
    Math.sin(phi) * cosLat * radius,
  ];
}

/** 球面直角坐标 → 经纬度（度）。极点处经度无定义，返回 0；经度区间 [-180, 180)。 */
export function cartesianToLatLon(x: number, y: number, z: number): { lat: number; lon: number } {
  const r = Math.hypot(x, y, z);
  if (r === 0 || !Number.isFinite(r)) return { lat: 0, lon: 0 };
  const lat = Math.asin(clamp(y / r, -1, 1)) / DEG;
  const horizontal = Math.hypot(x, z);
  if (horizontal < 1e-12 * r) return { lat, lon: 0 };
  const phiDeg = Math.atan2(z, -x) / DEG;
  return { lat, lon: normalizeLon(phiDeg - 180) };
}

/** 把经纬度裁剪进数据模型允许的范围（lat ∈ [-85, 85]，lon ∈ [-180, 180]），用于保存落点。 */
export function clampPosPlanet(lat: number, lon: number): PosPlanet {
  const roundTo = (value: number) => Math.round(value * 1e4) / 1e4;
  return { lat: roundTo(clamp(lat, -85, 85)), lon: roundTo(clamp(normalizeLon(lon), -180, 180)) };
}

/**
 * 背面判定：球心在原点的星球上，点的外法线与「点 → 相机」向量同向时才朝向相机。
 * `threshold` > 0 可让贴近地平线的标签提前淡出。
 */
export function isPointFacingCamera(pointPos: Vec3, cameraPos: Vec3, threshold = 0): boolean {
  const len = Math.hypot(pointPos[0], pointPos[1], pointPos[2]);
  if (len === 0) return true;
  const toCam: Vec3 = [cameraPos[0] - pointPos[0], cameraPos[1] - pointPos[1], cameraPos[2] - pointPos[2]];
  const toCamLen = Math.hypot(toCam[0], toCam[1], toCam[2]);
  if (toCamLen === 0) return true;
  const dot = (pointPos[0] * toCam[0] + pointPos[1] * toCam[1] + pointPos[2] * toCam[2]) / (len * toCamLen);
  return dot > threshold;
}

export interface LatLonBounds {
  readonly minLat: number;
  readonly maxLat: number;
  readonly minLon: number;
  readonly maxLon: number;
}

/** 子图 anchorExtent（latlon-box）→ 经纬框。 */
export function latLonBoxToBounds(box: { west: number; south: number; east: number; north: number }): LatLonBounds {
  return { minLat: Math.min(box.south, box.north), maxLat: Math.max(box.south, box.north), minLon: box.west, maxLon: box.east };
}

/** 经纬框跨 ±180° 时把东界展开到 > 180，返回 [西, 东]（东 ≥ 西）。 */
export function unwrapLonRange(bounds: LatLonBounds): [number, number] {
  const west = bounds.minLon;
  let east = bounds.maxLon;
  if (east < west) east += 360;
  return [west, east];
}

/** 点是否落在经纬框内（支持跨 ±180°）。 */
export function isLatLonInBounds(lat: number, lon: number, bounds: LatLonBounds): boolean {
  if (lat < bounds.minLat || lat > bounds.maxLat) return false;
  const [west, east] = unwrapLonRange(bounds);
  let l = lon;
  while (l < west) l += 360;
  return l <= east;
}

/** 经纬框中心（经度已规范化）。 */
export function latLonBoundsCenter(bounds: LatLonBounds): { lat: number; lon: number } {
  const [west, east] = unwrapLonRange(bounds);
  return { lat: (bounds.minLat + bounds.maxLat) / 2, lon: normalizeLon((west + east) / 2) };
}

/**
 * 经纬框在球面上的闭合边界采样点列（按 西→东 沿南界、南→北 沿东界、东→西 沿北界、北→南 沿西界）。
 * 纬线段按 `segments` 等分采样以贴合球面曲率；首尾点相同，可直接用作闭合线。
 */
export function sampleLatLonRect(bounds: LatLonBounds, radius = 1, segments = 32): Vec3[] {
  const n = Math.max(2, Math.floor(segments));
  const [west, east] = unwrapLonRange(bounds);
  const { minLat: south, maxLat: north } = bounds;
  const points: Vec3[] = [];
  const push = (lat: number, lon: number) => points.push(latLonToCartesian(lat, lon, radius));
  for (let i = 0; i < n; i += 1) push(south, west + ((east - west) * i) / n);
  for (let i = 0; i < n; i += 1) push(south + ((north - south) * i) / n, east);
  for (let i = 0; i < n; i += 1) push(north, east - ((east - west) * i) / n);
  for (let i = 0; i < n; i += 1) push(north - ((north - south) * i) / n, west);
  push(south, west);
  return points;
}

/** 等距圆柱投影：经纬度 → 平面像素坐标（左上原点，经度 -180 在左）。 */
export function latLonToEquirect(lat: number, lon: number, width: number, height: number): { x: number; y: number } {
  return { x: ((normalizeLon(lon) + 180) / 360) * width, y: ((90 - clamp(lat, -90, 90)) / 180) * height };
}

/** 等距圆柱投影逆变换：平面像素坐标 → 经纬度。 */
export function equirectToLatLon(x: number, y: number, width: number, height: number): { lat: number; lon: number } {
  const lon = (x / Math.max(1, width)) * 360 - 180;
  const lat = 90 - (y / Math.max(1, height)) * 180;
  return { lat: clamp(lat, -90, 90), lon: clamp(lon, -180, 180) };
}

// ---------------------------------------------------------------------------
// 星图坐标与测距
// ---------------------------------------------------------------------------

export type SpaceUnit = "AU" | "ly";

/** 星图数据坐标 → three.js 场景坐标（Y 朝上）。 */
export function spaceToScene(pos: PosSpace): Vec3 {
  return [pos.x, pos.z, -pos.y];
}

/** three.js 场景坐标 → 星图数据坐标。 */
export function sceneToSpace(v: Vec3): PosSpace {
  const round = (value: number) => Math.round(value * 1e4) / 1e4 + 0;
  return { x: round(v[0]), y: round(-v[2]), z: round(v[1]) };
}

export function isPosSpace(pos: unknown): pos is PosSpace {
  return Boolean(pos && typeof pos === "object" && "x" in pos && "y" in pos && "z" in pos);
}

export function isPosPlanet(pos: unknown): pos is PosPlanet {
  return Boolean(pos && typeof pos === "object" && "lat" in pos && "lon" in pos);
}

export function computeSpaceDistance(a: PosSpace, b: PosSpace, unit: SpaceUnit = "AU"): { distance: number; unit: string } {
  return { distance: Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z), unit };
}

export function formatSpaceDistance(distance: number, unit: string): string {
  if (!Number.isFinite(distance)) return "—";
  const value = distance < 10 ? distance.toFixed(1) : distance < 1000 ? distance.toFixed(1) : Math.round(distance).toLocaleString("zh-CN");
  return `${value} ${unit === "ly" ? "光年" : unit}`;
}

function formatDays(days: number): string {
  if (days < 1) return `${Math.max(1, Math.round(days * 24))} 小时`;
  if (days >= 365 * 2) return `${(days / 365).toFixed(1)} 年`;
  return `${Math.round(days)} 天`;
}

export interface VoyageEstimateOptions {
  /** 航速：每天走多少单位（与距离同单位）。 */
  readonly speedPerDay?: number;
  /** 参考：走 `referenceDistance` 单位需要 `referenceDays` 天（无航速时按比例折算）。 */
  readonly referenceDays?: number;
  readonly referenceDistance?: number;
  readonly mode?: "cruise" | "jump";
}

/** 航程耗时估算文案：`3.2 AU · 巡航约 45 天`；没有航速/参考天数时只给距离。 */
export function formatVoyageEstimate(distance: number, unit: string, options: VoyageEstimateOptions = {}): string {
  const distanceLabel = formatSpaceDistance(distance, unit);
  const modeLabel = options.mode === "jump" ? "跃迁" : "巡航";
  let days: number | null = null;
  if (options.speedPerDay && options.speedPerDay > 0) {
    days = distance / options.speedPerDay;
  } else if (options.referenceDays && options.referenceDays > 0) {
    const refDistance = options.referenceDistance && options.referenceDistance > 0 ? options.referenceDistance : 1;
    days = (distance / refDistance) * options.referenceDays;
  }
  if (days === null || !Number.isFinite(days)) return distanceLabel;
  return `${distanceLabel} · ${modeLabel}约 ${formatDays(days)}`;
}

/** 圆 / 椭圆环在 xy 数据平面上的采样（闭合点列，用于示意轨道与距离环）。 */
export function sampleEllipse(center: PosSpace, rx: number, ry = rx, segments = 96): PosSpace[] {
  const n = Math.max(8, Math.floor(segments));
  const out: PosSpace[] = [];
  for (let i = 0; i < n; i += 1) {
    const t = (i / n) * Math.PI * 2;
    out.push({ x: center.x + Math.cos(t) * rx, y: center.y + Math.sin(t) * ry, z: center.z });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 确定性随机与程序化星球纹理（离线生成，零网络请求）
// ---------------------------------------------------------------------------

/** mulberry32：确定性 32 位种子随机数。 */
export function createSeededRandom(seed: number): () => number {
  let a = (Math.floor(seed) >>> 0) || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash3(ix: number, iy: number, iz: number, seed: number): number {
  let h = (ix * 374761393 + iy * 668265263 + iz * 2147483647 + seed * 144269504) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function smooth(t: number): number {
  return t * t * (3 - 2 * t);
}

/** 3D 值噪声（在球面点上采样，水平方向天然无缝）。 */
export function valueNoise3(x: number, y: number, z: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = smooth(x - ix);
  const fy = smooth(y - iy);
  const fz = smooth(z - iz);
  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
  const c000 = hash3(ix, iy, iz, seed);
  const c100 = hash3(ix + 1, iy, iz, seed);
  const c010 = hash3(ix, iy + 1, iz, seed);
  const c110 = hash3(ix + 1, iy + 1, iz, seed);
  const c001 = hash3(ix, iy, iz + 1, seed);
  const c101 = hash3(ix + 1, iy, iz + 1, seed);
  const c011 = hash3(ix, iy + 1, iz + 1, seed);
  const c111 = hash3(ix + 1, iy + 1, iz + 1, seed);
  return lerp(
    lerp(lerp(c000, c100, fx), lerp(c010, c110, fx), fy),
    lerp(lerp(c001, c101, fx), lerp(c011, c111, fx), fy),
    fz,
  );
}

/**
 * 按种子把程序化星球填进 RGBA 像素缓冲（等距圆柱投影）。
 * 海洋 / 浅滩 / 平原 / 高地 / 冰盖五档配色，同一种子永远得到同一张图。
 */
export function fillProceduralPlanetPixels(data: Uint8ClampedArray, width: number, height: number, seed: number): void {
  const s = Math.floor(seed) || 1;
  const rand = createSeededRandom(s);
  const seaLevel = 0.47 + rand() * 0.08;
  const hueShift = rand();
  const palette = {
    deep: [24 + hueShift * 20, 52, 92],
    shallow: [52, 98 + hueShift * 20, 132],
    low: [92 + hueShift * 40, 124, 74],
    high: [138, 116 + hueShift * 20, 84],
    ice: [226, 232, 236],
  };
  for (let py = 0; py < height; py += 1) {
    const lat = 90 - ((py + 0.5) / height) * 180;
    for (let px = 0; px < width; px += 1) {
      const lon = ((px + 0.5) / width) * 360 - 180;
      const [x, y, z] = latLonToCartesian(lat, lon, 1);
      let amp = 1;
      let freq = 1.6;
      let sum = 0;
      let norm = 0;
      for (let octave = 0; octave < 4; octave += 1) {
        sum += valueNoise3(x * freq + 11.3, y * freq + 5.7, z * freq + 3.1, s + octave * 101) * amp;
        norm += amp;
        amp *= 0.5;
        freq *= 2.1;
      }
      const h = sum / norm;
      const polar = Math.abs(lat) > 72 - (h - 0.5) * 20;
      let color: number[];
      if (polar) color = palette.ice;
      else if (h < seaLevel - 0.06) color = palette.deep;
      else if (h < seaLevel) color = palette.shallow;
      else if (h < seaLevel + 0.1) color = palette.low;
      else color = palette.high;
      const offset = (py * width + px) * 4;
      const shade = 0.88 + (h - 0.5) * 0.4;
      data[offset] = clamp(color[0]! * shade, 0, 255);
      data[offset + 1] = clamp(color[1]! * shade, 0, 255);
      data[offset + 2] = clamp(color[2]! * shade, 0, 255);
      data[offset + 3] = 255;
    }
  }
}

/** 在离屏 Canvas2D 上绘制程序化星球；无 Canvas2D（测试环境）时返回 null。 */
export function createProceduralPlanetCanvas(seed: number, width = 512, height = 256): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const image = ctx.createImageData(width, height);
  fillProceduralPlanetPixels(image.data, width, height, seed);
  ctx.putImageData(image, 0, 0);
  return canvas;
}

/** 星空背景：确定性分布在半径 `radius` 的球壳上的点（静态，不旋转）。 */
export function generateStarfield(count: number, radius: number, seed = 20_240_601): Float32Array {
  const rand = createSeededRandom(seed);
  const out = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) {
    const u = rand() * 2 - 1;
    const t = rand() * Math.PI * 2;
    const r = radius * (0.85 + rand() * 0.15);
    const s = Math.sqrt(1 - u * u);
    out[i * 3] = s * Math.cos(t) * r;
    out[i * 3 + 1] = u * r;
    out[i * 3 + 2] = s * Math.sin(t) * r;
  }
  return out;
}
