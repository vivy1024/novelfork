/**
 * 节奏档案纯函数：作者覆写 > 写作法锚点 > 规则默认。无 Node 依赖，前端组件可直接引用。
 * 伏笔约定回收章、当前卷章号区间这类「对象自身数据」由各判定处直接使用，优先于档案里的通用阈值。
 */
import { DEFAULT_WRITING_METHOD_ID } from "../writing-methods/types.js";
import { DEFAULT_CHAPTER_WORD_COUNT, ratioToChapter, wordsToChapters } from "./convert.js";
import { PACING_RULE_IDS, PACING_RULES, isPacingRuleId } from "./rules.js";
import type {
  PacingMethodOverride,
  PacingProfile,
  PacingResolvedValue,
  PacingRuleId,
  ResolvePacingProfileInput,
} from "./types.js";

/** 全书目标章数缺省值（千幻冰云 split_048「至少都是五六十万字打底」÷ 每章 3000 字）。 */
export const DEFAULT_TARGET_CHAPTERS = 200;

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : fallback;
}

function inRange(id: PacingRuleId, value: unknown): value is number {
  const rule = PACING_RULES[id];
  return typeof value === "number" && Number.isFinite(value) && value >= rule.min && value <= rule.max;
}

/** 解析作者覆写：只收已登记 id 且在范围内的数字；旧字段 foreshadowDebtThresholds 映射为字数覆写。 */
function readAuthorOverrides(bookConfig: Record<string, unknown>, chapterWordCount: number): Partial<Record<PacingRuleId, number>> {
  const result: Partial<Record<PacingRuleId, number>> = {};
  const legacy = bookConfig.foreshadowDebtThresholds;
  if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
    const { watchChapters, overdueChapters } = legacy as Record<string, unknown>;
    if (typeof watchChapters === "number" && Number.isInteger(watchChapters) && watchChapters >= 1) {
      const words = watchChapters * chapterWordCount;
      if (inRange("foreshadowWatchWords", words)) result.foreshadowWatchWords = words;
    }
    if (typeof overdueChapters === "number" && Number.isInteger(overdueChapters) && overdueChapters >= 1) {
      const words = overdueChapters * chapterWordCount;
      if (inRange("foreshadowOverdueWords", words)) result.foreshadowOverdueWords = words;
    }
  }
  const overrides = bookConfig.pacingOverrides;
  if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
    for (const [key, value] of Object.entries(overrides as Record<string, unknown>)) {
      if (!isPacingRuleId(key) || !inRange(key, value)) continue;
      result[key] = value;
    }
  }
  return result;
}

export function resolvePacingProfile(input: ResolvePacingProfileInput): PacingProfile {
  const bookConfig = input.bookConfig ?? {};
  const chapterWordCount = positiveInt(bookConfig.chapterWordCount, DEFAULT_CHAPTER_WORD_COUNT);
  const targetChapters = positiveInt(bookConfig.targetChapters, DEFAULT_TARGET_CHAPTERS);
  const writingMethodId = typeof bookConfig.writingMethodId === "string" && bookConfig.writingMethodId.trim()
    ? bookConfig.writingMethodId.trim()
    : DEFAULT_WRITING_METHOD_ID;
  const author = readAuthorOverrides(bookConfig, chapterWordCount);
  const method: PacingMethodOverride | undefined = input.method;

  const values = {} as Record<PacingRuleId, PacingResolvedValue>;
  for (const id of PACING_RULE_IDS) {
    const rule = PACING_RULES[id];
    const authorValue = author[id];
    if (authorValue !== undefined) {
      values[id] = { id, value: authorValue, origin: "author", rule };
      continue;
    }
    const methodValue = method?.values[id];
    if (methodValue && inRange(id, methodValue.value)) {
      values[id] = {
        id,
        value: methodValue.value,
        origin: "method",
        rule,
        methodId: method.methodId,
        methodSource: methodValue.source,
      };
      continue;
    }
    values[id] = { id, value: rule.defaultValue, origin: "default", rule };
  }

  return {
    bookId: input.bookId,
    chapterWordCount,
    targetChapters,
    writingMethodId,
    ...(input.currentVolume ? { currentVolume: input.currentVolume } : {}),
    values,
  };
}

/** 没有书籍上下文时的默认档案（旧调用方 / 纯函数缺省参数用）。 */
export const DEFAULT_PACING_PROFILE: PacingProfile = resolvePacingProfile({ bookId: "" });

export function pacingValue(profile: PacingProfile | undefined, id: PacingRuleId): number {
  return (profile ?? DEFAULT_PACING_PROFILE).values[id].value;
}

/** 字数规则换算成章数；计数规则原样返回；比例规则请用 ratioToChapter。 */
export function pacingChapters(profile: PacingProfile | undefined, id: PacingRuleId): number {
  const resolved = profile ?? DEFAULT_PACING_PROFILE;
  const entry = resolved.values[id];
  if (entry.rule.unit === "ratio") {
    throw new Error(`节奏规则 ${id} 是比例，不能直接换算成章数；请用 ratioToChapter。`);
  }
  if (entry.rule.unit === "count") return Math.max(1, Math.round(entry.value));
  return wordsToChapters(entry.value, resolved.chapterWordCount);
}

/**
 * 比例规则换算成章号：有当前卷时作用于卷章号区间（计划「比例锚点按卷套用」），否则作用于全书。
 * scope="book" 强制按全书。
 */
export function pacingRatioChapter(
  profile: PacingProfile | undefined,
  id: PacingRuleId,
  scope: "auto" | "book" = "auto",
): number {
  const resolved = profile ?? DEFAULT_PACING_PROFILE;
  const entry = resolved.values[id];
  if (entry.rule.unit !== "ratio") {
    throw new Error(`节奏规则 ${id} 不是比例；请用 pacingChapters。`);
  }
  const range = scope === "auto" && resolved.currentVolume
    ? resolved.currentVolume
    : { targetChapters: resolved.targetChapters };
  return ratioToChapter(entry.value, range);
}
