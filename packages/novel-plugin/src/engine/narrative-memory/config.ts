import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";

import { updateBookConfig } from "../book-config/book-config-lock.js";
import { CharacterKernelConfigSchema, DEFAULT_CHARACTER_KERNEL_CONFIG } from "./types.js";

/**
 * 叙事记忆系统零参数化（2026-10-31 用户拍板）：
 *
 * 记忆系统本身不该有参数。数值旋钮、阈值、提示词模板一律内置为代码里的固定行为：
 * - 结算永远开启、永远用模型抽取（无可用模型就如实报错）、自动生成章摘要、
 *   可信改动默认直接生效、抽错可一键撤销；置信度门槛是代码内常量；
 * - 台账永远关闭被新状态取代的旧状态；
 * - 召回预算是内置固定值（见 build-narrative-context.ts 的
 *   NARRATIVE_RECALL_BUDGET_TOKENS / NARRATIVE_RECALL_HARD_MAX_TOKENS），必带档不降格、
 *   只允许在必带档撑爆硬上限时显式报错，没有任何「调大预算」的口子；
 * - 语义召回不做开关：配好 embedding 就自动用，没配就不用；
 * - 休眠伏笔阈值/条数内置默认，并按本书节奏档案收紧；
 * - 角色内核的字段集合/截断长度/提示词全部内置。
 *
 * 这里只剩两个「这本书要不要用某种能力」的功能开关，由 AI 按书情况开关，作者也可直接跟 AI 说：
 * - retrieval.waveEnabled      —— 波动召回（中长期记忆共振波）
 * - characterKernel.enabled    —— 角色内核（默认关）
 *
 * 兼容：只保留旧书明确存下的 settlement.highRiskAlwaysPending（布尔值），不恢复配置入口。
 * 其他已删字段读时静默忽略，不回写清理，真正保存时再剥离。配置回滚只作用于上述两个开关。
 */
const NarrativeMemoryConfigSchema = z.object({
  retrieval: z.object({
    /** 波动召回（中长期记忆共振波）：默认关；开卷/多卷长线作品可由 AI 按书开启。 */
    waveEnabled: z.boolean().default(false),
  }).default({ waveEnabled: false }),
  characterKernel: CharacterKernelConfigSchema.default({ ...DEFAULT_CHARACTER_KERNEL_CONFIG }),
});
const LegacyHighRiskConfigSchema = z.object({
  settlement: z.object({ highRiskAlwaysPending: z.boolean() }),
});
export type NarrativeMemoryConfig = z.infer<typeof NarrativeMemoryConfigSchema> & Partial<z.infer<typeof LegacyHighRiskConfigSchema>>;

/** 只有两个功能开关可改：patch 只允许这两个键，已删字段静默剥离（空 patch = 无改动）。 */
const NarrativeMemoryConfigPatchSchema = z.object({
  retrieval: z.object({
    waveEnabled: z.boolean().optional(),
  }).optional(),
  characterKernel: z.object({
    enabled: z.boolean().optional(),
  }).optional(),
});
export type NarrativeMemoryConfigPatch = z.infer<typeof NarrativeMemoryConfigPatchSchema>;

/** 给 AI / 作者看的配置项说明（config_read 会带上）。 */
export const NARRATIVE_MEMORY_CONFIG_DESCRIPTIONS: Record<string, string> = {
  "retrieval.waveEnabled":
    "波动召回开关：开启后，召回时会沿时间波峰带出与当前情节共振的中长期记忆（旧章节的呼应场景）。适合长线多卷作品；短篇/单线通常不需要。",
  "characterKernel.enabled":
    "角色内核开关：开启后，结算时由模型为主要角色维护「动机/情绪重心/矛盾轴/当前状态」等内核档案，写章时注入，防止人物写崩。默认关闭以省模型预算。",
};

export const MAX_NARRATIVE_MEMORY_CONFIG_HISTORY = 50;

const configRevisionSchema = z.object({
  id: z.string().min(1),
  at: z.string().min(1),
  actor: z.enum(["author", "assistant"]),
  reason: z.string().min(1),
  before: z.unknown(),
  after: z.unknown(),
});
export type NarrativeMemoryConfigRevision = z.infer<typeof configRevisionSchema>;

export const DEFAULT_NARRATIVE_MEMORY_CONFIG: NarrativeMemoryConfig = NarrativeMemoryConfigSchema.parse({});

interface BookConfigFileShape {
  narrativeMemory?: unknown;
  narrativeMemoryConfigHistory?: unknown;
}

async function readBookConfigFile(bookRoot: string): Promise<BookConfigFileShape> {
  const raw = await readFile(`${bookRoot}/book.json`, "utf8").catch(() => "");
  if (!raw) return {};
  try {
    return JSON.parse(raw) as BookConfigFileShape;
  } catch {
    return {};
  }
}

/** 单独解析兼容字段，旧书其他脏值不会丢掉明确的风险选择，反之亦然。 */
function parseStoredConfig(input: unknown): NarrativeMemoryConfig {
  const config = NarrativeMemoryConfigSchema.safeParse(input);
  const legacyHighRisk = LegacyHighRiskConfigSchema.safeParse(input);
  return {
    ...(config.success ? config.data : DEFAULT_NARRATIVE_MEMORY_CONFIG),
    ...(legacyHighRisk.success ? legacyHighRisk.data : {}),
  };
}

export async function loadNarrativeMemoryConfig(bookId: string, bookRoot: string): Promise<NarrativeMemoryConfig> {
  void bookId;
  const file = await readBookConfigFile(bookRoot);
  return parseStoredConfig(file.narrativeMemory);
}

export function parseNarrativeMemoryConfigPatch(input: unknown): NarrativeMemoryConfigPatch {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("config patch 必须是对象");
  }
  // zod 非 strict：已删除的旧字段（maxTokens、settlement.* 等）静默剥离，不报错。
  return NarrativeMemoryConfigPatchSchema.parse(input);
}

/** patch 里是否含有真正可调的键（已删字段被剥离后剩下的空壳不算）。 */
export function hasAdjustableConfigKeys(patch: NarrativeMemoryConfigPatch): boolean {
  return patch.retrieval?.waveEnabled !== undefined || patch.characterKernel?.enabled !== undefined;
}

function deepMergeConfig(current: NarrativeMemoryConfig, patch: NarrativeMemoryConfigPatch): NarrativeMemoryConfig {
  return {
    ...current,
    retrieval: { ...current.retrieval, ...(patch.retrieval ?? {}) },
    characterKernel: { ...current.characterKernel, ...(patch.characterKernel ?? {}) },
  };
}

export async function saveNarrativeMemoryConfig(
  bookId: string,
  bookRoot: string,
  patch: NarrativeMemoryConfigPatch,
): Promise<NarrativeMemoryConfig> {
  void bookId;
  // 加锁串行化读-改-写，保存只写回新结构（zod 剥离旧字段后的形态）。
  let result: NarrativeMemoryConfig = { ...DEFAULT_NARRATIVE_MEMORY_CONFIG };
  await updateBookConfig(bookRoot, (data) => {
    const full = data ?? {};
    const current = parseStoredConfig(full.narrativeMemory);
    const next = deepMergeConfig(current, patch);
    full.narrativeMemory = next;
    result = next;
    return full;
  });
  return result;
}

export interface NarrativeMemoryConfigHistoryEntry {
  readonly id: string;
  readonly at: string;
  readonly actor: "author" | "assistant";
  readonly reason: string;
  readonly before: NarrativeMemoryConfig;
  readonly after: NarrativeMemoryConfig;
}

function parseHistory(input: unknown): NarrativeMemoryConfigRevision[] {
  if (!Array.isArray(input)) return [];
  const out: NarrativeMemoryConfigRevision[] = [];
  for (const item of input) {
    try {
      out.push(configRevisionSchema.parse(item));
    } catch {
      // 单条损坏的历史记录不阻塞其余记录
    }
  }
  return out;
}

/**
 * 历史里的 before/after 可能是旧结构；返回已知字段，回滚只改两个可调开关。
 */
function parseHistoricalConfig(input: unknown): NarrativeMemoryConfig {
  return parseStoredConfig(input);
}

export async function listNarrativeMemoryConfigHistory(
  bookId: string,
  bookRoot: string,
  limit = 20,
): Promise<NarrativeMemoryConfigHistoryEntry[]> {
  void bookId;
  const file = await readBookConfigFile(bookRoot);
  return parseHistory(file.narrativeMemoryConfigHistory)
    .slice()
    .reverse()
    .slice(0, Math.max(1, limit))
    .map((rev) => ({
      id: rev.id,
      at: rev.at,
      actor: rev.actor,
      reason: rev.reason,
      before: parseHistoricalConfig(rev.before),
      after: parseHistoricalConfig(rev.after),
    }));
}

export async function updateNarrativeMemoryConfigWithHistory(
  bookId: string,
  bookRoot: string,
  patch: NarrativeMemoryConfigPatch,
  meta: { reason: string; actor?: "author" | "assistant" },
): Promise<{ config: NarrativeMemoryConfig; revision: NarrativeMemoryConfigRevision }> {
  void bookId;
  const reason = meta.reason.trim();
  if (!reason) throw new Error("config_update 需要非空 reason，说明为什么改配置");
  let result: { config: NarrativeMemoryConfig; revision: NarrativeMemoryConfigRevision } | undefined;
  await updateBookConfig(bookRoot, (data) => {
    const full = data ?? {};
    const current = parseStoredConfig(full.narrativeMemory);
    const next = deepMergeConfig(current, patch);
    const revision: NarrativeMemoryConfigRevision = {
      id: `cfgrev-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`,
      at: new Date().toISOString(),
      actor: meta.actor ?? "assistant",
      reason,
      before: current,
      after: next,
    };
    const history = [...parseHistory(full.narrativeMemoryConfigHistory), revision].slice(-MAX_NARRATIVE_MEMORY_CONFIG_HISTORY);
    full.narrativeMemory = next;
    full.narrativeMemoryConfigHistory = history;
    result = { config: next, revision };
    return full;
  });
  if (!result) throw new Error("叙事记忆配置写入失败。");
  return result;
}

export async function rollbackNarrativeMemoryConfig(
  bookId: string,
  bookRoot: string,
  input: { revisionId?: string; resetToDefault?: boolean; reason?: string; actor?: "author" | "assistant" },
): Promise<{ config: NarrativeMemoryConfig; revision: NarrativeMemoryConfigRevision }> {
  void bookId;
  const file = await readBookConfigFile(bookRoot);
  const history = parseHistory(file.narrativeMemoryConfigHistory);

  let target: NarrativeMemoryConfig;
  let rollbackLabel: string;
  if (input.resetToDefault) {
    target = { ...DEFAULT_NARRATIVE_MEMORY_CONFIG };
    rollbackLabel = "恢复默认配置";
  } else if (input.revisionId) {
    const rev = history.find((r) => r.id === input.revisionId);
    if (!rev) throw new Error(`找不到配置历史记录：${input.revisionId}`);
    target = parseHistoricalConfig(rev.before);
    rollbackLabel = `回滚到 ${rev.id} 之前`;
  } else {
    throw new Error("需要 revisionId 或 resetToDefault");
  }

  const reason = (input.reason ?? "").trim() || rollbackLabel;
  let result: { config: NarrativeMemoryConfig; revision: NarrativeMemoryConfigRevision } | undefined;
  await updateBookConfig(bookRoot, (data) => {
    const full = data ?? {};
    const current = parseStoredConfig(full.narrativeMemory);
    const next = deepMergeConfig(current, target);
    const revision: NarrativeMemoryConfigRevision = {
      id: `cfgrev-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`,
      at: new Date().toISOString(),
      actor: input.actor ?? "assistant",
      reason,
      before: current,
      after: next,
    };
    const nextHistory = [...parseHistory(full.narrativeMemoryConfigHistory), revision].slice(-MAX_NARRATIVE_MEMORY_CONFIG_HISTORY);
    full.narrativeMemory = next;
    full.narrativeMemoryConfigHistory = nextHistory;
    result = { config: next, revision };
    return full;
  });
  if (!result) throw new Error("叙事记忆配置写入失败。");
  return result;
}
