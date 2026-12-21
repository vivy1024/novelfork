import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import type { DisclosureResolution } from "../disclosure/disclosure-state.js";
import { WorldMapError } from "./store.js";
import type { WorldBeliefView } from "./world-beliefs.js";
import { createEmptyWorldMap, type WorldMapDocument } from "./types.js";
import { resolveWorldProjection, type WorldProjectionResult } from "./world-projection.js";

export type WorldObserver = { kind: "author" } | { kind: "reader" } | { kind: "character"; ref: string };

/** 旧 ?pov=角色 也属于受限请求。拼错的视角、空白角色不能解释成作者。 */
export function parseWorldObserver(observer: unknown, pov: unknown, chapter: number | undefined): WorldObserver {
  if ((observer === undefined || observer === "author") && pov === undefined) return { kind: "author" };
  if (chapter === undefined || !Number.isSafeInteger(chapter) || chapter < 1) {
    throw new WorldMapError("请指定回看的章末，再切换读者或角色视角。", "WORLD_MAP_INVALID_INPUT");
  }
  if (observer === "reader" && pov === undefined) return { kind: "reader" };
  if ((observer === undefined || observer === "character") && typeof pov === "string" && pov.trim()) {
    return { kind: "character", ref: pov.trim() };
  }
  throw new WorldMapError("视角与角色参数不一致。请指定读者，或提供一个可识别的角色。", "WORLD_MAP_INVALID_INPUT");
}

export function identifyObserver(storage: StorageDatabase | undefined, bookId: string, map: WorldMapDocument,
  ref: string, chapter: number, stale: readonly number[]) {
  const error = () => new WorldMapError("无法唯一识别此章的视角角色。请核对章号并使用角色实体 ID。", "WORLD_MAP_INVALID_INPUT");
  if (storage) {
    const db = storage.sqlite;
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='narrative_entity'").get();
    if (table) {
      const rows = db.prepare<{ id: string; canonical_name: string; first_chapter: number | null }>(`
        SELECT id, canonical_name, first_chapter FROM narrative_entity
        WHERE book_id = ? AND entity_type = 'character' AND (id = ? OR canonical_name = ? OR id IN (
          SELECT entity_id FROM narrative_entity_alias WHERE book_id = ? AND alias = ?
        )) ORDER BY (id = ?) DESC LIMIT 2
      `).all(bookId, ref, ref, bookId, ref, ref);
      const match = rows[0];
      if (match) {
        if ((rows.length > 1 && match.id !== ref) || (match.first_chapter ?? 0) > chapter) throw error();
        return { id: match.id, name: match.canonical_name };
      }
    }
  }
  // 未建立实体索引的手绘旧书只接受本章以前、有作者锚点的确切角色名。
  if (map.characterPins.some((pin) => pin.characterName === ref && pin.source === "author"
    && pin.chapterNumber <= chapter && !stale.includes(pin.chapterNumber))) return { name: ref, id: undefined };
  throw error();
}

/** 只从白名单重建图集，再从可见数据重算图树、轨迹和统计。不能浅拷贝作者的投影。 */
export async function restrictWorldProjection(source: WorldProjectionResult, bookId: string, chapter: number,
  character?: { ref: string; name: string; id?: string }, current: readonly WorldBeliefView[] = []) {
  const table = character ? source.disclosure.pov?.byLocation : source.disclosure.reader;
  const visible = new Map<string, DisclosureResolution>();
  for (const loc of source.map.locations) {
    const state = table?.[loc.id];
    if (!state || state.state === "hidden" || state.retired) continue;
    visible.set(loc.id, {
      state: state.state, source: "derived", retired: false,
      ...(state.revealedChapter && state.revealedChapter <= chapter ? { revealedChapter: state.revealedChapter } : {}),
      ...(state.rumoredChapter && state.rumoredChapter <= chapter ? { rumoredChapter: state.rumoredChapter } : {}),
    });
  }
  // 一封信可给出道路两端的地名，但不足以揭示坐标、客观路况、封锁原因或附近的其他道路。
  const knownRoutes = new Map<string, boolean>();
  const mention = (id: string, chapter: number) => {
    if (!visible.has(id)) visible.set(id, { state: "rumored", source: "derived", retired: false, rumoredChapter: chapter });
  };
  const routes = new Map(source.map.edges.map((edge) => [edge.id, edge]));
  for (const { claim, chapterNumber, action } of current) {
    if ("locationId" in claim) {
      mention(claim.locationId, chapterNumber);
      continue;
    }
    const edge = routes.get(claim.routeId);
    if (!edge) continue;
    mention(edge.fromLocationId, chapterNumber);
    mention(edge.toLocationId, chapterNumber);
    if (action !== "doubt") knownRoutes.set(edge.id, claim.passable);
  }
  const revealed = (id: string) => visible.get(id)?.state === "revealed";
  const map = createEmptyWorldMap();
  map.scale = source.map.scale;
  map.rootMapId = source.map.rootMapId;
  const byId = new Map(source.map.maps.map((node) => [node.id, node]));
  const allowedMaps = new Set([map.rootMapId]);
  for (const loc of source.map.locations) {
    if (!revealed(loc.id) || !loc.placement) continue;
    const path = new Set<string>();
    let id: string | undefined = loc.placement.mapId;
    while (id && !allowedMaps.has(id) && !path.has(id)) {
      const node = byId.get(id);
      if (!node || (node.representsLocationId && !revealed(node.representsLocationId))) break;
      path.add(id);
      id = node.parentMapId;
    }
    if (id && allowedMaps.has(id)) for (const key of path) allowedMaps.add(key);
  }
  map.maps = source.map.maps.filter((node) => allowedMaps.has(node.id)).map((node) => ({
    id: node.id, name: node.id === map.rootMapId ? "世界" : "局部地图", kind: node.kind,
    scaleTier: node.scaleTier, versions: [], parentMapId: node.parentMapId,
    representsLocationId: node.representsLocationId && revealed(node.representsLocationId) ? node.representsLocationId : undefined,
    frame: node.frame.kind === "planet"
      ? { kind: "planet", textureKind: "procedural", radiusKm: node.frame.radiusKm }
      : node.frame,
  }));
  for (const { id, name, kind, placement, parentLocationId } of source.map.locations) {
    if (!visible.has(id)) continue;
    const placed = revealed(id) && placement && allowedMaps.has(placement.mapId);
    map.locations.push({ id, name, kind,
      // 落位依据可能含作者推断或联网资料，只披露已知坐标。
      ...(placed && placement ? { placement: { mapId: placement.mapId, pos: placement.pos } } : {}),
      ...(placed && parentLocationId && revealed(parentLocationId) ? { parentLocationId } : {}),
    });
  }
  for (const [id, passable] of knownRoutes) {
    const { fromLocationId, toLocationId, bidirectional, distance, distanceUnit } = routes.get(id)!;
    map.edges.push({ id, fromLocationId, toLocationId, bidirectional, distance, distanceUnit,
      terrain: passable ? "road" : "blocked" });
  }
  // 地点公开不代表读者知道角色行踪。角色也只看自己的已确认足迹，不带原句、手标备注和势力。
  if (character) {
    const track = source.characterTracks[character.name] ?? [];
    for (const pin of track) {
      if (!revealed(pin.locationId) || source.staleChapters?.includes(pin.chapterNumber)) continue;
      if (pin.entityId && pin.entityId !== character.id) continue;
      map.characterPins.push({ id: `visit-${pin.chapterNumber}`, characterName: character.ref,
        chapterNumber: pin.chapterNumber, locationId: pin.locationId, source: "derived" });
    }
  }
  const { staleChapters: _excluded, ...result } = await resolveWorldProjection({
    bookId, map, asOfChapter: chapter, povCharacter: character?.ref, staleChapters: source.staleChapters,
  });
  const disclosure = Object.fromEntries(visible);
  return {
    ...result,
    disclosure: character ? { reader: {}, pov: { character: character.ref, byLocation: disclosure } } : { reader: disclosure },
  } satisfies WorldProjectionResult;
}
