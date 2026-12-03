/**
 * 移植自 Azgaar Fantasy-Map-Generator (MIT)，详见仓库根 NOTICE。
 *
 * 地势符号布点：按高程分带（高山 / 丘陵 / 森林）采样候选单元，
 * 用均匀空间网格做最小间距（蓝噪声 / 泊松盘式）筛选，输出按底边 y 升序排列（远小近大、前后遮挡正确）。
 */

import { hashInts } from "./heightmap.js";
import type { TerrainHeightmapResult, TerrainReliefIcon, TerrainReliefKind } from "./types.js";

/** 山符号两两之间的默认最小欧氏距离（px）。 */
export const DEFAULT_MIN_MOUNTAIN_RADIUS = 24;
export const DEFAULT_MIN_HILL_RADIUS = 16;
export const DEFAULT_MIN_FOREST_RADIUS = 12;

export interface ReliefPlacementOptions {
  readonly minMountainRadius?: number;
  readonly minHillRadius?: number;
  readonly minForestRadius?: number;
  /** 符号总数上限（性能保护，默认 1600）。 */
  readonly maxIcons?: number;
}

/** 均匀网格最小间距索引：单元格边长 = 半径，查询仅扫 3×3 邻域内同类点。 */
class SpacingGrid {
  private readonly cellSize: number;
  private readonly buckets = new Map<number, Array<readonly [number, number]>>();
  private readonly radius2: number;

  constructor(radius: number) {
    this.cellSize = Math.max(1, radius);
    this.radius2 = radius * radius;
  }

  private key(ix: number, iy: number): number {
    return (ix + 4096) * 8192 + (iy + 4096);
  }

  canPlace(x: number, y: number): boolean {
    const ix = Math.floor(x / this.cellSize);
    const iy = Math.floor(y / this.cellSize);
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const bucket = this.buckets.get(this.key(ix + dx, iy + dy));
        if (!bucket) continue;
        for (const [px, py] of bucket) {
          if ((px - x) ** 2 + (py - y) ** 2 < this.radius2) return false;
        }
      }
    }
    return true;
  }

  add(x: number, y: number): void {
    const k = this.key(Math.floor(x / this.cellSize), Math.floor(y / this.cellSize));
    const bucket = this.buckets.get(k);
    if (bucket) bucket.push([x, y]);
    else this.buckets.set(k, [[x, y]]);
  }
}

interface Candidate {
  readonly kind: TerrainReliefKind;
  readonly x: number;
  readonly y: number;
  readonly priority: number;
  readonly scale: number;
  readonly cellId: number;
}

export function placeReliefIcons(
  heightmap: TerrainHeightmapResult,
  options?: ReliefPlacementOptions,
): TerrainReliefIcon[] {
  const { cells, heights, params } = heightmap;
  const seaLevel = params.seaLevel;
  const minMountainRadius = options?.minMountainRadius ?? DEFAULT_MIN_MOUNTAIN_RADIUS;
  const minHillRadius = options?.minHillRadius ?? DEFAULT_MIN_HILL_RADIUS;
  const minForestRadius = options?.minForestRadius ?? DEFAULT_MIN_FOREST_RADIUS;
  const maxIcons = options?.maxIcons ?? 1600;

  const mountainMin = Math.max(seaLevel + 40, 62);
  const hillMin = seaLevel + 24;
  const hillMax = seaLevel + 40;
  const seed = (params.seed ^ 0x2545f491) | 0;

  const candidates: Candidate[] = [];
  for (const cell of cells) {
    if (!cell.isLand) continue;
    const h = heights[cell.id];
    // 确定性位置抖动，打散 Voronoi 中心的网格感（幅度约 1/4 单元间距）
    const jitter = Math.sqrt((params.width * params.height) / Math.max(1, cells.length)) * 0.25;
    const jx = (hashInts(seed, cell.id, 1) - 0.5) * jitter;
    const jy = (hashInts(seed, cell.id, 2) - 0.5) * jitter;
    const x = cell.x + jx;
    const y = cell.y + jy;
    const roll = hashInts(seed, cell.id, 3);

    if (h >= mountainMin) {
      // 越高越优先保留；scale 0.95..1.45 随高度增大
      const t = Math.min(1, (h - mountainMin) / Math.max(1, 100 - mountainMin));
      candidates.push({ kind: "mountain", x, y, priority: 3000 + h * 10 + roll, scale: 0.95 + t * 0.5, cellId: cell.id });
    } else if (h >= hillMin && h < hillMax) {
      const t = (h - hillMin) / Math.max(1, hillMax - hillMin);
      candidates.push({ kind: "hill", x, y, priority: 2000 + h * 10 + roll, scale: 0.8 + t * 0.3, cellId: cell.id });
    } else if (h < hillMin && !cell.isCoast) {
      // 森林：低海拔、平缓（邻域坡度小）、湿润（位置噪声代理降水）
      let maxSlope = 0;
      for (const nb of cell.neighbors) {
        const d = Math.abs(heights[nb] - h);
        if (d > maxSlope) maxSlope = d;
      }
      const moisture = hashInts(seed ^ 0x6a09e667, Math.round(cell.x / 40), Math.round(cell.y / 40));
      if (maxSlope <= 6 && moisture > 0.42 && roll > 0.35) {
        candidates.push({ kind: "forest", x, y, priority: 1000 + moisture * 100 + roll, scale: 0.7 + roll * 0.25, cellId: cell.id });
      }
    }
  }

  // 高优先级先占位：山 > 丘 > 林；同类按高度/湿度降序，id 破平保证确定性
  candidates.sort((a, b) => b.priority - a.priority || a.cellId - b.cellId);

  const mountainGrid = new SpacingGrid(minMountainRadius);
  const hillGrid = new SpacingGrid(minHillRadius);
  const forestGrid = new SpacingGrid(minForestRadius);
  // 跨类互斥：丘陵/森林不与已放置的山（或丘陵）贴得过近
  const crossGrid = new SpacingGrid(Math.min(minHillRadius, minForestRadius));

  const placed: TerrainReliefIcon[] = [];
  for (const c of candidates) {
    if (placed.length >= maxIcons) break;
    if (c.kind === "mountain") {
      if (!mountainGrid.canPlace(c.x, c.y)) continue;
      mountainGrid.add(c.x, c.y);
    } else if (c.kind === "hill") {
      if (!hillGrid.canPlace(c.x, c.y) || !crossGrid.canPlace(c.x, c.y)) continue;
      hillGrid.add(c.x, c.y);
    } else {
      if (!forestGrid.canPlace(c.x, c.y) || !crossGrid.canPlace(c.x, c.y)) continue;
      forestGrid.add(c.x, c.y);
    }
    crossGrid.add(c.x, c.y);
    const scale = Math.min(1.45, Math.max(0.7, Math.round(c.scale * 1000) / 1000));
    const iconHalfHeight = (c.kind === "mountain" ? 10 : c.kind === "hill" ? 6 : 5) * scale;
    placed.push({
      id: `relief-${c.kind}-${c.cellId}`,
      kind: c.kind,
      x: Math.round(c.x * 100) / 100,
      y: Math.round(c.y * 100) / 100,
      scale,
      baseY: Math.round((c.y + iconHalfHeight) * 100) / 100,
    });
  }

  placed.sort((a, b) => a.baseY - b.baseY || a.x - b.x || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return placed;
}
