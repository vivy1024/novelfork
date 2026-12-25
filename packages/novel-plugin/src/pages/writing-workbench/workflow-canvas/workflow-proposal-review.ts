/**
 * 工作流 AI 提议差异审阅的前端纯逻辑：
 * - 接口返回的提议载荷类型；
 * - 审阅清单（每项可勾选「拒绝此项」）；
 * - 画布三色高亮（新增 / 修改 / 删除）。
 */

import type { CanvasHighlightKind } from "../canvas-kit/highlight";
import type { WorkflowGraphRecipe } from "../../../engine/workflows/workflow-graph.js";
import {
  buildWorkflowProposalReviewGraph,
  proposalMetaItemId,
  WORKFLOW_PROPOSAL_META_LABELS,
  type WorkflowProposalChanges,
  type WorkflowProposalCounts,
  type WorkflowProposalReviewGraph,
} from "../../../engine/workflows/workflow-proposal-model.js";

export interface WorkflowProposalPayload {
  readonly proposalId: string;
  readonly recipeId: string;
  readonly baseRevision: number;
  readonly baseRev: number;
  readonly counts: WorkflowProposalCounts;
  readonly changes: WorkflowProposalChanges;
  readonly proposed: WorkflowGraphRecipe;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly narratorId?: string;
  readonly note?: string;
  readonly stale: boolean;
  readonly issueCount: number;
}

/** 识别由作者在 draw.io 编辑器中提交生成的待审提议。 */
export function isDrawioAuthorProposal(proposal: Pick<WorkflowProposalPayload, "narratorId" | "note">): boolean {
  return !proposal.narratorId && Boolean(proposal.note?.includes("draw.io"));
}

export interface WorkflowProposalResponse {
  readonly ledgerRevision: number;
  readonly base: WorkflowGraphRecipe;
  readonly proposal: WorkflowProposalPayload | null;
}

export type ProposalItemKind = "created" | "changed" | "removed";

export interface ProposalReviewItem {
  /** 拒绝清单里用的 id（节点 / 连线 id，或 `meta:<字段>`）。 */
  readonly id: string;
  readonly target: "node" | "edge" | "meta";
  readonly kind: ProposalItemKind;
  readonly label: string;
}

export const PROPOSAL_KIND_LABELS: Readonly<Record<ProposalItemKind, string>> = {
  created: "新增",
  changed: "修改",
  removed: "删除",
};

function nodeLabel(id: string, ...recipes: readonly WorkflowGraphRecipe[]): string {
  for (const recipe of recipes) {
    const node = recipe.nodes.find((item) => item.id === id);
    if (node) return node.label;
  }
  return id;
}

/** 审阅清单：节点在前、连线在后、方案字段最后；连线写成「起点 → 终点」。 */
export function proposalReviewItems(base: WorkflowGraphRecipe, proposal: Pick<WorkflowProposalPayload, "changes" | "proposed">): ProposalReviewItem[] {
  const { changes, proposed } = proposal;
  const items: ProposalReviewItem[] = [];
  const kinds: ProposalItemKind[] = ["created", "changed", "removed"];
  for (const kind of kinds) {
    for (const id of changes.nodes[kind]) {
      items.push({ id, target: "node", kind, label: kind === "removed" ? nodeLabel(id, base, proposed) : nodeLabel(id, proposed, base) });
    }
  }
  for (const kind of kinds) {
    for (const id of changes.edges[kind]) {
      const edge = (kind === "removed" ? base : proposed).edges.find((item) => item.id === id)
        ?? base.edges.find((item) => item.id === id);
      const text = edge
        ? `${nodeLabel(edge.source, proposed, base)} → ${nodeLabel(edge.target, proposed, base)}${edge.kind === "reject" ? "（打回）" : edge.outcome ? `（${edge.outcome}）` : ""}`
        : id;
      items.push({ id, target: "edge", kind, label: `连线 ${text}` });
    }
  }
  for (const key of changes.meta) {
    items.push({ id: proposalMetaItemId(key), target: "meta", kind: "changed", label: WORKFLOW_PROPOSAL_META_LABELS[key] });
  }
  return items;
}

/** 画布三色高亮：节点与连线按改动类别着色。 */
export function proposalHighlights(changes: WorkflowProposalChanges): Map<string, CanvasHighlightKind> {
  const map = new Map<string, CanvasHighlightKind>();
  for (const set of [changes.nodes, changes.edges]) {
    for (const id of set.created) map.set(id, "created");
    for (const id of set.changed) map.set(id, "changed");
    for (const id of set.removed) map.set(id, "removed");
  }
  return map;
}

export function proposalReviewGraph(base: WorkflowGraphRecipe, proposal: Pick<WorkflowProposalPayload, "changes" | "proposed">): WorkflowProposalReviewGraph {
  return buildWorkflowProposalReviewGraph(base, proposal.proposed, proposal.changes);
}
