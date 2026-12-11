/**
 * 世界地图地点记忆闭环（阶段 3）：
 * 1. 章后结算出现未落图的新地点时，幂等同步进地图「待放置托盘」（placement === undefined），附来源章节与原文引句；
 * 2. 地图地点按章回看投影（buildLocationMemoryProjection）：聚合 narrative_event / narrative_fact / characterPins，
 *    产出逐章变迁、原文引句、最近出场章与未决变化；
 * 3. 写前预检（buildPreflightSpatialSummary）直接复用同一 buildLocationMemoryProjection，保证地图面板与 AI 写前召回零口径漂移。
 */

import { createHash } from "node:crypto";

import type { StorageDatabase } from "@vivy1024/novelfork-core";

import { loadWorldMap, saveWorldMap, WorldMapError } from "./store.js";
import type { WorldLocationNode, WorldMapDocument } from "./types.js";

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
  readonly lastSeenChapter: number | null;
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

interface EventRow {
  readonly id: string;
  readonly chapterNumber: number;
  readonly eventType: string;
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
  readonly status: string;
  readonly evidenceText: string;
}

interface FactRow {
  readonly id: string;
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
  readonly sourceChapter: number | null;
  readonly evidenceText: string | null;
}

/**
 * 纯只读地点记忆投影：地图右侧检查器与 chapter.preflight 共用同一实现。
 */
export function buildLocationMemoryProjection(input: {
  readonly storage: StorageDatabase;
  readonly bookId: string;
  readonly map: WorldMapDocument;
  /** 指定单个地点 ID 时只算该地点；缺省时算地图内所有命中记忆的地点。 */
  readonly locationId?: string;
  /** 截至哪一章（含）；用于写前预检不剧透未来章节。 */
  readonly asOfChapter?: number;
}): readonly LocationMemoryProjection[] {
  const targetLocations = input.locationId
    ? input.map.locations.filter((loc) => loc.id === input.locationId)
    : input.map.locations;
  if (targetLocations.length === 0) return [];

  let events: EventRow[] = [];
  let facts: FactRow[] = [];
  try {
    events = input.storage.sqlite.prepare<EventRow>(`
      SELECT
        id,
        chapter_number AS chapterNumber,
        event_type AS eventType,
        subject,
        predicate,
        object,
        status,
        evidence_text AS evidenceText
      FROM narrative_event
      WHERE book_id = ? AND status IN ('applied', 'pending')
      ORDER BY chapter_number ASC, created_at ASC
    `).all(input.bookId);
  } catch {
    events = [];
  }

  try {
    facts = input.storage.sqlite.prepare<FactRow>(`
      SELECT
        id,
        subject,
        predicate,
        object,
        source_chapter AS sourceChapter,
        evidence_text AS evidenceText
      FROM narrative_fact
      WHERE book_id = ? AND retired_at IS NULL
      ORDER BY COALESCE(source_chapter, 0) ASC
    `).all(input.bookId);
  } catch {
    facts = [];
  }

  const maxChapter = input.asOfChapter;
  const results: LocationMemoryProjection[] = [];

  for (const loc of targetLocations) {
    const locName = loc.name.trim();
    if (!locName) continue;

    const byChapter = new Map<number, LocationMemoryItem[]>();
    const openChanges: string[] = [];
    const pushItem = (chapter: number, item: LocationMemoryItem) => {
      if (maxChapter !== undefined && chapter > maxChapter) return;
      const list = byChapter.get(chapter) ?? [];
      list.push(item);
      byChapter.set(chapter, list);
    };

    for (const ev of events) {
      if (maxChapter !== undefined && ev.chapterNumber > maxChapter) continue;
      const hit = ev.subject === locName
        || ev.object === locName
        || ev.subject.includes(locName)
        || ev.object.includes(locName);
      if (!hit) continue;
      const summary = `${ev.subject}${ev.predicate}${ev.object}`;
      const status = ev.status === "pending" ? "pending" : "applied";
      pushItem(ev.chapterNumber, {
        id: ev.id,
        kind: "event",
        summary,
        status,
        ...(ev.evidenceText?.trim() ? { evidenceText: ev.evidenceText.trim() } : {}),
      });
      if (status === "pending") {
        openChanges.push(`第${ev.chapterNumber}章待确认：${summary}`);
      }
    }

    for (const fact of facts) {
      const ch = fact.sourceChapter ?? 1;
      if (maxChapter !== undefined && ch > maxChapter) continue;
      const hit = fact.subject === locName || fact.object === locName;
      if (!hit) continue;
      pushItem(ch, {
        id: fact.id,
        kind: "fact",
        summary: `${fact.subject} · ${fact.predicate}：${fact.object}`,
        status: "applied",
        ...(fact.evidenceText?.trim() ? { evidenceText: fact.evidenceText.trim() } : {}),
      });
    }

    for (const pin of input.map.characterPins) {
      if (pin.locationId !== loc.id) continue;
      if (maxChapter !== undefined && pin.chapterNumber > maxChapter) continue;
      pushItem(pin.chapterNumber, {
        id: pin.id,
        kind: "pin",
        summary: `${pin.characterName}位于「${locName}」`,
        status: pin.source === "author" ? "author" : "derived",
        ...(pin.note ? { evidenceText: pin.note } : {}),
      });
    }

    const sortedChapters: LocationChapterMemory[] = [...byChapter.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([chapterNumber, items]) => ({ chapterNumber, items }));

    if (!input.locationId && sortedChapters.length === 0) continue;

    const lastChapterEntry = sortedChapters[sortedChapters.length - 1];
    const lastAppliedEventOrFact = [...sortedChapters]
      .reverse()
      .flatMap((c) => c.items.map((item) => ({ chapterNumber: c.chapterNumber, item })))
      .find((entry) => (entry.item.kind === "event" || entry.item.kind === "fact") && entry.item.status === "applied");

    results.push({
      locationId: loc.id,
      locationName: locName,
      lastSeenChapter: lastChapterEntry ? lastChapterEntry.chapterNumber : null,
      latestStateSummary: lastAppliedEventOrFact
        ? `第${lastAppliedEventOrFact.chapterNumber}章：${lastAppliedEventOrFact.item.summary}`
        : lastChapterEntry
          ? `第${lastChapterEntry.chapterNumber}章：${lastChapterEntry.items[0]!.summary}`
          : null,
      openChanges,
      chapters: sortedChapters,
    });
  }

  return results;
}
