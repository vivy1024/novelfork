/**
 * 创作工作流运行的作者侧接口：启动、查看、批准、打回、重试、跳过、取消。
 *
 * 叙述者侧只经工具（workflow.*）交互；这里只服务「写作 › 工作流」页。
 * 叙述者归属必须由宿主校验（authorizeNarrator），不接受任意 narratorId；
 * 运行必须属于路径上的书，否则一律 404，不泄露别的书的运行。
 * 所有变更都要带 expectedRevision：作者与叙述者会并发操作同一个运行，错配返回 409。
 */

import { Hono, type Context } from "hono";
import { getStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core";

import {
  approveWorkflowStep,
  cancelWorkflowRun,
  getWorkflowRunDetail,
  jumpWorkflowStep,
  pauseWorkflowRun,
  rejectWorkflowStep,
  resumeWorkflowRun,
  retryWorkflowStep,
  skipWorkflowStep,
  startWorkflowRun,
  type WorkflowRunDetail,
} from "../engine/workflows/run-service.js";
import {
  getActiveWorkflowRunForNarrator,
  getWorkflowRun,
  listWorkflowRunsForBook,
  type WorkflowRunRecord,
  type WorkflowStoreResult,
} from "../engine/workflows/run-store.js";
import type { WorkflowExplanation } from "../engine/workflows/run-state-machine.js";
import { createNoopWorkflowDriver, type WorkflowDriveReport, type WorkflowServerDriver } from "../engine/workflows/server-driver.js";

type WorkflowDriverLike = Pick<WorkflowServerDriver, "driveRun" | "onStepStateChanged" | "startAndDrive">;

export interface CreateWorkflowRunsRouterOptions {
  readonly storage?: () => StorageDatabase;
  readonly resolveBookRoot: (bookId: string) => string;
  /**
   * 叙述者是否属于这本书且当前用户有权操作。返回布尔值而不是抛错：本路由与宿主各持一份 Hono，
   * 子应用里抛出的错误不会交给宿主的错误处理，只会变成 500。
   */
  readonly authorizeNarrator: (c: Context, bookId: string, narratorId: string) => Promise<boolean>;
  /**
   * 可选服务端驱动器：注入后 start / approve / reject / retry / skip / resume 会自动触发
   * 执行器节点执行与自动门禁放行；省略时用无副作用驱动器（行为与旧版一致）。
   */
  readonly driver?: WorkflowDriverLike;
  /** 可选：运行暂停或取消时级联中断关联的异步媒体任务（Slice 2B）。 */
  readonly onRunPausedOrCancelled?: (runId: string) => void | Promise<void>;
}

function errorBody(code: string, explanation: WorkflowExplanation) {
  return { error: code, summary: `${explanation.what}。${explanation.why}。${explanation.action}。`, explanation };
}

function runSummary(run: WorkflowRunRecord) {
  return {
    id: run.id,
    chapterNumber: run.chapterNumber,
    recipeId: run.recipeId,
    recipeName: run.recipe.name,
    narratorId: run.narratorId,
    status: run.state.status,
    currentStepId: run.state.currentStepId,
    revision: run.state.revision,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
  };
}

export function serializeWorkflowRunDetail(detail: WorkflowRunDetail) {
  const { run } = detail;
  return {
    run: {
      ...runSummary(run),
      steps: run.state.steps.map((step) => {
        const recipeStep = run.recipe.nodes.find((node) => node.type === "step" && node.id === step.stepId) as { customPrompt?: string } | undefined;
        return {
          ...step,
          ...(recipeStep?.customPrompt ? { customPrompt: recipeStep.customPrompt } : {}),
        };
      }),
    },
    // 运行所用方案的快照结构：画布据此叠加各工序状态（方案之后再改也不影响这次运行）。
    graph: {
      nodes: run.recipe.nodes,
      edges: run.recipe.edges,
      ...(run.recipe.layout ? { layout: run.recipe.layout } : {}),
    },
    brief: detail.brief,
    candidates: detail.candidates,
    events: detail.events,
  };
}

async function readJson(c: Context): Promise<Record<string, unknown>> {
  const body = await c.req.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
}

function expectedRevisionOf(body: Record<string, unknown>): number | null {
  return typeof body.expectedRevision === "number" && Number.isInteger(body.expectedRevision) ? body.expectedRevision : null;
}

export function createWorkflowRunsRouter(options: CreateWorkflowRunsRouterOptions): Hono {
  const app = new Hono();
  const storage = options.storage ?? (() => getStorageDatabase());
  const driver: WorkflowDriverLike = options.driver ?? createNoopWorkflowDriver();

  function respond(c: Context, result: WorkflowStoreResult<WorkflowRunRecord>, successStatus: 200 | 201 = 200) {
    if (!result.ok) return c.json(errorBody(result.code, result.explanation), result.status);
    const detail = getWorkflowRunDetail(storage(), result.data.id);
    return c.json(detail ? serializeWorkflowRunDetail(detail) : { run: runSummary(result.data) }, successStatus);
  }

  /**
   * 变更后自动驱动（后台异步，不影响本次响应）：执行器节点与自动门禁属于服务端职责，
   * 每次作者操作完成后立即尝试推进。驱动失败不反向影响已经成功的操作。
   */
  function driveInBackground(runId: string): void {
    if (!options.driver) return;
    void driver.onStepStateChanged(runId).catch((err: unknown) => {
      console.warn("[workflow-runs] background drive failed:", err);
    });
  }

  async function respondThenDrive(c: Context, result: WorkflowStoreResult<WorkflowRunRecord>, successStatus: 200 | 201 = 200) {
    if (result.ok) driveInBackground(result.data.id);
    return respond(c, result, successStatus);
  }

  /** 运行必须属于路径上的书。 */
  function runOfBook(c: Context): WorkflowRunRecord | null {
    const run = getWorkflowRun(storage(), c.req.param("runId") ?? "");
    return run && run.bookId === c.req.param("bookId") ? run : null;
  }

  function notFound(c: Context) {
    return c.json(errorBody("run-not-found", {
      what: "找不到这个运行",
      why: "运行不存在，或不属于这本书",
      action: "刷新「工作流」页后重试",
    }), 404);
  }

  function narratorNotFound(c: Context) {
    return c.json(errorBody("narrator-not-found", {
      what: "这个叙述者不属于这本书，或你无权操作它",
      why: "工作流会约束叙述者能用的工具，只能作用在本书自己的叙述者上",
      action: "在写作页打开本书的叙述者会话后再启动",
    }), 404);
  }

  function missingRevision(c: Context) {
    return c.json(errorBody("expected-revision-required", {
      what: "缺少 expectedRevision",
      why: "作者与叙述者可能同时操作同一个运行，必须声明你看到的是哪一版",
      action: "带上页面上显示的运行版本号重试",
    }), 400);
  }

  app.get("/api/books/:bookId/workflow-runs", async (c) => {
    const bookId = c.req.param("bookId");
    const narratorId = c.req.query("narratorId")?.trim();
    let active: ReturnType<typeof serializeWorkflowRunDetail> | null = null;
    if (narratorId) {
      if (!(await options.authorizeNarrator(c, bookId, narratorId))) return narratorNotFound(c);
      const run = getActiveWorkflowRunForNarrator(storage(), narratorId);
      const detail = run && run.bookId === bookId ? getWorkflowRunDetail(storage(), run.id) : null;
      active = detail ? serializeWorkflowRunDetail(detail) : null;
    }
    return c.json({ active, recent: listWorkflowRunsForBook(storage(), bookId, 10).map(runSummary) });
  });

  app.post("/api/books/:bookId/workflow-runs", async (c) => {
    const bookId = c.req.param("bookId");
    const body = await readJson(c);
    const recipeId = typeof body.recipeId === "string" ? body.recipeId.trim() : "";
    const narratorId = typeof body.narratorId === "string" ? body.narratorId.trim() : "";
    const chapterNumber = typeof body.chapterNumber === "number" ? body.chapterNumber : Number.NaN;
    if (!recipeId || !narratorId) {
      return c.json(errorBody("invalid-request", {
        what: "缺少方案或叙述者",
        why: "启动运行要知道按哪个方案、由哪个叙述者执行",
        action: "选择方案并确认已打开本书的叙述者会话后再启动",
      }), 400);
    }
    if (!(await options.authorizeNarrator(c, bookId, narratorId))) return narratorNotFound(c);
    const recipeRev = typeof body.recipeRev === "number" && Number.isInteger(body.recipeRev) ? body.recipeRev : undefined;
    const result = await startWorkflowRun({
      storage: storage(),
      bookId,
      bookRoot: options.resolveBookRoot(bookId),
      recipeId,
      ...(recipeRev !== undefined ? { recipeRev } : {}),
      chapterNumber,
      narratorId,
    });
    return respondThenDrive(c, result, 201);
  });

  app.get("/api/books/:bookId/workflow-runs/:runId", (c) => {
    const run = runOfBook(c);
    if (!run) return notFound(c);
    const since = Number(c.req.query("since") ?? "0");
    const detail = getWorkflowRunDetail(storage(), run.id, Number.isInteger(since) && since > 0 ? since : 0);
    return detail ? c.json(serializeWorkflowRunDetail(detail)) : notFound(c);
  });

  app.post("/api/books/:bookId/workflow-runs/:runId/steps/:stepId/approve", async (c) => {
    const run = runOfBook(c);
    if (!run) return notFound(c);
    const body = await readJson(c);
    const expectedRevision = expectedRevisionOf(body);
    if (expectedRevision === null) return missingRevision(c);
    return respondThenDrive(c, approveWorkflowStep({
      storage: storage(),
      runId: run.id,
      stepId: c.req.param("stepId"),
      expectedRevision,
      ...(typeof body.note === "string" && body.note.trim() ? { note: body.note.trim() } : {}),
      ...(typeof body.outcome === "string" && body.outcome.trim() ? { outcome: body.outcome.trim() } : {}),
    }));
  });

  app.post("/api/books/:bookId/workflow-runs/:runId/steps/:stepId/reject", async (c) => {
    const run = runOfBook(c);
    if (!run) return notFound(c);
    const body = await readJson(c);
    const expectedRevision = expectedRevisionOf(body);
    if (expectedRevision === null) return missingRevision(c);
    return respondThenDrive(c, rejectWorkflowStep({
      storage: storage(),
      runId: run.id,
      stepId: c.req.param("stepId"),
      expectedRevision,
      note: typeof body.note === "string" ? body.note : "",
      ...(body.selection !== undefined ? { selection: body.selection } : {}),
    }));
  });

  for (const [action, handler] of [
    ["retry", retryWorkflowStep],
    ["skip", skipWorkflowStep],
    ["cancel", cancelWorkflowRun],
  ] as const) {
    app.post(`/api/books/:bookId/workflow-runs/:runId/${action}`, async (c) => {
      const run = runOfBook(c);
      if (!run) return notFound(c);
      const body = await readJson(c);
      const expectedRevision = expectedRevisionOf(body);
      if (expectedRevision === null) return missingRevision(c);
      const stepId = typeof body.stepId === "string" && body.stepId.trim() ? body.stepId.trim() : undefined;
      const result = handler({ storage: storage(), runId: run.id, expectedRevision, ...(stepId ? { stepId } : {}) });
      if (action === "cancel" && result.ok && options.onRunPausedOrCancelled) {
        await Promise.resolve(options.onRunPausedOrCancelled(run.id)).catch(() => {});
      }
      return respondThenDrive(c, result);
    });
  }

  app.post("/api/books/:bookId/workflow-runs/:runId/pause", async (c) => {
    const run = runOfBook(c);
    if (!run) return notFound(c);
    const body = await readJson(c);
    const expectedRevision = expectedRevisionOf(body);
    if (expectedRevision === null) return missingRevision(c);
    const result = pauseWorkflowRun({
      storage: storage(),
      runId: run.id,
      expectedRevision,
      ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
    });
    if (result.ok && options.onRunPausedOrCancelled) {
      await Promise.resolve(options.onRunPausedOrCancelled(run.id)).catch(() => {});
    }
    return respond(c, result);
  });

  app.post("/api/books/:bookId/workflow-runs/:runId/resume", async (c) => {
    const run = runOfBook(c);
    if (!run) return notFound(c);
    const body = await readJson(c);
    const expectedRevision = expectedRevisionOf(body);
    if (expectedRevision === null) return missingRevision(c);
    return respondThenDrive(c, resumeWorkflowRun({
      storage: storage(),
      runId: run.id,
      expectedRevision,
      ...(typeof body.resetFromStepId === "string" && body.resetFromStepId.trim() ? { resetFromStepId: body.resetFromStepId.trim() } : {}),
      ...(typeof body.note === "string" && body.note.trim() ? { note: body.note.trim() } : {}),
    }));
  });

  app.post("/api/books/:bookId/workflow-runs/:runId/jump", async (c) => {
    const run = runOfBook(c);
    if (!run) return notFound(c);
    const body = await readJson(c);
    const expectedRevision = expectedRevisionOf(body);
    if (expectedRevision === null) return missingRevision(c);
    const stepId = typeof body.stepId === "string" ? body.stepId.trim() : "";
    if (!stepId) {
      return c.json(errorBody("step-id-required", {
        what: "缺少目标 stepId",
        why: "跳转必须指明要跳到哪道工序",
        action: "传入目标工序的 stepId 后重试",
      }), 400);
    }
    return respondThenDrive(c, jumpWorkflowStep({
      storage: storage(),
      runId: run.id,
      expectedRevision,
      stepId,
      ...(typeof body.note === "string" && body.note.trim() ? { note: body.note.trim() } : {}),
    }));
  });

  // 显式触发服务端驱动器：执行器节点执行、自动门禁放行、叙述者派发。
  // 前端轮询或宿主定时任务可以打它兜底；返回驱动报告与最新运行详情。
  app.post("/api/books/:bookId/workflow-runs/:runId/drive", async (c) => {
    const run = runOfBook(c);
    if (!run) return notFound(c);
    const body = await readJson(c);
    const maxAutoSteps = typeof body.maxAutoSteps === "number" && Number.isInteger(body.maxAutoSteps) && body.maxAutoSteps > 0
      ? Math.min(body.maxAutoSteps, 100)
      : undefined;
    let report: WorkflowDriveReport;
    try {
      report = await driver.driveRun(run.id, maxAutoSteps !== undefined ? { maxAutoSteps } : {});
    } catch (error) {
      return c.json(errorBody("drive-failed", {
        what: `驱动运行失败：${error instanceof Error ? error.message : String(error)}`,
        why: "服务端驱动器抛出了未预期的错误",
        action: "重试；持续失败请反馈",
      }), 500);
    }
    const detail = getWorkflowRunDetail(storage(), run.id);
    return c.json({
      drive: report,
      ...(detail ? serializeWorkflowRunDetail(detail) : { run: runSummary(run) }),
    });
  });

  return app;
}
