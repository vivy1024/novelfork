/**
 * 工作流单方案 JSON 导入 / 导出。
 *
 * 导出：把当前 head 版本的方案连同引用的子代理 id 列表打成一个自描述的 JSON 包，
 * 作者可以拷到另一本书（或另一台机器）导入。
 *
 * 导入：
 * - 先用 validateWorkflowRecipes 做字段级校验、再用 checkWorkflowGraph 做结构校验；
 *   结构有问题时只允许按草稿导入（published 拒绝，避免导入一个能直接跑的坏方案）。
 * - 冲突策略：rename（默认，自动换 id 与 commandId）/ overwrite（按乐观锁覆盖同 id 账本）/
 *   reject（同 id 已存在时拒绝）。
 * - 写入走账本的 saveWorkflowRecipeToLedger，版本历史与封存语义与画布编辑完全一致。
 */

import { deepClone } from "../version-ledger.js";
import {
  findBuiltinWorkflow,
  getWorkflowRecipeView,
  readWorkflowLedger,
  saveWorkflowRecipeToLedger,
  type WorkflowRecipeLedgerView,
} from "./workflow-ledger.js";
import { checkWorkflowGraph, type WorkflowGraphRecipe, type WorkflowStepNode } from "./workflow-graph.js";
import { validateWorkflowRecipes, WorkflowStoreError } from "./workflow-store.js";

export const WORKFLOW_RECIPE_EXPORT_FORMAT = "novelfork-workflow-recipe";
export const WORKFLOW_RECIPE_EXPORT_SCHEMA_VERSION = 1;

/** 导入防护上限：病态导出包（海量节点 / 超长表达式）不进入校验与落盘流程。 */
export const MAX_IMPORT_NODES = 200;
export const MAX_IMPORT_EDGES = 400;
export const MAX_IMPORT_CONDITION_EXPR_CHARS = 2000;
/** rename 冲突探测后写盘仍撞并发冲突时的自动换名重试次数。 */
const MAX_RENAME_WRITE_RETRIES = 5;

export interface WorkflowRecipePackage {
  readonly format: typeof WORKFLOW_RECIPE_EXPORT_FORMAT;
  readonly schemaVersion: typeof WORKFLOW_RECIPE_EXPORT_SCHEMA_VERSION;
  readonly exportedAt: number;
  readonly recipe: WorkflowGraphRecipe;
  /** 方案中引用的子代理 id 与锁定版本（导入方据此决定要不要补建同名子代理）。 */
  readonly referencedSubagents?: readonly { readonly id: string; readonly pin?: number }[];
}

/** 导出当前生效版本的方案（含 layout，便于画布原样恢复）。 */
export async function exportWorkflowRecipePackage(bookRoot: string, recipeId: string): Promise<WorkflowRecipePackage> {
  const found = await getWorkflowRecipeView(bookRoot, recipeId);
  if (!found) {
    throw new WorkflowStoreError(`找不到工作流方案「${recipeId}」`, "recipe-not-found", 404, {
      what: `找不到要导出的方案「${recipeId}」`,
      why: "方案可能已被删除，或编号有误",
      action: "从列表里选择存在的方案后重试",
    });
  }
  const recipe = deepClone(found.body);
  const refs = new Map<string, { id: string; pin?: number }>();
  for (const node of recipe.nodes) {
    if (node.type !== "step") continue;
    const step = node as WorkflowStepNode;
    const agentId = step.agentRef?.id ?? step.agentId;
    if (!agentId) continue;
    const existing = refs.get(agentId);
    const pin = step.agentRef?.pin;
    refs.set(agentId, existing ?? (typeof pin === "number" ? { id: agentId, pin } : { id: agentId }));
  }
  return {
    format: WORKFLOW_RECIPE_EXPORT_FORMAT,
    schemaVersion: WORKFLOW_RECIPE_EXPORT_SCHEMA_VERSION,
    exportedAt: Date.now(),
    recipe,
    ...(refs.size > 0 ? { referencedSubagents: [...refs.values()] } : {}),
  };
}

export type WorkflowImportConflictStrategy = "rename" | "overwrite" | "reject";

export interface ImportWorkflowRecipeOptions {
  readonly conflictStrategy?: WorkflowImportConflictStrategy;
  /** overwrite 时的乐观锁校验。 */
  readonly expectedRevision?: number;
  readonly createdBy?: "author" | "narrator";
  readonly narratorId?: string;
  readonly note?: string;
}

function fail(code: string, status: number, what: string, why: string, action: string): never {
  throw new WorkflowStoreError(what, code, status, { what, why, action });
}

/**
 * 导入一个方案包并写入账本。返回账本视图。
 * 结构有问题的方案只允许按草稿导入；publish 状态的坏方案直接拒绝并列出第一处问题。
 */
export async function importWorkflowRecipePackage(
  bookRoot: string,
  pkg: unknown,
  options: ImportWorkflowRecipeOptions = {},
): Promise<{ readonly view: WorkflowRecipeLedgerView; readonly renamed: boolean; readonly issues: ReturnType<typeof checkWorkflowGraph> }> {
  const body = pkg && typeof pkg === "object" && !Array.isArray(pkg) ? pkg as Record<string, unknown> : null;
  if (!body) {
    fail("invalid-package", 400, "导入内容不是 JSON 对象", "工作流方案包是一个自描述的 JSON 对象", "从导出功能复制完整的 JSON 后重试");
  }
  if (body!.format !== WORKFLOW_RECIPE_EXPORT_FORMAT) {
    fail("invalid-package-format", 400, `format「${String(body!.format)}」不是 novelfork-workflow-recipe`, "只能导入本软件导出的单方案包", "确认复制的是工作流方案的导出内容");
  }
  if (body!.schemaVersion !== WORKFLOW_RECIPE_EXPORT_SCHEMA_VERSION) {
    fail(
      "unsupported-package-version",
      400,
      `方案包 schemaVersion「${String(body!.schemaVersion)}」不受支持`,
      `本版本只支持 schemaVersion ${WORKFLOW_RECIPE_EXPORT_SCHEMA_VERSION}`,
      "用相同版本的软件导出后再导入",
    );
  }
  if (!body!.recipe || typeof body!.recipe !== "object") {
    fail("invalid-package-recipe", 400, "方案包缺少 recipe 字段", "导出包一定带有完整方案", "重新导出后重试");
  }

  // 大小防护先行：病态导出包（海量节点/边）连字段校验都不进，避免被拖慢。
  const rawNodes = (body!.recipe as Record<string, unknown>).nodes;
  const rawEdges = (body!.recipe as Record<string, unknown>).edges;
  if (Array.isArray(rawNodes) && rawNodes.length > MAX_IMPORT_NODES) {
    fail("package-too-large", 400, `方案包含 ${rawNodes.length} 个节点，超过上限 ${MAX_IMPORT_NODES}`, "节点数量异常的导出包通常是手工拼接或损坏的", "核对导出内容后重试");
  }
  if (Array.isArray(rawEdges) && rawEdges.length > MAX_IMPORT_EDGES) {
    fail("package-too-large", 400, `方案包含 ${rawEdges.length} 条连线，超过上限 ${MAX_IMPORT_EDGES}`, "连线数量异常的导出包通常是手工拼接或损坏的", "核对导出内容后重试");
  }

  // 字段级校验（节点类型、枚举、端口结构……）；不合格直接抛 WorkflowStoreError。
  const [validated] = validateWorkflowRecipes([body!.recipe]);
  let recipe = validated!;

  for (const node of recipe.nodes) {
    if (node.type === "gate" && typeof node.conditionExpr === "string" && node.conditionExpr.length > MAX_IMPORT_CONDITION_EXPR_CHARS) {
      fail(
        "package-too-large",
        400,
        `门禁「${node.id}」的判定表达式有 ${node.conditionExpr.length} 字符，超过上限 ${MAX_IMPORT_CONDITION_EXPR_CHARS}`,
        "超长表达式无法安全求值",
        "在来源书里缩短判定表达式后重新导出",
      );
    }
  }

  const issues = checkWorkflowGraph(recipe);
  if (issues.length > 0 && recipe.status === "published") {
    const first = issues[0]!.explanation;
    fail(
      "imported-graph-invalid",
      400,
      `导入的方案结构有 ${issues.length} 处问题，不能按已发布导入：${first.what}`,
      first.why,
      "在来源书里修好再导出，或先把方案的 status 改为 draft 再导入",
    );
  }

  const strategy: WorkflowImportConflictStrategy = options.conflictStrategy ?? "rename";
  const originalId = recipe.id;
  const builtin = findBuiltinWorkflow(originalId);
  const existing = await readWorkflowLedger(bookRoot, originalId);
  const conflicts = Boolean(builtin) || Boolean(existing);
  let renamed = false;

  if (conflicts && strategy === "reject") {
    fail("recipe-exists", 409, `方案「${originalId}」已存在`, "冲突策略是拒绝，不能覆盖已有方案", "改用 rename 或 overwrite 策略，或先删除本书里的同名方案");
  }
  if (conflicts && strategy === "rename") {
    let nextId = originalId;
    for (const candidate of [`${originalId}-import`, ...Array.from({ length: 99 }, (_, n) => `${originalId}-import-${n + 2}`)]) {
      if (!(await importIdTaken(bookRoot, candidate))) {
        nextId = candidate;
        break;
      }
    }
    if (nextId === originalId) nextId = `${originalId}-import-${Date.now()}`;
    renamed = true;
    recipe = {
      ...recipe,
      id: nextId,
      name: `${recipe.name}（导入）`,
      commandId: `/novel:${nextId}`,
    };
  }

  if (conflicts && strategy === "rename") {
    let nextId = originalId;
    for (const candidate of [`${originalId}-import`, ...Array.from({ length: 99 }, (_, n) => `${originalId}-import-${n + 2}`)]) {
      if (!(await importIdTaken(bookRoot, candidate))) {
        nextId = candidate;
        break;
      }
    }
    if (nextId === originalId) nextId = `${originalId}-import-${Date.now()}`;
    renamed = true;
    recipe = {
      ...recipe,
      id: nextId,
      name: `${recipe.name}（导入）`,
      commandId: `/novel:${nextId}`,
    };
  }

  // 草稿导入允许结构问题，已发布（无问题）照常。
  const expectedRevision = strategy === "overwrite"
    ? (options.expectedRevision ?? (existing?.ledgerRevision ?? 0))
    : 0;

  const saveOnce = async (candidateRecipe: WorkflowGraphRecipe) =>
    saveWorkflowRecipeToLedger(bookRoot, { ...candidateRecipe, revision: 1 }, {
      expectedRevision,
      createdBy: options.createdBy ?? "author",
      ...(options.narratorId ? { narratorId: options.narratorId } : {}),
      note: options.note?.trim() || `从导出包导入（原方案「${originalId}」）`,
      origin: { kind: "copy", fromId: originalId, fromRev: 0, fromScope: "book" },
    });

  // rename 的换名是基于读时探测的：写盘时若目标 id 已被并发抢占（乐观锁冲突），
  // 自动追加后缀再试，最多重试 MAX_RENAME_WRITE_RETRIES 次。
  if (renamed) {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < MAX_RENAME_WRITE_RETRIES; attempt += 1) {
      try {
        const saved = await saveOnce(recipe);
        return { view: saved.view, renamed, issues: checkWorkflowGraph(saved.view.current) };
      } catch (error) {
        if (!(error instanceof WorkflowStoreError) || error.code !== "revision-conflict") throw error;
        lastError = error;
        recipe = {
          ...recipe,
          id: `${recipe.id}-${attempt + 2}`,
          commandId: `/novel:${recipe.id}-${attempt + 2}`,
        };
      }
    }
    throw lastError;
  }

  const saved = await saveOnce(recipe);
  return { view: saved.view, renamed, issues: checkWorkflowGraph(saved.view.current) };
}

// 探测重名候选是否可用：出厂方案与本书账本都算占用。
async function importIdTaken(bookRoot: string, id: string): Promise<boolean> {
  return Boolean(findBuiltinWorkflow(id)) || Boolean(await readWorkflowLedger(bookRoot, id));
}