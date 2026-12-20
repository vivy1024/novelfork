import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { executeWorkflowRecipeTool } from "../handlers/workflow-recipe-tools.js";
import { listWorkflowRecipeViews } from "../engine/workflows/workflow-ledger.js";
import { workflowProposalPath } from "../engine/workflows/workflow-proposal.js";
import type { WorkflowGraphRecipe } from "../engine/workflows/workflow-graph.js";
import { NOVEL_BUILTIN_WORKFLOWS } from "../engine/workflows/novel-workflows.js";
import { createWorkflowsRouter } from "./workflows.js";

type ToolResult = { ok: boolean; error?: string; summary?: string; data?: Record<string, any> };

let bookDir: string;
let router: ReturnType<typeof createWorkflowsRouter>;
const RECIPE = "fanqie-xuanhuan-serial";

async function manage(input: Record<string, unknown>): Promise<ToolResult> {
  const result = await executeWorkflowRecipeTool(
    "workflow.manage",
    input,
    { bookId: "book-1", root: bookDir },
    { sessionId: "narrator-1" } as never,
  );
  if (!result) throw new Error("workflow.manage 没有被分派");
  return result as ToolResult;
}

async function api(path: string, init?: RequestInit) {
  const res = await router.request(`/api/books/book-1${path}`, init);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/** 插入一道润色工序、改蓝图名、删掉前提演绎（并把上下文直连蓝图）。 */
const proposalOps = [
  { op: "add_node", node: { type: "step", id: "step-polish", label: "润色", kind: "context-load", tools: ["jingwei.read"] } },
  { op: "disconnect", source: "step-draft", target: "step-adversarial-audit" },
  { op: "connect", source: "step-draft", target: "step-polish" },
  { op: "connect", source: "step-polish", target: "step-adversarial-audit" },
  { op: "update_node", id: "step-blueprint", patch: { label: "镜头蓝图·加强" } },
  { op: "remove_node", id: "step-deduce" },
  { op: "connect", source: "step-context", target: "step-blueprint" },
];

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

beforeEach(async () => {
  bookDir = await mkdtemp(join(tmpdir(), "novelfork-wf-proposal-"));
  router = createWorkflowsRouter({} as never, { resolveBookRoot: () => bookDir });
});

afterEach(async () => {
  await rm(bookDir, { recursive: true, force: true });
});

describe("工作流 AI 提议草稿：已发布方案先审阅再生效", () => {
  it("修改已发布方案只生成提议：返回 created/changed/removed 三组 id，账本不变，提议文件不会被当成账本读到", async () => {
    const result = await manage({ action: "edit", recipeId: RECIPE, base_revision: 0, note: "加润色", ops: proposalOps });
    expect(result.ok, result.summary).toBe(true);
    expect(result.summary).toContain("接受后才生效");
    expect(result.data!.proposal).toMatchObject({
      created: ["step-polish"],
      changed: ["step-blueprint"],
      removed: ["step-deduce"],
      baseRevision: 0,
      stale: false,
    });
    expect(result.data!.proposal.counts.created).toBeGreaterThanOrEqual(1);
    expect(result.data!.artifact).toMatchObject({ kind: "workbench-deep-link", id: `workflow-proposal:${RECIPE}` });

    // 方案本体没变：没有落账本，读取仍是出厂版并提示有待审提议
    expect(await exists(join(bookDir, "story", "workflows", `${RECIPE}.json`))).toBe(false);
    expect(await exists(workflowProposalPath(bookDir, RECIPE))).toBe(true);
    const views = await listWorkflowRecipeViews(bookDir);
    expect(views).toHaveLength(NOVEL_BUILTIN_WORKFLOWS.length);
    const got = await manage({ action: "get", recipeId: RECIPE });
    expect(got.data!.recipe.nodes.some((node: { id: string }) => node.id === "step-polish")).toBe(false);
    expect(got.data!.pendingProposal).toMatchObject({ proposalId: result.data!.proposal.proposalId });

    // 叠加：在提议之上继续改，baseRevision 不变、提议 id 更新
    const stacked = await manage({ action: "edit", recipeId: RECIPE, base_revision: 0, ops: [{ op: "update_node", id: "step-polish", patch: { label: "精修润色" } }] });
    expect(stacked.ok, stacked.summary).toBe(true);
    expect(stacked.data!.proposal.baseRevision).toBe(0);
    expect(stacked.data!.proposal.proposalId).not.toBe(result.data!.proposal.proposalId);
    expect(stacked.data!.proposed.nodes.find((node: { id: string }) => node.id === "step-polish").label).toBe("精修润色");
  });

  it("接受提议：按作者保存开新版本并删除提议；GET 提议返回基准方案与完整差异", async () => {
    const proposed = await manage({ action: "edit", recipeId: RECIPE, base_revision: 0, ops: proposalOps });
    const read = await api(`/workflow-recipes/${RECIPE}/proposal`);
    expect(read.status).toBe(200);
    expect(read.body.ledgerRevision).toBe(0);
    expect(read.body.base.nodes.some((node: { id: string }) => node.id === "step-deduce")).toBe(true);
    expect(read.body.proposal.changes.nodes.removed).toEqual(["step-deduce"]);

    const accepted = await api(`/workflow-recipes/${RECIPE}/proposal/accept`, json("POST", {
      proposalId: proposed.data!.proposal.proposalId,
      expectedRevision: 0,
    }));
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.rev).toBe(1);
    expect(accepted.body.ledger.versions[0].createdBy).toBe("author");
    const ids = (accepted.body.recipe as WorkflowGraphRecipe).nodes.map((node) => node.id);
    expect(ids).toContain("step-polish");
    expect(ids).not.toContain("step-deduce");
    expect(await exists(workflowProposalPath(bookDir, RECIPE))).toBe(false);
    const after = await api(`/workflow-recipes/${RECIPE}/proposal`);
    expect(after.body.proposal).toBeNull();
  });

  it("逐项拒绝：被拒的删除恢复（连同相连的被删连线）、被拒的修改还原、被拒的新增连线删掉", async () => {
    const proposed = await manage({ action: "edit", recipeId: RECIPE, base_revision: 0, ops: proposalOps });
    const read = await api(`/workflow-recipes/${RECIPE}/proposal`);
    const shortcut = (read.body.proposal.proposed as WorkflowGraphRecipe).edges.find((edge) => edge.source === "step-context" && edge.target === "step-blueprint")!;
    const accepted = await api(`/workflow-recipes/${RECIPE}/proposal/accept`, json("POST", {
      proposalId: proposed.data!.proposal.proposalId,
      expectedRevision: 0,
      rejectedIds: ["step-deduce", "step-blueprint", shortcut.id, "不存在的id"],
    }));
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.rejectedCount).toBe(3);
    const recipe = accepted.body.recipe as WorkflowGraphRecipe;
    expect(recipe.nodes.find((node) => node.id === "step-deduce")).toBeTruthy();
    expect(recipe.nodes.find((node) => node.id === "step-blueprint")!.label).not.toBe("镜头蓝图·加强");
    expect(recipe.nodes.find((node) => node.id === "step-polish")).toBeTruthy();
    expect(recipe.edges.some((edge) => edge.source === "step-context" && edge.target === "step-deduce")).toBe(true);
    expect(recipe.edges.some((edge) => edge.source === "step-deduce" && edge.target === "step-blueprint")).toBe(true);
    expect(recipe.edges.some((edge) => edge.id === shortcut.id)).toBe(false);
    expect(accepted.body.issues).toEqual([]);
  });

  it("全部拒绝：删除提议，账本保持不变", async () => {
    const proposed = await manage({ action: "edit", recipeId: RECIPE, base_revision: 0, ops: proposalOps });
    const rejected = await api(`/workflow-recipes/${RECIPE}/proposal?proposalId=${proposed.data!.proposal.proposalId}`, { method: "DELETE" });
    expect(rejected).toMatchObject({ status: 200, body: { discarded: true } });
    expect(await exists(workflowProposalPath(bookDir, RECIPE))).toBe(false);
    expect(await exists(join(bookDir, "story", "workflows", `${RECIPE}.json`))).toBe(false);

    // 叙述者也可以自己撤回
    await manage({ action: "edit", recipeId: RECIPE, base_revision: 0, ops: proposalOps });
    const discarded = await manage({ action: "discard_proposal", recipeId: RECIPE });
    expect(discarded).toMatchObject({ ok: true, data: { discarded: true } });
  });

  it("revision 冲突：作者在提议后保存过，接受返回 409 带三段式说明；叙述者按旧 revision 写报 user_edited，叠加报 proposal-stale", async () => {
    const proposed = await manage({ action: "edit", recipeId: RECIPE, base_revision: 0, ops: proposalOps });
    const base = (await api(`/workflow-recipes/${RECIPE}/proposal`)).body.base as WorkflowGraphRecipe;
    const saved = await api(`/workflow-recipes/${RECIPE}`, json("PUT", { recipe: { ...base, description: "作者手改" }, expectedRevision: 0 }));
    expect(saved.status).toBe(200);
    expect(saved.body.ledger.ledgerRevision).toBe(1);

    const conflict = await api(`/workflow-recipes/${RECIPE}/proposal/accept`, json("POST", {
      proposalId: proposed.data!.proposal.proposalId,
      expectedRevision: 1,
    }));
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("revision-conflict");
    expect(conflict.body.explanation).toMatchObject({ what: expect.any(String), why: expect.any(String), action: expect.any(String) });
    // 没有静默覆盖：作者的修改还在，提议也还在等作者处理
    const current = await api(`/workflow-recipes/${RECIPE}/versions`);
    expect(current.body.recipe.description).toBe("作者手改");
    expect((await api(`/workflow-recipes/${RECIPE}/proposal`)).body.proposal.stale).toBe(true);

    const userEdited = await manage({ action: "edit", recipeId: RECIPE, base_revision: 0, ops: [{ op: "set_meta", patch: { description: "AI 想改" } }] });
    expect(userEdited).toMatchObject({ ok: false, error: "user_edited", data: { revision: 1, updatedBy: "user" } });

    const stale = await manage({ action: "edit", recipeId: RECIPE, base_revision: 1, ops: [{ op: "set_meta", patch: { description: "AI 想改" } }] });
    expect(stale).toMatchObject({ ok: false, error: "proposal-stale" });
  });

  it("缺 base_revision 拒绝；ops 超过 200 条整批拒绝，不生成提议", async () => {
    const missing = await manage({ action: "edit", recipeId: RECIPE, ops: [{ op: "set_meta", patch: { description: "x" } }] });
    expect(missing).toMatchObject({ ok: false, error: "invalid" });

    const tooMany = Array.from({ length: 201 }, (_, index) => ({ op: "set_meta", patch: { description: `第 ${index} 次` } }));
    const rejected = await manage({ action: "edit", recipeId: RECIPE, base_revision: 0, ops: tooMany });
    expect(rejected).toMatchObject({ ok: false, error: "invalid" });
    expect(rejected.summary).toContain("200");
    expect(await exists(workflowProposalPath(bookDir, RECIPE))).toBe(false);
  });

  it("已发布方案的提议必须结构完整；草稿方案照常直接保存", async () => {
    const broken = await manage({ action: "edit", recipeId: RECIPE, base_revision: 0, ops: [{ op: "disconnect", source: "step-draft", target: "step-adversarial-audit" }] });
    expect(broken).toMatchObject({ ok: false, error: "proposal-invalid" });
    expect(await exists(workflowProposalPath(bookDir, RECIPE))).toBe(false);
  });

  it("作者选区经 PUT 上报，叙述者 get 方案时附带", async () => {
    const reported = await api(`/workflow-recipes/${RECIPE}/selection`, json("PUT", { ids: ["step-draft"] }));
    expect(reported.status).toBe(200);
    const got = await manage({ action: "get", recipeId: RECIPE });
    expect(got.data!.selection).toMatchObject({ ids: ["step-draft"] });
    expect(got.summary).toContain("作者当前选中");

    const invalid = await api(`/workflow-recipes/${RECIPE}/selection`, json("PUT", { ids: "step-draft" }));
    expect(invalid.status).toBe(400);
    expect(invalid.body.explanation).toBeTruthy();
  });

  it("提议文件损坏时读取报带说明的错误，仍可全部拒绝撤回", async () => {
    await manage({ action: "edit", recipeId: RECIPE, base_revision: 0, ops: proposalOps });
    const path = workflowProposalPath(bookDir, RECIPE);
    expect(JSON.parse(await readFile(path, "utf8")).recipeId).toBe(RECIPE);
    await writeFile(path, "{坏掉的", "utf8");
    const read = await api(`/workflow-recipes/${RECIPE}/proposal`);
    expect(read.status).toBe(400);
    expect(read.body.explanation).toBeTruthy();
    const discarded = await api(`/workflow-recipes/${RECIPE}/proposal`, { method: "DELETE" });
    expect(discarded).toMatchObject({ status: 200, body: { discarded: true } });
    expect(await exists(path)).toBe(false);
  });
});
