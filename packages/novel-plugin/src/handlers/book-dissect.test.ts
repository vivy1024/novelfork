import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import { ensureNarrativeMemorySchema } from "../engine/narrative-memory/storage.js";
import { ensureDissectionStagingSchema } from "../engine/jingwei/dissection-staging.js";
import {
  extractDissectDraftFromTexts,
  handleBatchedBookDissect,
  handleBookDissect,
  type BatchedDissectDraft,
} from "./book-dissect.js";

// 不 mock core：handleBookDissect 全链路都接受显式 storage，
// mock 会跨测试文件泄漏（污染其他文件的 getStorageDatabase）。
let activeStorage: StorageDatabase | undefined;

const tempDirs: string[] = [];

async function createBook(chapters: Array<{ number: number; content: string }>) {
  const dir = join(tmpdir(), `novelfork-dissect-${crypto.randomUUID()}`);
  await mkdir(join(dir, "chapters"), { recursive: true });
  await mkdir(join(dir, "story"), { recursive: true });
  tempDirs.push(dir);
  await writeFile(join(dir, "book.json"), JSON.stringify({
    id: "book-1",
    title: "测试书",
    chapterWordCount: 3000,
    language: "zh",
  }), "utf8");
  const index = [];
  for (const chapter of chapters) {
    const fileName = `${String(chapter.number).padStart(4, "0")}-ch.md`;
    await writeFile(join(dir, "chapters", fileName), chapter.content, "utf8");
    index.push({
      number: chapter.number,
      title: `第${chapter.number}章`,
      fileName,
      wordCount: chapter.content.length,
      status: "accepted",
    });
  }
  await writeFile(join(dir, "chapters", "index.json"), JSON.stringify(index), "utf8");
  activeStorage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  ensureNarrativeMemorySchema(activeStorage);
  activeStorage.sqlite.exec(`
    CREATE TABLE IF NOT EXISTS story_jingwei_section (
      id TEXT PRIMARY KEY NOT NULL, book_id TEXT NOT NULL, key TEXT NOT NULL,
      name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', "order" INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1, show_in_sidebar INTEGER NOT NULL DEFAULT 1,
      participates_in_ai INTEGER NOT NULL DEFAULT 1, default_visibility TEXT NOT NULL DEFAULT 'tracked',
      fields_json TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS story_jingwei_entry (
      id TEXT PRIMARY KEY NOT NULL, book_id TEXT NOT NULL, section_id TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'setting', title TEXT NOT NULL, content_md TEXT NOT NULL DEFAULT '',
      summary_md TEXT, tags_json TEXT NOT NULL DEFAULT '[]', aliases_json TEXT NOT NULL DEFAULT '[]',
      custom_fields_json TEXT NOT NULL DEFAULT '{}', fields_json TEXT NOT NULL DEFAULT '{}',
      related_chapter_numbers_json TEXT NOT NULL DEFAULT '[]', related_entry_ids_json TEXT NOT NULL DEFAULT '[]',
      visibility_rule_json TEXT NOT NULL DEFAULT '{"type":"tracked"}', participates_in_ai INTEGER NOT NULL DEFAULT 1,
      token_budget INTEGER, layer TEXT NOT NULL DEFAULT 'dynamic', priority_tier TEXT DEFAULT 'auto',
      importance INTEGER NOT NULL DEFAULT 40, status TEXT DEFAULT 'confirmed', lifecycle TEXT NOT NULL DEFAULT 'active',
      sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    );
  `);
  return dir;
}

afterEach(async () => {
  activeStorage?.close();
  activeStorage = undefined;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("extractDissectDraftFromTexts", () => {
  it("extracts characters locations hooks and focus from sample prose", () => {
    const draft = extractDissectDraftFromTexts([
      {
        number: 1,
        title: "第一章",
        content: "韩立冷声道：「日后自有分晓。」\n他来到药园，不知为何心神不宁。",
      },
    ]);
    expect(draft.characters.some((name) => name.includes("韩立"))).toBe(true);
    expect(draft.locations).toContain("药园");
    expect(draft.hooks.length).toBeGreaterThan(0);
    expect(draft.suggestedFocus).toContain("第1章");
  });
});

describe("handleBookDissect", () => {
  it("returns draft without writing when apply=false", async () => {
    const bookRoot = await createBook([
      { number: 1, content: "【地点】韩立抵达药园\n厉飞雨笑道：「秘密不能说。」日后必有波澜。" },
    ]);
    const result = await handleBookDissect({
      bookId: "book-1",
      bookRoot,
      fromChapter: 1,
      toChapter: 1,
      apply: false,
      settle: true,
      storage: activeStorage,
      // settle 只走 LLM 抽取（无规则兜底），测试注入 mock 抽取器。
      llmExtractor: async () => [{
        eventType: "location_changed",
        subject: "韩立",
        predicate: "抵达",
        object: "药园",
        evidenceText: "【地点】韩立抵达药园",
        confidence: 0.9,
        source: "settle",
      }],
    });
    expect(result.ok).toBe(true);
    expect(result.applied).toBe(false);
    expect(result.settled).toBe(true);
    expect(result.writtenFiles).toEqual([]);
    expect(result.draft.chapterSummaries.length).toBe(1);
    expect(result.purpose).toBe("continue");
    expect(result.purposeLabel).toBe("写后续");
  });

  it("rejects an unknown dissect purpose", async () => {
    const bookRoot = await createBook([
      { number: 1, content: "韩立冷声道：「日后自有分晓。」他来到药园。" },
    ]);
    const result = await handleBookDissect({
      bookId: "book-1",
      bookRoot,
      purpose: "unknown-purpose",
      storage: activeStorage,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("invalid-purpose");
  });

  it("stages original-cast entities for fanfic, not sequel hooks or chapter summaries", async () => {
    const bookRoot = await createBook([
      { number: 1, content: "韩立冷声道：「日后自有分晓。」他来到药园，不知为何心神不宁。" },
    ]);
    const result = await handleBookDissect({
      bookId: "book-1",
      bookRoot,
      purpose: "同人",
      apply: true,
      settle: true,
      storage: activeStorage,
      llmExtractor: async () => [{
        eventType: "location_changed",
        subject: "韩立",
        predicate: "来到",
        object: "药园",
        evidenceText: "他来到药园",
        confidence: 0.9,
        source: "settle",
      }],
    });
    expect(result.ok).toBe(true);
    expect(result.purpose).toBe("fanfic");
    expect(result.settled).toBe(true);
    expect(result.draft.hooks).toEqual([]);
    expect(result.draft.chapterSummaries).toEqual([]);
    const kinds = (activeStorage!.sqlite.prepare(
      `SELECT DISTINCT kind FROM dissection_staging WHERE book_id = ?`,
    ).all("book-1") as Array<{ kind: string }>).map((row) => row.kind);
    expect(kinds).not.toContain("foreshadowing");
    expect(kinds).not.toContain("chapter-summaries");
    expect(kinds.some((kind) => kind === "characters" || kind === "locations")).toBe(true);
    const jingwei = activeStorage!.sqlite.prepare(
      `SELECT id FROM story_jingwei_entry WHERE book_id = ?`,
    ).all("book-1") as Array<{ id: string }>;
    expect(jingwei.length).toBe(0);
  });

  it("writes into dissection_staging, not official jingwei, when apply=true", async () => {
    const bookRoot = await createBook([
      { number: 1, content: "韩立走道药园，淡淡道：「将来再议。」殊不知小瓶另有秘密。" },
      { number: 2, content: "【地点】韩立回到洞府。秘密尚未揭开。" },
    ]);
    const result = await handleBookDissect({
      bookId: "book-1",
      bookRoot,
      apply: true,
      settle: true,
      storage: activeStorage,
      llmExtractor: async (input) => [{
        eventType: "location_changed",
        subject: "韩立",
        predicate: "回到",
        object: "洞府",
        evidenceText: input.content.includes("【地点】") ? "【地点】韩立回到洞府。秘密尚未揭开。" : input.content.trim(),
        confidence: 0.9,
        source: "settle",
      }],
    });
    expect(result.ok).toBe(true);
    expect(result.applied).toBe(true);

    const jingwei = activeStorage!.sqlite.prepare(
      `SELECT id FROM story_jingwei_entry WHERE book_id = ?`,
    ).all("book-1") as Array<{ id: string }>;
    expect(jingwei.length).toBe(0);
    const staged = activeStorage!.sqlite.prepare(
      `SELECT proposed_title, status, participates_in_ai FROM dissection_staging WHERE book_id = ?`,
    ).all("book-1") as Array<{ proposed_title: string; status: string; participates_in_ai: number }>;
    expect(staged.length).toBeGreaterThan(0);
    expect(staged.every((row) => row.status === "needs-review")).toBe(true);
    expect(staged.every((row) => row.participates_in_ai === 0)).toBe(true);
    expect(result.writtenFiles.some((file) => file.includes("pending_hooks.json"))).toBe(false);
    const draftFile = await readFile(join(bookRoot, "story", "dissect_draft.json"), "utf8");
    expect(draftFile).toContain("dissection_staging");
  });

  it("rolls back all jingwei data if database transaction fails", async () => {
    const bookRoot = await createBook([
      { number: 1, content: "韩立走道药园，淡淡道：「将来再议。」殊不知小瓶另有秘密。" },
    ]);

    ensureDissectionStagingSchema(activeStorage!);
    activeStorage!.sqlite.exec(`
      CREATE TRIGGER fail_staging_insert BEFORE INSERT ON dissection_staging
      BEGIN
        SELECT RAISE(FAIL, 'simulated-db-error');
      END;
    `);

    const result = await handleBookDissect({
      bookId: "book-1",
      bookRoot,
      apply: true,
      storage: activeStorage,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("dissect-transaction-failed");
    expect(result.summary).toContain("拆书暂存事务写入失败");

    const jingwei = activeStorage!.sqlite.prepare(
      `SELECT id FROM story_jingwei_entry WHERE book_id = ?`,
    ).all("book-1") as Array<{ id: string }>;
    expect(jingwei.length).toBe(0);
    const staged = activeStorage!.sqlite.prepare(
      `SELECT id FROM dissection_staging WHERE book_id = ?`,
    ).all("book-1") as Array<{ id: string }>;
    expect(staged.length).toBe(0);
  });

  it("retains authority DB commit even if derived file export fails", async () => {
    const bookRoot = await createBook([
      { number: 1, content: "韩立走道药园，淡淡道：「将来再议。」殊不知小瓶另有秘密。" },
    ]);

    // Make story directory read-only / unwriteable to simulate derived file export failure
    // On Windows, writing to an un-created invalid filename directory or invalid permissions can trigger.
    // Alternatively, we can test with a custom file write wrapper, or test unwriteable story path.
    // For platform compatibility, we can point storyDir to a file path so mkdir/writeFile throws.
    await writeFile(join(bookRoot, "story-file-conflict"), "not a dir", "utf8");

    // Replace story path with invalid file-as-directory conflict by writing story file if not created,
    // actually, let's create `story` as a file instead of directory before dissect.
    await rm(join(bookRoot, "story"), { recursive: true, force: true });
    await writeFile(join(bookRoot, "story"), "blocking-directory-creation", "utf8");

    const result = await handleBookDissect({
      bookId: "book-1",
      bookRoot,
      apply: true,
      storage: activeStorage,
    });

    expect(result.ok).toBe(true);
    expect(result.applied).toBe(true);
    expect(result.writtenFiles.some((item) => item.includes("export:warning"))).toBe(true);

    // Verify DB transaction committed successfully
    const rows = activeStorage!.sqlite.prepare(
      `SELECT status, participates_in_ai FROM dissection_staging WHERE book_id = ?`,
    ).all("book-1") as Array<{ status: string; participates_in_ai: number }>;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.status === "needs-review" && row.participates_in_ai === 0)).toBe(true);
  });

  it("targets=[\"stages\"] 只跑舞台/换图候选分析，即使 apply=true 也不写人物/大纲/伏笔等其他经纬草稿", async () => {
    const bookRoot = await createBook([
      { number: 1, content: "韩立冷声道：「青牛镇的事日后自有分晓。」他留在青牛镇修行胎息。" },
      { number: 2, content: "韩立离开青牛镇，抵达西京城、北方港口、公海码头与医疗母舰，一举突破练气。" },
    ]);
    ensureDissectionStagingSchema(activeStorage!);

    const result = await handleBookDissect({
      bookId: "book-1",
      bookRoot,
      targets: ["stages"],
      apply: true,
      storage: activeStorage,
    });

    expect(result.ok).toBe(true);
    expect(result.applied).toBe(false);
    expect(result.writtenFiles).toEqual([]);
    expect(result.draft.characters).toEqual([]);
    expect(result.draft.locations).toEqual([]);
    expect(result.draft.hooks).toEqual([]);
    expect(result.knowledge?.characterCards).toEqual([]);
    expect(result.knowledge?.worldElements).toEqual([]);
    expect(result.knowledge?.openHooks).toEqual([]);
    expect(result.stageCandidates).toBeDefined();
    expect(result.stageCandidates!.candidates.length).toBeGreaterThan(0);
    expect(result.knowledge?.stageShifts.length).toBeGreaterThan(0);

    // 严禁往 dissection_staging 或 story_jingwei_entry 写其他草稿
    const stagedRows = activeStorage!.sqlite.prepare(
      `SELECT id FROM dissection_staging WHERE book_id = ?`,
    ).all("book-1") as Array<{ id: string }>;
    expect(stagedRows).toEqual([]);
    const jingweiRows = activeStorage!.sqlite.prepare(
      `SELECT id FROM story_jingwei_entry WHERE book_id = ?`,
    ).all("book-1") as Array<{ id: string }>;
    expect(jingweiRows).toEqual([]);
  });
});

describe("handleBatchedBookDissect", () => {
  it("≤200 章时等价单次拆解（batched=false）", async () => {
    const bookRoot = await createBook([
      { number: 1, content: "韩立冷声道：「日后自有分晓。」他来到药园。" },
    ]);
    const result = await handleBatchedBookDissect({
      bookId: "book-1",
      bookRoot,
      storage: activeStorage,
    });
    expect(result.ok).toBe(true);
    expect(result.batched).toBe(false);
    expect((result.draft as { batched?: boolean }).batched).not.toBe(true);
    expect((result.draft as { chapterSummaries: unknown[] }).chapterSummaries).toHaveLength(1);
  });

  it("201 章自动分 2 批：summary 反映分批、每批草稿落盘、staging 覆盖到第 201 章", async () => {
    const chapters = [];
    for (let n = 1; n <= 201; n += 1) {
      chapters.push({
        number: n,
        content: `第${n}章正文：韩立来到药园，淡淡道：「将来再议。」他不知小瓶另有秘密。`,
      });
    }
    const bookRoot = await createBook(chapters);
    const result = await handleBatchedBookDissect({
      bookId: "book-1",
      bookRoot,
      apply: true,
      settle: false,
      storage: activeStorage,
    });
    expect(result.ok).toBe(true);
    expect(result.batched).toBe(true);

    const draft = result.draft as BatchedDissectDraft;
    expect(draft.totalChapters).toBe(201);
    expect(draft.batchCount).toBe(2);
    expect(draft.coveredRange).toEqual({ from: 1, to: 201 });
    expect(draft.batches).toHaveLength(2);
    expect(draft.batches[0]).toMatchObject({ fromChapter: 1, toChapter: 200, ok: true });
    expect(draft.batches[1]).toMatchObject({ fromChapter: 201, toChapter: 201, ok: true });
    expect(result.summary).toContain("共 201 章");
    expect(result.summary).toContain("2 批");
    expect(result.summary).toContain("覆盖 1–201");

    // apply=true 时内部快照被命名为批文件；批快照带批范围
    const batch1 = JSON.parse(await readFile(join(bookRoot, "story", "dissect_draft_batch_1-200.json"), "utf8")) as { range: { from: number; to: number } };
    expect(batch1.range).toEqual({ from: 1, to: 200 });
    const batch2 = JSON.parse(await readFile(join(bookRoot, "story", "dissect_draft_batch_201-201.json"), "utf8")) as { range: { from: number; to: number } };
    expect(batch2.range).toEqual({ from: 201, to: 201 });
    // 单批遗留 story/dissect_draft.json 不应残留（已被改名成批文件，避免误导成全书草稿）
    await expect(readFile(join(bookRoot, "story", "dissect_draft.json"), "utf8")).rejects.toThrow();

    // 两批 staging 合起来应覆盖到第 201 章（旧行为超过 200 章时整块拆解没跑）
    const rows = activeStorage!.sqlite.prepare(
      `SELECT fields_json FROM dissection_staging WHERE book_id = ? AND kind = 'chapter-summaries'`,
    ).all("book-1") as Array<{ fields_json: string }>;
    const numbers = rows
      .map((row) => (JSON.parse(row.fields_json) as { chapterNumber?: unknown }).chapterNumber)
      .filter((value): value is number => typeof value === "number");
    expect(numbers.length).toBe(201);
    expect(Math.max(...numbers)).toBe(201);
  }, 120_000);
});
