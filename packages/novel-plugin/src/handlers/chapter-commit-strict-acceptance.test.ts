/**
 * 严格验收开 / 关下的入库行为，以及 new 与 revision 共用同一门禁、同一结算派发、同一结果结构。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  closeStorageDatabase,
  initializeStorageDatabase,
  runStorageMigrations,
} from "@vivy1024/novelfork-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureNarrativeMemorySchema } from "../engine/narrative-memory/storage.js";
import { commitChapter, type ChapterCommitResult, type ChapterToolCallDispatcher } from "./chapter-commit-service.js";
import { SETTLE_CHAPTER_TOOL_NAME } from "./memory-settle-chapter.js";
import { workflowCommitStrictAcceptance } from "./runtime-domain-tools.js";
import {
  allowAnonymousWritingSessionForTest,
  resetWritingSessionRecordsForTest,
  seedWritingSessionRecordForTest,
} from "./writing-session-record.js";
import type { SceneSpec } from "./scene-spec-handler.js";

const roots: string[] = [];

beforeEach(() => {
  resetWritingSessionRecordsForTest();
  allowAnonymousWritingSessionForTest(true);
  seedWritingSessionRecordForTest({ bookId: "trusted", chapterNumber: 4 });
});

afterEach(async () => {
  closeStorageDatabase();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const sceneSpec: SceneSpec = {
  chapter: 4,
  title: "铃声之后",
  wordTarget: 3000,
  protagonistGoal: "林舟要拿到入山试炼资格",
  scenes: [{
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
  }],
  constraints: [],
};

const CLEAN_TEXT = `林舟抵达山门石阶。\n${"林舟沿石阶向上，青铜铃在风里发出清响。".repeat(150)}`;
const FORBID_TEXT = `${CLEAN_TEXT}\n守门人低声道：你就是那魔尊转世？`;

async function createBook(bookExtra: Record<string, unknown> = {}): Promise<{ projectRoot: string; bookRoot: string }> {
  const projectRoot = await mkdtemp(join(tmpdir(), "novelfork-strict-accept-"));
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
  return { projectRoot, bookRoot };
}

function recordingDispatcher(calls: string[]): ChapterToolCallDispatcher {
  return async ({ toolName, input }) => {
    calls.push(`${toolName}:${String((input as { chapterNumber?: unknown }).chapterNumber)}`);
    return { ok: true, summary: "章后结算完成。", data: { settlement: { status: "completed", chapterNumber: Number((input as { chapterNumber?: unknown }).chapterNumber) } } };
  };
}

async function chapterIndex(bookRoot: string): Promise<Array<{ number: number }>> {
  return JSON.parse(await readFile(join(bookRoot, "chapters", "index.json"), "utf8")) as Array<{ number: number }>;
}

describe("严格验收关闭（默认）", () => {
  it("触犯蓝图禁区只作审计问题（S1，送人工复核），正文照常保存；结果带蓝图兑现明细", async () => {
    const { projectRoot, bookRoot } = await createBook();
    const calls: string[] = [];
    const result = await commitChapter(
      { bookId: "trusted", sceneSpec, content: FORBID_TEXT },
      { root: projectRoot, bookRoot, dispatchToolCall: recordingDispatcher(calls) },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.strictAcceptance).toBe(false);
    expect(result.blueprintFulfillment?.counts.violated).toBe(1);
    expect(result.blueprintFulfillment?.modelLayer.status).toBe("skipped");
    expect(result.needsHumanReview).toBe(true);
    expect(result.auditResult.issues.some((issue) => issue.category === "蓝图禁区")).toBe(true);
    expect(result.pipelineStages.find((stage) => stage.stage === "蓝图兑现")?.status).toBe("warning");
    expect((await chapterIndex(bookRoot)).some((entry) => entry.number === 4)).toBe(true);
    expect(calls).toEqual([`${SETTLE_CHAPTER_TOOL_NAME}:4`]);
  });
});

describe("严格验收打开", () => {
  it("本书开启严格验收：触犯禁区拒绝入库（三段式说明），正文与索引不动，不派发结算", async () => {
    const { projectRoot, bookRoot } = await createBook({ strictAcceptance: true });
    const calls: string[] = [];
    const result = await commitChapter(
      { bookId: "trusted", sceneSpec, content: FORBID_TEXT },
      { root: projectRoot, bookRoot, dispatchToolCall: recordingDispatcher(calls) },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("blueprint-forbid-violated");
    expect(result.explanation).toContain("发生了什么：");
    expect(result.explanation).toContain("魔尊转世");
    expect(result.explanation).toContain("建议怎么做：");
    expect((await chapterIndex(bookRoot)).some((entry) => entry.number === 4)).toBe(false);
    expect(calls).toEqual([]);
  });

  it("没有触犯禁区时照常入库；蓝图未兑现（S2）不拒存", async () => {
    const { projectRoot, bookRoot } = await createBook({ strictAcceptance: true });
    const withMissingCharacter: SceneSpec = {
      ...sceneSpec,
      scenes: [{ ...sceneSpec.scenes[0]!, characters: ["林舟", "苏晚"] }],
    };
    const result = await commitChapter(
      { bookId: "trusted", sceneSpec: withMissingCharacter, content: CLEAN_TEXT },
      { root: projectRoot, bookRoot, dispatchToolCall: recordingDispatcher([]) },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.strictAcceptance).toBe(true);
    expect(result.blueprintFulfillment?.counts.unfulfilled).toBeGreaterThan(0);
    expect(result.needsHumanReview).toBe(true);
  });

  it("调用方显式给 strictAcceptance（工作流落盘）时覆盖本书设置", async () => {
    const { projectRoot, bookRoot } = await createBook();
    const result = await commitChapter(
      { bookId: "trusted", sceneSpec, content: FORBID_TEXT, strictAcceptance: true, fromWorkflowRun: true },
      { root: projectRoot, bookRoot, dispatchToolCall: recordingDispatcher([]) },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("blueprint-forbid-violated");
  });

  it("模型层判定的触犯（带真实证据句）同样拒存", async () => {
    const { projectRoot, bookRoot } = await createBook({ strictAcceptance: true });
    const behaviorSpec: SceneSpec = {
      ...sceneSpec,
      scenes: [{ ...sceneSpec.scenes[0]!, forbid: ["林舟不得向守门人低头哀求"] }],
    };
    const content = `${CLEAN_TEXT}\n林舟跪下哀求守门人放他过去。`;
    const result = await commitChapter(
      { bookId: "trusted", sceneSpec: behaviorSpec, content },
      {
        root: projectRoot,
        bookRoot,
        dispatchToolCall: recordingDispatcher([]),
        generateText: async () => ({ text: JSON.stringify({ items: [{ id: "s1.forbid.1", verdict: "violated", evidence: "林舟跪下哀求守门人放他过去。" }] }) }),
      },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("blueprint-forbid-violated");
  });
});

describe("new 与 revision 共用同一门禁、同一结算派发、同一结果结构", () => {
  it("两种模式都返回 commitGates / pipelineStages / settlementDispatch / auditResult，结算都走同一个 memory.settle；只有新章做蓝图兑现", async () => {
    const { projectRoot, bookRoot } = await createBook();
    const calls: string[] = [];
    const created = await commitChapter(
      { bookId: "trusted", sceneSpec, content: CLEAN_TEXT },
      { root: projectRoot, bookRoot, dispatchToolCall: recordingDispatcher(calls) },
    );
    const revised = await commitChapter(
      { mode: "revision", bookId: "trusted", chapterNumber: 4, content: `${CLEAN_TEXT}\n林舟回头望了一眼山门。` },
      { root: projectRoot, bookRoot, dispatchToolCall: recordingDispatcher(calls) },
    );
    expect(created.ok && revised.ok).toBe(true);
    if (!created.ok || !revised.ok) return;
    const shape = (result: Extract<ChapterCommitResult, { ok: true }>) => Object.keys(result)
      .filter((key) => !["blueprintFulfillment", "contextSources", "needsHumanReview", "narrativeSettlement", "gitCommit", "path", "settlementError"].includes(key))
      .sort();
    expect(shape(revised)).toEqual(shape(created));
    expect(created.mode).toBe("new");
    expect(revised.mode).toBe("revision");
    expect(created.commitGates.map((gate) => gate.id)).toEqual(["session-record", "book-config", "high-risk", "settlement-freshness"]);
    expect(revised.commitGates.map((gate) => gate.id)).toEqual(["book-config", "high-risk", "settlement-freshness"]);
    expect(calls).toEqual([`${SETTLE_CHAPTER_TOOL_NAME}:4`, `${SETTLE_CHAPTER_TOOL_NAME}:4`]);
    expect(created.blueprintFulfillment).toBeDefined();
    expect(revised.blueprintFulfillment).toBeUndefined();
  });
});

describe("工作流落盘的严格验收取值", () => {
  const recipe = (strictAcceptance?: boolean) => ({
    nodes: [{ id: "step-commit", type: "step", kind: "post-settlement", label: "落盘", enabled: true, tools: ["chapter.commit"], ...(strictAcceptance === undefined ? {} : { strictAcceptance }) }],
  });
  const state = { steps: [{ stepId: "step-commit", status: "running", tools: ["chapter.commit"] }] };
  it("落盘工序缺省即严格；显式 false 才关闭", () => {
    expect(workflowCommitStrictAcceptance({ recipe: recipe() as never, state: state as never })).toBe(true);
    expect(workflowCommitStrictAcceptance({ recipe: recipe(false) as never, state: state as never })).toBe(false);
    expect(workflowCommitStrictAcceptance({ recipe: { nodes: [] } as never, state: { steps: [] } as never })).toBe(true);
  });
});
