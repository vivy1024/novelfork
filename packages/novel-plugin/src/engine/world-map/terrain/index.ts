/**
 * 2D 地形图生成管线入口（Azgaar Fantasy-Map-Generator MIT 管线移植，见 NOTICE）。
 * 导出稳定签名供 engine、tests 与 TerrainView 消费。
 */
import {
  DEFAULT_TERRAIN_PARAMS,
  TERRAIN_TEMPLATES,
  type GeneratedTerrainBundle,
  type TerrainGenerationParams,
  type TerrainHeightPatch,
} from "./types.js";
import { generateHeightmap } from "./heightmap.js";
import { extractCoastlines } from "./coastline.js";
import { generateRivers } from "./rivers.js";
import { placeReliefIcons } from "./relief.js";

export * from "./types.js";
export { generateHeightmap, buildVoronoiMesh, fnv1aHex, hashHeights, mulberry32 } from "./heightmap.js";
export { extractCoastlines, buildSmoothClosedPath, type CoastlineExtractionOptions } from "./coastline.js";
export {
  generateRivers,
  fillDepressions,
  riverWidthForFlux,
  buildRiverPolygonPath,
  MIN_FLUX_TO_FORM_RIVER,
} from "./rivers.js";
export {
  placeReliefIcons,
  DEFAULT_MIN_MOUNTAIN_RADIUS,
  DEFAULT_MIN_HILL_RADIUS,
  DEFAULT_MIN_FOREST_RADIUS,
  type ReliefPlacementOptions,
} from "./relief.js";
export {
  placeTerrainLabels,
  buildRegionArcPath,
  estimateTextWidth,
  isLabelInLodRange,
  TERRAIN_LABEL_LOD,
  DEFAULT_LABEL_PRIORITY,
  type TerrainLabelLod,
  type TerrainLabelPlacementOptions,
} from "./labels.js";

function normalizePatches(raw: unknown): TerrainHeightPatch[] {
  if (!Array.isArray(raw)) return [];
  const out: TerrainHeightPatch[] = [];
  for (const p of raw) {
    if (!p || typeof p !== "object") continue;
    const r = p as Partial<TerrainHeightPatch>;
    if (![r.u, r.v, r.radius, r.delta].every((v) => typeof v === "number" && Number.isFinite(v))) continue;
    out.push({
      u: Math.min(1, Math.max(0, r.u as number)),
      v: Math.min(1, Math.max(0, r.v as number)),
      radius: Math.min(0.4, Math.max(0.01, r.radius as number)),
      delta: Math.min(60, Math.max(-60, r.delta as number)),
    });
  }
  return out;
}

export function normalizeTerrainParams(raw?: Partial<TerrainGenerationParams> | Record<string, unknown> | null): TerrainGenerationParams {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_TERRAIN_PARAMS, patches: [] };
  const r = raw as Partial<TerrainGenerationParams>;
  const template =
    typeof r.template === "string" && (TERRAIN_TEMPLATES as readonly string[]).includes(r.template)
      ? r.template
      : DEFAULT_TERRAIN_PARAMS.template;
  return {
    seed: typeof r.seed === "number" && Number.isFinite(r.seed) ? Math.max(1, Math.floor(r.seed)) : DEFAULT_TERRAIN_PARAMS.seed,
    template,
    seaLevel: typeof r.seaLevel === "number" && Number.isFinite(r.seaLevel) ? Math.min(80, Math.max(5, r.seaLevel)) : DEFAULT_TERRAIN_PARAMS.seaLevel,
    cellCount: typeof r.cellCount === "number" && Number.isFinite(r.cellCount) ? Math.min(10000, Math.max(400, Math.floor(r.cellCount))) : DEFAULT_TERRAIN_PARAMS.cellCount,
    width: typeof r.width === "number" && Number.isFinite(r.width) ? Math.max(300, Math.floor(r.width)) : DEFAULT_TERRAIN_PARAMS.width,
    height: typeof r.height === "number" && Number.isFinite(r.height) ? Math.max(200, Math.floor(r.height)) : DEFAULT_TERRAIN_PARAMS.height,
    patches: normalizePatches(r.patches),
  };
}

const now = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());

export function generateTerrainBundle(input?: Partial<TerrainGenerationParams>): GeneratedTerrainBundle {
  const started = now();
  const params = normalizeTerrainParams(input);
  const heightmap = generateHeightmap(params);
  const coastlines = extractCoastlines(heightmap);
  const rivers = generateRivers(heightmap);
  const reliefs = placeReliefIcons(heightmap);
  const elapsedMs = Math.round((now() - started) * 100) / 100;
  return { params, heightmap, coastlines, rivers, reliefs, elapsedMs };
}
