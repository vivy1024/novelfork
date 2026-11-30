/**
 * 创作工作流运行状态机（纯函数，按工作流图推进）。
 *
 * 状态迁移只在后端发生：模型只能提交产物（submit）、报告阻塞（block），
 * 作者只能批准 / 打回 / 重试 / 跳过 / 取消。模型不能宣布「完成」——完成是
 * 所有终点都有了结果之后状态机自己推出来的。
 *
 * 推进规则（settle）：按正向拓扑序扫描，一道工序的入线「有结果」时才开始；
 * 入线来自没被选中的分支，则这道工序标为「未走到」（bypassed）并继续向下传递。
 * 汇合与终点等所有入线都有结果，只要有一条是真正走到的就算走到。
 * 运行级状态由各工序状态派生，不另存。
 *
 * 所有非法迁移都返回带三段式 explanation 的拒绝，而不是静默忽略：
 * 前端审批与模型提交会并发打同一个运行，拒绝理由必须能直接给作者看。
 */

import type { NovelWorkflowStepApprover, NovelWorkflowStepKind } from "./novel-workflows.js";
import {
  checkWorkflowGraph,
  executableNodes,
  forwardDescendants,
  nextEdges,
  requiresAuthorDecision,
  stepNodes,
  topologicalOrder,
  type WorkflowArtifactPort,
  type WorkflowGateNode,
  type WorkflowGraphEdge,
  type WorkflowGraphRecipe,
  type WorkflowRunnerKind,
  type WorkflowRunnerNode,
  type WorkflowStepNode,
} from "./workflow-graph.js";

export type WorkflowRunStatus = "running" | "awaiting_approval" | "paused" | "blocked" | "done" | "cancelled";
/** bypassed：所在分支没被选中，这道工序不会执行。skipped：执行路径上被跳过，流程照常往下走。 */
export type WorkflowStepStatus = "pending" | "running" | "awaiting_approval" | "done" | "skipped" | "bypassed" | "failed";
/** server-runner：由服务端驱动器执行（执行器节点），无驱动器时停在 running 等人工介入。 */
export type WorkflowExecutorKind = "narrator" | "subagent" | "domain-tool" | "manual-gate" | "server-runner";
/**
 * outline：后续若干章的大纲调整候选，只留在候选表供作者确认，不写卷纲。
 * storyboard / script / media：多模态候选（分镜 / 剧本 / 媒体产物），由执行器节点或扩展工序提交。
 */
export type WorkflowCandidateKind = "scene-spec" | "prose" | "audit" | "outline" | "scene-deduction" | "storyboard" | "script" | "media" | "other";

export const WORKFLOW_CANDIDATE_KINDS: readonly WorkflowCandidateKind[] = ["scene-spec", "prose", "audit", "outline", "scene-deduction", "storyboard", "script", "media", "other"];
export const ACTIVE_WORKFLOW_RUN_STATUSES: readonly WorkflowRunStatus[] = ["running", "awaiting_approval", "paused", "blocked"];

export interface WorkflowExplanation {
  readonly what: string;
  readonly why: string;
  readonly action: string;
}

export interface WorkflowStepState {
  readonly stepId: string;
  /** 正向拓扑序中的序号（从 1 开始），用于展示与简报排序。 */
  readonly ordinal: number;
  readonly label: string;
  readonly kind: NovelWorkflowStepKind;
  readonly status: WorkflowStepStatus;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly executorKind: WorkflowExecutorKind;
  readonly agentId?: string;
  readonly requiresApproval: boolean;
  /** 确认节点把关人：默认 narrator（节点可设为 author 或 auto）。 */
  readonly approver: NovelWorkflowStepApprover;
  readonly onFailure: "stop" | "skip" | "retry";
  readonly enabled: boolean;
  /** 这道工序允许调用的写类小说工具（读类恒允许，不在此列）。 */
  readonly tools: readonly string[];
  /** 这道工序必须提交的产物类别；人工门禁工序为 null。 */
  readonly expectedOutput: WorkflowCandidateKind | null;
  /** 声明的提交结果；非空时提交必须给出其中之一，出线据此分支。 */
  readonly outcomes: readonly string[];
  /** 本轮提交给出的结果（门禁由放行/自动评估给出）。 */
  readonly outcome?: string;
  /** 最近一次打回意见或阻塞说明，会进入下一次工序简报。 */
  readonly note?: WorkflowExplanation;
  /** 审校工序：因审校不通过自动打回上游的次数（由事件派生，不另存列）。 */
  readonly autoReturns?: number;
  /** 来源节点类型（缺省等同 "step"；运行旧快照重派生时保持兼容）。 */
  readonly nodeType?: "step" | "runner" | "gate";
  /** 执行器节点：runnerKind 与要执行的命令 / 工具 / Webhook 目标。 */
  readonly runnerKind?: WorkflowRunnerKind;
  readonly commandOrTool?: string;
  /** 执行器节点的输出产物端口（决定候选的媒体类型）。 */
  readonly outputPorts?: readonly WorkflowArtifactPort[];
  /** 门禁节点：自动评估时的判定表达式。 */
  readonly conditionExpr?: string;
}

/** 审校不通过时自动打回上游重写的最多轮数；用完后转作者确认并带警告。 */
export const MAX_AUDIT_AUTO_RETURNS = 2;

/** 审校结论：只在审校类工序提交时由服务层带上。 */
export interface WorkflowAuditVerdict {
  readonly passed: boolean;
  /** 不通过时作为打回意见进入上游工序的简报。 */
  readonly note: WorkflowExplanation;
}

export interface WorkflowRunState {
  readonly status: WorkflowRunStatus;
  /** 焦点工序：第一道进行中的工序，其次是等待确认 / 受阻的；只用于展示与兼容，不参与推进。 */
  readonly currentStepId: string | null;
  readonly revision: number;
  readonly steps: readonly WorkflowStepState[];
}

export type WorkflowRunAction =
  | { readonly type: "submit"; readonly stepId: string; readonly outcome?: string; readonly audit?: WorkflowAuditVerdict }
  | { readonly type: "approve"; readonly stepId: string; readonly outcome?: string; readonly actor?: "author" | "narrator" }
  | { readonly type: "reject"; readonly stepId: string; readonly note: WorkflowExplanation; readonly actor?: "author" | "narrator" }
  | { readonly type: "block"; readonly stepId: string; readonly explanation: WorkflowExplanation }
  | { readonly type: "retry"; readonly stepId?: string }
  | { readonly type: "skip"; readonly stepId?: string }
  | { readonly type: "pause"; readonly reason?: string }
  | { readonly type: "resume"; readonly resetFromStepId?: string; readonly note?: WorkflowExplanation }
  | { readonly type: "jump_to"; readonly stepId: string; readonly note?: WorkflowExplanation }
  | { readonly type: "cancel" };

export interface WorkflowRunEventDraft {
  readonly type: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export type WorkflowTransition =
  | { readonly ok: true; readonly state: WorkflowRunState; readonly events: readonly WorkflowRunEventDraft[] }
  | { readonly ok: false; readonly code: string; readonly explanation: WorkflowExplanation };

/** 工序类别 → 必交产物。人工门禁不要求模型交任何东西。 */
export function expectedOutputFor(kind: NovelWorkflowStepKind): WorkflowCandidateKind | null {
  switch (kind) {
    case "guided-plan":
      return "scene-spec";
    case "deduce-scene":
      return "scene-deduction";
    case "writer-generate":
      return "prose";
    case "audit":
    case "adversarial-audit":
      return "audit";
    case "outline-plan":
      return "outline";
    case "approval-gate":
      return null;
    default:
      return "other";
  }
}

function executorKindFor(step: WorkflowStepNode): WorkflowExecutorKind {
  if (step.kind === "approval-gate") return "manual-gate";
  if (step.executionMode === "subagent") return "subagent";
  if (step.executionMode === "tool-only") return "domain-tool";
  return "narrator";
}

/** 执行器节点的必交产物：按输出端口的媒体类型映射到多模态候选类别。 */
function expectedOutputForRunner(node: WorkflowRunnerNode): WorkflowCandidateKind {
  const types = new Set((node.outputPorts ?? []).map((port) => port.mediaType ?? "text"));
  if (types.has("storyboard")) return "storyboard";
  if (types.has("script")) return "script";
  if (types.has("image") || types.has("audio") || types.has("video")) return "media";
  return "other";
}

function reject(code: string, what: string, why: string, action: string): WorkflowTransition {
  return { ok: false, code, explanation: { what, why, action } };
}

function isTerminal(status: WorkflowRunStatus): boolean {
  return status === "done" || status === "cancelled";
}

const REVIEW_GATE_KINDS: readonly NovelWorkflowStepKind[] = ["audit", "adversarial-audit", "approval-gate"];

/** 把正文写进书里的小说工具（落盘工具）。 */
export const CHAPTER_WRITE_TOOLS: ReadonlySet<string> = new Set(["chapter.commit"]);

/**
 * 这道工序负责把正文写进书里（允许调用落盘工具）。
 * 这类工序失败不能跳过：跳过等于作者批准的正文没进书，运行却显示完成。
 */
export function writesChapter(step: Pick<WorkflowStepState, "tools">): boolean {
  return step.tools.some((tool) => CHAPTER_WRITE_TOOLS.has(tool));
}

/**
 * 写正文的工序之后有没有「作者确认」的审校 / 门禁工序。
 * 有的话正文在那里随审校一起确认；没有就必须在写正文这一步本身确认——正文永远不能
 * 不经作者确认就成为可落盘的版本。
 */
function hasDownstreamReviewGate(recipe: WorkflowGraphRecipe, stepId: string): boolean {
  const descendants = forwardDescendants(recipe, stepId);
  for (const node of executableNodes(recipe)) {
    if (!descendants.has(node.id)) continue;
    if (node.type === "gate") {
      // 人工门禁（非 auto 放行）同样是正文必须过的审校门禁。
      if (node.enabled !== false && node.approver !== "auto") return true;
      continue;
    }
    if (node.type === "step" && node.enabled && REVIEW_GATE_KINDS.includes(node.kind) && requiresAuthorDecision(node)) return true;
  }
  return false;
}

/** 这道工序的正向下游有没有启用的写正文工序（审校意见可以直接交给它改）。 */
export function hasDownstreamProseStep(recipe: WorkflowGraphRecipe, stepId: string): boolean {
  const descendants = forwardDescendants(recipe, stepId);
  return stepNodes(recipe).some((node) => descendants.has(node.id) && node.enabled && node.kind === "writer-generate");
}

/**
 * 由冻结的工作流派生工序模板（全部 pending、attempt 0），按正向拓扑序编号。
 * 建运行与从库里加载运行都用这一份映射，工序的静态属性只有一个来源。
 */
/**
 * 编译执行器节点（runner）为运行时工序模板。
 * 执行器由服务端驱动器执行：产物按输出端口的媒体类型判定，失败默认停止（除非显式声明）。
 */
function templateForRunner(node: WorkflowRunnerNode, id: string, ordinal: number, maxAttempts: number): WorkflowStepState {
  return {
    stepId: id,
    ordinal,
    label: node.label,
    kind: "custom-tool",
    status: "pending",
    attempt: 0,
    maxAttempts,
    executorKind: "server-runner",
    requiresApproval: false,
    approver: "auto",
    onFailure: node.onFailure ?? "stop",
    enabled: node.enabled ?? true,
    tools: [],
    expectedOutput: expectedOutputForRunner(node),
    outcomes: [...(node.outcomes ?? [])],
    nodeType: "runner",
    runnerKind: node.runnerKind,
    ...(node.commandOrTool !== undefined ? { commandOrTool: node.commandOrTool } : {}),
    ...(node.outputPorts !== undefined ? { outputPorts: node.outputPorts } : {}),
  };
}

/**
 * 编译门禁节点（gate）为运行时工序模板。
 * 门禁与人工门禁工序一样进入 awaiting_approval：author / narrator 把关人等人工放行，
 * auto 把关人由服务端驱动器评估 conditionExpr 放行；放行时带 outcome 决定分支。
 */
function templateForGate(node: WorkflowGateNode, id: string, ordinal: number, maxAttempts: number): WorkflowStepState {
  return {
    stepId: id,
    ordinal,
    label: node.label,
    kind: "approval-gate",
    status: "pending",
    attempt: 0,
    maxAttempts,
    executorKind: "manual-gate",
    requiresApproval: true,
    approver: node.approver ?? "author",
    onFailure: "stop",
    enabled: node.enabled ?? true,
    tools: [],
    expectedOutput: null,
    outcomes: [...(node.outcomes ?? [])],
    nodeType: "gate",
    ...(node.conditionExpr !== undefined ? { conditionExpr: node.conditionExpr } : {}),
  };
}

export function buildStepTemplates(recipe: WorkflowGraphRecipe): WorkflowStepState[] {
  const order = topologicalOrder(recipe) ?? recipe.nodes.map((node) => node.id);
  const byId = new Map(executableNodes(recipe).map((node) => [node.id, node]));
  const maxAttempts = Math.max(1, 1 + Math.max(0, Math.floor(recipe.maxRetries)));
  return order
    .filter((id) => byId.has(id))
    .map((id, index) => {
      const node = byId.get(id)!;
      if (node.type === "runner") return templateForRunner(node, id, index + 1, maxAttempts);
      if (node.type === "gate") return templateForGate(node, id, index + 1, maxAttempts);
      const step = node;
      const tools = [...(step.tools ?? [])];
      // 落盘工序「失败时跳过」一律按停止处理（含旧书磁盘里存着 skip 的方案与库里进行中的运行）。
      const onFailure = step.onFailure === "skip" && writesChapter({ tools }) ? "stop" : step.onFailure ?? "stop";
      const resolvedAgentId = step.agentRef?.id ?? step.agentId;
      return {
        stepId: step.id,
        ordinal: index + 1,
        label: step.label,
        kind: step.kind,
        status: "pending",
        attempt: 0,
        maxAttempts,
        executorKind: executorKindFor(step),
        ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
        requiresApproval: requiresAuthorDecision(step),
        approver: step.approver ?? "narrator",
        onFailure,
        enabled: step.enabled,
        tools,
        expectedOutput: expectedOutputFor(step.kind),
        outcomes: [...(step.outcomes ?? [])],
        nodeType: "step" as const,
      };
    });
}

// ─── 推进 ────────────────────────────────────────────────────────────────────

type Delivery = "live" | "dead" | null;

/** 按工序状态与提交结果，算出每条「下一步」连线与每个结构节点当前是否已有结果。 */
function createDeliveryResolver(recipe: WorkflowGraphRecipe, steps: readonly WorkflowStepState[]) {
  const nodeById = new Map(recipe.nodes.map((node) => [node.id, node]));
  const stepById = new Map(steps.map((step) => [step.stepId, step]));
  const edges = nextEdges(recipe);
  const incoming = new Map<string, WorkflowGraphEdge[]>();
  const outgoing = new Map<string, WorkflowGraphEdge[]>();
  for (const edge of edges) {
    incoming.set(edge.target, [...(incoming.get(edge.target) ?? []), edge]);
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge]);
  }
  const nodeMemo = new Map<string, Delivery>();

  function edgeDelivery(edge: WorkflowGraphEdge): Delivery {
    const source = nodeById.get(edge.source);
    if (!source) return "dead";
    // 可执行节点（工序 / 执行器 / 门禁）按运行时工序状态判断；结构节点（起点 / 汇合 / 终点）递归汇入线。
    if (source.type !== "step" && source.type !== "runner" && source.type !== "gate") return nodeDelivery(source.id);
    const step = stepById.get(source.id);
    if (!step) return "dead";
    if (step.status === "bypassed") return "dead";
    if (step.status !== "done" && step.status !== "skipped") return null;
    if (step.outcomes.length === 0) return "live";
    // 分支工序：走与结果相符的线；没有相符的就走不带条件的默认线。
    const outs = outgoing.get(source.id) ?? [];
    const matched = outs.some((candidate) => candidate.outcome !== undefined && candidate.outcome === step.outcome);
    if (matched) return edge.outcome === step.outcome ? "live" : "dead";
    return edge.outcome === undefined ? "live" : "dead";
  }

  function nodeDelivery(nodeId: string): Delivery {
    if (nodeMemo.has(nodeId)) return nodeMemo.get(nodeId)!;
    const node = nodeById.get(nodeId);
    let result: Delivery;
    if (!node) result = "dead";
    else if (node.type === "start") result = "live";
    else {
      const states = (incoming.get(nodeId) ?? []).map(edgeDelivery);
      if (states.length === 0) result = "dead";
      else if (states.some((state) => state === null)) result = null;
      else result = states.some((state) => state === "live") ? "live" : "dead";
    }
    nodeMemo.set(nodeId, result);
    return result;
  }

  return { edgeDelivery, nodeDelivery, incoming };
}

/**
 * 从当前工序状态出发，把能开始的工序开始、走不到的工序标为未走到，并派生运行状态。
 * 按拓扑序单遍扫描即可：前驱总在后继之前处理。
 */
function settle(
  recipe: WorkflowGraphRecipe,
  input: readonly WorkflowStepState[],
  revision: number,
  events: WorkflowRunEventDraft[],
  previousStatus: WorkflowRunStatus | null,
): WorkflowRunState {
  const steps = [...input];
  const indexById = new Map(steps.map((step, index) => [step.stepId, index]));
  const order = topologicalOrder(recipe) ?? [];
  for (const nodeId of order) {
    const index = indexById.get(nodeId);
    if (index === undefined) continue;
    const step = steps[index]!;
    if (step.status !== "pending") continue;
    // 每处理一道工序都重建解析器：前面刚开始 / 跳过的工序会改变后面的入线结果。
    const { edgeDelivery, incoming } = createDeliveryResolver(recipe, steps);
    const inbound = (incoming.get(nodeId) ?? []).map(edgeDelivery);
    if (inbound.length === 0 || inbound.some((state) => state === null)) continue;
    if (!inbound.some((state) => state === "live")) {
      steps[index] = { ...step, status: "bypassed" };
      events.push({ type: "step_bypassed", payload: { stepId: step.stepId } });
      continue;
    }
    if (!step.enabled) {
      steps[index] = { ...step, status: "skipped" };
      events.push({ type: "step_skipped", payload: { stepId: step.stepId, reason: "disabled" } });
      continue;
    }
    const gate = step.executorKind === "manual-gate";
    steps[index] = { ...step, status: gate ? "awaiting_approval" : "running", attempt: step.attempt + 1 };
    events.push({ type: gate ? "step_awaiting_approval" : "step_started", payload: { stepId: step.stepId, attempt: step.attempt + 1 } });
  }

  const status = deriveRunStatus(recipe, steps);
  if (status === "done" && previousStatus !== "done") events.push({ type: "run_done", payload: {} });
  if (status === "blocked" && previousStatus !== "blocked") {
    const failed = steps.find((step) => step.status === "failed");
    events.push({ type: "run_blocked", payload: { stepId: failed?.stepId ?? null } });
  }
  return { status, currentStepId: focusStepId(steps), revision, steps };
}

function deriveRunStatus(recipe: WorkflowGraphRecipe, steps: readonly WorkflowStepState[]): WorkflowRunStatus {
  if (steps.some((step) => step.status === "failed")) return "blocked";
  if (steps.some((step) => step.status === "running")) return "running";
  if (steps.some((step) => step.status === "awaiting_approval")) return "awaiting_approval";
  const { nodeDelivery } = createDeliveryResolver(recipe, steps);
  const ends = recipe.nodes.filter((node) => node.type === "end");
  return ends.length > 0 && ends.every((node) => nodeDelivery(node.id) !== null) ? "done" : "running";
}

function focusStepId(steps: readonly WorkflowStepState[]): string | null {
  for (const status of ["running", "awaiting_approval", "failed"] as const) {
    const step = steps.find((candidate) => candidate.status === status);
    if (step) return step.stepId;
  }
  return null;
}

/** 进行中（模型该做事）的工序，按序号排列。 */
export function runningSteps(state: Pick<WorkflowRunState, "steps">): WorkflowStepState[] {
  return state.steps.filter((step) => step.status === "running");
}

/** 用冻结的工作流建运行的初始状态。结构有问题的工作流不能运行。 */
export function createRunState(recipe: WorkflowGraphRecipe): WorkflowTransition {
  const issues = checkWorkflowGraph(recipe);
  if (issues.length > 0) {
    const first = issues[0]!.explanation;
    return reject(
      "graph-invalid",
      `工作流「${recipe.name}」的结构有 ${issues.length} 处问题，无法运行：${first.what}`,
      first.why,
      `到「写作 › 工作流」的画布上修好后再启动（${first.action}）`,
    );
  }
  if (!executableNodes(recipe).some((node) => node.type === "gate" || node.enabled !== false)) {
    return reject(
      "no-enabled-steps",
      `工作流「${recipe.name}」没有启用的工序`,
      "工作流按工序推进，一道工序都没有就无事可做",
      "在画布上启用至少一道工序后再启动",
    );
  }
  const events: WorkflowRunEventDraft[] = [{ type: "run_started", payload: { recipeId: recipe.id } }];
  const state = settle(recipe, buildStepTemplates(recipe), 0, events, null);
  return { ok: true, state, events };
}

function staleStep(stepId: string, state: WorkflowRunState): WorkflowTransition {
  const active = state.steps.filter((step) => step.status === "running" || step.status === "awaiting_approval").map((step) => step.label);
  return reject(
    "stale-step",
    `工序 ${stepId} 现在不能这样操作（进行中：${active.join("、") || "无"}）`,
    "只能操作正在进行或等待确认的工序，旧工序的操作多半来自过期的页面或模型记错了进度",
    "重新读取运行状态（叙述者调用 workflow_step(action=\"current\")，作者刷新「工作流」页）后再操作",
  );
}

/** 打回上游：目标工序及其全部正向下游重置为待开始，目标工序带上意见。就地修改 steps。 */
function resetFrom(recipe: WorkflowGraphRecipe, steps: WorkflowStepState[], targetId: string, note: WorkflowExplanation): void {
  const reset = new Set([targetId, ...forwardDescendants(recipe, targetId)]);
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (!reset.has(step.stepId)) continue;
    const { outcome: _outcome, note: _note, ...rest } = step;
    steps[i] = { ...rest, status: "pending", ...(step.stepId === targetId ? { note } : {}) };
  }
}

/**
 * 受阻工序上游最近的、走到过的写正文工序（打回受阻落盘时的目标）。
 * 「最近」按正向拓扑序取最后一个：多道写正文时打回离它最近的那一道。
 */
function upstreamProseStep(
  recipe: WorkflowGraphRecipe,
  steps: readonly WorkflowStepState[],
  stepId: string,
): WorkflowStepState | undefined {
  const candidates = steps.filter((step) =>
    step.expectedOutput === "prose"
    && step.status === "done"
    && forwardDescendants(recipe, step.stepId).has(stepId),
  );
  return candidates.sort((a, b) => a.ordinal - b.ordinal).at(-1);
}

/** 对运行执行一个动作。每次成功迁移 revision + 1。 */
export function transition(recipe: WorkflowGraphRecipe, state: WorkflowRunState, action: WorkflowRunAction): WorkflowTransition {
  if (isTerminal(state.status)) {
    return reject(
      "run-finished",
      `这个运行已${state.status === "done" ? "完成" : "取消"}`,
      "已结束的运行不再接受任何操作",
      "如需继续，请在「写作 › 工作流」重新启动一个运行",
    );
  }

  const steps = [...state.steps];
  const events: WorkflowRunEventDraft[] = [];
  const revision = state.revision + 1;
  const done = (): WorkflowTransition => ({ ok: true, state: settle(recipe, steps, revision, events, state.status), events });

  if (action.type === "cancel") {
    events.push({ type: "run_cancelled", payload: { stepId: state.currentStepId } });
    return { ok: true, state: { status: "cancelled", currentStepId: state.currentStepId, revision, steps }, events };
  }

  if (action.type === "pause") {
    if (state.status === "paused") {
      return reject("already-paused", "运行已经处于暂停状态", "暂停状态下叙述者已可自由操作，无需重复暂停", "操作完成后调用 workflow_step(action=\"resume\") 恢复");
    }
    events.push({ type: "run_paused", payload: { stepId: state.currentStepId, ...(action.reason ? { reason: action.reason } : {}) } });
    return { ok: true, state: { status: "paused", currentStepId: state.currentStepId, revision, steps }, events };
  }

  if (action.type === "resume") {
    if (state.status !== "paused") {
      return reject("not-paused", `运行当前不是暂停状态（当前：${state.status}）`, "只有暂停中的运行才能恢复", "无需恢复");
    }
    if (action.resetFromStepId) {
      const target = steps.find((step) => step.stepId === action.resetFromStepId);
      if (!target) {
        return reject("unknown-step", `工作流里没有工序「${action.resetFromStepId}」`, "重核起点必须是当前方案里的工序", "检查 stepId 后重试");
      }
      resetFrom(
        recipe,
        steps,
        target.stepId,
        action.note ?? {
          what: "暂停期间修改了上游设定或内容，从本工序重新核对",
          why: "旧候选已过期（stale），需要基于最新上下文重新产出",
          action: "按最新设定重新执行本工序并提交",
        },
      );
    }
    events.push({
      type: "run_resumed",
      payload: { ...(action.resetFromStepId ? { resetFromStepId: action.resetFromStepId } : {}) },
    });
    return done();
  }

  if (action.type === "jump_to") {
    const target = steps.find((step) => step.stepId === action.stepId);
    if (!target) {
      return reject("unknown-step", `工作流里没有工序「${action.stepId}」`, "只能跳回当前工作流中存在的工序", "从运行视图查看有效 stepId");
    }
    resetFrom(
      recipe,
      steps,
      target.stepId,
      action.note ?? {
        what: `已跳转到工序「${target.label}」重新执行`,
        why: "领导者主动回退到该工序并作废其下游旧产物",
        action: "从本工序重新执行并提交",
      },
    );
    events.push({ type: "step_jumped", payload: { stepId: target.stepId } });
    return done();
  }

  if (state.status === "paused") {
    return reject(
      "run-paused",
      "运行已暂停，暂不接收工序提交或审批",
      "暂停期间叙述者可以自由修改设定或正文，恢复后才继续推进状态机",
      "调用 workflow_step（action=\"resume\"）恢复运行后再继续",
    );
  }

  if (action.type === "retry" || action.type === "skip") {
    const failed = action.stepId
      ? steps.findIndex((step) => step.stepId === action.stepId && step.status === "failed")
      : steps.findIndex((step) => step.status === "failed");
    if (failed < 0) {
      return reject(
        "not-blocked",
        `运行没有受阻的工序（当前状态：${state.status}）`,
        action.type === "retry" ? "重试只用于处理受阻的工序" : "跳过只用于处理受阻的工序",
        "当前无需处理",
      );
    }
    const current = steps[failed]!;
    if (action.type === "skip") {
      if (current.outcomes.length > 0) {
        return reject(
          "branch-cannot-skip",
          `「${current.label}」是分支工序，不能跳过`,
          "跳过就没有结果，不知道该走哪条分支",
          "选择重试，或取消运行",
        );
      }
      if (writesChapter(current)) {
        return reject(
          "chapter-write-cannot-skip",
          `「${current.label}」负责把正文写进书里，不能跳过`,
          "跳过后运行会显示完成，但作者批准的正文并没有进书，章节索引里也没有这一章",
          "排除阻塞原因后重试本工序；正文本身有问题（如字数不在硬范围内）时写明意见打回写正文；不想继续请取消运行",
        );
      }
      steps[failed] = { ...current, status: "skipped" };
      events.push({ type: "step_skipped", payload: { stepId: current.stepId, by: "author" } });
      return done();
    }
    // 作者主动重试不受 maxAttempts 限制：上限只约束模型的自动重试。
    steps[failed] = { ...current, status: "running", attempt: current.attempt + 1 };
    events.push({ type: "step_retried", payload: { stepId: current.stepId, attempt: current.attempt + 1, by: "author" } });
    return done();
  }

  const index = steps.findIndex((step) => step.stepId === action.stepId);
  const current = index >= 0 ? steps[index] : undefined;
  if (!current) {
    return reject("unknown-step", `工作流里没有工序「${action.stepId}」`, "工序 id 必须来自当前运行", "重新读取运行状态后再操作");
  }

  switch (action.type) {
    case "submit": {
      if (current.status !== "running") {
        if (current.status === "awaiting_approval") {
          return reject(
            "not-accepting-output",
            `工序「${current.label}」现在不接收产物`,
            "上一份产物正在等作者确认，此时再交会让作者审的内容和最终落盘的对不上",
            "停止产出，等待作者在「工作流」页确认或打回",
          );
        }
        return staleStep(current.stepId, state);
      }
      if (state.status === "blocked") {
        return reject(
          "run-blocked",
          `运行受阻中，暂不接收「${current.label}」的产物`,
          "有工序失败且设为停止，作者要先决定重试、跳过还是取消",
          "等待作者处理受阻的工序",
        );
      }
      let outcome: string | undefined;
      if (current.outcomes.length > 0) {
        if (!action.outcome || !current.outcomes.includes(action.outcome)) {
          return reject(
            "outcome-required",
            `「${current.label}」要给出结果：${current.outcomes.join(" / ")}（收到：${action.outcome ?? "未填"}）`,
            "这道工序之后的流程按结果分支",
            `提交时带上 outcome，取 ${current.outcomes.join(" / ")} 之一`,
          );
        }
        outcome = action.outcome;
      }
      events.push({ type: "candidate_submitted", payload: { stepId: current.stepId, ...(outcome ? { outcome } : {}) } });
      const withOutcome = { ...current, ...(outcome !== undefined ? { outcome } : {}) };
      if (action.audit && !action.audit.passed && current.expectedOutput === "audit") {
        // 审校不通过：有打回线且轮数没用完时自动打回上游重写；否则交作者决定并带警告。
        const rounds = current.autoReturns ?? 0;
        const rejectEdge = recipe.edges.find((edge) => edge.kind === "reject" && edge.source === current.stepId);
        const maxReturns = stepNodes(recipe).find((node) => node.id === current.stepId)?.maxAutoReturns ?? MAX_AUDIT_AUTO_RETURNS;
        // 审校排在改稿之前（如「精修一章」先审已保存的章、再交返修）：意见本来就是给下游改稿用的，
        // 不通过照常往下走，不打回、也不拦给作者；作者在改稿那一步确认。
        if (!rejectEdge && hasDownstreamProseStep(recipe, current.stepId)) {
          steps[index] = current.requiresApproval ? { ...withOutcome, status: "awaiting_approval" } : { ...withOutcome, status: "done" };
          events.push({ type: current.requiresApproval ? "step_awaiting_approval" : "step_done", payload: { stepId: current.stepId, auditPassed: false } });
          return done();
        }
        if (rejectEdge && rounds < maxReturns) {
          resetFrom(recipe, steps, rejectEdge.target, action.audit.note);
          const auditIndex = steps.findIndex((step) => step.stepId === current.stepId);
          steps[auditIndex] = { ...steps[auditIndex]!, autoReturns: rounds + 1 };
          events.push({
            type: "step_auto_returned",
            payload: { stepId: current.stepId, returnTo: rejectEdge.target, round: rounds + 1, note: action.audit.note },
          });
          return done();
        }
        const warning: WorkflowExplanation = rejectEdge
          ? {
            what: `审校已自动打回 ${rounds} 轮，仍未通过`,
            why: `自动返修最多 ${maxReturns} 轮，再改下去多半是在原地打转`,
            action: "看过审校意见后决定：放行，或写明意见打回重写",
          }
          : {
            what: "审校未通过",
            why: "方案没有为这道审校配置打回线，不能自动返修",
            action: "看过审校意见后决定放行或取消；需要自动返修时，在画布上从审校连一条打回线到写正文的工序",
          };
        steps[index] = { ...withOutcome, status: "awaiting_approval", note: warning };
        events.push({ type: "step_awaiting_approval", payload: { stepId: current.stepId, warning: warning.what } });
        return done();
      }
      if (current.requiresApproval && current.approver !== "auto") {
        steps[index] = { ...withOutcome, status: "awaiting_approval" };
        events.push({ type: "step_awaiting_approval", payload: { stepId: current.stepId, approver: current.approver } });
        return done();
      }
      steps[index] = { ...withOutcome, status: "done" };
      events.push({ type: "step_done", payload: { stepId: current.stepId, ...(current.approver === "auto" && current.requiresApproval ? { autoApproved: true } : {}) } });
      return done();
    }

    case "approve": {
      if (current.status !== "awaiting_approval") {
        return reject(
          "nothing-to-approve",
          `工序「${current.label}」没有待确认的产物`,
          "只有提交后等待确认的工序才能批准",
          "等叙述者提交本工序产物后再批准",
        );
      }
      // 分支门禁（或声明了结果的等待确认节点）：放行要给出决定。
      let outcome: string | undefined = current.outcome;
      if (outcome === undefined && current.outcomes.length > 0) {
        if (action.outcome !== undefined && current.outcomes.includes(action.outcome)) {
          outcome = action.outcome;
        } else if (action.outcome !== undefined) {
          return reject(
            "outcome-unknown",
            `决定「${action.outcome}」不是「${current.label}」声明的结果`,
            "放行后的流程按决定分支",
            `outcome 取 ${current.outcomes.join(" / ")} 之一`,
          );
        } else if (current.outcomes.length === 1) {
          outcome = current.outcomes[0]!;
        } else {
          return reject(
            "outcome-required",
            `放行「${current.label}」要给出决定：${current.outcomes.join(" / ")}`,
            "放行后的流程按决定分支，不指明就不知道该走哪条",
            `带上 outcome（${current.outcomes.join(" / ")} 之一）后重试`,
          );
        }
      }
      steps[index] = { ...current, status: "done", ...(outcome !== undefined ? { outcome } : {}) };
      events.push({ type: "step_approved", payload: { stepId: current.stepId, ...(outcome !== undefined ? { outcome } : {}), ...(action.actor ? { by: action.actor } : {}) } });
      return done();
    }

    case "reject": {
      if (current.status === "failed") {
        // 受阻工序打回：落盘等工序因正文问题失败（字数超范围、写前预检拦下）时，
        // 作者带意见把运行打回上游写正文的工序重做，而不是只能取消整个运行。
        const proseTarget = upstreamProseStep(recipe, steps, current.stepId);
        if (!proseTarget) {
          return reject(
            "nothing-to-reject",
            `「${current.label}」受阻，但它的上游没有写正文的工序可以打回`,
            "打回受阻工序只用于让上游重写正文；这道工序的问题与正文无关",
            "排除阻塞原因后重试本工序，或取消运行",
          );
        }
        resetFrom(recipe, steps, proseTarget.stepId, action.note);
        events.push({ type: "step_rejected", payload: { stepId: current.stepId, note: action.note, returnTo: proseTarget.stepId, from: "failed" } });
        return done();
      }
      if (current.status !== "awaiting_approval") {
        return reject(
          "nothing-to-reject",
          `工序「${current.label}」没有待确认的产物`,
          "只有提交后等待确认的工序，或受阻且上游有写正文工序的工序才能打回",
          "等叙述者提交本工序产物后再打回",
        );
      }
      const rejectEdge = recipe.edges.find((edge) => edge.kind === "reject" && edge.source === current.stepId);
      if (rejectEdge) {
        // 打回上游：目标工序及其全部正向下游重置，从目标工序重做。
        const targetId = rejectEdge.target;
        resetFrom(recipe, steps, targetId, action.note);
        events.push({ type: "step_rejected", payload: { stepId: current.stepId, note: action.note, returnTo: targetId } });
        return done();
      }
      if (current.executorKind === "manual-gate") {
        return reject(
          "gate-cannot-reject",
          `「${current.label}」是人工门禁，没有可打回的产物`,
          "门禁只决定是否放行；要打回，需要在画布上从它连一条打回线到要重做的工序",
          "放行请批准；不想继续请取消运行",
        );
      }
      const { outcome: _outcome, ...rest } = current;
      steps[index] = { ...rest, status: "running", attempt: current.attempt + 1, note: action.note };
      events.push({ type: "step_rejected", payload: { stepId: current.stepId, note: action.note } });
      return done();
    }

    case "block": {
      if (current.status !== "running") return staleStep(current.stepId, state);
      if (state.status === "blocked") {
        return reject(
          "run-blocked",
          "运行已受阻，等待作者处理",
          "同一时间只处理一处受阻，避免作者面对多个互相影响的失败",
          "等待作者处理受阻的工序",
        );
      }
      events.push({ type: "step_blocked", payload: { stepId: current.stepId, explanation: action.explanation } });
      if (current.onFailure === "retry" && current.attempt < current.maxAttempts) {
        steps[index] = { ...current, attempt: current.attempt + 1, note: action.explanation };
        events.push({ type: "step_retried", payload: { stepId: current.stepId, attempt: current.attempt + 1 } });
        return done();
      }
      if (current.onFailure === "skip" && current.outcomes.length === 0) {
        steps[index] = { ...current, status: "skipped", note: action.explanation };
        events.push({ type: "step_skipped", payload: { stepId: current.stepId } });
        return done();
      }
      steps[index] = { ...current, status: "failed", note: action.explanation };
      return done();
    }
  }
}
