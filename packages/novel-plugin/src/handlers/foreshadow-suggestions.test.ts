/**
 * 章后结算的伏笔建议：伏笔的埋设与回收由作者决定（作者原话：「伏笔得让作者埋，agent 可以给出建议，询问」）。
 * - 未登记的新埋伏笔、伏笔回收：不入库、不丢弃，作为 suggestedForeshadows 随结果返回，summary 提示 AskUserQuestion；
 * - 已登记伏笔的推进 / 触发：事实记录，照常生效；
 * - 收敛期（≥75%）同一条建议路径，只多一句收敛期提醒。
 */
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { settleConfirmedChapter } from "./chapter-settlement-service.js";
import { formatForeshadowSuggestionPrompt } from "./foreshadow-suggestions.js";
import { softDeleteLedgerEntry, upsertLedgerEntry } from "./jingwei-ledger-store.js";

const tempDirs: string[] = [];

async function createStorage(): Promise<StorageDatabase> {
  const dir = join(tmpdir(), `novelfork-foreshadow-suggest-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  await createBookRepository(storage).create({
    id: "book-1",
    name: "测试书",
    jingweiMode: "dynamic",
    currentChapter: 20,
    createdAt: new Date("2026-06-22T00:00:00.000Z"),
    updatedAt: new Date("2026-06-22T00:00:00.000Z"),
  });
  return storage;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const plantedContent = "他发现瓶中绿液能催熟药草。";

function settlePlanted(storage: StorageDatabase, subject = "小瓶", content = plantedContent, options: { chapterNumber?: number; targetChapters?: number } = {}) {
  return settleConfirmedChapter({ bookId: "book-1", chapterNumber: options.chapterNumber ?? 3, content }, {
    storage,
    ...(options.targetChapters ? { targetChapters: options.targetChapters } : {}),
    llmExtractor: async () => [{
      eventType: "hook_planted",
      subject,
      predicate: "埋设",
      object: "瓶中绿液能催熟药草",
      evidenceText: content,
      confidence: 0.9,
      source: "settle",
    }],
  });
}

function foreshadowCount(storage: StorageDatabase): number {
  return storage.sqlite.prepare<{ n: number }>(
    "SELECT COUNT(*) AS n FROM story_jingwei_entry WHERE book_id = 'book-1' AND category = 'foreshadowing' AND deleted_at IS NULL",
  ).get()!.n;
}

function hookEventCount(storage: StorageDatabase, eventType: string): number {
  return storage.sqlite.prepare<{ n: number }>(
    "SELECT COUNT(*) AS n FROM narrative_event WHERE book_id = 'book-1' AND event_type = ?",
  ).get(eventType)!.n;
}

describe("章后结算的伏笔建议", () => {
  it("未登记的新埋伏笔只作为建议返回：不建经纬条目、不记事件，带章号与正文依据", async () => {
    const storage = await createStorage();
    try {
      const result = await settlePlanted(storage);
      expect(result.status).toBe("completed");
      expect(result.suggestedForeshadows).toEqual([
        expect.objectContaining({ kind: "plant", name: "小瓶", chapterNumber: 3, evidenceText: plantedContent }),
      ]);
      expect(foreshadowCount(storage)).toBe(0);
      expect(hookEventCount(storage, "hook_planted")).toBe(0);
      expect(formatForeshadowSuggestionPrompt(result.suggestedForeshadows)).toContain("AskUserQuestion");
    } finally {
      storage.close();
    }
  });

  it("作者已登记的伏笔：正文里埋下它照常记事件，不再建议", async () => {
    const storage = await createStorage();
    try {
      upsertLedgerEntry(storage, {
        bookId: "book-1",
        category: "foreshadowing",
        title: "小瓶（掌天瓶）",
        contentMd: "瓶中绿液",
        fields: { status: "已埋设" },
      });
      const result = await settlePlanted(storage);
      expect(result.suggestedForeshadows).toBeUndefined();
      expect(hookEventCount(storage, "hook_planted")).toBe(1);
      expect(foreshadowCount(storage)).toBe(1);
    } finally {
      storage.close();
    }
  });

  it("作者删掉过的同名伏笔：不再建议，也不记事件", async () => {
    const storage = await createStorage();
    try {
      const entry = upsertLedgerEntry(storage, {
        bookId: "book-1",
        category: "foreshadowing",
        title: "墨大夫的药方",
        contentMd: "药方",
        fields: { status: "已埋设" },
      });
      softDeleteLedgerEntry(storage, "book-1", entry.id);
      const result = await settlePlanted(storage, "墨大夫的药方", "墨大夫又翻出那张药方。");
      expect(result.suggestedForeshadows).toBeUndefined();
      expect(hookEventCount(storage, "hook_planted")).toBe(0);
    } finally {
      storage.close();
    }
  });

  it("伏笔回收也交作者决定；推进照常生效并挂回条目", async () => {
    const storage = await createStorage();
    try {
      const entry = upsertLedgerEntry(storage, {
        bookId: "book-1",
        category: "foreshadowing",
        title: "铃身刻字",
        contentMd: "铃身内侧刻着一个林舟不认识的字",
        fields: { status: "已埋设", plantedChapter: 1 },
      });
      const content = "铃身内侧的刻字又亮了一下，原来是师父的名字。";
      const result = await settleConfirmedChapter({ bookId: "book-1", chapterNumber: 4, content }, {
        storage,
        llmExtractor: async () => [
          { eventType: "hook_progressed", subject: "铃身刻字", predicate: "再次显现", object: "刻字发光", evidenceText: "铃身内侧的刻字又亮了一下", confidence: 0.9, source: "settle" },
          { eventType: "hook_resolved", subject: "铃身刻字", predicate: "揭晓", object: "是师父的名字", evidenceText: "原来是师父的名字", confidence: 0.9, source: "settle" },
        ],
      });
      expect(result.status).toBe("completed");
      expect(result.suggestedForeshadows).toEqual([
        expect.objectContaining({ kind: "payoff", name: "铃身刻字", entryId: entry.id, chapterNumber: 4 }),
      ]);
      expect(hookEventCount(storage, "hook_resolved")).toBe(0);
      const progressed = storage.sqlite.prepare<{ status: string; subjectEntryId: string | null }>(
        "SELECT status, subject_entry_id AS subjectEntryId FROM narrative_event WHERE event_type = 'hook_progressed' LIMIT 1",
      ).get();
      expect(progressed).toEqual({ status: "applied", subjectEntryId: entry.id });
    } finally {
      storage.close();
    }
  });

  it("收敛期（≥75%）新埋伏笔走同一条建议路径，不丢弃，只多一句收敛期提醒", async () => {
    const storage = await createStorage();
    try {
      const result = await settlePlanted(storage, "神秘石符", "他在床底暗格里摸到一枚神秘石符。", { chapterNumber: 80, targetChapters: 100 });
      expect(result.status).toBe("completed");
      expect(result.convergencePhase).toBe(true);
      expect(result.suggestedForeshadows).toEqual([expect.objectContaining({ kind: "plant", name: "神秘石符" })]);
      expect(result.warnings.some((warning) => warning.includes("收敛期提醒"))).toBe(true);
      expect(formatForeshadowSuggestionPrompt(result.suggestedForeshadows, { convergence: result.convergencePhase })).toContain("收敛期");
    } finally {
      storage.close();
    }
  });
});
