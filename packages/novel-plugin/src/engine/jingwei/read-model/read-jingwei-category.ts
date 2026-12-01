import { getStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { createBookRepository } from "../repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../repositories/section-repo.js";
import type {
  JingweiContextSource,
  JingweiDetailLevel,
  JingweiOmittedEntryIndex,
  JingweiReadCategory,
  JingweiReadCategoryResult,
  StoryJingweiEntryRecord,
} from "../types.js";
import { isJingweiReadCategory, resolveCategory, JINGWEI_READ_CATEGORIES } from "./category-map.js";
import { getEntryL0, toJingweiReadableItem } from "./entry-summary.js";
import { applyTokenBudget, paginateItems } from "./token-budget.js";
import { applyReadDisclosure } from "../context/visibility-filter.js";
import { describeDefaultReadChapter, resolveDefaultReadChapter } from "../context/default-read-chapter.js";

export interface ReadJingweiCategoryInput {
  readonly bookId: string;
  readonly category: JingweiReadCategory | string;
  readonly chapterNumber?: number;
  readonly sceneText?: string;
  readonly page?: number;
  readonly limit?: number;
  readonly tokenBudget?: number;
  readonly detailLevel?: JingweiDetailLevel;
  readonly storage?: StorageDatabase;
  /** 可信书籍目录：未传 chapterNumber 时据章节索引推算「正在写的章」。 */
  readonly bookRoot?: string;
}

function visibilitySource(entry: StoryJingweiEntryRecord): JingweiContextSource {
  if (entry.visibilityRule.type === "global") return "global";
  if (entry.visibilityRule.type === "tracked") return "tracked";
  return "nested";
}

function normalize(text: string | undefined): string {
  return (text ?? "").trim().toLowerCase();
}

function matchBoost(entry: StoryJingweiEntryRecord, sceneText: string): number {
  const haystack = normalize(sceneText);
  if (haystack.length === 0) return 0;
  const needles = [entry.title, ...entry.aliases, ...(entry.visibilityRule.keywords ?? []), ...entry.tags].map(normalize).filter(Boolean);
  return needles.some((needle) => haystack.includes(needle)) ? 5_000 : 0;
}

export async function readJingweiCategory(input: ReadJingweiCategoryInput): Promise<JingweiReadCategoryResult> {
  const category = isJingweiReadCategory(input.category) ? resolveCategory(input.category as string) : null;
  if (!category) {
    throw new Error(`Invalid Jingwei category: ${input.category}. Valid categories: ${JINGWEI_READ_CATEGORIES.join(", ")}. Aliases like "arc", "outline", "worldview" are also accepted.`);
  }

  const storage = input.storage ?? getStorageDatabase();
  const book = await createBookRepository(storage).getById(input.bookId);
  if (!book) throw new Error(`Book not found: ${input.bookId}`);

  const defaultChapter = input.chapterNumber === undefined
    ? await resolveDefaultReadChapter({ storage, bookId: input.bookId, bookRoot: input.bookRoot, bookCurrentChapter: book.currentChapter })
    : undefined;
  const currentChapter = input.chapterNumber ?? defaultChapter!.chapter;
  const sections = await createStoryJingweiSectionRepository(storage).listEnabledForAi(input.bookId);
  const sectionById = new Map(sections.map((section) => [section.id, section]));
  const repo = createStoryJingweiEntryRepository(storage);

  // 分类过滤下推到 SQL（避免全量载入后内存过滤）
  // 章节披露：hidden / 已退场剔除，传闻期只给标题 + 传闻文案（脱敏副本）。
  const allEntries = applyReadDisclosure(
    await repo.listForAi(input.bookId, sections.map((section) => section.id), { category }),
    currentChapter,
  ).entries;
  const detailLevel = input.detailLevel ?? "summary";
  const sceneText = input.sceneText ?? "";

  const entryById = new Map(allEntries.map((entry) => [entry.id, entry]));
  const allItems = allEntries.map((entry) => {
    const section = sectionById.get(entry.sectionId);
    if (!section) return null;
    return toJingweiReadableItem(entry, section, visibilitySource(entry), detailLevel);
  }).filter((item): item is NonNullable<typeof item> => item !== null)
    .filter((item) => item.category === category)
    .sort((a, b) => matchBoost(entryById.get(b.entryId)!, sceneText) - matchBoost(entryById.get(a.entryId)!, sceneText) || b.priority - a.priority || b.updatedAtMs - a.updatedAtMs || a.title.localeCompare(b.title));

  // 先分页、后预算：不传预算时完整返回当页；传预算被裁掉的条目提供 L3 索引以便按 entryId 回读
  const paged = paginateItems(allItems, input.page, input.limit);
  const budgeted = input.tokenBudget !== undefined
    ? applyTokenBudget(paged.items, input.tokenBudget)
    : { items: paged.items, estimatedTokens: paged.items.reduce((sum, item) => sum + item.estimatedTokens, 0), droppedEntryIds: [] };
  const droppedIdSet = new Set(budgeted.droppedEntryIds);
  const omittedEntries: JingweiOmittedEntryIndex[] = paged.items
    .filter((item) => droppedIdSet.has(item.id) || droppedIdSet.has(item.entryId))
    .map((item) => {
      const raw = entryById.get(item.entryId);
      return {
        entryId: item.entryId,
        title: item.title,
        category: item.category,
        snippet: raw ? getEntryL0(raw) : item.summaryMd.slice(0, 60),
      };
    });
  const hintParts: string[] = [];
  if (omittedEntries.length > 0) {
    hintParts.push('当前页有条目因 tokenBudget 未展开（见 omittedEntries），可调用 jingwei.read(scope="entry", entryId="...") 读取完整正文，或不传 tokenBudget 读取完整当页。');
  }
  if (paged.hasMore && paged.nextPage !== undefined) {
    hintParts.push(`还有更多条目，传 page=${paged.nextPage} 翻到下一页。`);
  }
  if (defaultChapter) hintParts.push(describeDefaultReadChapter(defaultChapter));

  return {
    ok: true,
    bookId: input.bookId,
    category,
    items: budgeted.items,
    page: paged.page,
    limit: paged.limit,
    totalAvailable: allItems.length,
    returnedCount: budgeted.items.length,
    hasMore: paged.hasMore,
    nextPage: paged.nextPage,
    estimatedTokens: budgeted.items.reduce((sum, item) => sum + item.estimatedTokens, 0),
    droppedEntryIds: budgeted.droppedEntryIds,
    omittedEntries,
    ...(hintParts.length > 0 ? { nextStepHint: hintParts.join(" ") } : {}),
  };
}
