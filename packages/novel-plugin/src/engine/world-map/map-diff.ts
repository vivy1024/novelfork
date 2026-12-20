/**
 * 世界地图两版之间的增删改（纯函数，前后端共用）。
 * 服务端记协作台账、前端在 AI 改图后做合并高亮都用它，口径一致。
 */

import { diffById, mergeChangeSets, type CanvasChangeSet } from "../canvas-collab/index.js";
import type { WorldMapDocument } from "./types.js";

function idOf(item: { readonly id: string }): string {
  return item.id;
}

/** 地图两版之间的增删改：地点、路线、地图、区域、舞台卡、航程。 */
export function diffWorldMapDocuments(previous: WorldMapDocument | null, next: WorldMapDocument): CanvasChangeSet {
  const prev = previous ?? { locations: [], edges: [], maps: [], zones: [], stages: [], voyages: [] } as unknown as WorldMapDocument;
  return mergeChangeSets(
    diffById(prev.locations, next.locations, idOf),
    diffById(prev.edges, next.edges, idOf),
    diffById(prev.maps, next.maps, idOf),
    diffById(prev.zones ?? [], next.zones ?? [], idOf),
    diffById(prev.stages ?? [], next.stages ?? [], idOf),
    diffById(prev.voyages ?? [], next.voyages ?? [], idOf),
  );
}
