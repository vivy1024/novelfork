/**
 * 写作门禁工序化：入库时「工序开关 > 本书设置 > 默认」的实际效果（严格验收 / 没写到也拦）。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  closeStorageDatabase,
  initializeStorageDatabase,
  runStorageMigrations,
  type StorageDatabase,
} from "@vivy1024/novelfork-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureNarrativeMemorySchema } from "../engine/narrative-memory/storage.js";
import { FANQIE_XUANHUAN_SERIAL_RECIPE } from "../engine/workflows/novel-workflows.js";
import { createWorkflowRun } from "../engine/workflows/run-store.js";
import type { WorkflowGraphRecipe } from "../engine/workflows/workflow-graph.js";
import { commitChapter, type ChapterToolCallDispatcher } from "./chapter-commit-service.js";
import {
  allowAnonymousWritingSessionForTest,
  resetWritingSessionRecordsForTest,
  seedWritingSessionRecordForTest,
} from "./writing-session-record.js";
import type { SceneSpec } from "./scene-spec-handler.js";

const SESSION = "narrator-gates";
const roots: string[] = [];

beforeEach(() => {
  resetWritingSessionRecordsForTest();
  allowAnonymousWritingSessionForTest(false);
  seedWritingSessionRecordForTest({ sessionId: SESSION, bookId: "trusted", chapterNumber: 4 });
});

afterEach(async () => {
  closeStorageDatabase();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const baseScene: SceneSpec["scenes"][number] = {
  characters: ["林舟"],
  location: "山门石阶",
  conflict: "守门人阻止林舟入山",
  mood: "紧张",
  outcome: "林舟取得试炼资格",
  hooks_used: [],
  hooks_planted: [],
  microBeats: ["守门人拦路", "铃声自鸣"],
  infoPayloads: ["「青铜铃」只为有缘人鸣响"],
  valueTurn: { from: "被拒", to: "获准" },
  forbid: ["严禁提前暴露「魔尊转世」"],
};

/** 蓝图要求苏晚出场，正文里没有她：确定性层判「未兑现」。 */
const unfulfilledSpec: SceneSpec = {
  chapter: 4,
  title: "铃声之后",
  wordTarget: 3000,
  protagonistGoal: "林舟要拿到入山试炼资格",
  scenes: [{ ...baseScene, characters: ["林舟", "苏晚"] }],
  constraints: [],
};

const CLEAN_TEXT = `林舟抵达山门石阶。\n${"林舟沿石阶向上，青铜铃在风里发出清响。".repeat(150)}`;
const FORBID_TEXT = `${CLEAN_TEXT}\n守门人低声道：你就是那魔尊转世？`;
const forbidSpec: SceneSpec = { ...unfulfilledSpec, scenes: [baseScene] };

async function createBook(bookExtra: Record<string, unknown> = {}): Promise<{ projectRoot: string; bookRoot: string; storage: StorageDatabase }> {
  const projectRoot = await mkdtemp(join(tmpdir(), "novelfork-writing-gates-"));
  roots.push(projectRoot);
  const bookRoot = join(projectRoot, "books", "trusted");
  const volume = join(bookRoot, "chapters", "卷01");
  await mkdir(volume, { recursive: true });
  await writeFile(join(bookRoot, "book.json"), JSON.stringify({
    id: "trusted",
    title: "Book trusted",
    platform: "other",
    genre: "fantasy",
    status: "active",
    targetChapters: 100,
    chapterWordCount: 3000,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...bookExtra,
  }), "utf8");
  await writeFile(join(volume, "0001-test.md"), "旧正文。".repeat(800), "utf8");
  await writeFile(join(bookRoot, "chapters", "index.json"), JSON.stringify([{
    number: 1,
    title: "第一章",
    fileName: "卷01/0001-test.md",
    wordCount: 3200,
    status: "accepted",
  }]), "utf8");
  const storage = initializeStorageDatabase({ databasePath: join(projectRoot, "novelfork.db") });
  runStorageMigrations(storage);
  ensureNarrativeMemorySchema(storage);
  return { projectRoot, bookRoot, storage };
}

const dispatcher: ChapterToolCallDispatcher = async ({ input }) => ({
  ok: true,
  summary: "章后结算完成。",
  data: { settlement: { status: "completed", chapterNumber: Number((input as { chapterNumber?: unknown }).chapterNumber) } },
});

/** 给本叙述者起一个进行中的运行，并在落盘工序上写入门禁开关。 */
function startRun(storage: StorageDatabase, gates: Record<string, boolean>): void {
  const recipe: WorkflowGraphRecipe = {
    ...FANQIE_XUANHUAN_SERIAL_RECIPE,
    nodes: FANQIE_XUANHUAN_SERIAL_RECIPE.nodes.map((node) =>
      node.type === "step" && (node.tools ?? []).includes("chapter.commit") ? { ...node, ...gates } : node),
  };
  const created = createWorkflowRun(storage, { bookId: "trusted", chapterNumber: 4, recipe, narratorId: SESSION });
  if (!created.ok) throw new Error(JSON.stringify(created));
}

async function indexHas(bookRoot: string, chapter: number): Promise<boolean> {
  const entries = JSON.parse(await readFile(join(bookRoot, "chapters", "index.json"), "utf8")) as Array<{ number: number }>;
  return entries.some((entry) => entry.number === chapter);
}

describe("没写到也拦", () => {
  it("旧书不配置：蓝图未兑现只提醒，照常入库（向后兼容）", async () => {
    const { projectRoot, bookRoot } = await createBook();
    const result = await commitChapter(
      { bookId: "trusted", sceneSpec: unfulfilledSpec, content: CLEAN_TEXT },
      { root: projectRoot, bookRoot, sessionId: SESSION, dispatchToolCall: dispatcher },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.blockUnfulfilledBlueprint).toBe(false);
    expect(result.blueprintFulfillment?.counts.unfulfilled).toBeGreaterThan(0);
  });

  it("本书打开：未兑现拒绝入库，带三段式说明，索引不动", async () => {
    const { projectRoot, bookRoot } = await createBook({ blockUnfulfilledBlueprint: true });
    const result = await commitChapter(
      { bookId: "trusted", sceneSpec: unfulfilledSpec, content: CLEAN_TEXT },
      { root: projectRoot, bookRoot, sessionId: SESSION, dispatchToolCall: dispatcher },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("blueprint-unfulfilled");
    expect(result.explanation).toContain("发生了什么：");
    expect(result.explanation).toContain("苏晚");
    expect(result.explanation).toContain("本书设置打开了");
    expect(result.explanation).toContain("建议怎么做：");
    expect(await indexHas(bookRoot, 4)).toBe(false);
  });

  it("工序开关覆盖本书：本书打开、工序关掉时照常入库", async () => {
    const { projectRoot, bookRoot, storage } = await createBook({ blockUnfulfilledBlueprint: true });
    startRun(storage, { blockUnfulfilledBlueprint: false });
    const result = await commitChapter(
      { bookId: "trusted", sceneSpec: unfulfilledSpec, content: CLEAN_TEXT },
      { root: projectRoot, bookRoot, sessionId: SESSION, dispatchToolCall: dispatcher },
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.blockUnfulfilledBlueprint).toBe(false);
  });

  it("工序开关覆盖本书：本书没开、工序打开时拒绝入库，说明里点名是工序开关", async () => {
    const { projectRoot, bookRoot, storage } = await createBook();
    startRun(storage, { blockUnfulfilledBlueprint: true });
    const result = await commitChapter(
      { bookId: "trusted", sceneSpec: unfulfilledSpec, content: CLEAN_TEXT },
      { root: projectRoot, bookRoot, sessionId: SESSION, dispatchToolCall: dispatcher },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("blueprint-unfulfilled");
    expect(result.explanation).toContain("工序");
  });
});

describe("严格验收的优先级", () => {
  it("没有运行时按本书设置：本书关闭则触犯禁区照常入库", async () => {
    const { projectRoot, bookRoot } = await createBook({ strictAcceptance: false });
    const result = await commitChapter(
      { bookId: "trusted", sceneSpec: forbidSpec, content: FORBID_TEXT },
      { root: projectRoot, bookRoot, sessionId: SESSION, dispatchToolCall: dispatcher },
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.strictAcceptance).toBe(false);
  });

  it("工序关掉严格验收时覆盖本书的开启", async () => {
    const { projectRoot, bookRoot, storage } = await createBook({ strictAcceptance: true });
    startRun(storage, { strictAcceptance: false });
    const result = await commitChapter(
      { bookId: "trusted", sceneSpec: forbidSpec, content: FORBID_TEXT },
      { root: projectRoot, bookRoot, sessionId: SESSION, dispatchToolCall: dispatcher },
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.strictAcceptance).toBe(false);
  });

  it("旧书不配置、工序也没设：工作流入库按旧行为严格处理", async () => {
    const { projectRoot, bookRoot, storage } = await createBook();
    startRun(storage, {});
    const result = await commitChapter(
      { bookId: "trusted", sceneSpec: forbidSpec, content: FORBID_TEXT },
      { root: projectRoot, bookRoot, sessionId: SESSION, dispatchToolCall: dispatcher },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("blueprint-forbid-violated");
    expect(result.explanation).toContain("工作流落盘按默认开启");
  });

  it("本书明确关闭、工序没设：工作流里也按本书设置（不严格）", async () => {
    const { projectRoot, bookRoot, storage } = await createBook({ strictAcceptance: false });
    startRun(storage, {});
    const result = await commitChapter(
      { bookId: "trusted", sceneSpec: forbidSpec, content: FORBID_TEXT },
      { root: projectRoot, bookRoot, sessionId: SESSION, dispatchToolCall: dispatcher },
    );
    expect(result.ok).toBe(true);
  });
});
