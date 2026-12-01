import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { readChapterIndex } from "../../writing-resource/chapter-layout.js";

/**
 * 未显式传 chapterNumber 时，经纬读取按「正在写的章」判定披露：已写最大章 + 1。
 *
 * 「已写最大章」取以下来源的最大值：
 * - 书目录 chapters/index.json（章节唯一权威源；只有可信绑定的 bookRoot 才读得到）；
 * - chapter_state_delta 已结算的最大章号；
 * - book.current_chapter（建书时为 0，此后基本无人维护，只作兜底）。
 */
export interface DefaultReadChapter {
  /** 用于披露判定的章号（= latestWrittenChapter + 1）。 */
  readonly chapter: number;
  readonly latestWrittenChapter: number;
  readonly source: "chapter-index" | "chapter-state" | "book" | "none";
}

function maxSettledChapter(storage: StorageDatabase, bookId: string): number {
  try {
    const row = storage.sqlite.prepare<{ maxChapter: number | null }>(
      `SELECT MAX(chapter_number) AS maxChapter FROM chapter_state_delta WHERE book_id = ?`,
    ).get(bookId);
    return typeof row?.maxChapter === "number" && Number.isFinite(row.maxChapter) ? row.maxChapter : 0;
  } catch {
    // 表还没建（新书没结算过）等于没有结算记录。
    return 0;
  }
}

async function maxIndexedChapter(bookRoot: string | undefined): Promise<number> {
  if (!bookRoot?.trim()) return 0;
  try {
    const index = await readChapterIndex(bookRoot);
    return index.reduce((max, entry) => Math.max(max, entry.number), 0);
  } catch {
    // 索引读不到时退回其它来源；披露默认章只是兜底，不因此阻断读取。
    return 0;
  }
}

function readBookCurrentChapter(storage: StorageDatabase, bookId: string): number {
  try {
    const row = storage.sqlite.prepare<{ currentChapter: number | null }>(
      `SELECT current_chapter AS currentChapter FROM book WHERE id = ?`,
    ).get(bookId);
    return typeof row?.currentChapter === "number" && Number.isFinite(row.currentChapter) ? row.currentChapter : 0;
  } catch {
    return 0;
  }
}

export async function resolveDefaultReadChapter(input: {
  readonly storage: StorageDatabase;
  readonly bookId: string;
  readonly bookRoot?: string;
  /** 调用方已读出 book 时直接传入，省一次查询。 */
  readonly bookCurrentChapter?: number;
}): Promise<DefaultReadChapter> {
  const indexed = await maxIndexedChapter(input.bookRoot);
  const settled = maxSettledChapter(input.storage, input.bookId);
  const bookChapter = Math.max(0, input.bookCurrentChapter ?? readBookCurrentChapter(input.storage, input.bookId));
  const latestWrittenChapter = Math.max(indexed, settled, bookChapter);
  const source: DefaultReadChapter["source"] = latestWrittenChapter === 0
    ? "none"
    : indexed === latestWrittenChapter
      ? "chapter-index"
      : settled === latestWrittenChapter
        ? "chapter-state"
        : "book";
  return { chapter: latestWrittenChapter + 1, latestWrittenChapter, source };
}

/** 未传 chapterNumber 时附在读取结果 nextStepHint 里的提示。 */
export function describeDefaultReadChapter(resolved: DefaultReadChapter): string {
  const basis = resolved.latestWrittenChapter > 0
    ? `已写到第 ${resolved.latestWrittenChapter} 章`
    : "本书还没有已写章节";
  return `未传 chapterNumber：已按正在写的第 ${resolved.chapter} 章（${basis}，取下一章）判定设定披露；写或修改其它章时请传 chapterNumber。`;
}
