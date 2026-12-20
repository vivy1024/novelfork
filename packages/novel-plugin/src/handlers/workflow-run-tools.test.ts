import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import * as coreModule from "@vivy1024/novelfork-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startWorkflowRun } from "../engine/workflows/run-service.js";
import { ensureNarrativeMemorySchema } from "../engine/narrative-memory/storage.js";
import { executeRuntimeDomainTool, type TrustedRuntimeBookBinding } from "./runtime-domain-tools.js";

let storage: StorageDatabase;
let testDir: string;
let binding: TrustedRuntimeBookBinding;

function context(sessionId?: string) {
  return {
    runtimeProjectId: "project-1",
    projectRoot: testDir,
    projectType: "novel",
    enabledPluginIds: ["novel"],
    resourceBindings: {},
    ...(sessionId ? { sessionId } : {}),
  } as unknown as Parameters<typeof executeRuntimeDomainTool>[3];
}

type ToolResult = { ok: boolean; error?: string; summary?: string; data?: Record<string, any> };

/** workflow.step：一个线上工具名，动作由 action 决定（current | submit | blocker）。 */
async function step(input: Record<string, unknown>, sessionId = "narrator-1"): Promise<ToolResult> {
  const result = await executeRuntimeDomainTool("workflow.step", input, binding, context(sessionId));
  if (!result) throw new Error("workflow.step 没有被分派");
  return result as ToolResult;
}

/** 读当前工序（action 缺省即 current）。 */
async function current(sessionId = "narrator-1"): Promise<ToolResult> {
  return step({ action: "current" }, sessionId);
}

async function submit(input: Record<string, unknown>, sessionId = "narrator-1"): Promise<ToolResult> {
  return step({ action: "submit", ...input }, sessionId);
}

async function block(input: Record<string, unknown>, sessionId = "narrator-1"): Promise<ToolResult> {
  return step({ action: "blocker", ...input }, sessionId);
}

/** chapter.commit：fromWorkflowRun=true 时从本运行的已确认候选取正文。 */
async function commit(input: Record<string, unknown>, sessionId = "narrator-1"): Promise<ToolResult> {
  const result = await executeRuntimeDomainTool("chapter.commit", input, binding, context(sessionId));
  if (!result) throw new Error("chapter.commit 没有被分派");
  return result as ToolResult;
}

beforeEach(async () => {
  testDir = join(tmpdir(), `novelfork-workflow-tools-${crypto.randomUUID()}`);
  await mkdir(testDir, { recursive: true });
  await writeFile(join(testDir, "book.json"), JSON.stringify({ id: "book-1", chapterWordCount: 2000 }), "utf8");
  storage = createStorageDatabase({ databasePath: join(testDir, "novelfork.db") });
  ensureNarrativeMemorySchema(storage);
  vi.spyOn(coreModule, "getStorageDatabase").mockImplementation(() => storage);
  binding = { bookId: "book-1", root: testDir };
});

afterEach(async () => {
  vi.restoreAllMocks();
  storage.close();
  await rm(testDir, { recursive: true, force: true });
});

async function startRun(narratorId = "narrator-1", bookId = "book-1") {
  const result = await startWorkflowRun({
    storage,
    bookId,
    bookRoot: testDir,
    recipeId: "fanqie-xuanhuan-serial",
    chapterNumber: 3,
    narratorId,
  });
  if (!result.ok) throw new Error(result.explanation.what);
  return result.data;
}

describe("工作流工具（叙述者侧）", () => {
  it("没有运行时 current 返回 none，提交则被拒并说明", async () => {
    const none = await current();
    expect(none.ok).toBe(true);
    expect(none.data).toMatchObject({ runStatus: "none", brief: null });
    const rejected = await submit({ runRevision: 0, kind: "other", payload: { summary: "x" } });
    expect(rejected).toMatchObject({ ok: false, error: "no-active-run" });
  });

  it("按会话定位运行，返回进度卡数据与简报；提交后返回下一道工序简报", async () => {
    const run = await startRun();
    const first = await current();
    expect(first.data).toMatchObject({
      runId: run.id,
      runRevision: 0,
      status: "running",
      currentStepId: "step-context",
      totalStepCount: 6,
    });
    expect(String(first.data!.brief)).toContain("当前工序（共 6 道）");
    expect(String(first.data!.brief)).toContain("▶ 工序 1：装配上下文与前置预检");

    const submitted = await submit({ runRevision: 0, kind: "other", payload: { summary: "上下文就绪" } });
    expect(submitted.ok).toBe(true);
    expect(submitted.summary).toContain("前提演绎与戏源判定");
    expect(submitted.data).toMatchObject({ runRevision: 1, currentStepId: "step-deduce" });
    expect(String(submitted.data!.brief)).toContain('kind="scene-deduction"');
  });

  it("版本过期时拒绝并附上最新视图，模型可据此重新对齐", async () => {
    await startRun();
    const stale = await submit({ runRevision: 9, kind: "other", payload: { summary: "x" } });
    expect(stale.ok).toBe(false);
    expect(stale.error).toBe("revision-conflict");
    expect(stale.data).toMatchObject({ runRevision: 0, currentStepId: "step-context" });
  });

  it("别的叙述者、别的书的运行都看不到", async () => {
    await startRun("narrator-2");
    expect((await current()).data).toMatchObject({ runStatus: "none" });
    await startRun("narrator-1", "other-book");
    expect((await current()).data).toMatchObject({ runStatus: "none" });
  });

  it("缺少会话标识时拒绝执行", async () => {
    const result = await executeRuntimeDomainTool("workflow.step", { action: "current" }, binding, context());
    expect(result).toMatchObject({ ok: false, error: "missing-session" });
  });

  it("未知 action 被拒并列出可用动作", async () => {
    const invalid = await step({ action: "advance" });
    expect(invalid).toMatchObject({ ok: false, error: "invalid-action" });
    expect(invalid.summary).toContain("current | list_runs | inspect_run | read_artifact | submit | blocker");
  });

  it("list_runs / inspect_run / read_artifact 可查任意运行与分页读取完整产物", async () => {
    const started = await startRun();
    const longText = "第一段。".repeat(300);
    await step({ action: "submit", runRevision: 0, kind: "other", payload: { summary: longText.slice(0, 800) } });

    const listed = await step({ action: "list_runs", limit: 10 });
    expect(listed.ok).toBe(true);
    expect((listed.data as { runs: Array<{ runId: string }> }).runs.some((r) => r.runId === started.id)).toBe(true);

    const inspected = await step({ action: "inspect_run", runId: started.id });
    expect(inspected.ok).toBe(true);
    const candidates = (inspected.data as { candidates: Array<{ candidateId: string; totalChars: number }> }).candidates;
    expect(candidates.length).toBeGreaterThanOrEqual(1);

    const part1 = await step({ action: "read_artifact", runId: started.id, candidateId: candidates[0]!.candidateId, offset: 0, limit: 100 });
    expect(part1.ok).toBe(true);
    const p1Data = part1.data as { hasMore: boolean; nextOffset: number; text: string };
    expect(p1Data.hasMore).toBe(true);
    expect(p1Data.text.length).toBe(100);

    const part2 = await step({ action: "read_artifact", runId: started.id, candidateId: candidates[0]!.candidateId, offset: p1Data.nextOffset, limit: 0 });
    expect(part2.ok).toBe(true);
    const p2Data = part2.data as { hasMore: boolean; text: string };
    expect(p2Data.hasMore).toBe(false);
    expect((p1Data.text + p2Data.text).length).toBe(candidates[0]!.totalChars);
  });

  it("报告阻塞需要三段说明；stop 策略下运行进入受阻", async () => {
    await startRun();
    const bad = await block({ runRevision: 0, what: "缺上下文", why: "", suggestion: "" });
    expect(bad.ok).toBe(false);
    const blocked = await block({ runRevision: 0, what: "缺上下文", why: "当前聚焦为空", suggestion: "请作者补写当前聚焦" });
    expect(blocked.ok).toBe(true);
    expect(blocked.data).toMatchObject({ runStatus: "blocked", status: "failed" });
    expect(blocked.summary).toContain("等待作者");
  });
});

/** 宿主解析出的委派身份：子代理会话 + 领导者 + 模板（不来自模型输入）。 */
async function callAsSubagent(toolName: string, input: Record<string, unknown>, template: string, leader = "narrator-1") {
  const ctx = { ...context("sub-1"), delegatedBy: { narratorId: leader, template } } as Parameters<typeof executeRuntimeDomainTool>[3];
  const result = await executeRuntimeDomainTool(toolName, input, binding, ctx);
  if (!result) throw new Error(`${toolName} 没有被分派`);
  return result as ToolResult;
}

async function stepAsSubagent(input: Record<string, unknown>, template: string, leader = "narrator-1") {
  return callAsSubagent("workflow.step", input, template, leader);
}

describe("工作流工具（内置子代理侧）", () => {
  const sceneSpec = {
    chapter: 3,
    title: "第三章",
    wordTarget: 2000,
    protagonistGoal: "林舟要保住这批货",
    scenes: [{ characters: ["林舟"], location: "旧码头", conflict: "交货被截", mood: "紧", outcome: "货丢了", hooks_used: [], hooks_planted: [], microBeats: ["接头人迟到", "截货人现身"], infoPayloads: ["截货人认得林舟的暗号"], valueTurn: { from: "有货", to: "失货" } }],
    constraints: [],
  };

  const deduction = {
    premiseRef: "林舟的货只认暗号不认人",
    causalChains: [{ premise: "截货者拿到了暗号", consequence: "林舟必须当场辨认", sceneIdea: "暗号对不上即翻脸" }],
    variants: [
      { sceneGoal: "交货", skeleton: "premise-derived", premiseTrace: "暗号机制决定这戏只能这么打", rejected: false },
      { sceneGoal: "绕路", skeleton: "borrowed", borrowedFrom: "常规逃避桥段", premiseTrace: "无关", rejected: true, rejectReason: "可预判" },
    ],
    survivorPick: "保住暗号对峙：机制在场",
  };

  async function toDraft() {
    let run = await startRun();
    await submit({ runRevision: run.state.revision, kind: "other", payload: { summary: "ok" } });
    const step1 = await current();
    await submit({ runRevision: step1.data!.runRevision, kind: "scene-deduction", payload: { deduction } });
    const step2 = await current();
    await submit({ runRevision: step2.data!.runRevision, kind: "scene-spec", payload: { sceneSpec } });
    run = (await import("../engine/workflows/run-store.js")).getActiveWorkflowRunForNarrator(storage, "narrator-1")!;
    expect(run.state.currentStepId).toBe("step-draft");
    return run;
  }

  it("模板对应当前工序：可提交，返回只有摘要与候选 id，不回正文", async () => {
    const run = await toDraft();
    const view = await stepAsSubagent({ action: "current" }, "nf-writer");
    expect(view.data).toMatchObject({ template: "nf-writer", assignedSteps: [{ stepId: "step-draft", kind: "prose" }] });
    // 子代理取得上游蓝图原文
    expect(JSON.stringify(view.data!.upstream)).toContain("旧码头");
    expect(String(view.data!.brief)).toContain('stepId="step-draft"');

    const submitted = await stepAsSubagent({
      action: "submit",
      runRevision: run.state.revision,
      stepId: "step-draft",
      kind: "prose",
      payload: { title: "截货", content: `林舟看着货船沉下去。${"夜".repeat(2000)}` },
    }, "nf-writer");
    expect(submitted.ok).toBe(true);
    expect(submitted.data!.candidateId).toMatch(/.+/);
    expect(JSON.stringify(submitted)).not.toContain("林舟看着货船沉下去");
    // 领导者侧：运行推进到审校，正文仍是待定候选
    const leader = await current();
    expect(leader.data).toMatchObject({ currentStepId: "step-adversarial-audit" });
  });

  it("正文候选不再按字数硬范围拒收，允许自然长度进入审校", async () => {
    const run = await toDraft();
    const short = await stepAsSubagent({
      action: "submit",
      runRevision: run.state.revision,
      stepId: "step-draft",
      kind: "prose",
      payload: { content: "短".repeat(154) },
    }, "nf-writer");
    expect(short).toMatchObject({ ok: true });
    const leader = await current();
    expect(leader.data).toMatchObject({ currentStepId: "step-adversarial-audit" });
  });

  it("模板与当前工序不对应：拒绝提交并说明", async () => {
    const run = await toDraft();
    const wrongTemplate = await stepAsSubagent({
      action: "submit",
      runRevision: run.state.revision,
      kind: "prose",
      payload: { content: "x" },
    }, "nf-continuity-auditor");
    expect(wrongTemplate).toMatchObject({ ok: false, error: "step-not-delegated" });
    const wrongStep = await stepAsSubagent({
      action: "submit",
      runRevision: run.state.revision,
      stepId: "step-adversarial-audit",
      kind: "audit",
      payload: { passed: true, summary: "x" },
    }, "nf-writer");
    expect(wrongStep).toMatchObject({ ok: false, error: "step-not-delegated" });
  });

  it("领导者在别的书上的运行：子代理看不到", async () => {
    await startRun("narrator-1", "other-book");
    const view = await stepAsSubagent({ action: "current" }, "nf-writer");
    expect(view.data).toMatchObject({ runStatus: "none" });
  });

  it("审校子代理提交不通过：运行自动打回写正文", async () => {
    const draftRun = await toDraft();
    await stepAsSubagent({
      action: "submit",
      runRevision: draftRun.state.revision,
      kind: "prose",
      payload: { content: `第一稿。${"雨".repeat(2000)}` },
    }, "nf-writer");
    const run = (await import("../engine/workflows/run-store.js")).getActiveWorkflowRunForNarrator(storage, "narrator-1")!;
    const audit = await stepAsSubagent({
      action: "submit",
      runRevision: run.state.revision,
      kind: "audit",
      payload: { passed: false, summary: "冲突没升级", issues: [{ severity: "error", description: "第二场太平" }] },
    }, "nf-continuity-auditor");
    expect(audit.ok).toBe(true);
    const leader = await current();
    expect(leader.data).toMatchObject({ currentStepId: "step-draft" });
    expect(String(leader.data!.brief)).toContain("第二场太平");
    // 被打回后返修子代理也能接写正文这道工序
    const reviser = await stepAsSubagent({ action: "current" }, "nf-reviser");
    expect(reviser.data).toMatchObject({ assignedSteps: [{ stepId: "step-draft" }] });
    expect(typeof reviser.data!.targetChapterPath).toBe("string");
    expect(String(reviser.data!.targetChapterPath)).toContain("chapters/");
  });

  it("方案 1（统一流式写盘）：执笔子代理先原生 Write 写入草稿文件，再仅提交 filePath 完成交稿", async () => {
    const draftRun = await toDraft();
    const writerBrief = await stepAsSubagent({ action: "current" }, "nf-writer");
    const targetPath = String(writerBrief.data!.targetChapterPath);
    expect(targetPath).toMatch(/^chapters\/.+\/0003_/);

    const absDraft = join(testDir, targetPath);
    await mkdir(join(absDraft, ".."), { recursive: true });
    await writeFile(absDraft, `# 第3章 破局\n\n${"风".repeat(2000)}`, "utf8");

    const submitted = await stepAsSubagent({
      action: "submit",
      runRevision: draftRun.state.revision,
      kind: "prose",
      payload: { title: "破局", filePath: targetPath },
    }, "nf-writer");
    expect(submitted.ok).toBe(true);
    expect(submitted.data?.candidateId).toBeTruthy();
  });

  it("交稿 filePath 只能是本章章节文件：索引、书内数据文件、其他章节一律拒绝，且不借镜像落盘写进去", async () => {
    const draftRun = await toDraft();
    const prose = `# 第3章 破局

${"风".repeat(2000)}`;
    await mkdir(join(testDir, "chapters"), { recursive: true });
    await writeFile(join(testDir, "chapters", "index.json"), "[]", "utf8");
    await mkdir(join(testDir, "story"), { recursive: true });
    await writeFile(join(testDir, "story", "pending_hooks.md"), "伏笔台账", "utf8");

    for (const filePath of ["chapters/index.json", "index.json", "story/pending_hooks.md", "chapters/卷01/0002_上一章.md", "chapters/_discarded/0003_旧稿.md"]) {
      // 只传 filePath：不能把书内其他文件当正文登记
      const byPath = await stepAsSubagent({
        action: "submit",
        runRevision: draftRun.state.revision,
        kind: "prose",
        payload: { title: "破局", filePath },
      }, "nf-writer");
      expect(byPath, filePath).toMatchObject({ ok: false, error: "invalid-file-path" });
      // 带 content：不能借镜像落盘把正文写到这些路径上
      const byContent = await stepAsSubagent({
        action: "submit",
        runRevision: draftRun.state.revision,
        kind: "prose",
        payload: { title: "破局", filePath, content: prose },
      }, "nf-writer");
      expect(byContent, filePath).toMatchObject({ ok: false, error: "invalid-file-path" });
    }
    expect(await readFile(join(testDir, "chapters", "index.json"), "utf8")).toBe("[]");
    expect(await readFile(join(testDir, "story", "pending_hooks.md"), "utf8")).toBe("伏笔台账");
  });
});

describe("chapter.commit 引用已确认候选落盘", () => {
  it("没有运行或正文未确认时拒绝，不会落盘", async () => {
    const none = await commit({ fromWorkflowRun: true });
    expect(none).toMatchObject({ ok: false, error: "no-active-run" });
    await startRun();
    const notApproved = await commit({ fromWorkflowRun: true });
    expect(notApproved).toMatchObject({ ok: false, error: "prose-not-approved" });
  });
});
