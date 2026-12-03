/**
 * 移植自 Azgaar Fantasy-Map-Generator (MIT)，详见仓库根 NOTICE。
 *
 * 河流生成管线：
 * 1. Priority-Flood 填洼（等价原版 resolveDepressions 的严格解），保证每个陆地格都有严格下坡出海路径；
 * 2. 按填洼后高程从高到低累积降水流量 flux，流向最低邻格（同高按单元 id 破平）；
 * 3. 按 Azgaar 汇流规则（flux 大者为主干）回溯提取主干河流；
 * 4. 沿程高程强制单调不增；宽度 w = max(0.6, min(8, flux^0.7 / 140))；
 * 5. 垂线偏移河岸 + Catmull-Rom（α=0.1，与原版 getRiverPath 一致）生成变宽河道闭合 SVG 多边形。
 */

import type { TerrainHeightmapResult, TerrainRiver, TerrainRiverPoint } from "./types.js";
import { hashInts } from "./heightmap.js";

/** 原版 MIN_FLUX_TO_FORM_RIVER。 */
export const MIN_FLUX_TO_FORM_RIVER = 30;

// ---------------------------------------------------------------------------
// Priority-Flood 填洼（保证每个陆地格存在严格更低或等高的下坡出口通向海洋）
// ---------------------------------------------------------------------------

class MinHeap {
  private keys: number[] = [];
  private values: number[] = [];

  get size(): number {
    return this.keys.length;
  }

  push(key: number, value: number): void {
    this.keys.push(key);
    this.values.push(value);
    let i = this.keys.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.keys[parent] <= this.keys[i]) break;
      this.swap(i, parent);
      i = parent;
    }
  }

  pop(): number {
    const top = this.values[0];
    const lastKey = this.keys.pop() as number;
    const lastValue = this.values.pop() as number;
    if (this.keys.length) {
      this.keys[0] = lastKey;
      this.values[0] = lastValue;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let smallest = i;
        if (l < this.keys.length && this.keys[l] < this.keys[smallest]) smallest = l;
        if (r < this.keys.length && this.keys[r] < this.keys[smallest]) smallest = r;
        if (smallest === i) break;
        this.swap(i, smallest);
        i = smallest;
      }
    }
    return top;
  }

  private swap(a: number, b: number): void {
    const k = this.keys[a];
    this.keys[a] = this.keys[b];
    this.keys[b] = k;
    const v = this.values[a];
    this.values[a] = this.values[b];
    this.values[b] = v;
  }
}

/**
 * Priority-Flood：海洋格作为种子，内陆洼地抬升到「比最低溢出邻格高 0.1」。
 * 返回的填洼高程场上，每个陆地格沿最陡下降方向都能严格单调入海。
 */
export function fillDepressions(heightmap: TerrainHeightmapResult): Float64Array {
  const { cells, heights, params } = heightmap;
  const seaLevel = params.seaLevel;
  const n = cells.length;
  const filled = new Float64Array(n);
  // 标准 Priority-Flood：入队即标记 queued，出队时无条件扩展（每格只入队一次）
  const queued = new Uint8Array(n);
  const heap = new MinHeap();

  for (let i = 0; i < n; i += 1) {
    if (heights[i] < seaLevel) {
      filled[i] = heights[i];
      queued[i] = 1;
      heap.push(filled[i], i);
    }
  }

  while (heap.size) {
    const cell = heap.pop();
    for (const nb of cells[cell].neighbors) {
      if (queued[nb]) continue;
      queued[nb] = 1;
      if (heights[nb] < seaLevel) {
        // 海洋格均已作为种子入队，理论不可达；防御性保留原高程
        filled[nb] = heights[nb];
      } else {
        // 陆地格：不低于溢出面 + ε，保证存在严格下坡出口（cell 即为该出口）
        filled[nb] = Math.max(heights[nb], filled[cell] + 0.1);
      }
      heap.push(filled[nb], nb);
    }
  }

  // 极端兜底（图不连通、无海洋可达时）：未入队格保留原高程
  for (let i = 0; i < n; i += 1) {
    if (!queued[i]) filled[i] = heights[i];
  }
  return filled;
}

// ---------------------------------------------------------------------------
// Catmull-Rom（centripetal 近似，α=0.1 与原版一致）转三次贝塞尔 SVG 段
// ---------------------------------------------------------------------------

function catmullRomPath(points: readonly (readonly [number, number])[]): string {
  const r = (v: number) => Math.round(v * 10) / 10;
  const n = points.length;
  if (n === 0) return "";
  if (n === 1) return `M${r(points[0][0])},${r(points[0][1])}`;
  if (n === 2) {
    return `M${r(points[0][0])},${r(points[0][1])}L${r(points[1][0])},${r(points[1][1])}`;
  }

  const parts: string[] = [`M${r(points[0][0])},${r(points[0][1])}`];
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(n - 1, i + 2)];

    // 均匀 Catmull-Rom 转贝塞尔（α=0.1 近乎均匀参数化，取 1/6 切线系数）
    const tension = 1 / 6;
    const c1x = p1[0] + (p2[0] - p0[0]) * tension;
    const c1y = p1[1] + (p2[1] - p0[1]) * tension;
    const c2x = p2[0] - (p3[0] - p1[0]) * tension;
    const c2y = p2[1] - (p3[1] - p1[1]) * tension;
    parts.push(`C${r(c1x)},${r(c1y)} ${r(c2x)},${r(c2y)} ${r(p2[0])},${r(p2[1])}`);
  }
  return parts.join("");
}

// ---------------------------------------------------------------------------
// 河流提取
// ---------------------------------------------------------------------------

/** 宽度公式（契约硬编码）：w = max(0.6, min(8, flux^0.7 / 140))。 */
export function riverWidthForFlux(flux: number): number {
  return Math.max(0.6, Math.min(8, Math.pow(Math.max(0, flux), 0.7) / 140));
}

export function generateRivers(heightmap: TerrainHeightmapResult): TerrainRiver[] {
  const { cells, heights, params } = heightmap;
  const seaLevel = params.seaLevel;
  const n = cells.length;
  if (!n) return [];

  // 1) 填洼
  const filled = fillDepressions(heightmap);

  // 2) 流向：严格最低邻格（填洼场保证存在），破平规则确定性（更低者优，同高取 id 小者）
  const receiver = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    if (filled[i] < seaLevel) continue;
    let minH = filled[i];
    let minCell = -1;
    for (const c of cells[i].neighbors) {
      if (filled[c] < minH || (filled[c] === minH && minCell >= 0 && c < minCell)) {
        minH = filled[c];
        minCell = c;
      }
    }
    // 仅当严格更低时才排水（填洼场理论上必然存在）
    if (minCell >= 0 && filled[minCell] < filled[i]) receiver[i] = minCell;
  }

  // 3) 降水与流量累积：原版按高程降序处理，prec 基础降水 + 位置键控噪声变化
  const flux = new Float64Array(n);
  const cellsNumberModifier = Math.pow(n / 10000, 0.25);
  const precSeed = (params.seed ^ 0x9e3779b9) | 0;
  for (let i = 0; i < n; i++) {
    if (heights[i] >= seaLevel) {
      const noise = hashInts(precSeed, Math.round(cells[i].x * 2), Math.round(cells[i].y * 2));
      const prec = (6 + noise * 8) / cellsNumberModifier;
      flux[i] = prec;
    }
  }

  const order: number[] = [];
  for (let i = 0; i < n; i++) {
    if (filled[i] >= seaLevel) order.push(i);
  }
  order.sort((a, b) => filled[b] - filled[a] || a - b);

  const donors: number[][] = Array.from({ length: n }, () => []);
  for (const i of order) {
    const r = receiver[i];
    if (r >= 0) {
      flux[r] += flux[i];
      donors[r].push(i);
    }
  }

  // 4) 河流单元判定与主干汇流（Azgaar flowDown 规则的上游等价表述）：
  //    每个成河格的上游 donor 中 flux 最大者为主干延续，其余 donor 河道到此汇流终止
  const isRiverCell = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (flux[i] >= MIN_FLUX_TO_FORM_RIVER && receiver[i] >= 0) isRiverCell[i] = 1;
  }

  const mainDonor = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    if (!isRiverCell[i]) continue;
    let best = -1;
    for (const d of donors[i]) {
      if (!isRiverCell[d]) continue;
      if (best < 0 || flux[d] > flux[best] || (flux[d] === flux[best] && d < best)) best = d;
    }
    mainDonor[i] = best;
  }

  // 5) 链提取：跨阈源头出发向下游走；遇汇流非主干即终止；陆地下游入海时附加入海点
  const chains: number[][] = [];
  const inChain = new Uint8Array(n);
  for (const i of order) {
    if (!isRiverCell[i] || inChain[i]) continue;
    // 源头判定：没有成河 donor 向其输水
    const hasRiverDonor = donors[i].some((d) => isRiverCell[d]);
    if (hasRiverDonor) continue;

    const chain: number[] = [];
    let cur = i;
    let guard = n + 2;
    while (cur >= 0 && guard > 0) {
      guard -= 1;
      chain.push(cur);
      inChain[cur] = 1;
      const next = receiver[cur];
      if (next < 0) break;
      if (filled[next] < seaLevel) {
        // 入海：附加第一个海洋格作为河口终点
        chain.push(next);
        break;
      }
      if (mainDonor[next] !== cur) {
        // 支流汇入更强主干：附加汇流点使河道在视觉上接入主干，然后终止
        chain.push(next);
        break;
      }
      cur = next;
    }
    chains.push(chain);
  }

  // 6) 构建输出：硬性不变量在这里二次强制（高程沿程单调不增、宽度随流量单调）
  const rivers: TerrainRiver[] = [];
  let riverSeq = 0;
  for (const chain of chains) {
    if (chain.length < 4) continue;
    const points: TerrainRiverPoint[] = [];
    let prevHeight = Infinity;
    let maxFlux = 0;
    let runningWidth = 0;
    for (const cell of chain) {
      // 原始高度经前缀最小截尾，保证输出契约的沿程不增约束
      const h = Math.min(prevHeight, heights[cell]);
      prevHeight = h;
      const f = flux[cell];
      if (f > maxFlux) maxFlux = f;
      // 公式随流量单调；下游流量不减（入海格取前缀最大），宽度不回缩
      runningWidth = Math.max(runningWidth, riverWidthForFlux(f));
      points.push({
        x: cells[cell].x,
        y: cells[cell].y,
        height: h,
        flux: Math.round(f * 100) / 100,
        width: Math.round(runningWidth * 100) / 100,
      });
    }

    const center = points.map((p) => [p.x, p.y] as [number, number]);
    rivers.push({
      id: `river-${riverSeq}`,
      points,
      maxFlux: Math.round(maxFlux * 100) / 100,
      svgPath: buildRiverPolygonPath(points),
      centerLinePath: catmullRomPath(center),
    });
    riverSeq += 1;
  }

  return rivers;
}

/**
 * 变宽河道闭合多边形（移植原版 getRiverPath）：
 * 中心线逐点按流向法线偏移半宽，左右岸各用 Catmull-Rom 平滑后拼接闭合。
 */
export function buildRiverPolygonPath(points: readonly TerrainRiverPoint[]): string {
  const n = points.length;
  if (n < 2) return "";
  const left: [number, number][] = [];
  const right: [number, number][] = [];

  for (let i = 0; i < n; i += 1) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[Math.min(n - 1, i + 1)];
    const half = Math.max(0.3, p1.width / 2);
    const angle = Math.atan2(p0.y - p2.y, p0.x - p2.x);
    const sinOffset = Math.sin(angle) * half;
    const cosOffset = Math.cos(angle) * half;
    left.push([p1.x - sinOffset, p1.y + cosOffset]);
    right.push([p1.x + sinOffset, p1.y - cosOffset]);
  }

  // 右岸逆行 + 左岸顺行拼接成闭合环（与原版 right+left 同构）
  const r = (v: number) => Math.round(v * 10) / 10;
  const rightPath = catmullRomPath(right.slice().reverse());
  const leftPath = catmullRomPath(left);
  // 河源端：右岸终点（right[0]）直线连到左岸起点（left[0]），再沿左岸平滑走到河口
  const leftBody = leftPath.replace(/^M[^LC]*/, "");
  return `${rightPath}L${r(left[0][0])},${r(left[0][1])}${leftBody}Z`;
}
