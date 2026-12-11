import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ToolExecutionContext } from "@vivy1024/novelfork-core/plugins";
import { closeStorageDatabase, initializeStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readChapterIndex } from "../engine/writing-resource/chapter-layout.js";
import { createWritingResourceService } from "../engine/writing-resource/service.js";
import { clearChapterSettlementTransient, resolveBookWritingStateSummary, resolveChapterWritingState } from "./chapter-writing-state.js";
import { executeRuntimeDomainTool } from "./runtime-domain-tools.js";
import { clearCachedSceneSpecs, type SceneSpec } from "./scene-spec-handler.js";
import { handleWritePreflight } from "./write-preflight.js";

const bookId = "book-commit-reconcile";
const filePath = "chapters/卷01/0001_桥下灯火.md";
const prose = "沈砚将湿透的暗号按在桥栏上。桥下有人撑着小船，灯罩里露出信封的一角。\n\n船夫没有靠岸，反而抛来一卷麻绳。沈砚接住绳结，认出了父亲教他打的结。";
const blueprint: SceneSpec = {
  chapter: 1,
  title: "桥下灯火",
  wordTarget: 3000,
  protagonistGoal: "找出在桥下接应送信的人",
  scenes: [{
    characters: ["沈砚", "船夫"],
    location: "渡口石桥",
    conflict: "船夫不肯靠岸，沈砚只能用绳结验明身份",
    mood: "戒备",
    outcome: "沈砚认出绳结，确认船夫与父亲有关",
    hooks_used: [],
    hooks_planted: [],
  }],
  constraints: [],
};

let bookRoot: string;
let sessionId: string;
let storage: StorageDatabase;

beforeEach(async () => {
  sessionId = crypto.randomUUID();
  bookRoot = await mkdtemp(join(tmpdir(), "novelfork-commit-reconcile-"));
  await mkdir(join(bookRoot, "chapters", "卷01"), { recursive: true });
  storage = initializeStorageDatabase({ databasePath: join(bookRoot, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "..", "core", "src", "storage", "migrations") });
  storage.sqlite.prepare(`INSERT INTO book (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run(bookId, "对账测试书", Date.now(), Date.now());
  await writeFile(join(bookRoot, "book.json"), JSON.stringify({ id: bookId, title: "对账测试书", chapterWordCount: 3000, language: "zh" }), "utf8");
});

afterEach(async () => {
  clearCachedSceneSpecs(bookId);
  clearChapterSettlementTransient(bookId);
  closeStorageDatabase();
  await rm(bookRoot, { recursive: true, force: true });
});

function tool(toolName: string, input: Record<string, unknown>) {
  const context: ToolExecutionContext = { projectRoot: bookRoot, sessionId, enabledPluginIds: [], resourceBindings: {} };
  return executeRuntimeDomainTool(toolName, input, { bookId, root: bookRoot }, context);
}

function resourceService() {
  return createWritingResourceService({ storage, resolveBookDir: () => bookRoot });
}

async function reconcileDiskChapter() {
  // 与 Runtime 原生 Write 相同，直接写磁盘，不调用产品保存服务。
  await writeFile(join(bookRoot, filePath), prose, "utf8");
  const changes = await resourceService().reconcileChapters(bookId);
  expect(changes).toMatchObject([{ chapterNumber: 1, kind: "created", relativePath: filePath }]);
  expect(await readChapterIndex(bookRoot)).toMatchObject([{ number: 1, wordCount: expect.any(Number), diskRegistrationOnly: true }]);
}

function readWritingState() {
  return resolveChapterWritingState({ bookId, bookRoot, chapterNumber: 1, storage });
}

describe("chapter.commit 与磁盘章节对账", () => {
  it.each(["new", undefined] as const)("合法缓存蓝图：对账后以 mode=%s 首次正式提交", async (mode) => {
    const preflight = await handleWritePreflight({ bookId, bookRoot, sessionId, chapterNumber: 1, userDirectives: blueprint.protagonistGoal, buildRecall: true });
    expect(preflight.ok).toBe(true);
    expect(preflight.recall).toBeDefined();
    const planned = await tool("chapter.blueprint", { chapterNumber: 1, userDirectives: blueprint.protagonistGoal, sceneSpec: blueprint });
    expect(planned?.ok, planned?.summary).toBe(true);
    await reconcileDiskChapter();

    const before = await readWritingState();
    const summary = await resolveBookWritingStateSummary({ bookId, bookRoot, storage });
    const committed = await tool("chapter.commit", { filePath, ...(mode ? { mode } : {}) });
    expect(committed?.data, committed?.summary).toMatchObject({ saved: true, chapterNumber: 1, settlementDispatch: { toolName: "memory.settle" } });
    expect(before).toMatchObject({ stage: "draft-saved", commitMode: "new" });
    expect(summary.chapters).toMatchObject([{ stage: "draft-saved", commitMode: "new" }]);
    expect(await readWritingState()).toMatchObject({ isIndexed: true, commitMode: "revision" });
    expect((await readChapterIndex(bookRoot))[0]).not.toHaveProperty("diskRegistrationOnly");
    expect(await readFile(join(bookRoot, filePath), "utf8")).toContain("认出了父亲教他打的结");
    expect(await tool("chapter.commit", { filePath, mode: "new" })).toMatchObject({ error: "commit-mode-mismatch" });
    expect(await tool("chapter.commit", { filePath })).toMatchObject({ error: "commit-mode-mismatch" });
  });

  it("仅有磁盘手稿、没有蓝图时不得冒充新章，仍可走改稿入库", async () => {
    await reconcileDiskChapter();
    expect(await readWritingState()).toMatchObject({ stage: "draft-saved", commitMode: "revision" });
    expect(await tool("chapter.commit", { filePath, mode: "new" })).toMatchObject({ error: "commit-mode-mismatch" });
    expect(await readFile(join(bookRoot, filePath), "utf8")).toBe(prose);
    const revised = await tool("chapter.commit", { filePath, mode: "revision" });
    expect(revised?.data, revised?.summary).toMatchObject({ saved: true, mode: "revision", chapterNumber: 1 });
    expect(await readWritingState()).toMatchObject({ isIndexed: true, commitMode: "revision" });
  });

  it("内联蓝图和不同的直传正文不能覆盖磁盘手稿", async () => {
    await reconcileDiskChapter();
    const result = await tool("chapter.commit", { chapterNumber: 1, mode: "new", sceneSpec: blueprint, content: "不能覆盖原稿。" });
    expect(result).toMatchObject({ error: "chapter-conflict" });
    expect(await readFile(join(bookRoot, filePath), "utf8")).toBe(prose);
  });

  it("本章的对账登记不算前文，其他尚未结算的章节仍触发召回门禁", async () => {
    const nextBlueprint = { ...blueprint, chapter: 2, title: "出城" };
    const planned = await tool("chapter.blueprint", { chapterNumber: 2, userDirectives: blueprint.protagonistGoal, sceneSpec: nextBlueprint });
    expect(planned?.ok, planned?.summary).toBe(true);
    await resourceService().create(bookId, { type: "chapter", status: "accepted", title: blueprint.title, chapterNumber: 1, content: prose });
    const nextFilePath = "chapters/卷01/0002_出城.md";
    await writeFile(join(bookRoot, nextFilePath), prose, "utf8");
    await resourceService().reconcileChapters(bookId);

    const result = await tool("chapter.commit", { filePath: nextFilePath, mode: "new" });
    expect(result).toMatchObject({ error: "context-not-ready" });
    expect((await readChapterIndex(bookRoot))[1]).toMatchObject({ number: 2, diskRegistrationOnly: true });
  });

  it("同号正式稿仍拒绝省略 mode 的缓存蓝图提交", async () => {
    const planned = await tool("chapter.blueprint", { chapterNumber: 1, userDirectives: blueprint.protagonistGoal, sceneSpec: blueprint });
    expect(planned?.ok, planned?.summary).toBe(true);
    await resourceService().create(bookId, { type: "chapter", status: "accepted", title: blueprint.title, chapterNumber: 1, content: prose });

    const result = await tool("chapter.commit", { chapterNumber: 1, content: "不能用新章覆盖的正文。" });
    expect(result).toMatchObject({ error: "commit-mode-mismatch" });
    expect(await readFile(join(bookRoot, filePath), "utf8")).toBe(prose);
  });
});
