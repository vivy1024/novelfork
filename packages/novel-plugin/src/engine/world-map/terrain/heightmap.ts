/**
 * 移植自 Azgaar Fantasy-Map-Generator (MIT)，详见仓库根 NOTICE。
 *
 * 抖动网格采样 + Voronoi 剖分 + Azgaar 高程模板脚本引擎（Hill/Pit/Range/Trough/Strait/Mask/Add/Multiply/Smooth/Invert）。
 * 所有随机步从 params.seed 派生（mulberry32 + 整数格点哈希噪声），同种子同参数输出逐比特一致。
 */

import { Delaunay } from "d3-delaunay";
import type {
  TerrainCell,
  TerrainGenerationParams,
  TerrainHeightPatch,
  TerrainHeightmapResult,
} from "./types.js";

// ---------------------------------------------------------------------------
// 确定性伪随机：mulberry32 与整数格点哈希（移植时以确定性流替换原版的 Math.random = Alea(seed)）
// ---------------------------------------------------------------------------

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 整数元组的 murmur3 风格确定性哈希，输出 [0, 1)。 */
export function hashInts(seed: number, ...values: number[]): number {
  let h = seed | 0;
  for (const value of values) {
    h = Math.imul(h ^ (value | 0), 0x5bd1e995);
    h ^= h >>> 13;
  }
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

/** 位置键控的二维值噪声（与调用顺序无关，保证确定性）。 */
export function valueNoise2D(x: number, y: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = smoothstep(x - ix);
  const fy = smoothstep(y - iy);
  const v00 = hashInts(seed, ix, iy);
  const v10 = hashInts(seed, ix + 1, iy);
  const v01 = hashInts(seed, ix, iy + 1);
  const v11 = hashInts(seed, ix + 1, iy + 1);
  const vx0 = v00 + (v10 - v00) * fx;
  const vx1 = v01 + (v11 - v01) * fx;
  return vx0 + (vx1 - vx0) * fy;
}

export function fbm2D(x: number, y: number, seed: number, octaves = 3): number {
  let value = 0;
  let amplitude = 0.5;
  let frequency = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i += 1) {
    value += valueNoise2D(x * frequency, y * frequency, seed + i * 101) * amplitude;
    norm += amplitude;
    amplitude *= 0.5;
    frequency *= 2.03;
  }
  return value / norm;
}

// ---------------------------------------------------------------------------
// 高程值域工具（对应原版的 lim / getNumberInRange / P）
// ---------------------------------------------------------------------------

const lim = (v: number): number => Math.min(100, Math.max(0, v));

function createRangeTools(rng: () => number) {
  /** 解析 "min-max" 或单值字符串并在区间内取随机数（对应原版 getNumberInRange）。 */
  const getNumberInRange = (range: string): number => {
    if (!range) return 0;
    const parts = range.split("-");
    const min = parseFloat(parts[0]) || 0;
    const maxPart = parts.length > 1 ? parseFloat(parts[parts.length - 1]) : NaN;
    const max = Number.isFinite(maxPart) ? maxPart : min;
    return min + rng() * (max - min);
  };

  /** 小数计数按概率取整（对应原版 P()）：count=1.5 → 一半概率 2，一半 1。 */
  const countInRange = (range: string): number => {
    const v = getNumberInRange(range);
    const floor = Math.floor(v);
    return rng() < v - floor ? floor + 1 : floor;
  };

  return { getNumberInRange, countInRange };
}

// ---------------------------------------------------------------------------
// Voronoi 网格构建
// ---------------------------------------------------------------------------

interface VoronoiMesh {
  readonly xs: Float64Array;
  readonly ys: Float64Array;
  readonly neighbors: ReadonlyArray<readonly number[]>;
  readonly polygons: ReadonlyArray<readonly (readonly [number, number])[]>;
  /** 精确最近点查询（delaunay.find 的薄封装）。 */
  find(x: number, y: number): number;
}

export function buildVoronoiMesh(params: TerrainGenerationParams): VoronoiMesh {
  const { width, height, cellCount, seed } = params;
  const aspect = width / height;
  // 抖动网格的行列数尽量贴近 cellCount（对应原版 jittered square grid）
  let cols = Math.max(2, Math.round(Math.sqrt(cellCount * aspect)));
  let rows = Math.max(2, Math.round(cellCount / cols));
  // 微调列数让行列乘积最接近 cellCount
  let best = Infinity;
  let bestCols = cols;
  for (let c = Math.max(2, cols - 2); c <= cols + 2; c += 1) {
    const r = Math.max(2, Math.round(cellCount / c));
    const diff = Math.abs(c * r - cellCount);
    if (diff < best) {
      best = diff;
      bestCols = c;
    }
  }
  cols = bestCols;
  rows = Math.max(2, Math.round(cellCount / cols));

  const n = cols * rows;
  const cw = width / cols;
  const ch = height / rows;
  const rng = mulberry32((seed * 2654435761 + 0x9e3779b9) >>> 0);

  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  const cellW = cw * 0.5;
  const cellH = ch * 0.5;
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const i = row * cols + col;
      // 抖动 ±1/4 边长，最外圈钉在画布边缘内侧半格，确保海岸线无需处理画布边界裁剪
      const jx = (rng() - 0.5) * cellW;
      const jy = (rng() - 0.5) * cellH;
      const x = (col + 0.5) * cw + jx;
      const y = (row + 0.5) * ch + jy;
      xs[i] = Math.min(width - 0.001, Math.max(0.001, x));
      ys[i] = Math.min(height - 0.001, Math.max(0.001, y));
    }
  }

  const delaunay = Delaunay.from(
    Array.from({ length: n }, (_, i) => [xs[i], ys[i]] as [number, number]),
  );
  const voronoi = delaunay.voronoi([0, 0, width, height]);

  // 邻居表：去重并按首次出现顺序固定（d3-delaunay 输出本身确定）
  const neighborSets: Set<number>[] = Array.from({ length: n }, () => new Set<number>());
  const neighborsOrder: number[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i += 1) {
    for (const j of delaunay.neighbors(i)) {
      if (!neighborSets[i].has(j)) {
        neighborSets[i].add(j);
        neighborsOrder[i].push(j);
      }
    }
  }
  // d3-delaunay 的邻居遍历对每个点各扫一遍，i→j 与 j→i 互为邻居；
  // 但遍历顺序不对称，统一按环绕角度排序（角度并列时按 id）以获得稳定邻接顺序。
  const neighbors: number[][] = neighborsOrder.map((list, i) => {
    const cx = xs[i];
    const cy = ys[i];
    return list.slice().sort((a, b) => {
      const da = Math.atan2(ys[a] - cy, xs[a] - cx);
      const db = Math.atan2(ys[b] - cy, xs[b] - cx);
      return da === db ? a - b : da - db;
    });
  });

  const polygons: (readonly [number, number])[][] = [];
  for (let i = 0; i < n; i += 1) {
    const poly = voronoi.cellPolygon(i);
    if (!poly || poly.length < 4) {
      // 退化情况（理论上网格规则不会发生）：用中心点周围的小方块兜底
      const cx = xs[i];
      const cy = ys[i];
      polygons.push([
        [cx - 1, cy - 1],
        [cx + 1, cy - 1],
        [cx + 1, cy + 1],
        [cx - 1, cy + 1],
      ]);
    } else {
      // cellPolygon 首尾重复，去掉末点
      const pts: [number, number][] = [];
      for (let k = 0; k < poly.length - 1; k += 1) {
        pts.push([poly[k][0], poly[k][1]]);
      }
      polygons.push(pts);
    }
  }

  const find = (x: number, y: number): number => delaunay.find(x, y);

  return { xs, ys, neighbors, polygons, find };
}

// ---------------------------------------------------------------------------
// 高程模板脚本（Azgaar step-script 移植，五种小说向模板）
// 步格式：Tool count height rangeX rangeY（百分比区间字符串，与原版语义一致）
// ---------------------------------------------------------------------------

type HeightmapOp =
  | { readonly tool: "Hill" | "Pit" | "Range" | "Trough"; readonly count: string; readonly height: string; readonly rangeX: string; readonly rangeY: string }
  | { readonly tool: "Strait"; readonly count: string; readonly direction: "vertical" | "horizontal" }
  | { readonly tool: "Mask"; readonly power: number }
  | { readonly tool: "Invert"; readonly count: number; readonly axes: "x" | "y" | "both" }
  | { readonly tool: "Add"; readonly value: number; readonly range: string }
  | { readonly tool: "Multiply"; readonly value: number; readonly range: string }
  | { readonly tool: "Smooth"; readonly factor: number };

/**
 * 五种地形模板的步骤脚本。
 * 数值参考 Azgaar 原版模板（continents/archipelago/mediterranean/pangea/isthmus），
 * 按小说题材语义重排：单一大洲、九州四海、破碎群岛、东西双陆、内海环陆。
 */
const TEMPLATE_SCRIPTS: Record<TerrainGenerationParams["template"], readonly HeightmapOp[]> = {
  // 单一大洲：中央大山块 + 少量山脉脊线 + 边缘压海
  continent: [
    { tool: "Hill", count: "1", height: "80-90", rangeX: "40-60", rangeY: "35-60" },
    { tool: "Hill", count: "1", height: "60-80", rangeX: "25-40", rangeY: "40-60" },
    { tool: "Hill", count: "5-7", height: "15-30", rangeX: "25-75", rangeY: "15-85" },
    { tool: "Multiply", value: 0.6, range: "land" },
    { tool: "Hill", count: "8-10", height: "5-10", rangeX: "15-85", rangeY: "20-80" },
    { tool: "Range", count: "1-2", height: "30-60", rangeX: "15-45", rangeY: "25-75" },
    { tool: "Range", count: "1-2", height: "30-60", rangeX: "55-90", rangeY: "25-75" },
    { tool: "Smooth", factor: 3 },
    { tool: "Trough", count: "2-3", height: "15-20", rangeX: "15-85", rangeY: "20-80" },
    { tool: "Pit", count: "2-4", height: "10-20", rangeX: "15-85", rangeY: "20-80" },
    { tool: "Mask", power: 4 },
  ],
  // 九州四海：主体陆块 + 多条山脉分隔州域 + 外海与港湾
  "nine-provinces": [
    { tool: "Hill", count: "1", height: "85-95", rangeX: "35-60", rangeY: "35-60" },
    { tool: "Hill", count: "2-3", height: "50-70", rangeX: "15-45", rangeY: "20-80" },
    { tool: "Hill", count: "2-3", height: "50-70", rangeX: "60-85", rangeY: "20-80" },
    { tool: "Hill", count: "4-6", height: "20-25", rangeX: "15-85", rangeY: "20-80" },
    { tool: "Multiply", value: 0.55, range: "land" },
    { tool: "Smooth", factor: 2 },
    { tool: "Range", count: "3-4", height: "25-50", rangeX: "15-40", rangeY: "20-50" },
    { tool: "Range", count: "2-4", height: "25-50", rangeX: "60-85", rangeY: "40-80" },
    { tool: "Range", count: "1-2", height: "20-40", rangeX: "30-70", rangeY: "15-85" },
    { tool: "Trough", count: "3-5", height: "20-35", rangeX: "15-85", rangeY: "45-65" },
    { tool: "Trough", count: "1-2", height: "15-25", rangeX: "40-60", rangeY: "15-85" },
    { tool: "Pit", count: "4-6", height: "20-30", rangeX: "10-90", rangeY: "10-90" },
    { tool: "Hill", count: "1", height: "15-25", rangeX: "80-92", rangeY: "15-35" },
    { tool: "Mask", power: 3.5 },
    { tool: "Smooth", factor: 1 },
  ],
  // 破碎群岛：多个离散海岛高地 + 深海通道
  archipelago: [
    { tool: "Add", value: 11, range: "all" },
    { tool: "Range", count: "2-3", height: "40-60", rangeX: "20-80", rangeY: "20-80" },
    { tool: "Hill", count: "5", height: "15-20", rangeX: "10-90", rangeY: "30-70" },
    { tool: "Hill", count: "2", height: "10-15", rangeX: "10-30", rangeY: "20-80" },
    { tool: "Hill", count: "2", height: "10-15", rangeX: "60-90", rangeY: "20-80" },
    { tool: "Hill", count: "3-4", height: "20-35", rangeX: "25-75", rangeY: "25-75" },
    { tool: "Smooth", factor: 3 },
    { tool: "Trough", count: "10", height: "20-30", rangeX: "5-95", rangeY: "5-95" },
    { tool: "Strait", count: "2", direction: "vertical" },
    { tool: "Strait", count: "2", direction: "horizontal" },
    { tool: "Pit", count: "3-5", height: "15-25", rangeX: "10-90", rangeY: "10-90" },
  ],
  // 东西双陆：左右两块大陆 + 中央海峡
  "twin-continents": [
    { tool: "Hill", count: "1", height: "80-90", rangeX: "18-32", rangeY: "35-60" },
    { tool: "Hill", count: "1", height: "80-90", rangeX: "68-82", rangeY: "35-60" },
    { tool: "Hill", count: "2-3", height: "30-50", rangeX: "10-38", rangeY: "20-80" },
    { tool: "Hill", count: "2-3", height: "30-50", rangeX: "62-90", rangeY: "20-80" },
    { tool: "Multiply", value: 0.6, range: "land" },
    { tool: "Hill", count: "4-6", height: "5-10", rangeX: "10-90", rangeY: "20-80" },
    { tool: "Range", count: "1-2", height: "30-50", rangeX: "10-35", rangeY: "25-75" },
    { tool: "Range", count: "1-2", height: "30-50", rangeX: "65-90", rangeY: "25-75" },
    { tool: "Smooth", factor: 3 },
    { tool: "Trough", count: "2-3", height: "25-40", rangeX: "44-56", rangeY: "10-90" },
    { tool: "Strait", count: "2-3", direction: "vertical" },
    { tool: "Trough", count: "2-3", height: "10-20", rangeX: "15-85", rangeY: "20-80" },
    { tool: "Pit", count: "3-4", height: "10-20", rangeX: "15-85", rangeY: "20-80" },
    { tool: "Mask", power: 4 },
  ],
  // 内海环陆：环状陆地包围中央内海（参考原版 mediterranean 的 Mask -2 反向掩模）
  "inland-sea": [
    { tool: "Range", count: "4-6", height: "30-80", rangeX: "0-100", rangeY: "0-10" },
    { tool: "Range", count: "4-6", height: "30-80", rangeX: "0-100", rangeY: "90-100" },
    { tool: "Hill", count: "6-8", height: "30-50", rangeX: "10-90", rangeY: "0-5" },
    { tool: "Hill", count: "6-8", height: "30-50", rangeX: "10-90", rangeY: "95-100" },
    { tool: "Hill", count: "2-3", height: "25-45", rangeX: "0-8", rangeY: "25-75" },
    { tool: "Hill", count: "2-3", height: "25-45", rangeX: "92-100", rangeY: "25-75" },
    { tool: "Multiply", value: 0.9, range: "land" },
    { tool: "Mask", power: -2 },
    { tool: "Smooth", factor: 1 },
    { tool: "Hill", count: "1-2", height: "20-40", rangeX: "0-5", rangeY: "30-70" },
    { tool: "Hill", count: "1-2", height: "20-40", rangeX: "95-100", rangeY: "30-70" },
    { tool: "Trough", count: "3-6", height: "40-50", rangeX: "0-100", rangeY: "0-10" },
    { tool: "Trough", count: "3-6", height: "40-50", rangeX: "0-100", rangeY: "90-100" },
    { tool: "Trough", count: "1-2", height: "30-45", rangeX: "42-58", rangeY: "42-58" },
  ],
};

// ---------------------------------------------------------------------------
// 高程模板引擎（Azgaar 算法在 Voronoi 邻接图上的移植）
// ---------------------------------------------------------------------------

/** blobPower / linePower 查表（原版按 cellsDesired 取近似档），中间档线性插值。 */
function lookupPower(table: ReadonlyArray<readonly [number, number]>, cells: number): number {
  if (cells <= table[0][0]) return table[0][1];
  for (let i = 1; i < table.length; i += 1) {
    if (cells <= table[i][0]) {
      const [x0, y0] = table[i - 1];
      const [x1, y1] = table[i];
      const t = (cells - x0) / (x1 - x0);
      return y0 + (y1 - y0) * t;
    }
  }
  return table[table.length - 1][1];
}

const BLOB_POWER_TABLE: ReadonlyArray<readonly [number, number]> = [
  [1000, 0.93],
  [2000, 0.95],
  [5000, 0.97],
  [10000, 0.98],
];

const LINE_POWER_TABLE: ReadonlyArray<readonly [number, number]> = [
  [1000, 0.75],
  [2000, 0.77],
  [5000, 0.79],
  [10000, 0.81],
];

class HeightmapEngine {
  private readonly mesh: VoronoiMesh;
  private readonly heights: Uint8Array;
  private readonly rng: () => number;
  private readonly blobPower: number;
  private readonly linePower: number;
  private readonly width: number;
  private readonly height: number;
  private readonly getNumberInRange: (range: string) => number;
  private readonly countInRange: (range: string) => number;

  constructor(mesh: VoronoiMesh, params: TerrainGenerationParams, rng: () => number) {
    this.mesh = mesh;
    this.rng = rng;
    this.width = params.width;
    this.height = params.height;
    this.heights = new Uint8Array(mesh.xs.length);
    const cells = mesh.xs.length;
    this.blobPower = lookupPower(BLOB_POWER_TABLE, cells);
    this.linePower = lookupPower(LINE_POWER_TABLE, cells);
    const tools = createRangeTools(rng);
    this.getNumberInRange = tools.getNumberInRange;
    this.countInRange = tools.countInRange;
  }

  get result(): Uint8Array {
    return this.heights;
  }

  private pointInRange(range: string, length: number): number {
    const parts = range.split("-");
    const min = (parseFloat(parts[0]) || 0) / 100;
    const maxPart = parts.length > 1 ? parseFloat(parts[parts.length - 1]) : NaN;
    const max = (Number.isFinite(maxPart) ? maxPart : min * 100) / 100;
    return (min + this.rng() * (max - min)) * length;
  }

  /** Hill：单点种子 + 广度优先指数衰减叠加（原版 addHill）。 */
  addHill(count: string, height: string, rangeX: string, rangeY: string): void {
    const { mesh, heights } = this;
    const n = heights.length;
    const desired = this.countInRange(count);

    for (let k = 0; k < desired; k += 1) {
      const change = new Uint8Array(n);
      let start = 0;
      const h = Math.min(100, Math.max(1, this.getNumberInRange(height)));

      let limit = 0;
      do {
        const x = this.pointInRange(rangeX, this.width);
        const y = this.pointInRange(rangeY, this.height);
        start = mesh.find(x, y);
        limit += 1;
      } while (heights[start] + h > 90 && limit < 50);

      change[start] = h;
      // 手写数组队列 + 头指针，避免 shift() 的 O(n²)
      const queue: number[] = [start];
      let head = 0;
      while (head < queue.length) {
        const q = queue[head];
        head += 1;
        for (const c of mesh.neighbors[q]) {
          if (change[c]) continue;
          change[c] = change[q] ** this.blobPower * (this.rng() * 0.2 + 0.9);
          if (change[c] > 1) queue.push(c);
        }
      }

      for (let i = 0; i < n; i += 1) {
        if (change[i]) heights[i] = lim(heights[i] + change[i]);
      }
    }
  }

  /** Pit：单点洼地 + 广度优先衰减下压（原版 addPit）。 */
  addPit(count: string, height: string, rangeX: string, rangeY: string): void {
    const { mesh, heights } = this;
    const n = heights.length;
    const desired = this.countInRange(count);

    for (let k = 0; k < desired; k += 1) {
      const used = new Uint8Array(n);
      let start = 0;
      let h = Math.min(100, Math.max(1, this.getNumberInRange(height)));

      let limit = 0;
      do {
        const x = this.pointInRange(rangeX, this.width);
        const y = this.pointInRange(rangeY, this.height);
        start = mesh.find(x, y);
        limit += 1;
      } while (heights[start] < 20 && limit < 50);

      const queue: number[] = [start];
      // 与原版一致：起点不预标记，允许在扩散中被自身下压，形成完整洼地
      let head = 0;
      while (head < queue.length) {
        const q = queue[head];
        head += 1;
        h = h ** this.blobPower * (this.rng() * 0.2 + 0.9);
        if (h < 1) break;
        for (const c of mesh.neighbors[q]) {
          if (used[c]) continue;
          heights[c] = lim(heights[c] - h * (this.rng() * 0.2 + 0.9));
          used[c] = 1;
          queue.push(c);
        }
      }
    }
  }

  /** 山脊/海沟共用的贪心寻径（原版 getRange）：朝终点走，randomness 概率随机偏航。 */
  private walkRidge(startCell: number, endCell: number, used: Uint8Array, randomness: number): number[] {
    const { mesh } = this;
    const range = [startCell];
    let cur = startCell;
    used[cur] = 1;
    let guard = mesh.xs.length * 2;

    while (cur !== endCell && guard > 0) {
      guard -= 1;
      let min = Infinity;
      let next = -1;
      for (const e of mesh.neighbors[cur]) {
        if (used[e]) continue;
        let diff = (mesh.xs[endCell] - mesh.xs[e]) ** 2 + (mesh.ys[endCell] - mesh.ys[e]) ** 2;
        if (this.rng() > 1 - randomness) diff /= 2;
        if (diff < min) {
          min = diff;
          next = e;
        }
      }
      if (next < 0) return range;
      cur = next;
      range.push(cur);
      used[cur] = 1;
    }
    return range;
  }

  /** Range/Trough 共用的脊线抬升/下压扩散（原版 addRange/addTrough 主体）。 */
  private spreadRidge(
    count: string,
    height: string,
    rangeX: string,
    rangeY: string,
    sign: 1 | -1,
    randomness: number,
    widthDivMax: number,
  ): void {
    const { mesh, heights } = this;
    const n = heights.length;
    const desired = this.countInRange(count);

    for (let k = 0; k < desired; k += 1) {
      const used = new Uint8Array(n);
      let h = Math.min(100, Math.max(1, this.getNumberInRange(height)));

      // 起点落在指定区间；Trough 要求起点在陆地上
      let startCell = 0;
      let limit = 0;
      let startX = 0;
      let startY = 0;
      do {
        startX = this.pointInRange(rangeX, this.width);
        startY = this.pointInRange(rangeY, this.height);
        startCell = mesh.find(startX, startY);
        limit += 1;
      } while (sign === -1 && heights[startCell] < 20 && limit < 50);

      // 终点随机，与起点曼哈顿距离约束在 [width/8, width/div]
      let endCell = startCell;
      let endX = startX;
      let endY = startY;
      limit = 0;
      let dist = 0;
      do {
        endX = this.rng() * this.width * 0.8 + this.width * 0.1;
        endY = this.rng() * this.height * 0.7 + this.height * 0.15;
        dist = Math.abs(endY - startY) + Math.abs(endX - startX);
        limit += 1;
      } while ((dist < this.width / 8 || dist > this.width / widthDivMax) && limit < 50);
      endCell = mesh.find(endX, endY);

      const ridge = this.walkRidge(startCell, endCell, used, randomness);

      // 脊线逐层向外扩散，每层衰减 linePower
      let queue = ridge.slice();
      let layers = 0;
      while (queue.length) {
        const frontier = queue;
        queue = [];
        layers += 1;
        for (const i of frontier) {
          heights[i] = lim(heights[i] + sign * h * (this.rng() * 0.3 + 0.85));
        }
        h = h ** this.linePower - 1;
        if (h < 2) break;
        for (const f of frontier) {
          for (const i of mesh.neighbors[f]) {
            if (!used[i]) {
              queue.push(i);
              used[i] = 1;
            }
          }
        }
      }

      //  prominences：沿山脊每 6 格向下坡拉出一条支脉
      ridge.forEach((cur0, d) => {
        if (d % 6 !== 0) return;
        let cur = cur0;
        for (let l = 0; l < layers; l += 1) {
          let minIdx = -1;
          let minH = Infinity;
          for (const c of mesh.neighbors[cur]) {
            if (heights[c] < minH) {
              minH = heights[c];
              minIdx = c;
            }
          }
          if (minIdx < 0) break;
          heights[minIdx] = (heights[cur] * 2 + heights[minIdx]) / 3;
          cur = minIdx;
        }
      });
    }
  }

  addRange(count: string, height: string, rangeX: string, rangeY: string): void {
    this.spreadRidge(count, height, rangeX, rangeY, 1, 0.15, 3);
  }

  addTrough(count: string, height: string, rangeX: string, rangeY: string): void {
    this.spreadRidge(count, height, rangeX, rangeY, -1, 0.2, 2);
  }

  /** Strait：沿一条横/纵穿图走廊反复幂次压低，形成海峡通道（原版 addStrait）。 */
  addStrait(widthRange: string, direction: "vertical" | "horizontal"): void {
    const { mesh, heights } = this;
    const desiredWidth = Math.max(1, Math.min(this.countInRange(widthRange), 12));
    const used = new Uint8Array(heights.length);
    const vert = direction === "vertical";

    const startX = vert ? Math.floor(this.rng() * this.width * 0.4 + this.width * 0.3) : 5;
    const startY = vert ? 5 : Math.floor(this.rng() * this.height * 0.4 + this.height * 0.3);
    const endX = vert
      ? Math.floor(this.width - startX - this.width * 0.1 + this.rng() * this.width * 0.2)
      : this.width - 5;
    const endY = vert
      ? this.height - 5
      : Math.floor(this.height - startY - this.height * 0.1 + this.rng() * this.height * 0.2);

    const start = mesh.find(startX, startY);
    const end = mesh.find(endX, endY);
    const usedWalk = new Uint8Array(heights.length);
    let range = this.walkRidge(start, end, usedWalk, 0.2);

    const step = 0.1 / desiredWidth;
    for (let i = 0; i < desiredWidth; i += 1) {
      const remaining = desiredWidth - i;
      const exp = 0.9 - step * remaining;
      const query: number[] = [];
      for (const r of range) {
        for (const e of mesh.neighbors[r]) {
          if (used[e]) continue;
          used[e] = 1;
          query.push(e);
          heights[e] **= exp;
          if (heights[e] > 100) heights[e] = 5;
        }
      }
      range = query.slice();
    }
  }

  /** Mask：按到画布边缘的归一化距离衰减（原版 mask，power 为负时反转为内海）。 */
  mask(power: number): void {
    const { mesh, heights } = this;
    const fr = power ? Math.abs(power) : 1;
    for (let i = 0; i < heights.length; i += 1) {
      const nx = (2 * mesh.xs[i]) / this.width - 1;
      const ny = (2 * mesh.ys[i]) / this.height - 1;
      let distance = (1 - nx ** 2) * (1 - ny ** 2);
      if (power < 0) distance = 1 - distance;
      const masked = heights[i] * distance;
      heights[i] = lim((heights[i] * (fr - 1) + masked) / fr);
    }
  }

  /** Invert：按位置镜像（原版 invert 的 Voronoi 适配：用最近点查询代替网格索引）。 */
  invert(count: number, axes: "x" | "y" | "both"): void {
    // 原版按概率执行；count >= 1 时必定执行
    if (count < 1 && this.rng() >= count) return;
    const { mesh, heights } = this;
    const invertX = axes !== "y";
    const invertY = axes !== "x";
    const inverted = new Uint8Array(heights.length);
    for (let i = 0; i < heights.length; i += 1) {
      const x = invertX ? this.width - mesh.xs[i] : mesh.xs[i];
      const y = invertY ? this.height - mesh.ys[i] : mesh.ys[i];
      inverted[i] = heights[mesh.find(x, y)];
    }
    heights.set(inverted);
  }

  /** Add/Multiply：按区间线性变换（原版 modify；land 区间以 20 为海面基准）。 */
  modify(range: string, add: number, mult: number): void {
    const { heights } = this;
    const isLand = range === "land";
    const min = isLand ? 20 : range === "all" ? 0 : parseFloat(range.split("-")[0]) || 0;
    const max = isLand || range === "all" ? 100 : parseFloat(range.split("-")[1]) || 100;

    for (let i = 0; i < heights.length; i += 1) {
      let h = heights[i];
      if (h < min || h > max) continue;
      if (add) h = isLand ? Math.max(h + add, 20) : h + add;
      if (mult !== 1) h = isLand ? (h - 20) * mult + 20 : h * mult;
      heights[i] = lim(h);
    }
  }

  /** Smooth：邻域均值平滑（原版 smooth）。 */
  smooth(fr = 2, add = 0): void {
    const { mesh, heights } = this;
    const before = Uint8Array.from(heights);
    for (let i = 0; i < heights.length; i += 1) {
      let sum = before[i];
      let cnt = 1;
      for (const c of mesh.neighbors[i]) {
        sum += before[c];
        cnt += 1;
      }
      const mean = sum / cnt;
      heights[i] = fr === 1 ? mean + add : lim((before[i] * (fr - 1) + mean + add) / fr);
    }
  }

  runScript(script: readonly HeightmapOp[]): void {
    for (const op of script) {
      switch (op.tool) {
        case "Hill":
          this.addHill(op.count, op.height, op.rangeX, op.rangeY);
          break;
        case "Pit":
          this.addPit(op.count, op.height, op.rangeX, op.rangeY);
          break;
        case "Range":
          this.addRange(op.count, op.height, op.rangeX, op.rangeY);
          break;
        case "Trough":
          this.addTrough(op.count, op.height, op.rangeX, op.rangeY);
          break;
        case "Strait":
          this.addStrait(op.count, op.direction);
          break;
        case "Mask":
          this.mask(op.power);
          break;
        case "Invert":
          this.invert(op.count, op.axes);
          break;
        case "Add":
          this.modify(op.range, op.value, 1);
          break;
        case "Multiply":
          this.modify(op.range, 0, op.value);
          break;
        case "Smooth":
          this.smooth(op.factor);
          break;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// FNV-1a 高程指纹
// ---------------------------------------------------------------------------

export function fnv1aHex(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  // 64 位 FNV-1a 需要大数；这里用两组 32 位 FNV-1a（偶/奇偏移）拼成 16 位十六进制指纹，
  // 对同长度同内容输入完全确定，且满足「同种子同参数必一致」的契约。
  let h2 = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    h1 = Math.imul(h1 ^ bytes[i], 0x01000193);
    h2 = Math.imul(h2 ^ bytes[(i + 7) % bytes.length], 0x01000193);
  }
  return ((h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0"));
}

export function hashHeights(heights: Float32Array): string {
  const buf = new Uint8Array(heights.buffer, heights.byteOffset, heights.byteLength);
  return fnv1aHex(buf);
}

// ---------------------------------------------------------------------------
// 笔刷补丁与轻噪声
// ---------------------------------------------------------------------------

function applyPatches(heights: Float64Array, mesh: VoronoiMesh, params: TerrainGenerationParams): void {
  const scaleLen = Math.min(params.width, params.height);
  for (const patch of params.patches as readonly TerrainHeightPatch[]) {
    const cx = patch.u * params.width;
    const cy = patch.v * params.height;
    const radiusPx = Math.max(1, patch.radius * scaleLen);
    for (let i = 0; i < heights.length; i += 1) {
      const dx = mesh.xs[i] - cx;
      const dy = mesh.ys[i] - cy;
      const dist = Math.hypot(dx, dy);
      if (dist >= radiusPx) continue;
      const t = dist / radiusPx;
      // 高斯式平滑径向衰减：中心 ≈1，70% 半径处开始平滑收尾，边缘归 0
      const tail = smoothstep(Math.max(0, Math.min(1, (t - 0.7) / 0.3)));
      const falloff = Math.exp(-t * t * 2.2) * (1 - tail);
      heights[i] += patch.delta * falloff;
    }
  }
}

function applyGentleNoise(heights: Float64Array, mesh: VoronoiMesh, params: TerrainGenerationParams): void {
  const noiseSeed = (params.seed ^ 0x51f15eed) | 0;
  // 频率与网格尺寸解耦：约 4.5 个倍频波长横跨画布长边
  const freq = 4.5 / Math.max(params.width, params.height);
  for (let i = 0; i < heights.length; i += 1) {
    const n = fbm2D(mesh.xs[i] * freq, mesh.ys[i] * freq, noiseSeed, 3);
    heights[i] += (n - 0.5) * 6.5;
  }
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

export function generateHeightmap(params: TerrainGenerationParams): TerrainHeightmapResult {
  const mesh = buildVoronoiMesh(params);
  // 单一确定性随机流：网格抖动与子生成器各自派生独立种子，互不干扰
  const rng = mulberry32((params.seed ^ 0x8f3a5c9d) >>> 0);

  const engine = new HeightmapEngine(mesh, params, rng);
  engine.runScript(TEMPLATE_SCRIPTS[params.template] ?? TEMPLATE_SCRIPTS["nine-provinces"]);

  // 引擎内部与原版一样用 Uint8Array（整数截断是 BFS 衰减能终止的关键），后处理再转浮点
  const heights64 = Float64Array.from(engine.result);
  applyGentleNoise(heights64, mesh, params);
  applyPatches(heights64, mesh, params);

  const n = heights64.length;
  const heights = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    heights[i] = Math.round(Math.min(100, Math.max(0, heights64[i])) * 100) / 100;
  }

  const cells: TerrainCell[] = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const height = heights[i];
    const isLand = height >= params.seaLevel;
    let isCoast = false;
    if (isLand) {
      for (const c of mesh.neighbors[i]) {
        if (heights[c] < params.seaLevel) {
          isCoast = true;
          break;
        }
      }
    }
    cells[i] = {
      id: i,
      x: mesh.xs[i],
      y: mesh.ys[i],
      height,
      isLand,
      isCoast,
      neighbors: mesh.neighbors[i],
      polygon: mesh.polygons[i],
    };
  }

  return {
    params,
    cells,
    heights,
    heightHash: hashHeights(heights),
  };
}
