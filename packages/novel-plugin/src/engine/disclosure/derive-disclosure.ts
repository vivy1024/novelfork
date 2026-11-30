import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { queryEntityKnowledge, resolveKnowledgeEntitiesByNames } from "../narrative-entity/knowledge-index.js";
import type { DerivedDisclosureInput } from "./disclosure-state.js";

/** 与 world-projection.ts 同源的位置类状态谓词正则。 */
const LOCATION_FLUENT_PATTERN = /位置|所在|位于|身处|抵达|前往|location|position|place/i;

function normalizeKey(text: string): string {
  return text.trim().replace(/\s+/gu, " ").toLowerCase();
}

function minChapter(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

/**
 * 现算指定地点列表在「读者视角」与可选「主角（POV）视角」下的派生披露输入：
 * - 读者视角：实体首现章（first_chapter）→ rumored；位置流到访章 / 角色锚点章 → revealed；
 * - 主角视角：该角色在位置流/锚点里到过该地 → revealed；该角色在 narrative_knowledge 里知晓涉及该地的 location 事实 → rumored；
 * 仅只读现算，绝不落盘；表缺失或查询失败时安全降级为空。
 */
export function loadLocationDerivedDisclosureInputs(
  storage: StorageDatabase | undefined,
  input: {
    readonly bookId: string;
    readonly locations: ReadonlyArray<{ readonly id: string; readonly name: string; readonly jingweiEntryId?: string }>;
    readonly aliasToLocationId: ReadonlyMap<string, string>;
    readonly movementsByLocationId: ReadonlyMap<string, readonly { readonly characterName: string; readonly chapterNumber: number }[]>;
    readonly throughChapter?: number;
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

  const locIdByEntryId = new Map<string, string>();
  const locIdByName = new Map<string, string>();
  for (const loc of input.locations) {
    if (loc.jingweiEntryId) locIdByEntryId.set(loc.jingweiEntryId, loc.id);
    const k = normalizeKey(loc.name);
    if (k) locIdByName.set(k, loc.id);
  }
  const resolveLocId = (raw: string | null | undefined, entryId?: string | null): string | undefined => {
    if (entryId && locIdByEntryId.has(entryId)) return locIdByEntryId.get(entryId);
    const k = raw ? normalizeKey(raw) : "";
    if (!k) return undefined;
    return input.aliasToLocationId.get(k) ?? locIdByName.get(k);
  };

  // 1. 从合并后的角色移动流推导首次到访章（读者 + 主角）
  const povNorm = input.povCharacter?.trim() ? normalizeKey(input.povCharacter) : undefined;
  for (const [locId, moves] of input.movementsByLocationId.entries()) {
    for (const m of moves) {
      if (input.throughChapter !== undefined && m.chapterNumber > input.throughChapter) continue;
      readerFirstVisit.set(locId, minChapter(readerFirstVisit.get(locId), m.chapterNumber)!);
      if (povNorm && normalizeKey(m.characterName) === povNorm) {
        povFirstVisit.set(locId, minChapter(povFirstVisit.get(locId), m.chapterNumber)!);
      }
    }
  }

  // 2. 从实体索引（读者首现）与知情账（主角传闻知晓）推导首次提及章
  if (storage) {
    try {
      const entityRows = storage.sqlite.prepare<{
        canonical_name: string;
        entry_id: string | null;
        first_chapter: number | null;
      }>(`
        SELECT canonical_name, entry_id, first_chapter
        FROM narrative_entity
        WHERE book_id = ?
      `).all(input.bookId);
      for (const row of entityRows) {
        const ch = typeof row.first_chapter === "number" && Number.isInteger(row.first_chapter) && row.first_chapter >= 1
          ? row.first_chapter
          : undefined;
        if (ch === undefined || (input.throughChapter !== undefined && ch > input.throughChapter)) continue;
        const locId = resolveLocId(row.canonical_name, row.entry_id);
        if (!locId) continue;
        readerFirstMention.set(locId, minChapter(readerFirstMention.get(locId), ch)!);
      }
    } catch {
      // 无实体表时降级
    }

    // 未绑经纬的地点额外走 resolveKnowledgeEntitiesByNames 精确别名归并
    try {
      const unboundNames = input.locations.filter((l) => !l.jingweiEntryId).map((l) => l.name);
      if (unboundNames.length > 0) {
        const resolvedEntities = resolveKnowledgeEntitiesByNames(storage, input.bookId, unboundNames);
        for (const ent of resolvedEntities) {
          const ch = ent.firstChapter;
          if (typeof ch !== "number" || ch < 1 || (input.throughChapter !== undefined && ch > input.throughChapter)) continue;
          const locId = resolveLocId(ent.name, ent.entryId);
          if (locId) {
            readerFirstMention.set(locId, minChapter(readerFirstMention.get(locId), ch)!);
          }
        }
      }
    } catch {
      // 降级跳过
    }

    if (input.povCharacter?.trim()) {
      try {
        const povEntities = resolveKnowledgeEntitiesByNames(storage, input.bookId, [input.povCharacter.trim()]);
        for (const povEntity of povEntities) {
          const answer = queryEntityKnowledge(storage, input.bookId, {
            entityId: povEntity.id,
            ...(input.throughChapter !== undefined ? { chapter: input.throughChapter } : {}),
          });
          for (const known of answer.knows) {
            if (known.category !== "location" && !LOCATION_FLUENT_PATTERN.test(known.predicate)) continue;
            const locId = resolveLocId(known.object);
            if (!locId) continue;
            povFirstMention.set(locId, minChapter(povFirstMention.get(locId), known.chapter)!);
          }
        }
      } catch {
        // 无知情账表时降级
      }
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
    if (povNorm) {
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

/**
 * 从动态叙事记忆（narrative_entity + narrative_state_change）按需现算经纬条目的派生披露输入。
 * 只读数据库，不落盘；表缺失或损坏时降级返回空 Map，与 world-projection 口径一致。
 */
export function loadDerivedDisclosureInputs(
  storage: StorageDatabase,
  bookId: string,
  throughChapter?: number,
): Map<string, DerivedDisclosureInput> {
  const result = new Map<string, DerivedDisclosureInput>();
  try {
    const entities = storage.sqlite.prepare<{
      id: string;
      canonical_name: string;
      entity_type: string | null;
      aliases_json: string | null;
      entry_id: string | null;
      first_chapter: number | null;
    }>(`
      SELECT id, canonical_name, entity_type, aliases_json, entry_id, first_chapter
      FROM narrative_entity
      WHERE book_id = ? AND entry_id IS NOT NULL AND TRIM(entry_id) != ''
    `).all(bookId);

    const entryIdByLocationName = new Map<string, string>();
    const mentionByEntryId = new Map<string, { firstMention?: number; isLocation: boolean }>();

    for (const row of entities) {
      const entryId = row.entry_id?.trim();
      if (!entryId) continue;
      const isLocation = row.entity_type === "location";
      const firstChapter = typeof row.first_chapter === "number" && Number.isInteger(row.first_chapter) && row.first_chapter >= 1
        ? row.first_chapter
        : undefined;
      const usableMention = firstChapter !== undefined && (throughChapter === undefined || firstChapter <= throughChapter)
        ? firstChapter
        : undefined;
      const existing = mentionByEntryId.get(entryId);
      mentionByEntryId.set(entryId, {
        firstMention: minChapter(existing?.firstMention, usableMention),
        isLocation: Boolean(existing?.isLocation || isLocation),
      });

      if (isLocation) {
        const canonicalKey = normalizeKey(row.canonical_name);
        if (canonicalKey) entryIdByLocationName.set(canonicalKey, entryId);
        if (row.aliases_json) {
          try {
            const parsed = JSON.parse(row.aliases_json);
            if (Array.isArray(parsed)) {
              for (const alias of parsed) {
                if (typeof alias === "string") {
                  const key = normalizeKey(alias);
                  if (key) entryIdByLocationName.set(key, entryId);
                }
              }
            }
          } catch {
            // 别名 JSON 损坏时跳过
          }
        }
      }
    }

    const firstVisitByEntryId = new Map<string, number>();
    if (entryIdByLocationName.size > 0) {
      const stateRows = storage.sqlite.prepare<{
        fluent: string;
        new_value: string | null;
        chapter_number: number | null;
      }>(`
        SELECT fluent, new_value, chapter_number
        FROM narrative_state_change
        WHERE book_id = ?
        ORDER BY chapter_number ASC, rowid ASC
      `).all(bookId);

      for (const row of stateRows) {
        if (!LOCATION_FLUENT_PATTERN.test(row.fluent)) continue;
        const chapter = row.chapter_number;
        if (typeof chapter !== "number" || !Number.isInteger(chapter) || chapter < 1) continue;
        if (throughChapter !== undefined && chapter > throughChapter) continue;
        const value = row.new_value?.trim();
        if (!value) continue;
        const entryId = entryIdByLocationName.get(normalizeKey(value));
        if (!entryId) continue;
        const prev = firstVisitByEntryId.get(entryId);
        if (prev === undefined || chapter < prev) {
          firstVisitByEntryId.set(entryId, chapter);
        }
      }
    }

    for (const [entryId, meta] of mentionByEntryId.entries()) {
      const firstVisit = firstVisitByEntryId.get(entryId);
      result.set(entryId, {
        ...(meta.firstMention !== undefined ? { firstMentionChapter: meta.firstMention } : {}),
        ...(firstVisit !== undefined ? { firstVisitChapter: firstVisit } : {}),
        isLocation: meta.isLocation,
      });
    }
  } catch {
    return new Map();
  }
  return result;
}
