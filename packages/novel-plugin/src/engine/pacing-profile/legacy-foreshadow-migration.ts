/**
 * 旧字段 book.json `foreshadowDebtThresholds`（按章）一次性折进 `pacingOverrides`（按字）。
 *
 * 规则与旧读取路径一致：
 * - 只有整组合法（两项都是 1～1000 的整数且留意线小于逾期线）才折算；不合法的旧值本来就被整组忽略，迁移时直接拿掉。
 * - 按本书每章字数换算成字数；超出节奏规则范围的一半不写。
 * - 作者已经在 `pacingOverrides` 里设过同一条规则时以作者的新设置为准，不覆盖。
 * - 停用的自定义副本 `inactivePacingCustom` 里的旧字段按同样规则折算，恢复自定义时拿到的是新字段。
 *
 * 纯函数：不改入参；没有旧字段时返回 null，调用方据此跳过写盘。
 */

import { DEFAULT_CHAPTER_WORD_COUNT } from "./convert.js";
import { PACING_RULES } from "./rules.js";
import type { PacingRuleId } from "./types.js";

const LEGACY_FIELD = "foreshadowDebtThresholds";
/** 与书籍设置的伏笔阈值校验同口径（foreshadow-debts.ts 的 FORESHADOW_THRESHOLD_MAX_CHAPTERS）；这里不引用它，避免节奏档案与伏笔模块循环导入。 */
const MAX_LEGACY_CHAPTERS = 1000;

function chapterCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_LEGACY_CHAPTERS;
}

/** 整组合法才折算：两项都是合法章数且留意线小于逾期线。 */
function validLegacy(value: unknown): { watchChapters: number; overdueChapters: number } | null {
  if (!isRecord(value)) return null;
  const { watchChapters, overdueChapters } = value;
  return chapterCount(watchChapters) && chapterCount(overdueChapters) && watchChapters < overdueChapters
    ? { watchChapters, overdueChapters }
    : null;
}

function chapterWords(config: Record<string, unknown>): number {
  const value = config.chapterWordCount;
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : DEFAULT_CHAPTER_WORD_COUNT;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function inRange(id: PacingRuleId, value: number): boolean {
  const rule = PACING_RULES[id];
  return value >= rule.min && value <= rule.max;
}

function foldOne(target: Record<string, unknown>, chapterWordCount: number): Record<string, unknown> {
  const { [LEGACY_FIELD]: legacy, ...rest } = target;
  const legacyValue = validLegacy(legacy);
  if (!legacyValue) return rest;
  const overrides: Record<string, unknown> = isRecord(rest.pacingOverrides) ? { ...rest.pacingOverrides } : {};
  const pairs: ReadonlyArray<readonly [PacingRuleId, number]> = [
    ["foreshadowWatchWords", legacyValue.watchChapters * chapterWordCount],
    ["foreshadowOverdueWords", legacyValue.overdueChapters * chapterWordCount],
  ];
  for (const [id, words] of pairs) {
    if (Object.hasOwn(overrides, id) || !inRange(id, words)) continue;
    overrides[id] = words;
  }
  return Object.keys(overrides).length > 0 ? { ...rest, pacingOverrides: overrides } : rest;
}

/** 有旧字段时返回折算后的新配置，否则返回 null。 */
export function foldLegacyForeshadowThresholdsIntoPacing(config: Record<string, unknown>): Record<string, unknown> | null {
  const inactive = config.inactivePacingCustom;
  const hasTop = Object.hasOwn(config, LEGACY_FIELD);
  const hasInactive = isRecord(inactive) && Object.hasOwn(inactive, LEGACY_FIELD);
  if (!hasTop && !hasInactive) return null;
  const words = chapterWords(config);
  let next = hasTop ? foldOne(config, words) : { ...config };
  if (hasInactive) next = { ...next, inactivePacingCustom: foldOne(inactive as Record<string, unknown>, words) };
  return next;
}
