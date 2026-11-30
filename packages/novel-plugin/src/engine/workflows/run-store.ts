/**
 * 创作工作流运行的存取层。
 *
 * 只负责把状态机的结果落库：每次迁移在一个事务里完成「校验 revision → 写运行 →
 * 写变更的工序 → 追加事件 → 调用方的副作用（写候选 / 提交权威源）」，任何一步失败整体回滚。
 * 状态本身怎么变由 run-state-machine 决定，这里不做任何业务判断。
 *
 * 工序的静态属性（名称、类别、允许的工具、是否需要确认……）不入库，每次加载都由
 * 冻结的配方快照经 buildStepTemplates 重新派生；库里只存会变的部分（状态、次数、说明）。
 */

import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { digestProse } from "../writing-resource/prose-digest.js";
import type { NovelWorkflowRecipe } from "./novel-workflows.js";
import { linearRecipeToGraph, WORKFLOW_GRAPH_SCHEMA_VERSION, type LegacyWorkflowRecipe } from "./workflow-graph.js";
import {
  ACTIVE_WORKFLOW_RUN_STATUSES,
  buildStepTemplates,
  createRunState,
  transition,
  type WorkflowCandidateKind,
  type WorkflowExplanation,
  type WorkflowRunAction,
  type WorkflowRunEventDraft,
  type WorkflowRunState,
  type WorkflowRunStatus,
  type WorkflowStepState,
  type WorkflowStepStatus,
} from "./run-state-machine.js";

/** 运行启动时锁定的工作流与子代理版本快照（用于回溯对比与按版本解析）。 */
export interface WorkflowRunVersionSnapshot {
  readonly workflowRev: number;
  readonly stepAgentRevs: Readonly<Record<string, { readonly agentId: string; readonly rev: number }>>;
}

export interface WorkflowRunRecord {
  readonly id: string;
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly recipeId: string;
  readonly recipe: NovelWorkflowRecipe;
  readonly versionSnapshot?: WorkflowRunVersionSnapshot;
  readonly narratorId: string;
  readonly state: WorkflowRunState;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly finishedAt?: number;
}

export type WorkflowCandidateDecision = "pending" | "approved" | "rejected";

export interface WorkflowCandidateRecord {
  readonly id: string;
  readonly runId: string;
  readonly stepId: string;
  readonly kind: WorkflowCandidateKind;
  readonly payload: unknown;
  readonly submittedAt: number;
  readonly validation: unknown;
  readonly decision: WorkflowCandidateDecision;
  readonly decidedAt?: number;
  readonly reviewerNote?: string;
  readonly reviewerSelection?: unknown;
  readonly committedRef?: string;
}

export interface WorkflowRunEvent {
  readonly seq: number;
  readonly at: number;
  readonly type: string;
  readonly payload: Record<string, unknown>;
}

export type WorkflowStoreResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly code: string;
      /** HTTP 语义：400 请求不合法 / 404 找不到 / 409 状态冲突。 */
      readonly status: 400 | 404 | 409;
      readonly explanation: WorkflowExplanation;
    };

function failure<T>(code: string, status: 400 | 404 | 409, explanation: WorkflowExplanation): WorkflowStoreResult<T> {
  return { ok: false, code, status, explanation };
}

export function ensureWorkflowRunSchema(storage: StorageDatabase): void {
  storage.sqlite.exec(`
    CREATE TABLE IF NOT EXISTS "workflow_runs" (
      "id" TEXT PRIMARY KEY NOT NULL,
      "book_id" TEXT NOT NULL,
      "chapter_number" INTEGER NOT NULL,
      "recipe_id" TEXT NOT NULL,
      "recipe_snapshot_json" TEXT NOT NULL,
      "narrator_id" TEXT NOT NULL,
      "status" TEXT NOT NULL,
      "current_step_id" TEXT,
      "revision" INTEGER NOT NULL DEFAULT 0,
      "created_at" INTEGER NOT NULL,
      "updated_at" INTEGER NOT NULL,
      "finished_at" INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "idx_workflow_runs_active_narrator"
      ON "workflow_runs" ("narrator_id")
      WHERE "status" IN ('running', 'awaiting_approval', 'paused', 'blocked');
    CREATE INDEX IF NOT EXISTS "idx_workflow_runs_book"
      ON "workflow_runs" ("book_id", "created_at");
    CREATE TABLE IF NOT EXISTS "workflow_run_steps" (
      "id" TEXT PRIMARY KEY NOT NULL,
      "run_id" TEXT NOT NULL,
      "step_id" TEXT NOT NULL,
      "ordinal" INTEGER NOT NULL,
      "status" TEXT NOT NULL,
      "attempt" INTEGER NOT NULL DEFAULT 0,
      "max_attempts" INTEGER NOT NULL,
      "executor_kind" TEXT NOT NULL,
      "agent_id" TEXT,
      "subagent_ids_json" TEXT NOT NULL DEFAULT '[]',
      "started_at" INTEGER,
      "finished_at" INTEGER,
      "failure_reason" TEXT,
      "explanation_json" TEXT,
      "outcome" TEXT,
      FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "idx_workflow_run_steps_run_step"
      ON "workflow_run_steps" ("run_id", "step_id");
    CREATE TABLE IF NOT EXISTS "workflow_run_candidates" (
      "id" TEXT PRIMARY KEY NOT NULL,
      "run_id" TEXT NOT NULL,
      "step_id" TEXT NOT NULL,
      "kind" TEXT NOT NULL,
      "payload_json" TEXT NOT NULL,
      "submitted_at" INTEGER NOT NULL,
      "validation_json" TEXT,
      "decision" TEXT NOT NULL DEFAULT 'pending',
      "decided_at" INTEGER,
      "reviewer_note" TEXT,
      "reviewer_selection_json" TEXT,
      "committed_ref" TEXT,
      FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS "idx_workflow_run_candidates_step"
      ON "workflow_run_candidates" ("run_id", "step_id", "submitted_at");
    CREATE TABLE IF NOT EXISTS "workflow_run_events" (
      "id" TEXT PRIMARY KEY NOT NULL,
      "run_id" TEXT NOT NULL,
      "seq" INTEGER NOT NULL,
      "at" INTEGER NOT NULL,
      "type" TEXT NOT NULL,
      "payload_json" TEXT NOT NULL,
      FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "idx_workflow_run_events_seq"
      ON "workflow_run_events" ("run_id", "seq");
    CREATE TABLE IF NOT EXISTS "workflow_run_step_claims" (
      "run_id"      TEXT NOT NULL,
      "step_id"     TEXT NOT NULL,
      "attempt"     INTEGER NOT NULL,
      "claim_token" TEXT NOT NULL,
      "owner_id"    TEXT NOT NULL,
      "job_id"      TEXT,
      "claimed_at"  INTEGER NOT NULL,
      "lease_until" INTEGER NOT NULL,
      PRIMARY KEY ("run_id", "step_id", "attempt")
    );
    CREATE INDEX IF NOT EXISTS "idx_workflow_run_step_claims_job"
      ON "workflow_run_step_claims"("job_id");
  `);
  // 正式环境由迁移 0038 加列；这里只为未跑迁移的库兜底。
  const columns = storage.sqlite.prepare<{ name: string }>(`PRAGMA table_info("workflow_run_steps")`).all();
  if (!columns.some((column) => column.name === "outcome")) {
    storage.sqlite.exec(`ALTER TABLE "workflow_run_steps" ADD COLUMN "outcome" TEXT`);
  }
}

// ─── 行映射 ──────────────────────────────────────────────────────────────────

interface RunRow {
  id: string;
  book_id: string;
  chapter_number: number;
  recipe_id: string;
  recipe_snapshot_json: string;
  narrator_id: string;
  status: string;
  current_step_id: string | null;
  revision: number;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

interface StepRow {
  step_id: string;
  status: string;
  attempt: number;
  explanation_json: string | null;
  outcome: string | null;
}

interface CandidateRow {
  id: string;
  run_id: string;
  step_id: string;
  kind: string;
  payload_json: string;
  submitted_at: number;
  validation_json: string | null;
  decision: string;
  decided_at: number | null;
  reviewer_note: string | null;
  reviewer_selection_json: string | null;
  committed_ref: string | null;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function isExplanation(value: unknown): value is WorkflowExplanation {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.what === "string" && typeof record.why === "string" && typeof record.action === "string";
}

/** 冻结的配方快照与版本快照（兼容历史纯配方 JSON 与新增的 __versionSnapshot 字段）。 */
function parseRunSnapshot(row: RunRow): { readonly recipe: NovelWorkflowRecipe; readonly versionSnapshot?: WorkflowRunVersionSnapshot } {
  const parsed = parseJson<Record<string, unknown> | null>(row.recipe_snapshot_json, null);
  const rawSnap = parsed?.__versionSnapshot;
  const versionSnapshot =
    rawSnap && typeof rawSnap === "object" && typeof (rawSnap as { workflowRev?: unknown }).workflowRev === "number"
      ? (rawSnap as WorkflowRunVersionSnapshot)
      : undefined;
  if (parsed && Array.isArray(parsed.steps) && parsed.nodes === undefined) {
    return { recipe: linearRecipeToGraph(parsed as unknown as LegacyWorkflowRecipe), ...(versionSnapshot ? { versionSnapshot } : {}) };
  }
  if (parsed && Array.isArray(parsed.nodes) && Array.isArray(parsed.edges)) {
    const { __versionSnapshot: _ignored, ...rest } = parsed;
    return { recipe: rest as unknown as NovelWorkflowRecipe, ...(versionSnapshot ? { versionSnapshot } : {}) };
  }
  return {
    recipe: {
      schemaVersion: WORKFLOW_GRAPH_SCHEMA_VERSION,
      id: row.recipe_id,
      name: row.recipe_id,
      commandId: row.recipe_id,
      description: "",
      status: "published",
      revision: 0,
      nodes: [],
      edges: [],
      resultStrategy: "formal-chapter",
      maxRetries: 0,
    },
    ...(versionSnapshot ? { versionSnapshot } : {}),
  };
}

function toRecord(storage: StorageDatabase, row: RunRow): WorkflowRunRecord {
  const { recipe, versionSnapshot } = parseRunSnapshot(row);
  const persisted = new Map(
    storage.sqlite
      .prepare<StepRow>(`SELECT step_id, status, attempt, explanation_json, outcome FROM workflow_run_steps WHERE run_id = ?`)
      .all(row.id)
      .map((step) => [step.step_id, step]),
  );
  // 审校自动打回的轮数由事件派生：能派生的状态不另存。
  const autoReturns = new Map<string, number>();
  for (const event of storage.sqlite
    .prepare<{ payload_json: string }>(`SELECT payload_json FROM workflow_run_events WHERE run_id = ? AND type = 'step_auto_returned'`)
    .all(row.id)) {
    const stepId = parseJson<{ stepId?: unknown }>(event.payload_json, {}).stepId;
    if (typeof stepId === "string") autoReturns.set(stepId, (autoReturns.get(stepId) ?? 0) + 1);
  }
  const steps: WorkflowStepState[] = buildStepTemplates(recipe).map((template) => {
    const saved = persisted.get(template.stepId);
    const rounds = autoReturns.get(template.stepId);
    const withRounds = rounds ? { ...template, autoReturns: rounds } : template;
    if (!saved) return withRounds;
    const note = parseJson<unknown>(saved.explanation_json, null);
    return {
      ...withRounds,
      status: saved.status as WorkflowStepStatus,
      attempt: saved.attempt,
      ...(isExplanation(note) ? { note } : {}),
      ...(saved.outcome !== null ? { outcome: saved.outcome } : {}),
    };
  });
  return {
    id: row.id,
    bookId: row.book_id,
    chapterNumber: row.chapter_number,
    recipeId: row.recipe_id,
    recipe,
    ...(versionSnapshot ? { versionSnapshot } : {}),
    narratorId: row.narrator_id,
    state: {
      status: row.status as WorkflowRunStatus,
      currentStepId: row.current_step_id,
      revision: row.revision,
      steps,
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.finished_at !== null ? { finishedAt: row.finished_at } : {}),
  };
}

function toCandidate(row: CandidateRow): WorkflowCandidateRecord {
  return {
    id: row.id,
    runId: row.run_id,
    stepId: row.step_id,
    kind: row.kind as WorkflowCandidateKind,
    payload: parseJson<unknown>(row.payload_json, null),
    submittedAt: row.submitted_at,
    validation: parseJson<unknown>(row.validation_json, null),
    decision: row.decision as WorkflowCandidateDecision,
    ...(row.decided_at !== null ? { decidedAt: row.decided_at } : {}),
    ...(row.reviewer_note !== null ? { reviewerNote: row.reviewer_note } : {}),
    ...(row.reviewer_selection_json !== null ? { reviewerSelection: parseJson<unknown>(row.reviewer_selection_json, null) } : {}),
    ...(row.committed_ref !== null ? { committedRef: row.committed_ref } : {}),
  };
}

// ─── 读 ──────────────────────────────────────────────────────────────────────

export function getWorkflowRun(storage: StorageDatabase, runId: string): WorkflowRunRecord | null {
  ensureWorkflowRunSchema(storage);
  const row = storage.sqlite.prepare<RunRow>(`SELECT * FROM workflow_runs WHERE id = ?`).get(runId);
  return row ? toRecord(storage, row) : null;
}

/** 叙述者当前进行中的运行（运行中 / 等待确认 / 受阻）。一个叙述者至多一个。 */
export function getActiveWorkflowRunForNarrator(storage: StorageDatabase, narratorId: string): WorkflowRunRecord | null {
  ensureWorkflowRunSchema(storage);
  const placeholders = ACTIVE_WORKFLOW_RUN_STATUSES.map(() => "?").join(", ");
  const row = storage.sqlite
    .prepare<RunRow>(`SELECT * FROM workflow_runs WHERE narrator_id = ? AND status IN (${placeholders}) LIMIT 1`)
    .get(narratorId, ...ACTIVE_WORKFLOW_RUN_STATUSES);
  return row ? toRecord(storage, row) : null;
}

export function listWorkflowRunsForBook(storage: StorageDatabase, bookId: string, limit = 20): WorkflowRunRecord[] {
  ensureWorkflowRunSchema(storage);
  return storage.sqlite
    .prepare<RunRow>(`SELECT * FROM workflow_runs WHERE book_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(bookId, limit)
    .map((row) => toRecord(storage, row));
}

/**
 * 一本书上进行中的运行（运行中 / 等待确认 / 受阻），最近的在前。
 *
 * 工人与子代理没有自己的运行行，闸门要靠它判断「这本书现在有没有在跑」。
 * 上限取小值：同一本书并行多条运行属反常，调用方只需要知道有没有、以及取一条做说明。
 */
export function listActiveWorkflowRunsForBook(storage: StorageDatabase, bookId: string, limit = 5): WorkflowRunRecord[] {
  ensureWorkflowRunSchema(storage);
  const placeholders = ACTIVE_WORKFLOW_RUN_STATUSES.map(() => "?").join(", ");
  return storage.sqlite
    .prepare<RunRow>(
      `SELECT * FROM workflow_runs WHERE book_id = ? AND status IN (${placeholders}) ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(bookId, ...ACTIVE_WORKFLOW_RUN_STATUSES, limit)
    .map((row) => toRecord(storage, row));
}

export function listWorkflowRunEvents(storage: StorageDatabase, runId: string, sinceSeq = 0): WorkflowRunEvent[] {
  ensureWorkflowRunSchema(storage);
  return storage.sqlite
    .prepare<{ seq: number; at: number; type: string; payload_json: string }>(
      `SELECT seq, at, type, payload_json FROM workflow_run_events WHERE run_id = ? AND seq > ? ORDER BY seq`,
    )
    .all(runId, sinceSeq)
    .map((row) => ({ seq: row.seq, at: row.at, type: row.type, payload: parseJson<Record<string, unknown>>(row.payload_json, {}) }));
}

export function listWorkflowRunCandidates(storage: StorageDatabase, runId: string): WorkflowCandidateRecord[] {
  ensureWorkflowRunSchema(storage);
  return storage.sqlite
    .prepare<CandidateRow>(`SELECT * FROM workflow_run_candidates WHERE run_id = ? ORDER BY submitted_at, rowid`)
    .all(runId)
    .map(toCandidate);
}

/** 某道工序最近一次提交的候选。 */
export function getLatestCandidate(
  storage: StorageDatabase,
  runId: string,
  stepId: string,
): WorkflowCandidateRecord | null {
  ensureWorkflowRunSchema(storage);
  const row = storage.sqlite
    .prepare<CandidateRow>(
      `SELECT * FROM workflow_run_candidates WHERE run_id = ? AND step_id = ? ORDER BY submitted_at DESC, rowid DESC LIMIT 1`,
    )
    .get(runId, stepId);
  return row ? toCandidate(row) : null;
}

/** 本运行里最近一份还在等待决定的某类候选（如审校前后的正文）。 */
export function getLatestPendingCandidate(
  storage: StorageDatabase,
  runId: string,
  kind: WorkflowCandidateKind,
): WorkflowCandidateRecord | null {
  ensureWorkflowRunSchema(storage);
  const row = storage.sqlite
    .prepare<CandidateRow>(
      `SELECT * FROM workflow_run_candidates WHERE run_id = ? AND kind = ? AND decision = 'pending'
       ORDER BY submitted_at DESC, rowid DESC LIMIT 1`,
    )
    .get(runId, kind);
  return row ? toCandidate(row) : null;
}

/** 本运行里最近一份某类候选（不论决定）。 */
export function getLatestCandidateOfKind(
  storage: StorageDatabase,
  runId: string,
  kind: WorkflowCandidateKind,
): WorkflowCandidateRecord | null {
  ensureWorkflowRunSchema(storage);
  const row = storage.sqlite
    .prepare<CandidateRow>(
      `SELECT * FROM workflow_run_candidates WHERE run_id = ? AND kind = ? ORDER BY submitted_at DESC, rowid DESC LIMIT 1`,
    )
    .get(runId, kind);
  return row ? toCandidate(row) : null;
}

/** 本运行里最近一份已批准的某类候选（如已批准的正文）。 */
export function getLatestApprovedCandidate(
  storage: StorageDatabase,
  runId: string,
  kind: WorkflowCandidateKind,
): WorkflowCandidateRecord | null {
  ensureWorkflowRunSchema(storage);
  const row = storage.sqlite
    .prepare<CandidateRow>(
      `SELECT * FROM workflow_run_candidates WHERE run_id = ? AND kind = ? AND decision = 'approved'
       ORDER BY decided_at DESC, rowid DESC LIMIT 1`,
    )
    .get(runId, kind);
  return row ? toCandidate(row) : null;
}

// ─── 写 ──────────────────────────────────────────────────────────────────────

function appendEvents(storage: StorageDatabase, runId: string, events: readonly WorkflowRunEventDraft[], at: number): void {
  if (events.length === 0) return;
  const last = storage.sqlite
    .prepare<{ seq: number | null }>(`SELECT MAX(seq) AS seq FROM workflow_run_events WHERE run_id = ?`)
    .get(runId);
  let seq = last?.seq ?? 0;
  const insert = storage.sqlite.prepare(
    `INSERT INTO workflow_run_events (id, run_id, seq, at, type, payload_json) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const event of events) {
    seq += 1;
    insert.run(`${runId}:ev:${seq}`, runId, seq, at, event.type, JSON.stringify(event.payload));
  }
}

function writeSteps(
  storage: StorageDatabase,
  runId: string,
  previous: readonly WorkflowStepState[] | null,
  next: readonly WorkflowStepState[],
  at: number,
): void {
  const upsert = storage.sqlite.prepare(`
    INSERT INTO workflow_run_steps
      (id, run_id, step_id, ordinal, status, attempt, max_attempts, executor_kind, agent_id, started_at, finished_at, failure_reason, explanation_json, outcome)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (run_id, step_id) DO UPDATE SET
      status = excluded.status,
      attempt = excluded.attempt,
      started_at = COALESCE(workflow_run_steps.started_at, excluded.started_at),
      finished_at = excluded.finished_at,
      failure_reason = excluded.failure_reason,
      explanation_json = excluded.explanation_json,
      outcome = excluded.outcome
  `);
  next.forEach((step, index) => {
    const before = previous?.[index];
    const changed = !before
      || before.status !== step.status
      || before.attempt !== step.attempt
      || before.note !== step.note
      || before.outcome !== step.outcome;
    if (!changed) return;
    const finished = step.status === "done" || step.status === "skipped" || step.status === "bypassed" || step.status === "failed";
    upsert.run(
      `${runId}:step:${step.stepId}`,
      runId,
      step.stepId,
      step.ordinal,
      step.status,
      step.attempt,
      step.maxAttempts,
      step.executorKind,
      step.agentId ?? null,
      step.status === "pending" ? null : at,
      finished ? at : null,
      step.status === "failed" ? step.note?.what ?? null : null,
      step.note ? JSON.stringify(step.note) : null,
      step.outcome ?? null,
    );
  });
}

export interface CreateWorkflowRunInput {
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly recipe: NovelWorkflowRecipe;
  readonly versionSnapshot?: WorkflowRunVersionSnapshot;
  readonly narratorId: string;
  readonly now?: number;
}

export function createWorkflowRun(storage: StorageDatabase, input: CreateWorkflowRunInput): WorkflowStoreResult<WorkflowRunRecord> {
  ensureWorkflowRunSchema(storage);
  if (!Number.isInteger(input.chapterNumber) || input.chapterNumber < 1) {
    return failure("invalid-chapter", 400, {
      what: `章号「${String(input.chapterNumber)}」不合法`,
      why: "工作流按章推进，必须落在某一章上",
      action: "传入正整数章号",
    });
  }
  const existing = getActiveWorkflowRunForNarrator(storage, input.narratorId);
  if (existing) {
    return failure("active-run-exists", 409, {
      what: `这个叙述者已有进行中的运行（第 ${existing.chapterNumber} 章 · ${existing.recipe.name}）`,
      why: "同一个叙述者同时推进两个运行，工序简报与工具限制会互相打架",
      action: "先在「工作流」页完成或取消当前运行，再启动新的",
    });
  }
  const initial = createRunState(input.recipe);
  if (!initial.ok) return failure(initial.code, 400, initial.explanation);

  const now = input.now ?? Date.now();
  const id = `wfrun:${crypto.randomUUID()}`;
  storage.sqlite.transaction(() => {
    storage.sqlite
      .prepare(`
        INSERT INTO workflow_runs
          (id, book_id, chapter_number, recipe_id, recipe_snapshot_json, narrator_id, status, current_step_id, revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      `)
      .run(
        id,
        input.bookId,
        input.chapterNumber,
        input.recipe.id,
        JSON.stringify(
          input.versionSnapshot
            ? { ...input.recipe, __versionSnapshot: input.versionSnapshot }
            : input.recipe,
        ),
        input.narratorId,
        initial.state.status,
        initial.state.currentStepId,
        now,
        now,
      );
    writeSteps(storage, id, null, initial.state.steps, now);
    appendEvents(storage, id, initial.events, now);
  })();
  const created = getWorkflowRun(storage, id);
  if (!created) {
    return failure("create-failed", 409, { what: "运行创建后读不回来", why: "写入未生效", action: "重试启动" });
  }
  return { ok: true, data: created };
}

export interface WorkflowTransitionEffects {
  /** 在同一事务内执行（写候选、提交权威源等）；抛错则整体回滚。 */
  readonly beforeCommit?: (context: { readonly run: WorkflowRunRecord; readonly next: WorkflowRunState }) => void;
  readonly extraEvents?: readonly WorkflowRunEventDraft[];
}

/**
 * 对运行执行一个动作并落库。expectedRevision 与库里不一致时返回 409：
 * 说明别人（作者或模型）刚改过这个运行，调用方应重读后再决定。
 */
export function applyWorkflowAction(
  storage: StorageDatabase,
  runId: string,
  expectedRevision: number | undefined,
  action: WorkflowRunAction,
  effects: WorkflowTransitionEffects = {},
  now: number = Date.now(),
): WorkflowStoreResult<WorkflowRunRecord> {
  ensureWorkflowRunSchema(storage);
  // 用容器承接事务内的早退结果：闭包内赋值不会被 TS 的控制流收窄看到。
  const early: { value: WorkflowStoreResult<WorkflowRunRecord> | null } = { value: null };
  try {
    storage.sqlite.transaction(() => {
      const run = getWorkflowRun(storage, runId);
      if (!run) {
        early.value = failure("run-not-found", 404, {
          what: `找不到运行 ${runId}`,
          why: "运行可能已被删除，或 id 有误",
          action: "刷新「工作流」页，按页面上的运行重新操作",
        });
        return;
      }
      if (expectedRevision !== undefined && expectedRevision !== run.state.revision) {
        early.value = failure("revision-conflict", 409, {
          what: `运行已被更新（你看到的是第 ${expectedRevision} 版，现在是第 ${run.state.revision} 版）`,
          why: "作者的操作和叙述者的提交可能同时发生，按旧版本操作会覆盖对方刚做的决定",
          action: "重新读取运行状态后再操作",
        });
        return;
      }
      const result = transition(run.recipe, run.state, action);
      if (!result.ok) {
        early.value = failure(result.code, 409, result.explanation);
        return;
      }
      const next = result.state;
      effects.beforeCommit?.({ run, next });
      const finished = next.status === "done" || next.status === "cancelled";
      const updated = storage.sqlite
        .prepare(`
          UPDATE workflow_runs
          SET status = ?, current_step_id = ?, revision = ?, updated_at = ?, finished_at = ?
          WHERE id = ? AND revision = ?
        `)
        .run(next.status, next.currentStepId, next.revision, now, finished ? now : null, runId, run.state.revision);
      if (Number(updated.changes) !== 1) throw new Error("revision-race");
      writeSteps(storage, runId, run.state.steps, next.steps, now);
      appendEvents(storage, runId, [...(effects.extraEvents ?? []), ...result.events], now);
      // 运行结束：正文候选不再参与任何闸门，压成摘要与指纹（同一事务，失败整体回滚）。
      if (finished) compactProseCandidatesOfRun(storage, runId, now);
    })();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failure("transition-failed", 409, {
      what: "这次操作没有生效，运行保持原样",
      why: message,
      action: "重新读取运行状态后再试",
    });
  }
  if (early.value) return early.value;
  const reloaded = getWorkflowRun(storage, runId);
  return reloaded
    ? { ok: true, data: reloaded }
    : failure("run-not-found", 404, { what: "运行更新后读不回来", why: "数据不一致", action: "刷新后重试" });
}

// ─── 候选 ────────────────────────────────────────────────────────────────────

export interface InsertCandidateInput {
  readonly runId: string;
  readonly stepId: string;
  readonly kind: WorkflowCandidateKind;
  readonly payload: unknown;
  readonly validation: unknown;
  readonly now?: number;
}

export function insertWorkflowCandidate(storage: StorageDatabase, input: InsertCandidateInput): string {
  ensureWorkflowRunSchema(storage);
  const id = `wfcand:${crypto.randomUUID()}`;
  storage.sqlite
    .prepare(`
      INSERT INTO workflow_run_candidates (id, run_id, step_id, kind, payload_json, submitted_at, validation_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    .run(id, input.runId, input.stepId, input.kind, JSON.stringify(input.payload ?? null), input.now ?? Date.now(), JSON.stringify(input.validation ?? null));
  return id;
}

export interface DecideCandidateInput {
  readonly candidateId: string;
  readonly decision: "approved" | "rejected";
  readonly note?: string;
  readonly selection?: unknown;
  readonly committedRef?: string;
  readonly now?: number;
}

export function decideWorkflowCandidate(storage: StorageDatabase, input: DecideCandidateInput): void {
  ensureWorkflowRunSchema(storage);
  storage.sqlite
    .prepare(`
      UPDATE workflow_run_candidates
      SET decision = ?, decided_at = ?, reviewer_note = ?, reviewer_selection_json = ?, committed_ref = ?
      WHERE id = ?
    `)
    .run(
      input.decision,
      input.now ?? Date.now(),
      input.note ?? null,
      input.selection === undefined ? null : JSON.stringify(input.selection),
      input.committedRef ?? null,
      input.candidateId,
    );
}

// ─── 数据库级原子认领租约（防多模态 runner 重复计费） ────────────────────────

export interface WorkflowStepClaimRecord {
  readonly runId: string;
  readonly stepId: string;
  readonly attempt: number;
  readonly claimToken: string;
  readonly ownerId: string;
  readonly jobId?: string;
  readonly claimedAt: number;
  readonly leaseUntil: number;
}

interface StepClaimRow {
  run_id: string;
  step_id: string;
  attempt: number;
  claim_token: string;
  owner_id: string;
  job_id: string | null;
  claimed_at: number;
  lease_until: number;
}

function rowToStepClaim(row: StepClaimRow): WorkflowStepClaimRecord {
  return {
    runId: row.run_id,
    stepId: row.step_id,
    attempt: row.attempt,
    claimToken: row.claim_token,
    ownerId: row.owner_id,
    ...(row.job_id ? { jobId: row.job_id } : {}),
    claimedAt: row.claimed_at,
    leaseUntil: row.lease_until,
  };
}

/**
 * 原子认领 (run_id, step_id, attempt)：
 * - 尚无认领行时插入并返回 { acquired: true, claim }；
 * - 若已存在且未过期（或已绑定异步 job_id），直接返回 { acquired: false, existing }；
 * - 若未绑定 job_id 且租约已过期（进程异常退出），原子抢占接管。
 */
export function tryClaimWorkflowStep(
  storage: StorageDatabase,
  input: {
    readonly runId: string;
    readonly stepId: string;
    readonly attempt: number;
    readonly ownerId: string;
    readonly leaseMs?: number;
    readonly now?: number;
  },
): { readonly acquired: true; readonly claim: WorkflowStepClaimRecord } | { readonly acquired: false; readonly existing: WorkflowStepClaimRecord } {
  ensureWorkflowRunSchema(storage);
  const now = input.now ?? Date.now();
  const leaseUntil = now + Math.max(1_000, input.leaseMs ?? 120_000);
  const claimToken = `wfclaim:${crypto.randomUUID()}`;

  return storage.sqlite.transaction(() => {
    const inserted = storage.sqlite
      .prepare(`
        INSERT OR IGNORE INTO "workflow_run_step_claims"
          ("run_id", "step_id", "attempt", "claim_token", "owner_id", "job_id", "claimed_at", "lease_until")
        VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
      `)
      .run(input.runId, input.stepId, input.attempt, claimToken, input.ownerId, now, leaseUntil);
    if (Number(inserted.changes) === 1) {
      return {
        acquired: true as const,
        claim: {
          runId: input.runId,
          stepId: input.stepId,
          attempt: input.attempt,
          claimToken,
          ownerId: input.ownerId,
          claimedAt: now,
          leaseUntil,
        },
      };
    }

    const existing = storage.sqlite
      .prepare<StepClaimRow>(`SELECT * FROM "workflow_run_step_claims" WHERE "run_id" = ? AND "step_id" = ? AND "attempt" = ?`)
      .get(input.runId, input.stepId, input.attempt);
    if (existing && !existing.job_id && existing.lease_until <= now) {
      const taken = storage.sqlite
        .prepare(`
          UPDATE "workflow_run_step_claims"
          SET "claim_token" = ?, "owner_id" = ?, "claimed_at" = ?, "lease_until" = ?
          WHERE "run_id" = ? AND "step_id" = ? AND "attempt" = ? AND "job_id" IS NULL AND "lease_until" <= ?
        `)
        .run(claimToken, input.ownerId, now, leaseUntil, input.runId, input.stepId, input.attempt, now);
      if (Number(taken.changes) === 1) {
        return {
          acquired: true as const,
          claim: {
            runId: input.runId,
            stepId: input.stepId,
            attempt: input.attempt,
            claimToken,
            ownerId: input.ownerId,
            claimedAt: now,
            leaseUntil,
          },
        };
      }
    }

    const latest = storage.sqlite
      .prepare<StepClaimRow>(`SELECT * FROM "workflow_run_step_claims" WHERE "run_id" = ? AND "step_id" = ? AND "attempt" = ?`)
      .get(input.runId, input.stepId, input.attempt)!;
    return { acquired: false as const, existing: rowToStepClaim(latest) };
  })();
}

export function bindJobToWorkflowStepClaim(
  storage: StorageDatabase,
  input: {
    readonly runId: string;
    readonly stepId: string;
    readonly attempt: number;
    readonly claimToken: string;
    readonly jobId: string;
    readonly leaseMs?: number;
    readonly now?: number;
  },
): boolean {
  ensureWorkflowRunSchema(storage);
  const now = input.now ?? Date.now();
  const leaseUntil = now + Math.max(60_000, input.leaseMs ?? 3_600_000);
  const res = storage.sqlite
    .prepare(`
      UPDATE "workflow_run_step_claims"
      SET "job_id" = ?, "lease_until" = ?
      WHERE "run_id" = ? AND "step_id" = ? AND "attempt" = ? AND "claim_token" = ?
    `)
    .run(input.jobId, leaseUntil, input.runId, input.stepId, input.attempt, input.claimToken);
  return Number(res.changes) === 1;
}

export function releaseWorkflowStepClaim(
  storage: StorageDatabase,
  input: {
    readonly runId: string;
    readonly stepId: string;
    readonly attempt: number;
    readonly claimToken?: string;
  },
): void {
  ensureWorkflowRunSchema(storage);
  if (input.claimToken) {
    storage.sqlite
      .prepare(`DELETE FROM "workflow_run_step_claims" WHERE "run_id" = ? AND "step_id" = ? AND "attempt" = ? AND "claim_token" = ?`)
      .run(input.runId, input.stepId, input.attempt, input.claimToken);
  } else {
    storage.sqlite
      .prepare(`DELETE FROM "workflow_run_step_claims" WHERE "run_id" = ? AND "step_id" = ? AND "attempt" = ?`)
      .run(input.runId, input.stepId, input.attempt);
  }
}

export function getWorkflowStepClaimByJobId(storage: StorageDatabase, jobId: string): WorkflowStepClaimRecord | null {
  ensureWorkflowRunSchema(storage);
  const row = storage.sqlite
    .prepare<StepClaimRow>(`SELECT * FROM "workflow_run_step_claims" WHERE "job_id" = ? LIMIT 1`)
    .get(jobId);
  return row ? rowToStepClaim(row) : null;
}

export function listWorkflowStepClaims(storage: StorageDatabase, runId: string): WorkflowStepClaimRecord[] {
  ensureWorkflowRunSchema(storage);
  const rows = storage.sqlite
    .prepare<StepClaimRow>(`SELECT * FROM "workflow_run_step_claims" WHERE "run_id" = ?`)
    .all(runId);
  return rows.map(rowToStepClaim);
}

// ─── 结束后的正文候选压缩 ─────────────────────────────────────────────────────

/**
 * 压缩后的正文候选 payload：只留标题、指纹与首尾摘录。
 *
 * 运行进行中，落盘闸门要用已批准正文的全文（fromWorkflowRun 取正文、内容不一致拦截），
 * 所以候选在运行期间始终保留全文。运行结束（done / cancelled）后状态机不再接受任何动作，
 * 闸门只看进行中的运行，全文不再有用途：被打回 / 作废的版本只是历史，已批准的那份
 * 已落盘到章节文件（章节文件是正文权威）。保留全文只会让每一版正文在库里永久多一份副本。
 */
export interface CompactedProsePayload {
  readonly title?: string;
  readonly compacted: {
    readonly sha256: string;
    readonly bytes: number;
    readonly chars: number;
    readonly head: string;
    readonly tail: string;
    readonly at: number;
  };
}

export function isCompactedProsePayload(payload: unknown): payload is CompactedProsePayload {
  if (!payload || typeof payload !== "object") return false;
  const compacted = (payload as Record<string, unknown>).compacted;
  return Boolean(compacted) && typeof compacted === "object" && typeof (compacted as Record<string, unknown>).sha256 === "string";
}

function compactProsePayload(payloadJson: string, at: number): string | null {
  const payload = parseJson<Record<string, unknown> | null>(payloadJson, null);
  if (!payload || typeof payload.content !== "string") return null;
  const digest = digestProse(payload.content);
  const compacted: CompactedProsePayload = {
    ...(typeof payload.title === "string" && payload.title ? { title: payload.title } : {}),
    compacted: { sha256: digest.sha256, bytes: digest.bytes, chars: digest.chars, head: digest.head, tail: digest.tail, at },
  };
  return JSON.stringify(compacted);
}

const TERMINAL_RUN_STATUSES = ["done", "cancelled"] as const;
const PROSE_LANDING_TOOLS = new Set(["chapter.commit"]);

/**
 * 已批准的正文能否压缩：只有运行正常完成、且落盘工序（工具含 chapter.commit）
 * 已完成时，章节文件里才一定有它。取消的运行、没有落盘工序的方案，已批准正文可能是唯一一份，保留全文。
 */
function approvedProseLanded(storage: StorageDatabase, runId: string): boolean {
  const run = getWorkflowRun(storage, runId);
  if (!run || run.state.status !== "done") return false;
  return run.state.steps.some((step) => step.status === "done" && step.tools.some((tool) => PROSE_LANDING_TOOLS.has(tool)));
}

/** 只压缩已结束运行里仍带全文的正文候选；进行中的运行一律不动。返回压缩条数。 */
function compactProseCandidatesOfRun(storage: StorageDatabase, runId: string, at: number): number {
  const rows = storage.sqlite
    .prepare<{ id: string; decision: string; payload_json: string }>(
      `SELECT c.id, c.decision, c.payload_json FROM workflow_run_candidates c
       JOIN workflow_runs r ON r.id = c.run_id
       WHERE c.run_id = ? AND c.kind = 'prose' AND r.status IN ('done', 'cancelled')`,
    )
    .all(runId);
  const update = storage.sqlite.prepare(`UPDATE workflow_run_candidates SET payload_json = ? WHERE id = ?`);
  let landed: boolean | undefined;
  let count = 0;
  for (const row of rows) {
    if (row.decision === "approved" && !(landed ??= approvedProseLanded(storage, runId))) continue;
    const next = compactProsePayload(row.payload_json, at);
    if (next === null) continue;
    update.run(next, row.id);
    count += 1;
  }
  return count;
}

export interface WorkflowCandidateCompactionReport {
  readonly dryRun: boolean;
  /** 涉及的已结束运行数。 */
  readonly runs: number;
  /** 可压缩（dryRun）/ 已压缩的正文候选数，按决定分。 */
  readonly candidates: { readonly approved: number; readonly rejected: number; readonly pending: number };
  readonly bytesBefore: number;
  readonly bytesAfter: number;
}

/**
 * 存量压缩：把已结束运行里仍带全文的正文候选压成摘要与指纹。
 * dryRun（默认）只统计不写；正式执行在一个事务里完成。进行中的运行不受影响。
 */
export function compactFinishedWorkflowProseCandidates(
  storage: StorageDatabase,
  options: { readonly dryRun?: boolean; readonly bookId?: string; readonly now?: number } = {},
): WorkflowCandidateCompactionReport {
  ensureWorkflowRunSchema(storage);
  const dryRun = options.dryRun !== false;
  const at = options.now ?? Date.now();
  const placeholders = TERMINAL_RUN_STATUSES.map(() => "?").join(", ");
  const rows = storage.sqlite
    .prepare<{ id: string; run_id: string; decision: string; payload_json: string }>(
      `SELECT c.id, c.run_id, c.decision, c.payload_json FROM workflow_run_candidates c
       JOIN workflow_runs r ON r.id = c.run_id
       WHERE c.kind = 'prose' AND r.status IN (${placeholders})${options.bookId ? " AND r.book_id = ?" : ""}
       ORDER BY c.submitted_at, c.rowid`,
    )
    .all(...TERMINAL_RUN_STATUSES, ...(options.bookId ? [options.bookId] : []));
  const runs = new Set<string>();
  const candidates = { approved: 0, rejected: 0, pending: 0 };
  let bytesBefore = 0;
  let bytesAfter = 0;
  const updates: Array<{ id: string; payload: string }> = [];
  const landedByRun = new Map<string, boolean>();
  for (const row of rows) {
    if (row.decision === "approved") {
      if (!landedByRun.has(row.run_id)) landedByRun.set(row.run_id, approvedProseLanded(storage, row.run_id));
      if (!landedByRun.get(row.run_id)) continue;
    }
    const next = compactProsePayload(row.payload_json, at);
    if (next === null) continue;
    runs.add(row.run_id);
    const decision = row.decision === "approved" || row.decision === "rejected" ? row.decision : "pending";
    candidates[decision] += 1;
    bytesBefore += Buffer.byteLength(row.payload_json, "utf8");
    bytesAfter += Buffer.byteLength(next, "utf8");
    updates.push({ id: row.id, payload: next });
  }
  if (!dryRun && updates.length > 0) {
    const update = storage.sqlite.prepare(`UPDATE workflow_run_candidates SET payload_json = ? WHERE id = ?`);
    storage.sqlite.transaction(() => {
      for (const item of updates) update.run(item.payload, item.id);
    })();
  }
  return { dryRun, runs: runs.size, candidates, bytesBefore, bytesAfter };
}
