import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { createStoryJingweiEntryRepository } from "../jingwei/repositories/entry-repo.js";
import type { StoryJingweiEntryRecord } from "../jingwei/types.js";
import { normalizeCategory } from "../jingwei/unified-categories.js";
import { readInvalidSettlementChapters } from "../narrative-memory/settlement-freshness.js";
import { loadWorldMap } from "../world-map/store.js";
import { createEvidenceSourceResolver } from "../writing-resource/evidence-source.js";

const EVENT_STAGES = {
  hook_planted: "planted",
  hook_progressed: "progressed",
  hook_triggered: "triggered",
  hook_resolved: "resolved",
} as const;

type Stage = (typeof EVENT_STAGES)[keyof typeof EVENT_STAGES] | "reference";

export interface ForeshadowEvidence {
  readonly source: "jingwei" | "event";
  /** 证据所属环节，不代表当前阶段；记忆里的回收记录不能改变经纬状态。 */
  readonly stage: Stage;
  readonly chapterNumber: number;
  readonly chapterAvailable: boolean;
  readonly quote?: string;
  readonly eventId?: string;
}

export interface ForeshadowRelatedEntry {
  readonly entryId: string;
  readonly category: "characters" | "locations";
  /** 条目标题没有历史版本，按章回看不返回。 */
  readonly title?: string;
}

function isLive(entry: StoryJingweiEntryRecord): boolean {
  return entry.lifecycle !== "archived" && entry.lifecycle !== "retired" && entry.status !== "needs-review";
}

function validChapter(value: unknown, through: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= through;
}

/** 只认经纬明确登记的章号，不从标题、预计回收窗口、触发词或当前状态反推。 */
function entrySources(entry: StoryJingweiEntryRecord, through: number) {
  const sources: Array<{ stage: Stage; chapterNumber: number; excerpt?: string }> = [];
  for (const [key, stage] of [
    ["plantedChapter", "planted"], ["triggerChapter", "triggered"], ["payoffChapter", "resolved"],
  ] as const) {
    const raw = entry.fields?.[key];
    const chapterNumber = typeof raw === "string" && /^\d+$/u.test(raw.trim()) ? Number(raw) : raw;
    if (validChapter(chapterNumber, through)) sources.push({ stage, chapterNumber });
  }
  // 来源只绑定章号。同一章登记多个环节时，不能把摘录强配给其中之一。
  const milestones = sources.slice();
  const linkedChapters = new Set<number>();
  for (const ref of Array.isArray(entry.sourceRefs) ? entry.sourceRefs : []) {
    if (!validChapter(ref?.chapterNumber, through)) continue;
    linkedChapters.add(ref.chapterNumber);
    if (typeof ref.excerpt !== "string" || !ref.excerpt.trim()) continue;
    const matches = milestones.filter((item) => item.chapterNumber === ref.chapterNumber);
    const milestone = matches.length === 1 ? matches[0] : undefined;
    if (milestone && !milestone.excerpt) milestone.excerpt = ref.excerpt;
    else sources.push({ stage: milestone?.stage ?? "reference", chapterNumber: ref.chapterNumber, excerpt: ref.excerpt });
  }
  for (const number of Array.isArray(entry.relatedChapterNumbers) ? entry.relatedChapterNumbers : []) {
    if (validChapter(number, through)) linkedChapters.add(number);
  }
  for (const source of sources) linkedChapters.delete(source.chapterNumber);
  for (const chapterNumber of linkedChapters) sources.push({ stage: "reference", chapterNumber });
  return sources;
}

interface HookEvent {
  eventId: string;
  chapterNumber: number;
  eventType: keyof typeof EVENT_STAGES;
  evidenceText: string | null;
  objectEntryId: string | null;
}

/** 旧书可能还没有记忆表或条目 ID 列。这里不初始化表，也不走阶段读模型的同名兜底。 */
function readEvents(storage: StorageDatabase, bookId: string, entryId: string, through: number, invalid: readonly number[]) {
  const { sqlite } = storage;
  const columns = new Set(sqlite.prepare<{ name: string }>("PRAGMA table_info(narrative_event)").all().map((row) => row.name));
  if (!columns.has("subject_entry_id")) return [];
  return sqlite.prepare<HookEvent>(`
    SELECT id AS eventId, chapter_number AS chapterNumber, event_type AS eventType, evidence_text AS evidenceText,
           ${columns.has("object_entry_id") ? "object_entry_id" : "NULL"} AS objectEntryId
    FROM narrative_event
    WHERE book_id = ? AND subject_entry_id = ? AND status = 'applied'
      AND event_type IN (SELECT value FROM json_each(?))
      AND typeof(chapter_number) = 'integer' AND chapter_number BETWEEN 1 AND ?
      AND chapter_number NOT IN (SELECT value FROM json_each(?))
    ORDER BY chapter_number, created_at, id
  `).all(bookId, entryId, JSON.stringify(Object.keys(EVENT_STAGES)), through, JSON.stringify(invalid));
}

function participantEntryIds(storage: StorageDatabase, bookId: string, events: readonly HookEvent[]): string[] {
  if (!events.length) return [];
  // 老库可能尚未建实体索引，仍可展示条目直连和事件的 object_entry_id。
  const tables = storage.sqlite.prepare(`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('narrative_event_participant', 'narrative_entity')
  `).all();
  if (tables.length !== 2) return [];
  // 参与者是叙事实体 ID，须经同书实体的 entry_id 转回经纬 ID。
  return storage.sqlite.prepare<{ entryId: string }>(`
    SELECT DISTINCT n.entry_id AS entryId FROM narrative_event_participant p
    JOIN narrative_entity n ON n.book_id = p.book_id AND n.id = p.entity_id
    WHERE p.book_id = ? AND p.event_id IN (SELECT value FROM json_each(?)) AND n.entry_id IS NOT NULL
  `).all(bookId, JSON.stringify(events.map((event) => event.eventId))).map((row) => row.entryId);
}

/** 仅在关联地点和地图绑定都唯一时提供直达目标。地图绑定没有历史版本，不用于按章回看。 */
async function relatedLinks(bookRoot: string, entries: readonly ForeshadowRelatedEntry[], chapter?: number) {
  const relatedCharacterEntryIds = entries.filter(item => item.category === "characters").map(item => item.entryId).sort();
  const places = entries.filter(item => item.category === "locations");
  if (chapter !== undefined || places.length !== 1) return { relatedCharacterEntryIds };
  // 地图是可选导航，读不到时仍可查看已核验的经纬和章节证据。
  const loaded = await loadWorldMap(bookRoot).catch(() => undefined);
  const matches = loaded?.map.locations.filter(location => location.jingweiEntryId === places[0]!.entryId
    && location.provenance?.status !== "needs-review");
  return { relatedCharacterEntryIds, ...(matches?.length === 1 ? { worldLocationId: matches[0]!.id } : {}) };
}

/** 作者工作台的按章证据列表，不是当前伏笔状态或受限视角投影。 */
export async function readForeshadowEvidence(
  storage: StorageDatabase, bookId: string, bookRoot: string, entryId: string, chapter?: number, includeLinks = false,
) {
  const repo = createStoryJingweiEntryRepository(storage);
  const entry = await repo.getById(bookId, entryId);
  if (!entry || !isLive(entry) || !["foreshadowing", "foreshadow"].includes(entry.category)) return null;

  const through = chapter ?? Number.MAX_SAFE_INTEGER;
  const [invalid, resolveSource] = await Promise.all([
    readInvalidSettlementChapters(storage, bookId, bookRoot),
    createEvidenceSourceResolver(bookRoot),
  ]);
  const events = readEvents(storage, bookId, entryId, through, invalid);
  const ids = new Set(participantEntryIds(storage, bookId, events));
  for (const event of events) if (event.objectEntryId) ids.add(event.objectEntryId);
  // 静态关联没有生效章，历史查询只能展示当时事件明示的绑定。
  if (chapter === undefined && Array.isArray(entry.relatedEntryIds)) {
    for (const id of entry.relatedEntryIds) if (typeof id === "string" && id.trim()) ids.add(id);
  }
  const relatedEntries: ForeshadowRelatedEntry[] = [];
  for (const target of (await repo.listByIds(bookId, [...ids])).values()) {
    if (!isLive(target)) continue;
    const { category } = normalizeCategory(target.category);
    if (category !== "characters" && category !== "locations") continue;
    relatedEntries.push({ entryId: target.id, category, ...(chapter === undefined ? { title: target.title } : {}) });
  }

  const evidence: ForeshadowEvidence[] = [];
  for (const { stage, chapterNumber, excerpt } of entrySources(entry, through)) {
    evidence.push({ source: "jingwei", stage, chapterNumber, ...await resolveSource(chapterNumber, excerpt) });
  }
  for (const event of events) {
    evidence.push({
      source: "event", stage: EVENT_STAGES[event.eventType], eventId: event.eventId,
      chapterNumber: event.chapterNumber, ...await resolveSource(event.chapterNumber, event.evidenceText),
    });
  }
  evidence.sort((a, b) => a.chapterNumber - b.chapterNumber);
  return { ok: true, bookId, entryId, chapter: chapter ?? null, evidence, relatedEntries,
    ...(includeLinks ? await relatedLinks(bookRoot, relatedEntries, chapter) : {}),
  };
}
