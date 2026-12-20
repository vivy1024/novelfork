/**
 * 工作流「AI 提议草稿」存储（<书>/story/workflows/proposals/<recipeId>.json）。
 *
 * 规则：
 * - 叙述者用 workflow.manage(action="edit") 修改「已发布」方案时不再直接落新版本，而是生成提议；
 *   作者在工作流面板接受后才写入账本（按作者保存开新版本），拒绝则删除提议，账本不变。
 * - 每个方案最多一份待审提议；已有提议时继续叠加指令（以提议后的图为底），baseRevision 不变。
 * - 提议文件放在账本目录下的 proposals/ 子目录：listStoredWorkflowLedgers 只读 story/workflows/*.json，
 *   子目录不会被当成账本读到；整书归档按 story/workflows/ 前缀一并带走。
 * - 接受时校验 revision：账本在提议之后又被改过（作者保存 / 回退）就返回 409，绝不静默覆盖。
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { capChangeSet } from "../canvas-collab/change-set.js";
import { checkDocumentSize } from "../canvas-collab/limits.js";
import { createCanvasSelectionStore } from "../canvas-collab/selection.js";
import type { CanvasChangeSet, CanvasCollabState, CanvasExplanation, CanvasUpdatedBy } from "../canvas-collab/types.js";
import { writeFileAtomic } from "../writing-resource/atomic-write.js";
import { applyWorkflowOps, checkWorkflowGraph, type WorkflowGraphOp, type WorkflowGraphRecipe, type WorkflowRecipeStatus } from "./workflow-graph.js";
import {
  getWorkflowRecipeView,
  saveWorkflowRecipeToLedger,
  WORKFLOW_LEDGERS_DIR,
  workflowLedgerPath,
  type WorkflowRecipeLedgerView,
} from "./workflow-ledger.js";
import {
  applyWorkflowProposalRejections,
  computeWorkflowProposalChanges,
  countWorkflowProposalChanges,
  isEmptyWorkflowProposal,
  workflowProposalItemIds,
  type WorkflowProposalChanges,
  type WorkflowProposalCounts,
} from "./workflow-proposal-model.js";
import { validateWorkflowRecipes, WorkflowStoreError } from "./workflow-store.js";

export * from "./workflow-proposal-model.js";

export const WORKFLOW_PROPOSALS_DIR = join(WORKFLOW_LEDGERS_DIR, "proposals");
export const WORKFLOW_PROPOSAL_SCHEMA_VERSION = 1;

export interface WorkflowProposal {
  readonly schemaVersion: typeof WORKFLOW_PROPOSAL_SCHEMA_VERSION;
  /** 每次生成或叠加都换新 id：作者接受时必须带上自己看到的那一份。 */
  readonly proposalId: string;
  readonly recipeId: string;
  /** 提议时账本的 ledgerRevision；接受时账本必须仍是这个修订。 */
  readonly baseRevision: number;
  /** 提议时的生效版本号（head，0 表示出厂版）。 */
  readonly baseRev: number;
  /** 提议后的完整方案。 */
  readonly proposed: WorkflowGraphRecipe;
  /** 相对基准方案的改动（节点、连线、方案字段）。 */
  readonly changes: WorkflowProposalChanges;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly narratorId?: string;
  readonly note?: string;
  /** 累计叠加的指令条数。 */
  readonly opCount: number;
}

export interface WorkflowExplanationLike {
  readonly what: string;
  readonly why: string;
  readonly action: string;
}

/** 画布协作的三段式说明换成工作流统一的 what / why / action。 */
export function toWorkflowExplanation(explanation: CanvasExplanation): WorkflowExplanationLike {
  return { what: explanation.whatHappened, why: explanation.whyItMatters, action: explanation.suggestedAction };
}

/** 作者当前选区（进程内，5 分钟内有效）；键见 workflowSelectionKey。 */
export const workflowCanvasSelections = createCanvasSelectionStore();

export function workflowSelectionKey(bookId: string, recipeId: string): string {
  return `${bookId}:workflow:${recipeId}`;
}

/** 方案当前协作状态：revision = ledgerRevision；最近一版由作者保存记为 user，否则 agent。 */
export function workflowCollabState(view: WorkflowRecipeLedgerView): Pick<CanvasCollabState, "revision" | "updatedBy"> {
  const head = view.versions.find((entry) => entry.rev === view.head);
  const updatedBy: CanvasUpdatedBy = head?.createdBy === "author" ? "user" : "agent";
  return { revision: view.ledgerRevision, updatedBy };
}

export function workflowProposalPath(bookRoot: string, recipeId: string): string {
  // 复用账本的 id 校验（只允许字母数字点横线下划线）。
  workflowLedgerPath(bookRoot, recipeId);
  return join(bookRoot, WORKFLOW_PROPOSALS_DIR, `${recipeId.trim()}.json`);
}

function corrupted(filePath: string, reason: string): WorkflowStoreError {
  return new WorkflowStoreError(`Workflow proposal "${filePath}" ${reason}`, "CORRUPTED_WORKFLOW_PROPOSAL", 400, {
    what: "工作流的 AI 提议文件已损坏，无法读取",
    why: "提议文件内容不完整或格式不对，继续使用可能接受到错误的改动",
    action: "在工作流面板选择「全部拒绝」删除这份提议，再让叙述者重新提交修改",
  });
}

function isChangeSet(value: unknown): value is CanvasChangeSet {
  const record = value as Record<string, unknown> | null;
  return Boolean(record)
    && ["created", "changed", "removed"].every((key) => Array.isArray(record![key]) && (record![key] as unknown[]).every((id) => typeof id === "string"));
}

export async function readWorkflowProposal(bookRoot: string, recipeId: string): Promise<WorkflowProposal | null> {
  const filePath = workflowProposalPath(bookRoot, recipeId);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw corrupted(filePath, "contains invalid JSON");
  }
  if (
    !parsed
    || parsed.schemaVersion !== WORKFLOW_PROPOSAL_SCHEMA_VERSION
    || typeof parsed.proposalId !== "string"
    || parsed.recipeId !== recipeId.trim()
    || typeof parsed.baseRevision !== "number"
    || typeof parsed.baseRev !== "number"
    || !parsed.changes
    || !isChangeSet((parsed.changes as Record<string, unknown>).nodes)
    || !isChangeSet((parsed.changes as Record<string, unknown>).edges)
  ) {
    throw corrupted(filePath, "has invalid structure");
  }
  let proposed: WorkflowGraphRecipe;
  try {
    [proposed] = validateWorkflowRecipes([parsed.proposed]) as [WorkflowGraphRecipe];
  } catch {
    throw corrupted(filePath, "has an invalid proposed recipe");
  }
  const changes = parsed.changes as Record<string, unknown>;
  return {
    ...(parsed as unknown as WorkflowProposal),
    proposed,
    changes: {
      nodes: changes.nodes as CanvasChangeSet,
      edges: changes.edges as CanvasChangeSet,
      meta: Array.isArray(changes.meta) ? (changes.meta as WorkflowProposalChanges["meta"]) : [],
    },
    opCount: typeof parsed.opCount === "number" ? parsed.opCount : 0,
  };
}

async function writeWorkflowProposal(bookRoot: string, proposal: WorkflowProposal): Promise<void> {
  await mkdir(join(bookRoot, WORKFLOW_PROPOSALS_DIR), { recursive: true });
  await writeFileAtomic(workflowProposalPath(bookRoot, proposal.recipeId), `${JSON.stringify(proposal, null, 2)}\n`);
}

/** 删除待审提议；proposalId 给出时只删同一份（避免误删刚叠加的新提议）。返回是否删除了文件。 */
export async function discardWorkflowProposal(bookRoot: string, recipeId: string, proposalId?: string): Promise<boolean> {
  const existing = await readWorkflowProposal(bookRoot, recipeId).catch((error: unknown) => {
    // 损坏的提议也允许直接撤回
    if (error instanceof WorkflowStoreError && error.code === "CORRUPTED_WORKFLOW_PROPOSAL") return "corrupted" as const;
    throw error;
  });
  if (!existing) return false;
  if (existing !== "corrupted" && proposalId && existing.proposalId !== proposalId) {
    throw new WorkflowStoreError(`Workflow proposal "${recipeId}" changed`, "proposal-changed", 409, {
      what: "AI 提议在你审阅期间又被叙述者更新了",
      why: "按旧的提议操作会处理到你没看过的改动",
      action: "重新加载提议，核对最新改动后再决定",
    });
  }
  await rm(workflowProposalPath(bookRoot, recipeId), { force: true });
  return true;
}

/** 给模型 / 前端看的提议摘要（id 列表按上限截断，计数始终准确）。 */
export function summarizeWorkflowProposal(
  proposal: WorkflowProposal,
  currentRevision?: number,
  options: { readonly capIds?: boolean } = {},
) {
  const counts = countWorkflowProposalChanges(proposal.changes);
  const cap = options.capIds ?? true;
  const nodes = cap ? capChangeSet(proposal.changes.nodes) : { changes: proposal.changes.nodes, truncated: false };
  const edges = cap ? capChangeSet(proposal.changes.edges) : { changes: proposal.changes.edges, truncated: false };
  return {
    proposalId: proposal.proposalId,
    recipeId: proposal.recipeId,
    baseRevision: proposal.baseRevision,
    baseRev: proposal.baseRev,
    created: [...nodes.changes.created],
    changed: [...nodes.changes.changed],
    removed: [...nodes.changes.removed],
    edges: edges.changes,
    meta: proposal.changes.meta,
    counts,
    ...(nodes.truncated || edges.truncated ? { idsTruncated: true } : {}),
    opCount: proposal.opCount,
    createdAt: proposal.createdAt,
    updatedAt: proposal.updatedAt,
    ...(proposal.note ? { note: proposal.note } : {}),
    ...(proposal.narratorId ? { narratorId: proposal.narratorId } : {}),
    stale: currentRevision !== undefined && currentRevision !== proposal.baseRevision,
    issueCount: checkWorkflowGraph(proposal.proposed).length,
  };
}

export type ProposeWorkflowEditResult =
  | { readonly ok: true; readonly proposal: WorkflowProposal; readonly stacked: boolean }
  | { readonly ok: true; readonly proposal: null; readonly cleared: boolean }
  | {
      readonly ok: false;
      readonly code: string;
      readonly explanation: WorkflowExplanationLike;
      readonly failedIndex?: number;
    };

/**
 * 生成或叠加一份 AI 提议（调用方负责 base_revision 校验与 ops 条数上限）。
 * 提议与当前生效版本已无差异时撤回提议并返回 proposal=null。
 */
export async function proposeWorkflowEdit(
  bookRoot: string,
  input: {
    readonly view: WorkflowRecipeLedgerView;
    readonly ops: readonly WorkflowGraphOp[];
    readonly status?: WorkflowRecipeStatus;
    readonly narratorId?: string;
    readonly note?: string;
    readonly now?: number;
  },
): Promise<ProposeWorkflowEditResult> {
  const { view } = input;
  const now = input.now ?? Date.now();
  const existing = await readWorkflowProposal(bookRoot, view.id);
  if (existing && existing.baseRevision !== view.ledgerRevision) {
    return {
      ok: false,
      code: "proposal-stale",
      explanation: {
        what: `方案「${view.current.name}」已有一份待审提议，但它基于修订 ${existing.baseRevision}，方案现在已是修订 ${view.ledgerRevision}`,
        why: "在过期的提议上继续叠加，作者接受时一定会冲突，也可能覆盖作者刚做的修改",
        action: "先用 workflow_manage(action=\"discard_proposal\") 撤回旧提议，再用 action=\"get\" 重新读取方案，基于新的 revision 重新提交修改",
      },
    };
  }
  const base = existing?.proposed ?? view.current;
  const applied = applyWorkflowOps(base, input.ops);
  if (!applied.ok) {
    return { ok: false, code: "ops-rejected", explanation: applied.explanation, failedIndex: applied.failedIndex };
  }
  const status = input.status ?? base.status;
  let proposed: WorkflowGraphRecipe;
  try {
    [proposed] = validateWorkflowRecipes([{ ...applied.recipe, status, createdBy: "narrator", revision: view.ledgerRevision }]) as [WorkflowGraphRecipe];
  } catch (error) {
    return {
      ok: false,
      code: "proposal-invalid",
      explanation: {
        what: `修改后的方案无法通过字段校验：${error instanceof Error ? error.message : String(error)}`,
        why: "提议必须是一份作者接受后就能直接保存的完整方案",
        action: "核对指令里的字段后重新提交",
      },
    };
  }
  const issues = checkWorkflowGraph(proposed);
  if (status === "published" && issues.length > 0) {
    return {
      ok: false,
      code: "proposal-invalid",
      explanation: {
        what: `修改后的「${proposed.name}」还有 ${issues.length} 处结构问题，不能作为已发布方案的提议：${issues[0]!.explanation.what}`,
        why: "作者接受后方案仍保持已发布，结构不完整会让下一次运行直接卡住",
        action: "在同一批指令里把结构补完整（连好起点到终点的路径）；确实要先改成草稿时显式传 status=\"draft\"",
      },
    };
  }
  const changes = computeWorkflowProposalChanges(view.current, proposed);
  if (isEmptyWorkflowProposal(changes)) {
    if (existing) await rm(workflowProposalPath(bookRoot, view.id), { force: true });
    return { ok: true, proposal: null, cleared: Boolean(existing) };
  }
  const note = [existing?.note, input.note?.trim()].filter((item): item is string => Boolean(item)).join("；");
  const proposal: WorkflowProposal = {
    schemaVersion: WORKFLOW_PROPOSAL_SCHEMA_VERSION,
    proposalId: randomUUID(),
    recipeId: view.id,
    baseRevision: view.ledgerRevision,
    baseRev: view.head,
    proposed,
    changes,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    ...(input.narratorId ? { narratorId: input.narratorId } : {}),
    ...(note ? { note } : {}),
    opCount: (existing?.opCount ?? 0) + input.ops.length,
  };
  const sizeFailure = checkDocumentSize(JSON.stringify(proposal), `工作流「${proposed.name}」的提议`, workflowCollabState(view));
  if (sizeFailure) return { ok: false, code: "document-too-large", explanation: toWorkflowExplanation(sizeFailure.explanation) };
  await writeWorkflowProposal(bookRoot, proposal);
  return { ok: true, proposal, stacked: Boolean(existing) };
}

export interface AcceptWorkflowProposalResult {
  readonly view: WorkflowRecipeLedgerView;
  readonly rev: number;
  /** 实际写入的改动（扣除被拒项后）。 */
  readonly applied: WorkflowProposalCounts;
  readonly rejectedCount: number;
  /** 全部被拒、没有写入账本。 */
  readonly unchanged: boolean;
}

/**
 * 作者接受提议（可逐项拒绝）：校验 proposalId 与 revision，按作者保存开新版本并删除提议。
 * 账本在提议之后又被改过时抛 409（revision-conflict），绝不静默覆盖。
 */
export async function acceptWorkflowProposal(
  bookRoot: string,
  recipeId: string,
  input: { readonly proposalId: string; readonly expectedRevision: number; readonly rejectedIds?: readonly string[]; readonly bookId?: string },
): Promise<AcceptWorkflowProposalResult> {
  const proposal = await readWorkflowProposal(bookRoot, recipeId);
  if (!proposal) {
    throw new WorkflowStoreError(`No pending proposal for "${recipeId}"`, "proposal-not-found", 404, {
      what: "这个方案没有待审的 AI 提议",
      why: "提议可能已被接受、撤回，或被叙述者重新生成",
      action: "重新加载工作流面板查看当前状态",
    });
  }
  if (proposal.proposalId !== input.proposalId) {
    throw new WorkflowStoreError(`Workflow proposal "${recipeId}" changed`, "proposal-changed", 409, {
      what: "AI 提议在你审阅期间又被叙述者更新了",
      why: "直接接受会把你还没看过的改动一起写进方案",
      action: "重新加载提议，核对最新改动后再接受",
    });
  }
  const found = await getWorkflowRecipeView(bookRoot, recipeId);
  if (!found) {
    throw new WorkflowStoreError(`找不到工作流方案「${recipeId}」`, "recipe-not-found", 404, {
      what: `找不到工作流方案「${recipeId}」`,
      why: "方案可能已被删除，提议已无处可落",
      action: "选择「全部拒绝」清掉这份提议",
    });
  }
  const view = found.view;
  if (view.ledgerRevision !== proposal.baseRevision || input.expectedRevision !== view.ledgerRevision) {
    const changedSinceProposal = view.ledgerRevision !== proposal.baseRevision;
    throw new WorkflowStoreError(`Revision conflict for workflow proposal "${recipeId}"`, "revision-conflict", 409, changedSinceProposal
      ? {
          what: `「${view.current.name}」在 AI 提议之后又被修改了（提议基于修订 ${proposal.baseRevision}，现在是修订 ${view.ledgerRevision}），这次没有写入`,
          why: "提议是按旧版本算出的差异，直接接受会覆盖之后的修改",
          action: "选择「全部拒绝」清掉这份过期提议，再请叙述者按最新版本重新提交修改",
        }
      : {
          what: `你看到的是修订 ${input.expectedRevision}，方案现在是修订 ${view.ledgerRevision}，这次没有写入`,
          why: "按旧版本接受可能覆盖刚刚写入的修改",
          action: "重新加载方案与提议，核对后再接受",
        });
  }
  const validIds = new Set(workflowProposalItemIds(proposal.changes));
  const rejected = (input.rejectedIds ?? []).filter((id) => validIds.has(id));
  const finalRecipe = applyWorkflowProposalRejections(view.current, proposal.proposed, proposal.changes, rejected);
  const finalChanges = computeWorkflowProposalChanges(view.current, finalRecipe);
  if (isEmptyWorkflowProposal(finalChanges)) {
    await rm(workflowProposalPath(bookRoot, recipeId), { force: true });
    return { view, rev: view.head, applied: countWorkflowProposalChanges(finalChanges), rejectedCount: rejected.length, unchanged: true };
  }
  const note = proposal.note ? `接受 AI 提议：${proposal.note}` : "接受 AI 提议";
  const saved = await saveWorkflowRecipeToLedger(bookRoot, finalRecipe, {
    expectedRevision: proposal.baseRevision,
    createdBy: "author",
    note: rejected.length > 0 ? `${note}（拒绝 ${rejected.length} 项）` : note,
    createNewVersion: true,
  });
  await rm(workflowProposalPath(bookRoot, recipeId), { force: true });
  if (input.bookId && finalChanges.nodes.removed.length > 0) {
    workflowCanvasSelections.removeIds(workflowSelectionKey(input.bookId, recipeId), finalChanges.nodes.removed);
  }
  return {
    view: saved.view,
    rev: saved.rev,
    applied: countWorkflowProposalChanges(finalChanges),
    rejectedCount: rejected.length,
    unchanged: false,
  };
}
