/**
 * T2 · 伏笔收敛沙漏与到期窗口（墨枢方案移植，纯函数零副作用）。
 *
 * 阈值全部来自节奏档案（engine/pacing-profile），这里不写死数字：
 * - 收敛沙漏：
 *   - FINALE：全书剩余章数 ≤ finaleWords 换算章数，应集中回收（只按全书判定）；
 *   - CONVERGENCE：进度 ≥ convergenceRatio，禁止开新大坑。当前章落在当前卷内时按卷套用（卷末段），否则按全书。
 * - 到期窗口：targetChapter ≤ 当前 + foreshadowDueWindowWords 换算章数的未回收伏笔即「本章应推进」，
 *   按到期章号升序取 remindLimit 条注入写前上下文（激活 runtime/hook_debt 死管道）。
 */

import { DEFAULT_PACING_PROFILE, pacingChapters, ratioToChapter, type PacingProfile } from "../pacing-profile/index.js";
import { HOOK_IMPORTANCE_MULTIPLIER, resolveHookImportance, type HookImportance } from "./foreshadow-ledger.js";

export type ForeshadowPhase = "development" | "convergence" | "finale";

/**
 * 叙事阶段。
 * @param targetChapters 全书目标章数；null/undefined 时用 profile.targetChapters（未给 profile 则诚实返回 development）。
 * @param profile 本书节奏档案；缺省按规则默认（每章 3000 字：剩余 ≤ 10 章为终局，进度 ≥ 75% 为收敛）。
 */
export function foreshadowPhase(
  currentChapter: number,
  targetChapters: number | undefined | null,
  profile?: PacingProfile,
): ForeshadowPhase {
  const resolved = profile ?? DEFAULT_PACING_PROFILE;
  const total = targetChapters ?? profile?.targetChapters;
  if (!total || total <= 0 || currentChapter <= 0) return "development";
  if (total - currentChapter <= pacingChapters(resolved, "finaleWords")) return "finale";
  const ratio = resolved.values.convergenceRatio.value;
  const volume = resolved.currentVolume;
  const convergenceAt = volume && currentChapter >= volume.from && currentChapter <= volume.to
    ? ratioToChapter(ratio, volume)
    : ratioToChapter(ratio, { targetChapters: total });
  return currentChapter >= convergenceAt ? "convergence" : "development";
}

/** 到期窗口章数（foreshadowDueWindowWords 换算）。 */
export function foreshadowDueWindowChapters(profile?: PacingProfile): number {
  return pacingChapters(profile, "foreshadowDueWindowWords");
}

/** 未回收状态集合（含 CFPG triggered / 经纬「唤醒中」）。 */
export const ACTIVE_HOOK_STATUSES: readonly string[] = [
  "已埋设",
  "部分揭示",
  "唤醒中",
  "triggered",
  "paying_off",
  "planted",
  "reinforced",
  "open",
  "progressing",
];

export interface DueHookInput {
  readonly title: string;
  readonly status: string;
  /** 预期回收章号（fields.targetChapter）；0/缺省视为未排期。 */
  readonly targetChapter?: number;
  /** 种子文本（条目正文首段），注入时给写手具体承诺原文。 */
  readonly seedText?: string;
}

export interface DueHook extends DueHookInput {
  readonly dueChapter: number;
}

/**
 * 到期窗口筛选：未回收 且 targetChapter ∈ [1, current+窗口]。
 * 排序：先过期（target < current）在前，再按 target 升序；截取 limit。
 */
export function selectDueHooks(
  entries: readonly DueHookInput[],
  currentChapter: number,
  options: { readonly window?: number; readonly limit?: number; readonly profile?: PacingProfile } = {},
): DueHook[] {
  const window = options.window ?? foreshadowDueWindowChapters(options.profile);
  const limit = options.limit ?? pacingChapters(options.profile, "remindLimit");
  return entries
    .filter((entry): entry is DueHookInput & { targetChapter: number } => {
      if (!ACTIVE_HOOK_STATUSES.includes(entry.status)) return false;
      const target = entry.targetChapter;
      return typeof target === "number" && Number.isInteger(target) && target >= 1 && target <= currentChapter + window;
    })
    .sort((a, b) => a.targetChapter - b.targetChapter)
    .slice(0, limit)
    .map((entry) => ({ ...entry, dueChapter: entry.targetChapter }));
}

/**
 * 长线伏笔休眠阈值（章）：超过读者记忆窗口（readerMemoryWords）没被推进的未回收伏笔，写前提醒作者别忘了。
 * 提醒按「多久没被想起」轮转，见 selectDormantHooks。
 * @deprecated 只是规则默认（每章 3000 字）派生的兼容别名；按书取值用 `pacingChapters(profile, "readerMemoryWords")`。
 */
export const DEFAULT_DORMANT_HOOK_CHAPTERS = pacingChapters(DEFAULT_PACING_PROFILE, "readerMemoryWords");
/** @deprecated 规则默认派生的兼容别名；按书取值用 `pacingChapters(profile, "remindLimit")`。 */
export const DEFAULT_DORMANT_HOOK_LIMIT = pacingChapters(DEFAULT_PACING_PROFILE, "remindLimit");

/** 已回收 / 已废弃的状态写法（中英两套），不进休眠提醒。 */
const TERMINAL_HOOK_STATUSES: readonly string[] = ["已回收", "已兑现", "已废弃", "paid_off", "paid-off", "resolved", "abandoned", "contradicted"];

export interface DormantHookInput {
  readonly title: string;
  readonly status: string;
  /** 埋设章（派生：条目 plantedChapter 或首条 hook_planted 事件）。 */
  readonly setupChapter?: number;
  /** 最近一次被推进的章（派生：见 foreshadow-states 的 lastProgressChapter）；缺省按埋设章算。 */
  readonly lastProgressChapter?: number;
  /** 预期回收章；落在到期窗口内的交给 selectDueHooks，这里不重复提醒。 */
  readonly targetChapter?: number;
  /** 经纬条目重要度（0–100，默认 40）。 */
  readonly importance?: number;
  /** 伏笔分量（条目 fields.importance：low/med/high）；填了优先于 importance 数值。 */
  readonly hookImportance?: HookImportance;
  /** 当前章之前最近一次被休眠提醒的章（条目 fields.remindedChapters 派生）。 */
  readonly lastRemindedChapter?: number;
  readonly seedText?: string;
}

export interface DormantHook extends DormantHookInput {
  readonly setupChapter: number;
  /** 距最近一次推进（无推进记录则距埋设）已过去的章数。 */
  readonly idleChapters: number;
}

function validChapter(value: number | undefined): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/**
 * 休眠长线伏笔：未回收、埋设章 < currentChapter，且距最近一次推进 ≥ thresholdChapters 章。
 * 轮转排序：按「多久没被想起」——距 max(最近一次提醒, 最近一次推进, 埋设章) 的章数 × 分量系数
 *   （低 0.7 / 中 1 / 高 1.4）；同分按埋设章升序、标题。截取 limit。
 * 被提醒过的伏笔等待章数归零、排到队尾，于是池子里每条都会轮到：N 条休眠、每章 k 条时，
 * 同分量的伏笔大约每 N/k 章出现一次，高分量的更勤。
 * 只看 currentChapter 之前的推进与提醒记录（修旧章 / 同章重跑召回时结果不变）。
 */
export function selectDormantHooks(
  entries: readonly DormantHookInput[],
  currentChapter: number,
  options: {
    readonly thresholdChapters?: number;
    readonly limit?: number;
    readonly dueWindow?: number;
    readonly profile?: PacingProfile;
  } = {},
): DormantHook[] {
  const threshold = Math.max(1, options.thresholdChapters ?? pacingChapters(options.profile, "readerMemoryWords"));
  const limit = Math.max(0, options.limit ?? pacingChapters(options.profile, "remindLimit"));
  const dueWindow = options.dueWindow ?? foreshadowDueWindowChapters(options.profile);
  if (!validChapter(currentChapter) || limit === 0) return [];
  return entries
    .flatMap((entry): Array<DormantHook & { readonly rank: number }> => {
      if (TERMINAL_HOOK_STATUSES.includes(entry.status.trim().toLowerCase()) || TERMINAL_HOOK_STATUSES.includes(entry.status.trim())) return [];
      if (!validChapter(entry.setupChapter) || entry.setupChapter >= currentChapter) return [];
      if (validChapter(entry.targetChapter) && entry.targetChapter <= currentChapter + dueWindow) return [];
      const progress = validChapter(entry.lastProgressChapter) && entry.lastProgressChapter < currentChapter
        ? Math.max(entry.lastProgressChapter, entry.setupChapter)
        : entry.setupChapter;
      const idleChapters = currentChapter - progress;
      if (idleChapters < threshold) return [];
      const reminded = validChapter(entry.lastRemindedChapter) && entry.lastRemindedChapter < currentChapter ? entry.lastRemindedChapter : 0;
      const waited = currentChapter - Math.max(progress, reminded);
      const tier = entry.hookImportance ?? resolveHookImportance({ triggerKeywords: [], remindedChapters: [] }, entry.importance);
      const rank = waited * HOOK_IMPORTANCE_MULTIPLIER[tier];
      return [{ ...entry, setupChapter: entry.setupChapter, idleChapters, rank }];
    })
    .sort((a, b) => b.rank - a.rank || a.setupChapter - b.setupChapter || a.title.localeCompare(b.title))
    .slice(0, limit)
    .map(({ rank: _rank, ...hook }) => hook);
}
