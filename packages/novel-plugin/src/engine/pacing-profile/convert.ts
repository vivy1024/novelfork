/** 字数 / 比例 → 章号换算。纯函数。 */

/** 每章字数缺省值（千幻冰云 split_049「一章3000字（2500—3500字）」）。 */
export const DEFAULT_CHAPTER_WORD_COUNT = 3_000;

/** 字数换算成章数，向上取整，至少 1 章。 */
export function wordsToChapters(words: number, chapterWordCount: number): number {
  const perChapter = Number.isFinite(chapterWordCount) && chapterWordCount > 0 ? chapterWordCount : DEFAULT_CHAPTER_WORD_COUNT;
  if (!Number.isFinite(words) || words <= 0) return 1;
  return Math.max(1, Math.ceil(words / perChapter));
}

export type RatioRange = { readonly from: number; readonly to: number } | { readonly targetChapters: number };

/**
 * 比例换算成章号：按卷时落在 [from, to]，按全书时落在 [1, targetChapters]。
 * 例：卷 101–160、比例 0.75 → 145。
 */
export function ratioToChapter(ratio: number, range: RatioRange): number {
  const safeRatio = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
  const from = "from" in range ? Math.max(1, Math.trunc(range.from)) : 1;
  const to = "from" in range ? Math.max(from, Math.trunc(range.to)) : Math.max(1, Math.trunc(range.targetChapters));
  const length = to - from + 1;
  const offset = Math.round(safeRatio * length);
  return Math.min(to, Math.max(from, from - 1 + offset));
}
