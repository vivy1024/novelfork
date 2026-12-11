/**
 * 跨作品横评：零正文注入 + 野生数字熔断（纯函数）。
 *
 * 多书横评只读各书已核实的结构化统计账本（精读统计/量化扫描指标），不混塞多书原文：
 * - buildComparisonLedger 把各书指标摊成一份数字账本，横评只许用账本上有的数字；
 * - validateComparisonNumbers 检查横评草稿里出现的每个具体数字——
 *   凡是不在账本数字集合内的「野生数字」（模型凭印象瞎编的），逐条列出并熔断打回。
 */

export interface ComparisonBookMetrics {
  readonly bookTitle: string;
  readonly totalChapters: number;
  readonly totalWords?: number;
  /** 逐章量化指标（字数/张力/对白占比/钩子数），来自建库时的扫描索引。 */
  readonly chapters: readonly {
    readonly number: number;
    readonly words?: number;
    readonly tension?: number;
    readonly dialogueRatio?: number;
    readonly hookCount?: number;
  }[];
  /** 已精读章的统计（字数/段数/承重段数），来自精读记录。 */
  readonly readingStats?: readonly {
    readonly ordinal: number;
    readonly words: number;
    readonly paragraphs: number;
    readonly loadBearing: number;
    readonly keySentences?: number;
  }[];
}

export interface ComparisonLedger {
  readonly books: readonly {
    readonly bookTitle: string;
    readonly totalChapters: number;
    readonly totalWords: number;
    readonly avgChapterWords: number;
    readonly avgTension: number;
    readonly avgDialoguePercent: number;
    readonly climaxChapter: number;
    readonly climaxTension: number;
    readonly hookTotal: number;
    readonly goldenThreeWords: readonly number[];
    readonly readingCovered: number;
  }[];
  /** 账本里出现过的全部合法数字（含派生均值/占比），横评只能引用这些数字。 */
  readonly numberSet: readonly number[];
  /** 人类可读的账本 Markdown，供模型写横评时引用。 */
  readonly ledgerText: string;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** 建横评账本：所有数字先算好摊平，模型不许自己算（算了也算不对）。 */
export function buildComparisonLedger(inputs: readonly ComparisonBookMetrics[]): ComparisonLedger {
  const books = inputs.map((input) => {
    const chapters = input.chapters;
    const totalWords = typeof input.totalWords === "number" && input.totalWords > 0
      ? input.totalWords
      : chapters.reduce((sum, chapter) => sum + (chapter.words ?? 0), 0);
    const tensioned = chapters.filter((chapter) => typeof chapter.tension === "number" && chapter.tension > 0);
    const avgTension = tensioned.length ? round1(tensioned.reduce((sum, chapter) => sum + (chapter.tension ?? 0), 0) / tensioned.length) : 0;
    const dialogued = chapters.filter((chapter) => typeof chapter.dialogueRatio === "number");
    const avgDialoguePercent = dialogued.length
      ? round1((dialogued.reduce((sum, chapter) => sum + (chapter.dialogueRatio ?? 0), 0) / dialogued.length) * 100)
      : 0;
    const climax = tensioned.length ? [...tensioned].sort((a, b) => (b.tension ?? 0) - (a.tension ?? 0))[0]! : undefined;
    const goldenThreeWords = chapters.filter((chapter) => chapter.number <= 3).map((chapter) => chapter.words ?? 0);
    return {
      bookTitle: input.bookTitle,
      totalChapters: input.totalChapters,
      totalWords,
      avgChapterWords: chapters.length ? Math.round(totalWords / Math.max(1, chapters.length)) : 0,
      avgTension,
      avgDialoguePercent,
      climaxChapter: climax?.number ?? 0,
      climaxTension: climax?.tension ?? 0,
      hookTotal: chapters.reduce((sum, chapter) => sum + (chapter.hookCount ?? 0), 0),
      goldenThreeWords,
      readingCovered: input.readingStats?.length ?? 0,
    };
  });

  // 合法数字集合：账本里每一项 + 逐章指标原值（章号不算内容数字，校验时按语义豁免）。
  const numbers = new Set<number>();
  for (const book of books) {
    for (const value of [
      book.totalChapters,
      book.totalWords,
      book.avgChapterWords,
      book.avgTension,
      book.avgDialoguePercent,
      book.climaxTension,
      book.hookTotal,
      book.readingCovered,
      ...book.goldenThreeWords,
    ]) {
      numbers.add(value);
    }
  }
  for (const input of inputs) {
    for (const chapter of input.chapters) {
      for (const value of [chapter.words, chapter.tension, chapter.hookCount]) {
        if (typeof value === "number") numbers.add(value);
      }
      if (typeof chapter.dialogueRatio === "number") numbers.add(round1(chapter.dialogueRatio * 100));
    }
    for (const stat of input.readingStats ?? []) {
      for (const value of [stat.words, stat.paragraphs, stat.loadBearing, stat.keySentences]) {
        if (typeof value === "number") numbers.add(value);
      }
    }
  }

  const lines: string[] = ["# 横评数字账本（只许引用本账本里的数字）", ""];
  for (const book of books) {
    lines.push(
      `## 《${book.bookTitle}》`,
      "",
      `- 总章数 ${book.totalChapters}，总字数 ${book.totalWords}，均章 ${book.avgChapterWords} 字`,
      `- 平均张力 ${book.avgTension}/100，平均对白占比 ${book.avgDialoguePercent}%，章末钩子合计 ${book.hookTotal} 处`,
      book.climaxChapter > 0 ? `- 全书高潮峰值：第 ${book.climaxChapter} 章（张力 ${book.climaxTension}）` : "- 全书高潮峰值：无有效张力数据",
      book.goldenThreeWords.length ? `- 黄金三章字数：${book.goldenThreeWords.join(" / ")}` : "- 黄金三章字数：无数据",
      `- 已完成精读章数：${book.readingCovered}`,
      "",
    );
  }
  return { books, numberSet: [...numbers], ledgerText: lines.join("\n").trim() };
}

export interface ComparisonNumberIssue {
  /** 草稿中出现的野生数字（原文写法）。 */
  readonly raw: string;
  /** 它出现在哪个上下文里（前后各取若干字，帮助定位）。 */
  readonly context: string;
}

export interface ComparisonNumberCheck {
  readonly ok: boolean;
  readonly issues: readonly ComparisonNumberIssue[];
  /** 打回时给模型的修正指令（ok=true 时为空串）。 */
  readonly rejection: string;
}

/** 中文数字（一到十、百千万两几）与阿拉伯数字统一识别。 */
const NUMBER_PATTERN = /(?:第\s*)?(\d+(?:\.\d+)?|[一二三四五六七八九十百千万两]+)\s*(章|卷|段|字|万字|处|条|个|次|%|％|分|种|类|本|部|步|句|节|层|倍)/g;

const CN_DIGITS: Record<string, number> = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

function parseCnNumber(raw: string): number | null {
  if (/^\d/.test(raw)) return Number(raw);
  if (raw === "十") return 10;
  const tenMatch = raw.match(/^([一二三四五六七八九]?)十([一二三四五六七八九])?$/);
  if (tenMatch) {
    const tens = tenMatch[1] ? CN_DIGITS[tenMatch[1]]! : 1;
    const ones = tenMatch[2] ? CN_DIGITS[tenMatch[2]]! : 0;
    return tens * 10 + ones;
  }
  return CN_DIGITS[raw] ?? null;
}

/**
 * 野生数字熔断：草稿里的每个「数字+量词」都必须在账本数字集合内。
 * 豁免规则（这些不算内容数字，是定位坐标）：
 * - 「第 N 章」「第 N 卷」的章卷序号——只要不超过该书章数就属于正常引用；
 * - 步数/步骤序号（第几步）、量词为「本/部」的书名计数。
 * 小数字 1、2（非量词「字/处/条/次」语境）通常是叙述性序数，也豁免。
 */
export function validateComparisonNumbers(
  draft: string,
  ledger: ComparisonLedger,
): ComparisonNumberCheck {
  const allowed = new Set(ledger.numberSet);
  const maxChapters = Math.max(1, ...ledger.books.map((book) => book.totalChapters));
  const issues: ComparisonNumberIssue[] = [];

  for (const match of draft.matchAll(NUMBER_PATTERN)) {
    const rawNumber = match[1]!;
    const unit = match[2]!;
    const value = parseCnNumber(rawNumber);
    if (value === null || !Number.isFinite(value)) continue;
    const index = match.index ?? 0;
    const isChapterOrdinal = /第\s*$/.test(draft.slice(Math.max(0, index - 2), index + (match[0].startsWith("第") ? 1 : 0))) || match[0].startsWith("第");

    // 章/卷序号豁免：第 15 章的 15 是坐标不是统计数字。
    if ((unit === "章" || unit === "卷") && isChapterOrdinal && value <= maxChapters) continue;
    // 张力值以「分」结尾时按原始整数比对；百分比一位小数已在账本内摊平。
    if (allowed.has(value)) continue;
    // 百分数一位小数等价（账本是 round1）。
    if ((unit === "%" || unit === "％") && allowed.has(round1(value))) continue;
    // 叙述性小序数（一两次、两三步）豁免。
    if ((unit === "步" || unit === "层" || unit === "次" || unit === "种" || unit === "类") && value <= 3) continue;

    const context = draft.slice(Math.max(0, index - 12), Math.min(draft.length, index + match[0].length + 8)).replace(/\n/g, " ");
    issues.push({ raw: `${rawNumber}${unit}`, context });
  }

  if (issues.length === 0) return { ok: true, issues, rejection: "" };
  const listed = issues.slice(0, 8).map((issue) => `「${issue.raw}」（…${issue.context}…）`).join("、");
  return {
    ok: false,
    issues,
    rejection: `横评草稿检出 ${issues.length} 个野生数字（不在账本内）：${listed}。横评只许引用数字账本里已核实的数字；需要新数字就先从账本里找，找不到就删掉这个表述，不许凭印象编。`,
  };
}
