import type { JingweiVisibilityRule, StoryJingweiEntryRecord, VisibilityRule } from "../types.js";

export type VisibilityRuleLike = VisibilityRule | JingweiVisibilityRule;

export interface VisibilityRuleEntry {
  visibilityRule?: VisibilityRuleLike;
  visibilityRuleJson?: string;
}

export type DisclosureState = "hidden" | "rumored" | "revealed";

export interface VisibilityDisclosureResult {
  readonly state: DisclosureState;
  readonly retired: boolean;
  readonly source: "override" | "none";
  readonly rumoredFromChapter?: number;
  readonly visibleAfterChapter?: number;
  readonly visibleUntilChapter?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function parseVisibilityRule(ruleJson: string | null | undefined): VisibilityRule {
  if (!ruleJson) return { type: "global" };

  try {
    const parsed: unknown = JSON.parse(ruleJson);
    if (!isRecord(parsed)) return { type: "global" };

    const rumoredFromChapter = readOptionalNumber(parsed.rumoredFromChapter ?? parsed.rumored_from_chapter);
    const visibleAfterChapter = readOptionalNumber(parsed.visibleAfterChapter ?? parsed.visible_after_chapter);
    const visibleUntilChapter = readOptionalNumber(parsed.visibleUntilChapter ?? parsed.visible_until_chapter);
    const group = typeof parsed.group === "string" && parsed.group.trim()
      ? parsed.group.trim()
      : undefined;
    const keywords = Array.isArray(parsed.keywords)
      ? parsed.keywords.filter((item): item is string => typeof item === "string")
      : undefined;

    if (parsed.type === "global" || parsed.type === "tracked") {
      return {
        type: parsed.type,
        ...(rumoredFromChapter === undefined ? {} : { rumoredFromChapter }),
        ...(visibleAfterChapter === undefined ? {} : { visibleAfterChapter }),
        ...(visibleUntilChapter === undefined ? {} : { visibleUntilChapter }),
        ...(group ? { group } : {}),
        ...(keywords && keywords.length > 0 ? { keywords } : {}),
      };
    }

    if (parsed.type === "nested") {
      return {
        type: "nested",
        parentIds: Array.isArray(parsed.parentIds) ? parsed.parentIds.filter((id): id is string => typeof id === "string") : [],
        ...(rumoredFromChapter === undefined ? {} : { rumoredFromChapter }),
        ...(visibleAfterChapter === undefined ? {} : { visibleAfterChapter }),
        ...(visibleUntilChapter === undefined ? {} : { visibleUntilChapter }),
        ...(group ? { group } : {}),
        ...(keywords && keywords.length > 0 ? { keywords } : {}),
      };
    }
  } catch {
    return { type: "global" };
  }

  return { type: "global" };
}

export function getVisibilityRule(entry: VisibilityRuleEntry): VisibilityRuleLike {
  return entry.visibilityRule ?? parseVisibilityRule(entry.visibilityRuleJson);
}

/**
 * 纯作者覆写口径下的章节披露三态：
 * - 无 rumoredFromChapter / visibleAfterChapter 时返回 source="none", state="revealed"（不擅自藏起未设窗口的基础设定）；
 * - 有覆写时：N < rumoredFromChapter（或无传闻章且 N < visibleAfterChapter）为 hidden；
 *   rumoredFromChapter <= N < visibleAfterChapter 为 rumored；N >= visibleAfterChapter 为 revealed；
 * - visibleUntilChapter 保持独立退场标记 retired，不混入三态。
 */
export function disclosureAtChapter(entry: VisibilityRuleEntry, currentChapter: number): VisibilityDisclosureResult {
  const rule = getVisibilityRule(entry);
  const rumoredFromChapter = readOptionalNumber(rule.rumoredFromChapter);
  const visibleAfterChapter = readOptionalNumber(rule.visibleAfterChapter);
  const visibleUntilChapter = readOptionalNumber(rule.visibleUntilChapter);
  const retired = visibleUntilChapter !== undefined && currentChapter > visibleUntilChapter;

  if (rumoredFromChapter === undefined && visibleAfterChapter === undefined) {
    return {
      state: "revealed",
      retired,
      source: "none",
      ...(visibleUntilChapter !== undefined ? { visibleUntilChapter } : {}),
    };
  }

  let state: DisclosureState;
  if (visibleAfterChapter !== undefined && currentChapter >= visibleAfterChapter) {
    state = "revealed";
  } else if (rumoredFromChapter !== undefined && currentChapter >= rumoredFromChapter) {
    state = visibleAfterChapter !== undefined ? "rumored" : "rumored";
  } else {
    state = "hidden";
  }

  return {
    state,
    retired,
    source: "override",
    ...(rumoredFromChapter !== undefined ? { rumoredFromChapter } : {}),
    ...(visibleAfterChapter !== undefined ? { visibleAfterChapter } : {}),
    ...(visibleUntilChapter !== undefined ? { visibleUntilChapter } : {}),
  };
}

export function isVisibleAtChapter(entry: VisibilityRuleEntry, currentChapter: number): boolean {
  const result = disclosureAtChapter(entry, currentChapter);
  if (result.retired) return false;
  return result.state === "revealed";
}

export function filterEntriesVisibleAtChapter<TEntry extends VisibilityRuleEntry>(entries: readonly TEntry[], currentChapter: number): TEntry[] {
  return entries.filter((entry) => isVisibleAtChapter(entry, currentChapter));
}

/** 传闻期没有作者写的一句话传闻（summaryL0）时的占位文案；与写前上下文装配同口径。 */
export const RUMORED_FALLBACK_TEXT = "（传闻阶段，细节尚未揭示）";

/** 传闻文案只取作者存的 summaryL0；绝不从正文派生（派生摘要会把正文首句带出去）。 */
export function rumoredLineOf(entry: { readonly summaryL0?: string | null }): string {
  return entry.summaryL0?.trim() || RUMORED_FALLBACK_TEXT;
}

function pickNonSecretFields(source: Record<string, unknown>): Record<string, unknown> {
  // 只留分类与章号（用于归类 / 章摘要窗口），其余结构化字段可能写着正文细节。
  const kept: Record<string, unknown> = {};
  for (const key of ["category", "chapterNumber", "chapter_number"]) {
    if (source[key] !== undefined) kept[key] = source[key];
  }
  return kept;
}

/**
 * 传闻期条目的脱敏副本：标题照旧，正文 / 摘要 / 一句话摘要统一换成「【传闻】传闻文案」，
 * 结构化字段、关联条目与出处引用一并清空。经纬读取各入口拿它代替原条目，任何详细度都只能读到传闻。
 */
export function maskRumoredEntry(entry: StoryJingweiEntryRecord): StoryJingweiEntryRecord {
  const text = `【传闻】${rumoredLineOf(entry)}`;
  return {
    ...entry,
    contentMd: text,
    summaryMd: text,
    summaryL0: text,
    fields: pickNonSecretFields(entry.fields ?? {}),
    customFields: pickNonSecretFields(entry.customFields ?? {}),
    relatedEntryIds: [],
    sourceRefs: [],
  };
}

export interface ReadDisclosureResult {
  /** 可返回的条目：已揭示的原样，传闻期的为脱敏副本；隐藏与已退场的已剔除。 */
  readonly entries: StoryJingweiEntryRecord[];
  readonly rumoredIds: ReadonlySet<string>;
  readonly withheldIds: readonly string[];
}

/** 经纬读取（brief / category / search / 旧 context）共用的章节披露过滤。 */
export function applyReadDisclosure(entries: readonly StoryJingweiEntryRecord[], currentChapter: number): ReadDisclosureResult {
  const kept: StoryJingweiEntryRecord[] = [];
  const rumoredIds = new Set<string>();
  const withheldIds: string[] = [];
  for (const entry of entries) {
    const disclosure = disclosureAtChapter(entry, currentChapter);
    if (disclosure.retired || disclosure.state === "hidden") {
      withheldIds.push(entry.id);
      continue;
    }
    if (disclosure.state === "rumored") {
      rumoredIds.add(entry.id);
      kept.push(maskRumoredEntry(entry));
      continue;
    }
    kept.push(entry);
  }
  return { entries: kept, rumoredIds, withheldIds };
}
