/**
 * 事件分档与每章上限（P1-5 噪声收敛）。
 *
 * 作者反馈（11-24）：叙事记忆「任何一件无关紧要的事件都记录」，第 1 章灌了 34 条「某某 | 情绪 | 震骇僵住」这类一次性反应。
 * 提示词已要求「只抽跨章净变化、≤8 条」，但模型不总是照做，所以代码层再收一道：
 * - transient（只影响本场的瞬时反应）不进事件表与事实台账，只留在结算证据里可审计；
 * - 每章最多 settlementEventsPerChapterMax 条（节奏档案工程参数，默认 8），超出按 plot > state > transient、
 *   再按置信度保留，丢弃的写进 warnings。
 */
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import type { NarrativeEventDraft } from "./settlement-risk-gate.js";
import type { NarrativeEventTier } from "./types.js";

const TIER_RANK: Readonly<Record<NarrativeEventTier, number>> = { plot: 0, state: 1, transient: 2 };

/** 实际分档：缺省视为 state；带故事决策标记的事件至少是 plot（死亡、身份揭晓不可能是瞬时反应）。 */
export function effectiveTier(draft: Pick<NarrativeEventDraft, "tier" | "storyDecision">): NarrativeEventTier {
  if (draft.storyDecision) return "plot";
  return draft.tier ?? "state";
}

export interface CappedDrafts {
  /** 保留的草案，保持原顺序（causedBy 可能按批内序号引用）。 */
  readonly kept: NarrativeEventDraft[];
  /** 因超出上限被舍弃的草案。 */
  readonly dropped: NarrativeEventDraft[];
}

/** 按重要性截断到每章上限。max 非法时不截断。 */
export function capSettlementDrafts(drafts: readonly NarrativeEventDraft[], max: number): CappedDrafts {
  if (!Number.isFinite(max) || max < 1 || drafts.length <= max) return { kept: [...drafts], dropped: [] };
  const ranked = drafts
    .map((draft, index) => ({ draft, index }))
    .sort((left, right) => (
      TIER_RANK[effectiveTier(left.draft)] - TIER_RANK[effectiveTier(right.draft)]
      || right.draft.confidence - left.draft.confidence
      || left.index - right.index
    ));
  const keep = new Set(ranked.slice(0, Math.floor(max)).map((item) => item.index));
  return {
    kept: drafts.filter((_, index) => keep.has(index)),
    dropped: drafts.filter((_, index) => !keep.has(index)),
  };
}

/** 写前召回排序用：plot 在前，其余不过滤。 */
export function tierSortRank(tier: string | null | undefined): number {
  return tier === "plot" ? 0 : tier === "transient" ? 2 : 1;
}

/**
 * 一组事件 id 里哪些是 plot 档（含带故事决策标记的）。供写前召回把主线节点排前面。
 * 旧库缺 tier 列或查询失败时返回空集（只影响排序，不影响召回）。
 */
export function loadPlotEventIds(storage: StorageDatabase, bookId: string, eventIds: readonly string[]): Set<string> {
  const ids = [...new Set(eventIds.filter((id) => typeof id === "string" && id.length > 0))];
  if (ids.length === 0) return new Set();
  try {
    const result = new Set<string>();
    for (let start = 0; start < ids.length; start += 400) {
      const chunk = ids.slice(start, start + 400);
      const rows = storage.sqlite.prepare<{ id: string }>(`
        SELECT id FROM narrative_event
        WHERE book_id = ? AND id IN (${chunk.map(() => "?").join(", ")})
          AND (tier = 'plot' OR story_decision IS NOT NULL)
      `).all(bookId, ...chunk);
      for (const row of rows) result.add(row.id);
    }
    return result;
  } catch {
    return new Set();
  }
}
