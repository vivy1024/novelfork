/**
 * 本章到期伏笔：预定回收区间（fields.targetRange / 旧 targetChapter）覆盖或临近本章、且尚未回收的经纬伏笔。
 * write.preflight 的「本章到期伏笔」段、pipeline.write 的 hook_debt 与 hooks 通道共用这一份筛选口径。
 */

import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { disclosureAtChapter, rumoredLineOf } from "../jingwei/context/visibility-filter.js";
import { loadForeshadowEntries, loadForeshadowStates, type ForeshadowPhase } from "../narrative-taxonomy/foreshadow-states.js";
import { pacingChapters } from "../pacing-profile/profile.js";
import type { PacingProfile } from "../pacing-profile/types.js";
import {
  formatChapterRange,
  HOOK_IMPORTANCE_RANK,
  parseForeshadowLedgerFields,
  resolveHookImportance,
  targetRangeStatus,
  type ChapterRange,
  type HookImportance,
} from "./foreshadow-ledger.js";

export const DUE_FORESHADOW_SECTION_TITLE = "本章到期伏笔";

export interface DueForeshadowOptions {
  /** 最多列几条；缺省按节奏档案 dueForeshadowLimit。 */
  readonly limit?: number;
  /**
   * 本书节奏档案；缺省用规则默认。决定条数上限（dueForeshadowLimit）与「即将到期」提前量
   * （foreshadowDueWindowWords 换算章数：区间起点在本章之后这么多章内也算即将到期，给写手留出铺垫空间）。
   */
  readonly profile?: PacingProfile;
}

/** 「即将到期」提前量（章）：按节奏档案 foreshadowDueWindowWords 换算。 */
export function dueApproachWindowChapters(profile?: PacingProfile): number {
  return pacingChapters(profile, "foreshadowDueWindowWords");
}

export interface DueForeshadowInput {
  readonly entryId: string;
  readonly title: string;
  readonly phase: ForeshadowPhase;
  readonly fields: Record<string, unknown>;
  readonly seedText?: string;
  /** 本章的披露状态：hidden 只给标题与推进提示；rumored 只给传闻文案；缺省 = 已揭示。 */
  readonly disclosure?: DueForeshadowDisclosure;
}

export type DueForeshadowDisclosure = "hidden" | "rumored" | "revealed";

export interface DueForeshadow {
  readonly entryId: string;
  readonly title: string;
  readonly range: ChapterRange;
  readonly status: "approaching" | "in-range" | "overdue";
  readonly overdueBy: number;
  readonly importance: HookImportance;
  readonly triggerCondition?: string;
  readonly payoffConstraint?: string;
  readonly seedText?: string;
  /** 未揭示 / 传闻期：triggerCondition、payoffConstraint 已去掉，seedText 只可能是传闻文案。 */
  readonly disclosure?: Exclude<DueForeshadowDisclosure, "revealed">;
}

/**
 * 纯函数：未回收、有预定回收区间、本章在区间内 / 已过 / 起点在提前量内（节奏档案 foreshadowDueWindowWords 换算）。
 * 排序：截止章升序 → 分量 → 标题。
 */
export function selectDueForeshadows(
  entries: readonly DueForeshadowInput[],
  currentChapter: number,
  options: DueForeshadowOptions = {},
): DueForeshadow[] {
  const limit = Math.max(0, options.limit ?? pacingChapters(options.profile, "dueForeshadowLimit"));
  const approachWindow = dueApproachWindowChapters(options.profile);
  return entries
    .flatMap((entry): DueForeshadow[] => {
      if (entry.phase === "paid_off" || entry.phase === "abandoned") return [];
      const ledger = parseForeshadowLedgerFields(entry.fields);
      if (!ledger.targetRange) return [];
      const { status, overdueBy } = targetRangeStatus(ledger.targetRange, currentChapter, approachWindow);
      if (status !== "approaching" && status !== "in-range" && status !== "overdue") return [];
      if (entry.disclosure === "hidden" || entry.disclosure === "rumored") {
        // 未揭示 / 传闻期：回收要求、触发条件都可能写着设定细节，一律不带；传闻期只留传闻文案。
        return [{
          entryId: entry.entryId,
          title: entry.title,
          range: ledger.targetRange,
          status,
          overdueBy,
          importance: resolveHookImportance(ledger),
          disclosure: entry.disclosure,
          ...(entry.disclosure === "rumored" && entry.seedText ? { seedText: entry.seedText } : {}),
        }];
      }
      return [{
        entryId: entry.entryId,
        title: entry.title,
        range: ledger.targetRange,
        status,
        overdueBy,
        importance: resolveHookImportance(ledger),
        ...(ledger.triggerCondition ? { triggerCondition: ledger.triggerCondition } : {}),
        ...(ledger.payoffConstraint ? { payoffConstraint: ledger.payoffConstraint } : {}),
        ...(entry.seedText ? { seedText: entry.seedText } : {}),
      }];
    })
    .sort((a, b) => a.range.to - b.range.to
      || HOOK_IMPORTANCE_RANK[b.importance] - HOOK_IMPORTANCE_RANK[a.importance]
      || a.title.localeCompare(b.title))
    .slice(0, limit);
}

/**
 * 读库：经纬伏笔条目 + 派生阶段（只看本章之前的事件）。读不到返回空。
 * 按本章披露状态处理：已退场不列入；hidden 只给标题与到期提示；rumored 只给标题与传闻文案（summaryL0），不读正文。
 */
export function loadDueForeshadows(
  storage: StorageDatabase,
  bookId: string,
  currentChapter: number,
  options: DueForeshadowOptions = {},
): DueForeshadow[] {
  try {
    const entries = loadForeshadowEntries(storage, bookId);
    if (entries.length === 0) return [];
    const phaseById = new Map(loadForeshadowStates(storage, bookId, { beforeChapter: currentChapter }).map((state) => [state.entryId, state]));
    const rowById = loadDisclosureRowsById(storage, bookId, entries.map((entry) => entry.id));
    return selectDueForeshadows(entries.flatMap((entry): DueForeshadowInput[] => {
      const state = phaseById.get(entry.id);
      if (!state) return [];
      const row = rowById.get(entry.id);
      const disclosure = disclosureAtChapter({ visibilityRuleJson: row?.visibilityRuleJson ?? undefined }, currentChapter);
      if (disclosure.retired) return [];
      if (disclosure.state === "hidden") {
        return [{ entryId: entry.id, title: state.label, phase: state.phase, fields: entry.fields, disclosure: "hidden" }];
      }
      if (disclosure.state === "rumored") {
        return [{ entryId: entry.id, title: state.label, phase: state.phase, fields: entry.fields, disclosure: "rumored", seedText: rumoredLineOf({ summaryL0: row?.summaryL0 }) }];
      }
      const seed = (row?.content ?? "").replace(/\s+/gu, " ").trim().slice(0, 120);
      return [{ entryId: entry.id, title: state.label, phase: state.phase, fields: entry.fields, ...(seed ? { seedText: seed } : {}) }];
    }), currentChapter, options);
  } catch {
    return [];
  }
}

interface DisclosureRow {
  readonly id: string;
  readonly content: string | null;
  readonly summaryL0: string | null;
  readonly visibilityRuleJson: string | null;
}

function loadDisclosureRowsById(storage: StorageDatabase, bookId: string, ids: readonly string[]): Map<string, DisclosureRow> {
  if (ids.length === 0) return new Map();
  const rows = storage.sqlite.prepare<DisclosureRow>(`
    SELECT id, content_md AS content, summary_l0 AS summaryL0, visibility_rule_json AS visibilityRuleJson
    FROM story_jingwei_entry WHERE book_id = ? AND deleted_at IS NULL
  `).all(bookId);
  const wanted = new Set(ids);
  return new Map(rows.filter((row) => wanted.has(row.id)).map((row) => [row.id, row]));
}

export function dueForeshadowStatusText(hook: DueForeshadow): string {
  const range = formatChapterRange(hook.range);
  if (hook.status === "overdue") return `预定${range}回收，已超出 ${hook.overdueBy} 章`;
  if (hook.status === "in-range") return `预定${range}回收，本章在区间内`;
  return `预定${range}回收，即将到期`;
}

/** 单条到期伏笔的一行说明（不含标题）。 */
export function describeDueForeshadow(hook: DueForeshadow): string {
  if (hook.disclosure === "hidden") {
    return `${dueForeshadowStatusText(hook)}；本章需推进或回收，但设定尚未对读者揭示：只按标题安排铺垫或推进，不要自行编写或泄露细节，具体回收方式先问作者`;
  }
  if (hook.disclosure === "rumored") {
    return [
      dueForeshadowStatusText(hook),
      "本章需推进或回收，设定仍在传闻期：只能以传闻口吻写，不要写出未揭示的细节",
      hook.seedText ? `传闻：${hook.seedText}` : "",
    ].filter(Boolean).join("；");
  }
  return [
    dueForeshadowStatusText(hook),
    hook.payoffConstraint ? `回收要求：${hook.payoffConstraint}` : "",
    hook.triggerCondition ? `触发条件：${hook.triggerCondition}` : "",
    !hook.payoffConstraint && !hook.triggerCondition && hook.seedText ? `原文承诺：${hook.seedText}` : "",
  ].filter(Boolean).join("；");
}

/** write.preflight 召回文本里的「本章到期伏笔」段；没有到期伏笔返回空串。 */
export function renderDueForeshadowSection(hooks: readonly DueForeshadow[]): string {
  if (hooks.length === 0) return "";
  return [
    `【${DUE_FORESHADOW_SECTION_TITLE}】这些伏笔的预定回收区间已到本章附近：本章安排回收或明确推进；确实要推迟，先跟作者说明。`,
    ...hooks.map((hook) => `- 「${hook.title}」${describeDueForeshadow(hook)}`),
  ].join("\n");
}
