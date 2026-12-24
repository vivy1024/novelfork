import { generateTerrainBundle, type TerrainGenerationParams } from "../../../../engine/world-map/terrain";
import type { StaticTerrainLayer } from "./static-layer-cache";

/** 主线程回退与 Worker 共享转换，不反向导入 Worker 创建器。 */
export function generateStaticTerrainSync(params: TerrainGenerationParams): StaticTerrainLayer {
  const bundle = generateTerrainBundle(params);
  return {
    // 高程指纹不含位置；同高程下，网格坐标和雕版布局仍由种子决定。
    hash: `${bundle.params.seed}:${bundle.heightmap.heightHash}:${bundle.params.width}x${bundle.params.height}:${bundle.params.seaLevel}`,
    reliefs: bundle.reliefs,
    seaLevel: bundle.params.seaLevel,
    cells: bundle.heightmap.cells.map(({ polygon, height, isLand }) => ({ polygon, height, isLand })),
    coastlinePaths: bundle.coastlines.map((c) => c.svgPath),
    riverPaths: bundle.rivers.map((r) => r.svgPath),
  };
}
