import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import { createNarrativeEvent } from "../narrative-memory/events.js";
import { createWritingResourceService, applyNarrativeEventsForChapterResult } from "./service.js";

const tempDirs: string[] = [];

async function createStorage(): Promise<StorageDatabase> {
  const dir = join(tmpdir(), `novelfork-writing-resource-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  return storage;
}

async function createBookDir(): Promise<string> {
  const dir = join(tmpdir(), `novelfork-book-${crypto.randomUUID()}`);
  await mkdir(join(dir, "chapters"), { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("writing resource hybrid service", () => {
  it("creates accepted chapters on disk and preserves chapter lookup", async () => {
    const storage = await createStorage();
    const bookDir = await createBookDir();
    try {
      const service = createWritingResourceService({ storage, resolveBookDir: () => bookDir, now: () => 1_700_000_000_000 });

      const created = await service.create("book-1", {
        type: "chapter",
        status: "accepted",
        title: "第一章",
        content: "这是正式章节正文。",
      });

      expect(created.id).toBe("chapter:1");
      expect(created.chapterNumber).toBe(1);
      expect(created.status).toBe("accepted");
      await expect(readFile(join(bookDir, "chapters", "卷01", "0001_第一章.md"), "utf-8")).resolves.toBe("这是正式章节正文。");
      await expect(service.getById("book-1", "chapter:1")).resolves.toEqual(expect.objectContaining({ title: "第一章", content: "这是正式章节正文。", chapterNumber: 1 }));
      await expect(service.findAcceptedChapter("book-1", 1)).resolves.toEqual(expect.objectContaining({ id: "chapter:1", status: "accepted" }));
    } finally {
      storage.close();
    }
  });

  it("records accepted chapter word deltas in writing_log by book", async () => {
    const storage = await createStorage();
    const bookDir = await createBookDir();
    try {
      const timestamp = 1_700_000_000_000;
      storage.sqlite.prepare(
        "INSERT INTO book (id, name, jingwei_mode, current_chapter, created_at, updated_at) VALUES (?, ?, 'static', 0, ?, ?)",
      ).run("book-1", "测试书籍", timestamp, timestamp);
      const service = createWritingResourceService({ storage, resolveBookDir: () => bookDir, now: () => timestamp });
      const created = await service.create("book-1", {
        type: "chapter",
        status: "accepted",
        title: "第一章",
        content: "字".repeat(2000),
      });
      await service.update("book-1", created.id, { content: "字".repeat(2500) });

      const date = new Date(timestamp).toISOString().slice(0, 10);
      const bookRow = storage.sqlite.prepare<{ total_words: number }>(
        "SELECT COALESCE(SUM(word_count), 0) AS total_words FROM writing_log WHERE book_id = ? AND date = ?",
      ).get("book-1", date);
      const otherBookRow = storage.sqlite.prepare<{ total_words: number }>(
        "SELECT COALESCE(SUM(word_count), 0) AS total_words FROM writing_log WHERE book_id = ? AND date = ?",
      ).get("book-2", date);

      expect(bookRow?.total_words).toBe(2500);
      expect(otherBookRow?.total_words).toBe(0);
    } finally {
      storage.close();
    }
  });

  it("stores chapters in the database when no file-system resolver is configured", async () => {
    const storage = await createStorage();
    try {
      const service = createWritingResourceService({ storage, now: () => 1_700_000_000_000 });
      const created = await service.create("book-1", {
        type: "chapter",
        status: "accepted",
        title: "第一章",
        content: "数据库中的章节正文。",
      });

      expect(created).toEqual(expect.objectContaining({ bookId: "book-1", type: "chapter", status: "accepted" }));
      await expect(service.list("book-1")).resolves.toEqual([
        expect.objectContaining({ id: created.id, title: "第一章" }),
      ]);
    } finally {
      storage.close();
    }
  });

  it("updates and soft-deletes accepted chapters on disk", async () => {
    const storage = await createStorage();
    const bookDir = await createBookDir();
    try {
      const service = createWritingResourceService({ storage, resolveBookDir: () => bookDir, now: () => 1_700_000_000_000 });
      const created = await service.create("book-1", {
        type: "chapter",
        status: "accepted",
        title: "第二章",
        content: "初始正文。",
      });

      const updated = await service.update("book-1", created.id, { title: "第二章修订", content: "修订正文。" });
      expect(updated).toEqual(expect.objectContaining({ title: "第二章修订", content: "修订正文。" }));
      await expect(readFile(join(bookDir, "chapters", "卷01", "0001_第二章修订.md"), "utf-8")).resolves.toBe("修订正文。");

      const deleted = await service.softDelete("book-1", created.id);
      expect(deleted).toEqual(expect.objectContaining({ id: created.id }));
      await expect(service.findAcceptedChapter("book-1", 1)).resolves.toBeNull();
    } finally {
      storage.close();
    }
  });
});


describe("writing resource chapter-result narrative events", () => {
  it("persists chapter result narrativeEvents and applies low-risk events", async () => {
    const storage = await createStorage();
    try {
      const event = createNarrativeEvent({
        bookId: "book-1",
        chapterNumber: 12,
        eventType: "location_changed",
        subject: "韩立",
        predicate: "抵达",
        object: "药园",
        evidenceText: "韩立抵达药园。",
        confidence: 0.9,
        layer: "dynamic",
        source: "settle",
      });

      const result = await applyNarrativeEventsForChapterResult(storage, "book-1", { narrativeEvents: [event] });

      expect(result?.appliedEventIds).toEqual([event.id]);
      const factRows = storage.sqlite.prepare<{ count: number }>("SELECT COUNT(*) AS count FROM narrative_fact WHERE subject = ? AND object = ?").get("韩立", "药园");
      expect(factRows?.count).toBe(1);
    } finally {
      storage.close();
    }
  });

  // 产品决策：AI 写入直接生效，高风险 canon/世界设定只如实标 riskLevel=high，不再扣成待审。
  it("applies high-risk canon/world narrativeEvents directly while keeping the high risk tag", async () => {
    const storage = await createStorage();
    try {
      const event = createNarrativeEvent({
        bookId: "book-1",
        chapterNumber: 12,
        eventType: "world_fact_introduced",
        subject: "小瓶",
        predicate: "能够",
        object: "催熟药草",
        evidenceText: "药草一夜成熟。",
        confidence: 0.95,
        layer: "canon",
        source: "settle",
      });

      const result = await applyNarrativeEventsForChapterResult(storage, "book-1", { narrativeEvents: [event] });

      expect(result?.pendingEventIds).toEqual([]);
      expect(result?.appliedEventIds).toEqual([event.id]);
      const factRows = storage.sqlite.prepare<{ count: number }>("SELECT COUNT(*) AS count FROM narrative_fact").get();
      expect(factRows?.count).toBe(1);
      const eventRow = storage.sqlite.prepare<{ status: string; riskLevel: string }>("SELECT status, risk_level AS riskLevel FROM narrative_event WHERE id = ?").get(event.id);
      expect(eventRow).toEqual({ status: "applied", riskLevel: "high" });
    } finally {
      storage.close();
    }
  });

  it("ignores absent or invalid narrativeEvents", async () => {
    const storage = await createStorage();
    try {
      await expect(applyNarrativeEventsForChapterResult(storage, "book-1", {})).resolves.toBeUndefined();
      await expect(applyNarrativeEventsForChapterResult(storage, "book-1", { narrativeEvents: "bad" })).resolves.toBeUndefined();
    } finally {
      storage.close();
    }
  });

  it("does not reduce a partial batch when event persistence fails", async () => {
    const storage = await createStorage();
    try {
      const first = createNarrativeEvent({
        bookId: "book-1",
        chapterNumber: 12,
        eventType: "location_changed",
        subject: "韩立",
        predicate: "抵达",
        object: "药园",
        evidenceText: "韩立抵达药园。",
        confidence: 0.9,
        layer: "dynamic",
        source: "settle",
      });
      const duplicate = { ...first, subject: "南宫婉" };

      await expect(applyNarrativeEventsForChapterResult(storage, "book-1", { narrativeEvents: [first, duplicate] })).rejects.toThrow();
      const eventRows = storage.sqlite.prepare<{ count: number }>("SELECT COUNT(*) AS count FROM narrative_event").get();
      const factRows = storage.sqlite.prepare<{ count: number }>("SELECT COUNT(*) AS count FROM narrative_fact").get();
      expect(eventRows?.count).toBe(0);
      expect(factRows?.count).toBe(0);
    } finally {
      storage.close();
    }
  });
});
