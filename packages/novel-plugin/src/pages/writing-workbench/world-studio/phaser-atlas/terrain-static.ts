/**
 * 地形静态图层：把 `generateTerrainBundle` 的结果收敛成烘焙瓦片所需的最小数据，
 * 并在 Web Worker 里生成（失败时回退主线程），避免 0.3–0.8 s 的生成阻塞界面。
 */

import {
  generateTerrainBundle,
  normalizeTerrainParams,
  type GeneratedTerrainBundle,
  type TerrainGenerationParams,
} from "../../../../engine/world-map/terrain";
import type { MapNode } from "../world-map-client-types";
import type { StaticTerrainLayer } from "./static-layer-cache";

/** 读取地形图当前激活版本的生成参数（TerrainView 与 Phaser 视图共用同一口径）。 */
export function readTerrainParamsForMap(mapNode: MapNode): TerrainGenerationParams {
  const activeVersion = (mapNode.activeVersionId ? mapNode.versions.find((v) => v.versionId === mapNode.activeVersionId) : undefined) ?? mapNode.versions[0];
  const base = normalizeTerrainParams(activeVersion?.generationParams ?? null);
  if (mapNode.frame.kind === "2d" && mapNode.frame.aspect > 0 && !activeVersion?.generationParams) {
    const aspect = Math.min(3, Math.max(0.6, mapNode.frame.aspect));
    return normalizeTerrainParams({ ...base, height: Math.round(base.width / aspect) });
  }
  return base;
}

export function terrainBundleToStaticLayer(bundle: GeneratedTerrainBundle): StaticTerrainLayer {
  return {
    hash: `${bundle.heightmap.heightHash}:${bundle.params.width}x${bundle.params.height}:${bundle.params.seaLevel}`,
    seaLevel: bundle.params.seaLevel,
    cells: bundle.heightmap.cells.map((cell) => ({ polygon: cell.polygon, height: cell.height, isLand: cell.isLand })),
    coastlinePaths: bundle.coastlines.map((c) => c.svgPath),
    riverPaths: bundle.rivers.map((r) => r.svgPath),
  };
}

export function generateStaticTerrainSync(params: TerrainGenerationParams): StaticTerrainLayer {
  return terrainBundleToStaticLayer(generateTerrainBundle(params));
}

const cache = new Map<string, Promise<StaticTerrainLayer>>();
const CACHE_LIMIT = 4;

function runInWorker(params: TerrainGenerationParams): Promise<StaticTerrainLayer> {
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL("./terrain-bundle.worker.ts", import.meta.url), { type: "module" });
    } catch (error) {
      reject(error);
      return;
    }
    worker.onmessage = (ev: MessageEvent<{ ok: true; layer: StaticTerrainLayer } | { ok: false; error: string }>) => {
      worker.terminate();
      if (ev.data.ok) resolve(ev.data.layer);
      else reject(new Error(ev.data.error));
    };
    worker.onerror = (ev) => {
      worker.terminate();
      reject(new Error(ev.message || "地形生成 Worker 出错"));
    };
    worker.postMessage(params);
  });
}

/** 按参数缓存的地形生成：优先 Worker，不支持或失败时回退主线程。 */
export function generateStaticTerrain(params: TerrainGenerationParams): Promise<StaticTerrainLayer> {
  const key = JSON.stringify(params);
  const hit = cache.get(key);
  if (hit) return hit;
  const task = (typeof Worker === "undefined" ? Promise.reject(new Error("no worker")) : runInWorker(params))
    .catch(() => new Promise<StaticTerrainLayer>((resolve) => setTimeout(() => resolve(generateStaticTerrainSync(params)), 0)));
  cache.set(key, task);
  task.catch(() => cache.delete(key));
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return task;
}
