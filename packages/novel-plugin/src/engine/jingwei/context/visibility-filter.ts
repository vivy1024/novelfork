import type { JingweiVisibilityRule, VisibilityRule } from "../types.js";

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
