/**
 * write-recall（write.preflight 与 pipeline.write 共用召回口径）测试（批次 2 新增）：
 * 核心锁定 persistRetrievalLog 透传——pipeline.write 的回退装配显式传 false，
 * 不能把「补上下文缺口」写成一条新的检索日志，也不能二次推动休眠伏笔轮转。
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import { ensureNarrativeMemorySchema } from "../engine/narrative-memory/storage.js";
import { ensureJingweiLedgerSchema } from "./jingwei-ledger-store.js";
import { buildWriteChapterRecall } from "./write-recall.js";

const tempDirs: string[] = [];

async function createFixture(bookExtra: Record<string, unknown> = {}): Promise<{ storage: StorageDatabase; bookRoot: string }> {
  const dir = await mkdtemp(join(tmpdir(), "novelfork-write-recall-"));
  tempDirs.push(dir);
  const bookRoot = join(dir, "book");
  await mkdir(join(bookRoot, "story"), { recursive: true });
  await writeFile(join(bookRoot, "book.json"), JSON.stringify({ id: "book-1", title: "测试书", ...bookExtra }), "utf8");
  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  runStorageMigrations(storage);
  ensureNarrativeMemorySchema(storage);
  ensureJingweiLedgerSchema(storage);
  return { storage, bookRoot };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function retrievalLogCount(storage: StorageDatabase): number {
  try {
    const row = storage.sqlite.prepare<{ count: number }>("SELECT COUNT(*) AS count FROM narrative_retrieval_log").get();
    return row?.count ?? 0;
  } catch {
    return -1;
  }
}

describe("buildWriteChapterRecall persistRetrievalLog 口径", () => {
  it("默认（不显式传参）装配写一条 narrative_retrieval_log——write.preflight 的正式召回路径", async () => {
    const { storage, bookRoot } = await createFixture();
    try {
      const pack = await buildWriteChapterRecall({
        storage,
        bookId: "book-1",
        bookRoot,
        chapterNumber: 3,
        sceneText: "主角回到山门。",
      });
      expect(pack.bookId).toBe("book-1");
      expect(pack.purpose).toBe("write_chapter");
      expect(retrievalLogCount(storage)).toBe(1);
    } finally {
      storage.close();
    }
  });

  it("persistRetrievalLog: false 时不写检索日志——pipeline.write 回退装配的口径", async () => {
    const { storage, bookRoot } = await createFixture();
    try {
      const pack = await buildWriteChapterRecall({
        storage,
        bookId: "book-1",
        bookRoot,
        chapterNumber: 3,
        sceneText: "主角回到山门。",
        persistRetrievalLog: false,
      });
      expect(pack.bookId).toBe("book-1");
      // 召回包照常产出，只是不落日志：回退装配补的是上下文缺口，不是一次新的写前召回。
      expect(pack.sections).toBeTruthy();
      expect(retrievalLogCount(storage)).toBe(0);
    } finally {
      storage.close();
    }
  });

  it("同一书先 false 后 true：只有 true 那趟落日志，两次装配互不污染", async () => {
    const { storage, bookRoot } = await createFixture();
    try {
      await buildWriteChapterRecall({
        storage,
        bookId: "book-1",
        bookRoot,
        chapterNumber: 3,
        sceneText: "主角回到山门。",
        persistRetrievalLog: false,
      });
      expect(retrievalLogCount(storage)).toBe(0);
      await buildWriteChapterRecall({
        storage,
        bookId: "book-1",
        bookRoot,
        chapterNumber: 3,
        sceneText: "主角回到山门。",
      });
      expect(retrievalLogCount(storage)).toBe(1);
    } finally {
      storage.close();
    }
  });
});

describe("buildWriteChapterRecall 本书禁用词写前注入", () => {
  it("book.json 配了敏感词时，写前召回含「本书禁用词」清单（hard 通道）", async () => {
    const { storage, bookRoot } = await createFixture({ customSensitiveWords: "魔尊\n禁词甲\n" });
    try {
      const pack = await buildWriteChapterRecall({
        storage,
        bookId: "book-1",
        bookRoot,
        chapterNumber: 3,
        sceneText: "主角回到山门。",
      });
      expect(pack.sections.hard).toContain("本书禁用词");
      expect(pack.sections.hard).toContain("魔尊");
      expect(pack.sections.hard).toContain("禁词甲");
    } finally {
      storage.close();
    }
  });

  it("空清单不影响召回：无禁用词提示，召回照常产出", async () => {
    const { storage, bookRoot } = await createFixture({ customSensitiveWords: "  \n\n" });
    try {
      const pack = await buildWriteChapterRecall({
        storage,
        bookId: "book-1",
        bookRoot,
        chapterNumber: 3,
        sceneText: "主角回到山门。",
      });
      expect(pack.sections.hard).not.toContain("本书禁用词");
    } finally {
      storage.close();
    }
  });

  it("未配置 customSensitiveWords 的书照常召回，无禁用词提示", async () => {
    const { storage, bookRoot } = await createFixture();
    try {
      const pack = await buildWriteChapterRecall({
        storage,
        bookId: "book-1",
        bookRoot,
        chapterNumber: 3,
        sceneText: "主角回到山门。",
      });
      expect(pack.sections.hard).not.toContain("本书禁用词");
    } finally {
      storage.close();
    }
  });
});
