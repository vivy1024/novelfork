import type { StorageDatabase } from "@vivy1024/novelfork-core";
import { createStoryJingweiEntryRepository } from "../jingwei/repositories/entry-repo.js";
import { normalizeCategory } from "../jingwei/unified-categories.js";
import { createEvidenceSourceResolver } from "../writing-resource/evidence-source.js";
import { buildLocationMemoryProjection } from "./location-memory-projection.js";
import { edgeVisibleAt } from "./spatial-query.js";
import { WorldMapError } from "./store.js";
import type { WorldMapDocument } from "./types.js";
import type { WorldBeliefView } from "./world-beliefs.js";
import type { WorldObserver } from "./world-observer.js";
import { confirmedWorldMap, readWorldSnapshot } from "./world-snapshot.js";

type Target = { locationId: string } | { routeId: string };

interface EvidenceQuery {
  storage: StorageDatabase;
  bookRoot: string;
  bookId: string;
  map: WorldMapDocument;
  asOfChapter?: number;
  view: WorldObserver;
  target: Target;
  offset: number;
}

/** 仅查伏笔条目显式关联的地点，不把途经此地的人物名或路线名当成伏笔。 */
function linkedForeshadows(storage: StorageDatabase, bookId: string, entryIds: string[]) {
  if (!entryIds.length) return [];
  return storage.sqlite.prepare<{ id: string }>(`
    SELECT e.id FROM story_jingwei_entry e
    WHERE e.book_id = ? AND e.deleted_at IS NULL AND e.category IN ('foreshadowing', 'foreshadow')
      AND COALESCE(e.lifecycle, '') NOT IN ('archived', 'retired') AND COALESCE(e.status, '') <> 'needs-review'
      AND EXISTS (
        SELECT 1 FROM json_each(CASE WHEN json_valid(e.related_entry_ids_json) THEN e.related_entry_ids_json ELSE '[]' END) r
        WHERE r.type = 'text' AND typeof(r.key) = 'integer' AND r.value IN (SELECT value FROM json_each(?))
      ) ORDER BY e.id
  `).all(bookId, JSON.stringify(entryIds)).map(row => row.id);
}
/** 地图证据是章末投影的派生视图。先裁剪观察者，再检查目标；隐藏与不存在不可区分。 */
export async function readWorldEvidence(query: EvidenceQuery) {
  const { storage, bookRoot, bookId, map, asOfChapter, view, target, offset } = query;
  const snapshot = await readWorldSnapshot({
    storage, bookRoot, bookId, map, asOfChapter, observer: view.kind, includeHistory: true,
    ...(view.kind === "character" ? { povCharacter: view.ref } : {}),
  });
  const location = "locationId" in target ? snapshot.map.locations.find(loc => loc.id === target.locationId) : undefined;
  const route = "routeId" in target ? snapshot.map.edges.find(edge => edge.id === target.routeId) : undefined;
  if (!location && (!route || !edgeVisibleAt(route, asOfChapter))) {
    throw new WorldMapError("当前视角和章节下找不到此地图对象。", "WORLD_MAP_NOT_FOUND", {
      what: "当前无法查看此对象的证据。", why: "所选对象不在当前可见地图中。", next: "请返回地图，选择本章可见的地点或路线。",
    });
  }
  const matches = ({ claim }: WorldBeliefView) => "routeId" in target
    ? "routeId" in claim && claim.routeId === target.routeId
    : "locationId" in claim && claim.locationId === target.locationId;
  const current = snapshot.beliefs?.current.filter(matches) ?? [];
  const history = snapshot.beliefs?.history.filter(matches) ?? [];
  const scope = { target, observer: view.kind, asOfChapter: asOfChapter ?? null };
  const pageSize = 50;
  const next = (count: number) => offset + pageSize < count ? offset + pageSize : null;
  if (view.kind !== "author") {
    // 受限分支只使用已脱敏的观察记录，不读作者记忆、原文、角色卡或未披露的客观路况。
    const records = history.reverse().slice(offset, offset + pageSize).map(record => ({ kind: "belief" as const, ...record }));
    const disclosure = view.kind === "reader" ? snapshot.disclosure.reader : snapshot.disclosure.pov?.byLocation;
    return { ...scope, current, records, nextOffset: next(history.length),
      ...(location && disclosure ? { disclosure: disclosure[location.id] } : {}) };
  }

  // 先按完整历史算出每个观察者的当前判断，再对选中对象的证据分页，避免翻页复活旧结论。
  const confirmed = confirmedWorldMap(snapshot);
  const memory = location ? buildLocationMemoryProjection({
    bookId, storage, locationId: location.id, asOfChapter, staleChapters: snapshot.staleChapters,
    map: { ...map, characterPins: confirmed.characterPins },
  })[0] : undefined;
  const items = [
    ...history.map(record => ({ kind: "belief" as const, ...record })),
    ...(memory?.chapters.flatMap(({ chapterNumber, items }) => items
      .filter(item => item.status !== "pending")
      .map(item => ({ ...item, chapterNumber }))) ?? []),
  ].reverse().sort((a, b) => b.chapterNumber - a.chapterNumber);
  const page = items.slice(offset, offset + pageSize);
  const resolveSource = await createEvidenceSourceResolver(page.length ? bookRoot : undefined);
  const records = await Promise.all(page.map(async ({ evidenceText, ...item }) => ({
    ...item, ...await resolveSource(item.chapterNumber, item.kind === "pin" ? undefined : evidenceText),
  })));
  // ID 来自作者地图文件，必须先确认条目仍存在且属于这本书；不按标题、别名或路线标签猜测。
  const places = location ? [location.id] : route ? [route.fromLocationId, route.toLocationId] : [];
  const links = map.locations.flatMap(loc => places.includes(loc.id) && loc.jingweiEntryId
    ? [{ locationId: loc.id, entryId: loc.jingweiEntryId }] : []);
  const visits = new Set(confirmed.characterPins.flatMap(pin => location && pin.locationId === location.id && pin.jingweiEntryId
    ? [pin.jingweiEntryId] : []));
  const entries = await createStoryJingweiEntryRepository(storage).listByIds(bookId, [...links.map(link => link.entryId), ...visits]);
  const category = (id: string) => {
    const entry = entries.get(id);
    if (!entry || entry.lifecycle === "archived" || entry.lifecycle === "retired" || entry.status === "needs-review") return undefined;
    return normalizeCategory(entry.category).category;
  };
  const locationLinks = links.filter(link => category(link.entryId) === "locations");
  const characterEntryIds = [...visits].filter(id => category(id) === "characters");
  return { ...scope, current: current.map(({ evidenceText: _text, ...item }) => item), records,
    nextOffset: next(items.length), locationLinks, characterEntryIds,
    ...(asOfChapter === undefined ? { foreshadowEntryIds: linkedForeshadows(storage, bookId, locationLinks.map(link => link.entryId)) } : {}),
  };
}
