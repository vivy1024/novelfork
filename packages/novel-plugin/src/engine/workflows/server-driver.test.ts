import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import { startWorkflowRun, approveWorkflowStep, submitWorkflowStepOutput } from "./run-service";
import { getWorkflowRun, listWorkflowStepClaims } from "./run-store";
import type { MediaJobSettledEvent } from "../media-jobs/index.js";
import {
  buildGateScope,
  evaluateGateCondition,
  WorkflowServerDriver,
  type WorkflowRunnerExecutor,
} from "./server-driver";
import { linearRecipeToGraph, WORKFLOW_GRAPH_SCHEMA_VERSION, type WorkflowGraphRecipe } from "./workflow-graph";
import { validateWorkflowRecipes } from "./workflow-store";

const tempDirs: string[] = [];
const storages: StorageDatabase[] = [];

async function setup(): Promise<{ storage: StorageDatabase; bookRoot: string }> {
  const dir = join(tmpdir(), `novelfork-server-driver-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  storages.push(storage);
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  const now = Date.now();
  storage.sqlite.exec(`INSERT INTO book (id, name, created_at, updated_at) VALUES ('book-1', '测试书', ${now}, ${now});`);
  return { storage, bookRoot: join(dir, "book") };
}

afterEach(async () => {
  storages.splice(0).forEach((storage) => storage.close());
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function ok<T>(result: { ok: true; data: T } | { ok: false; code: string; explanation: { what: string } }): T {
  if (!result.ok) throw new Error(`${result.code}: ${result.explanation.what}`);
  return result.data;
}

/** 含 runner / gate 的图方案：起点 → 执行器 → 自动门禁 → 终点。 */
function runnerGateRecipe(patch: Partial<WorkflowGraphRecipe> = {}): WorkflowGraphRecipe {
  const [recipe] = validateWorkflowRecipes([{
    schemaVersion: WORKFLOW_GRAPH_SCHEMA_VERSION,
    id: "media-flow",
    name: "多模态流程",
    commandId: "/novel:media",
    description: "",
    status: "published",
    revision: 1,
    nodes: [
      { id: "start", type: "start", label: "开始" },
      {
        id: "gen", type: "runner", label: "生成分镜", runnerKind: "multimodal", enabled: true,
        outputPorts: [{ id: "board", mediaType: "storyboard" }],
      },
      {
        id: "check", type: "gate", label: "质量门禁", approver: "auto", enabled: true,
        conditionExpr: "candidate.score >= 80",
        outcomes: ["pass", "fail"],
      },
      { id: "end", type: "end", label: "完成" },
    ],
    edges: [
      { id: "e1", source: "start", target: "gen", kind: "next" },
      { id: "e2", source: "gen", target: "check", kind: "next" },
      { id: "e3", source: "check", target: "end", kind: "next", outcome: "pass" },
      { id: "e4", source: "check", target: "end", kind: "next" },
    ],
    resultStrategy: "formal-chapter",
    maxRetries: 1,
    ...patch,
  }]);
  return recipe!;
}

function makeDriver(storage: StorageDatabase, bookRoot: string, executor?: WorkflowRunnerExecutor, dispatches: string[] = []) {
  return new WorkflowServerDriver({
    storage: () => storage,
    resolveBookRoot: () => bookRoot,
    ...(executor ? { runnerExecutor: executor } : {}),
    narratorDispatcher: ({ step }) => {
      dispatches.push(step.stepId);
    },
  });
}

describe("evaluateGateCondition：判定表达式求值", () => {
  const scope = {
    chapter: 7,
    steps: { check: { status: "awaiting_approval" }, "gen-one": { status: "done" } },
    candidate: { score: 85, passed: true },
    candidates: {},
  };

  it("比较、逻辑与字面量", () => {
    expect(evaluateGateCondition("candidate.score >= 80", scope)).toEqual({ ok: true, value: true });
    expect(evaluateGateCondition("candidate.score < 80", scope)).toEqual({ ok: true, value: false });
    expect(evaluateGateCondition("candidate.score == 85 && candidate.passed == true", scope)).toEqual({ ok: true, value: true });
    expect(evaluateGateCondition("candidate.score == 85 && candidate.passed == false", scope)).toEqual({ ok: true, value: false });
    expect(evaluateGateCondition("!candidate.passed || candidate.score == 85", scope)).toEqual({ ok: true, value: true });
    expect(evaluateGateCondition("(candidate.score >= 80)", scope)).toEqual({ ok: true, value: true });
    expect(evaluateGateCondition("steps.check.status == 'awaiting_approval'", scope)).toEqual({ ok: true, value: true });
    expect(evaluateGateCondition("chapter == 7", scope)).toEqual({ ok: true, value: true });
    expect(evaluateGateCondition("steps.gen_one.status == 'done'", scope)).toEqual({ ok: true, value: false });
  });

  it("字符串结果原样返回（分支门禁据此选 outcome）", () => {
    expect(evaluateGateCondition("'pass'", scope)).toEqual({ ok: true, value: "pass" });
    expect(evaluateGateCondition("null", scope)).toEqual({ ok: true, value: null });
  });

  it("语法错误返回 not-ok 而不是抛错", () => {
    expect(evaluateGateCondition("candidate.score >= ", scope).ok).toBe(false);
    expect(evaluateGateCondition("", scope).ok).toBe(false);
  });

  it("悬空运算符 / 缺配对的括号 / 非法原子都是语法错误，不静默求值为 undefined", () => {
    expect(evaluateGateCondition("true &&", scope).ok).toBe(false);
    expect(evaluateGateCondition("(true", scope).ok).toBe(false);
    expect(evaluateGateCondition("!", scope).ok).toBe(false);
    expect(evaluateGateCondition("candidate.score == == 5", scope).ok).toBe(false);
    expect(evaluateGateCondition("( )", scope).ok).toBe(false);
    // 缺失路径本身不是语法错误：解析为 undefined，按真值判定（false）。
    expect(evaluateGateCondition("candidate.missing", scope)).toEqual({ ok: true, value: undefined });
  });

  it("长度与嵌套深度超限直接判不合格，深层嵌套不会栈溢出", () => {
    expect(evaluateGateCondition("true", scope)).toEqual({ ok: true, value: true });
    expect(evaluateGateCondition("true && ".repeat(400) + "true", scope).ok).toBe(false); // 超过 2000 字符
    const deep = "(".repeat(200) + "true" + ")".repeat(200);
    expect(evaluateGateCondition(deep, scope).ok).toBe(false); // 深度 200 > 64
    const bangs = "!".repeat(100) + "true";
    expect(evaluateGateCondition(bangs, scope).ok).toBe(false); // 一元嵌套同样受限
    // 深度以内的正常括号不受影响。
    expect(evaluateGateCondition("((((true))))", scope)).toEqual({ ok: true, value: true });
  });

  it("原型链路径一律取不到值；== 不做隐式类型转换", () => {
    expect(evaluateGateCondition("candidate.__proto__", scope)).toEqual({ ok: true, value: undefined });
    expect(evaluateGateCondition("candidate.constructor", scope)).toEqual({ ok: true, value: undefined });
    expect(evaluateGateCondition("steps.check.prototype", scope)).toEqual({ ok: true, value: undefined });
    // null / false / 缺失值不等于空字符串（JS 隐式转换的陷阱）。
    expect(evaluateGateCondition("candidate.missing == ''", scope)).toEqual({ ok: true, value: false });
    expect(evaluateGateCondition("null == ''", scope)).toEqual({ ok: true, value: false });
    expect(evaluateGateCondition("false == ''", scope)).toEqual({ ok: true, value: false });
    // 同类型比较与数字字符串比较保留。
    expect(evaluateGateCondition("candidate.score == 85", scope)).toEqual({ ok: true, value: true });
    expect(evaluateGateCondition("candidate.score == '85'", scope)).toEqual({ ok: true, value: true });
    expect(evaluateGateCondition("'abc' == 'abc'", scope)).toEqual({ ok: true, value: true });
    expect(evaluateGateCondition("null == null", scope)).toEqual({ ok: true, value: true });
  });
});

describe("WorkflowServerDriver：执行器节点驱动", () => {
  it("执行器自动执行并提交分镜候选，自动门禁按候选评分放行分支", async () => {
    const { storage, bookRoot } = await setup();
    // 写入自定义方案账本（导出/导入侧读的是账本）；直接启动要靠 readWorkflowRecipes 找到它，
    // 这里绕过账本，手工建运行不可行——改用 saveWorkflowRecipeToLedger 等价路径。
    const { saveWorkflowRecipeToLedger } = await import("./workflow-ledger.js");
    await saveWorkflowRecipeToLedger(bookRoot, runnerGateRecipe(), { expectedRevision: 0 });

    const executor: WorkflowRunnerExecutor = async ({ step }) => ({
      payload: {
        summary: "分镜已生成",
        frames: [{ shot: 1, description: "开场全景" }],
        score: 88,
      },
    });
    const driver = makeDriver(storage, bookRoot, executor);

    const started = await driver.startAndDrive({
      bookId: "book-1",
      recipeId: "media-flow",
      chapterNumber: 7,
      narratorId: "narrator-1",
    });
    expect(started.started).toBe(true);
    expect(started.report).not.toBeNull();

    const run = getWorkflowRun(storage, started.report!.runId)!;
    const gen = run.state.steps.find((step) => step.stepId === "gen")!;
    expect(gen.status).toBe("done");
    expect(gen.executorKind).toBe("server-runner");
    expect(gen.expectedOutput).toBe("storyboard");

    const detail = (await import("./run-service.js")).getWorkflowRunDetail(storage, run.id)!;
    const candidate = detail.candidates.find((c) => c.kind === "storyboard")!;
    expect(candidate).toBeDefined();
    expect(candidate.payload).toMatchObject({ summary: "分镜已生成", score: 88 });
    // 无审批要求的执行器提交即批准。
    expect(candidate.decision).toBe("approved");

    // 门禁：candidate.score 88 >= 80 → 为真，单结果分支自动放行且带 outcome。
    const check = run.state.steps.find((step) => step.stepId === "check")!;
    expect(check.status).toBe("done");
    expect(check.outcome).toBe("pass");
    expect(run.state.status).toBe("done");
    expect(started.report!.actions.map((a) => a.type)).toEqual(["runner_executed", "gate_auto_approved"]);
  });

  it("候选评分不足时门禁不放行，运行停在等待确认", async () => {
    const { storage, bookRoot } = await setup();
    const { saveWorkflowRecipeToLedger } = await import("./workflow-ledger.js");
    await saveWorkflowRecipeToLedger(bookRoot, runnerGateRecipe(), { expectedRevision: 0 });
    const executor: WorkflowRunnerExecutor = async () => ({
      payload: { summary: "分镜已生成", frames: [{ shot: 1 }], score: 50 },
    });
    const driver = makeDriver(storage, bookRoot, executor);
    const started = await driver.startAndDrive({ bookId: "book-1", recipeId: "media-flow", chapterNumber: 7, narratorId: "narrator-1" });
    const run = getWorkflowRun(storage, started.report!.runId)!;
    const check = run.state.steps.find((step) => step.stepId === "check")!;
    expect(check.status).toBe("awaiting_approval");
    expect(run.state.status).toBe("awaiting_approval");
    expect(started.report!.actions.some((a) => a.type === "gate_waiting")).toBe(true);

    // 作者人工放行（带分支决定）后运行照常推进。
    const approved = ok(approveWorkflowStep({ storage, runId: run.id, stepId: "check", expectedRevision: run.state.revision, outcome: "pass" }));
    expect(approved.state.status).toBe("done");
  });

  it("执行器抛错按 block 进入受阻；作者重试后下一轮驱动继续", async () => {
    const { storage, bookRoot } = await setup();
    const { saveWorkflowRecipeToLedger } = await import("./workflow-ledger.js");
    await saveWorkflowRecipeToLedger(bookRoot, runnerGateRecipe(), { expectedRevision: 0 });
    let calls = 0;
    const executor: WorkflowRunnerExecutor = async () => {
      calls += 1;
      if (calls === 1) throw new Error("生成服务不可用");
      return { payload: { summary: "分镜已生成", frames: [{ shot: 1 }], score: 90 } };
    };
    const driver = makeDriver(storage, bookRoot, executor);
    const started = await driver.startAndDrive({ bookId: "book-1", recipeId: "media-flow", chapterNumber: 7, narratorId: "narrator-1" });
    let run = getWorkflowRun(storage, started.report!.runId)!;
    expect(run.state.status).toBe("blocked");
    expect(run.state.steps.find((s) => s.stepId === "gen")!.status).toBe("failed");
    expect(started.report!.actions.some((a) => a.type === "runner_failed")).toBe(true);

    // 重试（onFailure 默认 stop，重试不自动跑）后用 onStepStateChanged 触发第二轮。
    const { retryWorkflowStep } = await import("./run-service.js");
    run = ok(retryWorkflowStep({ storage, runId: run.id, expectedRevision: run.state.revision }));
    const second = await driver.onStepStateChanged(run.id);
    run = getWorkflowRun(storage, run.id)!;
    expect(run.state.status).toBe("done");
    expect(second.outcome).not.toBe("aborted-conflict");
  });

  it("执行器产物不合校验时按工序失败进入受阻，而不是静默吞掉", async () => {
    const { storage, bookRoot } = await setup();
    const { saveWorkflowRecipeToLedger } = await import("./workflow-ledger.js");
    await saveWorkflowRecipeToLedger(bookRoot, runnerGateRecipe(), { expectedRevision: 0 });
    const executor: WorkflowRunnerExecutor = async () => ({ payload: {} }); // 没有 summary 也没有载体
    const driver = makeDriver(storage, bookRoot, executor);
    const started = await driver.startAndDrive({ bookId: "book-1", recipeId: "media-flow", chapterNumber: 7, narratorId: "narrator-1" });
    const run = getWorkflowRun(storage, started.report!.runId)!;
    expect(run.state.status).toBe("blocked");
    expect(run.state.steps.find((s) => s.stepId === "gen")!.note?.what).toContain("未通过校验");
  });

  it("没注入 runnerExecutor 时停在 running 并报告 no-executor，不伪造产物", async () => {
    const { storage, bookRoot } = await setup();
    const { saveWorkflowRecipeToLedger } = await import("./workflow-ledger.js");
    await saveWorkflowRecipeToLedger(bookRoot, runnerGateRecipe(), { expectedRevision: 0 });
    const driver = makeDriver(storage, bookRoot);
    const started = await driver.startAndDrive({ bookId: "book-1", recipeId: "media-flow", chapterNumber: 7, narratorId: "narrator-1" });
    expect(started.report!.outcome).toBe("no-executor");
    const run = getWorkflowRun(storage, started.report!.runId)!;
    expect(run.state.steps.find((s) => s.stepId === "gen")!.status).toBe("running");
    // 无任何候选产生。
    const detail = (await import("./run-service.js")).getWorkflowRunDetail(storage, run.id)!;
    expect(detail.candidates).toHaveLength(0);
  });

  it("叙述者工序派发唤醒一次（同一尝试不重复派发）", async () => {
    const { storage, bookRoot } = await setup();
    const dispatches: string[] = [];
    const driver = makeDriver(storage, bookRoot, undefined, dispatches);
    const started = await startWorkflowRun({
      storage,
      bookId: "book-1",
      bookRoot,
      recipeId: "fanqie-xuanhuan-serial",
      chapterNumber: 7,
      narratorId: "narrator-1",
    });
    const run = ok(started);
    const first = await driver.onStepStateChanged(run.id);
    expect(dispatches).toEqual(["step-context"]);
    expect(first.actions.some((a) => a.type === "narrator_dispatched")).toBe(true);
    // 再触发不重复派发同一尝试。
    const second = await driver.onStepStateChanged(run.id);
    expect(dispatches).toEqual(["step-context"]);
    expect(second.actions.some((a) => a.type === "narrator_dispatched")).toBe(false);
  });

  it("driveRun 幂等：已结束的运行返回 finished 不做任何事", async () => {
    const { storage, bookRoot } = await setup();
    const { saveWorkflowRecipeToLedger } = await import("./workflow-ledger.js");
    await saveWorkflowRecipeToLedger(bookRoot, runnerGateRecipe(), { expectedRevision: 0 });
    const executor: WorkflowRunnerExecutor = async () => ({ payload: { summary: "done", frames: [{}], score: 99 } });
    const driver = makeDriver(storage, bookRoot, executor);
    const started = await driver.startAndDrive({ bookId: "book-1", recipeId: "media-flow", chapterNumber: 7, narratorId: "narrator-1" });
    const again = await driver.driveRun(started.report!.runId);
    expect(again.outcome).toBe("finished");
    expect(again.autoStepsUsed).toBe(0);
    expect(await driver.driveRun("wfrun:missing")).toMatchObject({ outcome: "run-not-found" });
  });

  it("等待中的自动门禁不饿死并行的执行器分支（H1）", async () => {
    const { storage, bookRoot } = await setup();
    const { saveWorkflowRecipeToLedger } = await import("./workflow-ledger.js");
    // 并行结构：执行器 gen 与自动门禁 stuck 同时从起点出发；stuck 的判定表达式
    // 依赖一份永远不会出现的候选，永远等待。旧驱动会在它身上 break，gen 永远不被执行。
    const [parallel] = validateWorkflowRecipes([{
      schemaVersion: WORKFLOW_GRAPH_SCHEMA_VERSION,
      id: "parallel-gate-flow",
      name: "并行门禁流程",
      commandId: "/novel:parallel-gate",
      description: "",
      status: "published",
      revision: 1,
      nodes: [
        { id: "start", type: "start", label: "开始" },
        { id: "gen", type: "runner", label: "生成分镜", runnerKind: "multimodal", enabled: true, outputPorts: [{ id: "board", mediaType: "storyboard" }] },
        { id: "stuck", type: "gate", label: "条件门禁", approver: "auto", enabled: true, conditionExpr: "candidate.missing == true", outcomes: ["pass"] },
        { id: "join", type: "join", label: "汇合" },
        { id: "end", type: "end", label: "完成" },
      ],
      edges: [
        { id: "e1", source: "start", target: "gen", kind: "next" },
        { id: "e2", source: "start", target: "stuck", kind: "next" },
        { id: "e4", source: "gen", target: "join", kind: "next" },
        { id: "e5", source: "stuck", target: "join", kind: "next" },
        { id: "e6", source: "join", target: "end", kind: "next" },
      ],
      resultStrategy: "formal-chapter",
      maxRetries: 1,
    }]);
    await saveWorkflowRecipeToLedger(bookRoot, parallel!, { expectedRevision: 0 });

    let runnerCalls = 0;
    const executor: WorkflowRunnerExecutor = async () => {
      runnerCalls += 1;
      return { payload: { summary: "分镜已生成", frames: [{ shot: 1 }] } };
    };
    const driver = makeDriver(storage, bookRoot, executor);
    const started = await driver.startAndDrive({ bookId: "book-1", recipeId: "parallel-gate-flow", chapterNumber: 7, narratorId: "narrator-1" });
    const run = getWorkflowRun(storage, started.report!.runId)!;

    // 执行器照常执行完成；门禁按预期等待而不是阻塞驱动循环。
    expect(runnerCalls).toBe(1);
    expect(run.state.steps.find((s) => s.stepId === "gen")!.status).toBe("done");
    const stuck = run.state.steps.find((s) => s.stepId === "stuck")!;
    expect(stuck.status).toBe("awaiting_approval");
    const types = started.report!.actions.map((a) => a.type);
    expect(types).toContain("runner_executed");
    expect(types).toContain("gate_waiting");
    expect(started.report!.outcome).not.toBe("aborted-conflict");

    // 下一轮触发：执行器已完成无活可干、门禁仍等待——循环必须正常终结而不是死循环。
    const second = await driver.driveRun(run.id);
    expect(["awaiting-input", "advanced", "no-executor"]).toContain(second.outcome);
  });

  it("叙述者派发抛错不崩溃驱动循环，并允许下一次重试派发（M2）", async () => {
    const { storage, bookRoot } = await setup();
    let calls = 0;
    const driver = new WorkflowServerDriver({
      storage: () => storage,
      resolveBookRoot: () => bookRoot,
      narratorDispatcher: () => {
        calls += 1;
        if (calls === 1) throw new Error("唤醒通道暂不可用");
      },
    });
    const started = await startWorkflowRun({
      storage,
      bookId: "book-1",
      bookRoot,
      recipeId: "fanqie-xuanhuan-serial",
      chapterNumber: 7,
      narratorId: "narrator-1",
    });
    const run = ok(started);
    const first = await driver.onStepStateChanged(run.id);
    expect(first.actions.some((a) => a.type === "narrator_dispatch_failed" && a.detail!.includes("唤醒通道"))).toBe(true);
    expect(calls).toBe(1);
    // 标记已清掉：同一尝试在下一次驱动时重新派发成功。
    const second = await driver.onStepStateChanged(run.id);
    expect(calls).toBe(2);
    expect(second.actions.some((a) => a.type === "narrator_dispatched")).toBe(true);
    // 成功之后不再重复派发。
    await driver.onStepStateChanged(run.id);
    expect(calls).toBe(2);
  });
});

/** 起点 → 异步媒体执行器 → 终点。 */
function asyncMediaRecipe(): WorkflowGraphRecipe {
  const [recipe] = validateWorkflowRecipes([{
    schemaVersion: WORKFLOW_GRAPH_SCHEMA_VERSION,
    id: "async-media",
    name: "异步媒体",
    commandId: "/novel:async-media",
    description: "",
    status: "published",
    revision: 1,
    nodes: [
      { id: "start", type: "start", label: "开始" },
      {
        id: "img", type: "runner", label: "生图", runnerKind: "multimodal", enabled: true,
        outputPorts: [{ id: "out", mediaType: "image" }],
      },
      { id: "end", type: "end", label: "完成" },
    ],
    edges: [
      { id: "e1", source: "start", target: "img", kind: "next" },
      { id: "e2", source: "img", target: "end", kind: "next" },
    ],
    resultStrategy: "formal-chapter",
    maxRetries: 1,
  }]);
  return recipe!;
}

function settledEvent(jobId: string, runId: string, status: "succeeded" | "failed" | "cancelled"): MediaJobSettledEvent {
  const now = Date.now();
  return {
    job: {
      id: jobId, bookId: "book-1", assetId: "ma_test_00000001", providerId: "p", protocol: "openai-image",
      capability: "text-to-image", status, progressPct: status === "succeeded" ? 100 : 30, fingerprint: "fp",
      request: { kind: "image", title: "图", prompt: "p" }, sourceKind: "workflow-runner", sourceRunId: runId,
      sourceStepId: "img", attempt: 1, createdAt: now, updatedAt: now,
      ...(status === "failed" ? { error: { code: "X", message: "上游失败", retryable: true, explanation: { whatHappened: "上游失败", whyItMatters: "无成品", suggestedAction: "重试" } } } : {}),
    },
    asset: status === "succeeded"
      ? {
          assetId: "ma_test_00000001", bookId: "book-1", kind: "image", title: "图", status: "ready", revision: 1, prompt: "p",
          providerId: "p", protocol: "openai-image", model: "m", fingerprint: "fp", jobId, fileName: "ma_test_00000001.png",
          mimeType: "image/png", byteSize: 16, createdAt: now, updatedAt: now,
        }
      : null,
  };
}

describe("WorkflowServerDriver：异步媒体结果回流", () => {
  async function startAsyncRun() {
    const { storage, bookRoot } = await setup();
    const { saveWorkflowRecipeToLedger } = await import("./workflow-ledger.js");
    await saveWorkflowRecipeToLedger(bookRoot, asyncMediaRecipe(), { expectedRevision: 0 });
    let dispatchCount = 0;
    const jobs = new Map<string, MediaJobSettledEvent>();
    const executor: WorkflowRunnerExecutor = async () => {
      dispatchCount += 1;
      return { mode: "async-dispatched", jobId: `mj_job_${dispatchCount}` };
    };
    const driver = new WorkflowServerDriver({
      storage: () => storage,
      resolveBookRoot: () => bookRoot,
      runnerExecutor: executor,
      mediaJobLookup: (jobId) => jobs.get(jobId) ?? null,
    });
    const started = await driver.startAndDrive({ bookId: "book-1", recipeId: "async-media", chapterNumber: 1, narratorId: "narrator-1" });
    const runId = started.report!.runId;
    expect(started.report!.actions.map((a) => a.type)).toContain("runner_async_dispatched");
    return { storage, driver, runId, jobs, dispatches: () => dispatchCount };
  }

  it("暂停期间完成的成品保留，恢复后直接使用，不重新派发付费任务", async () => {
    const { storage, driver, runId, jobs, dispatches } = await startAsyncRun();
    const { pauseWorkflowRun, resumeWorkflowRun } = await import("./run-service.js");
    let run = getWorkflowRun(storage, runId)!;
    ok(pauseWorkflowRun({ storage, runId, expectedRevision: run.state.revision }));

    const event = settledEvent("mj_job_1", runId, "succeeded");
    jobs.set("mj_job_1", event);
    expect(await driver.onMediaJobSettled(event)).toBeNull();
    // 认领仍在（jobId 是持久凭据），工序仍 running
    expect(listWorkflowStepClaims(storage, runId).map((c) => c.jobId)).toEqual(["mj_job_1"]);

    run = getWorkflowRun(storage, runId)!;
    ok(resumeWorkflowRun({ storage, runId, expectedRevision: run.state.revision }));
    const report = await driver.driveRun(runId);

    expect(dispatches()).toBe(1);
    expect(report.actions.map((a) => a.type)).toContain("runner_executed");
    run = getWorkflowRun(storage, runId)!;
    expect(run.state.status).toBe("done");
    expect(listWorkflowStepClaims(storage, runId)).toEqual([]);
  });

  it("新驱动器实例（模拟重启 / 回流丢失）经 mediaJobLookup 回收已完成成品，不重复计费", async () => {
    const { storage, runId, jobs, dispatches } = await startAsyncRun();
    jobs.set("mj_job_1", settledEvent("mj_job_1", runId, "succeeded"));
    let redispatched = 0;
    const freshDriver = new WorkflowServerDriver({
      storage: () => storage,
      resolveBookRoot: () => "unused",
      runnerExecutor: async () => { redispatched += 1; return { mode: "async-dispatched", jobId: "mj_should_not_happen" }; },
      mediaJobLookup: (jobId) => jobs.get(jobId) ?? null,
    });
    const report = await freshDriver.driveRun(runId);
    expect(redispatched).toBe(0);
    expect(dispatches()).toBe(1);
    expect(report.actions.map((a) => a.type)).toContain("runner_executed");
    expect(getWorkflowRun(storage, runId)!.state.status).toBe("done");
  });

  it("提交遇到 revision 冲突时基于最新 revision 重试，成品不丢", async () => {
    const { storage, runId, jobs, dispatches } = await startAsyncRun();
    const event = settledEvent("mj_job_1", runId, "succeeded");
    const { pauseWorkflowRun, resumeWorkflowRun } = await import("./run-service.js");
    let bumped = false;
    // lookup 在驱动器读过 run 之后才被调用：这里推进 revision，让第一次提交必然冲突。
    const driver = new WorkflowServerDriver({
      storage: () => storage,
      resolveBookRoot: () => "unused",
      runnerExecutor: async () => ({ mode: "async-dispatched", jobId: "mj_should_not_happen" }),
      mediaJobLookup: (jobId) => {
        if (!bumped) {
          bumped = true;
          let run = getWorkflowRun(storage, runId)!;
          ok(pauseWorkflowRun({ storage, runId, expectedRevision: run.state.revision }));
          run = getWorkflowRun(storage, runId)!;
          ok(resumeWorkflowRun({ storage, runId, expectedRevision: run.state.revision }));
        }
        return jobId === "mj_job_1" ? event : jobs.get(jobId) ?? null;
      },
    });
    const report = await driver.driveRun(runId);
    expect(bumped).toBe(true);
    expect(report.actions.map((a) => a.type)).toContain("runner_executed");
    expect(getWorkflowRun(storage, runId)!.state.status).toBe("done");
    expect(dispatches()).toBe(1);
  });

  it("连重试后仍冲突时保留认领与结果，下一次驱动直接用成品", async () => {
    const { storage, runId, dispatches } = await startAsyncRun();
    const event = settledEvent("mj_job_1", runId, "succeeded");
    const { pauseWorkflowRun } = await import("./run-service.js");
    let lookups = 0;
    const driver = new WorkflowServerDriver({
      storage: () => storage,
      resolveBookRoot: () => "unused",
      runnerExecutor: async () => ({ mode: "async-dispatched", jobId: "mj_should_not_happen" }),
      mediaJobLookup: () => {
        lookups += 1;
        // 第一次回收时运行被暂停：提交被拒（run-paused），结果必须保留
        if (lookups === 1) {
          const run = getWorkflowRun(storage, runId)!;
          ok(pauseWorkflowRun({ storage, runId, expectedRevision: run.state.revision }));
        }
        return event;
      },
    });
    const first = await driver.driveRun(runId);
    expect(first.outcome).toBe("aborted-conflict");
    expect(listWorkflowStepClaims(storage, runId).map((c) => c.jobId)).toEqual(["mj_job_1"]);

    const { resumeWorkflowRun } = await import("./run-service.js");
    const run = getWorkflowRun(storage, runId)!;
    ok(resumeWorkflowRun({ storage, runId, expectedRevision: run.state.revision }));
    await driver.driveRun(runId);
    expect(getWorkflowRun(storage, runId)!.state.status).toBe("done");
    expect(dispatches()).toBe(1);
  });

  it("异步任务失败时上报阻塞并释放认领；已取消时只释放认领不自动重派", async () => {
    const { storage, driver, runId, jobs, dispatches } = await startAsyncRun();
    const failed = settledEvent("mj_job_1", runId, "failed");
    jobs.set("mj_job_1", failed);
    await driver.onMediaJobSettled(failed);
    const run = getWorkflowRun(storage, runId)!;
    expect(run.state.status).toBe("blocked");
    expect(listWorkflowStepClaims(storage, runId)).toEqual([]);
    expect(dispatches()).toBe(1);

    const second = await startAsyncRun();
    const cancelled = settledEvent("mj_job_1", second.runId, "cancelled");
    second.jobs.set("mj_job_1", cancelled);
    await second.driver.onMediaJobSettled(cancelled);
    expect(listWorkflowStepClaims(second.storage, second.runId)).toEqual([]);
    expect(getWorkflowRun(second.storage, second.runId)!.state.steps.find((s) => s.stepId === "img")?.status).toBe("running");
    expect(second.dispatches()).toBe(1);
  });

  it("job 成功但资产未就绪（status 非 ready）时不交付候选，上报阻塞", async () => {
    const { storage, driver, runId, jobs, dispatches } = await startAsyncRun();
    const event = settledEvent("mj_job_1", runId, "succeeded");
    const unready: MediaJobSettledEvent = {
      job: event.job,
      asset: event.asset ? { ...event.asset, status: "running" as const, fileName: undefined, mimeType: undefined, byteSize: undefined } : null,
    };
    jobs.set("mj_job_1", unready);
    await driver.onMediaJobSettled(unready);

    const run = getWorkflowRun(storage, runId)!;
    expect(run.state.status).toBe("blocked");
    // 候选未交付：工序不是 done，运行没有走到终点
    expect(run.state.steps.find((s) => s.stepId === "img")?.status).not.toBe("done");
    expect(listWorkflowStepClaims(storage, runId)).toEqual([]);
    expect(dispatches()).toBe(1);
  });

  it("资产已 ready 但没有文件名（无可用 URI）时同样不交付，上报阻塞", async () => {
    const { storage, driver, runId, jobs, dispatches } = await startAsyncRun();
    const event = settledEvent("mj_job_1", runId, "succeeded");
    const noUri: MediaJobSettledEvent = {
      job: event.job,
      asset: event.asset ? { ...event.asset, status: "ready" as const, fileName: undefined, mimeType: undefined, byteSize: undefined } : null,
    };
    jobs.set("mj_job_1", noUri);
    await driver.onMediaJobSettled(noUri);

    const run = getWorkflowRun(storage, runId)!;
    expect(run.state.status).toBe("blocked");
    expect(run.state.steps.find((s) => s.stepId === "img")?.status).not.toBe("done");
    expect(listWorkflowStepClaims(storage, runId)).toEqual([]);
    expect(dispatches()).toBe(1);
  });

  it("资产 ready 且 URI 非空时正常交付候选并推进运行", async () => {
    const { storage, driver, runId, jobs, dispatches } = await startAsyncRun();
    const event = settledEvent("mj_job_1", runId, "succeeded");
    jobs.set("mj_job_1", event);
    await driver.onMediaJobSettled(event);

    const run = getWorkflowRun(storage, runId)!;
    expect(run.state.status).toBe("done");
    expect(run.state.steps.find((s) => s.stepId === "img")?.status).toBe("done");
    expect(listWorkflowStepClaims(storage, runId)).toEqual([]);
    expect(dispatches()).toBe(1);
  });
});

describe("buildGateScope", () => {
  it("stepId 含连字符时用下划线写法也能取到", async () => {
    const { storage, bookRoot } = await setup();
    const { saveWorkflowRecipeToLedger } = await import("./workflow-ledger.js");
    await saveWorkflowRecipeToLedger(bookRoot, runnerGateRecipe(), { expectedRevision: 0 });
    const executor: WorkflowRunnerExecutor = async () => ({ payload: { summary: "s", frames: [{}], score: 1 } });
    const driver = makeDriver(storage, bookRoot, executor);
    const started = await driver.startAndDrive({ bookId: "book-1", recipeId: "media-flow", chapterNumber: 7, narratorId: "narrator-1" });
    const run = getWorkflowRun(storage, started.report!.runId)!;
    const scope = buildGateScope(storage, run);
    expect((scope.steps as Record<string, { status: string }>).gen.status).toBe("done");
    expect((scope.candidate as { score: number }).score).toBe(1);
    expect(scope.chapter).toBe(7);
  });
});
