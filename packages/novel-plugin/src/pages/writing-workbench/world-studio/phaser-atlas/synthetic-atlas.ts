/**
 * 压测用合成场景（只在开发模式的调试钩子与单测里使用，不进入正式数据流）。
 *
 * 地点分级比例沿用压测小样：都城 16 个，其余按 城 5.7% / 镇 24% / 村 70%；
 * 路线连接最近邻，区域为扰动网格多边形，约 5% 的地点标为「推断」落位。
 */

import type { AtlasSceneLabel, AtlasSceneLocation, AtlasSceneModel, AtlasSceneRegion, AtlasSceneRoute, AtlasTier } from "./atlas-scene-model";
import { ATLAS_TIER_NAMES } from "./atlas-scene-model";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SYLLABLES = "青云临江白石赤水长宁安平清河望海归雁落霞金陵玉门秋风寒山松溪柳岸飞鸿铁岭苍梧丹霞紫阳鹿鸣龙泉凤栖".split("");
const SUFFIX: Record<AtlasTier, string[]> = { 0: ["京", "都"], 1: ["城", "州", "府"], 2: ["镇", "堡", "关"], 3: ["村", "集", "坊", "庄"] };
const KIND: Record<AtlasTier, AtlasSceneLocation["kind"]> = { 0: "capital", 1: "city", 2: "landmark", 3: "wilderness" };

export interface SyntheticAtlas {
  readonly model: AtlasSceneModel;
  readonly worldWidth: number;
  readonly worldHeight: number;
}

export function buildSyntheticAtlasModel(count: number, seed = 20261205, worldWidth = 1600, worldHeight = 1000): SyntheticAtlas {
  const rand = mulberry32(seed);
  const n = Math.max(1, Math.floor(count));
  const capitals = Math.min(16, n);
  const tiers: AtlasTier[] = [];
  for (let i = 0; i < n; i++) {
    if (i < capitals) tiers.push(0);
    else {
      const r = rand();
      tiers.push(r < 0.057 ? 1 : r < 0.3 ? 2 : 3);
    }
  }
  // 聚落围绕都城分布，越低等级越分散。
  const centers = Array.from({ length: capitals }, () => ({ u: 0.08 + rand() * 0.84, v: 0.08 + rand() * 0.84 }));
  const locations: AtlasSceneLocation[] = [];
  const labels: AtlasSceneLabel[] = [];
  for (let i = 0; i < n; i++) {
    const tier = tiers[i]!;
    const c = centers[i % capitals]!;
    const spread = tier === 0 ? 0 : 0.05 + tier * 0.05;
    const u = Math.min(0.995, Math.max(0.005, c.u + (rand() - 0.5) * 2 * spread + (tier === 3 ? (rand() - 0.5) * 0.3 : 0)));
    const v = Math.min(0.995, Math.max(0.005, c.v + (rand() - 0.5) * 2 * spread + (tier === 3 ? (rand() - 0.5) * 0.3 : 0)));
    const name = `${SYLLABLES[Math.floor(rand() * SYLLABLES.length)]}${SYLLABLES[Math.floor(rand() * SYLLABLES.length)]}${SUFFIX[tier][Math.floor(rand() * SUFFIX[tier].length)]}`;
    const inferred = tier >= 2 && rand() < 0.05;
    const id = `syn-${i}`;
    locations.push({
      id, name, kind: KIND[tier], tier, tierName: ATLAS_TIER_NAMES[tier], u, v, childMapCount: 0,
      selected: false, hovered: false, dimmed: false, inferred, ...(inferred ? { placementSource: "inferred" } : {}),
    });
    labels.push({ id, text: name, tier, priority: tier * 1000 + i, u, v, selected: false, hovered: false });
  }

  // 最近邻连线（网格哈希），约 0.8N 条路线。
  const G = Math.max(4, Math.round(Math.sqrt(n / 4)));
  const grid = new Map<number, number[]>();
  const cellOf = (u: number, v: number) => Math.min(G - 1, Math.floor(u * G)) * G + Math.min(G - 1, Math.floor(v * G));
  locations.forEach((loc, i) => {
    const k = cellOf(loc.u, loc.v);
    const list = grid.get(k);
    if (list) list.push(i);
    else grid.set(k, [i]);
  });
  const routes: AtlasSceneRoute[] = [];
  const seen = new Set<string>();
  const target = Math.floor(n * 0.8);
  for (let i = 0; i < n && routes.length < target; i++) {
    const a = locations[i]!;
    const cu = Math.min(G - 1, Math.floor(a.u * G));
    const cv = Math.min(G - 1, Math.floor(a.v * G));
    let best = -1;
    let bestD = Infinity;
    for (let du = -1; du <= 1; du++) {
      for (let dv = -1; dv <= 1; dv++) {
        const list = grid.get((cu + du) * G + (cv + dv));
        if (!list || cu + du < 0 || cv + dv < 0 || cu + du >= G || cv + dv >= G) continue;
        for (const j of list) {
          if (j === i) continue;
          const b = locations[j]!;
          if (b.tier > a.tier + 1 && rand() < 0.5) continue;
          const d = (a.u - b.u) ** 2 + (a.v - b.v) ** 2;
          const key = i < j ? `${i}-${j}` : `${j}-${i}`;
          if (d < bestD && !seen.has(key)) {
            bestD = d;
            best = j;
          }
        }
      }
    }
    if (best < 0) continue;
    const b = locations[best]!;
    seen.add(i < best ? `${i}-${best}` : `${best}-${i}`);
    const tier = Math.min(2, Math.max(a.tier, b.tier) - 1) as 0 | 1 | 2;
    const routeTier = (tier < 0 ? 0 : tier) as 0 | 1 | 2;
    routes.push({
      id: `syn-r${routes.length}`,
      fromLocationId: a.id,
      toLocationId: b.id,
      terrain: routeTier === 0 ? "road" : routeTier === 1 ? "mountain" : "secret",
      tier: routeTier,
      dashed: routeTier === 2,
      bidirectional: true,
      points: [{ u: a.u, v: a.v }, { u: b.u, v: b.v }],
      selected: false,
      hovered: false,
      highlighted: false,
    });
  }

  // 区域：扰动网格四边形（≤ 300 块）。
  const regions: AtlasSceneRegion[] = [];
  const cols = Math.max(2, Math.min(20, Math.round(Math.sqrt(n / 16))));
  const rows = Math.max(2, Math.round(cols * (worldHeight / worldWidth)));
  const jitter = (x: number, y: number) => {
    const r = mulberry32(seed + x * 977 + y * 131);
    const edge = x === 0 || y === 0 || x === cols || y === rows;
    return { u: Math.min(1, Math.max(0, x / cols + (edge ? 0 : (r() - 0.5) * 0.6 / cols))), v: Math.min(1, Math.max(0, y / rows + (edge ? 0 : (r() - 0.5) * 0.6 / rows))) };
  };
  const palette = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)", "var(--chart-6)"];
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      if (regions.length >= 300) break;
      regions.push({
        id: `syn-z${y}-${x}`,
        factionId: `syn-f${(x + y) % palette.length}`,
        color: palette[(x * 7 + y * 3) % palette.length],
        points: [jitter(x, y), jitter(x + 1, y), jitter(x + 1, y + 1), jitter(x, y + 1)],
      });
    }
  }

  return {
    model: { mapId: "synthetic", perspectiveMode: "author", locations, routes, regions, labels, regionLabels: [], tracks: [] },
    worldWidth,
    worldHeight,
  };
}
