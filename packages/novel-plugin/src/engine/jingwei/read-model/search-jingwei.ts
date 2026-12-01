import { getStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { createBookRepository } from "../repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../repositories/section-repo.js";
import type {
  JingweiContextSource,
  JingweiOmittedEntryIndex,
  JingweiReadCategory,
  JingweiReadableItem,
  JingweiSearchResult,
  StoryJingweiEntryRecord,
  StoryJingweiSectionRecord,
} from "../types.js";
import { isJingweiReadCategory } from "./category-map.js";
import { getEntryL0, getEntrySummaryMd, toJingweiReadableItem } from "./entry-summary.js";
import { toFtsQuery, verifyMatch } from "../search/grams.js";
import { ensureBookFtsFresh, searchFtsCandidates } from "../search/fts-index.js";
import { applyReadDisclosure } from "../context/visibility-filter.js";
import { describeDefaultReadChapter, resolveDefaultReadChapter } from "../context/default-read-chapter.js";

export interface SearchJingweiInput {
  readonly bookId: string;
  readonly query: string;
  readonly entryKey?: string;
  readonly categories?: readonly string[];
  readonly chapterNumber?: number;
  readonly tokenBudget?: number;
  readonly limit?: number;
  readonly offset?: number;
  readonly storage?: StorageDatabase;
  readonly detailLevel?: "summary" | "normal" | "full" | "brief";
  /**
   * 是否纳入非 confirmed 条目（draft / needs-review）。
   * 默认 false（AI 只读已确认条目）；作者侧搜索传 true。
   */
  readonly includeUnconfirmed?: boolean;
  /** 可信书籍目录：未传 chapterNumber 时据章节索引推算「正在写的章」。 */
  readonly bookRoot?: string;
  /**
   * 作者视角：不做章节披露过滤（作者要能搜到自己写的未揭示设定）。
   * 只给作者侧 HTTP 路由用；Agent 工具链路不得传。
   */
  readonly authorView?: boolean;
}

interface RankedItem {
  readonly item: JingweiReadableItem;
  readonly score: number;
  readonly matchReason: string;
  readonly ftsScore: number;
}

/**
 * 章节披露：hidden / 已退场返回 null（剔除），传闻期返回脱敏副本（只剩标题 + 传闻文案），已揭示原样返回。
 * 传闻期条目的命中校验也只看脱敏副本，正文里的词搜不出它。
 */
function disclosedEntry(entry: StoryJingweiEntryRecord, currentChapter: number | null): StoryJingweiEntryRecord | null {
  if (currentChapter === null) return entry;
  return applyReadDisclosure([entry], currentChapter).entries[0] ?? null;
}

function visibilitySource(entry: StoryJingweiEntryRecord): JingweiContextSource {
  if (entry.visibilityRule.type === "global") return "global";
  if (entry.visibilityRule.type === "tracked") return "tracked";
  return "nested";
}

function normalizeCategories(categories: readonly string[] | undefined): Set<JingweiReadCategory> | null {
  if (!categories || categories.length === 0) return null;
  const normalized = categories.filter(isJingweiReadCategory);
  return normalized.length > 0 ? new Set(normalized) : new Set();
}

const FIELD_WEIGHT: Readonly<Record<string, number>> = {
  title: 100,
  aliases: 90,
  tags: 80,
  keywords: 75,
  summary: 70,
  content: 50,
};

function entryFields(entry: StoryJingweiEntryRecord) {
  return {
    title: entry.title,
    aliases: entry.aliases,
    tags: entry.tags,
    keywords: entry.visibilityRule.keywords ?? [],
    summary: getEntrySummaryMd(entry),
    content: entry.contentMd,
  };
}

/**
 * 搜索预算必须保留相关性顺序：预算未超出时原样返回，超出时从尾部
 * （相关性最低）开始丢弃。通用 applyTokenBudget 会按静态 priority 重排，
 * 适合 brief，但会把搜索中的精确标题命中挤到泛化 core 条目之后。
 */
function applySearchTokenBudget(
  items: readonly JingweiReadableItem[],
  tokenBudget: number,
): { items: JingweiReadableItem[]; estimatedTokens: number; droppedEntryIds: string[] } {
  const kept = [...items];
  let estimatedTokens = kept.reduce((sum, item) => sum + item.estimatedTokens, 0);
  const droppedEntryIds: string[] = [];

  if (tokenBudget < 0) {
    return { items: [], estimatedTokens: 0, droppedEntryIds: kept.map((item) => item.id) };
  }

  while (estimatedTokens > tokenBudget && kept.length > 0) {
    const removed = kept.pop();
    if (!removed) break;
    estimatedTokens -= removed.estimatedTokens;
    droppedEntryIds.push(removed.id);
  }

  return { items: kept, estimatedTokens: Math.max(0, estimatedTokens), droppedEntryIds };
}

export async function searchJingwei(input: SearchJingweiInput): Promise<JingweiSearchResult> {
  const query = input.query.trim();
  if (query.length === 0) throw new Error("Jingwei search query is empty.");

  const storage = input.storage ?? getStorageDatabase();
  const book = await createBookRepository(storage).getById(input.bookId);
  if (!book) throw new Error(`Book not found: ${input.bookId}`);

  const defaultChapter = input.chapterNumber === undefined && !input.authorView
    ? await resolveDefaultReadChapter({ storage, bookId: input.bookId, bookRoot: input.bookRoot, bookCurrentChapter: book.currentChapter })
    : undefined;
  // null = 作者视角，不做披露过滤。
  const currentChapter: number | null = input.authorView ? null : input.chapterNumber ?? defaultChapter!.chapter;
  const limit = Math.max(1, input.limit ?? 20);
  const offset = typeof input.offset === "number" && Number.isFinite(input.offset) && input.offset > 0
    ? Math.trunc(input.offset)
    : 0;
  const candidateWindow = Math.max(limit * 20, (offset + limit) * 4);

  // 1) 索引自愈（兜住绕过 repo 的直写）
  ensureBookFtsFresh(storage, input.bookId);

  const fts = toFtsQuery(query);

  // 2) FTS 候选（标题/别名命中优先，窗口覆盖 offset+limit）
  const candidates = searchFtsCandidates(storage, input.bookId, fts.expr, candidateWindow, true, input.includeUnconfirmed);

  // 3) 按 ID 批量取行（保持 AI 可见性边界；避免逐条查询）
  const repo = createStoryJingweiEntryRepository(storage);
  const entryById = await repo.listByIds(input.bookId, candidates.map((candidate) => candidate.entryId));

  const sections = await createStoryJingweiSectionRepository(storage).listEnabledForAi(input.bookId);
  const sectionById = new Map(sections.map((section) => [section.id, section]));
  const categoryFilter = normalizeCategories(input.categories);

  const detailLevel = input.detailLevel ?? "summary";

  // 4) 精确校验 + 过滤（status / participates_in_ai / lifecycle / 可见性 / 分类）
  const ranked: RankedItem[] = [];
  for (const candidate of candidates) {
    const rawEntry = entryById.get(candidate.entryId);
    if (!rawEntry) continue;
    if (input.entryKey && rawEntry.entryKey !== input.entryKey) continue;
    if (!rawEntry.participatesInAi) continue;
    if (rawEntry.lifecycle !== "active") continue;
    if (!input.includeUnconfirmed && rawEntry.status !== "confirmed") continue;
    const entry = disclosedEntry(rawEntry, currentChapter);
    if (!entry) continue;
    const section = sectionById.get(entry.sectionId);
    if (!section) continue;
    const readable = toJingweiReadableItem(entry, section, visibilitySource(entry), detailLevel);
    if (categoryFilter && !categoryFilter.has(readable.category)) continue;

    const matchedFields = verifyMatch(query, entryFields(entry));
    // FTS 命中但精确校验失败（bigram 假阳性）→ 剔除
    if (fts.expr.length > 0 && matchedFields.length === 0) continue;

    const fieldScore = matchedFields.reduce((sum, field) => sum + (FIELD_WEIGHT[field] ?? 0), 0);
    // readable.priority 已综合 priorityTier / importance / sourceBonus / section.order
    const score = fieldScore + Math.max(0, candidate.score) + readable.priority / 100;
    ranked.push({
      item: readable,
      score,
      matchReason: matchedFields.length > 0 ? `命中：${matchedFields.join("/")}` : "模糊命中",
      ftsScore: candidate.score,
    });
  }

  // 5) 兜底：FTS 无可信结果时（空 expr / 假阳性全被剔除），降级为全量 LIKE 扫描。
  // 作者侧 includeUnconfirmed 还要补扫 draft/needs-review：FTS 已命中 confirmed 时，
  // 不能因为 ranked 非空就跳过未确认条目。
  let effectiveRanked =
    ranked.length > 0
      ? ranked
      : await fallbackLikeSearch(input, storage, currentChapter, categoryFilter, sectionById, repo, Math.max(limit * 4, offset + limit), query);
  if (input.includeUnconfirmed && ranked.length > 0) {
    const extra = await fallbackLikeSearch(input, storage, currentChapter, categoryFilter, sectionById, repo, Math.max(limit * 4, offset + limit), query);
    const seen = new Set(effectiveRanked.map((item) => item.item.id));
    for (const item of extra) {
      if (!seen.has(item.item.id)) effectiveRanked.push(item);
    }
  }

  const sorted = effectiveRanked.sort(
    (a, b) => b.score - a.score || b.item.priority - a.item.priority || b.item.updatedAtMs - a.item.updatedAtMs || a.item.title.localeCompare(b.item.title),
  );
  const sliced = sorted.slice(offset, offset + limit).map((ranked) => ({ ...ranked.item, matchReason: ranked.matchReason }));
  const budgeted = input.tokenBudget !== undefined
    ? applySearchTokenBudget(sliced, input.tokenBudget)
    : {
        items: sliced,
        estimatedTokens: sliced.reduce((sum, item) => sum + item.estimatedTokens, 0),
        droppedEntryIds: [] as string[],
      };
  const droppedIdSet = new Set(budgeted.droppedEntryIds);
  const omittedEntries: JingweiOmittedEntryIndex[] = sliced
    .filter((item) => droppedIdSet.has(item.id) || droppedIdSet.has(item.entryId))
    .map((item) => {
      // 用披露后的条目取摘要：传闻期条目的原文摘要不能从 omittedEntries 漏出去。
      const raw = entryById.get(item.entryId);
      const disclosed = raw ? disclosedEntry(raw, currentChapter) : null;
      return {
        entryId: item.entryId,
        title: item.title,
        category: item.category,
        snippet: disclosed ? getEntryL0(disclosed) : item.summaryMd.slice(0, 60),
      };
    });
  const hasMore = offset + sliced.length < sorted.length;
  const nextOffset = hasMore ? offset + sliced.length : null;
  const hintParts: string[] = [];
  if (omittedEntries.length > 0) {
    hintParts.push('部分搜索结果因 tokenBudget 未展开（见 omittedEntries），可调用 jingwei.read(scope="entry", entryId="...") 读取完整正文。');
  }
  if (hasMore && nextOffset !== null) {
    hintParts.push(`共匹配 ${sorted.length} 条，传 offset=${nextOffset} 可继续翻页。`);
  }
  if (defaultChapter) hintParts.push(describeDefaultReadChapter(defaultChapter));

  return {
    ok: true,
    bookId: input.bookId,
    query: input.query,
    items: budgeted.items,
    offset,
    limit,
    totalAvailable: sorted.length,
    returnedCount: budgeted.items.length,
    hasMore,
    nextOffset,
    estimatedTokens: budgeted.estimatedTokens,
    droppedEntryIds: budgeted.droppedEntryIds,
    omittedEntries,
    ...(hintParts.length > 0 ? { nextStepHint: hintParts.join(" ") } : {}),
  };
}

/**
 * 降级路径：FTS 不可用 / 无命中时，退化为逐条 includes 扫描
 * （与 narrative-memory/fts.ts 的 LIKE fallback 一致，保证功能不因索引缺失而断）。
 */
async function fallbackLikeSearch(
  input: SearchJingweiInput,
  storage: StorageDatabase,
  currentChapter: number | null,
  categoryFilter: Set<JingweiReadCategory> | null,
  sectionById: Map<string, StoryJingweiSectionRecord>,
  repo: ReturnType<typeof createStoryJingweiEntryRepository>,
  candidateLimit: number,
  query: string,
): Promise<RankedItem[]> {
  const detailLevel = input.detailLevel ?? "summary";
  const sections = await createStoryJingweiSectionRepository(storage).listEnabledForAi(input.bookId);
  const entries = input.includeUnconfirmed
    ? (await repo.listByBook(input.bookId)).filter((entry) =>
      entry.participatesInAi && entry.lifecycle === "active" && sections.some((section) => section.id === entry.sectionId))
    : await repo.listForAi(input.bookId, sections.map((section) => section.id));
  const terms = query.split(/\s+/u).filter((part) => part.length > 0);
  if (terms.length === 0) return [];

  const ranked: RankedItem[] = [];
  for (const rawEntry of entries) {
    if (input.entryKey && rawEntry.entryKey !== input.entryKey) continue;
    const entry = disclosedEntry(rawEntry, currentChapter);
    if (!entry) continue;
    const section = sectionById.get(entry.sectionId);
    if (!section) continue;
    const readable = toJingweiReadableItem(entry, section, visibilitySource(entry), detailLevel);
    if (categoryFilter && !categoryFilter.has(readable.category)) continue;
    const matchedFields = verifyMatch(query, entryFields(entry));
    if (matchedFields.length === 0) continue;
    const fieldScore = matchedFields.reduce((sum, field) => sum + (FIELD_WEIGHT[field] ?? 0), 0);
    ranked.push({
      item: readable,
      score: fieldScore + readable.priority / 100,
      matchReason: `命中：${matchedFields.join("/")}`,
      ftsScore: 0,
    });
    if (ranked.length >= candidateLimit) break;
  }
  return ranked;
}
