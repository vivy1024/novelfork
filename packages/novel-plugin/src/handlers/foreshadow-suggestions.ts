/**
 * 章后结算里的伏笔「建议」分流（只读，不写库）。
 *
 * 产品决策（作者原话）：「故事性我觉得还是得让作者决定，所以伏笔得让作者埋，agent 可以给出建议，询问」。
 * 因此结算从正文里抽到的
 * - 新埋伏笔（hook_planted，且本书还没登记这条伏笔），以及
 * - 伏笔回收（hook_resolved），
 * 都不再直接入库生效，也不丢弃，而是作为「伏笔建议」随本次结算结果返回；叙述者用 AskUserQuestion
 * 问作者要不要登记 / 是否算回收，作者确认后再用伏笔工具登记。
 * 已登记伏笔的 hook_planted（作者先登记、后写正文）与 hook_progressed / hook_triggered 是事实记录，照常生效。
 *
 * 不建待审队列、不建新表：建议只随本次结果返回（最多随结算证据 artifact 的 JSON 留档给面板看）。
 *
 * 作者删掉过的同名伏笔视为「作者已决定不要」：既不再建议，也不再记事件。
 */

import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { getJingweiCategoryAliases, sqlInPlaceholders } from "../engine/jingwei/category-compat.js";
import { generateEntryKey, normalizeText } from "../engine/jingwei/entry-identity.js";
import { resolveEntity, stripParentheticalSuffix, type EntityDictionary } from "../engine/narrative-memory/entity-dictionary.js";
import type { ForeshadowSuggestion, NarrativeEventDraft, StoryDecisionNotice } from "../engine/narrative-memory/settlement-risk-gate.js";

interface ForeshadowRow {
  id: string;
  title: string;
  entryKey: string | null;
  deletedAt: number | null;
}

function loadAllForeshadowRows(storage: StorageDatabase, bookId: string): ForeshadowRow[] {
  const categories = getJingweiCategoryAliases("foreshadowing");
  const table = storage.sqlite.prepare<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'story_jingwei_entry'",
  ).get();
  if (!table) return [];
  try {
    return storage.sqlite.prepare<ForeshadowRow>(`
      SELECT id, title, entry_key AS entryKey, deleted_at AS deletedAt
      FROM story_jingwei_entry
      WHERE book_id = ? AND category IN (${sqlInPlaceholders(categories)})
    `).all(bookId, ...categories);
  } catch {
    // 旧库没有 entry_key 列时退回只按标题去重
    return storage.sqlite.prepare<Omit<ForeshadowRow, "entryKey">>(`
      SELECT id, title, deleted_at AS deletedAt
      FROM story_jingwei_entry
      WHERE book_id = ? AND category IN (${sqlInPlaceholders(categories)})
    `).all(bookId, ...categories).map((row) => ({ ...row, entryKey: null }));
  }
}

function identityKeys(title: string): string[] {
  const trimmed = title.trim();
  const stripped = stripParentheticalSuffix(trimmed);
  return [...new Set([
    generateEntryKey("foreshadowing", trimmed),
    generateEntryKey("foreshadowing", stripped),
    `title:${normalizeText(trimmed)}`,
    `title:${normalizeText(stripped)}`,
  ])];
}

type ForeshadowMatch =
  | { readonly kind: "live"; readonly entryId: string }
  | { readonly kind: "deleted" }
  | { readonly kind: "none" };

export interface ForeshadowSuggestionSplit {
  /** 照常进入结算流程的草案（事实性记录）。 */
  readonly kept: NarrativeEventDraft[];
  /** 交给作者决定的伏笔建议（不入库）。 */
  readonly suggestions: ForeshadowSuggestion[];
  /** 与作者删掉过的伏笔同名、被静默略过的新埋草案。 */
  readonly skippedDeleted: NarrativeEventDraft[];
}

/**
 * 把本次抽取的草案拆成「照常生效」与「交作者决定的伏笔建议」。
 * 只读：不写经纬、不写事件。
 */
export function splitForeshadowSuggestions(
  storage: StorageDatabase,
  bookId: string,
  chapterNumber: number,
  drafts: readonly NarrativeEventDraft[],
  dictionary?: EntityDictionary,
): ForeshadowSuggestionSplit {
  if (!drafts.some((draft) => draft.eventType === "hook_planted" || draft.eventType === "hook_resolved")) {
    return { kept: [...drafts], suggestions: [], skippedDeleted: [] };
  }
  const rows = loadAllForeshadowRows(storage, bookId);
  const liveIds = new Set(rows.filter((row) => row.deletedAt === null).map((row) => row.id));
  const liveKeys = new Map<string, string>();
  const deletedKeys = new Set<string>();
  for (const row of rows) {
    const keys = [...(row.entryKey ? [row.entryKey] : []), ...identityKeys(row.title)];
    for (const key of keys) {
      if (row.deletedAt === null) liveKeys.set(key, row.id);
      else deletedKeys.add(key);
    }
  }

  const match = (draft: NarrativeEventDraft): ForeshadowMatch => {
    if (draft.subjectEntryId && liveIds.has(draft.subjectEntryId)) return { kind: "live", entryId: draft.subjectEntryId };
    const hit = resolveEntity(dictionary, draft.subject);
    if (hit && liveIds.has(hit.entry.entryId)) return { kind: "live", entryId: hit.entry.entryId };
    const keys = identityKeys(draft.subject);
    for (const key of keys) {
      const id = liveKeys.get(key);
      if (id) return { kind: "live", entryId: id };
    }
    if (keys.some((key) => deletedKeys.has(key))) return { kind: "deleted" };
    return { kind: "none" };
  };

  const kept: NarrativeEventDraft[] = [];
  const suggestions: ForeshadowSuggestion[] = [];
  const skippedDeleted: NarrativeEventDraft[] = [];
  const seen = new Set<string>();
  for (const draft of drafts) {
    if (draft.eventType !== "hook_planted" && draft.eventType !== "hook_resolved") {
      kept.push(draft);
      continue;
    }
    const found = match(draft);
    if (draft.eventType === "hook_planted") {
      // 作者已登记的伏笔：正文里埋下它是事实记录，照常生效。
      if (found.kind === "live") {
        kept.push(draft);
        continue;
      }
      if (found.kind === "deleted") {
        skippedDeleted.push(draft);
        continue;
      }
    }
    const name = draft.subject.trim().slice(0, 200);
    const kind = draft.eventType === "hook_planted" ? "plant" as const : "payoff" as const;
    const dedupeKey = `${kind}:${normalizeText(name)}`;
    if (!name || seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const description = draft.object.trim().slice(0, 400);
    suggestions.push({
      kind,
      name,
      chapterNumber,
      evidenceText: draft.evidenceText.trim().slice(0, 400),
      ...(description ? { description } : {}),
      ...(found.kind === "live" ? { entryId: found.entryId } : {}),
    });
  }
  return { kept, suggestions, skippedDeleted };
}

/**
 * 给叙述者的一句话：本章有哪些伏笔要作者决定。没有建议时返回空串。
 * 面向模型的工具结果文案（不是工具说明），由 memory.settle / chapter.commit 的 summary 共用。
 */
export function formatForeshadowSuggestionPrompt(
  suggestions: readonly ForeshadowSuggestion[] | undefined,
  options: { readonly convergence?: boolean } = {},
): string {
  if (!suggestions || suggestions.length === 0) return "";
  const plants = suggestions.filter((item) => item.kind === "plant");
  const payoffs = suggestions.filter((item) => item.kind === "payoff");
  const names = (items: readonly ForeshadowSuggestion[]) => items.slice(0, 6).map((item) => `「${item.name}」`).join("、") + (items.length > 6 ? " 等" : "");
  const parts: string[] = [];
  if (plants.length > 0) {
    parts.push(`本章疑似埋下 ${plants.length} 条新伏笔：${names(plants)}${options.convergence ? "（本书已进入收敛期，新开坑请与作者确认是否本书内回收）" : ""}`);
  }
  if (payoffs.length > 0) {
    parts.push(`疑似回收 ${payoffs.length} 条伏笔：${names(payoffs)}`);
  }
  return `${parts.join("；")}。伏笔的埋设与回收由作者决定，尚未登记：请用 AskUserQuestion 问作者是否登记（可多选），作者确认后再用 hooks.manage（plant / payoff）登记；作者说不要的用 memory.events（action=reject_suggestion, title=伏笔名）记下，之后不再提。`;
}

const STORY_DECISION_LABEL: Readonly<Record<StoryDecisionNotice["kind"], string>> = {
  "turning-point": "主线转折",
  death: "人物死亡",
  "identity-reveal": "身份揭晓",
  "allegiance-flip": "阵营反转",
};

/**
 * 给叙述者的一句话：本章有哪些故事走向变化要跟作者确认。没有时返回空串。
 * 事件已作为事实生效（正文已写出），这里只提醒询问，不阻断；作者否决的用 memory.events(action=reject_suggestion) 记下。
 */
export function formatStoryDecisionNoticePrompt(notices: readonly StoryDecisionNotice[] | undefined): string {
  if (!notices || notices.length === 0) return "";
  const listed = notices.slice(0, 3).map((item) => `${STORY_DECISION_LABEL[item.kind]}「${item.summary}」`).join("、");
  return `本章出现 ${notices.length} 处故事走向变化：${listed}${notices.length > 3 ? " 等" : ""}。`
    + "已按正文记入记忆；请用 AskUserQuestion 跟作者确认是否是想要的走向，作者否定时按作者意见改写，或用 memory.events（action=reject_suggestion, kind=story-decision, title=人物名）记录否决。";
}
