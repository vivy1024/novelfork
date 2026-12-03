/**
 * 移植自 Azgaar Fantasy-Map-Generator (MIT)，详见仓库根 NOTICE。
 *
 * 海岸线提取：收集陆地/海洋单元之间的 Voronoi 共享边，按陆地单元多边形环绕方向统一定向，
 * 顶点处按角度连续性拼接为闭合环路；用二次贝塞尔中点 B 样条（等价 d3 curveBasisClosed）平滑输出。
 */

import type { TerrainCoastlinePath, TerrainHeightmapResult } from "./types.js";

type Pt = readonly [number, number];

/** 顶点量化键：同一三角形外心在两个相邻单元多边形中是逐比特相同的，量化仅为保险。 */
function vkey(x: number, y: number): string {
  return `${Math.round(x * 1e4)},${Math.round(y * 1e4)}`;
}

function edgeKey(a: Pt, b: Pt): string {
  const ka = vkey(a[0], a[1]);
  const kb = vkey(b[0], b[1]);
  return ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
}

function signedArea(points: readonly Pt[]): number {
  let a = 0;
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    const q = points[(i + 1) % points.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

export interface CoastlineExtractionOptions {
  /** 过滤噪声环的最小面积（px²）。默认按平均单元面积的 1/3 自适应。 */
  readonly minArea?: number;
}

interface OrientedEdge {
  readonly ax: number;
  readonly ay: number;
  readonly bx: number;
  readonly by: number;
  used: boolean;
}

/**
 * 从高度图提取全部闭合海岸线环路。
 * 环路方向统一（陆地保持在行进方向右侧）：正面积 = 陆地环（大陆/岛屿），负面积 = 水域环（内海/海湾）。
 */
export function extractCoastlines(
  heightmap: TerrainHeightmapResult,
  options?: CoastlineExtractionOptions,
): TerrainCoastlinePath[] {
  const { cells } = heightmap;
  const seaLevel = heightmap.params.seaLevel;

  // 1) 统计每条 Voronoi 边被哪些单元使用（规范化无向键 → 单元列表）
  const edgeOwners = new Map<string, number[]>();
  for (const cell of cells) {
    const poly = cell.polygon;
    for (let i = 0; i < poly.length; i += 1) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      const key = edgeKey(a, b);
      const list = edgeOwners.get(key);
      if (list) list.push(cell.id);
      else edgeOwners.set(key, [cell.id]);
    }
  }

  // 2) 边界边 = 两侧恰好一个陆地一个海洋；方向取陆地单元多边形中的环绕方向
  const boundaryEdges: OrientedEdge[] = [];
  for (const cell of cells) {
    if (!cell.isLand) continue;
    const poly = cell.polygon;
    for (let i = 0; i < poly.length; i += 1) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      const owners = edgeOwners.get(edgeKey(a, b));
      if (!owners || owners.length !== 2) continue; // 画布边缘或退化边，非海岸
      const other = owners[0] === cell.id ? owners[1] : owners[0];
      if (cells[other].height >= seaLevel) continue; // 陆-陆边
      boundaryEdges.push({ ax: a[0], ay: a[1], bx: b[0], by: b[1], used: false });
    }
  }

  if (!boundaryEdges.length) return [];

  // 3) 顶点索引：起点 → 边列表
  const startAt = new Map<string, number[]>();
  boundaryEdges.forEach((e, idx) => {
    const key = vkey(e.ax, e.ay);
    const list = startAt.get(key);
    if (list) list.push(idx);
    else startAt.set(key, [idx]);
  });

  // 角度连续性：在顶点处从候选边中选出与当前走向夹角最小（最接近直行）的一条
  const pickContinuation = (candidates: number[], dirX: number, dirY: number): number => {
    let best = candidates[0];
    let bestScore = -Infinity;
    for (const idx of candidates) {
      if (boundaryEdges[idx].used) continue;
      const e = boundaryEdges[idx];
      const ex = e.bx - e.ax;
      const ey = e.by - e.ay;
      const len = Math.hypot(ex, ey) || 1;
      const dlen = Math.hypot(dirX, dirY) || 1;
      const score = (ex * dirX + ey * dirY) / (len * dlen);
      if (score > bestScore || (score === bestScore && idx < best)) {
        bestScore = score;
        best = idx;
      }
    }
    return best;
  };

  // 4) 贪心拼接闭合环：从任意未用边出发，沿顶点延续，直到回到起点
  const loops: Pt[][] = [];
  for (let seed = 0; seed < boundaryEdges.length; seed += 1) {
    if (boundaryEdges[seed].used) continue;
    const ring: Pt[] = [];
    let cur = seed;
    let guard = boundaryEdges.length + 2;
    const startKey = vkey(boundaryEdges[seed].ax, boundaryEdges[seed].ay);
    while (guard > 0) {
      guard -= 1;
      const e = boundaryEdges[cur];
      if (e.used) break;
      e.used = true;
      ring.push([e.ax, e.ay]);
      const endKey = vkey(e.bx, e.by);
      if (endKey === startKey && ring.length >= 3) break; // 闭合
      const candidates = startAt.get(endKey);
      if (!candidates || !candidates.some((idx) => !boundaryEdges[idx].used)) break;
      cur = pickContinuation(candidates, e.bx - e.ax, e.by - e.ay);
    }
    // 只保留真正闭合的环
    if (ring.length >= 3) {
      const first = ring[0];
      const last = boundaryEdges[cur];
      if (vkey(last.bx, last.by) === vkey(first[0], first[1])) {
        loops.push(ring);
      }
    }
  }

  if (!loops.length) return [];

  // 5) 面积过滤与分类
  const avgCellArea = (heightmap.params.width * heightmap.params.height) / Math.max(1, cells.length);
  const minArea = options?.minArea ?? avgCellArea / 3;

  const measured = loops
    .map((points) => ({ points, area: signedArea(points) }))
    .filter((loop) => Math.abs(loop.area) >= minArea && Number.isFinite(loop.area));

  if (!measured.length) return [];

  // 最大正面积环为大陆参照：面积 >= 1/4 最大值的陆地环不算岛屿
  const maxPositive = measured.reduce((acc, loop) => (loop.area > acc ? loop.area : acc), 0);

  const results: TerrainCoastlinePath[] = measured.map((loop, idx) => {
    const smoothed = smoothClosedRing(loop.points);
    return {
      id: `coast-${idx}`,
      isIsland: loop.area > 0 && loop.area < maxPositive * 0.25,
      area: Math.round(loop.area * 100) / 100,
      svgPath: buildSmoothClosedPath(loop.points),
      points: smoothed,
    };
  });

  // 输出稳定排序：按 |area| 降序（大陆在前）
  results.sort((a, b) => Math.abs(b.area) - Math.abs(a.area));
  results.forEach((r, i) => {
    (r as { id: string }).id = `coast-${i}`;
  });
  return results;
}

/**
 * 二次贝塞尔中点 B 样条闭合平滑（等价 d3 curveBasisClosed，Azgaar 海岸线平滑段同款）。
 * 从首边中点起笔，逐顶点 Q 到下一中点，闭合。
 */
export function buildSmoothClosedPath(ring: readonly Pt[]): string {
  const n = ring.length;
  if (n < 3) return "";
  const r = (v: number) => Math.round(v * 100) / 100;
  const p0 = ring[0];
  const pl = ring[n - 1];
  const sx = (pl[0] + p0[0]) / 2;
  const sy = (pl[1] + p0[1]) / 2;
  const parts: string[] = [`M${r(sx)},${r(sy)}`];
  for (let i = 0; i < n; i += 1) {
    const c = ring[i];
    const next = ring[(i + 1) % n];
    const mx = (c[0] + next[0]) / 2;
    const my = (c[1] + next[1]) / 2;
    parts.push(`Q${r(c[0])},${r(c[1])} ${r(mx)},${r(my)}`);
  }
  return `${parts.join("")}Z`;
}

/** 沿平滑曲线采样：每个 Q 段取中点（t=0.5）与段终点，产出 2n 个曲线上采样点。 */
export function smoothClosedRing(ring: readonly Pt[]): Pt[] {
  const n = ring.length;
  if (n < 3) return ring.slice();
  const out: Pt[] = [];
  for (let i = 0; i < n; i += 1) {
    const prev = ring[(i - 1 + n) % n];
    const c = ring[i];
    const next = ring[(i + 1) % n];
    // Q 段：起点 m0=(prev+c)/2，控制点 c，终点 m1=(c+next)/2；t=0.5 采样
    const m0x = (prev[0] + c[0]) / 2;
    const m0y = (prev[1] + c[1]) / 2;
    const m1x = (c[0] + next[0]) / 2;
    const m1y = (c[1] + next[1]) / 2;
    const qx = 0.25 * m0x + 0.5 * c[0] + 0.25 * m1x;
    const qy = 0.25 * m0y + 0.5 * c[1] + 0.25 * m1y;
    out.push([Math.round(qx * 100) / 100, Math.round(qy * 100) / 100]);
    out.push([Math.round(m1x * 100) / 100, Math.round(m1y * 100) / 100]);
  }
  return out;
}
