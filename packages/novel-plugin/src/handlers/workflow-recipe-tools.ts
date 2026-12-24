/**
 * 叙述者侧的工作流与子代理一等公民工具（workflow.manage）。
 *
 * 原则：「一套操作，两个入口」——与画布共用同一组版本账本服务（workflow-ledger / subagent-ledger）
 * 和同一套 applyWorkflowOps 校验。安全靠 Runtime 权限模式与不可变版本树可回退，不再按身份把叙述者降级为二等公民。
 *
 * target: "recipe"（默认）| "agent"
 * actions:
 * - list / get / versions / diff
 * - create / copy / edit / distill（recipe）
 *   已发布方案的 edit 不直接落版本，而是生成「AI 提议草稿」，作者在工作流面板接受后才生效；
 *   proposal 读取待审提议，discard_proposal 撤回。
 * - rollback / label / set_head / set_default（recipe）
 * - start（recipe）
 */

import { getStorageDatabase } from "@vivy1024/novelfork-core";
import type { RuntimeToolResult, ToolExecutionContext } from "@vivy1024/novelfork-core/plugins";

import {
  copySubagentInLedger,
  generateUniqueSubagentId,
  getSubagentView,
  labelSubagentVersion,
  listSubagentViews,
  rollbackSubagentLedger,
  saveSubagentToLedger,
  setSubagentHead,
  type SubagentDefinitionBody,
  type SubagentLedgerView,
} from "../engine/agents/subagent-ledger.js";
import { readBookDefaultWorkflow, setBookDefaultWorkflow } from "../engine/workflows/book-default-workflow.js";
import { startWorkflowRun } from "../engine/workflows/run-service.js";
import {
  applyWorkflowOps,
  checkWorkflowGraph,
  END_NODE_ID,
  START_NODE_ID,
  stepNodes,
  WORKFLOW_GRAPH_SCHEMA_VERSION,
  type WorkflowGraphOp,
  type WorkflowGraphRecipe,
} from "../engine/workflows/workflow-graph.js";
import {
  copyWorkflowRecipeInLedger,
  getWorkflowRecipeView,
  labelWorkflowRecipeVersion,
  listWorkflowRecipeViews,
  rollbackWorkflowRecipeLedger,
  saveWorkflowRecipeToLedger,
  setWorkflowRecipeHead,
  type WorkflowRecipeLedgerView,
} from "../engine/workflows/workflow-ledger.js";
import { WorkflowStoreError } from "../engine/workflows/workflow-store.js";
import {
  drawioXmlToWorkflowConversion,
  workflowRecipeToDrawioXml,
} from "../engine/workflows/workflow-drawio-codec.js";
import {
  discardWorkflowProposal,
  proposeWorkflowEdit,
  readWorkflowProposal,
  summarizeWorkflowProposal,
  toWorkflowExplanation,
  workflowCanvasSelections,
  workflowCollabState,
  workflowSelectionKey,
} from "../engine/workflows/workflow-proposal.js";
import { checkBaseRevision, invalidBaseRevisionFailure, missingBaseRevisionFailure, resolveBaseRevision } from "../engine/canvas-collab/revision.js";
import { checkOperationBatch } from "../engine/canvas-collab/limits.js";
import type { CanvasWriteFailure } from "../engine/canvas-collab/types.js";
import type { NovelWorkflowStepKind } from "../engine/workflows/novel-workflows.js";
import type { TrustedRuntimeBookBinding } from "./runtime-domain-tools.js";
import { toWorkflowToolView } from "./workflow-run-tools.js";

export const WORKFLOW_RECIPE_TOOL_NAMES = ["workflow.manage"] as const;

const RECIPE_ACTIONS = [
  "list",
  "get",
  "versions",
  "diff",
  "create",
  "copy",
  "edit",
  "distill",
  "rollback",
  "label",
  "set_head",
  "set_default",
  "start",
  "proposal",
  "discard_proposal",
  "open_drawio",
  "sync_drawio",
] as const;

const AGENT_ACTIONS = [
  "list",
  "get",
  "versions",
  "diff",
  "create",
  "copy",
  "edit",
  "rollback",
  "label",
  "set_head",
] as const;

function fail(error: string, summary: string, data?: unknown): RuntimeToolResult {
  return { ok: false, error, summary, ...(data === undefined ? {} : { data }) };
}

function explainedFailure(
  code: string,
  explanation: { what: string; why: string; action: string },
  extra: Record<string, unknown> = {},
): RuntimeToolResult {
  return fail(code, `${explanation.what}。${explanation.why}。${explanation.action}。`, { explanation, ...extra });
}

/** 画布协作失败（stale / user_edited / invalid）：错误码即失败原因，附当前 revision 与三段式说明。 */
function canvasFailure(failure: CanvasWriteFailure): RuntimeToolResult {
  return fail(failure.reason, failure.error, {
    reason: failure.reason,
    explanation: toWorkflowExplanation(failure.explanation),
    ...(failure.revision !== undefined ? { revision: failure.revision } : {}),
    ...(failure.updatedBy ? { updatedBy: failure.updatedBy } : {}),
  });
}

const RECIPE_READ_HINT = "workflow_manage(action=\"get\", recipeId=…)";

function parseOptionalInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

/** 给模型看的方案：去掉画布位置（排版交给画布，模型只管结构）。 */
function recipeForModel(recipe: WorkflowGraphRecipe) {
  const { layout: _layout, ...rest } = recipe;
  return { ...rest, issues: checkWorkflowGraph(recipe) };
}

function summarizeRecipeView(view: WorkflowRecipeLedgerView) {
  const recipe = view.current;
  return {
    id: view.id,
    name: recipe.name,
    description: recipe.description,
    status: recipe.status,
    isBuiltin: view.isBuiltin,
    customized: view.customized,
    head: view.head,
    revision: view.ledgerRevision,
    versionCount: view.versions.length,
    ...(recipe.createdBy ? { createdBy: recipe.createdBy } : {}),
    stepCount: stepNodes(recipe).length,
    issueCount: checkWorkflowGraph(recipe).length,
  };
}

function summarizeAgentView(view: SubagentLedgerView) {
  return {
    id: view.id,
    nameZh: view.current.nameZh,
    description: view.current.description,
    isBuiltin: view.isBuiltin,
    customized: view.customized,
    head: view.head,
    revision: view.ledgerRevision,
    versionCount: view.versions.length,
    tools: view.current.tools,
    ...(view.current.defaultModel ? { defaultModel: view.current.defaultModel } : {}),
  };
}

function emptyRecipe(id: string, name: string, status: "draft" | "published" = "draft"): WorkflowGraphRecipe {
  return {
    schemaVersion: WORKFLOW_GRAPH_SCHEMA_VERSION,
    id,
    name,
    commandId: `/novel:${id}`,
    description: "",
    status,
    revision: 0,
    createdBy: "narrator",
    nodes: [
      { id: START_NODE_ID, type: "start", label: "开始" },
      { id: END_NODE_ID, type: "end", label: "完成" },
    ],
    edges: [],
    resultStrategy: "formal-chapter",
    maxRetries: 1,
  };
}

function slugId(text: string, taken: ReadonlySet<string>, fallback = "workflow"): string {
  const base = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || fallback;
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

function readOps(raw: unknown): WorkflowGraphOp[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  return raw.filter(
    (op): op is WorkflowGraphOp =>
      typeof op === "object" && op !== null && typeof (op as { op?: unknown }).op === "string",
  );
}

function diffRecipes(a: WorkflowGraphRecipe, b: WorkflowGraphRecipe) {
  const stepsA = new Map(stepNodes(a).map((s) => [s.id, s]));
  const stepsB = new Map(stepNodes(b).map((s) => [s.id, s]));
  const addedSteps = [...stepsB.keys()].filter((id) => !stepsA.has(id));
  const removedSteps = [...stepsA.keys()].filter((id) => !stepsB.has(id));
  const changedSteps: string[] = [];
  for (const [id, stepA] of stepsA) {
    const stepB = stepsB.get(id);
    if (stepB && JSON.stringify(stepA) !== JSON.stringify(stepB)) changedSteps.push(id);
  }
  const metaChanges: string[] = [];
  if (a.name !== b.name) metaChanges.push(`名称: ${a.name} → ${b.name}`);
  if (a.status !== b.status) metaChanges.push(`状态: ${a.status} → ${b.status}`);
  if (a.description !== b.description) metaChanges.push("描述已变更");
  const edgesChanged = JSON.stringify(a.edges) !== JSON.stringify(b.edges);
  return { metaChanges, addedSteps, removedSteps, changedSteps, edgesChanged };
}

function diffAgents(a: SubagentDefinitionBody, b: SubagentDefinitionBody) {
  const changes: string[] = [];
  if (a.nameZh !== b.nameZh) changes.push(`名称: ${a.nameZh} → ${b.nameZh}`);
  if (a.description !== b.description) changes.push("职责说明已变更");
  if (a.defaultModel !== b.defaultModel) changes.push(`模型: ${a.defaultModel ?? "跟随默认"} → ${b.defaultModel ?? "跟随默认"}`);
  const addedTools = b.tools.filter((t) => !a.tools.includes(t));
  const removedTools = a.tools.filter((t) => !b.tools.includes(t));
  if (addedTools.length > 0) changes.push(`新增工具: ${addedTools.join("、")}`);
  if (removedTools.length > 0) changes.push(`移除工具: ${removedTools.join("、")}`);
  const promptChanged = a.prompt !== b.prompt;
  if (promptChanged) changes.push(`提示词字数: ${a.prompt.length} → ${b.prompt.length}`);
  return { changes, addedTools, removedTools, promptChanged };
}

// ─── 子代理分支（target === "agent"） ─────────────────────────────────────────

async function executeAgentManage(
  action: string,
  input: Readonly<Record<string, unknown>>,
  binding: TrustedRuntimeBookBinding,
  narratorId: string | undefined,
): Promise<RuntimeToolResult> {
  if (!(AGENT_ACTIONS as readonly string[]).includes(action)) {
    return fail("invalid-action", `未知的 agent 操作：${action}。支持 ${AGENT_ACTIONS.join(" | ")}。`);
  }

  const agentId = typeof input.agentId === "string" ? input.agentId.trim() : "";

  if (action === "list") {
    const views = await listSubagentViews(binding.root);
    return {
      ok: true,
      summary: `本书共有 ${views.length} 位帮手（${views.filter((v) => v.customized).length} 位已有本书版本）。`,
      data: { agents: views.map(summarizeAgentView) },
    };
  }

  if (action === "get") {
    if (!agentId) return fail("agent-id-required", "必须提供 agentId。");
    const rev = parseOptionalInt(input.rev);
    const found = await getSubagentView(binding.root, agentId, rev);
    if (!found) return fail("agent-not-found", `找不到帮手「${agentId}」${rev !== undefined ? ` v${rev}` : ""}。`);
    return {
      ok: true,
      summary: `帮手「${found.body.nameZh}」（${found.rev === 0 ? "出厂版" : `v${found.rev}`}，修订 ${found.view.ledgerRevision}）。`,
      data: { agent: found.body, rev: found.rev, ledger: found.view },
    };
  }

  if (action === "versions") {
    if (!agentId) return fail("agent-id-required", "必须提供 agentId。");
    const found = await getSubagentView(binding.root, agentId);
    if (!found) return fail("agent-not-found", `找不到帮手「${agentId}」。`);
    return {
      ok: true,
      summary: `帮手「${found.view.current.nameZh}」当前 head=v${found.view.head}，共 ${found.view.versions.length} 个历史版本。`,
      data: { agentId, head: found.view.head, revision: found.view.ledgerRevision, isBuiltin: found.view.isBuiltin, versions: found.view.versions },
    };
  }

  if (action === "diff") {
    if (!agentId) return fail("agent-id-required", "必须提供 agentId。");
    const fromRev = parseOptionalInt(input.fromRev) ?? 0;
    const toRev = parseOptionalInt(input.toRev);
    const a = await getSubagentView(binding.root, agentId, fromRev);
    const b = await getSubagentView(binding.root, agentId, toRev);
    if (!a || !b) return fail("version-not-found", `无法读取帮手「${agentId}」要对比的版本。`);
    const diff = diffAgents(a.body, b.body);
    return {
      ok: true,
      summary: `帮手「${agentId}」v${a.rev} → v${b.rev}：${diff.changes.join("；") || "无差异"}。`,
      data: { agentId, fromRev: a.rev, toRev: b.rev, diff },
    };
  }

  if (action === "create") {
    const patch = (input.patch && typeof input.patch === "object" ? input.patch : input) as Record<string, unknown>;
    const nameZh = typeof patch.nameZh === "string" ? patch.nameZh.trim() : typeof input.name === "string" ? input.name.trim() : "";
    if (!nameZh) return fail("name-required", "新建帮手需要 nameZh（中文名）。");
    const newId = await generateUniqueSubagentId(binding.root, agentId || nameZh);
    const note = typeof input.note === "string" && input.note.trim() ? input.note.trim() : "叙述者新建帮手";
    try {
      const saved = await saveSubagentToLedger(
        binding.root,
        {
          id: newId,
          nameZh,
          description: typeof patch.description === "string" ? patch.description : "",
          tools: Array.isArray(patch.tools) ? patch.tools.filter((t): t is string => typeof t === "string") : undefined,
          prompt: typeof patch.prompt === "string" ? patch.prompt : "",
          ...(typeof patch.defaultModel === "string" && patch.defaultModel.trim() ? { defaultModel: patch.defaultModel.trim() } : {}),
        },
        {
          expectedRevision: 0,
          createdBy: "narrator",
          ...(narratorId ? { narratorId } : {}),
          note,
          origin: { kind: "blank" },
        },
      );
      return {
        ok: true,
        summary: `已新建帮手「${saved.view.current.nameZh}」（id="${saved.view.id}"，v${saved.rev}）。`,
        data: { agent: saved.view.current, rev: saved.rev, ledger: saved.view },
      };
    } catch (error) {
      return fail("agent-create-failed", error instanceof Error ? error.message : String(error));
    }
  }

  if (action === "copy") {
    const fromId = typeof input.copyFrom === "string" && input.copyFrom.trim() ? input.copyFrom.trim() : agentId;
    if (!fromId) return fail("copy-from-required", "复制帮手需要提供 copyFrom（源帮手 id）。");
    const fromRev = parseOptionalInt(input.fromRev);
    try {
      const view = await copySubagentInLedger(binding.root, {
        fromId,
        ...(fromRev !== undefined ? { fromRev } : {}),
        ...(typeof input.newId === "string" && input.newId.trim() ? { newId: input.newId.trim() } : {}),
        ...(typeof input.name === "string" && input.name.trim() ? { nameZh: input.name.trim() } : {}),
        createdBy: "narrator",
        ...(narratorId ? { narratorId } : {}),
        ...(typeof input.note === "string" && input.note.trim() ? { note: input.note.trim() } : {}),
      });
      return {
        ok: true,
        summary: `已复制生成新帮手「${view.current.nameZh}」（id="${view.id}"，v${view.head}）。`,
        data: { agent: view.current, ledger: view },
      };
    } catch (error) {
      return fail("agent-copy-failed", error instanceof Error ? error.message : String(error));
    }
  }

  if (action === "edit") {
    if (!agentId) return fail("agent-id-required", "编辑帮手需要提供 agentId。");
    const found = await getSubagentView(binding.root, agentId);
    if (!found) return fail("agent-not-found", `找不到帮手「${agentId}」。`);
    const patch = (input.patch && typeof input.patch === "object" ? input.patch : input) as Record<string, unknown>;
    const note = typeof input.note === "string" && input.note.trim() ? input.note.trim() : "";
    if (!note) {
      return fail("note-required", "叙述者修改帮手必须填写 note（说明改了什么、为什么改），便于作者在版本抽屉审阅与回退。");
    }
    const prev = found.body;
    const expectedRevision = parseOptionalInt(input.expectedRevision);
    try {
      const saved = await saveSubagentToLedger(
        binding.root,
        {
          ...prev,
          id: agentId,
          nameZh: typeof patch.nameZh === "string" && patch.nameZh.trim() ? patch.nameZh.trim() : prev.nameZh,
          description: typeof patch.description === "string" ? patch.description : prev.description,
          tools: Array.isArray(patch.tools) ? patch.tools.filter((t): t is string => typeof t === "string") : prev.tools,
          prompt: typeof patch.prompt === "string" ? patch.prompt : prev.prompt,
          ...(patch.defaultModel !== undefined
            ? (typeof patch.defaultModel === "string" && patch.defaultModel.trim() ? { defaultModel: patch.defaultModel.trim() } : {})
            : (prev.defaultModel ? { defaultModel: prev.defaultModel } : {})),
        },
        {
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          createdBy: "narrator",
          ...(narratorId ? { narratorId } : {}),
          note,
          ...(typeof input.label === "string" ? { label: input.label } : {}),
        },
      );
      const diff = diffAgents(prev, saved.view.current);
      return {
        ok: true,
        summary: `帮手「${saved.view.current.nameZh}」已落新版本 v${saved.rev}（${diff.changes.join("；") || "已保存"}）。`,
        data: { agent: saved.view.current, rev: saved.rev, ledger: saved.view, diff },
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return fail(msg.includes("版本冲突") ? "revision-conflict" : "agent-edit-failed", msg);
    }
  }

  if (action === "rollback") {
    if (!agentId) return fail("agent-id-required", "回退帮手需要提供 agentId。");
    const targetRev = parseOptionalInt(input.targetRev);
    if (targetRev === undefined || targetRev < 0) return fail("invalid-rev", "targetRev 必须是非负整数（0 表示出厂版）。");
    try {
      const rolled = await rollbackSubagentLedger(binding.root, agentId, targetRev, {
        createdBy: "narrator",
        ...(narratorId ? { narratorId } : {}),
        ...(typeof input.note === "string" ? { note: input.note } : {}),
      });
      return {
        ok: true,
        summary: `帮手「${rolled.view.current.nameZh}」已回退到 v${targetRev}，生成新版本 v${rolled.rev}。`,
        data: { agent: rolled.view.current, rev: rolled.rev, ledger: rolled.view },
      };
    } catch (error) {
      return fail("agent-rollback-failed", error instanceof Error ? error.message : String(error));
    }
  }

  if (action === "label") {
    if (!agentId) return fail("agent-id-required", "必须提供 agentId。");
    const rev = parseOptionalInt(input.rev);
    if (rev === undefined || rev < 1) return fail("invalid-rev", "rev 必须是正整数。");
    try {
      const view = await labelSubagentVersion(binding.root, agentId, rev, typeof input.label === "string" ? input.label : null);
      return { ok: true, summary: `已更新帮手「${view.current.nameZh}」v${rev} 的标签。`, data: { ledger: view } };
    } catch (error) {
      return fail("agent-label-failed", error instanceof Error ? error.message : String(error));
    }
  }

  // set_head
  if (!agentId) return fail("agent-id-required", "必须提供 agentId。");
  const rev = parseOptionalInt(input.rev);
  if (rev === undefined || rev < 1) return fail("invalid-rev", "rev 必须是正整数。");
  try {
    const view = await setSubagentHead(binding.root, agentId, rev);
    return { ok: true, summary: `已将帮手「${view.current.nameZh}」生效版本切换为 v${rev}。`, data: { agent: view.current, ledger: view } };
  } catch (error) {
    return fail("agent-set-head-failed", error instanceof Error ? error.message : String(error));
  }
}

// ─── 工作流方案分支（target === "recipe"） ───────────────────────────────────

export async function executeWorkflowRecipeTool(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  binding: TrustedRuntimeBookBinding,
  context: ToolExecutionContext,
): Promise<RuntimeToolResult | null> {
  const wire = toolName.replace(/\./g, "_");
  if (wire !== "workflow_manage") return null;

  const target = typeof input.target === "string" ? input.target.trim().toLowerCase() : "recipe";
  if (target !== "recipe" && target !== "agent") {
    return fail("invalid-target", `未知的 target：${String(input.target)}。支持 recipe | agent。`);
  }

  const manageAction = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
  const narratorId = context.sessionId?.trim();

  if (target === "agent") {
    return executeAgentManage(manageAction, input, binding, narratorId);
  }

  if (!(RECIPE_ACTIONS as readonly string[]).includes(manageAction)) {
    return fail("invalid-action", `未知的 workflow.manage action：${String(input.action ?? "")}。支持 ${RECIPE_ACTIONS.join(" | ")}。`);
  }

  let views: WorkflowRecipeLedgerView[];
  try {
    views = await listWorkflowRecipeViews(binding.root);
  } catch (error) {
    if (error instanceof WorkflowStoreError) return fail(error.code, error.message);
    throw error;
  }
  const findView = (id: unknown) => (typeof id === "string" ? views.find((v) => v.id === id.trim()) : undefined);

  if (manageAction === "list") {
    return {
      ok: true,
      summary: `本书有 ${views.length} 个工作流方案（${views.filter((v) => v.current.status === "published").length} 个已发布）。`,
      data: { recipes: views.map(summarizeRecipeView) },
    };
  }

  if (manageAction === "get") {
    const recipeId = typeof input.recipeId === "string" ? input.recipeId.trim() : "";
    const rev = parseOptionalInt(input.rev);
    if (!recipeId) return fail("recipe-not-found", "必须提供 recipeId。");
    const found = await getWorkflowRecipeView(binding.root, recipeId, rev);
    if (!found) return fail("recipe-not-found", `找不到方案「${recipeId}」。先调用 workflow_manage(action="list") 查看可用方案。`);
    const selection = rev === undefined ? workflowCanvasSelections.get(workflowSelectionKey(binding.bookId, found.view.id)) : undefined;
    const liveSelection = selection ? { ids: selection.ids.filter((id) => found.body.nodes.some((node) => node.id === id) || found.body.edges.some((edge) => edge.id === id)), at: selection.at } : undefined;
    const pending = await readWorkflowProposal(binding.root, found.view.id).catch(() => null);
    const notes = [
      liveSelection && liveSelection.ids.length > 0 ? `作者当前选中：${liveSelection.ids.join("、")}` : "",
      pending ? `有一份待作者审阅的 AI 提议（${pending.proposalId.slice(0, 8)}），继续 edit 会在它之上叠加` : "",
    ].filter(Boolean);
    return {
      ok: true,
      summary: `方案「${found.body.name}」（${found.body.status === "published" ? "已发布" : "草稿"}，${found.rev === 0 ? "出厂版" : `v${found.rev}`}，revision ${found.view.ledgerRevision}，修改时作为 base_revision 传回）。${notes.length > 0 ? `${notes.join("；")}。` : ""}`,
      data: {
        recipe: recipeForModel(found.body),
        rev: found.rev,
        revision: found.view.ledgerRevision,
        ledger: found.view,
        ...(liveSelection && liveSelection.ids.length > 0 ? { selection: liveSelection } : {}),
        ...(pending ? { pendingProposal: summarizeWorkflowProposal(pending, found.view.ledgerRevision) } : {}),
      },
    };
  }

  if (manageAction === "open_drawio") {
    const recipeId = typeof input.recipeId === "string" ? input.recipeId.trim() : "";
    const view = findView(recipeId);
    if (!view) {
      return explainedFailure("recipe-not-found", {
        what: `找不到工作流方案「${recipeId}」`,
        why: "方案可能已被删除或编号有误",
        action: '先调用 workflow_manage(action="list") 查看可用方案，再传正确的 recipeId',
      });
    }
    const encoded = workflowRecipeToDrawioXml(view.current);
    if (!encoded.ok) return explainedFailure(encoded.code, encoded.explanation);
    const title = `工作流 · ${view.current.name} [${view.id}]`;
    return {
      ok: true,
      summary: `已将工作流「${view.current.name}」（revision ${view.ledgerRevision}）导出为 draw.io XML（${encoded.cellCount} 个元素）。编辑完成后调用 workflow_manage(action="sync_drawio", recipeId="${view.id}", base_revision=${view.ledgerRevision}, xml=…) 同步回来。`,
      data: {
        recipeId: view.id,
        title,
        revision: view.ledgerRevision,
        status: view.current.status,
        xml: encoded.xml,
        cellCount: encoded.cellCount,
        byteLength: encoded.byteLength,
      },
    };
  }

  if (manageAction === "sync_drawio") {
    const recipeId = typeof input.recipeId === "string" ? input.recipeId.trim() : "";
    const view = findView(recipeId);
    if (!view) {
      return explainedFailure("recipe-not-found", {
        what: `找不到工作流方案「${recipeId}」`,
        why: "方案可能已被删除或编号有误",
        action: '先调用 workflow_manage(action="list") 查看可用方案，再传正确的 recipeId',
      });
    }
    const xml = typeof input.xml === "string" ? input.xml : "";
    if (!xml.trim()) {
      return explainedFailure("drawio-xml-required", {
        what: "缺少要同步的 draw.io XML 内容",
        why: "没有图数据就无法解析工作流改动",
        action: "先从 draw.io 读取最新 XML，再连同 base_revision 一起传回",
      });
    }
    const state = workflowCollabState(view);
    const hint = { canvasLabel: `工作流「${view.current.name}」`, readHint: RECIPE_READ_HINT };
    const resolved = resolveBaseRevision(input, ["expectedRevision"]);
    let baseRevision: number;
    if (resolved.kind === "base") {
      baseRevision = resolved.value;
    } else if (resolved.kind === "legacy") {
      const legacy = typeof resolved.value === "string" && /^\d+$/u.test(resolved.value.trim()) ? Number(resolved.value.trim()) : parseOptionalInt(resolved.value);
      if (legacy === undefined || legacy < 0) return canvasFailure(invalidBaseRevisionFailure(resolved.value, state, hint));
      baseRevision = legacy;
    } else if (resolved.kind === "invalid") {
      return canvasFailure(invalidBaseRevisionFailure(resolved.raw, state, hint));
    } else {
      return canvasFailure(missingBaseRevisionFailure(state, hint));
    }
    const conflict = checkBaseRevision(state, baseRevision, hint);
    if (conflict) return canvasFailure(conflict);

    const converted = drawioXmlToWorkflowConversion(xml, { baseRecipe: view.current });
    if (!converted.ok) return explainedFailure(converted.code, converted.explanation);
    if (converted.sourceRecipeId && converted.sourceRecipeId !== view.id) {
      return explainedFailure("drawio-recipe-mismatch", {
        what: `这份 draw.io 内容属于方案「${converted.sourceRecipeId}」，与目标「${view.id}」不一致`,
        why: "跨方案同步会把目标方案的名称、指令和整张图误覆盖",
        action: `改传 recipeId="${converted.sourceRecipeId}"，或重新 open_drawio 读取目标方案`,
      });
    }
    if (converted.opsError) {
      return explainedFailure("ops-rejected", converted.opsError);
    }
    if (converted.ops.length > 0) {
      const batchFailure = checkOperationBatch(converted.ops);
      if (batchFailure) return canvasFailure(batchFailure);
    }

    if (!converted.hasStructuralChanges && !converted.hasUnrecognized) {
      return {
        ok: true,
        summary: `draw.io 图与方案「${view.current.name}」当前版本结构一致，无需写入（revision ${view.ledgerRevision}）。`,
        data: { recipeId: view.id, outcome: "unchanged", revision: view.ledgerRevision },
      };
    }

    // 已发布方案或包含未识别图形：一律走提议草稿，绝不静默覆盖
    if (view.current.status === "published" || converted.hasUnrecognized) {
      const needsDraft = view.current.status === "published" && converted.issues.length > 0;
      const note = typeof input.note === "string" && input.note.trim()
        ? input.note.trim()
        : converted.hasUnrecognized
          ? `draw.io 同步识别到 ${converted.unrecognizedSuggestions.length} 处待确认元素${needsDraft ? "（暂按草稿提议）" : ""}`
          : "叙述者从 draw.io 同步工作流改动";
      const proposed = await proposeWorkflowEdit(binding.root, {
        view,
        ops: converted.ops,
        ...(needsDraft ? { status: "draft" } : {}),
        ...(narratorId ? { narratorId } : {}),
        note,
      });
      if (!proposed.ok) {
        return explainedFailure(proposed.code, proposed.explanation, { revision: view.ledgerRevision });
      }
      if (proposed.proposal === null) {
        return {
          ok: true,
          summary: `同步后的 draw.io 图与方案「${view.current.name}」无实质差异，未生成提议。`,
          data: { recipeId: view.id, outcome: "unchanged", proposal: null, revision: view.ledgerRevision },
        };
      }
      const summary = summarizeWorkflowProposal(proposed.proposal, view.ledgerRevision);
      return {
        ok: true,
        summary:
          `已从 draw.io 为「${view.current.name}」生成修改提议（新增 ${summary.counts.created}、修改 ${summary.counts.changed}、删除 ${summary.counts.removed}` +
          `${converted.unrecognizedSuggestions.length > 0 ? `，含 ${converted.unrecognizedSuggestions.length} 处未识别图形建议` : ""}` +
          `${needsDraft ? "，因尚有未连接节点暂将状态设为草稿" : ""}）。` +
          `方案尚未生效（仍是 revision ${view.ledgerRevision}），请作者在工作流面板审阅接受。`,
        data: {
          recipeId: view.id,
          outcome: "proposal",
          proposal: summary,
          proposed: recipeForModel(proposed.proposal.proposed),
          unrecognizedSuggestions: converted.unrecognizedSuggestions,
          revision: view.ledgerRevision,
          artifact: {
            kind: "workbench-deep-link",
            id: `workflow-proposal:${view.id}`,
            title: `「${view.current.name}」的 draw.io 同步提议`,
            metadata: { label: "打开差异预览", target: { type: "workflow-proposal", recipeId: view.id } },
          },
        },
      };
    }

    // 草稿方案且无未识别图形：直接落账本（历史可回退）
    const saved = await saveWorkflowRecipeToLedger(
      binding.root,
      { ...converted.recipe, status: "draft", createdBy: "narrator" },
      {
        expectedRevision: baseRevision,
        createdBy: "narrator",
        ...(narratorId ? { narratorId } : {}),
        note: typeof input.note === "string" && input.note.trim() ? input.note.trim() : "叙述者从 draw.io 同步草稿",
      },
    );
    return {
      ok: true,
      summary: `已从 draw.io 同步草稿「${saved.view.current.name}」至 v${saved.rev}（revision ${saved.view.ledgerRevision}）。`,
      data: {
        recipeId: view.id,
        outcome: "applied",
        recipe: recipeForModel(saved.view.current),
        rev: saved.rev,
        revision: saved.view.ledgerRevision,
        ledger: saved.view,
      },
    };
  }

  if (manageAction === "proposal" || manageAction === "discard_proposal") {
    const recipeId = typeof input.recipeId === "string" ? input.recipeId.trim() : "";
    const view = findView(recipeId);
    if (!view) return fail("recipe-not-found", `找不到方案「${recipeId}」。`);
    try {
      if (manageAction === "discard_proposal") {
        const discarded = await discardWorkflowProposal(binding.root, view.id);
        return {
          ok: true,
          summary: discarded ? `已撤回方案「${view.current.name}」的待审提议，方案保持 revision ${view.ledgerRevision} 不变。` : `方案「${view.current.name}」没有待审提议。`,
          data: { recipeId: view.id, discarded, revision: view.ledgerRevision },
        };
      }
      const pending = await readWorkflowProposal(binding.root, view.id);
      if (!pending) {
        return { ok: true, summary: `方案「${view.current.name}」没有待审提议。`, data: { recipeId: view.id, proposal: null, revision: view.ledgerRevision } };
      }
      const summary = summarizeWorkflowProposal(pending, view.ledgerRevision);
      return {
        ok: true,
        summary: summary.stale
          ? `方案「${view.current.name}」的待审提议已过期（基于 revision ${pending.baseRevision}，现在是 ${view.ledgerRevision}），作者无法接受；请 discard_proposal 后按最新版本重新提交。`
          : `方案「${view.current.name}」有一份待作者审阅的提议：新增 ${summary.counts.created}、修改 ${summary.counts.changed}、删除 ${summary.counts.removed}${summary.counts.meta > 0 ? `、方案字段 ${summary.counts.meta} 项` : ""}。作者在工作流面板接受后才生效。`,
        data: { recipeId: view.id, proposal: summary, proposed: recipeForModel(pending.proposed), revision: view.ledgerRevision },
      };
    } catch (error) {
      if (error instanceof WorkflowStoreError && error.explanation) return explainedFailure(error.code, error.explanation);
      return fail("proposal-failed", error instanceof Error ? error.message : String(error));
    }
  }

  if (manageAction === "versions") {
    const recipeId = typeof input.recipeId === "string" ? input.recipeId.trim() : "";
    const view = findView(recipeId);
    if (!view) return fail("recipe-not-found", `找不到方案「${recipeId}」。`);
    return {
      ok: true,
      summary: `方案「${view.current.name}」当前 head=v${view.head}，共 ${view.versions.length} 个版本。`,
      data: { recipeId: view.id, head: view.head, revision: view.ledgerRevision, isBuiltin: view.isBuiltin, builtinUpdated: view.builtinUpdated, versions: view.versions },
    };
  }

  if (manageAction === "diff") {
    const recipeId = typeof input.recipeId === "string" ? input.recipeId.trim() : "";
    const fromRev = parseOptionalInt(input.fromRev) ?? 0;
    const toRev = parseOptionalInt(input.toRev);
    if (!recipeId) return fail("recipe-not-found", "必须提供 recipeId。");
    const a = await getWorkflowRecipeView(binding.root, recipeId, fromRev);
    const b = await getWorkflowRecipeView(binding.root, recipeId, toRev);
    if (!a || !b) return fail("version-not-found", `无法读取方案「${recipeId}」要对比的版本。`);
    const diff = diffRecipes(a.body, b.body);
    return {
      ok: true,
      summary: `方案「${recipeId}」v${a.rev} → v${b.rev}：新增工序 ${diff.addedSteps.length}、移除 ${diff.removedSteps.length}、修改 ${diff.changedSteps.length}。`,
      data: { recipeId, fromRev: a.rev, toRev: b.rev, diff },
    };
  }

  if (manageAction === "start") {
    if (!narratorId) return fail("missing-session", "缺少宿主注入的会话标识，无法启动工作流。");
    const chapterNumber = typeof input.chapterNumber === "number" ? input.chapterNumber : Number.NaN;
    let recipeId = typeof input.recipeId === "string" ? input.recipeId.trim() : "";
    if (!recipeId) {
      const fallback = await readBookDefaultWorkflow(binding.root);
      if (!fallback.recipeId) {
        return explainedFailure("default-workflow-missing", fallback.notice ?? {
          what: "本书还没有默认工作流",
          why: "没指定方案时按本书默认工作流启动",
          action: "先用 workflow_manage(action=\"list\") 选一个已发布的方案，带 recipeId 启动",
        });
      }
      recipeId = fallback.recipeId;
    }
    const recipeRev = parseOptionalInt(input.rev);
    const storage = getStorageDatabase();
    const started = await startWorkflowRun({
      storage,
      bookId: binding.bookId,
      bookRoot: binding.root,
      recipeId,
      ...(recipeRev !== undefined ? { recipeRev } : {}),
      chapterNumber,
      narratorId,
    });
    if (!started.ok) return explainedFailure(started.code, started.explanation);
    return {
      ok: true,
      summary: `已启动「${started.data.recipe.name}」第 ${started.data.chapterNumber} 章，按返回的 brief 开始第一道工序。`,
      data: toWorkflowToolView(storage, started.data),
    };
  }

  if (manageAction === "set_default") {
    const recipeId = input.recipeId === null ? null : typeof input.recipeId === "string" ? input.recipeId.trim() || null : undefined;
    if (recipeId === undefined) return fail("invalid-recipe-id", "set_default 需要传 recipeId（字符串或 null 清除）。");
    try {
      const result = await setBookDefaultWorkflow(binding.root, recipeId);
      return {
        ok: true,
        summary: result.recipeId ? `已将「${result.recipeName}」设为本书默认工作流。` : "已清除本书默认工作流。",
        data: result,
      };
    } catch (error) {
      if (error instanceof WorkflowStoreError && error.explanation) return explainedFailure(error.code, error.explanation);
      return fail("set-default-failed", error instanceof Error ? error.message : String(error));
    }
  }

  if (manageAction === "copy") {
    const fromId = typeof input.copyFrom === "string" && input.copyFrom.trim()
      ? input.copyFrom.trim()
      : typeof input.recipeId === "string" ? input.recipeId.trim() : "";
    if (!fromId) return fail("copy-from-required", "复制方案需要 copyFrom（源方案 id）。");
    const taken = new Set(views.map((v) => v.id));
    const requestedNewId = typeof input.newId === "string" && input.newId.trim() ? input.newId.trim() : "";
    const newId = requestedNewId && !taken.has(requestedNewId) ? requestedNewId : slugId(`${fromId}-copy`, taken);
    const fromRev = parseOptionalInt(input.fromRev);
    try {
      const copied = await copyWorkflowRecipeInLedger(binding.root, {
        fromId,
        ...(fromRev !== undefined ? { fromRev } : {}),
        newId,
        ...(typeof input.name === "string" ? { name: input.name } : {}),
        createdBy: "narrator",
        ...(narratorId ? { narratorId } : {}),
        ...(typeof input.note === "string" ? { note: input.note } : {}),
      });
      return {
        ok: true,
        summary: `已复制生成新方案「${copied.current.name}」（id="${copied.id}"，v${copied.head}）。`,
        data: { recipe: recipeForModel(copied.current), ledger: copied },
      };
    } catch (error) {
      if (error instanceof WorkflowStoreError && error.explanation) return explainedFailure(error.code, error.explanation);
      return fail("copy-failed", error instanceof Error ? error.message : String(error));
    }
  }

  if (manageAction === "rollback") {
    const recipeId = typeof input.recipeId === "string" ? input.recipeId.trim() : "";
    const targetRev = parseOptionalInt(input.targetRev);
    if (!recipeId) return fail("recipe-not-found", "必须提供 recipeId。");
    if (targetRev === undefined || targetRev < 0) return fail("invalid-rev", "targetRev 必须是非负整数（0 表示出厂版）。");
    try {
      const rolled = await rollbackWorkflowRecipeLedger(binding.root, recipeId, targetRev, {
        ...(parseOptionalInt(input.expectedRevision) !== undefined ? { expectedRevision: parseOptionalInt(input.expectedRevision)! } : {}),
        createdBy: "narrator",
        ...(narratorId ? { narratorId } : {}),
        ...(typeof input.note === "string" ? { note: input.note } : {}),
      });
      return {
        ok: true,
        summary: `方案「${rolled.view.current.name}」已回退到 v${targetRev}，生成新版本 v${rolled.rev}。`,
        data: { recipe: recipeForModel(rolled.view.current), rev: rolled.rev, ledger: rolled.view },
      };
    } catch (error) {
      if (error instanceof WorkflowStoreError && error.explanation) return explainedFailure(error.code, error.explanation);
      return fail("rollback-failed", error instanceof Error ? error.message : String(error));
    }
  }

  if (manageAction === "label") {
    const recipeId = typeof input.recipeId === "string" ? input.recipeId.trim() : "";
    const rev = parseOptionalInt(input.rev);
    if (!recipeId || rev === undefined || rev < 1) return fail("invalid-input", "label 需要 recipeId 与正整数 rev。");
    try {
      const view = await labelWorkflowRecipeVersion(binding.root, recipeId, rev, typeof input.label === "string" ? input.label : null);
      return { ok: true, summary: `已更新方案「${view.current.name}」v${rev} 的标签。`, data: { ledger: view } };
    } catch (error) {
      if (error instanceof WorkflowStoreError && error.explanation) return explainedFailure(error.code, error.explanation);
      return fail("label-failed", error instanceof Error ? error.message : String(error));
    }
  }

  if (manageAction === "set_head") {
    const recipeId = typeof input.recipeId === "string" ? input.recipeId.trim() : "";
    const rev = parseOptionalInt(input.rev);
    if (!recipeId || rev === undefined || rev < 1) return fail("invalid-input", "set_head 需要 recipeId 与正整数 rev。");
    try {
      const view = await setWorkflowRecipeHead(binding.root, recipeId, rev);
      return { ok: true, summary: `已将方案「${view.current.name}」默认生效版本切换为 v${rev}。`, data: { recipe: recipeForModel(view.current), ledger: view } };
    } catch (error) {
      if (error instanceof WorkflowStoreError && error.explanation) return explainedFailure(error.code, error.explanation);
      return fail("set-head-failed", error instanceof Error ? error.message : String(error));
    }
  }

  if (manageAction === "distill") {
    const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : "会话沉淀工作流";
    const taken = new Set(views.map((v) => v.id));
    const requestedId = typeof input.recipeId === "string" && input.recipeId.trim() ? input.recipeId.trim() : "";
    const id = requestedId && !taken.has(requestedId) ? requestedId : slugId(name, taken, "distilled-flow");
    const rawSteps = Array.isArray(input.steps) ? input.steps : [];
    const base = emptyRecipe(id, name, "draft");
    const ops: WorkflowGraphOp[] = [];
    const stepIds: string[] = [];
    const defaultSteps: Array<{ label: string; kind: NovelWorkflowStepKind; tools?: string[]; skills?: string[]; agentId?: string }> =
      rawSteps.length > 0
        ? rawSteps
            .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
            .map((item, idx) => ({
              label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : `工序 ${idx + 1}`,
              kind: (typeof item.kind === "string" ? item.kind : "custom-tool") as NovelWorkflowStepKind,
              ...(Array.isArray(item.tools) ? { tools: item.tools.filter((t): t is string => typeof t === "string") } : {}),
              ...(Array.isArray(item.skills) ? { skills: item.skills.filter((s): s is string => typeof s === "string") } : {}),
              ...(typeof item.agentId === "string" && item.agentId.trim() ? { agentId: item.agentId.trim() } : {}),
            }))
        : [
            { label: "装配上下文", kind: "context-load", tools: ["chapter.preflight", "jingwei.read"] },
            { label: "镜头蓝图", kind: "guided-plan", tools: ["chapter.blueprint"] },
            { label: "执笔起草", kind: "writer-generate", agentId: "nf-writer" },
            { label: "审校核对", kind: "audit", agentId: "nf-continuity-auditor" },
            { label: "正文落盘与结算", kind: "post-settlement", tools: ["chapter.commit", "memory.settle"] },
          ];

    for (let i = 0; i < defaultSteps.length; i++) {
      const s = defaultSteps[i]!;
      const sid = `step-${i + 1}`;
      stepIds.push(sid);
      ops.push({
        op: "add_node",
        node: {
          id: sid,
          type: "step",
          label: s.label,
          kind: s.kind,
          enabled: true,
          ...(s.tools?.length ? { tools: s.tools } : {}),
          ...(s.skills?.length ? { skills: s.skills } : {}),
          ...(s.agentId ? { agentId: s.agentId, executionMode: "subagent" as const } : {}),
        },
      });
    }
    const chain = [START_NODE_ID, ...stepIds, END_NODE_ID];
    for (let i = 0; i < chain.length - 1; i++) {
      ops.push({ op: "connect", source: chain[i]!, target: chain[i + 1]!, kind: "next" });
    }
    const applied = applyWorkflowOps(base, ops);
    if (!applied.ok) return explainedFailure("ops-rejected", applied.explanation, { failedIndex: applied.failedIndex });

    const range = Array.isArray(input.fromMessageRange) && input.fromMessageRange.length === 2
      ? ([String(input.fromMessageRange[0]), String(input.fromMessageRange[1])] as const)
      : (["session-start", "session-end"] as const);
    const saved = await saveWorkflowRecipeToLedger(binding.root, applied.recipe, {
      expectedRevision: 0,
      createdBy: "narrator",
      ...(narratorId ? { narratorId } : {}),
      note: typeof input.note === "string" && input.note.trim() ? input.note.trim() : "从写作会话沉淀为工作流草稿",
      origin: { kind: "distilled", fromNarratorId: narratorId ?? "unknown", fromMessageRange: range },
    });
    return {
      ok: true,
      summary: `已从会话沉淀出工作流草稿「${saved.view.current.name}」（id="${saved.view.id}"，共 ${stepIds.length} 道工序），可在画布上继续微调并发布。`,
      data: { recipe: recipeForModel(saved.view.current), rev: saved.rev, ledger: saved.view },
    };
  }

  // action === "create" | "edit"
  // 超出单批上限整批拒绝（不截断执行前 N 条）。
  if (Array.isArray(input.ops) && input.ops.length > 0) {
    const batchFailure = checkOperationBatch(input.ops);
    if (batchFailure) return canvasFailure(batchFailure);
  }
  const ops = readOps(input.ops);
  if (ops === null) {
    return fail("invalid-ops", "ops 必须是编辑指令数组（add_node / update_node / remove_node / connect / disconnect / set_meta）。");
  }
  const existingView = findView(input.recipeId);
  let base: WorkflowGraphRecipe;
  let expectedRevision: number;
  let originOverride: WorkflowRecipeLedgerView["origin"] | undefined;
  const requestedStatus =
    input.status === "published" || input.status === "draft" ? input.status : undefined;

  if (manageAction === "edit" && existingView) {
    // 先读后写：必须携带读取时拿到的 base_revision（旧名 expectedRevision 兼容一个版本）。
    const state = workflowCollabState(existingView);
    const hint = { canvasLabel: `工作流「${existingView.current.name}」`, readHint: RECIPE_READ_HINT };
    const resolved = resolveBaseRevision(input, ["expectedRevision"]);
    let baseRevision: number;
    if (resolved.kind === "base") {
      baseRevision = resolved.value;
    } else if (resolved.kind === "legacy") {
      const legacy = typeof resolved.value === "string" && /^\d+$/u.test(resolved.value.trim()) ? Number(resolved.value.trim()) : parseOptionalInt(resolved.value);
      if (legacy === undefined || legacy < 0) return canvasFailure(invalidBaseRevisionFailure(resolved.value, state, hint));
      baseRevision = legacy;
    } else if (resolved.kind === "invalid") {
      return canvasFailure(invalidBaseRevisionFailure(resolved.raw, state, hint));
    } else {
      return canvasFailure(missingBaseRevisionFailure(state, hint));
    }
    const conflict = checkBaseRevision(state, baseRevision, hint);
    if (conflict) return canvasFailure(conflict);

    if (existingView.current.status === "published") {
      // 已发布方案：生成 / 叠加「AI 提议草稿」，作者在工作流面板接受后才写入账本。
      const proposalNote = typeof input.note === "string" && input.note.trim() ? input.note.trim() : `叙述者提议修改（${ops.length} 条指令）`;
      try {
        const proposed = await proposeWorkflowEdit(binding.root, {
          view: existingView,
          ops,
          ...(requestedStatus ? { status: requestedStatus } : {}),
          ...(narratorId ? { narratorId } : {}),
          note: proposalNote,
        });
        if (!proposed.ok) {
          return explainedFailure(proposed.code, proposed.explanation, {
            ...(proposed.failedIndex !== undefined ? { failedIndex: proposed.failedIndex } : {}),
            revision: existingView.ledgerRevision,
          });
        }
        if (proposed.proposal === null) {
          return {
            ok: true,
            summary: proposed.cleared
              ? `叠加后的提议与方案「${existingView.current.name}」当前版本已无差异，已撤回待审提议；方案保持 revision ${existingView.ledgerRevision} 不变。`
              : `这批指令没有改动方案「${existingView.current.name}」，未生成提议。`,
            data: { recipeId: existingView.id, proposal: null, revision: existingView.ledgerRevision },
          };
        }
        const summary = summarizeWorkflowProposal(proposed.proposal, existingView.ledgerRevision);
        const counts = summary.counts;
        return {
          ok: true,
          summary:
            `已为已发布方案「${existingView.current.name}」${proposed.stacked ? "在待审提议上叠加修改" : "生成修改提议"}：` +
            `新增 ${counts.created}、修改 ${counts.changed}、删除 ${counts.removed}${counts.meta > 0 ? `、方案字段 ${counts.meta} 项` : ""}。` +
            `方案本身尚未改变（仍是 revision ${existingView.ledgerRevision}），作者在工作流面板接受后才生效；不要告诉作者已经生效。`,
          data: {
            recipeId: existingView.id,
            title: `「${existingView.current.name}」的修改提议`,
            proposal: summary,
            proposed: recipeForModel(proposed.proposal.proposed),
            revision: existingView.ledgerRevision,
            artifact: {
              kind: "workbench-deep-link",
              id: `workflow-proposal:${existingView.id}`,
              title: `「${existingView.current.name}」的修改提议`,
              metadata: { label: "打开差异预览", target: { type: "workflow-proposal", recipeId: existingView.id } },
            },
          },
        };
      } catch (error) {
        if (error instanceof WorkflowStoreError && error.explanation) return explainedFailure(error.code, error.explanation);
        if (error instanceof WorkflowStoreError) return fail(error.code, error.message);
        throw error;
      }
    }
    // 草稿方案：直接保存，历史可回退。
    base = existingView.current;
    expectedRevision = baseRevision;
  } else {
    const sourceView = input.copyFrom === undefined ? undefined : findView(input.copyFrom);
    if (input.copyFrom !== undefined && !sourceView) {
      return fail("recipe-not-found", `找不到要复制的方案「${String(input.copyFrom)}」。先调用 workflow_manage(action="list") 查看可用方案。`);
    }
    const name =
      typeof input.name === "string" && input.name.trim()
        ? input.name.trim()
        : sourceView
          ? `${sourceView.current.name}（副本）`
          : "";
    if (!name) return fail("name-required", "新建方案需要 name（或用 copyFrom 基于已有方案复制）。");
    const taken = new Set(views.map((v) => v.id));
    const requestedId = typeof input.recipeId === "string" && input.recipeId.trim() ? input.recipeId.trim() : "";
    const id = requestedId && !taken.has(requestedId) ? requestedId : slugId(sourceView ? `${sourceView.id}-draft` : name, taken);
    base = sourceView
      ? { ...sourceView.current, id, name, commandId: `/novel:${id}`, status: requestedStatus ?? "draft", revision: 0, createdBy: "narrator" }
      : emptyRecipe(id, name, requestedStatus ?? "draft");
    expectedRevision = 0;
    if (sourceView) {
      originOverride = {
        kind: "copy",
        fromId: sourceView.id,
        fromRev: sourceView.head,
        fromScope: sourceView.head === 0 ? "builtin" : "book",
      };
    }
  }

  const applied = applyWorkflowOps(base, ops);
  if (!applied.ok) {
    return explainedFailure("ops-rejected", applied.explanation, { failedIndex: applied.failedIndex, recipe: recipeForModel(base) });
  }
  const issues = checkWorkflowGraph(applied.recipe);
  const nextStatus =
    requestedStatus ??
    (manageAction === "edit" && existingView ? (issues.length === 0 ? existingView.current.status : "draft") : "draft");
  const note =
    typeof input.note === "string" && input.note.trim()
      ? input.note.trim()
      : existingView
        ? `叙述者修改工作流（${ops.length} 条指令）`
        : "叙述者新建工作流";

  try {
    const saved = await saveWorkflowRecipeToLedger(
      binding.root,
      { ...applied.recipe, status: nextStatus, createdBy: "narrator" },
      {
        expectedRevision,
        createdBy: "narrator",
        ...(narratorId ? { narratorId } : {}),
        note,
        ...(typeof input.label === "string" ? { label: input.label } : {}),
        ...(originOverride ? { origin: originOverride } : {}),
      },
    );
    const savedRecipe = saved.view.current;
    const savedIssues = checkWorkflowGraph(savedRecipe);
    const diff = existingView ? diffRecipes(existingView.current, savedRecipe) : undefined;
    return {
      ok: true,
      summary:
        savedIssues.length === 0
          ? `方案「${savedRecipe.name}」已保存为 v${saved.rev}（${savedRecipe.status === "published" ? "已发布，可直接运行" : "草稿"}，revision ${saved.view.ledgerRevision}）。`
          : `草稿「${savedRecipe.name}」已保存为 v${saved.rev}（revision ${saved.view.ledgerRevision}），还有 ${savedIssues.length} 处结构问题，发布前需要修好：${savedIssues[0]!.explanation.what}`,
      data: {
        recipe: recipeForModel(savedRecipe),
        rev: saved.rev,
        revision: saved.view.ledgerRevision,
        ledger: saved.view,
        ...(diff ? { diff } : {}),
      },
    };
  } catch (error) {
    if (error instanceof WorkflowStoreError && error.explanation) return explainedFailure(error.code, error.explanation);
    if (error instanceof WorkflowStoreError) return fail(error.code, error.message);
    throw error;
  }
}
