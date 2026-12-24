import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { createOverviewRouter } from "./overview.js";
import { recordChapterSettlement } from "../engine/narrative-memory/settlement-idempotency.js";

let storage: StorageDatabase;
let tempDir: string;

beforeEach(async () => {
  tempDir = join(tmpdir(), `novelfork-overview-route-${crypto.randomUUID()}`);
  await mkdir(tempDir, { recursive: true });
  storage = createStorageDatabase({ databasePath: join(tempDir, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
});

afterEach(async () => {
  storage.close();
  await rm(tempDir, { recursive: true, force: true });
});

describe("overview-stats", () => {
  it.each(["正式保存", "直接结算"])("仅登记章不推高正式进度；%s后纳入进度，字数不重复", async (transition) => {
    const bookId = "book-1";
    const now = Date.now();
    const addBook = storage.sqlite.prepare("INSERT INTO book (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)");
    for (const id of [bookId, "other-book"]) addBook.run(id, id, now, now);
    storage.sqlite.prepare("INSERT INTO story_jingwei_section (id, book_id, key, name, created_at, updated_at) VALUES ('outline', ?, 'outline', '大纲', ?, ?)").run(bookId, now, now);
    const addPlan = storage.sqlite.prepare("INSERT INTO story_jingwei_entry (id, book_id, section_id, category, title, created_at, updated_at) VALUES (?, ?, 'outline', 'outline', ?, ?, ?)");
    for (let n = 1; n <= 5; n++) addPlan.run(`plan-${n}`, bookId, `第${n}章`, now, now);
    const draft: { number: number; wordCount: number; diskRegistrationOnly?: true } = { number: 4, wordCount: 974, diskRegistrationOnly: true };
    const chapters = [...[1, 2, 3].map(number => ({ number, wordCount: 1000 })), draft];
    const app = createOverviewRouter({ storage, loadChapterIndex: async () => chapters });
    const stats = async () => (await app.request(`/api/books/${bookId}/overview-stats`)).json();
    const settle = (id: string) => recordChapterSettlement(storage, { bookId: id, chapterNumber: 4, contentFingerprint: "原稿", eventIds: [], settledAt: new Date(now).toISOString() });
    settle("other-book");
    expect(await stats()).toMatchObject({ chapterCount: 3, volumeProgress: { current: 3, total: 5, percent: 60 }, wordCount: { total: 3974 } });
    if (transition === "正式保存") delete draft.diskRegistrationOnly;
    else settle(bookId);
    expect(await stats()).toMatchObject({ chapterCount: 4, volumeProgress: { current: 4, total: 5, percent: 80 }, wordCount: { total: 3974 } });
  });

  it("章数与字数取章节索引：写了正文、还没做章后结算也照实显示", async () => {
    const app = createOverviewRouter({
      storage,
      loadChapterIndex: async (bookId) => (bookId === "book-1" ? [{ number: 1, wordCount: 3120 }, { number: 2, wordCount: 101 }] : []),
    });
    const stats = await (await app.request("/api/books/book-1/overview-stats")).json() as { chapterCount: number; wordCount: { total: number }; volumeProgress: { current: number } };
    expect(stats.chapterCount).toBe(2);
    expect(stats.wordCount.total).toBe(3221);
    expect(stats.volumeProgress.current).toBe(2);

    const empty = await (await app.request("/api/books/book-2/overview-stats")).json() as { chapterCount: number; wordCount: { total: number } };
    expect(empty).toMatchObject({ chapterCount: 0, wordCount: { total: 0 } });
  });
});
