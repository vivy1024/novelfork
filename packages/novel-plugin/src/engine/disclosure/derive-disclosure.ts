import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { queryEntityKnowledge } from "../narrative-entity/knowledge-index.js";
import { WORLD_BELIEF_PREDICATE } from "../narrative-memory/event-scope.js";
import type { DerivedDisclosureInput } from "./disclosure-state.js";

/** 与 world-projection.ts 同源的位置类状态谓词正则。 */
const LOCATION_FLUENT_PATTERN = /位置|所在|位于|身处|抵达|前往|location|position|place/i;

function normalizeKey(text: string): string {
  return text.trim().toLowerCase();
}

interface DisclosureLocation {
  readonly id: string;
  readonly name: string;
  readonly jingweiEntryId?: string;
}

/** 一次读取地点身份和首现，供位置解析与读者披露共用。 */
export function readDisclosureLocations(storage: StorageDatabase | undefined, bookId: string) {
  if (!storage) return [];
  try {
    const rows = storage.sqlite.prepare<{
      id: string; name: string; entryId: string | null; firstChapter: number | null; aliases: string;
    }>(`
      SELECT id, canonical_name AS name, entry_id AS entryId, first_chapter AS firstChapter, aliases_json AS aliases
      FROM narrative_entity WHERE book_id = ? AND entity_type = 'location'
    `).all(bookId);
    return rows.map((row) => {
      let aliases: string[] = [];
      try {
        const parsed: unknown = JSON.parse(row.aliases);
        if (Array.isArray(parsed)) aliases = parsed.filter((name) => typeof name === "string");
      } catch {
        // 旧库个别别名损坏不影响其余实体的稳定 ID。
      }
      return { ...row, aliases };
    });
  } catch {
    return [];
  }
}

/** 兼容仅提供地点和别名表的调用；同名、同别名或绑定冲突时不猜测地点。 */
function legacyResolver(locations: readonly DisclosureLocation[], aliases: ReadonlyMap<string, string>) {
  const ids = new Map<string, string | null>();
  const names = new Map<string, string | null>(aliases);
  const add = (index: Map<string, string | null>, key: string, id: string) => {
    if (key) index.set(key, index.has(key) && index.get(key) !== id ? null : id);
  };
  for (const location of locations) {
    add(ids, location.id, location.id);
    if (location.jingweiEntryId) add(ids, location.jingweiEntryId, location.id);
    add(names, normalizeKey(location.name), location.id);
  }
  return (text: string, entryId?: string | null) => {
    if (entryId) return ids.get(entryId) ?? null;
    if (ids.has(text)) return ids.get(text) ?? null;
    return names.get(normalizeKey(text)) ?? null;
  };
}

/**
 * 现算地点的首次提及与首次到访。先裁剪证据再取最小章，避免旧稿的早期记录压住新稿。
 * 读者看地点实体首现与所有有效到访；角色只看本人的到访和知情账。缺表时各自降级。
 */
export function loadLocationDerivedDisclosureInputs(
  storage: StorageDatabase | undefined,
  input: {
    readonly bookId: string;
    readonly locations: readonly DisclosureLocation[];
    readonly aliasToLocationId: ReadonlyMap<string, string>;
    readonly resolveLocationId?: (text: string, entryId?: string | null) => string | null;
    readonly locationEntities?: ReturnType<typeof readDisclosureLocations>;
    readonly movementsByLocationId: ReadonlyMap<string, readonly {
      readonly characterName: string;
      readonly chapterNumber: number;
      readonly jingweiEntryId?: string;
    }[]>;
    readonly throughChapter?: number;
    readonly staleChapters?: readonly number[];
    readonly povCharacter?: string;
  },
): {
  readonly readerByLocationId: ReadonlyMap<string, DerivedDisclosureInput>;
  readonly povByLocationId: ReadonlyMap<string, DerivedDisclosureInput>;
} {
  const readerFirstMention = new Map<string, number>();
  const readerFirstVisit = new Map<string, number>();
  const povFirstMention = new Map<string, number>();
  const povFirstVisit = new Map<string, number>();
  const resolveLocId = input.resolveLocationId ?? legacyResolver(input.locations, input.aliasToLocationId);
  const stale = new Set(input.staleChapters);
  const record = (index: Map<string, number>, locationId: string | null, chapter: number | null) => {
    if (!locationId || chapter === null || !Number.isSafeInteger(chapter) || chapter < 1
      || (input.throughChapter !== undefined && chapter > input.throughChapter)) return;
    index.set(locationId, Math.min(index.get(locationId) ?? chapter, chapter));
  };

  const pov = input.povCharacter?.trim();
  let povName = pov ? normalizeKey(pov) : undefined;
  let povEntryId: string | null = null;
  if (storage && input.throughChapter !== 0) {
    const entities = input.locationEntities ?? readDisclosureLocations(storage, input.bookId);
    const needsReplay = new Map<string, string>();
    for (const entity of entities) {
      if (entity.firstChapter === null) continue;
      const locationId = resolveLocId(entity.name, entity.entryId);
      if (!locationId) continue;
      if (stale.has(entity.firstChapter)) needsReplay.set(entity.id, locationId);
      else record(readerFirstMention, locationId, entity.firstChapter);
    }
    if (needsReplay.size) {
      // first_chapter 只是摘要。首现作废后找下一次独立提及，不能猜 last_chapter 也是提及。
      try {
        const mentions = storage.sqlite.prepare<{ id: string; chapter: number }>(`
          WITH targets AS (SELECT value FROM json_each(?)), mentions AS (
            SELECT e.id, m.chapter_number AS chapter FROM narrative_chapter_mention m
            JOIN narrative_entity e ON e.book_id = m.book_id AND e.entry_id = m.entry_id
            WHERE m.book_id = ? AND e.id IN targets
            UNION ALL
            SELECT p.entity_id AS id, ev.chapter_number AS chapter FROM narrative_event_participant p
            JOIN narrative_event ev ON ev.book_id = p.book_id AND ev.id = p.event_id
            WHERE p.book_id = ? AND p.entity_id IN targets AND ev.status = 'applied' AND ev.predicate <> ?
          ) SELECT id, MIN(chapter) AS chapter FROM mentions
            WHERE chapter > 0 AND chapter <= ? AND chapter NOT IN (SELECT value FROM json_each(?)) GROUP BY id
        `).all(JSON.stringify([...needsReplay.keys()]), input.bookId, input.bookId, WORLD_BELIEF_PREDICATE,
          input.throughChapter ?? Number.MAX_SAFE_INTEGER, JSON.stringify([...stale]));
        for (const mention of mentions) {
          if (!stale.has(mention.chapter)) record(readerFirstMention, needsReplay.get(mention.id) ?? null, mention.chapter);
        }
      } catch {
        // 旧库没有明细表时只保留可靠首现和到访。
      }
    }

    if (pov) {
      try {
        // 先查实体 ID。按名兼容旧调用时，别名和正名可能指向两个人，不能合并或任取其一。
        type Character = { id: string; canonical_name: string; entry_id: string | null };
        const byId = storage.sqlite.prepare<Character>(`
          SELECT id, canonical_name, entry_id FROM narrative_entity
          WHERE book_id = ? AND entity_type = 'character' AND id = ?
        `).get(input.bookId, pov);
        const matches = byId ? [byId] : storage.sqlite.prepare<Character>(`
          SELECT id, canonical_name, entry_id FROM narrative_entity
          WHERE book_id = ? AND entity_type = 'character' AND (
            canonical_name = ? OR id IN (SELECT entity_id FROM narrative_entity_alias WHERE book_id = ? AND alias = ?)
          ) LIMIT 2
        `).all(input.bookId, pov, input.bookId, pov);
        if (matches.length > 1) povName = undefined;
        if (matches.length === 1) {
          const character = matches[0]!;
          povName = normalizeKey(character.canonical_name);
          povEntryId = character.entry_id;
          const answer = queryEntityKnowledge(storage, input.bookId, {
            entityId: character.id,
            chapter: input.throughChapter,
            staleChapters: input.staleChapters,
          });
          for (const known of answer.knows) {
            if (known.category !== "location" && !LOCATION_FLUENT_PATTERN.test(known.predicate)) continue;
            record(povFirstMention, resolveLocId(known.object, known.objectEntryId), known.chapter);
          }
        }
      } catch {
        // 无知情账表时只依据可验证的移动。
      }
    }
  }

  for (const [locId, moves] of input.movementsByLocationId) {
    for (const move of moves) {
      if (stale.has(move.chapterNumber)) continue;
      record(readerFirstVisit, locId, move.chapterNumber);
      const ownVisit = povEntryId && move.jingweiEntryId
        ? move.jingweiEntryId === povEntryId
        : povName && normalizeKey(move.characterName) === povName;
      if (ownVisit) record(povFirstVisit, locId, move.chapterNumber);
    }
  }

  const readerByLocationId = new Map<string, DerivedDisclosureInput>();
  const povByLocationId = new Map<string, DerivedDisclosureInput>();
  for (const loc of input.locations) {
    const rMention = readerFirstMention.get(loc.id);
    const rVisit = readerFirstVisit.get(loc.id);
    readerByLocationId.set(loc.id, {
      ...(rMention !== undefined ? { firstMentionChapter: rMention } : {}),
      ...(rVisit !== undefined ? { firstVisitChapter: rVisit } : {}),
      isLocation: true,
    });
    if (pov) {
      const pMention = povFirstMention.get(loc.id);
      const pVisit = povFirstVisit.get(loc.id);
      povByLocationId.set(loc.id, {
        ...(pMention !== undefined ? { firstMentionChapter: pMention } : {}),
        ...(pVisit !== undefined ? { firstVisitChapter: pVisit } : {}),
        isLocation: true,
      });
    }
  }
  return { readerByLocationId, povByLocationId };
}
