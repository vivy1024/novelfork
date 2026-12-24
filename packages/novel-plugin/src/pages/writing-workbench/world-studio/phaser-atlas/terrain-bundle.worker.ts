/** 地形生成 Worker：输入生成参数，回传烘焙瓦片所需的静态地形数据。 */

import type { TerrainGenerationParams } from "../../../../engine/world-map/terrain";
import { generateStaticTerrainSync } from "./terrain-bake-input";

self.onmessage = (ev: MessageEvent<TerrainGenerationParams>) => {
  try {
    const layer = generateStaticTerrainSync(ev.data);
    (self as unknown as Worker).postMessage({ ok: true, layer });
  } catch (error) {
    (self as unknown as Worker).postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
};
