/**
 * 剧情线状态卡 —— 叙事记忆宏观层轻量版。
 *
 * 长篇写作的大局观问题：写第 200 章时，Agent 眼里只有零散事实，
 * 不知道每条剧情线（角色/势力/地点/道具）现在停在哪。
 * 本模块从当前章有效的叙事事实中，按主体聚合成一句话状态的汇总卡，
 * 随写前上下文一起注入。纯确定性实现，不调用模型。
 */
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { factReplayNote } from "./facts.js";
import { narrativeFactSlotKey } from "./slot-key.js";
import { factReplayFilter } from "./storage.js";

export interface StorylineStateCardInput {
  readonly bookId: string;
  /** 视角章号；事实按有效区间过滤，缺省查全书。 */
  readonly chapterNumber?: number;
  readonly staleChapters?: readonly number[];
  /** 最多展示的主体数（默认 8）。 */
  readonly maxSubjects?: number;
  /** 每个主体最多展示的事实条数（默认 3）。 */
  readonly maxFactsPerSubject?: number;
}

interface FactRow {
  id: string;
  bookId: string;
  category: string;
  subject: string;
  predicate: string;
  object: string;
  confidence: number;
  rawSourceChapter: number | null;
  validFromChapter: number | null;
  sourceChapter: number | null;
  validUntilChapter: number | null;
  updatedAt: string;
  /** 来源事件是主线节点（plot 档 / 故事决策）时为 1。 */
  isPlot?: number;
}

const DEFAULT_MAX_SUBJECTS = 8;
const DEFAULT_MAX_FACTS_PER_SUBJECT = 3;

function formatFact(fact: FactRow, staleChapters: readonly number[]): string {
  const note = factReplayNote(fact, staleChapters);
  if (note) return `${fact.predicate}${fact.object}（${note}）`;
  const span = fact.validUntilChapter !== null
    ? `第${fact.sourceChapter ?? "?"}章起，第${fact.validUntilChapter}章止`
    : fact.sourceChapter !== null
      ? `第${fact.sourceChapter}章起`
      : "";
  const relation = fact.predicate ? `${fact.predicate}${fact.object}` : fact.object;
  return span ? `${relation}（${span}）` : relation;
}

/** 主体排序权重：带主线节点的主体优先，其次事实越多、最近更新越新的排前面。 */
function subjectScore(facts: readonly FactRow[], now: number): number {
  const latest = facts.reduce((max, fact) => Math.max(max, Date.parse(fact.updatedAt) || 0), 0);
  const recency = latest > 0 ? (now - latest) / 86_400_000 : 0;
  const plot = facts.some((fact) => fact.isPlot === 1) ? 10_000 : 0;
  return plot + facts.length * 100 - recency;
}

function tableExists(storage: StorageDatabase, name: string): boolean {
  try {
    return Boolean(storage.sqlite.prepare<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  } catch {
    return false;
  }
}

function eventHasTierColumns(storage: StorageDatabase): boolean {
  try {
    const columns = storage.sqlite.prepare<{ name: string }>("PRAGMA table_info(narrative_event)").all().map((row) => row.name);
    return columns.includes("tier") && columns.includes("story_decision");
  } catch {
    return false;
  }
}

function compareSlotHeadCandidate(a: FactRow, b: FactRow): number {
  const aStart = a.validFromChapter ?? a.rawSourceChapter ?? -1;
  const bStart = b.validFromChapter ?? b.rawSourceChapter ?? -1;
  if (aStart !== bStart) return bStart - aStart;
  const aClosed = a.validUntilChapter === null ? 0 : 1;
  const bClosed = b.validUntilChapter === null ? 0 : 1;
  if (aClosed !== bClosed) return aClosed - bClosed;
  if (a.confidence !== b.confidence) return b.confidence - a.confidence;
  const updatedCmp = b.updatedAt.localeCompare(a.updatedAt);
  if (updatedCmp !== 0) return updatedCmp;
  return a.id.localeCompare(b.id);
}

export function buildStorylineStateCard(
  storage: StorageDatabase,
  input: StorylineStateCardInput,
): string {
  const chapterNumber = input.chapterNumber;
  if (chapterNumber === 0) return "";
  const replay = factReplayFilter(chapterNumber, input.staleChapters, { exclusiveEnd: true });
  const maxSubjects = Math.max(1, input.maxSubjects ?? DEFAULT_MAX_SUBJECTS);
  const maxFacts = Math.max(1, input.maxFactsPerSubject ?? DEFAULT_MAX_FACTS_PER_SUBJECT);

  // 主线节点（plot 档事件派生的事实）排前面：只排序，不过滤 state 档。旧库没有分档列时按原口径。
  const withTier = eventHasTierColumns(storage);
  const plotExpr = withTier
    ? `CASE WHEN f.source_type = 'event' AND EXISTS (
        SELECT 1 FROM narrative_event e
        WHERE e.book_id = f.book_id AND e.id = f.source_id AND (e.tier = 'plot' OR e.story_decision IS NOT NULL)
      ) THEN 1 ELSE 0 END`
    : "0";
  const hasEventTable = tableExists(storage, "narrative_event");
  const hasTrashTable = tableExists(storage, "narrative_event_trash");
  const eventClauses: string[] = [];
  if (hasEventTable) {
    eventClauses.push(`(f.source_type != 'event' OR f.source_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM narrative_event e WHERE e.book_id = f.book_id AND e.id = f.source_id AND e.status != 'applied'
    ))`);
  }
  if (hasTrashTable) {
    eventClauses.push(`(f.source_type != 'event' OR f.source_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM narrative_event_trash t WHERE t.book_id = f.book_id AND t.id = f.source_id
    ))`);
  }
  const extraWhere = eventClauses.length > 0 ? ` AND ${eventClauses.join(" AND ")}` : "";

  const rows = storage.sqlite.prepare(`
    SELECT f.id, f.book_id AS bookId, f.category, f.subject, f.predicate, f.object,
      f.confidence, f.source_chapter AS rawSourceChapter, f.valid_from_chapter AS validFromChapter,
      COALESCE(f.source_chapter, f.valid_from_chapter) AS sourceChapter,
      f.valid_until_chapter AS validUntilChapter, f.updated_at AS updatedAt, ${plotExpr} AS isPlot
    FROM narrative_fact f
    WHERE f.book_id = ? AND ${replay.sql}${extraWhere}
      AND f.subject <> ''
      AND f.object <> ''
  `).all(input.bookId, ...replay.params) as FactRow[];

  if (rows.length === 0) return "";

  // 按状态槽折叠：同一属性（含同义谓词与跨 canon/dynamic 层）只取当前章视角下的唯一槽位头，杜绝旧状态并列或反超。
  const slotHeads = new Map<string, FactRow>();
  for (const row of rows) {
    const slot = narrativeFactSlotKey(row);
    const current = slotHeads.get(slot);
    if (!current || compareSlotHeadCandidate(row, current) < 0) {
      slotHeads.set(slot, row);
    }
  }

  const stale = (input.staleChapters ?? []).filter((n) => chapterNumber === undefined || n <= chapterNumber);
  const orderedHeads = [...slotHeads.values()].sort(
    (a, b) => (b.isPlot ?? 0) - (a.isPlot ?? 0) || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
  );

  const bySubject = new Map<string, FactRow[]>();
  for (const row of orderedHeads) {
    const subject = row.subject.trim();
    if (!subject) continue;
    const bucket = bySubject.get(subject) ?? [];
    if (bucket.length < maxFacts) bucket.push(row);
    bySubject.set(subject, bucket);
  }

  const now = Date.now();
  const subjects = [...bySubject.entries()]
    .sort((left, right) => subjectScore(right[1], now) - subjectScore(left[1], now))
    .slice(0, maxSubjects)
    .map(([subject, facts]) => {
      const lines = facts
        .map((fact) => formatFact(fact, stale))
        .filter((text) => text.trim().length > 0)
        .join("；");
      return lines ? `- ${subject}：${lines}` : null;
    })
    .filter((line): line is string => line !== null);

  if (subjects.length === 0) return "";
  const header = chapterNumber !== undefined
    ? `【剧情线当前状态 · 第${chapterNumber}章视角】`
    : "【剧情线当前状态】";
  return `${header}\n${subjects.join("\n")}`;
}
