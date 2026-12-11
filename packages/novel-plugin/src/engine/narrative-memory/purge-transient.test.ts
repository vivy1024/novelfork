/**
 * purge-transient 与回收站恢复的对称可逆性（P1 修复）。
 *
 * 旧实现：清理时把派生 narrative_fact 直接物理删除，而恢复事件只搬回 narrative_event 行，
 * 「清理 → 撤销」之后事实账本永久缺一角。修复后：
 * - 清理：删除派生事实前把整行逐列快照进回收站行的 derived_facts_json；
 * - 恢复：按快照无损写回，冲突（同 id 已存在 / 槽位已被新 open 事实占据）跳过并计数；
 * - 回收站行过期物理清除时快照随之销毁，不留第二份永久数据。
 */
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { purgeTransientNoise } from "./purge-transient.js";
import {
  ensureNarrativeMemorySchema,
  insertNarrativeEvent,
  pruneNarrativeEventTrash,
  restoreTrashedNarrativeEvents,
  trashPendingNarrativeEvents,
} from "./storage.js";
import { upsertNarrativeFact } from "./facts.js";

const BOOK = "book-1";
let storage: StorageDatabase;
let tempDir: string;

beforeEach(async () => {
  tempDir = join(tmpdir(), `novelfork-purge-transient-${crypto.randomUUID()}`);
  await mkdir(tempDir, { recursive: true });
  storage = createStorageDatabase({ databasePath: join(tempDir, "novelfork.db") });
  ensureNarrativeMemorySchema(storage);
});

afterEach(async () => {
  storage.close();
  await rm(tempDir, { recursive: true, force: true });
});

const NOW = "2026-12-01T00:00:00.000Z";

function insertNoiseEvent(id: string, chapterNumber: number, input: { tier?: "transient" } = {}): void {
  insertNarrativeEvent(storage, {
    id,
    bookId: BOOK,
    chapterNumber,
    eventType: "character_state_changed",
    subject: "王建军",
    predicate: "情绪",
    object: "震骇僵住",
    evidenceText: "证据",
    confidence: 0.9,
    source: "settle",
    status: "applied",
    riskLevel: "low",
    ...(input.tier ? { tier: input.tier } : {}),
    createdAt: NOW,
  });
}

function insertDerivedFact(id: string, eventId: string, chapterNumber: number, object = "震骇僵住"): void {
  upsertNarrativeFact(storage, {
    id,
    bookId: BOOK,
    subject: "王建军",
    predicate: "情绪",
    object,
    category: "character_state",
    layer: "dynamic",
    confidence: 0.9,
    sourceType: "event",
    sourceId: eventId,
    sourceChapter: chapterNumber,
    evidenceText: "证据",
    validFromChapter: chapterNumber,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function factRow(id: string): Record<string, unknown> | undefined {
  return storage.sqlite.prepare<Record<string, unknown>>(`SELECT * FROM narrative_fact WHERE id = ?`).get(id);
}

describe("purge-transient → 回收站恢复的对称可逆性", () => {
  it("清理后恢复：事件与派生事实均完整无损写回", () => {
    insertNoiseEvent("e-noise", 2);
    insertDerivedFact("f-noise", "e-noise", 2);
    const before = factRow("f-noise");
    expect(before).toBeDefined();

    const purged = purgeTransientNoise(storage, { bookId: BOOK, fromChapter: 1, toChapter: 5, now: () => new Date(NOW) });
    expect(purged.events).toBe(1);
    expect(purged.facts).toBe(1);
    expect(factRow("f-noise")).toBeUndefined();
    expect(storage.sqlite.prepare(`SELECT id FROM narrative_event WHERE id = 'e-noise'`).get()).toBeUndefined();
    // 回收站行带上了事实快照。
    const trashRow = storage.sqlite.prepare<{ derivedFactsJson: string | null }>(
      `SELECT derived_facts_json AS derivedFactsJson FROM narrative_event_trash WHERE id = 'e-noise'`,
    ).get();
    expect(trashRow?.derivedFactsJson).toBeTruthy();
    expect(JSON.parse(trashRow!.derivedFactsJson!)).toHaveLength(1);

    const restored = restoreTrashedNarrativeEvents(storage, { bookId: BOOK, eventIds: ["e-noise"] });
    expect(restored.restored).toEqual(["e-noise"]);
    expect(restored.factsRestored).toBe(1);
    expect(restored.factsSkipped).toBe(0);

    expect(storage.sqlite.prepare(`SELECT id FROM narrative_event WHERE id = 'e-noise'`).get()).toBeDefined();
    const after = factRow("f-noise");
    expect(after, "恢复后的事实行必须与清理前逐列一致").toEqual(before);
  });

  it("槽位已被清理期间的新 open 事实占据时，跳过冲突快照而不是制造一槽两开", () => {
    insertNoiseEvent("e-noise", 2);
    insertDerivedFact("f-noise", "e-noise", 2);
    purgeTransientNoise(storage, { bookId: BOOK, fromChapter: 1, toChapter: 5, now: () => new Date(NOW) });

    // 清理之后、撤销之前：同一槽位被新事实（例如重新结算或作者手工录入）占据。
    upsertNarrativeFact(storage, {
      id: "f-newer",
      bookId: BOOK,
      subject: "王建军",
      predicate: "情绪",
      object: "已平复",
      category: "character_state",
      layer: "dynamic",
      confidence: 0.95,
      sourceType: "manual",
      sourceChapter: 3,
      validFromChapter: 3,
      createdAt: NOW,
      updatedAt: NOW,
    });

    const restored = restoreTrashedNarrativeEvents(storage, { bookId: BOOK, eventIds: ["e-noise"] });
    expect(restored.restored).toEqual(["e-noise"]);
    expect(restored.factsRestored).toBe(0);
    expect(restored.factsSkipped).toBe(1);
    // 事件恢复，但事实不复活：占据槽位的现行事实保持不动，也没有一槽两开。
    expect(factRow("f-noise")).toBeUndefined();
    expect(factRow("f-newer")?.valid_until_chapter ?? null).toBeNull();
    const openInSlot = storage.sqlite.prepare<{ count: number }>(`
      SELECT COUNT(*) AS count FROM narrative_fact f
      WHERE f.book_id = ? AND f.valid_until_chapter IS NULL
        AND f.slot_key = (SELECT slot_key FROM narrative_fact WHERE id = 'f-newer')
    `).get(BOOK);
    expect(openInSlot?.count).toBe(1);
  });

  it("同 id 事实在清理期间已被重建时，不覆盖现存行", () => {
    insertNoiseEvent("e-noise", 2);
    insertDerivedFact("f-noise", "e-noise", 2);
    purgeTransientNoise(storage, { bookId: BOOK, fromChapter: 1, toChapter: 5, now: () => new Date(NOW) });

    // 同 id 事实被另一条路径重建（例如重结算幂等写回），内容不同。
    upsertNarrativeFact(storage, {
      id: "f-noise",
      bookId: BOOK,
      subject: "王建军",
      predicate: "情绪",
      object: "愤怒",
      category: "character_state",
      layer: "dynamic",
      confidence: 0.8,
      sourceType: "event",
      sourceId: "e-other",
      sourceChapter: 4,
      validFromChapter: 4,
      createdAt: NOW,
      updatedAt: NOW,
    });

    const restored = restoreTrashedNarrativeEvents(storage, { bookId: BOOK, eventIds: ["e-noise"] });
    expect(restored.factsRestored).toBe(0);
    expect(restored.factsSkipped).toBe(1);
    expect(factRow("f-noise")?.object).toBe("愤怒");
  });

  it("没有派生事实的噪声事件恢复时 facts 计数为 0，回收站行照常清空", () => {
    insertNoiseEvent("e-bare", 1, { tier: "transient" });
    purgeTransientNoise(storage, { bookId: BOOK, fromChapter: 1, toChapter: 5, now: () => new Date(NOW) });

    const restored = restoreTrashedNarrativeEvents(storage, { bookId: BOOK, eventIds: ["e-bare"] });
    expect(restored.restored).toEqual(["e-bare"]);
    expect(restored.factsRestored).toBe(0);
    expect(restored.factsSkipped).toBe(0);
    expect(storage.sqlite.prepare(`SELECT id FROM narrative_event_trash WHERE id = 'e-bare'`).get()).toBeUndefined();
  });

  it("回收站行过期物理清除时，事实快照随之销毁", () => {
    insertNoiseEvent("e-old", 1);
    insertDerivedFact("f-old", "e-old", 1);
    purgeTransientNoise(storage, { bookId: BOOK, fromChapter: 1, toChapter: 5, now: () => new Date("2026-01-01T00:00:00.000Z") });
    expect(storage.sqlite.prepare(`SELECT COUNT(*) AS c FROM narrative_event_trash`).get() as { c: number }).toMatchObject({ c: 1 });

    // 31 天后：过期行连同快照一起消失，事件与事实都不再可恢复。
    const removed = pruneNarrativeEventTrash(storage, "2026-02-15T00:00:00.000Z");
    expect(removed).toBe(1);
    const restored = restoreTrashedNarrativeEvents(storage, { bookId: BOOK, eventIds: ["e-old"] });
    expect(restored.missing).toEqual(["e-old"]);
    expect(factRow("f-old")).toBeUndefined();
  });

  it("普通丢弃（非 purge 路径，无快照）恢复行为不变：事件搬回、不涉及事实", () => {
    insertNoiseEvent("e-pending", 3);
    storage.sqlite.prepare(`UPDATE narrative_event SET status = 'pending' WHERE id = 'e-pending'`).run();
    insertDerivedFact("f-unrelated", "e-other", 3, "平静");

    trashPendingNarrativeEvents(storage, { bookId: BOOK, eventIds: ["e-pending"], reason: "测试丢弃", now: NOW });
    const restored = restoreTrashedNarrativeEvents(storage, { bookId: BOOK, eventIds: ["e-pending"] });
    expect(restored.restored).toEqual(["e-pending"]);
    expect(restored.factsRestored).toBe(0);
    expect(restored.factsSkipped).toBe(0);
    // 无关事实完全不受影响。
    expect(factRow("f-unrelated")).toBeDefined();
  });

  it("dryRun 不写快照、不动任何行", () => {
    insertNoiseEvent("e-noise", 2);
    insertDerivedFact("f-noise", "e-noise", 2);
    const dry = purgeTransientNoise(storage, { bookId: BOOK, fromChapter: 1, toChapter: 5, dryRun: true });
    expect(dry.events).toBe(1);
    expect(dry.facts).toBe(1);
    expect(factRow("f-noise")).toBeDefined();
    expect(storage.sqlite.prepare(`SELECT id FROM narrative_event WHERE id = 'e-noise'`).get()).toBeDefined();
    expect(storage.sqlite.prepare(`SELECT COUNT(*) AS c FROM narrative_event_trash`).get() as { c: number }).toMatchObject({ c: 0 });
  });
});
