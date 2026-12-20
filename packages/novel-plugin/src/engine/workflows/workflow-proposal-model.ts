/**
 * 工作流「AI 提议草稿」的纯逻辑（前后端共用，无 Node 依赖）：
 * - 比较基准方案与提议方案，得出节点 / 连线各自的 created / changed / removed 与改动的方案字段；
 * - 作者逐项拒绝后，把被拒项退回基准版本，得出最终要落账本的方案；
 * - 差异审阅时把被删除的节点、连线以「幽灵」形式并回画布。
 */

import { diffById, stableStringify } from "../canvas-collab/change-set.js";
import type { CanvasChangeSet } from "../canvas-collab/types.js";
import {
  layoutWorkflowGraph,
  type WorkflowGraphEdge,
  type WorkflowGraphNode,
  type WorkflowGraphRecipe,
  type WorkflowNodePosition,
} from "./workflow-graph.js";

/** 提议里可单独拒绝的方案字段（与 set_meta 可改字段一致，外加发布状态）。 */
export const WORKFLOW_PROPOSAL_META_KEYS = [
  "name",
  "description",
  "genre",
  "status",
  "resultStrategy",
  "maxRetries",
  "commandId",
  "scope",
  "executionPolicy",
  "inputSchema",
] as const;

export type WorkflowProposalMetaKey = (typeof WORKFLOW_PROPOSAL_META_KEYS)[number];

export const WORKFLOW_PROPOSAL_META_LABELS: Readonly<Record<WorkflowProposalMetaKey, string>> = {
  name: "方案名称",
  description: "方案说明",
  genre: "题材",
  status: "发布状态",
  resultStrategy: "结果策略",
  maxRetries: "重试次数",
  commandId: "命令名",
  scope: "运行作用域",
  executionPolicy: "执行方式",
  inputSchema: "运行参数表",
};

/** 方案字段在拒绝清单里的 id：`meta:<字段>`。 */
export function proposalMetaItemId(key: WorkflowProposalMetaKey): string {
  return `meta:${key}`;
}

export interface WorkflowProposalChanges {
  readonly nodes: CanvasChangeSet;
  readonly edges: CanvasChangeSet;
  readonly meta: readonly WorkflowProposalMetaKey[];
}

export interface WorkflowProposalCounts {
  readonly created: number;
  readonly changed: number;
  readonly removed: number;
  readonly meta: number;
}

const nodeId = (node: WorkflowGraphNode) => node.id;
const edgeId = (edge: WorkflowGraphEdge) => edge.id;

/** 比较基准与提议：节点、连线各自三组 id，外加改动的方案字段。画布位置不算改动。 */
export function computeWorkflowProposalChanges(base: WorkflowGraphRecipe, proposed: WorkflowGraphRecipe): WorkflowProposalChanges {
  const meta = WORKFLOW_PROPOSAL_META_KEYS.filter(
    (key) => stableStringify(base[key]) !== stableStringify(proposed[key]),
  );
  return {
    nodes: diffById(base.nodes, proposed.nodes, nodeId),
    edges: diffById(base.edges, proposed.edges, edgeId),
    meta,
  };
}

export function countWorkflowProposalChanges(changes: WorkflowProposalChanges): WorkflowProposalCounts {
  return {
    created: changes.nodes.created.length + changes.edges.created.length,
    changed: changes.nodes.changed.length + changes.edges.changed.length,
    removed: changes.nodes.removed.length + changes.edges.removed.length,
    meta: changes.meta.length,
  };
}

export function isEmptyWorkflowProposal(changes: WorkflowProposalChanges): boolean {
  const counts = countWorkflowProposalChanges(changes);
  return counts.created + counts.changed + counts.removed + counts.meta === 0;
}

/** 提议里全部可拒绝项的 id（节点、连线、`meta:<字段>`）。 */
export function workflowProposalItemIds(changes: WorkflowProposalChanges): string[] {
  return [
    ...changes.nodes.created, ...changes.nodes.changed, ...changes.nodes.removed,
    ...changes.edges.created, ...changes.edges.changed, ...changes.edges.removed,
    ...changes.meta.map(proposalMetaItemId),
  ];
}

/**
 * 逐项拒绝：被拒的节点 / 连线退回基准版本——新增的删掉、修改的还原、删除的恢复；
 * 恢复被删节点时，一并恢复与它相连、同样被提议删掉的连线；最后丢弃端点已不存在的连线。
 * 被拒的方案字段（`meta:<字段>`）还原为基准值。不修改入参。
 */
export function applyWorkflowProposalRejections(
  base: WorkflowGraphRecipe,
  proposed: WorkflowGraphRecipe,
  changes: WorkflowProposalChanges,
  rejectedIds: readonly string[],
): WorkflowGraphRecipe {
  const rejected = new Set(rejectedIds);
  if (rejected.size === 0) return proposed;

  const baseNodes = new Map(base.nodes.map((node) => [node.id, node]));
  const baseEdges = new Map(base.edges.map((edge) => [edge.id, edge]));
  const createdNodes = new Set(changes.nodes.created);
  const changedNodes = new Set(changes.nodes.changed);
  const createdEdges = new Set(changes.edges.created);
  const changedEdges = new Set(changes.edges.changed);

  const restoredNodeIds = changes.nodes.removed.filter((id) => rejected.has(id) && baseNodes.has(id));
  const restoredNodeSet = new Set(restoredNodeIds);

  const nodes: WorkflowGraphNode[] = [];
  for (const node of proposed.nodes) {
    if (rejected.has(node.id) && createdNodes.has(node.id)) continue;
    nodes.push(rejected.has(node.id) && changedNodes.has(node.id) ? (baseNodes.get(node.id) ?? node) : node);
  }
  // 恢复的节点按基准顺序插回（在基准里排在它前面的最近一个仍存在的节点之后）。
  for (const id of restoredNodeIds) {
    const order = base.nodes.map((node) => node.id);
    const at = order.indexOf(id);
    let insertAfter = -1;
    for (let i = at - 1; i >= 0; i--) {
      const index = nodes.findIndex((node) => node.id === order[i]);
      if (index >= 0) {
        insertAfter = index;
        break;
      }
    }
    nodes.splice(insertAfter + 1, 0, baseNodes.get(id)!);
  }
  const alive = new Set(nodes.map((node) => node.id));

  const edges: WorkflowGraphEdge[] = [];
  for (const edge of proposed.edges) {
    if (rejected.has(edge.id) && createdEdges.has(edge.id)) continue;
    edges.push(rejected.has(edge.id) && changedEdges.has(edge.id) ? (baseEdges.get(edge.id) ?? edge) : edge);
  }
  for (const id of changes.edges.removed) {
    const edge = baseEdges.get(id);
    if (!edge) continue;
    if (rejected.has(id) || restoredNodeSet.has(edge.source) || restoredNodeSet.has(edge.target)) edges.push(edge);
  }
  const keptEdges = edges.filter((edge) => alive.has(edge.source) && alive.has(edge.target));

  const metaPatch: Record<string, unknown> = {};
  const dropKeys: string[] = [];
  for (const key of changes.meta) {
    if (!rejected.has(proposalMetaItemId(key))) continue;
    if (base[key] === undefined) dropKeys.push(key);
    else metaPatch[key] = base[key];
  }

  const positions: Record<string, WorkflowNodePosition> = {};
  const proposedPositions = proposed.layout?.positions ?? {};
  const basePositions = base.layout?.positions ?? {};
  for (const id of alive) {
    const position = restoredNodeSet.has(id) ? (basePositions[id] ?? proposedPositions[id]) : (proposedPositions[id] ?? basePositions[id]);
    if (position) positions[id] = position;
  }
  const pinned = [...new Set([...(proposed.layout?.pinned ?? []), ...(base.layout?.pinned ?? []).filter((id) => restoredNodeSet.has(id))])]
    .filter((id) => id in positions);

  const result: Record<string, unknown> = {
    ...proposed,
    ...metaPatch,
    nodes,
    edges: keptEdges,
  };
  for (const key of dropKeys) delete result[key];
  if (proposed.layout || base.layout) {
    result.layout = { positions, ...(pinned.length > 0 ? { pinned } : {}) };
  } else {
    delete result.layout;
  }
  return result as unknown as WorkflowGraphRecipe;
}

export interface WorkflowProposalReviewGraph {
  /** 提议后的图 + 以幽灵形式并回的被删节点与连线；位置已全部补齐。 */
  readonly recipe: WorkflowGraphRecipe;
  readonly ghostNodeIds: readonly string[];
  readonly ghostEdgeIds: readonly string[];
}

/** 差异审阅用的展示图：提议后的图里补上被删除的节点（幽灵）与仍有两端的被删连线。 */
export function buildWorkflowProposalReviewGraph(
  base: WorkflowGraphRecipe,
  proposed: WorkflowGraphRecipe,
  changes: WorkflowProposalChanges,
): WorkflowProposalReviewGraph {
  const basePositions = layoutWorkflowGraph(base);
  const ghostNodes = changes.nodes.removed
    .map((id) => base.nodes.find((node) => node.id === id))
    .filter((node): node is WorkflowGraphNode => Boolean(node));
  const nodes = [...proposed.nodes, ...ghostNodes];
  const present = new Set(nodes.map((node) => node.id));
  const ghostEdges = changes.edges.removed
    .map((id) => base.edges.find((edge) => edge.id === id))
    .filter((edge): edge is WorkflowGraphEdge => Boolean(edge) && present.has(edge!.source) && present.has(edge!.target));
  const known: Record<string, WorkflowNodePosition> = {};
  for (const node of nodes) {
    const position = proposed.layout?.positions?.[node.id] ?? basePositions[node.id];
    if (position) known[node.id] = position;
  }
  const edges = [...proposed.edges, ...ghostEdges];
  const positions = layoutWorkflowGraph({ nodes, edges, layout: { positions: known } });
  return {
    recipe: { ...proposed, nodes, edges, layout: { positions } },
    ghostNodeIds: ghostNodes.map((node) => node.id),
    ghostEdgeIds: ghostEdges.map((edge) => edge.id),
  };
}
