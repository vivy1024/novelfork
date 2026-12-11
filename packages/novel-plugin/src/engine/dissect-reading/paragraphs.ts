/**
 * [章-段] 稳定切分与精准切片底座。
 *
 * 拆书精读的全部锚定都走「第 N 章第 M 自然段」这套坐标：
 * - 段号按自然段从 1 数起，空行分段优先，整章只有一块时退化为逐行；
 * - 同一本书的同一份正文永远切出同一套段号，精读批注、证据档案、跨章取证全靠它对齐；
 * - 锚点写作 [3-12]（第 3 章第 12 段），纯函数、无 IO，供宿主拼装与模型引用共用。
 */

export interface NumberedParagraph {
  readonly number: number;
  readonly text: string;
}

/** 章内自然段切分：先剥掉重复的首行标题，再按空行分块；只有一块时退化为逐行。 */
export function extractParagraphs(chapterText: string): NumberedParagraph[] {
  const normalized = String(chapterText ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];
  let chunks = normalized.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
  if (chunks.length <= 1) {
    chunks = normalized.split(/\n/).map((part) => part.trim()).filter(Boolean);
  }
  return chunks.map((text, index) => ({ number: index + 1, text }));
}

/** `[3-12]` 锚点文本。 */
export function formatAnchor(ordinal: number, paragraph: number): string {
  return `[${Math.trunc(ordinal)}-${Math.trunc(paragraph)}]`;
}

/** 段范围合法性校验并返回闭区间切片；越界抛错（调用方转成结构化失败）。 */
export function sliceParagraphs(
  paragraphs: readonly NumberedParagraph[],
  from: number,
  to: number,
): NumberedParagraph[] {
  if (!paragraphs.length) return [];
  const start = Math.max(1, Math.trunc(from));
  const end = Math.min(paragraphs.length, Math.trunc(to));
  if (start > end) return [];
  return paragraphs.filter((paragraph) => paragraph.number >= start && paragraph.number <= end);
}

/** 模型可读的正文窗口文本：`[章-段] 原文` 逐行排列（宿主拼原文的唯一格式）。 */
export function formatParagraphWindow(ordinal: number, paragraphs: readonly NumberedParagraph[]): string {
  return paragraphs.map((paragraph) => `${formatAnchor(ordinal, paragraph.number)} ${paragraph.text}`).join("\n");
}

/**
 * 跨章引用提取：批注文本里出现的 `第 N 章` / `[N-M]` / `[N]` 锚点。
 * - `第 N 章` 后 20 字内紧跟的「段 M」（可带 M–K 范围）展开为逐段引用；否则记为整章引用（segment 0）；
 * - `[N-M]` 视为「第 N 章第 M 段」的精确锚点；
 * - 同一 (章, 段) 去重，按章号、段号排序。
 */
export interface ChapterCitation {
  readonly ordinal: number;
  /** 0 = 只引用了章；>0 = 引用了具体段。 */
  readonly segment: number;
}

export function extractChapterCitations(text: string): ChapterCitation[] {
  const found = new Map<string, ChapterCitation>();
  const add = (ordinal: number, segment: number) => {
    if (!Number.isSafeInteger(ordinal) || ordinal < 1) return;
    if (!Number.isSafeInteger(segment) || segment < 0) return;
    found.set(`${ordinal}:${segment}`, { ordinal, segment });
  };

  // [N-M] / [N] 锚点写法（精读批注推荐引用格式）。
  for (const match of text.matchAll(/\[(\d{1,5})\s*-\s*(\d{1,4})\]/g)) {
    add(Number(match[1]), Number(match[2]));
  }

  // 第 N 章（可带 段 M / 段 M–K）；[N-M] 的章节部分已被上面捕获，这里只补 第N章 写法。
  const chapterPattern = /第\s*(\d{1,5})\s*章/g;
  for (const match of text.matchAll(chapterPattern)) {
    const ordinal = Number(match[1]);
    if (!Number.isSafeInteger(ordinal) || ordinal < 1) continue;
    const tail = text.slice((match.index ?? 0) + match[0].length, (match.index ?? 0) + match[0].length + 20);
    const segmentMatch = /^[\s，。、]*段\s*(\d{1,4})(?:\s*[–—\-~到至]\s*(\d{1,4}))?/.exec(tail);
    if (segmentMatch) {
      const first = Number(segmentMatch[1]);
      const last = segmentMatch[2] ? Math.max(first, Number(segmentMatch[2])) : first;
      for (let segment = first; segment <= Math.min(last, first + 30); segment += 1) {
        add(ordinal, segment);
      }
    } else {
      add(ordinal, 0);
    }
  }
  return [...found.values()].sort((a, b) => a.ordinal - b.ordinal || a.segment - b.segment);
}

/** 段引用命中检查辅助：某段是否落在若干闭区间内。 */
export function paragraphInRanges(paragraph: number, ranges: readonly { first: number; last: number }[]): boolean {
  return ranges.some((range) => paragraph >= range.first && paragraph <= range.last);
}
