/**
 * 写作流程门禁：三道可开关的工序门。
 *
 * - strictAcceptance：严格验收——新章入库时，触犯蓝图禁区或仍有严重审计问题就拒绝入库；
 * - blockUnfulfilledBlueprint：没写到也拦——蓝图里要求的内容（场景结果、价值转折、信息点等）没写到也拒绝入库；
 * - volumeGoalReminder：写前提示「本卷目标」——写前预检把当前卷的目标、主线节点与本章位置放进召回包最前面。
 *
 * 优先级（单一权威源：本书设置是默认值，工序开关是覆盖）：
 *   本运行工序上的显式开关 > 本书设置（book.json）> 默认值。
 * 工序开关的选取：进行中的那道工序显式设了就用它；否则取本运行方案里第一道显式设了该开关的工序。
 * 没有进行中的工作流运行时只看本书设置。
 *
 * 向后兼容：三项默认都关；唯一例外是严格验收在工作流落盘时的旧默认——本书从没设过、
 * 方案里也没有工序显式设过，而本运行有落盘工序（工具含 chapter.commit）时，按旧行为严格处理。
 */
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import type { WorkflowStepNode } from "./workflow-graph.js";
import { CHAPTER_WRITE_TOOLS } from "./run-state-machine.js";
import { getActiveWorkflowRunForNarrator, type WorkflowRunRecord } from "./run-store.js";

export const WRITING_GATE_KEYS = ["strictAcceptance", "blockUnfulfilledBlueprint", "volumeGoalReminder"] as const;
export type WritingGateKey = (typeof WRITING_GATE_KEYS)[number];

/** 本书设置里的门禁默认值（book.json 同名字段；未设为 undefined）。 */
export type BookWritingGateConfig = { readonly [K in WritingGateKey]?: unknown };

export type WritingGateSource = "workflow-step" | "book" | "workflow-default" | "default";

export interface ResolvedWritingGate {
  readonly value: boolean;
  readonly source: WritingGateSource;
  /** source=workflow-step 时：生效的工序 id。 */
  readonly stepId?: string;
}

export type ResolvedWritingGates = { readonly [K in WritingGateKey]: ResolvedWritingGate };

export type WritingGateRun = Pick<WorkflowRunRecord, "recipe" | "state">;

function stepNodes(run: WritingGateRun): WorkflowStepNode[] {
  return run.recipe.nodes.filter((node): node is WorkflowStepNode => node.type === "step");
}

/** 运行里按工序顺序排好的工序节点（进行中的排最前）。 */
function orderedSteps(run: WritingGateRun): WorkflowStepNode[] {
  const nodes = stepNodes(run);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const ordered: WorkflowStepNode[] = [];
  const running = run.state.steps.filter((step) => step.status === "running");
  for (const step of [...running, ...run.state.steps]) {
    const node = byId.get(step.stepId);
    if (node && !ordered.includes(node)) ordered.push(node);
  }
  for (const node of nodes) if (!ordered.includes(node)) ordered.push(node);
  return ordered;
}

/** 本运行方案里对该门禁的显式工序开关；没有工序设过返回 undefined。 */
export function workflowStepGate(key: WritingGateKey, run: WritingGateRun): { value: boolean; stepId: string } | undefined {
  for (const node of orderedSteps(run)) {
    if (node.enabled === false) continue;
    const value = node[key];
    if (typeof value === "boolean") return { value, stepId: node.id };
  }
  return undefined;
}

function runPersistsChapter(run: WritingGateRun): boolean {
  return stepNodes(run).some((node) => node.enabled !== false && (node.tools ?? []).some((tool) => CHAPTER_WRITE_TOOLS.has(tool)));
}

export function resolveWritingGate(
  key: WritingGateKey,
  input: { readonly book?: BookWritingGateConfig | null; readonly run?: WritingGateRun | null },
): ResolvedWritingGate {
  const step = input.run ? workflowStepGate(key, input.run) : undefined;
  if (step) return { value: step.value, source: "workflow-step", stepId: step.stepId };
  const bookValue = input.book?.[key];
  if (typeof bookValue === "boolean") return { value: bookValue, source: "book" };
  if (key === "strictAcceptance" && input.run && runPersistsChapter(input.run)) {
    return { value: true, source: "workflow-default" };
  }
  return { value: false, source: "default" };
}

export function resolveWritingGates(input: {
  readonly book?: BookWritingGateConfig | null;
  readonly run?: WritingGateRun | null;
}): ResolvedWritingGates {
  return {
    strictAcceptance: resolveWritingGate("strictAcceptance", input),
    blockUnfulfilledBlueprint: resolveWritingGate("blockUnfulfilledBlueprint", input),
    volumeGoalReminder: resolveWritingGate("volumeGoalReminder", input),
  };
}

/**
 * 本叙述者在本书进行中的工作流运行（门禁解析用）；读不到（无会话、无运行、别的书、表不可用）返回 null。
 */
export function findActiveWritingGateRun(
  storage: StorageDatabase | null | undefined,
  sessionId: string | null | undefined,
  bookId: string,
): WorkflowRunRecord | null {
  const narratorId = sessionId?.trim();
  if (!storage || !narratorId) return null;
  try {
    const run = getActiveWorkflowRunForNarrator(storage, narratorId);
    return run && run.bookId === bookId ? run : null;
  } catch {
    return null;
  }
}

/**
 * 旧接口：工作流落盘的严格验收（只看工序与旧默认，不看本书设置）。
 * 保留给既有调用与测试；新代码用 resolveWritingGate。
 */
export function workflowCommitStrictAcceptance(run: WritingGateRun): boolean {
  const step = workflowStepGate("strictAcceptance", run);
  return step ? step.value : true;
}
