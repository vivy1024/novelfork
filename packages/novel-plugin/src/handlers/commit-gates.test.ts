/**
 * 2.2 一章只预检一次：提交时只复核三项廉价条件（commit-gates）。
 * 本文件覆盖第三项——写作期间改旧章使召回作废，要求重新预检；以及前两项的门禁结果进入「本次门禁」。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ToolExecutionContext } from "@vivy1024/novelfork-core/plugins";
import { closeStorageDatabase, initializeStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { listChapterFiles } from "../engine/writing-resource/chapter-layout.js";
import { createWritingResourceService } from "../engine/writing-resource/service.js";
import { clearSettlementFreshnessCache } from "../engine/narrative-memory/settlement-freshness.js";
import { runCommitPrechecks } from "./commit-gates.js";
import { handleMemorySettleChapter } from "./memory-settle-chapter.js";
import { handleMemorySettleRange } from "./memory-settle-range.js";
import { executeRuntimeDomainTool } from "./runtime-domain-tools.js";
import type { SceneSpec } from "./scene-spec-handler.js";
import { handleWritePreflight } from "./write-preflight.js";
import { readWritingSessionRecord, resetWritingSessionRecordsForTest } from "./writing-session-record.js";

const bookId = "book-commit-gates";
const sessionId = "narrator-gates";
const directive = "沈砚第二夜去城隍庙找船夫对暗号";
const chapter1 = "沈砚将湿透的暗号按在桥栏上。船夫抛来一卷麻绳，沈砚认出了父亲教他打的结。";
const chapter2 = "第二夜，沈砚独自走进城隍庙。香灰未冷，船夫从神像后探出半张脸，低声报出了暗号的下半句。";

const blueprint2: SceneSpec = {
  chapter: 2,
  title: "城隍庙",
  wordTarget: 3000,
  protagonistGoal: "与船夫对上暗号",
  scenes: [{
    characters: ["沈砚", "船夫"],
    location: "城隍庙",
    conflict: "船夫怀疑沈砚被跟踪",
    mood: "紧绷",
    outcome: "两人对上暗号",
    hooks_used: [],
    hooks_planted: [],
  }],
  constraints: [],
};

let bookRoot: string;
let storage: StorageDatabase;

beforeEach(async () => {
  resetWritingSessionRecordsForTest();
  clearSettlementFreshnessCache();
  bookRoot = await mkdtemp(join(tmpdir(), "novelfork-commit-gates-"));
  await mkdir(join(bookRoot, "chapters", "卷01"), { recursive: true });
  storage = initializeStorageDatabase({ databasePath: join(bookRoot, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "..", "core", "src", "storage", "migrations") });
  storage.sqlite.prepare(`INSERT INTO book (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run(bookId, "门禁测试书", Date.now(), Date.now());
  await writeFile(join(bookRoot, "book.json"), JSON.stringify({ id: bookId, title: "门禁测试书", chapterWordCount: 3000, language: "zh" }), "utf8");
});

afterEach(async () => {
  resetWritingSessionRecordsForTest();
  closeStorageDatabase();
  await rm(bookRoot, { recursive: true, force: true });
});

function tool(toolName: string, input: Record<string, unknown>) {
  const context: ToolExecutionContext = { projectRoot: bookRoot, sessionId, enabledPluginIds: [], resourceBindings: {} };
  return executeRuntimeDomainTool(toolName, input, { bookId, root: bookRoot }, context);
}

async function settleChapter1() {
  const result = await handleMemorySettleRange({
    bookId, bookRoot, storage, fromChapter: 1, toChapter: 1,
    llmExtractor: async () => [{ eventType: "location_changed", subject: "沈砚", predicate: "抵达", object: "桥栏", evidenceText: chapter1, confidence: 0.9, source: "settle" }],
  });
  expect(result.chaptersSettled).toBe(1);
}

async function seedChapter1() {
  await createWritingResourceService({ storage, resolveBookDir: () => bookRoot })
    .create(bookId, { type: "chapter", status: "accepted", title: "桥下灯火", chapterNumber: 1, content: chapter1 });
  await settleChapter1();
}

async function chapter1Path(): Promise<string> {
  const [file] = (await listChapterFiles(bookRoot)).filter((entry) => entry.number === 1);
  return join(bookRoot, file!.relativePath);
}

async function planChapter2() {
  const preflight = await handleWritePreflight({ bookId, bookRoot, sessionId, chapterNumber: 2, userDirectives: directive, buildRecall: true, storage });
  expect(preflight.ok, JSON.stringify(preflight.blockers)).toBe(true);
  return preflight;
}

describe("commit-gates：提交前三项廉价复核", () => {
  it("写作期间改旧章使召回作废 → recall-outdated 要求重新预检；结算并重新预检后放行，蓝图保留", async () => {
    await seedChapter1();
    await planChapter2();
    const planned = await tool("chapter.blueprint", { chapterNumber: 2, userDirectives: directive, sceneSpec: blueprint2 });
    expect(planned?.ok, planned?.summary).toBe(true);

    // 作者在写第 2 章期间改了第 1 章正文（不经 chapter.commit）：第 1 章结算作废。
    await writeFile(await chapter1Path(), `${chapter1}\n\n船夫临走前留下半块铜钱。`, "utf8");
    clearSettlementFreshnessCache();

    const blocked = await tool("chapter.commit", { chapterNumber: 2, content: chapter2 });
    expect(blocked).toMatchObject({ ok: false, error: "recall-outdated" });
    const explanation = (blocked?.data as { explanation?: string } | undefined)?.explanation ?? "";
    expect(explanation).toContain("发生了什么");
    expect(explanation).toContain("第 1 章");
    expect(explanation).toContain("chapter.preflight");
    expect((await listChapterFiles(bookRoot)).some((entry) => entry.number === 2)).toBe(false);

    // 按说明先结算改过的章，再重新预检：蓝图仍在（不必重审），提交放行。
    await settleChapter1();
    await planChapter2();
    const record = readWritingSessionRecord({ sessionId, bookId, chapterNumber: 2, bookRoot });
    expect(record.ok && record.record.blueprintVersion).toBe(1);
    const committed = await tool("chapter.commit", { chapterNumber: 2, content: chapter2 });
    expect(committed?.data, committed?.summary).toMatchObject({ saved: true, chapterNumber: 2, title: "城隍庙" });
  });

  it("写作期间旧章被重新结算（改稿提交）同样判召回过期", async () => {
    await seedChapter1();
    await planChapter2();
    const record = readWritingSessionRecord({ sessionId, bookId, chapterNumber: 2, bookRoot });
    expect(record.ok).toBe(true);
    if (!record.ok) return;
    // 写作期间第 1 章被强制重新结算（改稿提交后自动重结算同理）：结算版本变了，前文记忆可能已变。
    await new Promise((resolve) => setTimeout(resolve, 5));
    const resettled = await handleMemorySettleChapter({
      bookId, bookRoot, storage, chapterNumber: 1, force: true,
      llmExtractor: async () => [{ eventType: "location_changed", subject: "沈砚", predicate: "抵达", object: "渡口", evidenceText: chapter1, confidence: 0.9, source: "settle" }],
    });
    expect(resettled.ok, resettled.summary).toBe(true);
    const result = await runCommitPrechecks({ storage, bookId, bookRoot, chapterNumber: 2, record: record.record });
    expect(result).toMatchObject({ ok: false, code: "recall-outdated" });
    expect(!result.ok && result.explanation).toContain("重新结算");
  });

  it("没有变化时三项全过，门禁逐项进结果；改旧章不做结算基线复核", async () => {
    await seedChapter1();
    await planChapter2();
    const record = readWritingSessionRecord({ sessionId, bookId, chapterNumber: 2, bookRoot });
    if (!record.ok) throw new Error(record.message);
    const fresh = await runCommitPrechecks({ storage, bookId, bookRoot, chapterNumber: 2, record: record.record });
    expect(fresh.ok).toBe(true);
    expect(fresh.gates.map((item) => [item.id, item.status])).toEqual([
      ["session-record", "ok"],
      ["book-config", "ok"],
      ["high-risk", "ok"],
      ["settlement-freshness", "ok"],
    ]);
    const revision = await runCommitPrechecks({ storage, bookId, bookRoot, chapterNumber: 1 });
    expect(revision.gates.find((item) => item.id === "settlement-freshness")?.status).toBe("skipped");
  });

  it("book.json 在写作期间损坏 → book-config-unreadable，三段式说明", async () => {
    await seedChapter1();
    await planChapter2();
    const record = readWritingSessionRecord({ sessionId, bookId, chapterNumber: 2, bookRoot });
    if (!record.ok) throw new Error(record.message);
    await writeFile(join(bookRoot, "book.json"), "{ broken", "utf8");
    const result = await runCommitPrechecks({ storage, bookId, bookRoot, chapterNumber: 2, record: record.record });
    expect(result).toMatchObject({ ok: false, code: "book-config-unreadable" });
    expect(!result.ok && result.explanation).toContain("建议怎么做");
    expect(await readFile(join(bookRoot, "book.json"), "utf8")).toBe("{ broken");
  });
});
