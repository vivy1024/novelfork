/**
 * 节奏档案纯函数：作者覆写 > 本书节奏档位 > 写作法锚点 > 规则默认。无 Node 依赖，前端组件可直接引用。
 * 伏笔约定回收章、当前卷章号区间这类「对象自身数据」由各判定处直接使用，优先于档案里的通用阈值。
 */
import { DEFAULT_WRITING_METHOD_ID } from "../writing-methods/types.js";
import { DEFAULT_CHAPTER_WORD_COUNT, ratioToChapter, wordsToChapters } from "./convert.js";
import { PACING_PRESETS, readStoredPacingPresetId, type PacingPresetSelection } from "./presets.js";
import { PACING_RULE_IDS, PACING_RULES, isPacingRuleId } from "./rules.js";
import { foldLegacyForeshadowThresholdsIntoPacing } from "./legacy-foreshadow-migration.js";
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

/**
 * 旧字段 foreshadowDebtThresholds 只在这里出现：启动迁移会把它持久折进 pacingOverrides，
 * 启动后才导入的书在解析与写回前先按同一规则在内存里折算，其余代码只认 pacingOverrides。
 */
export function normalizeLegacyPacingConfig<T extends Record<string, unknown>>(config: T): T {
  return (foldLegacyForeshadowThresholdsIntoPacing(config) as T | null) ?? config;
}

/** 解析作者覆写：只收已登记 id 且在范围内的数字。 */
function readAuthorOverrides(bookConfig: Record<string, unknown>): Partial<Record<PacingRuleId, number>> {
  const result: Partial<Record<PacingRuleId, number>> = {};
  const overrides = bookConfig.pacingOverrides;
  if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
    for (const [key, value] of Object.entries(overrides as Record<string, unknown>)) {
      if (!isPacingRuleId(key) || !inRange(key, value)) continue;
      result[key] = value;
    }
  }
  return result;
}

const CUSTOM_OVERRIDE_FIELDS = ["pacingOverrides"] as const;

/** 只搬运原始配置；包括旧档位（供自定义未覆盖的规则回落），不在切档时校验或转换数值。 */
export function capturePacingCustom(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const config = normalizeLegacyPacingConfig(raw);
  if (!CUSTOM_OVERRIDE_FIELDS.some((key) => Object.hasOwn(config, key))) return undefined;
  return Object.fromEntries([...CUSTOM_OVERRIDE_FIELDS, "pacingPreset"]
    .filter((key) => Object.hasOwn(config, key))
    .map((key) => [key, config[key]]));
}

/** 只用于判断可恢复性及还原；停用字段不进入规则解析。 */
export function readInactivePacingCustom(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const config = normalizeLegacyPacingConfig(raw);
  const inactive = config.inactivePacingCustom;
  return inactive && typeof inactive === "object" && !Array.isArray(inactive)
    ? capturePacingCustom(inactive as Record<string, unknown>)
    : undefined;
}

/** 还原至原字段并拿掉停用副本。旧覆写 API 显式修改自定义时，也先从这里取回原配置。 */
export function restoreInactivePacingCustom(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const config = normalizeLegacyPacingConfig(raw);
  const inactive = readInactivePacingCustom(config);
  if (!inactive) return undefined;
  const { pacingOverrides, pacingPreset, inactivePacingCustom, ...rest } = config;
  return { ...rest, ...inactive };
}

/** book.json 里是否留有生效的手调数值（pacingOverrides）；有就是「自定义」档。 */
export function hasAuthorPacingOverrides(bookConfig: Record<string, unknown> | null | undefined): boolean {
  return Object.keys(readAuthorOverrides(normalizeLegacyPacingConfig(bookConfig ?? {}))).length > 0;
}

/**
 * 本书当前节奏档位：留有手调数值的旧书算「自定义（保持原样）」——那些数值仍优先生效；
 * 否则取 book.json 的 pacingPreset，缺省为「标准」。
 */
export function resolvePacingPresetSelection(bookConfig: Record<string, unknown> | null | undefined): PacingPresetSelection {
  return hasAuthorPacingOverrides(bookConfig) ? "custom" : readStoredPacingPresetId(bookConfig);
}

export function resolvePacingProfile(input: ResolvePacingProfileInput): PacingProfile {
  const bookConfig = normalizeLegacyPacingConfig(input.bookConfig ?? {});
  const chapterWordCount = positiveInt(bookConfig.chapterWordCount, DEFAULT_CHAPTER_WORD_COUNT);
  const targetChapters = positiveInt(bookConfig.targetChapters, DEFAULT_TARGET_CHAPTERS);
  const writingMethodId = typeof bookConfig.writingMethodId === "string" && bookConfig.writingMethodId.trim()
    ? bookConfig.writingMethodId.trim()
    : DEFAULT_WRITING_METHOD_ID;
  const author = readAuthorOverrides(bookConfig);
  const preset = PACING_PRESETS[readStoredPacingPresetId(bookConfig)];
  const method: PacingMethodOverride | undefined = input.method;

  const values = {} as Record<PacingRuleId, PacingResolvedValue>;
  for (const id of PACING_RULE_IDS) {
    const rule = PACING_RULES[id];
    const authorValue = author[id];
    if (authorValue !== undefined) {
      values[id] = { id, value: authorValue, origin: "author", rule };
      continue;
    }
    const presetValue = preset.values[id];
    if (presetValue !== undefined && inRange(id, presetValue)) {
      values[id] = { id, value: presetValue, origin: "preset", rule, presetId: preset.id };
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
    pacingPreset: Object.keys(author).length > 0 ? "custom" : preset.id,
    hasInactiveCustomPacing: readInactivePacingCustom(bookConfig) !== undefined,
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
