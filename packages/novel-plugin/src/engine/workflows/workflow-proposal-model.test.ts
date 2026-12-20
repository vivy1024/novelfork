import { describe, expect, it } from "vitest";

import { FANQIE_XUANHUAN_SERIAL_RECIPE } from "./novel-workflows.js";
import { applyWorkflowOps, checkWorkflowGraph, type WorkflowGraphOp, type WorkflowGraphRecipe } from "./workflow-graph.js";
import {
  applyWorkflowProposalRejections,
  buildWorkflowProposalReviewGraph,
  computeWorkflowProposalChanges,
  isEmptyWorkflowProposal,
  proposalMetaItemId,
  workflowProposalItemIds,
} from "./workflow-proposal-model.js";

const base: WorkflowGraphRecipe = { ...FANQIE_XUANHUAN_SERIAL_RECIPE, revision: 0 };

const ops: WorkflowGraphOp[] = [
  { op: "add_node", node: { type: "step", id: "step-polish", label: "润色", kind: "context-load", tools: ["jingwei.read"] } as never },
  { op: "disconnect", source: "step-draft", target: "step-adversarial-audit" },
  { op: "connect", source: "step-draft", target: "step-polish" },
  { op: "connect", source: "step-polish", target: "step-adversarial-audit" },
  { op: "update_node", id: "step-blueprint", patch: { label: "镜头蓝图·加强" } },
  { op: "remove_node", id: "step-deduce" },
  { op: "connect", source: "step-context", target: "step-blueprint" },
  { op: "set_meta", patch: { description: "AI 改过的说明" } },
];

function propose(): WorkflowGraphRecipe {
  const applied = applyWorkflowOps(base, ops);
  if (!applied.ok) throw new Error(applied.explanation.what);
  return applied.recipe;
}

describe("工作流提议差异模型", () => {
  it("节点、连线各自三组 id，外加改动的方案字段；画布位置不算改动", () => {
    const proposed = propose();
    const changes = computeWorkflowProposalChanges(base, proposed);
    expect(changes.nodes).toEqual({ created: ["step-polish"], changed: ["step-blueprint"], removed: ["step-deduce"] });
    expect(changes.edges.created).toHaveLength(3);
    expect(changes.edges.removed).toHaveLength(3);
    expect(changes.meta).toEqual(["description"]);

    const moved = { ...base, layout: { positions: { "step-draft": { x: 9, y: 9 } } } };
    expect(isEmptyWorkflowProposal(computeWorkflowProposalChanges(base, moved))).toBe(true);
  });

  it("不拒绝任何项时原样返回提议；全部拒绝回到基准结构", () => {
    const proposed = propose();
    const changes = computeWorkflowProposalChanges(base, proposed);
    expect(applyWorkflowProposalRejections(base, proposed, changes, [])).toBe(proposed);
    const all = applyWorkflowProposalRejections(base, proposed, changes, workflowProposalItemIds(changes));
    expect(isEmptyWorkflowProposal(computeWorkflowProposalChanges(base, all))).toBe(true);
    expect(all.nodes.map((node) => node.id)).toEqual(base.nodes.map((node) => node.id));
  });

  it("逐项拒绝：恢复被删节点连同相连的被删连线，新增节点被拒时它的连线随之丢弃，字段还原", () => {
    const proposed = propose();
    const changes = computeWorkflowProposalChanges(base, proposed);
    const shortcut = proposed.edges.find((edge) => edge.source === "step-context" && edge.target === "step-blueprint")!;
    const removedDraftAudit = base.edges.find((edge) => edge.source === "step-draft" && edge.target === "step-adversarial-audit")!;
    const result = applyWorkflowProposalRejections(base, proposed, changes, [
      "step-deduce",
      shortcut.id,
      "step-polish",
      removedDraftAudit.id,
      proposalMetaItemId("description"),
    ]);
    expect(result.nodes.map((node) => node.id)).toContain("step-deduce");
    expect(result.nodes.map((node) => node.id)).not.toContain("step-polish");
    // 恢复的节点按基准顺序插回
    const order = result.nodes.map((node) => node.id);
    expect(order.indexOf("step-deduce")).toBe(order.indexOf("step-context") + 1);
    expect(result.edges.some((edge) => edge.source === "step-polish" || edge.target === "step-polish")).toBe(false);
    expect(result.edges.some((edge) => edge.id === removedDraftAudit.id)).toBe(true);
    expect(result.description).toBe(base.description);
    expect(result.nodes.find((node) => node.id === "step-blueprint")!.label).toBe("镜头蓝图·加强");
    expect(checkWorkflowGraph(result)).toEqual([]);
  });

  it("差异审阅图：被删节点与仍有两端的被删连线以幽灵形式并回，所有节点都有位置", () => {
    const proposed = propose();
    const changes = computeWorkflowProposalChanges(base, proposed);
    const review = buildWorkflowProposalReviewGraph(base, proposed, changes);
    expect(review.ghostNodeIds).toEqual(["step-deduce"]);
    expect(review.ghostEdgeIds).toHaveLength(3);
    for (const node of review.recipe.nodes) {
      expect(review.recipe.layout!.positions[node.id], node.id).toBeTruthy();
    }
  });

  it("pinned 经 applyWorkflowOps 保留并剔除已删节点", () => {
    const pinnedBase = { ...base, layout: { positions: { "step-deduce": { x: 1, y: 1 }, "step-draft": { x: 2, y: 2 } }, pinned: ["step-deduce", "step-draft"] } };
    const applied = applyWorkflowOps(pinnedBase, [{ op: "remove_node", id: "step-deduce" }]);
    expect(applied.ok && applied.recipe.layout?.pinned).toEqual(["step-draft"]);
  });
});
