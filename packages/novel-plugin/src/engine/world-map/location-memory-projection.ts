/**
 * 世界地图地点记忆闭环（阶段 3）：
 * 1. 章后结算出现未落图的新地点时，幂等同步进地图「待放置托盘」（placement === undefined），附来源章节与原文引句；
 * 2. 地图地点按章回看投影（buildLocationMemoryProjection）：聚合 narrative_event / narrative_fact / characterPins，
 *    产出逐章变迁、原文引句、最近出场章与未决变化；
 * 3. 写前预检（buildPreflightSpatialSummary）直接复用同一 buildLocationMemoryProjection，保证地图面板与 AI 写前召回零口径漂移。
 */

import { createHash } from "node:crypto";

import type { StorageDatabase } from "@vivy1024/novelfork-core";

import { ORDINARY_MEMORY_SQL } from "../narrative-memory/event-scope.js";
import { factReplayFilter } from "../narrative-memory/storage.js";
import { createLocationIdentityIndex } from "./location-identity.js";
import { loadWorldMap, saveWorldMap, WorldMapError } from "./store.js";
import type { CharacterLocationPin, WorldLocationNode, WorldMapDocument } from "./types.js";

export interface SettlementLocationEventInput {
  readonly id?: string;
  readonly eventType?: string;
  readonly subject?: string;
  readonly predicate?: string;
  readonly object?: string;
  readonly chapterNumber?: number;
  readonly status?: string;
  readonly evidenceText?: string;
}

export interface LocationMemoryItem {
  readonly id: string;
  readonly kind: "event" | "fact" | "pin";
  readonly summary: string;
  readonly status: "applied" | "pending" | "author" | "derived";
  readonly evidenceText?: string;
}

export interface LocationChapterMemory {
  readonly chapterNumber: number;
  readonly items: readonly LocationMemoryItem[];
}

export interface LocationMemoryProjection {
  readonly locationId: string;
  readonly locationName: string;
  /** 包含待确认事件与手标的最后一次出现，不代表该章已确认。 */
  readonly lastSeenChapter: number | null;
  /** 已生效摘要的来源章；无有效依据时为 null。 */
  readonly lastConfirmedChapter?: number | null;
  readonly latestStateSummary: string | null;
  readonly openChanges: readonly string[];
  readonly chapters: readonly LocationChapterMemory[];
}

const LOCATION_PREDICATE_RE = /位置|位于|抵达|来到|前往|身处|落脚|驻扎|迁至|进入|潜入|逃往|退守/u;
const LOCATION_EVENT_TYPES = new Set([
  "location_change",
  "location_changed",
  "character_state_changed",
  "world_change",
  "faction_event",
]);

function shortStableId(name: string): string {
  return createHash("sha256").update(name.trim(), "utf8").digest("hex").slice(0, 8);
}

/**
 * 将章后结算识别到的未落图新地点同步进世界地图「待放置托盘」（placement 留空）。
 * - 若本书尚未创建世界地图（revision === null），不无中生有建空地图文件；
 * - 同名地点已存在时幂等跳过（仅补充缺失的来源章节号）；
 * - 乐观锁冲突时安全放弃，绝不阻断章后结算。
 */
export async function syncUnplacedLocationsToTray(
  bookRoot: string,
  input: {
    readonly chapterNumber: number;
    readonly events: readonly SettlementLocationEventInput[];
  },
): Promise<{
  readonly updated: boolean;
  readonly addedTrayLocations: readonly WorldLocationNode[];
}> {
  const loaded = await loadWorldMap(bookRoot);
  if (loaded.revision === null) {
    return { updated: false, addedTrayLocations: [] };
  }

  const map = loaded.map;
  const existingByName = new Map<string, WorldLocationNode>();
  for (const loc of map.locations) {
    existingByName.set(loc.name.trim(), loc);
  }

  const added: WorldLocationNode[] = [];
  for (const ev of input.events) {
    if (ev.status && ev.status !== "applied" && ev.status !== "pending") continue;
    const predicate = ev.predicate?.trim() ?? "";
    const eventType = ev.eventType?.trim() ?? "";
    if (!LOCATION_PREDICATE_RE.test(predicate) && !LOCATION_EVENT_TYPES.has(eventType)) continue;
    if (!LOCATION_PREDICATE_RE.test(predicate)) continue;

    const rawLocName = ev.object?.trim() ?? "";
    if (!rawLocName || rawLocName.length > 32) continue;
    if (existingByName.has(rawLocName)) continue;

    const chapter = typeof ev.chapterNumber === "number" && ev.chapterNumber > 0
      ? Math.trunc(ev.chapterNumber)
      : input.chapterNumber;
    const quote = ev.evidenceText?.trim();
    const id = `loc-tray-${shortStableId(rawLocName)}`;
    if (map.locations.some((item) => item.id === id) || added.some((item) => item.id === id)) {
      continue;
    }

    const created: WorldLocationNode = {
      id,
      name: rawLocName,
      kind: "landmark",
      tags: [`第${chapter}章出场`],
      summary: quote
        ? `第 ${chapter} 章新出场：「${quote.slice(0, 120)}」`
        : `第 ${chapter} 章（${ev.subject?.trim() || "剧情"}）新出场地点`,
      provenance: {
        source: "ai",
        status: "needs-review",
      },
    };
    existingByName.set(rawLocName, created);
    added.push(created);
  }

  if (added.length === 0) {
    return { updated: false, addedTrayLocations: [] };
  }

  const nextMap: WorldMapDocument = {
    ...map,
    locations: [...map.locations, ...added],
  };

  try {
    await saveWorldMap(bookRoot, {
      map: nextMap,
      expectedRevision: loaded.revision,
      enforceRevision: true,
    });
    return { updated: true, addedTrayLocations: added };
  } catch (error) {
    if (error instanceof WorldMapError && error.code === "WORLD_MAP_REVISION_CONFLICT") {
      return { updated: false, addedTrayLocations: [] };
    }
    throw error;
  }
}

interface LocationMemoryInput {
  readonly storage: StorageDatabase;
  readonly bookId: string;
  readonly map: WorldMapDocument;
  /** 指定单个地点 ID 时只算该地点；缺省时算地图内所有命中记忆的地点。 */
  readonly locationId?: string;
  /** 截至哪一章（含）；0 表示还没有前情。 */
  readonly asOfChapter?: number;
  /** 由请求入口一次性计算，投影不读正文、不启动结算。 */
  readonly staleChapters?: readonly number[];
}

interface MemoryRow {
  readonly id: string;
  readonly chapterNumber: number;
  readonly subject: string;
  readonly subjectEntryId: string | null;
  readonly predicate: string;
  readonly object: string;
  readonly objectEntryId: string | null;
  readonly participants: string | null;
  readonly status: "pending" | "applied";
  readonly evidenceText: string | null;
}

type LocationIndex = ReturnType<typeof createLocationIdentityIndex>;

function parseAliases(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function readLocationIndex(input: LocationMemoryInput, tables: ReadonlySet<string>): LocationIndex {
  const { storage: { sqlite }, bookId, map } = input;
  const bindings = map.locations.flatMap((loc) => loc.jingweiEntryId ? [loc.jingweiEntryId] : []);
  const entries = bindings.length && tables.has("story_jingwei_entry")
    ? sqlite.prepare<{ id: string; title: string; aliases: string }>(`
        SELECT id, title, aliases_json AS aliases FROM story_jingwei_entry
        WHERE book_id = ? AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))
      `).all(bookId, JSON.stringify(bindings))
    : [];
  const entities = tables.has("narrative_entity")
    ? sqlite.prepare<{ id: string; name: string; entryId: string | null; aliases: string }>(`
        SELECT id, canonical_name AS name, entry_id AS entryId, aliases_json AS aliases FROM narrative_entity
        WHERE book_id = ? AND entity_type = 'location'
      `).all(bookId)
    : [];
  return createLocationIdentityIndex(map.locations,
    entries.map((entry) => ({ ...entry, aliases: parseAliases(entry.aliases) })),
    entities.map((entity) => ({ ...entity, aliases: parseAliases(entity.aliases) })),
  );
}

/** SQL 先按书、截止章、有效期与来源裁剪；单点再筛候选。仅探测旧表，不能调用会改库的 ensure。 */
function readMemoryRows(
  input: LocationMemoryInput,
  tables: ReadonlySet<string>,
  kind: "event" | "fact",
  maxChapter: number,
  targetKeys: readonly string[],
): MemoryRow[] {
  const { sqlite } = input.storage;
  const table = kind === "event" ? "narrative_event" : "narrative_fact";
  if (maxChapter < 1 || !tables.has(table)) return [];
  const columns = new Set(sqlite.prepare<{ name: string }>(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  const subjectId = columns.has("subject_entry_id") ? "f.subject_entry_id" : "NULL";
  const objectId = columns.has("object_entry_id") ? "f.object_entry_id" : "NULL";
  const linkSource = kind === "fact" && tables.has("narrative_event") && columns.has("source_id");
  const eventId = kind === "event" ? "f.id" : linkSource ? "src.id" : null;
  const participants = eventId && tables.has("narrative_event_participant")
    ? `FROM narrative_event_participant p WHERE p.book_id = f.book_id AND p.event_id = ${eventId}`
    : null;
  // 无来源章的旧事实只能按有依据的生效章归档，不能虚构一次第 1 章出场。
  const chapter = kind === "event" ? "f.chapter_number"
    : `COALESCE(f.source_chapter, ${linkSource ? "src.chapter_number," : ""} f.valid_from_chapter)`;
  const replay = kind === "event"
    ? { sql: "f.status IN ('applied', 'pending') AND f.chapter_number NOT IN stale", params: [] }
    : factReplayFilter(input.asOfChapter, input.staleChapters, { exclusiveEnd: true });
  const validSource = linkSource ? `AND (f.source_type <> 'event' OR f.source_id IS NULL
    OR (src.status = 'applied' AND src.${ORDINARY_MEMORY_SQL}
      AND src.chapter_number <= cutoff AND src.chapter_number NOT IN stale))` : "";
  const candidates = input.locationId ? `AND (
    lower(trim(f.subject)) IN target OR lower(trim(f.object)) IN target
    OR lower(${subjectId}) IN target OR lower(${objectId}) IN target
    ${participants ? `OR EXISTS (SELECT 1 ${participants} AND lower(p.entity_id) IN target)` : ""}
  )` : "";
  return sqlite.prepare<MemoryRow>(`
    WITH stale AS (SELECT value FROM json_each(?)), target AS (SELECT value FROM json_each(?))
    SELECT f.id, ${chapter} AS chapterNumber, f.subject, f.predicate, f.object,
           ${subjectId} AS subjectEntryId, ${objectId} AS objectEntryId,
           ${kind === "event" ? "f.status" : "'applied'"} AS status, f.evidence_text AS evidenceText,
           ${participants ? `(SELECT json_group_array(json_array(p.role, p.entity_id)) ${participants})` : "NULL"} AS participants
    FROM (SELECT ? AS cutoff) CROSS JOIN ${table} f
    ${linkSource ? "LEFT JOIN narrative_event src ON f.source_type = 'event' AND src.id = f.source_id AND src.book_id = f.book_id" : ""}
    WHERE f.book_id = ? AND f.${ORDINARY_MEMORY_SQL} AND ${chapter} BETWEEN 1 AND cutoff
      AND ${replay.sql} ${validSource} ${candidates}
    ORDER BY chapterNumber ASC, f.created_at ASC, f.rowid ASC
  `).all(JSON.stringify(input.staleChapters ?? []), JSON.stringify(targetKeys), maxChapter, input.bookId, ...replay.params);
}

/** 一条事件可关联两个地点；同一地点命中多次也只记一条。显式条目优先于可重建的参与者索引。 */
function resolveRowLocations(row: MemoryRow, index: LocationIndex): Set<string> {
  const result = new Set<string>();
  const participants: [string, string][] = row.participants ? JSON.parse(row.participants) : [];
  function addSide(role: string, text: string, entryId: string | null) {
    const actors = participants.filter(([side]) => side === role);
    if (!entryId && actors.length) {
      for (const [, entityId] of actors) {
        const match = index.idToLocationId.get(entityId);
        if (match) result.add(match);
      }
    } else {
      const match = index.resolve(text, entryId);
      if (match) result.add(match);
    }
  }
  addSide("agent", row.subject, row.subjectEntryId);
  addSide("patient", row.object, row.objectEntryId);
  return result;
}

/** 纯只读地点记忆投影：地图右侧检查器与 chapter.preflight 共用同一实现。 */
export function buildLocationMemoryProjection(input: LocationMemoryInput): readonly LocationMemoryProjection[] {
  const targetLocations = input.locationId
    ? input.map.locations.filter((loc) => loc.id === input.locationId)
    : input.map.locations;
  if (targetLocations.length === 0) return [];

  const tables = new Set(input.storage.sqlite.prepare<{ name: string }>(`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
      'story_jingwei_entry', 'narrative_entity', 'narrative_event_participant', 'narrative_event', 'narrative_fact'
    )
  `).all().map((table) => table.name));
  const index = readLocationIndex(input, tables);
  const maxChapter = input.asOfChapter ?? Number.MAX_SAFE_INTEGER;
  const stale = new Set(input.staleChapters);
  const targetKeys = input.locationId
    ? [...index.aliasToLocationId, ...index.idToLocationId]
        .filter(([, id]) => id === input.locationId).map(([key]) => key.toLowerCase())
    : [];
  const byLocation = new Map<string, Map<number, LocationMemoryItem[]>>();
  function append(locationId: string, chapter: number, item: LocationMemoryItem) {
    if (input.locationId && input.locationId !== locationId) return;
    const chapters = byLocation.get(locationId) ?? new Map<number, LocationMemoryItem[]>();
    const items = chapters.get(chapter) ?? [];
    items.push(item);
    chapters.set(chapter, items);
    byLocation.set(locationId, chapters);
  }

  for (const kind of ["event", "fact"] as const) {
    for (const row of readMemoryRows(input, tables, kind, maxChapter, targetKeys)) {
      for (const locationId of resolveRowLocations(row, index)) {
        append(locationId, row.chapterNumber, {
          id: row.id,
          kind,
          summary: kind === "event" ? `${row.subject}${row.predicate}${row.object}`
            : `${row.subject} · ${row.predicate}：${row.object}`,
          status: row.status,
          ...(row.evidenceText?.trim() ? { evidenceText: row.evidenceText.trim() } : {}),
        });
      }
    }
  }

  // 单地点请求也必须先看完整地图的同章手标，避免旧派生锚点在另一处复活。
  const pins = new Map<string, CharacterLocationPin>();
  for (const pin of input.map.characterPins) {
    if (pin.chapterNumber > maxChapter || (pin.source !== "author" && stale.has(pin.chapterNumber))) continue;
    const key = `${pin.characterName}\0${pin.chapterNumber}`;
    const previous = pins.get(key);
    if (!previous || (previous.source !== "author" && pin.source === "author")) pins.set(key, pin);
  }
  for (const pin of pins.values()) {
    const locationName = index.nameById.get(pin.locationId);
    if (!locationName) continue;
    append(pin.locationId, pin.chapterNumber, {
      id: pin.id,
      kind: "pin",
      summary: `${pin.characterName}位于「${locationName}」`,
      status: pin.source === "author" ? "author" : "derived",
      ...(pin.note ? { evidenceText: pin.note } : {}),
    });
  }

  const results: LocationMemoryProjection[] = [];
  for (const loc of targetLocations) {
    const byChapter = byLocation.get(loc.id);
    if (!byChapter && !input.locationId) continue;
    const chapters = [...(byChapter ?? [])]
      .sort(([a], [b]) => a - b)
      .map(([chapterNumber, items]) => ({ chapterNumber, items }));
    const openChanges: string[] = [];
    let applied: { chapter: number; summary: string } | undefined;
    let pin: { chapter: number; summary: string } | undefined;
    for (const { chapterNumber: chapter, items } of chapters) {
      for (const item of items) {
        if (item.status === "pending") {
          openChanges.push(`第${chapter}章待确认：${item.summary}`);
        } else if (item.status === "author" && stale.has(chapter)) {
          openChanges.push(`第${chapter}章待重结算，已保留作者手标，请核对：${item.summary}`);
        } else if (item.kind === "pin") {
          pin = { chapter, summary: item.summary };
        } else {
          applied = { chapter, summary: item.summary };
        }
      }
    }
    // 锚点仅在没有已生效的地点变迁时补充出场信息；待确认事件从不兜底。
    const confirmed = applied ?? pin;
    results.push({
      locationId: loc.id,
      locationName: index.nameById.get(loc.id)!,
      lastSeenChapter: chapters.at(-1)?.chapterNumber ?? null,
      lastConfirmedChapter: confirmed?.chapter ?? null,
      latestStateSummary: confirmed ? `第${confirmed.chapter}章：${confirmed.summary}` : null,
      openChanges,
      chapters,
    });
  }
  return results;
}
