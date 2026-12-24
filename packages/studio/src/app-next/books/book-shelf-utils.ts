import type { BookCoverProgress } from "@/components/BookCover";
import type { RuntimeBookSummary } from "../runtime/product-contract";

export type ManagedBook = Pick<
  RuntimeBookSummary,
  | "id"
  | "title"
  | "status"
  | "manuscriptImportJobId"
  | "totalChapters"
  | "totalWords"
  | "chapterWordCount"
  | "language"
  | "updatedAt"
> & {
  readonly platform?: string;
};

export const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  tomato: "番茄",
  feilu: "飞卢",
  qidian: "起点",
  other: "通用",
};

/**
 * 书架上给作者看的状态：可写（ready）是常态，不挂徽标；建书流程中途的各阶段统一叫「准备中」，
 * 失败与待补偿各自说明。不改状态值本身，未知值也不把英文原样露给作者。
 */
const BOOK_SHELF_STATUS_LABELS: Readonly<Record<string, string>> = {
  reserved: "准备中",
  "core-staged": "准备中",
  "filesystem-promoted": "准备中",
  "runtime-bound": "准备中",
  failed: "创建失败",
  "compensation-required": "需要修复",
};

export function bookShelfStatusLabel(status: string | undefined | null): string | null {
  if (!status || status === "ready") return null;
  return BOOK_SHELF_STATUS_LABELS[status] ?? "状态异常";
}

function parseTimestamp(value?: string): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * 选出「最近创作」主卡对应的书籍：严格按真实 updatedAt 降序选取；
 * 若所有书都没有 updatedAt，则取列表第一本，绝不编造时间。
 */
export function pickRecentBook(books: readonly ManagedBook[]): ManagedBook | null {
  if (books.length === 0) return null;
  let best = books[0]!;
  let bestTime = parseTimestamp(best.updatedAt);
  for (let i = 1; i < books.length; i += 1) {
    const candidate = books[i]!;
    const candidateTime = parseTimestamp(candidate.updatedAt);
    if (candidateTime !== null && (bestTime === null || candidateTime > bestTime)) {
      best = candidate;
      bestTime = candidateTime;
    }
  }
  return best;
}

/** 格式化真实更新时间；无有效时间返回 null，不编造。 */
export function formatBookUpdatedAt(updatedAt?: string, nowMs = Date.now()): string | null {
  const ts = parseTimestamp(updatedAt);
  if (ts === null) return null;
  const diffMs = nowMs - ts;
  if (diffMs >= 0) {
    const minutes = Math.floor(diffMs / 60_000);
    if (minutes < 1) return "刚刚编辑";
    if (minutes < 60) return `${minutes} 分钟前`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} 小时前`;
    const days = Math.floor(hours / 24);
    if (days === 1) return "昨天";
    if (days < 7) return `${days} 天前`;
  }
  const date = new Date(ts);
  const nowDate = new Date(nowMs);
  const month = date.getMonth() + 1;
  const day = date.getDate();
  if (date.getFullYear() === nowDate.getFullYear()) {
    return `${month}月${day}日`;
  }
  return `${date.getFullYear()}年${month}月${day}日`;
}

/** 格式化真实字数；无数据时返回 null。 */
export function formatWordCount(words?: number, language?: "zh" | "en"): string | null {
  if (typeof words !== "number" || !Number.isFinite(words) || words < 0) return null;
  if (language === "en") {
    return `${words.toLocaleString("en-US")} 词`;
  }
  if (words >= 10_000) {
    const wan = (words / 10_000).toFixed(words >= 100_000 ? 0 : 1).replace(/\.0$/, "");
    return `${wan} 万字`;
  }
  return `${words.toLocaleString("zh-CN")} 字`;
}

/**
 * 组合真实卷章进度与字数信息（来自 RuntimeBookSummary 与 /books/:id/cover 的可选 progress）。
 * 缺失字段直接省略，绝不虚构。
 */
export function buildBookProgressItems(
  book: ManagedBook,
  progress?: BookCoverProgress,
): readonly string[] {
  const items: string[] = [];

  if (progress?.volume && progress.volume.trim()) {
    // 当前接口汇总章节索引；兼容带具体章号/标题的旧进度，不把阅读位置当作总量。
    const volume = progress.volume.trim();
    const hasChapterPosition = (progress.chapterNumber ?? 0) > 0 || Boolean(progress.chapterTitle?.trim());
    items.push(hasChapterPosition ? volume : `创作统计（含草稿）：${volume}`);
  }

  if (typeof progress?.chapterNumber === "number" && progress.chapterNumber > 0) {
    const titlePart = progress.chapterTitle?.trim() ? ` · ${progress.chapterTitle.trim()}` : "";
    items.push(`第 ${progress.chapterNumber} 章${titlePart}`);
  } else if (progress?.chapterTitle && progress.chapterTitle.trim()) {
    items.push(progress.chapterTitle.trim());
  } else if (typeof book.totalChapters === "number" && book.totalChapters > 0) {
    items.push(`共 ${book.totalChapters} 章`);
  }

  const effectiveWords =
    typeof progress?.wordCount === "number" ? progress.wordCount : book.totalWords;
  const wordLabel = formatWordCount(effectiveWords, book.language);
  if (wordLabel) {
    items.push(wordLabel);
  }

  if (book.platform) {
    items.push(PLATFORM_LABELS[book.platform] ?? book.platform);
  }

  if (book.chapterWordCount && book.chapterWordCount > 0 && !wordLabel) {
    items.push(`单章目标 ${book.chapterWordCount.toLocaleString("zh-CN")} 字`);
  }

  return items;
}
