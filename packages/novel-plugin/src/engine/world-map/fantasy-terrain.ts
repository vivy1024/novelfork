/**
 * 纯确定性架空大陆程序化地形引擎（Phase B）。
 *
 * 零随机依赖（不调用 Math.random），只靠 seed + preset + seaLevel 即可在任意端
 * 逐像素复现同一片大陆：
 * - 5 种形制掩码：单一大洲 / 九州四海 / 破碎群岛 / 东西双陆 / 内海环陆；
 * - 多倍频 Value-FBM 高度场 + 湿度场；
 * - 最陡梯度河流追踪（4–8 条从高山自然流向海平面的主干水系）；
 * - 山峰点位提取（供水墨/羊皮卷舆图渲染山脊符号）；
 * - 地形采样、跨连线地形推断、以及只染陆地不溢海的势力 Voronoi 疆域栅格。
 */

import type { FantasyLandformPreset, WorldRouteTerrain } from "./types.js";

// ---------------------------------------------------------------------------
// 确定性哈希与 FBM 噪声
// ---------------------------------------------------------------------------

function hash2D(ix: number, iy: number, seed: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = h ^ (h >>> 16);
  return (h >>> 0) / 4294967295;
}

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

function valueNoise2D(x: number, y: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = smoothstep(x - ix);
  const fy = smoothstep(y - iy);
  const v00 = hash2D(ix, iy, seed);
  const v10 = hash2D(ix + 1, iy, seed);
  const v01 = hash2D(ix, iy + 1, seed);
  const v11 = hash2D(ix + 1, iy + 1, seed);
  const vx0 = v00 + (v10 - v00) * fx;
  const vx1 = v01 + (v11 - v01) * fx;
  return vx0 + (vx1 - vx0) * fy;
}

function fbm2D(x: number, y: number, seed: number, octaves = 4): number {
  let value = 0;
  let amplitude = 0.5;
  let frequency = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i += 1) {
    value += valueNoise2D(x * frequency, y * frequency, seed + i * 97) * amplitude;
    norm += amplitude;
    amplitude *= 0.5;
    frequency *= 2.04;
  }
  return value / norm;
}

// ---------------------------------------------------------------------------
// 五种大陆形制掩码（输入归一化 nx, ny ∈ [0, 1]，输出 [0, 1] 抬升倾向）
// ---------------------------------------------------------------------------

function landformMask(nx: number, ny: number, preset: FantasyLandformPreset): number {
  const dx = (nx - 0.5) * 2;
  const dy = (ny - 0.5) * 2;
  const radial = Math.hypot(dx * 0.92, dy * 1.12);
  // 四周海域柔边衰减，保证大陆不贴死画布边缘
  const edgeFade = Math.max(0, 1 - Math.max(Math.abs(dx), Math.abs(dy)) ** 4);

  switch (preset) {
    case "continent": {
      const core = Math.max(0, 1 - radial * 0.92);
      return Math.min(1, core * 0.95 + 0.08 * edgeFade);
    }
    case "nine-provinces": {
      // 东方「九州四海」：中央广阔大陆 + 周边四海 + 四角偶有海外仙岛
      const mainLand = Math.max(0, 1 - Math.hypot(dx * 0.85, dy * 1.08) * 0.96);
      const eastIsland = Math.max(0, 1 - Math.hypot((nx - 0.86) * 7.5, (ny - 0.48) * 6.0)) * 0.62;
      const southIsland = Math.max(0, 1 - Math.hypot((nx - 0.62) * 7.0, (ny - 0.86) * 7.0)) * 0.55;
      const ridge = Math.exp(-((dy + 0.15) ** 2) * 14) * 0.12 * mainLand;
      return Math.min(1, Math.max(mainLand * 0.92 + ridge, eastIsland, southIsland));
    }
    case "archipelago": {
      // 破碎群岛：多岛链分布，海面占比更大
      const islands = [
        [0.24, 0.34, 4.4],
        [0.42, 0.28, 4.8],
        [0.56, 0.54, 4.0],
        [0.34, 0.68, 4.6],
        [0.74, 0.36, 4.2],
        [0.78, 0.68, 4.8],
      ] as const;
      let peak = 0;
      for (const [cx, cy, scale] of islands) {
        const v = Math.max(0, 1 - Math.hypot((nx - cx) * scale, (ny - cy) * scale * 1.15));
        if (v > peak) peak = v;
      }
      return Math.min(1, peak * 0.86 + 0.06 * edgeFade);
    }
    case "twin-continents": {
      // 东西双陆隔海峡相望
      const west = Math.max(0, 1 - Math.hypot((nx - 0.27) * 3.1, (ny - 0.5) * 2.4));
      const east = Math.max(0, 1 - Math.hypot((nx - 0.73) * 3.1, (ny - 0.5) * 2.4));
      return Math.min(1, Math.max(west, east) * 0.95);
    }
    case "inland-sea": {
      // 环绕中央内海/灵海的环形大陆（多国争霸经典形制）
      const ringDist = Math.abs(radial - 0.56);
      const ring = Math.max(0, 1 - ringDist * 2.55) * edgeFade;
      const centerIsle = Math.max(0, 1 - radial * 5.2) * 0.62;
      return Math.min(1, Math.max(ring * 0.96, centerIsle));
    }
  }
}

// ---------------------------------------------------------------------------
// 地形场、河流、山峰
// ---------------------------------------------------------------------------

export type FantasyTerrainBiome =
  | "deep-sea"
  | "shallow-sea"
  | "coast"
  | "plain"
  | "forest"
  | "highland"
  | "mountain";

export interface FantasyMountainPeak {
  readonly nx: number;
  readonly ny: number;
  readonly elevation: number;
}

export interface FantasyTerrainField {
  readonly seed: number;
  readonly preset: FantasyLandformPreset;
  readonly seaLevel: number;
  readonly cols: number;
  readonly rows: number;
  readonly elevations: Float32Array;
  readonly moisture: Float32Array;
  readonly rivers: readonly (readonly (readonly [number, number])[])[];
  readonly mountainPeaks: readonly FantasyMountainPeak[];
}

export function generateFantasyField(options: {
  readonly seed: number;
  readonly preset: FantasyLandformPreset;
  readonly seaLevel: number;
  readonly cols?: number;
  readonly rows?: number;
}): FantasyTerrainField {
  const seed = Math.max(1, Math.trunc(options.seed));
  const preset = options.preset;
  const seaLevel = Math.max(0.25, Math.min(0.72, options.seaLevel));
  const cols = Math.max(32, Math.min(240, options.cols ?? 120));
  const rows = Math.max(20, Math.min(160, options.rows ?? 64));

  const elevations = new Float32Array(cols * rows);
  const moisture = new Float32Array(cols * rows);

  // 域扭曲（domain warp）让海岸线自然曲折而非规整椭圆
  for (let r = 0; r < rows; r += 1) {
    const ny = (r + 0.5) / rows;
    for (let c = 0; c < cols; c += 1) {
      const nx = (c + 0.5) / cols;
      const warpX = (fbm2D(nx * 3.2, ny * 3.2, seed + 17, 3) - 0.5) * 0.14;
      const warpY = (fbm2D(nx * 3.2 + 5.1, ny * 3.2 + 3.7, seed + 53, 3) - 0.5) * 0.14;
      const mask = landformMask(
        Math.max(0, Math.min(1, nx + warpX)),
        Math.max(0, Math.min(1, ny + warpY)),
        preset,
      );
      const baseNoise = fbm2D(nx * 5.2, ny * 3.6, seed, 4);
      const detail = fbm2D(nx * 13.0, ny * 9.0, seed + 313, 2);
      const raw = mask * 0.62 + baseNoise * 0.30 + detail * 0.08;
      // 边缘强制沉海
      const borderMargin = Math.min(nx, 1 - nx, ny, 1 - ny);
      const borderCap = Math.min(1, borderMargin * 14);
      elevations[r * cols + c] = Math.max(0, Math.min(1, raw * borderCap));
      moisture[r * cols + c] = fbm2D(nx * 4.5 + 11.3, ny * 3.8 + 7.9, seed + 701, 3);
    }
  }

  // 提取局部山峰（用于舆图山脊图标与河流源头）
  const mountainThreshold = Math.min(0.88, seaLevel + 0.24);
  const candidates: Array<{ c: number; r: number; elevation: number }> = [];
  for (let r = 2; r < rows - 2; r += 1) {
    for (let c = 2; c < cols - 2; c += 1) {
      const h = elevations[r * cols + c]!;
      if (h < mountainThreshold) continue;
      let isPeak = true;
      for (let dr = -1; dr <= 1 && isPeak; dr += 1) {
        for (let dc = -1; dc <= 1; dc += 1) {
          if (dr === 0 && dc === 0) continue;
          if (elevations[(r + dr) * cols + (c + dc)]! > h) {
            isPeak = false;
            break;
          }
        }
      }
      if (isPeak) candidates.push({ c, r, elevation: h });
    }
  }
  candidates.sort((a, b) => b.elevation - a.elevation || a.r - b.r || a.c - b.c);

  const mountainPeaks: FantasyMountainPeak[] = [];
  for (const cand of candidates) {
    const nx = (cand.c + 0.5) / cols;
    const ny = (cand.r + 0.5) / rows;
    if (mountainPeaks.some((p) => Math.hypot(p.nx - nx, p.ny - ny) < 0.065)) continue;
    mountainPeaks.push({ nx, ny, elevation: cand.elevation });
    if (mountainPeaks.length >= 18) break;
  }

  // 沿最陡下坡梯度生成 4–7 条主干河流
  const rivers: Array<Array<readonly [number, number]>> = [];
  const riverStarts = mountainPeaks.slice(0, 7);
  for (const peak of riverStarts) {
    let curC = Math.round(peak.nx * cols - 0.5);
    let curR = Math.round(peak.ny * rows - 0.5);
    const visited = new Set<number>();
    const path: Array<readonly [number, number]> = [];
    for (let step = 0; step < 64; step += 1) {
      const idx = curR * cols + curC;
      if (visited.has(idx)) break;
      visited.add(idx);
      path.push([(curC + 0.5) / cols, (curR + 0.5) / rows]);
      const curH = elevations[idx]!;
      if (curH <= seaLevel) break;

      let bestC = curC;
      let bestR = curR;
      let bestH = curH;
      for (let dr = -1; dr <= 1; dr += 1) {
        for (let dc = -1; dc <= 1; dc += 1) {
          if (dr === 0 && dc === 0) continue;
          const nc = curC + dc;
          const nr = curR + dr;
          if (nc < 0 || nc >= cols || nr < 0 || nr >= rows) continue;
          const nh = elevations[nr * cols + nc]!;
          if (nh < bestH) {
            bestH = nh;
            bestC = nc;
            bestR = nr;
          }
        }
      }
      if (bestC === curC && bestR === curR) break;
      curC = bestC;
      curR = bestR;
    }
    if (path.length >= 5) {
      rivers.push(path);
    }
  }

  return {
    seed,
    preset,
    seaLevel,
    cols,
    rows,
    elevations,
    moisture,
    rivers,
    mountainPeaks,
  };
}

/** 查询归一化坐标 [0..1, 0..1] 的高度与生态地形。 */
export function sampleFantasyElevationAt(field: FantasyTerrainField, nx: number, ny: number): number {
  const c = Math.max(0, Math.min(field.cols - 1, Math.floor(nx * field.cols)));
  const r = Math.max(0, Math.min(field.rows - 1, Math.floor(ny * field.rows)));
  return field.elevations[r * field.cols + c] ?? 0;
}

export function sampleFantasyTerrainAt(
  field: FantasyTerrainField,
  nx: number,
  ny: number,
  seaLevel = field.seaLevel,
): FantasyTerrainBiome {
  const c = Math.max(0, Math.min(field.cols - 1, Math.floor(nx * field.cols)));
  const r = Math.max(0, Math.min(field.rows - 1, Math.floor(ny * field.rows)));
  const h = field.elevations[r * field.cols + c] ?? 0;
  const m = field.moisture[r * field.cols + c] ?? 0.5;
  if (h < seaLevel - 0.12) return "deep-sea";
  if (h < seaLevel) return "shallow-sea";
  if (h < seaLevel + 0.04) return "coast";
  if (h >= seaLevel + 0.24) return "mountain";
  if (h >= seaLevel + 0.15) return "highland";
  return m >= 0.52 ? "forest" : "plain";
}

/** 沿两点连线采样 12 个点，自动推断连线默认地形（跨海 → sea、翻山 → mountain、否则 road）。 */
export function inferEdgeTerrainOnFantasy(
  field: FantasyTerrainField,
  a: { readonly x: number; readonly y: number },
  b: { readonly x: number; readonly y: number },
  worldWidth = 2000,
  worldHeight = 1000,
  seaLevel = field.seaLevel,
): WorldRouteTerrain {
  const samples = 12;
  let seaHits = 0;
  let mountainHits = 0;
  for (let i = 1; i < samples; i += 1) {
    const t = i / samples;
    const nx = (a.x + (b.x - a.x) * t) / worldWidth;
    const ny = (a.y + (b.y - a.y) * t) / worldHeight;
    const biome = sampleFantasyTerrainAt(field, nx, ny, seaLevel);
    if (biome === "deep-sea" || biome === "shallow-sea") seaHits += 1;
    if (biome === "mountain" || biome === "highland") mountainHits += 1;
  }
  if (seaHits >= 4) return "sea";
  if (mountainHits >= 3) return "mountain";
  return "road";
}

// ---------------------------------------------------------------------------
// 势力 Voronoi 疆域栅格（只在陆地上色、不溢到海里）
// ---------------------------------------------------------------------------

export interface FactionTerritorySeed {
  readonly factionId: string;
  readonly color: string;
  readonly nx: number;
  readonly ny: number;
}

export interface FactionVoronoiGrid {
  readonly cols: number;
  readonly rows: number;
  /** 每个栅格归属的 seed 索引，-1 表示海域或超出势力影响半径。 */
  readonly ownerIndex: Int16Array;
  readonly seeds: readonly FactionTerritorySeed[];
}

export function computeFactionVoronoiGrid(input: {
  readonly seeds: readonly FactionTerritorySeed[];
  readonly field?: FantasyTerrainField;
  readonly cols?: number;
  readonly rows?: number;
  /** 最大影响半径（归一化坐标，默认 0.24），避免一处据点染满整片大陆。 */
  readonly maxInfluenceRadius?: number;
}): FactionVoronoiGrid {
  const cols = input.field?.cols ?? input.cols ?? 96;
  const rows = input.field?.rows ?? input.rows ?? 48;
  const maxRadius = input.maxInfluenceRadius ?? 0.26;
  const ownerIndex = new Int16Array(cols * rows).fill(-1);
  if (input.seeds.length === 0) {
    return { cols, rows, ownerIndex, seeds: input.seeds };
  }

  for (let r = 0; r < rows; r += 1) {
    const ny = (r + 0.5) / rows;
    for (let c = 0; c < cols; c += 1) {
      const nx = (c + 0.5) / cols;
      if (input.field) {
        const h = sampleFantasyElevationAt(input.field, nx, ny);
        if (h < input.field.seaLevel) continue;
      }
      let bestIdx = -1;
      let bestDist = maxRadius;
      for (let s = 0; s < input.seeds.length; s += 1) {
        const seed = input.seeds[s]!;
        const d = Math.hypot((nx - seed.nx) * 1.15, ny - seed.ny);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = s;
        }
      }
      ownerIndex[r * cols + c] = bestIdx;
    }
  }
  return { cols, rows, ownerIndex, seeds: input.seeds };
}
