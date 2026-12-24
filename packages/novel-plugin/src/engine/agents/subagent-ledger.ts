/**
 * 子代理版本账本存储（<书>/story/subagents/<agentId>.json）。
 *
 * 规则与工作流账本对称：
 * - 出厂 nf-* 子代理未改过时不落盘，读 NOVEL_SUBAGENT_ROSTER（虚拟 rev 0，天然封存）。
 * - 第一次编辑出厂 nf-* 子代理自动建账本 rev 1（id 不变、不改名）；被运行用过即封存，下次编辑开 rev+1。
 * - 支持自由新建、从任意版本（含出厂 nf-*、本书子代理、Runtime 全局子代理）复制。
 * - 复制 Runtime 全局子代理时按安全白名单过滤保留其原工具（不再硬覆盖成 4 个基础工具）。
 * - 工具安全护栏：ROSTER_FORBIDDEN_TOOLS（写权威源 / Bash / 再委派）永远剔除；
 *   原生 Write / Edit 允许保留在配置里，但在运行时是否真正生效由 P2 的「工序能力等级 + 草稿写盘审计」决定。
 * - 旧格式 story/custom_subagents.json 首次读/写时无损迁移到 story/subagents/<id>.json，
 *   旧文件改名为 story/custom_subagents.json.migrated.bak 保留。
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
  summarizeLedgerVersions,
  VERSION_LEDGER_SCHEMA_VERSION,
  type VersionLedger,
  type VersionLedgerActor,
  type VersionLedgerOrigin,
  type VersionSummary,
} from "../version-ledger.js";
import { writeFileAtomic } from "../writing-resource/atomic-write.js";
import {
  LEGACY_AGENT_TEMPLATE,
  NOVEL_SUBAGENT_ROSTER,
  ROSTER_DRAFT_WRITE_TOOLS,
  ROSTER_FORBIDDEN_TOOLS,
  ROSTER_RUNTIME_TOOLS,
  SUBMIT_CONTRACT,
  type NovelSubagentTemplate,
  type NovelSubagentTemplateContribution,
} from "./roster.js";

export const SUBAGENT_LEDGERS_DIR = join("story", "subagents");
const LEGACY_CUSTOM_SUBAGENTS_FILE = join("story", "custom_subagents.json");
export const LEGACY_CUSTOM_SUBAGENTS_BACKUP = `${LEGACY_CUSTOM_SUBAGENTS_FILE}.migrated.bak`;

export interface SubagentDefinitionBody {
  readonly id: string;
  readonly nameZh: string;
  readonly nameEn?: string;
  readonly description: string;
  readonly tools: readonly string[];
  readonly prompt: string;
  readonly defaultModel?: string;
  readonly basedOn?: string;
}

export interface SubagentLedgerView {
  readonly id: string;
  readonly isBuiltin: boolean;
  readonly customized: boolean;
  readonly origin: VersionLedgerOrigin;
  /** 0 表示未改过的出厂版。 */
  readonly head: number;
  readonly ledgerRevision: number;
  readonly builtinUpdated: boolean;
  readonly current: SubagentDefinitionBody;
  readonly versions: readonly VersionSummary[];
  readonly updatedAt: number;
}

export interface SaveSubagentLedgerOptions {
  readonly expectedRevision?: number;
  readonly createdBy?: VersionLedgerActor;
  readonly narratorId?: string;
  readonly note?: string;
  readonly label?: string;
  readonly createNewVersion?: boolean;
  readonly origin?: VersionLedgerOrigin;
}

const HARD_FORBIDDEN_SET = new Set<string>(ROSTER_FORBIDDEN_TOOLS);
const DRAFT_WRITE_SET = new Set<string>(ROSTER_DRAFT_WRITE_TOOLS);
const DEFAULT_SAFE_TOOLS: readonly string[] = ["Read", "chapter.list", "jingwei.read", "memory.read"];

const SAFE_AGENT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function assertSafeAgentId(id: string): string {
  const raw = id.trim();
  const trimmed = LEGACY_AGENT_TEMPLATE[raw] ?? raw;
  if (!SAFE_AGENT_ID_RE.test(trimmed)) {
    throw new Error(`非法的子代理编号「${id}」（只能包含字母、数字、点、短横线和下划线）`);
  }
  return trimmed;
}

export function subagentLedgerPath(bookRoot: string, agentId: string): string {
  return join(bookRoot, SUBAGENT_LEDGERS_DIR, `${assertSafeAgentId(agentId)}.json`);
}

export function findBuiltinSubagent(agentId: string): NovelSubagentTemplate | undefined {
  return NOVEL_SUBAGENT_ROSTER.find((item) => item.id === agentId);
}

/**
 * 过滤掉永远禁止的工具（写权威源 / Bash / Agent / Task）。
 * 原生 Write / Edit 是否允许由 allowDraftWrite 控制（保存账本时允许，真正执行时由工序能力等级+草稿审计兜底）。
 */
export function filterSubagentTools(
  tools: unknown,
  options: { readonly allowDraftWrite?: boolean; readonly fallbackToDefault?: boolean } = {},
): string[] {
  const allowDraftWrite = options.allowDraftWrite ?? true;
  const fallback = options.fallbackToDefault ?? true;
  if (!Array.isArray(tools)) return fallback ? [...DEFAULT_SAFE_TOOLS] : [];
  const cleaned = tools
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim())
    .filter((tool) => {
      if (HARD_FORBIDDEN_SET.has(tool)) return false;
      if (!allowDraftWrite && DRAFT_WRITE_SET.has(tool)) return false;
      return true;
    });
  const deduped = Array.from(new Set(cleaned));
  return deduped.length > 0 ? deduped : (fallback ? [...DEFAULT_SAFE_TOOLS] : []);
}

function builtinToBody(template: NovelSubagentTemplate): SubagentDefinitionBody {
  return {
    id: template.id,
    nameZh: template.nameZh,
    nameEn: template.nameEn,
    description: template.description,
    tools: [...template.tools],
    prompt: template.prompt,
    ...(template.defaultModel ? { defaultModel: template.defaultModel } : {}),
  };
}

async function tryReadText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writeLedgerFile(bookRoot: string, ledger: VersionLedger<SubagentDefinitionBody>): Promise<void> {
  const dir = join(bookRoot, SUBAGENT_LEDGERS_DIR);
  await mkdir(dir, { recursive: true });
  await writeFileAtomic(subagentLedgerPath(bookRoot, ledger.id), `${JSON.stringify(ledger, null, 2)}\n`);
}

function sanitizeBody(raw: Partial<SubagentDefinitionBody> & { readonly id: string; readonly nameZh: string }): SubagentDefinitionBody {
  const id = assertSafeAgentId(raw.id);
  const nameZh = raw.nameZh.trim();
  if (!nameZh) throw new Error("子代理名称不能为空");
  return {
    id,
    nameZh,
    ...(raw.nameEn?.trim() ? { nameEn: raw.nameEn.trim() } : {}),
    description: (raw.description ?? "").trim(),
    tools: filterSubagentTools(raw.tools, { allowDraftWrite: true, fallbackToDefault: true }),
    prompt: (raw.prompt ?? "").trim(),
    ...(raw.defaultModel?.trim() ? { defaultModel: raw.defaultModel.trim() } : {}),
    ...(raw.basedOn?.trim() ? { basedOn: raw.basedOn.trim() } : {}),
  };
}

function parseSubagentLedger(raw: string, filePath: string): VersionLedger<SubagentDefinitionBody> {
  if (!raw.trim()) {
    throw new Error(`Subagent ledger "${filePath}" is empty`);
  }
  const parsed = JSON.parse(raw) as Partial<VersionLedger<SubagentDefinitionBody>>;
  if (
    !parsed ||
    parsed.schemaVersion !== VERSION_LEDGER_SCHEMA_VERSION ||
    typeof parsed.id !== "string" ||
    !Array.isArray(parsed.versions) ||
    parsed.versions.length === 0
  ) {
    throw new Error(`Subagent ledger "${filePath}" has invalid structure`);
  }
  const versions = parsed.versions.map((entry) => ({
    ...entry,
    body: sanitizeBody(entry.body),
  }));
  return { ...(parsed as VersionLedger<SubagentDefinitionBody>), versions };
}

/**
 * 若存在旧格式 story/custom_subagents.json，将其无损迁移到 story/subagents/<id>.json（rev 1），
 * 旧文件改名为 story/custom_subagents.json.migrated.bak。
 */
export async function migrateLegacyCustomSubagentsIfNeeded(bookRoot: string): Promise<boolean> {
  const legacyPath = join(bookRoot, LEGACY_CUSTOM_SUBAGENTS_FILE);
  const raw = await tryReadText(legacyPath);
  if (raw === null) return false;

  const parsed = JSON.parse(raw) as { subagents?: unknown };
  const items = Array.isArray(parsed?.subagents) ? parsed.subagents : [];
  const now = Date.now();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawId = typeof rec.id === "string" ? rec.id.trim() : "";
    const nameZh = typeof rec.nameZh === "string" ? rec.nameZh.trim() : "";
    if (!rawId || !nameZh || !SAFE_AGENT_ID_RE.test(rawId)) continue;
    const targetPath = subagentLedgerPath(bookRoot, rawId);
    if ((await tryReadText(targetPath)) !== null) continue;
    const basedOn = typeof rec.basedOn === "string" && rec.basedOn.trim() ? rec.basedOn.trim() : undefined;
    const body = sanitizeBody({
      id: rawId,
      nameZh,
      description: typeof rec.description === "string" ? rec.description : "",
      tools: Array.isArray(rec.tools) ? (rec.tools as string[]) : undefined,
      prompt: typeof rec.prompt === "string" ? rec.prompt : "",
      ...(typeof rec.defaultModel === "string" && rec.defaultModel.trim() ? { defaultModel: rec.defaultModel.trim() } : {}),
      ...(basedOn ? { basedOn } : {}),
    });
    const origin: VersionLedgerOrigin = basedOn
      ? { kind: "copy", fromId: basedOn, fromRev: 0, fromScope: findBuiltinSubagent(basedOn) ? "builtin" : "book" }
      : { kind: "blank" };
    const ledger = createLedger(body, {
      id: rawId,
      origin,
      createdBy: "author",
      note: "从旧版自定义子代理迁移",
      now: typeof rec.updatedAt === "number" ? rec.updatedAt : now,
    });
    await writeLedgerFile(bookRoot, ledger);
  }
  const backupPath = join(bookRoot, LEGACY_CUSTOM_SUBAGENTS_BACKUP);
  try {
    await rename(legacyPath, backupPath);
  } catch {
    await rename(legacyPath, `${backupPath}.${now}`);
  }
  return true;
}

export async function listStoredSubagentLedgers(bookRoot: string): Promise<VersionLedger<SubagentDefinitionBody>[]> {
  await migrateLegacyCustomSubagentsIfNeeded(bookRoot);
  const dir = join(bookRoot, SUBAGENT_LEDGERS_DIR);
  let files: string[];
  try {
    files = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const ledgers: VersionLedger<SubagentDefinitionBody>[] = [];
  for (const file of files.sort()) {
    if (!file.endsWith(".json")) continue;
    const fullPath = join(dir, file);
    const raw = await tryReadText(fullPath);
    if (raw === null) continue;
    ledgers.push(parseSubagentLedger(raw, fullPath));
  }
  return ledgers;
}

export async function readSubagentLedger(
  bookRoot: string,
  agentId: string,
): Promise<VersionLedger<SubagentDefinitionBody> | null> {
  await migrateLegacyCustomSubagentsIfNeeded(bookRoot);
  const filePath = subagentLedgerPath(bookRoot, agentId);
  const raw = await tryReadText(filePath);
  if (raw === null) return null;
  return parseSubagentLedger(raw, filePath);
}

function toView(
  id: string,
  ledger: VersionLedger<SubagentDefinitionBody> | null,
  builtin: NovelSubagentTemplate | undefined,
): SubagentLedgerView {
  if (!ledger) {
    if (!builtin) {
      throw new Error(`找不到子代理「${id}」`);
    }
    const body = builtinToBody(builtin);
    return {
      id: builtin.id,
      isBuiltin: true,
      customized: false,
      origin: { kind: "builtin", builtinId: builtin.id, builtinFingerprint: computeBodyFingerprint(body) },
      head: 0,
      ledgerRevision: 0,
      builtinUpdated: false,
      current: body,
      versions: [],
      updatedAt: 0,
    };
  }
  const headEntry = getHeadEntry(ledger);
  const builtinBody = builtin ? builtinToBody(builtin) : undefined;
  const builtinUpdated =
    Boolean(builtinBody) &&
    ledger.origin.kind === "builtin" &&
    ledger.origin.builtinFingerprint !== computeBodyFingerprint(builtinBody);
  return {
    id: ledger.id,
    isBuiltin: Boolean(builtin),
    customized: true,
    origin: ledger.origin,
    head: ledger.head,
    ledgerRevision: ledger.ledgerRevision,
    builtinUpdated,
    current: deepClone(headEntry.body),
    versions: summarizeLedgerVersions(ledger),
    updatedAt: headEntry.createdAt,
  };
}

/** 列出本书所有子代理视图（全部出厂 nf-* + 本书新增/覆写账本）。 */
export async function listSubagentViews(bookRoot: string): Promise<SubagentLedgerView[]> {
  const stored = await listStoredSubagentLedgers(bookRoot);
  const byId = new Map(stored.map((ledger) => [ledger.id, ledger]));
  const views: SubagentLedgerView[] = [];
  for (const builtin of NOVEL_SUBAGENT_ROSTER) {
    views.push(toView(builtin.id, byId.get(builtin.id) ?? null, builtin));
    byId.delete(builtin.id);
  }
  for (const ledger of byId.values()) {
    views.push(toView(ledger.id, ledger, undefined));
  }
  return views;
}

/** 读取指定子代理（可按 rev 指定历史版本，0 表示出厂版）。 */
export async function getSubagentView(
  bookRoot: string,
  agentId: string,
  rev?: number,
): Promise<{ readonly view: SubagentLedgerView; readonly body: SubagentDefinitionBody; readonly rev: number } | null> {
  const safeId = assertSafeAgentId(agentId);
  const ledger = await readSubagentLedger(bookRoot, safeId);
  const builtin = findBuiltinSubagent(safeId);
  if (!ledger && !builtin) return null;
  const view = toView(safeId, ledger, builtin);
  if (rev === undefined) {
    return { view, body: view.current, rev: view.head };
  }
  if (rev === 0) {
    if (!builtin) return null;
    return { view, body: builtinToBody(builtin), rev: 0 };
  }
  if (!ledger) return null;
  const entry = getLedgerEntry(ledger, rev);
  if (!entry) return null;
  return { view, body: deepClone(entry.body), rev: entry.rev };
}

/**
 * 写时复制保存子代理：
 * - 出厂 nf-* 子代理首次编辑即建账本 rev 1（id 不变）；
 * - 未封存 head 且作者编辑原地更新，已封存或叙述者/演化修改开 rev+1。
 */
export async function saveSubagentToLedger(
  bookRoot: string,
  raw: Partial<SubagentDefinitionBody> & { readonly id: string; readonly nameZh: string },
  options: SaveSubagentLedgerOptions = {},
): Promise<{ readonly view: SubagentLedgerView; readonly rev: number; readonly createdNewVersion: boolean }> {
  const body = sanitizeBody(raw);
  const existing = await readSubagentLedger(bookRoot, body.id);
  const builtin = findBuiltinSubagent(body.id);
  const onDiskRevision = existing?.ledgerRevision ?? 0;

  if (options.expectedRevision !== undefined && options.expectedRevision !== onDiskRevision) {
    throw new Error(`子代理「${body.nameZh}」版本冲突（期望修订 ${options.expectedRevision}，当前 ${onDiskRevision}）`);
  }

  const createdBy = options.createdBy ?? "author";
  if (!existing) {
    const origin: VersionLedgerOrigin =
      options.origin ??
      (builtin
        ? { kind: "builtin", builtinId: builtin.id, builtinFingerprint: computeBodyFingerprint(builtinToBody(builtin)) }
        : { kind: "blank" });
    const created = createLedger(body, {
      id: body.id,
      origin,
      createdBy,
      ...(options.narratorId ? { narratorId: options.narratorId } : {}),
      ...(options.note ? { note: options.note } : {}),
      ...(options.label ? { label: options.label } : {}),
    });
    await writeLedgerFile(bookRoot, created);
    return { view: toView(body.id, created, builtin), rev: 1, createdNewVersion: true };
  }

  const edited = editLedger(existing, body, {
    createdBy,
    ...(options.narratorId ? { narratorId: options.narratorId } : {}),
    ...(options.note !== undefined ? { note: options.note } : {}),
    ...(options.label !== undefined ? { label: options.label } : {}),
    ...(options.createNewVersion ? { createNewVersion: true } : {}),
  });
  await writeLedgerFile(bookRoot, edited.ledger);
  return {
    view: toView(body.id, edited.ledger, builtin),
    rev: edited.rev,
    createdNewVersion: edited.createdNewVersion,
  };
}

/** 生成不与现有账本或内置名册冲突的新子代理 id。 */
export async function generateUniqueSubagentId(bookRoot: string, rawHint?: string): Promise<string> {
  const stored = await listStoredSubagentLedgers(bookRoot);
  const taken = new Set<string>([
    ...NOVEL_SUBAGENT_ROSTER.map((item) => item.id),
    ...stored.map((item) => item.id),
  ]);
  const base =
    (rawHint ?? "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "custom-agent";
  if (!taken.has(base)) return base;
  let index = 2;
  while (taken.has(`${base}-${index}`)) index += 1;
  return `${base}-${index}`;
}

/**
 * 复制子代理为本书新帮手（新 id，rev 1）：
 * - 支持来源：本书/出厂账本（fromId + fromRev），或外部/Runtime 全局子代理快照（sourceSnapshot）。
 * - 复制全局子代理时按白名单过滤保留原工具，不再覆盖成 4 个基础工具。
 */
export async function copySubagentInLedger(
  bookRoot: string,
  input: {
    readonly fromId?: string;
    readonly fromRev?: number;
    readonly sourceSnapshot?: {
      readonly id: string;
      readonly nameZh: string;
      readonly description?: string;
      readonly tools?: readonly string[];
      readonly prompt?: string;
      readonly defaultModel?: string;
      readonly scope?: "global" | "external";
    };
    readonly newId?: string;
    readonly nameZh?: string;
    readonly createdBy?: VersionLedgerActor;
    readonly narratorId?: string;
    readonly note?: string;
  },
): Promise<SubagentLedgerView> {
  let baseBody: SubagentDefinitionBody;
  let origin: VersionLedgerOrigin;

  if (input.sourceSnapshot) {
    const snap = input.sourceSnapshot;
    const newId = input.newId ? assertSafeAgentId(input.newId) : await generateUniqueSubagentId(bookRoot, snap.id);
    if (findBuiltinSubagent(newId) || (await readSubagentLedger(bookRoot, newId))) {
      throw new Error(`子代理编号「${newId}」已被占用`);
    }
    baseBody = sanitizeBody({
      id: newId,
      nameZh: input.nameZh?.trim() || `${snap.nameZh}（本书）`,
      description: snap.description ?? "",
      tools: filterSubagentTools(snap.tools, { allowDraftWrite: true, fallbackToDefault: true }),
      prompt: snap.prompt ?? "",
      ...(snap.defaultModel ? { defaultModel: snap.defaultModel } : {}),
      basedOn: snap.id,
    });
    origin = {
      kind: "copy",
      fromId: snap.id,
      fromRev: 0,
      fromScope: snap.scope ?? "global",
    };
  } else if (input.fromId) {
    const source = await getSubagentView(bookRoot, input.fromId, input.fromRev);
    if (!source) throw new Error(`找不到源子代理「${input.fromId}」`);
    const newId = input.newId ? assertSafeAgentId(input.newId) : await generateUniqueSubagentId(bookRoot, `${source.view.id}-copy`);
    if (findBuiltinSubagent(newId) || (await readSubagentLedger(bookRoot, newId))) {
      throw new Error(`子代理编号「${newId}」已被占用`);
    }
    baseBody = sanitizeBody({
      ...deepClone(source.body),
      id: newId,
      nameZh: input.nameZh?.trim() || `${source.body.nameZh}（副本）`,
      basedOn: source.view.id,
    });
    origin = {
      kind: "copy",
      fromId: source.view.id,
      fromRev: source.rev,
      fromScope: source.rev === 0 ? "builtin" : "book",
    };
  } else {
    throw new Error("复制子代理必须指定 fromId 或 sourceSnapshot");
  }

  const { view } = await saveSubagentToLedger(bookRoot, baseBody, {
    expectedRevision: 0,
    createdBy: input.createdBy ?? "author",
    ...(input.narratorId ? { narratorId: input.narratorId } : {}),
    note: input.note?.trim() || `复制自「${origin.kind === "copy" ? origin.fromId : baseBody.id}」`,
    origin,
  });
  return view;
}

/** 回退子代理到指定历史版本（含 rev 0 出厂版）：以旧版为底开新版，不改写历史。 */
export async function rollbackSubagentLedger(
  bookRoot: string,
  agentId: string,
  targetRev: number,
  options: {
    readonly expectedRevision?: number;
    readonly createdBy?: VersionLedgerActor;
    readonly narratorId?: string;
    readonly note?: string;
  } = {},
): Promise<{ readonly view: SubagentLedgerView; readonly rev: number }> {
  const safeId = assertSafeAgentId(agentId);
  const existing = await readSubagentLedger(bookRoot, safeId);
  const builtin = findBuiltinSubagent(safeId);
  if (!existing) throw new Error(`子代理「${safeId}」尚无历史版本可回退`);
  if (options.expectedRevision !== undefined && options.expectedRevision !== existing.ledgerRevision) {
    throw new Error(`子代理「${safeId}」版本冲突（期望修订 ${options.expectedRevision}，当前 ${existing.ledgerRevision}）`);
  }
  const rolled = rollbackLedger(existing, targetRev, {
    ...(builtin ? { builtinBody: builtinToBody(builtin) } : {}),
    createdBy: options.createdBy ?? "author",
    ...(options.narratorId ? { narratorId: options.narratorId } : {}),
    ...(options.note ? { note: options.note } : {}),
  });
  if (!rolled) throw new Error(`子代理「${safeId}」不存在版本 v${targetRev}`);
  await writeLedgerFile(bookRoot, rolled.ledger);
  return { view: toView(safeId, rolled.ledger, builtin), rev: rolled.rev };
}

export async function setSubagentHead(bookRoot: string, agentId: string, rev: number): Promise<SubagentLedgerView> {
  const safeId = assertSafeAgentId(agentId);
  const existing = await readSubagentLedger(bookRoot, safeId);
  if (!existing) throw new Error(`找不到子代理账本「${safeId}」`);
  const next = setLedgerHead(existing, rev);
  if (!next) throw new Error(`子代理「${safeId}」不存在版本 v${rev}`);
  if (next !== existing) await writeLedgerFile(bookRoot, next);
  return toView(safeId, next, findBuiltinSubagent(safeId));
}

export async function labelSubagentVersion(
  bookRoot: string,
  agentId: string,
  rev: number,
  label: string | null,
): Promise<SubagentLedgerView> {
  const safeId = assertSafeAgentId(agentId);
  const existing = await readSubagentLedger(bookRoot, safeId);
  if (!existing) throw new Error(`找不到子代理账本「${safeId}」`);
  const next = labelLedgerVersion(existing, rev, label);
  if (!next) throw new Error(`子代理「${safeId}」不存在版本 v${rev}`);
  await writeLedgerFile(bookRoot, next);
  return toView(safeId, next, findBuiltinSubagent(safeId));
}

/** 运行启动时封存所用子代理版本（纯出厂 rev 0 无需写盘）。 */
export async function sealSubagentVersion(bookRoot: string, agentId: string, rev?: number): Promise<number> {
  const safeId = assertSafeAgentId(agentId);
  const existing = await readSubagentLedger(bookRoot, safeId);
  if (!existing) return 0;
  const targetRev = rev ?? existing.head;
  const sealed = sealLedgerVersion(existing, targetRev);
  if (sealed.changed) {
    await writeLedgerFile(bookRoot, sealed.ledger);
  }
  return targetRev;
}

/** 删除自定义子代理账本，或恢复出厂 nf-*（删除本书覆写账本）。 */
export async function deleteSubagentLedger(bookRoot: string, agentId: string): Promise<{ readonly deleted: boolean; readonly restoredBuiltin: boolean }> {
  const safeId = assertSafeAgentId(agentId);
  const existing = await readSubagentLedger(bookRoot, safeId);
  if (!existing) return { deleted: false, restoredBuiltin: false };
  await rm(subagentLedgerPath(bookRoot, safeId), { force: true });
  return { deleted: true, restoredBuiltin: Boolean(findBuiltinSubagent(safeId)) };
}

function toWireToolName(name: string): string {
  return ROSTER_RUNTIME_TOOLS.includes(name) || ROSTER_DRAFT_WRITE_TOOLS.includes(name) || name.includes("_")
    ? name
    : name.replace(/\./g, "_");
}

/**
 * 将账本子代理定义投影为 Runtime 模板贡献。
 * - `allowDraftWrite` 由调用方结合当前工序能力等级传入（P2：仅写正文/返修类工序开启原生 Write/Edit，非写工序剥离）。
 * - 永远剥离 ROSTER_FORBIDDEN_TOOLS。
 * - 提示词若尚未包含 SUBMIT_CONTRACT（自定义帮手），自动补齐工作流交付契约。
 */
export function buildSubagentTemplateFromDefinition(
  body: SubagentDefinitionBody,
  options: { readonly allowDraftWrite?: boolean } = {},
): NovelSubagentTemplateContribution {
  const allowDraftWrite = options.allowDraftWrite ?? false;
  const filtered = filterSubagentTools(body.tools, { allowDraftWrite, fallbackToDefault: true }).map(toWireToolName);
  // v0.9.19 #805 废除了 Await 与自动转发最终回复；所有投影模板必须携带 Send 才能交回回执。
  const tools = Array.from(new Set([...filtered, "Send"]));
  const trimmed = body.prompt.trim();
  const hasContract = trimmed.includes("【工作约定】");
  const prompt = trimmed
    ? (hasContract ? trimmed : `${trimmed}\n${SUBMIT_CONTRACT}`)
    : SUBMIT_CONTRACT;
  return {
    id: body.id,
    nameZh: body.nameZh,
    nameEn: body.nameEn || body.nameZh,
    description: body.description || `本书子代理「${body.nameZh}」`,
    tools,
    ...(body.defaultModel ? { defaultModel: body.defaultModel } : {}),
    prompt,
  };
}
