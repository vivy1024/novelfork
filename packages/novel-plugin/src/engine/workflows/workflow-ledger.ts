/**
 * 工作流方案版本账本存储（<书>/story/workflows/<recipeId>.json）。
 *
 * 规则：
 * - 出厂方案未改过时不落盘，直接读代码里的 NOVEL_BUILTIN_WORKFLOWS（虚拟 rev 0，天然封存）。
 * - 第一次编辑出厂方案即写盘成 rev 1（parentRev: 0），id 不变、不改名、不派生副本。
 * - 当前 head 未封存时，作者连续编辑原地更新该 rev（ledgerRevision 递增防并发覆盖）；
 *   被运行用过后标为 sealed=true，下一次编辑自动开 rev+1。叙述者/演化修改每次独立开新 rev。
 * - 旧格式 story/workflow_recipes.json 首次读/写时无损迁移：
 *   - 与出厂定义等价的内置条目不落盘（避免留存冗余漂移副本）；
 *   - 有本地改动的内置条目与全部自定义条目各迁移为 story/workflows/<id>.json（rev 1）；
 *   - 迁移完成后旧文件改名为 story/workflow_recipes.json.migrated.bak 保留。
 */

import { mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";

import {
  computeBodyFingerprint,
  createLedger,
  deepClone,
  editLedger,
  getHeadEntry,
  getLedgerEntry,
  labelLedgerVersion,
  rollbackLedger,
  sealLedgerVersion,
  setLedgerHead,
  stableJsonStringify,
  summarizeLedgerVersions,
  VERSION_LEDGER_SCHEMA_VERSION,
  type VersionLedger,
  type VersionLedgerActor,
  type VersionLedgerOrigin,
  type VersionSummary,
} from "../version-ledger.js";
import { writeFileAtomic } from "../writing-resource/atomic-write.js";
import { NOVEL_BUILTIN_WORKFLOWS, type NovelWorkflowRecipe } from "./novel-workflows.js";
import type { WorkflowGraphRecipe } from "./workflow-graph.js";
import { assertPublishable, validateWorkflowRecipes, WorkflowStoreError } from "./workflow-store.js";

export const WORKFLOW_LEDGERS_DIR = join("story", "workflows");
const LEGACY_RECIPES_FILE = join("story", "workflow_recipes.json");
export const LEGACY_WORKFLOW_RECIPES_BACKUP = `${LEGACY_RECIPES_FILE}.migrated.bak`;

export interface WorkflowRecipeLedgerView {
  readonly id: string;
  readonly isBuiltin: boolean;
  /** 本书是否已落地覆盖/自定义账本（false 表示纯出厂 rev 0）。 */
  readonly customized: boolean;
  readonly origin: VersionLedgerOrigin;
  /** 当前生效版本号（0 表示未改过的出厂版）。 */
  readonly head: number;
  /** 乐观并发修订号（纯出厂版为 0）。 */
  readonly ledgerRevision: number;
  /** 出厂基线相对本书创建时是否已更新（只在版本抽屉静默提示）。 */
  readonly builtinUpdated: boolean;
  readonly current: WorkflowGraphRecipe;
  readonly versions: readonly VersionSummary[];
}

export interface SaveRecipeLedgerOptions {
  readonly expectedRevision?: number;
  readonly createdBy?: VersionLedgerActor;
  readonly narratorId?: string;
  readonly note?: string;
  readonly label?: string;
  readonly createNewVersion?: boolean;
  readonly origin?: VersionLedgerOrigin;
}

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function assertSafeRecipeId(id: string): string {
  const trimmed = id.trim();
  if (!SAFE_ID_RE.test(trimmed)) {
    throw new WorkflowStoreError(`非法工作流方案 id: "${id}"`, "invalid-recipe-id", 400, {
      what: `工作流方案编号「${id}」不合法`,
      why: "方案编号用作账本文件名，只能包含字母、数字、点、短横线和下划线",
      action: "换一个只含字母、数字与短横线的编号",
    });
  }
  return trimmed;
}

export function workflowLedgerPath(bookRoot: string, recipeId: string): string {
  return join(bookRoot, WORKFLOW_LEDGERS_DIR, `${assertSafeRecipeId(recipeId)}.json`);
}

export function findBuiltinWorkflow(recipeId: string): NovelWorkflowRecipe | undefined {
  return NOVEL_BUILTIN_WORKFLOWS.find((item) => item.id === recipeId);
}

/** 剥离易变元数据后比较主体，用于判断旧磁盘内置条目是否与出厂版无实质改动。 */
function stripRecipeVolatile(recipe: WorkflowGraphRecipe): Record<string, unknown> {
  const { revision: _rev, layout: _layout, createdBy: _cb, ...rest } = recipe;
  return rest as Record<string, unknown>;
}

/**
 * 判断旧版磁盘内置条目是否只是一份未改过的出厂副本：
 * 1) 与当前出厂版主体一致；或
 * 2) 仅缺少后来新增的 executionMode / step-deduce（旧版本把内置数组整份落盘留下的历史产物）。
 */
function isUnmodifiedLegacyBuiltinCopy(disk: WorkflowGraphRecipe, builtin: WorkflowGraphRecipe): boolean {
  if (stableJsonStringify(stripRecipeVolatile(disk)) === stableJsonStringify(stripRecipeVolatile(builtin))) {
    return true;
  }
  if (disk.name !== builtin.name || disk.commandId !== builtin.commandId || disk.status !== builtin.status) {
    return false;
  }
  const builtinSteps = new Map(builtin.nodes.filter((n) => n.type === "step").map((n) => [n.id, n]));
  for (const node of disk.nodes) {
    if (node.type !== "step") continue;
    const ref = builtinSteps.get(node.id);
    if (!ref) return false;
    const normalizedDisk = { ...node, ...(node.executionMode ? {} : ref.executionMode ? { executionMode: ref.executionMode } : {}) };
    if (stableJsonStringify(normalizedDisk) !== stableJsonStringify(ref)) {
      return false;
    }
  }
  return true;
}

async function tryReadText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writeLedgerFile(bookRoot: string, ledger: VersionLedger<WorkflowGraphRecipe>): Promise<void> {
  const dir = join(bookRoot, WORKFLOW_LEDGERS_DIR);
  await mkdir(dir, { recursive: true });
  const filePath = workflowLedgerPath(bookRoot, ledger.id);
  await writeFileAtomic(filePath, `${JSON.stringify(ledger, null, 2)}\n`);
}

function parseWorkflowLedger(raw: string, filePath: string): VersionLedger<WorkflowGraphRecipe> {
  if (!raw.trim()) {
    throw new WorkflowStoreError(`Workflow ledger "${filePath}" is empty`, "CORRUPTED_WORKFLOW_FILE", 400);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new WorkflowStoreError(
      `Workflow ledger "${filePath}" contains invalid JSON: ${(error as Error).message}`,
      "CORRUPTED_WORKFLOW_FILE",
      400,
    );
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    (parsed as { schemaVersion?: unknown }).schemaVersion !== VERSION_LEDGER_SCHEMA_VERSION ||
    !Array.isArray((parsed as { versions?: unknown }).versions) ||
    (parsed as { versions: unknown[] }).versions.length === 0
  ) {
    throw new WorkflowStoreError(`Workflow ledger "${filePath}" has invalid structure`, "CORRUPTED_WORKFLOW_FILE", 400);
  }
  const ledger = parsed as VersionLedger<WorkflowGraphRecipe>;
  // 规范化校验每条版本 body
  const versions = ledger.versions.map((entry) => {
    const [validated] = validateWorkflowRecipes([entry.body]);
    return { ...entry, body: validated! };
  });
  return { ...ledger, versions };
}

/**
 * 若存在旧单文件 story/workflow_recipes.json，将其无损迁移到 story/workflows/<id>.json，
 * 并把旧文件重命名为 .migrated.bak。幂等：已迁移或无旧文件时零写入。
 */
export async function migrateLegacyWorkflowRecipesIfNeeded(bookRoot: string): Promise<boolean> {
  const legacyPath = join(bookRoot, LEGACY_RECIPES_FILE);
  const raw = await tryReadText(legacyPath);
  if (raw === null) return false;

  if (!raw.trim()) {
    throw new WorkflowStoreError(
      `Workflow recipes file at "${legacyPath}" is empty or corrupted`,
      "CORRUPTED_WORKFLOW_FILE",
      400,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new WorkflowStoreError(
      `Workflow recipes file at "${legacyPath}" contains invalid JSON: ${(err as Error).message}`,
      "CORRUPTED_WORKFLOW_FILE",
      400,
    );
  }
  const legacyRecipes = validateWorkflowRecipes(parsed);
  const now = Date.now();
  for (const recipe of legacyRecipes) {
    const builtin = findBuiltinWorkflow(recipe.id);
    if (builtin && isUnmodifiedLegacyBuiltinCopy(recipe, builtin)) {
      // 未改过的出厂副本不落盘，永远直接读代码出厂版
      continue;
    }
    const targetPath = workflowLedgerPath(bookRoot, recipe.id);
    const already = await tryReadText(targetPath);
    if (already !== null) continue;
    const origin: VersionLedgerOrigin = builtin
      ? { kind: "builtin", builtinId: builtin.id, builtinFingerprint: computeBodyFingerprint(stripRecipeVolatile(builtin)) }
      : { kind: "blank" };
    const ledger = createLedger<WorkflowGraphRecipe>(
      { ...recipe, revision: Math.max(1, recipe.revision) },
      {
        id: recipe.id,
        origin,
        createdBy: recipe.createdBy === "narrator" ? "narrator" : "author",
        note: "从旧版工作流配置迁移",
        now,
      },
    );
    await writeLedgerFile(bookRoot, ledger);
  }
  const backupPath = join(bookRoot, LEGACY_WORKFLOW_RECIPES_BACKUP);
  try {
    await rename(legacyPath, backupPath);
  } catch {
    // 若备份已存在则带时间戳避免丢历史
    await rename(legacyPath, `${backupPath}.${now}`);
  }
  return true;
}

/** 读取磁盘上已落盘的所有工作流账本（自动先执行旧格式迁移）。 */
export async function listStoredWorkflowLedgers(bookRoot: string): Promise<VersionLedger<WorkflowGraphRecipe>[]> {
  await migrateLegacyWorkflowRecipesIfNeeded(bookRoot);
  const dir = join(bookRoot, WORKFLOW_LEDGERS_DIR);
  let files: string[];
  try {
    files = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const ledgers: VersionLedger<WorkflowGraphRecipe>[] = [];
  for (const file of files.sort()) {
    if (!file.endsWith(".json")) continue;
    const fullPath = join(dir, file);
    const raw = await tryReadText(fullPath);
    if (raw === null) continue;
    ledgers.push(parseWorkflowLedger(raw, fullPath));
  }
  return ledgers;
}

export async function readWorkflowLedger(
  bookRoot: string,
  recipeId: string,
): Promise<VersionLedger<WorkflowGraphRecipe> | null> {
  await migrateLegacyWorkflowRecipesIfNeeded(bookRoot);
  const filePath = workflowLedgerPath(bookRoot, recipeId);
  const raw = await tryReadText(filePath);
  if (raw === null) return null;
  return parseWorkflowLedger(raw, filePath);
}

function toView(
  id: string,
  ledger: VersionLedger<WorkflowGraphRecipe> | null,
  builtin: NovelWorkflowRecipe | undefined,
): WorkflowRecipeLedgerView {
  if (!ledger) {
    if (!builtin) {
      throw new WorkflowStoreError(`找不到工作流方案「${id}」`, "recipe-not-found", 404);
    }
    const fingerprint = computeBodyFingerprint(stripRecipeVolatile(builtin));
    return {
      id: builtin.id,
      isBuiltin: true,
      customized: false,
      origin: { kind: "builtin", builtinId: builtin.id, builtinFingerprint: fingerprint },
      head: 0,
      ledgerRevision: 0,
      builtinUpdated: false,
      current: { ...deepClone(builtin), revision: 0 },
      versions: [],
    };
  }
  const headEntry = getHeadEntry(ledger);
  const current: WorkflowGraphRecipe = {
    ...deepClone(headEntry.body),
    revision: ledger.ledgerRevision,
  };
  const builtinUpdated =
    Boolean(builtin) &&
    ledger.origin.kind === "builtin" &&
    ledger.origin.builtinFingerprint !== computeBodyFingerprint(stripRecipeVolatile(builtin!));
  return {
    id: ledger.id,
    isBuiltin: Boolean(builtin),
    customized: true,
    origin: ledger.origin,
    head: ledger.head,
    ledgerRevision: ledger.ledgerRevision,
    builtinUpdated,
    current,
    versions: summarizeLedgerVersions(ledger),
  };
}

/** 列出本书全部工作流方案视图（所有出厂预设 + 本书账本，同 id 以本书账本 head 为准）。 */
export async function listWorkflowRecipeViews(bookRoot: string): Promise<WorkflowRecipeLedgerView[]> {
  const stored = await listStoredWorkflowLedgers(bookRoot);
  const byId = new Map(stored.map((ledger) => [ledger.id, ledger]));
  const views: WorkflowRecipeLedgerView[] = [];
  for (const builtin of NOVEL_BUILTIN_WORKFLOWS) {
    views.push(toView(builtin.id, byId.get(builtin.id) ?? null, builtin));
    byId.delete(builtin.id);
  }
  for (const ledger of byId.values()) {
    views.push(toView(ledger.id, ledger, undefined));
  }
  return views;
}

/** 读取单个工作流方案视图（可按 rev 指定历史版本，0 表示出厂版）。 */
export async function getWorkflowRecipeView(
  bookRoot: string,
  recipeId: string,
  rev?: number,
): Promise<{ readonly view: WorkflowRecipeLedgerView; readonly body: WorkflowGraphRecipe; readonly rev: number } | null> {
  const safeId = assertSafeRecipeId(recipeId);
  const ledger = await readWorkflowLedger(bookRoot, safeId);
  const builtin = findBuiltinWorkflow(safeId);
  if (!ledger && !builtin) return null;
  const view = toView(safeId, ledger, builtin);
  if (rev === undefined) {
    return { view, body: view.current, rev: view.head };
  }
  if (rev === 0) {
    if (!builtin) return null;
    return { view, body: { ...deepClone(builtin), revision: 0 }, rev: 0 };
  }
  if (!ledger) return null;
  const entry = getLedgerEntry(ledger, rev);
  if (!entry) return null;
  return { view, body: { ...deepClone(entry.body), revision: ledger.ledgerRevision }, rev: entry.rev };
}

/**
 * 写时复制保存工作流方案：
 * - 出厂方案首次编辑自动创建账本 rev 1（id 不变，expectedRevision=0 匹配纯出厂版）；
 * - 未封存 head 且作者编辑时原地更新，已封存或叙述者/演化修改自动开 rev+1；
 * - expectedRevision 校验针对 ledgerRevision，冲突返回 409。
 */
export async function saveWorkflowRecipeToLedger(
  bookRoot: string,
  raw: unknown,
  options: SaveRecipeLedgerOptions = {},
): Promise<{ readonly view: WorkflowRecipeLedgerView; readonly rev: number; readonly createdNewVersion: boolean }> {
  const [incoming] = validateWorkflowRecipes([raw]);
  const recipe = incoming!;
  const safeId = assertSafeRecipeId(recipe.id);
  if (recipe.status === "published") assertPublishable(recipe);

  const existing = await readWorkflowLedger(bookRoot, safeId);
  const builtin = findBuiltinWorkflow(safeId);
  const onDiskRevision = existing?.ledgerRevision ?? 0;

  if (options.expectedRevision !== undefined && options.expectedRevision !== onDiskRevision) {
    throw new WorkflowStoreError(
      `Revision conflict for workflow "${safeId}"`,
      "revision-conflict",
      409,
      {
        what: existing
          ? `「${recipe.name}」已被更新（你看到的是第 ${options.expectedRevision} 版，现在是第 ${onDiskRevision} 版）`
          : `方案「${safeId}」在账本中的修订号为 ${onDiskRevision}，与传入的 ${options.expectedRevision} 不一致`,
        why: "作者在画布上的修改和叙述者的修改可能同时发生，按旧修订保存会覆盖对方刚做的改动",
        action: "重新读取方案后再修改",
      },
    );
  }

  const createdBy = options.createdBy ?? (recipe.createdBy === "narrator" ? "narrator" : "author");

  if (!existing) {
    const origin: VersionLedgerOrigin =
      options.origin ??
      (builtin
        ? { kind: "builtin", builtinId: builtin.id, builtinFingerprint: computeBodyFingerprint(stripRecipeVolatile(builtin)) }
        : { kind: "blank" });
    const created = createLedger<WorkflowGraphRecipe>(
      { ...recipe, id: safeId, revision: 1, createdBy },
      {
        id: safeId,
        origin,
        createdBy,
        ...(options.narratorId ? { narratorId: options.narratorId } : {}),
        ...(options.note ? { note: options.note } : {}),
        ...(options.label ? { label: options.label } : {}),
      },
    );
    await writeLedgerFile(bookRoot, created);
    return { view: toView(safeId, created, builtin), rev: 1, createdNewVersion: true };
  }

  const edited = editLedger(existing, { ...recipe, id: safeId, createdBy }, {
    createdBy,
    ...(options.narratorId ? { narratorId: options.narratorId } : {}),
    ...(options.note !== undefined ? { note: options.note } : {}),
    ...(options.label !== undefined ? { label: options.label } : {}),
    ...(options.createNewVersion ? { createNewVersion: true } : {}),
  });
  await writeLedgerFile(bookRoot, edited.ledger);
  return {
    view: toView(safeId, edited.ledger, builtin),
    rev: edited.rev,
    createdNewVersion: edited.createdNewVersion,
  };
}

/** 复制任意方案的指定版本（含出厂 rev 0）为新方案（新 id，rev 1）。 */
export async function copyWorkflowRecipeInLedger(
  bookRoot: string,
  input: {
    readonly fromId: string;
    readonly fromRev?: number;
    readonly newId: string;
    readonly name?: string;
    readonly createdBy?: VersionLedgerActor;
    readonly narratorId?: string;
    readonly note?: string;
  },
): Promise<WorkflowRecipeLedgerView> {
  const safeNewId = assertSafeRecipeId(input.newId);
  if (findBuiltinWorkflow(safeNewId) || (await readWorkflowLedger(bookRoot, safeNewId))) {
    throw new WorkflowStoreError(`方案「${safeNewId}」已存在`, "recipe-exists", 409, {
      what: `工作流方案「${safeNewId}」已经存在`,
      why: "复制新建必须使用新的方案编号，避免覆盖已有账本",
      action: "换一个新的方案编号重试",
    });
  }
  const source = await getWorkflowRecipeView(bookRoot, input.fromId, input.fromRev);
  if (!source) {
    throw new WorkflowStoreError(`找不到源方案「${input.fromId}」`, "recipe-not-found", 404, {
      what: `找不到要复制的源方案「${input.fromId}」`,
      why: "源方案或对应版本不存在",
      action: "刷新列表后重新选择复制来源",
    });
  }
  const cloned: WorkflowGraphRecipe = {
    ...deepClone(source.body),
    id: safeNewId,
    name: input.name?.trim() || `${source.body.name}（副本）`,
    commandId: `/novel:${safeNewId}`,
    status: source.body.status,
    revision: 1,
  };
  const { view } = await saveWorkflowRecipeToLedger(bookRoot, cloned, {
    expectedRevision: 0,
    createdBy: input.createdBy ?? "author",
    ...(input.narratorId ? { narratorId: input.narratorId } : {}),
    note: input.note?.trim() || `复制自「${source.body.name}」v${source.rev}`,
    origin: {
      kind: "copy",
      fromId: source.view.id,
      fromRev: source.rev,
      fromScope: source.rev === 0 ? "builtin" : "book",
    },
  });
  return view;
}

/** 回退到指定历史版本（含 rev 0 出厂版）：以旧版为底开新版，不改写历史。 */
export async function rollbackWorkflowRecipeLedger(
  bookRoot: string,
  recipeId: string,
  targetRev: number,
  options: {
    readonly expectedRevision?: number;
    readonly createdBy?: VersionLedgerActor;
    readonly narratorId?: string;
    readonly note?: string;
  } = {},
): Promise<{ readonly view: WorkflowRecipeLedgerView; readonly rev: number }> {
  const safeId = assertSafeRecipeId(recipeId);
  const existing = await readWorkflowLedger(bookRoot, safeId);
  const builtin = findBuiltinWorkflow(safeId);
  if (!existing) {
    throw new WorkflowStoreError(`方案「${safeId}」尚无历史版本可回退`, "recipe-not-found", 404, {
      what: `方案「${safeId}」目前是未改过的出厂版本`,
      why: "还没有产生过自定义历史版本",
      action: "无需回退",
    });
  }
  if (options.expectedRevision !== undefined && options.expectedRevision !== existing.ledgerRevision) {
    throw new WorkflowStoreError(`Revision conflict for "${safeId}"`, "revision-conflict", 409, {
      what: `「${safeId}」已被更新（期望修订 ${options.expectedRevision}，当前 ${existing.ledgerRevision}）`,
      why: "避免覆盖刚刚写入的新版本",
      action: "刷新版本列表后重试",
    });
  }
  const rolled = rollbackLedger(existing, targetRev, {
    ...(builtin ? { builtinBody: deepClone(builtin) } : {}),
    createdBy: options.createdBy ?? "author",
    ...(options.narratorId ? { narratorId: options.narratorId } : {}),
    ...(options.note ? { note: options.note } : {}),
  });
  if (!rolled) {
    throw new WorkflowStoreError(`找不到版本 v${targetRev}`, "version-not-found", 404, {
      what: `方案「${safeId}」没有版本 v${targetRev}`,
      why: "目标版本号不存在",
      action: "从版本历史列表中选择有效版本号",
    });
  }
  await writeLedgerFile(bookRoot, rolled.ledger);
  return { view: toView(safeId, rolled.ledger, builtin), rev: rolled.rev };
}

/** 切换默认 head 版本。 */
export async function setWorkflowRecipeHead(
  bookRoot: string,
  recipeId: string,
  rev: number,
): Promise<WorkflowRecipeLedgerView> {
  const safeId = assertSafeRecipeId(recipeId);
  const existing = await readWorkflowLedger(bookRoot, safeId);
  if (!existing) {
    throw new WorkflowStoreError(`找不到方案账本「${safeId}」`, "recipe-not-found", 404);
  }
  const next = setLedgerHead(existing, rev);
  if (!next) {
    throw new WorkflowStoreError(`找不到版本 v${rev}`, "version-not-found", 404);
  }
  if (next !== existing) await writeLedgerFile(bookRoot, next);
  return toView(safeId, next, findBuiltinWorkflow(safeId));
}

/** 给指定版本打里程碑标签或清除标签。 */
export async function labelWorkflowRecipeVersion(
  bookRoot: string,
  recipeId: string,
  rev: number,
  label: string | null,
): Promise<WorkflowRecipeLedgerView> {
  const safeId = assertSafeRecipeId(recipeId);
  const existing = await readWorkflowLedger(bookRoot, safeId);
  if (!existing) {
    throw new WorkflowStoreError(`找不到方案账本「${safeId}」`, "recipe-not-found", 404);
  }
  const next = labelLedgerVersion(existing, rev, label);
  if (!next) {
    throw new WorkflowStoreError(`找不到版本 v${rev}`, "version-not-found", 404);
  }
  await writeLedgerFile(bookRoot, next);
  return toView(safeId, next, findBuiltinWorkflow(safeId));
}

/** 运行启动时封存所用版本（若为纯出厂 rev 0 无需写盘）。 */
export async function sealWorkflowRecipeVersion(bookRoot: string, recipeId: string, rev?: number): Promise<number> {
  const safeId = assertSafeRecipeId(recipeId);
  const existing = await readWorkflowLedger(bookRoot, safeId);
  if (!existing) return 0;
  const targetRev = rev ?? existing.head;
  const sealed = sealLedgerVersion(existing, targetRev);
  if (sealed.changed) {
    await writeLedgerFile(bookRoot, sealed.ledger);
  }
  return targetRev;
}

/** 删除自定义方案账本，或将出厂方案恢复到纯出厂态（删除本书覆写账本）。 */
export async function deleteWorkflowRecipeLedger(
  bookRoot: string,
  recipeId: string,
  options: { readonly expectedRevision?: number } = {},
): Promise<{ readonly restoredBuiltin: boolean }> {
  const safeId = assertSafeRecipeId(recipeId);
  const existing = await readWorkflowLedger(bookRoot, safeId);
  const builtin = findBuiltinWorkflow(safeId);
  if (!existing) {
    if (builtin) {
      throw new WorkflowStoreError(`内置方案「${builtin.name}」已是出厂态，不能删除`, "builtin-cannot-delete", 400, {
        what: `内置方案「${builtin.name}」不能删除`,
        why: "出厂预设是软件基线，随时可直接编辑或复制",
        action: "如果要清理本书的修改记录，请在版本抽屉里恢复出厂版",
      });
    }
    throw new WorkflowStoreError(`找不到工作流方案「${safeId}」`, "recipe-not-found", 404, {
      what: `找不到工作流方案「${safeId}」`,
      why: "方案可能已被删除",
      action: "刷新后重试",
    });
  }
  if (options.expectedRevision !== undefined && options.expectedRevision !== existing.ledgerRevision) {
    throw new WorkflowStoreError(`Revision conflict for "${safeId}"`, "revision-conflict", 409, {
      what: `「${safeId}」已被更新，不能按旧版本删除`,
      why: "防止误删刚保存的改动",
      action: "重新读取方案后再试",
    });
  }
  await rm(workflowLedgerPath(bookRoot, safeId), { force: true });
  return { restoredBuiltin: Boolean(builtin) };
}
