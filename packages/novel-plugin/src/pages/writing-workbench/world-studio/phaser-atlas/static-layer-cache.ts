/**
 * M1 静态图层缓存（纯逻辑，无 WebGL 依赖）。
 *
 * 思路：底图 / 地形 / 区域 / 路线这类「只随数据变化」的内容，统一按缩放档位切成
 * 512px 的瓦片，用 Canvas2D 烘焙一次后交给 Phaser 当纹理贴；平移与缩放只决定
 * 显示哪些瓦片，不重画。数据签名变化时整体作废重建。
 *
 * - `computeStaticLayerSignature`：只看几何与样式，不看选中 / 悬停 / 本章高亮。
 * - `planVisibleTiles`：给定相机视野与缩放，算出当前档位与可见瓦片。
 * - `StaticItemIndex`：区域 / 路线 / 地形单元按包围盒分桶，烘焙单块瓦片时只取相交的条目。
 * - `TileLruCache`：瓦片纹理上限与回收。
 * - `bakeStaticTile`：对一块瓦片执行 Canvas2D 绘制（ctx 可注入，便于单测）。
 */

import type { TerrainReliefIcon } from "../../../../engine/world-map/terrain";
import { buildEngravedMountainPaths, buildEngravedHillPaths, buildEngravedForestPaths, type EngravedStampPaths } from "../map-drawing-kit";
import type { AtlasSceneRegion, AtlasSceneRoute } from "./atlas-scene-model";

// ───────────────────────── 签名 ─────────────────────────

/** 地形单元（画布像素坐标，高程 0..100）。 */
export interface StaticTerrainCell {
  readonly polygon: readonly (readonly [number, number])[];
  readonly height: number;
  readonly isLand: boolean;
}

export interface StaticTerrainLayer {
  /** 确定性指纹（同参数必一致），用于签名。 */
  readonly hash: string;
  readonly seaLevel: number;
  readonly cells: readonly StaticTerrainCell[];
  /** 引擎已经按 baseY 由远及近排序，分桶后仍保持此绘制顺序。 */
  readonly reliefs: readonly TerrainReliefIcon[];
  /** 海岸线 / 河流的 SVG path（Canvas2D 用 Path2D 直接绘制）。 */
  readonly coastlinePaths: readonly string[];
  readonly riverPaths: readonly string[];
}

export interface StaticLayerInput {
  readonly worldWidth: number;
  readonly worldHeight: number;
  /** 图片底图的缓存键（URL）；没有底图时为 null。 */
  readonly basemapKey: string | null;
  readonly sketchGrid: boolean;
  readonly terrain: StaticTerrainLayer | null;
  readonly regions: readonly AtlasSceneRegion[];
  readonly routes: readonly AtlasSceneRoute[];
  /** 主题色变化同样需要重建（亮暗切换、换书房主题）。 */
  readonly themeKey: string;
}

/** FNV-1a 32 位增量哈希。 */
function fnvUpdate(hash: number, text: string): number {
  let h = hash;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function fnvNumber(hash: number, value: number): number {
  // 保留 4 位小数即可区分像素级差异，避免浮点噪声导致签名抖动。
  return fnvUpdate(hash, `${Math.round(value * 10_000)}|`);
}

/**
 * 计算静态图层签名：仅包含会改变烘焙结果的字段。
 * 选中、悬停、本章变化高亮、视角下的弱化都走动态层，不进入签名。
 */
export function computeStaticLayerSignature(input: StaticLayerInput): string {
  let h = 0x811c9dc5;
  h = fnvNumber(h, input.worldWidth);
  h = fnvNumber(h, input.worldHeight);
  h = fnvUpdate(h, `b:${input.basemapKey ?? ""}|t:${input.terrain?.hash ?? ""}|grid:${Number(input.sketchGrid)}|th:${input.themeKey}|`);
  for (const region of input.regions) {
    h = fnvUpdate(h, `r:${region.id}:${region.color ?? ""}:${region.points.length}|`);
    for (const pt of region.points) {
      h = fnvNumber(h, pt.u);
      h = fnvNumber(h, pt.v);
    }
  }
  for (const route of input.routes) {
    h = fnvUpdate(h, `e:${route.id}:${route.terrain}:${route.tier}:${route.dashed ? 1 : 0}|`);
    for (const pt of route.points) {
      h = fnvNumber(h, pt.u);
      h = fnvNumber(h, pt.v);
    }
  }
  return `${input.regions.length}-${input.routes.length}-${h.toString(16)}`;
}

// ───────────────────────── 瓦片规划 ─────────────────────────

export const STATIC_TILE_SIZE_PX = 512;
/** 档位下限 / 上限（每档为 2 的整数次幂）。 */
export const MIN_TILE_SCALE = 1 / 8;
export const MAX_TILE_SCALE = 16;

export interface StaticTile {
  readonly key: string;
  readonly scale: number;
  readonly col: number;
  readonly row: number;
  /** 世界坐标下的瓦片范围。 */
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface WorldRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface TilePlan {
  readonly scale: number;
  readonly cols: number;
  readonly rows: number;
  readonly tiles: readonly StaticTile[];
}

/**
 * 选择烘焙档位：取不小于相机缩放的最近 2 的幂（略微超采样，放大不糊），并夹在上下限内。
 * 高 DPI 屏传入 `devicePixelRatio`。
 */
export function chooseTileScale(zoom: number, devicePixelRatio = 1): number {
  const target = Math.max(1e-6, zoom * Math.max(1, devicePixelRatio));
  const exp = Math.ceil(Math.log2(target) - 1e-9);
  return Math.min(MAX_TILE_SCALE, Math.max(MIN_TILE_SCALE, 2 ** exp));
}

export function tileKey(scale: number, col: number, row: number): string {
  return `${scale}:${col}:${row}`;
}

/** 计算可见瓦片；视野外扩 `marginTiles` 块用于预取。 */
export function planVisibleTiles(
  worldWidth: number,
  worldHeight: number,
  view: WorldRect,
  scale: number,
  options: { readonly tileSizePx?: number; readonly marginTiles?: number } = {},
): TilePlan {
  const tileSizePx = options.tileSizePx ?? STATIC_TILE_SIZE_PX;
  const margin = Math.max(0, options.marginTiles ?? 0);
  const worldPerTile = tileSizePx / scale;
  const cols = Math.max(1, Math.ceil(worldWidth / worldPerTile));
  const rows = Math.max(1, Math.ceil(worldHeight / worldPerTile));
  const c0 = Math.max(0, Math.floor(view.left / worldPerTile) - margin);
  const c1 = Math.min(cols - 1, Math.floor(view.right / worldPerTile) + margin);
  const r0 = Math.max(0, Math.floor(view.top / worldPerTile) - margin);
  const r1 = Math.min(rows - 1, Math.floor(view.bottom / worldPerTile) + margin);
  const tiles: StaticTile[] = [];
  for (let row = r0; row <= r1; row++) {
    for (let col = c0; col <= c1; col++) {
      const x = col * worldPerTile;
      const y = row * worldPerTile;
      tiles.push({
        key: tileKey(scale, col, row),
        scale,
        col,
        row,
        x,
        y,
        w: Math.min(worldPerTile, worldWidth - x),
        h: Math.min(worldPerTile, worldHeight - y),
      });
    }
  }
  return { scale, cols, rows, tiles };
}

// ───────────────────────── 条目分桶 ─────────────────────────

export interface Bounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

/** 均匀网格分桶索引：一个条目登记在它包围盒覆盖的所有格子里，查询时去重。 */
export class StaticItemIndex<T> {
  private readonly cellW: number;
  private readonly cellH: number;
  private readonly buckets: number[][];
  private readonly items: T[] = [];
  private readonly bounds: Bounds[] = [];

  constructor(
    readonly worldWidth: number,
    readonly worldHeight: number,
    readonly gridCols = 16,
    readonly gridRows = 16,
  ) {
    this.cellW = Math.max(1e-6, worldWidth / gridCols);
    this.cellH = Math.max(1e-6, worldHeight / gridRows);
    this.buckets = Array.from({ length: gridCols * gridRows }, () => []);
  }

  get size(): number {
    return this.items.length;
  }

  insert(item: T, b: Bounds): void {
    const id = this.items.length;
    this.items.push(item);
    this.bounds.push(b);
    const [c0, c1, r0, r1] = this.cellRange(b);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) this.buckets[r * this.gridCols + c]!.push(id);
    }
  }

  /** 返回与矩形相交的条目，保持插入顺序（绘制顺序稳定）。 */
  query(rect: Bounds): T[] {
    const [c0, c1, r0, r1] = this.cellRange(rect);
    const hit = new Set<number>();
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        for (const id of this.buckets[r * this.gridCols + c]!) {
          if (hit.has(id)) continue;
          const b = this.bounds[id]!;
          if (b.maxX < rect.minX || b.minX > rect.maxX || b.maxY < rect.minY || b.minY > rect.maxY) continue;
          hit.add(id);
        }
      }
    }
    return [...hit].sort((a, b) => a - b).map((id) => this.items[id]!);
  }

  private cellRange(b: Bounds): [number, number, number, number] {
    const clampC = (v: number) => Math.min(this.gridCols - 1, Math.max(0, v));
    const clampR = (v: number) => Math.min(this.gridRows - 1, Math.max(0, v));
    return [
      clampC(Math.floor(b.minX / this.cellW)),
      clampC(Math.floor(b.maxX / this.cellW)),
      clampR(Math.floor(b.minY / this.cellH)),
      clampR(Math.floor(b.maxY / this.cellH)),
    ];
  }
}

/** 复用瓦片索引拾取可见路线；离线远小于拾取半径时也能点选。 */
export function pickStaticRoute(index: StaticItemIndex<StaticRouteShape>, x: number, y: number, radius: number, tileScale: number): string | null {
  const candidates = index.query({ minX: x - radius, minY: y - radius, maxX: x + radius, maxY: y + radius });
  let best = radius * radius, id: string | null = null;
  for (const route of candidates) {
    if (tileScale < (route.minScale ?? 0)) continue;
    for (let i = 1; i < route.points.length; i++) {
      const [a, b] = route.points[i - 1]!, [c, d] = route.points[i]!;
      const dx = c - a, dy = d - b, length = dx * dx + dy * dy;
      const t = length ? Math.max(0, Math.min(1, ((x - a) * dx + (y - b) * dy) / length)) : 0;
      const squared = (a + t * dx - x) ** 2 + (b + t * dy - y) ** 2;
      if (squared <= best) { best = squared; id = route.id; }
    }
  }
  return id;
}

export function boundsOfPoints(points: readonly (readonly [number, number])[], pad = 0): Bounds {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
}

// ───────────────────────── 静态场景（世界坐标） ─────────────────────────

export interface StaticRegionShape {
  readonly id: string;
  readonly color: string;
  readonly points: readonly (readonly [number, number])[];
}

export interface StaticRouteShape {
  readonly id: string;
  readonly tier: 0 | 1 | 2;
  readonly dashed: boolean;
  /** 路线颜色（按地形类型）；为空时用样式里的等级色。 */
  readonly color?: string;
  /** 最小烘焙档位（端点地点出现后才画）；缺省为 0。 */
  readonly minScale?: number;
  readonly points: readonly (readonly [number, number])[];
}

export interface StaticLayerStyle {
  readonly paper: string;
  readonly ink: string;
  readonly mutedInk: string;
  readonly sea: string;
  readonly landLow: string;
  readonly landHigh: string;
  readonly coast: string;
  readonly river: string;
  readonly regionFallback: string;
  readonly route: readonly [string, string, string];
  /** 各级路线屏幕线宽（像素）。 */
  readonly routeWidthPx: readonly [number, number, number];
  /** 各级路线开始显示的「烘焙档位」下限；低于该档位不烘焙（与 LOD 一致：远看不画小路）。 */
  readonly routeMinScale: readonly [number, number, number];
}

/** 一次构建、多次查询的静态场景：数据签名变化时才重建。 */
export interface StaticScene {
  readonly signature: string;
  readonly worldWidth: number;
  readonly worldHeight: number;
  readonly terrain: StaticTerrainLayer | null;
  readonly terrainIndex: StaticItemIndex<StaticTerrainCell> | null;
  readonly reliefIndex: StaticItemIndex<TerrainReliefIcon> | null;
  readonly sketchGrid: boolean;
  readonly regionIndex: StaticItemIndex<StaticRegionShape>;
  readonly routeIndex: StaticItemIndex<StaticRouteShape>;
  readonly regionCount: number;
  readonly routeCount: number;
}

export function buildStaticScene(
  input: StaticLayerInput,
  resolveColor: (raw: string | undefined) => string,
  resolveRouteColor?: (route: AtlasSceneRoute) => string | undefined,
  resolveRouteMinScale?: (route: AtlasSceneRoute) => number,
): StaticScene {
  const W = input.worldWidth;
  const H = input.worldHeight;
  const toWorld = (pts: readonly { u: number; v: number }[]) => pts.map((p) => [p.u * W, p.v * H] as const);

  let terrainIndex: StaticItemIndex<StaticTerrainCell> | null = null;
  let reliefIndex: StaticItemIndex<TerrainReliefIcon> | null = null;
  if (input.terrain) {
    reliefIndex = new StaticItemIndex<TerrainReliefIcon>(W, H, 24, 24);
    for (const icon of input.terrain.reliefs) {
      // 三种雕版的保守包围盒：包含树梢、山脚曲线和最外侧描边。
      const r = icon.scale * 17 + 1;
      reliefIndex.insert(icon, { minX: icon.x - r, maxX: icon.x + r, minY: icon.baseY - r, maxY: icon.baseY + icon.scale + 1 });
    }
    terrainIndex = new StaticItemIndex<StaticTerrainCell>(W, H, 24, 24);
    for (const cell of input.terrain.cells) {
      if (cell.polygon.length < 3) continue;
      terrainIndex.insert(cell, boundsOfPoints(cell.polygon, 1));
    }
  }

  const regionIndex = new StaticItemIndex<StaticRegionShape>(W, H);
  for (const region of input.regions) {
    const points = toWorld(region.points);
    regionIndex.insert({ id: region.id, color: resolveColor(region.color), points }, boundsOfPoints(points, 4));
  }

  const routeIndex = new StaticItemIndex<StaticRouteShape>(W, H, 32, 32);
  for (const route of input.routes) {
    const points = toWorld(route.points);
    const color = resolveRouteColor?.(route);
    const minScale = resolveRouteMinScale?.(route) ?? 0;
    routeIndex.insert(
      { id: route.id, tier: route.tier, dashed: route.dashed, ...(color ? { color } : {}), ...(minScale > 0 ? { minScale } : {}), points },
      boundsOfPoints(points, 4),
    );
  }

  return {
    signature: computeStaticLayerSignature(input),
    worldWidth: W,
    worldHeight: H,
    terrain: input.terrain,
    terrainIndex,
    reliefIndex,
    sketchGrid: input.sketchGrid,
    regionIndex,
    routeIndex,
    regionCount: input.regions.length,
    routeCount: input.routes.length,
  };
}

// ───────────────────────── 烘焙 ─────────────────────────

/** 烘焙所需的最小 Canvas2D 接口（便于单测注入记录型 ctx）。 */
export interface BakeContext {
  fillStyle: string | CanvasGradient | CanvasPattern;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  lineWidth: number;
  globalAlpha: number;
  lineJoin: CanvasLineJoin;
  lineCap: CanvasLineCap;
  save(): void;
  restore(): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
  fill(path?: Path2D): void;
  stroke(path?: Path2D): void;
  setLineDash(segments: number[]): void;
  drawImage(image: CanvasImageSource, sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number): void;
}

export interface BakeOptions {
  readonly style: StaticLayerStyle;
  /** 已加载的图片底图（picture-2d）与其在世界中的绘制矩形（object-contain 口径）。 */
  readonly basemap?: { readonly image: CanvasImageSource; readonly width: number; readonly height: number } | null;
  /** 创建 Path2D 的工厂（jsdom 没有 Path2D 时传 null 跳过海岸线 / 河流）。 */
  readonly makePath?: ((d: string) => Path2D) | null;
}

export interface BakeStats {
  readonly terrainCells: number;
  readonly regions: number;
  readonly routes: number;
}

/** 两个 #rrggbb 颜色线性插值。 */
export function mixHex(a: string, b: string, t: number): string {
  const pa = parseHex(a);
  const pb = parseHex(b);
  if (!pa || !pb) return t < 0.5 ? a : b;
  const k = Math.min(1, Math.max(0, t));
  const c = pa.map((v, i) => Math.round(v + (pb[i]! - v) * k));
  return `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

function parseHex(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = Number.parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** containFit：与旧视图 `object-contain` 相同的底图落位。 */
export function containFit(imgW: number, imgH: number, boxW: number, boxH: number): { x: number; y: number; w: number; h: number } {
  if (!(imgW > 0 && imgH > 0)) return { x: 0, y: 0, w: boxW, h: boxH };
  const s = Math.min(boxW / imgW, boxH / imgH);
  const w = imgW * s;
  const h = imgH * s;
  return { x: (boxW - w) / 2, y: (boxH - h) / 2, w, h };
}

const reliefGeometry = new WeakMap<TerrainReliefIcon, EngravedStampPaths>();

function drawRelief(ctx: BakeContext, icon: TerrainReliefIcon, style: StaticLayerStyle, makePath: (d: string) => Path2D): void {
  let paths = reliefGeometry.get(icon);
  if (!paths) {
    paths = icon.kind === "mountain" ? buildEngravedMountainPaths(icon.x, icon.baseY, 16 * icon.scale)
      : icon.kind === "hill" ? buildEngravedHillPaths(icon.x, icon.baseY, 12 * icon.scale)
      : buildEngravedForestPaths(icon.x, icon.baseY, icon.scale);
    reliefGeometry.set(icon, paths);
  }
  ctx.fillStyle = style.paper;
  ctx.globalAlpha = icon.kind === "forest" ? 0.9 : 0.82;
  ctx.fill(makePath(paths.light));
  ctx.fillStyle = style.ink;
  ctx.globalAlpha = icon.kind === "forest" ? 0.3 : 0.22;
  ctx.fill(makePath(paths.shade));
  ctx.strokeStyle = style.mutedInk;
  ctx.globalAlpha = 1;
  ctx.lineWidth = 0.7;
  ctx.stroke(makePath(paths.hatch));
  ctx.strokeStyle = style.ink;
  ctx.globalAlpha = 0.78;
  ctx.lineWidth = 1.1;
  ctx.stroke(makePath(paths.outline));
  ctx.globalAlpha = 0.6;
  ctx.lineWidth = 0.85;
  ctx.stroke(makePath(paths.detail));
  ctx.globalAlpha = 1;
}

/** 旧手绘图的 40×40 方格，以世界原点而不是瓦片边界对齐。 */
function drawSketchGrid(ctx: BakeContext, rect: Bounds, ink: string): void {
  const step = 40;
  ctx.beginPath();
  for (let x = Math.ceil(rect.minX / step) * step; x <= rect.maxX; x += step) {
    ctx.moveTo(x, rect.minY);
    ctx.lineTo(x, rect.maxY);
  }
  for (let y = Math.ceil(rect.minY / step) * step; y <= rect.maxY; y += step) {
    ctx.moveTo(rect.minX, y);
    ctx.lineTo(rect.maxX, y);
  }
  ctx.strokeStyle = ink;
  ctx.globalAlpha = 0.1;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.globalAlpha = 1;
}

/**
 * 把一块瓦片烘焙进 ctx（画布尺寸 = 瓦片世界尺寸 × scale）。
 * 层序：纸面 → 草图网格 / 底图 / 地形 → 海岸线 → 河流 → 雕版 → 区域 → 路线（按级别从细到粗）。
 */
export function bakeStaticTile(ctx: BakeContext, scene: StaticScene, tile: StaticTile, options: BakeOptions): BakeStats {
  const { style } = options;
  const s = tile.scale;
  const pxW = Math.ceil(tile.w * s);
  const pxH = Math.ceil(tile.h * s);
  const rect: Bounds = { minX: tile.x, minY: tile.y, maxX: tile.x + tile.w, maxY: tile.y + tile.h };

  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, pxW, pxH);
  ctx.fillStyle = scene.terrain ? style.sea : style.paper;
  ctx.fillRect(0, 0, pxW, pxH);
  ctx.setTransform(s, 0, 0, s, -tile.x * s, -tile.y * s);
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  if (options.basemap) {
    const fit = containFit(options.basemap.width, options.basemap.height, scene.worldWidth, scene.worldHeight);
    const kx = options.basemap.width / fit.w;
    const ky = options.basemap.height / fit.h;
    const ix0 = Math.max(fit.x, rect.minX);
    const iy0 = Math.max(fit.y, rect.minY);
    const ix1 = Math.min(fit.x + fit.w, rect.maxX);
    const iy1 = Math.min(fit.y + fit.h, rect.maxY);
    if (ix1 > ix0 && iy1 > iy0) {
      ctx.drawImage(
        options.basemap.image,
        (ix0 - fit.x) * kx, (iy0 - fit.y) * ky, (ix1 - ix0) * kx, (iy1 - iy0) * ky,
        ix0, iy0, ix1 - ix0, iy1 - iy0,
      );
    }
  }

  let terrainCells = 0;
  if (scene.terrain && scene.terrainIndex) {
    const sea = scene.terrain.seaLevel;
    for (const cell of scene.terrainIndex.query(rect)) {
      const t = cell.isLand ? (cell.height - sea) / Math.max(1, 100 - sea) : 0;
      ctx.fillStyle = cell.isLand ? mixHex(style.landLow, style.landHigh, t) : mixHex(style.sea, style.landLow, Math.max(0, cell.height / Math.max(1, sea)) * 0.25);
      ctx.strokeStyle = ctx.fillStyle;
      ctx.lineWidth = 1 / s;
      ctx.beginPath();
      const poly = cell.polygon;
      ctx.moveTo(poly[0]![0], poly[0]![1]);
      for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i]![0], poly[i]![1]);
      ctx.closePath();
      ctx.fill();
      // 同色描边一像素，消除相邻单元之间的抗锯齿缝。
      ctx.stroke();
      terrainCells++;
    }
    if (options.makePath) {
      ctx.strokeStyle = style.coast;
      ctx.lineWidth = 1.4 / s;
      for (const d of scene.terrain.coastlinePaths) ctx.stroke(options.makePath(d));
      ctx.fillStyle = style.river;
      for (const d of scene.terrain.riverPaths) ctx.fill(options.makePath(d));
      for (const icon of scene.reliefIndex!.query(rect)) drawRelief(ctx, icon, style, options.makePath);
    }
  } else if (scene.sketchGrid) {
    drawSketchGrid(ctx, rect, style.ink);
  }

  const regions = scene.regionIndex.query(rect);
  for (const region of regions) {
    ctx.beginPath();
    ctx.moveTo(region.points[0]![0], region.points[0]![1]);
    for (let i = 1; i < region.points.length; i++) ctx.lineTo(region.points[i]![0], region.points[i]![1]);
    ctx.closePath();
    ctx.globalAlpha = 0.14;
    ctx.fillStyle = region.color || style.regionFallback;
    ctx.fill();
    ctx.globalAlpha = 0.7;
    ctx.strokeStyle = region.color || style.regionFallback;
    ctx.lineWidth = 1.6 / s;
    ctx.setLineDash([6 / s, 4 / s]);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.globalAlpha = 1;

  let routeCount = 0;
  const routes = scene.routeIndex.query(rect);
  for (const tier of [2, 1, 0] as const) {
    if (s < style.routeMinScale[tier]) continue;
    ctx.lineWidth = style.routeWidthPx[tier] / s;
    // 同级、同虚实、同颜色的路线合并成一条路径一次描边。
    const groups = new Map<string, StaticRouteShape[]>();
    for (const route of routes) {
      if (route.tier !== tier || s < (route.minScale ?? 0)) continue;
      const key = `${route.dashed ? 1 : 0}|${route.color ?? style.route[tier]}`;
      const list = groups.get(key);
      if (list) list.push(route);
      else groups.set(key, [route]);
    }
    for (const [key, list] of groups) {
      const sep = key.indexOf("|");
      ctx.setLineDash(key.slice(0, sep) === "1" ? [7 / s, 5 / s] : []);
      ctx.strokeStyle = key.slice(sep + 1);
      ctx.beginPath();
      for (const route of list) {
        ctx.moveTo(route.points[0]![0], route.points[0]![1]);
        for (let i = 1; i < route.points.length; i++) ctx.lineTo(route.points[i]![0], route.points[i]![1]);
        routeCount++;
      }
      ctx.stroke();
    }
  }
  ctx.setLineDash([]);
  ctx.restore();

  return { terrainCells, regions: regions.length, routes: routeCount };
}

// ───────────────────────── LRU ─────────────────────────

/** 瓦片纹理 LRU：超过上限时回收最久未用的瓦片（`pinned` 中的键不回收）。 */
export class TileLruCache<T> {
  private readonly map = new Map<string, T>();

  constructor(
    readonly maxEntries: number,
    private readonly dispose: (key: string, value: T) => void,
  ) {}

  get size(): number {
    return this.map.size;
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  get(key: string): T | undefined {
    const value = this.map.get(key);
    if (value !== undefined) {
      this.map.delete(key);
      this.map.set(key, value);
    }
    return value;
  }

  set(key: string, value: T, pinned?: ReadonlySet<string>): string[] {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    const evicted: string[] = [];
    if (this.map.size <= this.maxEntries) return evicted;
    for (const [k, v] of this.map) {
      if (this.map.size <= this.maxEntries) break;
      if (k === key || pinned?.has(k)) continue;
      this.map.delete(k);
      this.dispose(k, v);
      evicted.push(k);
    }
    return evicted;
  }

  keys(): string[] {
    return [...this.map.keys()];
  }

  clear(): void {
    for (const [k, v] of this.map) this.dispose(k, v);
    this.map.clear();
  }
}
