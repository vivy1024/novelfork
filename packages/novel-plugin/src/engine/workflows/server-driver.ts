/**
 * 独立服务端工作流驱动器。
 *
 * 状态机（run-state-machine）只负责「什么迁移合法」，不负责「谁来推进」：
 * 写作类工序由叙述者执行，而执行器节点（runner）与自动门禁（gate）是声明给服务端
 * 自己跑的。本驱动器在每次运行状态变化后被触发，循环做三件事直到无事可做：
 *
 * 1. 执行 running 状态的 runner 工序（注入了 runnerExecutor 时）：成功则按
 *    submit 流程落候选并推进，失败则按 block 流程进入受阻/重试/跳过语义——
 *    与模型提交走完全相同的通道，候选校验、审批、分支路由一个不少。
 * 2. 放行 awaiting_approval 且 approver === "auto" 的门禁：对 conditionExpr
 *    求值，结果为真（或给出与声明结果匹配的字符串）则批准并带上 outcome；
 *    解析失败 / 判定为否 / 审批失败时记为「本轮等待」并继续检查其余门禁与
 *    并行执行器，不会因一个等不到的门禁饿死其他分支。
 * 3. 给需要叙述者执行的 running 工序派发唤醒（注入了 narratorDispatcher 时），
 *    简报与 workflow_step 返回的是同一份文本。
 *
 * 幂等与并发安全：
 * - 同一运行同时只允许一个驱动循环（进程内锁），重复触发直接返回 in-progress；
 * - 每次落库都用读到的 revision 做乐观锁，冲突即中止并返回 aborted-conflict；
 * - 驱动本身不写任何业务状态，一切状态变化都经过状态机的合法迁移。
 *
 * 门禁判定表达式（conditionExpr）语法——故意的最小子集，不是 JavaScript：
 *   字面量：true / false / null、数字、'单引号' 或 "双引号" 字符串
 *   路径：  chapter / chapterNumber / revision / status
 *           steps.<stepId>.status|outcome|ordinal|label（stepId 含连字符时也可用下划线写法）
 *           candidate.<payload 字段>（本运行最近一份候选）
 *           candidates.<stepId>.<payload 字段>（某工序最近一份候选）
 * 运算：  !a、a == b、a != b、a > b、a < b、a >= b、a <= b、a && b、a || b、括号
 * 求值结果：字符串且匹配声明的 outcome 时按它分支；否则按真值决定放不放行。
 * 防护：表达式最长 2000 字符、嵌套最深 64 层；路径严禁 __proto__ / constructor /
 * prototype 且只认自有属性；== 不做隐式类型转换（仅数字与非空纯数字字符串可比）。
 */

import type { StorageDatabase } from "@vivy1024/novelfork-core";

import { buildWorkflowRunBrief } from "./run-brief.js";
import { loadOutlineMaxChapters } from "./outline-limit.js";
import {
  approveWorkflowStep,
  reportWorkflowBlocker,
  startWorkflowRun,
  submitWorkflowStepOutput,
  type StartWorkflowRunInput,
} from "./run-service.js";
import {
  bindJobToWorkflowStepClaim,
  getWorkflowRun,
  getWorkflowStepClaimByJobId,
  listWorkflowRunCandidates,
  releaseWorkflowStepClaim,
  tryClaimWorkflowStep,
  type WorkflowCandidateRecord,
  type WorkflowRunRecord,
  type WorkflowStepClaimRecord,
} from "./run-store.js";
import type { MediaJobSettledEvent } from "../media-jobs/index.js";
import { toToolSafeAssetReceipt } from "../media-assets/index.js";
import type { WorkflowRunStatus, WorkflowStepState } from "./run-state-machine.js";

// ─── 注入契约 ────────────────────────────────────────────────────────────────

export interface WorkflowRunnerExecutionInput {
  readonly run: WorkflowRunRecord;
  /** 当前要执行的执行器工序（含 runnerKind / commandOrTool / 端口声明）。 */
  readonly step: WorkflowStepState;
  readonly bookId: string;
  readonly bookRoot: string;
  /** 本运行各工序最近一份候选（执行器据此取上游产物）。 */
  readonly candidatesByStep: Readonly<Record<string, WorkflowCandidateRecord>>;
  /** 数据库级原子认领令牌（供异步执行器关联持久化任务）。 */
  readonly claimToken?: string;
}

export type WorkflowRunnerExecutionResult =
  | {
      readonly mode?: "sync";
      /** 候选载荷：按工序 expectedOutput 的形状给（简报 PAYLOAD_SHAPE）。 */
      readonly payload: Record<string, unknown>;
      /** 执行器声明了 outcomes 时给出其中之一，决定分支。 */
      readonly outcome?: string;
    }
  | {
      readonly mode: "async-dispatched";
      /** 已持久化的外部异步任务 ID（如 media_jobs.id），驱动器立即释放锁不阻塞其他分支。 */
      readonly jobId: string;
      readonly assetId?: string;
      readonly summary?: string;
    };

/** 执行器回调：抛错或返回 rejected Promise 即视为本工序失败（进入阻塞/重试语义）。 */
export type WorkflowRunnerExecutor = (input: WorkflowRunnerExecutionInput) => Promise<WorkflowRunnerExecutionResult>;

export interface WorkflowNarratorDispatchInput {
  readonly run: WorkflowRunRecord;
  readonly step: WorkflowStepState;
  readonly narratorId: string;
  /** 与 workflow_step 返回一致的工序简报。 */
  readonly brief: string;
}

/** 叙述者唤醒回调：把简报投递给本书叙述者（宿主侧实现具体唤醒机制）。 */
export type WorkflowNarratorDispatcher = (input: WorkflowNarratorDispatchInput) => void | Promise<void>;

/** 已结束异步媒体任务的查询（驱动循环据此回收成品，而不是重新派发付费任务）。 */
export type WorkflowMediaJobLookup = (jobId: string) => Promise<MediaJobSettledEvent | null> | MediaJobSettledEvent | null;

export interface WorkflowServerDriverOptions {
  readonly storage: () => StorageDatabase;
  readonly resolveBookRoot: (bookId: string) => string;
  readonly runnerExecutor?: WorkflowRunnerExecutor;
  readonly narratorDispatcher?: WorkflowNarratorDispatcher;
  /**
   * 按 jobId 取异步媒体任务及其资产。注入后，驱动循环遇到「认领已绑定任务」的执行器工序时，
   * 会检查任务是否已结束并直接用成品推进（暂停期间完成、回流提交冲突等场景），不重复计费。
   */
  readonly mediaJobLookup?: WorkflowMediaJobLookup;
}

type AsyncCollectResult =
  | { readonly kind: "pending" }
  | { readonly kind: "conflict" }
  | { readonly kind: "released"; readonly detail: string }
  | { readonly kind: "advanced"; readonly run: WorkflowRunRecord; readonly action: "runner_executed" | "runner_failed"; readonly detail: string };

export interface WorkflowDriveAction {
  readonly type:
    | "runner_executed"
    | "runner_async_dispatched"
    | "runner_claim_skipped"
    | "runner_failed"
    | "gate_auto_approved"
    | "narrator_dispatched"
    | "narrator_dispatch_failed"
    | "gate_waiting";
  readonly stepId: string;
  readonly detail?: string;
}

export type WorkflowDriveOutcome =
  | "finished" // 运行已结束（done / cancelled）
  | "advanced" // 本轮至少推进了一步
  | "awaiting-input" // 停下来等叙述者 / 作者
  | "no-executor" // 有 runner 要跑但没注入 runnerExecutor
  | "already-driving" // 同一运行的另一个驱动循环进行中
  | "aborted-conflict" // 乐观锁冲突，安全中止
  | "run-not-found";

export interface WorkflowDriveReport {
  readonly runId: string;
  readonly outcome: WorkflowDriveOutcome;
  readonly runStatus: WorkflowRunStatus | null;
  readonly revision: number | null;
  readonly actions: readonly WorkflowDriveAction[];
  readonly autoStepsUsed: number;
}

export const DEFAULT_MAX_AUTO_STEPS = 12;

// ─── 判定表达式求值 ──────────────────────────────────────────────────────────

/** 表达式长度上限：超长输入直接判不合格，防止病态表达式拖慢服务端。 */
export const MAX_CONDITION_EXPR_LENGTH = 2000;
/** 括号 / 一元运算符嵌套深度上限：深层嵌套直接判不合格，防止递归求值栈溢出。 */
export const MAX_EXPR_DEPTH = 64;

type Token =
  | { readonly kind: "value"; readonly value: unknown }
  | { readonly kind: "path"; readonly segments: readonly string[] }
  | { readonly kind: "op"; readonly op: "!" | "==" | "!=" | ">" | "<" | ">=" | "<=" | "&&" | "||" | "(" | ")" };

function tokenize(input: string): Token[] | null {
  if (input.length > MAX_CONDITION_EXPR_LENGTH) return null;
  const tokens: Token[] = [];
  let i = 0;
  const push = (token: Token) => tokens.push(token);
  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === "(" || ch === ")") { push({ kind: "op", op: ch }); i += 1; continue; }
    if (ch === "!") {
      if (input[i + 1] === "=") { push({ kind: "op", op: "!=" }); i += 2; } else { push({ kind: "op", op: "!" }); i += 1; }
      continue;
    }
    if (ch === "=" && input[i + 1] === "=") { push({ kind: "op", op: "==" }); i += 2; continue; }
    if (ch === ">" ) { push({ kind: "op", op: input[i + 1] === "=" ? ">=" : ">" }); i += input[i + 1] === "=" ? 2 : 1; continue; }
    if (ch === "<") { push({ kind: "op", op: input[i + 1] === "=" ? "<=" : "<" }); i += input[i + 1] === "=" ? 2 : 1; continue; }
    if (ch === "&" && input[i + 1] === "&") { push({ kind: "op", op: "&&" }); i += 2; continue; }
    if (ch === "|" && input[i + 1] === "|") { push({ kind: "op", op: "||" }); i += 2; continue; }
    if (ch === "'" || ch === '"') {
      const end = input.indexOf(ch, i + 1);
      if (end < 0) return null;
      push({ kind: "value", value: input.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    const num = /^-?\d+(\.\d+)?/.exec(input.slice(i));
    if (num) {
      push({ kind: "value", value: Number(num[0]) });
      i += num[0].length;
      continue;
    }
    const ident = /^[A-Za-z_一-鿿][\w一-鿿.-]*/.exec(input.slice(i));
    if (ident) {
      const text = ident[0];
      if (text === "true") push({ kind: "value", value: true });
      else if (text === "false") push({ kind: "value", value: false });
      else if (text === "null") push({ kind: "value", value: null });
      else push({ kind: "path", segments: text.split(".").filter((seg) => seg.length > 0) });
      i += text.length;
      continue;
    }
    return null;
  }
  return tokens;
}

function truthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0 || value === "") return false;
  if (Array.isArray(value) && value.length === 0) return false;
  return true;
}

function compareValues(left: unknown, right: unknown): number | null {
  if (typeof left === "number" && typeof right === "number") return left - right;
  if (typeof left === "string" && typeof right === "string") return left < right ? -1 : left > right ? 1 : 0;
  return null;
}

/**
 * 相等比较（== / !=）：
 * - 严格相等为真；
 * - 一方是有限数字、另一方是非空纯数字字符串时按数值比较（避免 5 == "5" 判定不一致）；
 * - 其余类型不匹配一律不等——绝不做 JS 风格的隐式转换（null / false / undefined 都不等于 ""）。
 */
function looseEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left === "number" && typeof right === "string" && isNumericString(right)) return Number.isFinite(left) && Number(right) === left;
  if (typeof left === "string" && typeof right === "number" && isNumericString(left)) return Number.isFinite(right) && Number(left) === right;
  return false;
}

function isNumericString(text: string): boolean {
  return text.length > 0 && /^-?\d+(\.\d+)?$/.test(text);
}

/** 递归下降：|| ＜ && ＜ 比较 ＜ 一元/原子。求值失败（语法错误 / 嵌套过深）置 failed 并返回 null。 */
function evaluateTokens(tokens: readonly Token[], resolvePath: (segments: readonly string[]) => unknown): unknown {
  let pos = 0;
  let failed = false;
  let depth = 0;
  const peek = () => tokens[pos];
  const take = () => tokens[pos++];
  const fail = () => { failed = true; return undefined; };

  function parseOr(): unknown {
    if (failed) return undefined;
    let left = parseAnd();
    while (!failed && peek()?.kind === "op" && (peek() as { op: string }).op === "||") {
      take();
      const right = parseAnd();
      left = truthy(left) || truthy(right);
    }
    return left;
  }
  function parseAnd(): unknown {
    if (failed) return undefined;
    let left = parseCompare();
    while (!failed && peek()?.kind === "op" && (peek() as { op: string }).op === "&&") {
      take();
      const right = parseCompare();
      left = truthy(left) && truthy(right);
    }
    return left;
  }
  function parseCompare(): unknown {
    if (failed) return undefined;
    const left = parseUnary();
    const next = peek();
    if (next?.kind === "op" && ["==", "!=", ">", "<", ">=", "<="].includes(next.op)) {
      take();
      const right = parseUnary();
      if (failed) return undefined;
      if (next.op === "==") return looseEqual(left, right);
      if (next.op === "!=") return !looseEqual(left, right);
      const order = compareValues(left, right);
      if (order === null) return false;
      if (next.op === ">") return order > 0;
      if (next.op === "<") return order < 0;
      if (next.op === ">=") return order >= 0;
      return order <= 0;
    }
    return left;
  }
  function parseUnary(): unknown {
    if (failed) return undefined;
    const next = peek();
    if (next?.kind === "op" && next.op === "!") {
      take();
      depth += 1;
      if (depth > MAX_EXPR_DEPTH) { depth -= 1; return fail(); }
      const value = !truthy(parseUnary());
      depth -= 1;
      return value;
    }
    return parseAtom();
  }
  function parseAtom(): unknown {
    if (failed) return undefined;
    const next = take();
    if (!next) return fail(); // 悬空运算符 / 空括号等：token 耗尽即语法错误。
    if (next.kind === "value") return next.value;
    if (next.kind === "path") return resolvePath(next.segments);
    if (next.kind === "op" && next.op === "(") {
      depth += 1;
      if (depth > MAX_EXPR_DEPTH) { depth -= 1; return fail(); }
      const inner = parseOr();
      if (failed) { depth -= 1; return undefined; }
      const closing = take();
      depth -= 1;
      if (!closing || closing.kind !== "op" || closing.op !== ")") return fail();
      return inner;
    }
    return fail(); // 其余操作符出现在原子位置（如 "a == == b"）是语法错误。
  }

  const result = parseOr();
  if (failed || pos !== tokens.length) return null;
  return result;
}

function sanitizeKey(id: string): string {
  return id.replace(/[^\w一-鿿]/g, "_");
}

/** 构造求值作用域：运行元数据 + 各工序状态 + 候选载荷。 */
export function buildGateScope(storage: StorageDatabase, run: WorkflowRunRecord): Record<string, unknown> {
  const steps: Record<string, unknown> = {};
  for (const step of run.state.steps) {
    const entry = {
      status: step.status,
      ...(step.outcome !== undefined ? { outcome: step.outcome } : {}),
      ordinal: step.ordinal,
      label: step.label,
      kind: step.kind,
    };
    steps[step.stepId] = entry;
    const sanitized = sanitizeKey(step.stepId);
    if (!(sanitized in steps)) steps[sanitized] = entry;
  }
  const candidates: Record<string, unknown> = {};
  let latest: WorkflowCandidateRecord | null = null;
  for (const candidate of listWorkflowRunCandidates(storage, run.id)) {
    if (!latest || candidate.submittedAt >= latest.submittedAt) latest = candidate;
    const payload = candidate.payload && typeof candidate.payload === "object" ? candidate.payload as Record<string, unknown> : {};
    candidates[candidate.stepId] = payload;
    const sanitized = sanitizeKey(candidate.stepId);
    if (!(sanitized in candidates)) candidates[sanitized] = payload;
  }
  const latestPayload = latest?.payload && typeof latest.payload === "object" ? latest.payload as Record<string, unknown> : {};
  return {
    chapter: run.chapterNumber,
    chapterNumber: run.chapterNumber,
    revision: run.state.revision,
    status: run.state.status,
    steps,
    candidates,
    candidate: latestPayload,
  };
}

/** 原型链污染防护：路径解析严禁访问这三段，也绝不沿原型链取值（只认自有属性）。 */
const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

function resolvePathIn(scope: Record<string, unknown>, segments: readonly string[]): unknown {
  let current: unknown = scope;
  for (const segment of segments) {
    if (FORBIDDEN_PATH_SEGMENTS.has(segment)) return undefined;
    if (!current || typeof current !== "object") return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * 对门禁的判定表达式求值。语法错误返回 { ok: false }；求值成功给出原始结果。
 * 导出以便路由 / 测试直接检查表达式。
 */
export function evaluateGateCondition(
  expr: string,
  scope: Record<string, unknown>,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const tokens = tokenize(expr);
  if (!tokens || tokens.length === 0) return { ok: false };
  const value = evaluateTokens(tokens, (segments) => resolvePathIn(scope, segments));
  if (value === null) {
    // evaluateTokens 用 null 表示语法错误，但 null 也是合法字面量：表达式恰好是 "null" 时 tokens 长度为 1 且是 value。
    const isLiteralNull = tokens.length === 1 && tokens[0]!.kind === "value" && (tokens[0] as { value: unknown }).value === null;
    return isLiteralNull ? { ok: true, value: null } : { ok: false };
  }
  return { ok: true, value };
}

// ─── 驱动器 ──────────────────────────────────────────────────────────────────

export class WorkflowServerDriver {
  private readonly storage: () => StorageDatabase;
  private readonly resolveBookRoot: (bookId: string) => string;
  private readonly runnerExecutor?: WorkflowRunnerExecutor;
  private readonly narratorDispatcher?: WorkflowNarratorDispatcher;
  private readonly ownerId = `driver:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;
  /** 进程内驱动锁：同一运行同时只有一个驱动循环。 */
  private readonly driving = new Set<string>();
  /** 已派发过的「运行:工序:次数」，避免每次状态变化都重复唤醒叙述者。 */
  private readonly dispatched = new Set<string>();

  /** 派发记录的容量上限：超出后按插入顺序淘汰最旧项，防止长跑进程内存无限增长。 */
  private static readonly DISPATCHED_CAPACITY = 5000;

  /** 运行进入终态后清理它的派发记录。 */
  private clearDispatchedForRun(runId: string): void {
    for (const key of this.dispatched) {
      if (key.startsWith(`${runId}:`)) this.dispatched.delete(key);
    }
  }

  private rememberDispatched(key: string): void {
    this.dispatched.add(key);
    if (this.dispatched.size > WorkflowServerDriver.DISPATCHED_CAPACITY) {
      const oldest = this.dispatched.values().next().value;
      if (oldest !== undefined) this.dispatched.delete(oldest);
    }
  }

  private readonly mediaJobLookup?: WorkflowMediaJobLookup;
  /**
   * 已结束但尚未被工作流消费的异步媒体结果（jobId → 事件）。认领行上的 job_id 是持久凭据，
   * 本缓存只省一次查询；进程重启后由 mediaJobLookup 从库里补回。成功提交或确认丢弃后删除。
   */
  private readonly settledResults = new Map<string, MediaJobSettledEvent>();
  /** 驱动进行中又收到结果回流时，记下「结束后再驱动一次」，避免结果等到下一次外部触发。 */
  private readonly redriveRequested = new Set<string>();

  constructor(options: WorkflowServerDriverOptions) {
    this.storage = options.storage;
    this.resolveBookRoot = options.resolveBookRoot;
    if (options.runnerExecutor) this.runnerExecutor = options.runnerExecutor;
    if (options.narratorDispatcher) this.narratorDispatcher = options.narratorDispatcher;
    if (options.mediaJobLookup) this.mediaJobLookup = options.mediaJobLookup;
  }

  /**
   * 回收认领上已绑定的异步任务结果：
   * - 任务未结束 / 查不到：pending（继续等待）；
   * - 已取消：释放认领，不自动重新派发；
   * - 成功：提交安全回执候选（revision 冲突时基于最新 revision 重试一次，仍冲突则保留认领与结果，
   *   下一次驱动再交，绝不重新派发付费任务）；
   * - 失败：按三段式 explanation 上报阻塞。
   */
  private async collectAsyncRunnerResult(
    storage: StorageDatabase,
    run: WorkflowRunRecord,
    step: WorkflowStepState,
    claim: WorkflowStepClaimRecord,
  ): Promise<AsyncCollectResult> {
    const jobId = claim.jobId;
    if (!jobId) return { kind: "pending" };
    let event = this.settledResults.get(jobId) ?? null;
    if (!event && this.mediaJobLookup) {
      event = await Promise.resolve(this.mediaJobLookup(jobId)).catch(() => null);
    }
    if (!event) return { kind: "pending" };
    const { job, asset } = event;
    if (job.status === "queued" || job.status === "running") return { kind: "pending" };

    const release = () => {
      releaseWorkflowStepClaim(storage, { runId: claim.runId, stepId: claim.stepId, attempt: claim.attempt, claimToken: claim.claimToken });
      this.settledResults.delete(jobId);
    };

    if (job.status === "cancelled") {
      release();
      return { kind: "released", detail: `异步媒体任务 ${jobId} 已取消，需作者重试本工序` };
    }

    // 交付门禁：仅在资产确已就绪（status === "ready"）且有可用 URI 时才向分镜等下游工序交付候选。
    // job 成功但资产未就绪/已被替换/无内容地址时，一律按「未产出可用成品」上报阻塞，绝不把空引用交下去。
    const receipt = asset ? toToolSafeAssetReceipt(asset, job.bookId) : null;
    const deliverable = job.status === "succeeded" && asset !== null && asset.status === "ready" && typeof receipt?.url === "string" && receipt.url.length > 0;
    if (deliverable && asset && receipt) {
      const kind = step.expectedOutput ?? "media";
      const payload: Record<string, unknown> = {
        summary: `已生成「${asset.title}」（${asset.mimeType ?? asset.kind}，版本 v${asset.revision}）`,
        uri: receipt.url ?? "",
        mediaType: asset.kind === "storyboard-frame" ? "image" : asset.kind,
        mimeType: asset.mimeType,
        assetId: asset.assetId,
        jobId: job.id,
        metadata: {
          receipt,
          prompt: asset.prompt,
          ...(asset.distilledPrompt ? { distilledPrompt: asset.distilledPrompt } : {}),
          providerId: asset.providerId,
          protocol: asset.protocol,
          model: asset.model,
        },
      };
      const outcome = step.outcomes.length > 0 ? step.outcomes[0] : undefined;
      // 大纲候选章数上限按本书节奏档案（与叙述者工具提交同口径）；读不到时回落规则默认
      const outlineMaxChapters = await loadOutlineMaxChapters({ bookId: run.bookId, resolveBookRoot: this.resolveBookRoot, storage });
      const submit = (revision: number) => submitWorkflowStepOutput({
        storage,
        narratorId: run.narratorId,
        runRevision: revision,
        kind,
        payload,
        stepId: step.stepId,
        ...(outcome !== undefined ? { outcome } : {}),
        ...(outlineMaxChapters !== undefined ? { outlineMaxChapters } : {}),
      });
      let submitted = submit(run.state.revision);
      if (!submitted.ok && submitted.code === "revision-conflict") {
        const latest = getWorkflowRun(storage, run.id);
        if (latest) submitted = submit(latest.state.revision);
      }
      if (!submitted.ok) {
        // 仍冲突 / 运行暂停：保留认领（含 jobId）与结果，下次驱动直接用成品，不重复计费。
        if (submitted.code === "revision-conflict" || submitted.code === "run-paused") return { kind: "conflict" };
        const blocked = reportWorkflowBlocker({
          storage,
          narratorId: run.narratorId,
          runRevision: getWorkflowRun(storage, run.id)?.state.revision ?? run.state.revision,
          stepId: step.stepId,
          explanation: {
            what: `执行器「${step.label}」的媒体成品未通过校验：${submitted.explanation.what}`,
            why: submitted.explanation.why,
            action: "检查工序的产物类型配置后重试本工序（已生成的资产仍保留在媒体库中）",
          },
        });
        if (!blocked.ok) return blocked.code === "revision-conflict" ? { kind: "conflict" } : { kind: "pending" };
        release();
        return { kind: "advanced", run: blocked.data, action: "runner_failed", detail: submitted.explanation.what };
      }
      release();
      return { kind: "advanced", run: submitted.data, action: "runner_executed", detail: `异步媒体任务 ${jobId} 已完成` };
    }

    const err = job.error;
    const blocked = reportWorkflowBlocker({
      storage,
      narratorId: run.narratorId,
      runRevision: run.state.revision,
      stepId: step.stepId,
      explanation: job.status === "succeeded"
        ? asset
          ? {
              what: `媒体任务「${job.id}」已完成，但资产「${asset.assetId}」尚未就绪（状态：${asset.status}），没有可交付的成品文件`,
              why: "启动恢复扫描会尝试补收或重排这类断电残留；修复前交付会给下游空引用",
              action: "稍后让驱动器重试收集；若资产已标记失败，请重试本工序重新生成",
            }
          : {
              what: `媒体任务「${job.id}」已完成，但成品资产已被删除或被新任务替换`,
              why: "没有可交给下游的媒体文件",
              action: "重试本工序重新生成",
            }
        : {
            what: err?.explanation.whatHappened ?? `媒体任务「${job.id}」生成失败：${err?.message ?? "未知错误"}`,
            why: err?.explanation.whyItMatters ?? "未能产出可用的媒体文件",
            action: err?.explanation.suggestedAction ?? "检查多模态 Provider 配置后点击重试",
          },
    });
    if (!blocked.ok) {
      if (blocked.code === "revision-conflict" || blocked.code === "run-paused") return { kind: "conflict" };
      return { kind: "pending" };
    }
    release();
    return { kind: "advanced", run: blocked.data, action: "runner_failed", detail: err?.message ?? `媒体任务 ${job.id} 未产出可用成品` };
  }

  /** 启动一个运行并立即驱动（启动失败时按错误报告返回，不抛错）。 */
  async startAndDrive(
    input: Omit<StartWorkflowRunInput, "storage" | "bookRoot">,
    options: { readonly maxAutoSteps?: number } = {},
  ): Promise<{ readonly started: boolean; readonly report: WorkflowDriveReport | null; readonly error?: { code: string; explanation: unknown } }> {
    const started = await startWorkflowRun({
      ...input,
      storage: this.storage(),
      bookRoot: this.resolveBookRoot(input.bookId),
    });
    if (!started.ok) {
      return { started: false, report: null, error: { code: started.code, explanation: started.explanation } };
    }
    const report = await this.driveRun(started.data.id, options);
    return { started: true, report };
  }

  /** 运行状态变化后的入口：审批 / 打回 / 重试 / 跳过 / 恢复之后调用。 */
  async onStepStateChanged(runId: string): Promise<WorkflowDriveReport> {
    return this.driveRun(runId);
  }

  /**
   * 驱动一个运行向前推进。循环上限 maxAutoSteps（默认 12）防止病态图把服务端拖死；
   * 达到上限仍有可自动推进的工序时按 awaiting-input 返回（下一次触发继续）。
   */
  async driveRun(
    runId: string,
    options: { readonly maxAutoSteps?: number; /** 正在驱动时记下待办，当前循环结束后自动再驱动一次。 */ readonly redriveIfBusy?: boolean } = {},
  ): Promise<WorkflowDriveReport> {
    const maxAutoSteps = Math.max(1, Math.floor(options.maxAutoSteps ?? DEFAULT_MAX_AUTO_STEPS));
    const base: Omit<WorkflowDriveReport, "outcome" | "runStatus" | "revision"> = { runId, actions: [], autoStepsUsed: 0 };
    if (this.driving.has(runId)) {
      if (options.redriveIfBusy) this.redriveRequested.add(runId);
      return { ...base, outcome: "already-driving", runStatus: null, revision: null, actions: [] };
    }
    this.driving.add(runId);
    const actions: WorkflowDriveAction[] = [];
    try {
      const storage = this.storage();
      let run = getWorkflowRun(storage, runId);
      if (!run) return { runId, outcome: "run-not-found", runStatus: null, revision: null, actions, autoStepsUsed: 0 };
      if (run.state.status === "done" || run.state.status === "cancelled") {
        this.clearDispatchedForRun(runId);
        return { runId, outcome: "finished", runStatus: run.state.status, revision: run.state.revision, actions, autoStepsUsed: 0 };
      }

      let used = 0;
      let outcome: WorkflowDriveOutcome = "awaiting-input";
      // 本轮已经判定为「等待」的门禁与已认领的异步执行器：不阻塞其余门禁与并行执行器。
      const waitingGateIds = new Set<string>();
      const asyncWaitingRunnerIds = new Set<string>();
      while (used < maxAutoSteps) {
        if (run.state.status === "paused" || run.state.status === "blocked") break;
        if (run.state.status === "done" || run.state.status === "cancelled") { outcome = "finished"; this.clearDispatchedForRun(runId); break; }

        // 1. 自动门禁（跳过本轮已判定等待的：它们等的是外部状态变化，不是驱动循环自己）
        const gate = run.state.steps.find((step) =>
          step.status === "awaiting_approval"
          && step.nodeType === "gate"
          && step.approver === "auto"
          && typeof step.conditionExpr === "string"
          && step.conditionExpr.trim().length > 0
          && !waitingGateIds.has(step.stepId),
        );
        if (gate) {
          const evaluation = evaluateGateCondition(gate.conditionExpr!, buildGateScope(storage, run));
          if (!evaluation.ok) {
            actions.push({ type: "gate_waiting", stepId: gate.stepId, detail: `判定表达式「${gate.conditionExpr}」无法解析` });
            waitingGateIds.add(gate.stepId);
            continue;
          }
          const value = evaluation.value;
          // 结果字符串命中声明的 outcome 时按它分支；真值放行（有声明结果时取第一个，
          // 惯例「通过 / 是」写在最前）；假值或取不到数据时等待，下次触发再评估。
          let gateOutcome: string | undefined;
          if (typeof value === "string" && gate.outcomes.includes(value)) {
            gateOutcome = value;
          } else if (truthy(value) && gate.outcomes.length > 0) {
            gateOutcome = gate.outcomes[0];
          }
          if (!truthy(value) && gateOutcome === undefined) {
            actions.push({ type: "gate_waiting", stepId: gate.stepId, detail: "判定结果为否，门禁暂不放行" });
            waitingGateIds.add(gate.stepId);
            continue;
          }
          const approved = approveWorkflowStep({
            storage,
            runId: run.id,
            stepId: gate.stepId,
            expectedRevision: run.state.revision,
            actor: "narrator",
            ...(gateOutcome !== undefined ? { outcome: gateOutcome } : {}),
          });
          if (!approved.ok) {
            if (approved.code === "revision-conflict") { outcome = "aborted-conflict"; break; }
            actions.push({ type: "gate_waiting", stepId: gate.stepId, detail: approved.explanation.what });
            waitingGateIds.add(gate.stepId);
            continue;
          }
          actions.push({ type: "gate_auto_approved", stepId: gate.stepId, detail: gateOutcome ?? "放行" });
          used += 1;
          run = approved.data;
          continue;
        }

        // 2. 执行器工序（带数据库级原子认领，防止并行合流或重复 /drive 重复提交计费）
        const runner = run.state.steps.find((step) =>
          step.status === "running"
          && step.executorKind === "server-runner"
          && !asyncWaitingRunnerIds.has(step.stepId),
        );
        if (runner) {
          if (!this.runnerExecutor) { outcome = "no-executor"; break; }
          const claimAttempt = tryClaimWorkflowStep(storage, {
            runId: run.id,
            stepId: runner.stepId,
            attempt: runner.attempt,
            ownerId: this.ownerId,
          });
          if (!claimAttempt.acquired) {
            // 认领上已绑定异步任务：任务若已结束，先用已有成品推进（绝不重新派发付费任务）。
            if (claimAttempt.existing.jobId) {
              const collected = await this.collectAsyncRunnerResult(storage, run, runner, claimAttempt.existing);
              if (collected.kind === "conflict") { outcome = "aborted-conflict"; break; }
              if (collected.kind === "advanced") {
                actions.push({ type: collected.action, stepId: runner.stepId, detail: collected.detail });
                used += 1;
                run = collected.run;
                continue;
              }
              if (collected.kind === "released") {
                // 任务已取消：认领已释放，本轮不自动重新派发（避免未经作者确认的再次计费）。
                asyncWaitingRunnerIds.add(runner.stepId);
                actions.push({ type: "runner_claim_skipped", stepId: runner.stepId, detail: collected.detail });
                continue;
              }
            }
            asyncWaitingRunnerIds.add(runner.stepId);
            actions.push({
              type: "runner_claim_skipped",
              stepId: runner.stepId,
              detail: claimAttempt.existing.jobId ? `等待异步任务 ${claimAttempt.existing.jobId}` : "已被其他驱动器认领",
            });
            continue;
          }
          const claimToken = claimAttempt.claim.claimToken;
          const candidatesByStep: Record<string, WorkflowCandidateRecord> = {};
          for (const candidate of listWorkflowRunCandidates(storage, run.id)) {
            candidatesByStep[candidate.stepId] = candidate;
          }
          let execution: WorkflowRunnerExecutionResult;
          try {
            execution = await this.runnerExecutor({
              run,
              step: runner,
              bookId: run.bookId,
              bookRoot: this.resolveBookRoot(run.bookId),
              candidatesByStep,
              claimToken,
            });
          } catch (error) {
            releaseWorkflowStepClaim(storage, { runId: run.id, stepId: runner.stepId, attempt: runner.attempt, claimToken });
            const message = error instanceof Error ? error.message : String(error);
            const structured = (error as { explanation?: { whatHappened?: string; whyItMatters?: string; suggestedAction?: string; what?: string; why?: string; action?: string } } | null)?.explanation;
            const explanation = structured
              ? {
                  what: structured.whatHappened ?? structured.what ?? `执行器「${runner.label}」执行失败：${message.slice(0, 200)}`,
                  why: structured.whyItMatters ?? structured.why ?? "服务端执行器抛出了错误",
                  action: structured.suggestedAction ?? structured.action ?? "排除原因后重试本工序，或取消运行",
                }
              : {
                  what: `执行器「${runner.label}」执行失败：${message.slice(0, 200)}`,
                  why: "服务端执行器抛出了错误",
                  action: "排除原因后重试本工序，或取消运行",
                };
            const blocked = reportWorkflowBlocker({
              storage,
              narratorId: run.narratorId,
              runRevision: (getWorkflowRun(storage, runId)?.state.revision ?? run.state.revision),
              stepId: runner.stepId,
              explanation,
            });
            if (!blocked.ok) {
              outcome = blocked.code === "revision-conflict" ? "aborted-conflict" : "awaiting-input";
              break;
            }
            actions.push({ type: "runner_failed", stepId: runner.stepId, detail: message.slice(0, 200) });
            used += 1;
            run = blocked.data;
            continue;
          }
          if (execution.mode === "async-dispatched") {
            bindJobToWorkflowStepClaim(storage, {
              runId: run.id,
              stepId: runner.stepId,
              attempt: runner.attempt,
              claimToken,
              jobId: execution.jobId,
            });
            asyncWaitingRunnerIds.add(runner.stepId);
            actions.push({
              type: "runner_async_dispatched",
              stepId: runner.stepId,
              detail: execution.summary ?? `已派发异步媒体任务 ${execution.jobId}`,
            });
            continue;
          }
          const kind = runner.expectedOutput ?? "other";
          // 大纲候选章数上限按本书节奏档案（与叙述者工具提交同口径）；读不到时回落规则默认
          const outlineMaxChapters = await loadOutlineMaxChapters({ bookId: run.bookId, resolveBookRoot: this.resolveBookRoot, storage });
          const submitted = submitWorkflowStepOutput({
            storage,
            narratorId: run.narratorId,
            runRevision: (getWorkflowRun(storage, runId)?.state.revision ?? run.state.revision),
            kind,
            payload: execution.payload,
            stepId: runner.stepId,
            ...(execution.outcome !== undefined ? { outcome: execution.outcome } : {}),
            ...(outlineMaxChapters !== undefined ? { outlineMaxChapters } : {}),
          });
          releaseWorkflowStepClaim(storage, { runId: run.id, stepId: runner.stepId, attempt: runner.attempt, claimToken });
          if (!submitted.ok) {
            if (submitted.code === "revision-conflict") { outcome = "aborted-conflict"; break; }
            // 执行器产物不合格：按工序失败处理，让作者决定重试（不静默吞掉）。
            const blocked = reportWorkflowBlocker({
              storage,
              narratorId: run.narratorId,
              runRevision: (getWorkflowRun(storage, runId)?.state.revision ?? run.state.revision),
              stepId: runner.stepId,
              explanation: {
                what: `执行器「${runner.label}」的产物未通过校验：${submitted.explanation.what}`,
                why: submitted.explanation.why,
                action: "修好执行器产物结构后重试本工序",
              },
            });
            if (!blocked.ok) {
              outcome = blocked.code === "revision-conflict" ? "aborted-conflict" : "awaiting-input";
              break;
            }
            actions.push({ type: "runner_failed", stepId: runner.stepId, detail: submitted.explanation.what });
            used += 1;
            run = blocked.data;
            continue;
          }
          actions.push({ type: "runner_executed", stepId: runner.stepId, detail: execution.outcome ?? kind });
          used += 1;
          run = submitted.data;
          continue;
        }

        // 3. 叙述者工序：派发唤醒（每工序每次尝试只派一次）。
        const narratorStep = run.state.steps.find((step) =>
          step.status === "running" && (step.executorKind === "narrator" || step.executorKind === "subagent" || step.executorKind === "domain-tool"),
        );
        if (narratorStep && this.narratorDispatcher) {
          const key = `${run.id}:${narratorStep.stepId}:${narratorStep.attempt}`;
          if (!this.dispatched.has(key)) {
            this.rememberDispatched(key);
            const brief = buildWorkflowRunBrief(run) ?? "";
            try {
              await this.narratorDispatcher({ run, step: narratorStep, narratorId: run.narratorId, brief });
              actions.push({ type: "narrator_dispatched", stepId: narratorStep.stepId, detail: narratorStep.label });
            } catch (error) {
              // 派发失败不能崩溃驱动循环，也不能永久丢掉这次唤醒：删掉标记，下次触发会重试派发。
              this.dispatched.delete(key);
              const message = error instanceof Error ? error.message : String(error);
              actions.push({ type: "narrator_dispatch_failed", stepId: narratorStep.stepId, detail: message.slice(0, 200) });
            }
          }
        }
        outcome = used > 0 ? "advanced" : "awaiting-input";
        break;
      }

      if (used >= maxAutoSteps && outcome !== "aborted-conflict") {
        outcome = "advanced";
      } else if (used > 0 && outcome === "awaiting-input") {
        outcome = "advanced";
      }
      return { runId, outcome, runStatus: run.state.status, revision: run.state.revision, actions, autoStepsUsed: used };
    } finally {
      this.driving.delete(runId);
      if (this.redriveRequested.delete(runId)) {
        // 驱动期间有异步结果回流：当前循环可能已跳过该工序，结束后补驱动一次。
        void this.driveRun(runId, { redriveIfBusy: true }).catch(() => {});
      }
    }
  }

  /**
   * 异步媒体任务完成回流（由 MediaJobManager.onSettled 调用）：
   * - succeeded：提交安全回执候选（绝不含 base64）并自动继续 driveRun 推进下游；
   * - failed：按带三段式 explanation 的阻塞上报；
   * - cancelled：仅释放认领租约，不覆盖作者的暂停/取消状态。
   */
  async onMediaJobSettled(event: MediaJobSettledEvent): Promise<WorkflowDriveReport | null> {
    const { job } = event;
    if (job.sourceKind !== "workflow-runner" || !job.sourceRunId || !job.sourceStepId) {
      return null;
    }
    const storage = this.storage();
    const run = getWorkflowRun(storage, job.sourceRunId);
    const claim = getWorkflowStepClaimByJobId(storage, job.id);
    const releaseClaim = () => {
      if (claim) {
        releaseWorkflowStepClaim(storage, { runId: claim.runId, stepId: claim.stepId, attempt: claim.attempt, claimToken: claim.claimToken });
      }
      this.settledResults.delete(job.id);
    };
    if (!run || run.state.status === "cancelled" || run.state.status === "done") {
      releaseClaim();
      return null;
    }
    const step = run.state.steps.find((s) => s.stepId === job.sourceStepId);

    // 取消：只释放认领（与原语义一致），恢复 / 重试后由驱动循环重新派发，不在这里自动重派。
    if (job.status === "cancelled") {
      releaseClaim();
      return null;
    }

    if (!claim) {
      // 认领尚未绑定 jobId（同步 Provider 极快完成，驱动循环还没走到 bind）：先记下结果，
      // 等当前驱动循环结束后补驱动，届时按认领上的 jobId 回收这份成品。
      if (step?.status === "running") {
        this.rememberSettled(event);
        if (run.state.status !== "paused") return this.driveRun(run.id, { redriveIfBusy: true });
      }
      return null;
    }

    // 认领属于已过期的尝试（作者已打回 / 重试 / 跳过）：旧结果不再交给工作流。
    if (!step || step.status !== "running" || claim.attempt !== step.attempt) {
      releaseClaim();
      return null;
    }

    // 成功 / 失败结果先保留（认领上的 jobId 是持久凭据），由驱动循环提交：
    // 暂停期间完成的成品保留到恢复时直接用；提交遇到 revision 冲突会重试，仍冲突则留到下次驱动，绝不重新派发。
    this.rememberSettled(event);
    if (run.state.status === "paused") return null;
    return this.driveRun(run.id, { redriveIfBusy: true });
  }

  private rememberSettled(event: MediaJobSettledEvent): void {
    this.settledResults.delete(event.job.id);
    this.settledResults.set(event.job.id, event);
    while (this.settledResults.size > WorkflowServerDriver.DISPATCHED_CAPACITY) {
      const oldest = this.settledResults.keys().next().value;
      if (oldest === undefined) break;
      this.settledResults.delete(oldest);
    }
  }
}

/** 默认无副作用驱动器：路由未注入真实驱动器时的占位实现（不执行任何动作）。 */
export function createNoopWorkflowDriver(): Pick<WorkflowServerDriver, "driveRun" | "onStepStateChanged" | "startAndDrive"> {
  const idle = async (runId: string): Promise<WorkflowDriveReport> => ({
    runId,
    outcome: "awaiting-input",
    runStatus: null,
    revision: null,
    actions: [],
    autoStepsUsed: 0,
  });
  return {
    driveRun: idle,
    onStepStateChanged: idle,
    async startAndDrive() {
      return { started: false, report: null, error: { code: "no-driver", explanation: { what: "未配置服务端驱动器", why: "宿主未注入 WorkflowServerDriver", action: "改用 startWorkflowRun 直接启动" } } };
    },
  };
}
