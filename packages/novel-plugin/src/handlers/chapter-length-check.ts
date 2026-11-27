/**
 * 章节字数统计口径辅助（已解除字数硬限制：不再因字数拒存或拦截提交）。
 */

export interface ChapterLengthRule {
  /** 本书单章参考字数（仅用于统计比例，不做硬限制）。 */
  readonly chapterWordCount: number;
  readonly language?: "zh" | "en";
}

export interface ChapterLengthViolation {
  readonly count: number;
  readonly target: number;
  readonly hardMin: number;
  readonly hardMax: number;
  readonly countingMode: "zh_chars" | "en_words";
  readonly delta: number;
  readonly unit: string;
}

/** 已全面解除字数硬限制，恒返回 null。 */
export function checkChapterHardLength(_content: string, _rule: ChapterLengthRule): ChapterLengthViolation | null {
  return null;
}

/** 差额的人话说法（兼容保留）。 */
export function describeLengthGap(violation: ChapterLengthViolation): string {
  return violation.delta < 0
    ? `还差 ${-violation.delta}${violation.unit}`
    : `超出 ${violation.delta}${violation.unit}`;
}
