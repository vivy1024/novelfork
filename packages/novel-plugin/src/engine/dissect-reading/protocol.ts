/**
 * 精读协议核心（纯函数，无 IO）：
 * - 模型只提交结构化段级批注锚点（paragraphIndex / isLoadBearing / note / keySentence / readerSense）与章末总评；
 * - 宿主负责把原文自然段与批注严丝合缝拼装成精读批注 Markdown（模型零复述，杜绝抄漏、省一半 token）；
 * - 质量门禁：承重段硬上限、学院派黑话拦截、松紧律与读者体感检查、关键句原文校验、覆盖率检查。
 *   不合格返回结构化打回原因，模型照着改完重交。
 */

import { ACADEMIC_JARGON_BLACKLIST } from "./methodCard.js";
import { extractChapterCitations as extractCitations, extractParagraphs, formatAnchor, type NumberedParagraph } from "./paragraphs.js";

/** 单条批注字数上限（note 字段，不含读者体感）。 */
export const READING_NOTE_CHAR_LIMIT = 400;
/** 单条读者体感字数上限。 */
export const READING_READER_SENSE_CHAR_LIMIT = 200;
/** 关键句字数上限：只划最要紧的半句。 */
export const READING_KEY_CHAR_LIMIT = 30;
/** 章级总评每项字数上限。 */
export const READING_CHAPTER_ROW_CHAR_LIMIT = 30;

export interface ReadingAnnotationInput {
  readonly paragraphIndex: number;
  readonly note: string;
  /** 承重段标记：两步删减法选出的真承重段。 */
  readonly isLoadBearing?: boolean;
  /** 关键句：该段原文里连续的半句（一字不差，含错字与标点）。 */
  readonly keySentence?: string;
  /** 读者体感：读者此刻以为什么、想问什么、预期在哪里被吊起或打破。 */
  readonly readerSense?: string;
}

export interface ReadingChapterReview {
  /** 一句话主线：谁要什么、谁挡着、结果如何。 */
  readonly mainline: string;
  /** 章级转折（30 字以内）。 */
  readonly turningPoint?: string;
  /** 章末钩子类型与内容（30 字以内）。 */
  readonly hook?: string;
  /** 价值翻转：A → B（负转正/正转负，补一个词）。 */
  readonly valueShift?: string;
  /** 温度曲线：→ 连接的 3–10 个短词，每个 1–4 字。 */
  readonly temperature?: string;
  /** 从本章带走的写法经验（带立场的提炼，不是读后感）。 */
  readonly conclusion?: string;
}

/** 承重段硬上限：max(2, ⌈N/9⌉)。36 段最多 4 段，10 段最多 2 段。 */
export function loadBearingLimit(totalParagraphs: number): number {
  const total = Number.isFinite(totalParagraphs) ? Math.max(0, Math.trunc(totalParagraphs)) : 0;
  return Math.max(2, Math.ceil(total / 9));
}

function charCount(text: string): number {
  return Array.from(text).length;
}

function truncate(text: string, limit: number): string {
  const items = Array.from(text);
  return items.length <= limit ? text : `${items.slice(0, limit).join("")}…`;
}

/** 关键句逐字符比对时的引号归一化表。 */
const DOUBLE_QUOTES = "\u201C\u201D\uFF02「」『』";
const SINGLE_QUOTES = "\u2018\u2019\uFF07\u0027";

function normalizeKeyChar(char: string): string {
  if (DOUBLE_QUOTES.includes(char)) return "\"";
  if (SINGLE_QUOTES.includes(char)) return "'";
  return char;
}

function findSequence(haystack: string[], needle: string[]): number {
  const last = haystack.length - needle.length;
  for (let start = 0; start <= last; start += 1) {
    let offset = 0;
    while (offset < needle.length && haystack[start + offset] === needle[offset]) offset += 1;
    if (offset === needle.length) return start;
  }
  return -1;
}

/**
 * 关键句定位：先直接查原文；查不到就做逐字符等长归一化再查一次——
 * 引号统一、空白不参与比较。命中返回原文里对应的原样子串，查不到返回 undefined。
 */
export function locateKeySentence(paragraph: string, key: string): string | undefined {
  const source = String(paragraph ?? "");
  const target = String(key ?? "");
  if (!target) return undefined;
  if (source.includes(target)) return target;
  const chars = Array.from(source);
  const normalized: string[] = [];
  const positions: number[] = [];
  for (const [index, char] of chars.entries()) {
    if (/\s/.test(char)) continue;
    normalized.push(normalizeKeyChar(char));
    positions.push(index);
  }
  const wanted: string[] = [];
  for (const char of Array.from(target)) {
    if (/\s/.test(char)) continue;
    wanted.push(normalizeKeyChar(char));
  }
  if (!wanted.length || wanted.length > normalized.length) return undefined;
  const start = findSequence(normalized, wanted);
  if (start < 0) return undefined;
  const end = start + wanted.length - 1;
  return chars.slice(positions[start]!, positions[end]! + 1).join("");
}

export interface ValidatedAnnotation {
  readonly paragraphIndex: number;
  readonly note: string;
  readonly isLoadBearing: boolean;
  readonly keySentence?: string;
  readonly readerSense?: string;
}

export interface ReadingValidationInput {
  readonly annotations: readonly ReadingAnnotationInput[];
  readonly review?: ReadingChapterReview;
  /** 本次精读窗口覆盖的整章段落。 */
  readonly paragraphs: readonly NumberedParagraph[];
  /** 本条精读所在章序：该章的引用不需要查证（正文就在手里）。 */
  readonly currentOrdinal: number;
  /** 已查证位置判定（证据档案摊平的谓词）：segment 0 表示只引用了整章。 */
  readonly hasEvidence: (ordinal: number, segment: number) => boolean;
}

export interface ReadingValidationResult {
  readonly ok: boolean;
  /** 结构化打回原因：每条都是可以直接照着改的修正指令。 */
  readonly problems: readonly string[];
  /** 通过校验的批注（关键句已归一化为原文子串；越界/重复/空批注已剔除）。 */
  readonly annotations: readonly ValidatedAnnotation[];
  /** 本次关键句在原文里找不到的段号。 */
  readonly badKeys: readonly number[];
  /** 批注中检出的未查证跨章引用。 */
  readonly uncitedReferences: readonly { ordinal: number; segment: number }[];
}

/** 读者体感词：批注里出现这些表述视为写到了读者。 */
const READER_SENSE_RE = /读者|追读|代入|期待感|悬着|吊起来|惦记着|好奇|纳闷/;

/**
 * 精读质量门禁。返回结构化校验结果：
 * ok=false 时调用方原样把 problems 打回给模型，改完重交；ok=true 时 annotations 可直接拼装落盘。
 */
export function validateReadingSubmission(input: ReadingValidationInput): ReadingValidationResult {
  const problems: string[] = [];
  const badKeys: number[] = [];
  const paragraphByNumber = new Map<number, NumberedParagraph>();
  for (const paragraph of input.paragraphs) paragraphByNumber.set(paragraph.number, paragraph);

  // ── 1. 逐条清洗：越界/重复/空批注剔除，长度截断，关键句归一化 ─────────────
  const seen = new Set<number>();
  const cleaned: ValidatedAnnotation[] = [];
  for (const raw of input.annotations) {
    const index = Math.trunc(raw.paragraphIndex);
    if (!Number.isSafeInteger(index) || index < 1) continue;
    if (!paragraphByNumber.has(index)) {
      problems.push(`段 ${index} 超出本章范围（本章共 ${input.paragraphs.length} 段）：去掉这条批注。`);
      continue;
    }
    if (seen.has(index)) {
      problems.push(`段 ${index} 重复提交：每段只留一条批注，合并后重交。`);
      continue;
    }
    seen.add(index);
    let note = String(raw.note ?? "").trim();
    if (!note) {
      problems.push(`段 ${index} 批注为空：写这段发生了什么、读者此刻想什么，或删掉这条。`);
      continue;
    }
    if (charCount(note) > READING_NOTE_CHAR_LIMIT) {
      note = truncate(note, READING_NOTE_CHAR_LIMIT);
    }
    let readerSense = typeof raw.readerSense === "string" ? raw.readerSense.trim() : "";
    if (readerSense && charCount(readerSense) > READING_READER_SENSE_CHAR_LIMIT) {
      readerSense = truncate(readerSense, READING_READER_SENSE_CHAR_LIMIT);
    }
    let keySentence: string | undefined;
    const rawKey = typeof raw.keySentence === "string" ? raw.keySentence.trim() : "";
    if (rawKey) {
      if (charCount(rawKey) > READING_KEY_CHAR_LIMIT) {
        problems.push(`段 ${index} 关键句 ${charCount(rawKey)} 字，超过 ${READING_KEY_CHAR_LIMIT} 字：只划最要紧的半句。`);
      }
      const located = locateKeySentence(paragraphByNumber.get(index)?.text ?? "", rawKey);
      if (located) {
        keySentence = located;
      } else {
        badKeys.push(index);
        problems.push(`段 ${index} 关键句在原文里找不到：从该段原文一字不差地复制（含错字、"地/的"和标点），或删掉关键句。`);
      }
    }
    cleaned.push({
      paragraphIndex: index,
      note,
      isLoadBearing: raw.isLoadBearing === true,
      ...(keySentence ? { keySentence } : {}),
      ...(readerSense ? { readerSense } : {}),
    });
  }
  cleaned.sort((a, b) => a.paragraphIndex - b.paragraphIndex);

  // ── 2. 覆盖率：窗口内每一段都要有批注（松紧律管详略，不管缺席） ───────────
  const missing = input.paragraphs.filter((paragraph) => !seen.has(paragraph.number)).map((paragraph) => paragraph.number);
  if (missing.length > 0) {
    problems.push(`缺 ${missing.length} 段批注（段 ${missing.slice(0, 12).join("、")}${missing.length > 12 ? " 等" : ""}）：过渡段一句平实的话即可（如「回到日常。」），但不能缺席。`);
  }

  // ── 3. 承重段硬上限：max(2, ⌈N/9⌉) ────────────────────────────────────────
  const total = input.paragraphs.length;
  const limit = loadBearingLimit(total);
  const loadBearing = cleaned.filter((annotation) => annotation.isLoadBearing).map((annotation) => annotation.paragraphIndex);
  if (loadBearing.length > limit) {
    problems.push(`承重段 ${loadBearing.length} 段，超过本章上限 ${limit} 段（段 ${loadBearing.join("、")}）。两步删减法重选：先留「删掉后冲突不成立」的前提段，再补「删掉后读者判断会变」的段，其余去掉承重标记。`);
  }

  // ── 4. 学院派黑话拦截 ─────────────────────────────────────────────────────
  const jargonHits = new Map<string, number[]>();
  for (const annotation of cleaned) {
    const blob = `${annotation.note}\n${annotation.readerSense ?? ""}`;
    for (const jargon of ACADEMIC_JARGON_BLACKLIST) {
      if (!blob.includes(jargon)) continue;
      const list = jargonHits.get(jargon) ?? [];
      list.push(annotation.paragraphIndex);
      jargonHits.set(jargon, list);
    }
  }
  if (input.review) {
    const reviewBlob = [input.review.mainline, input.review.turningPoint, input.review.hook, input.review.valueShift, input.review.conclusion].filter(Boolean).join("\n");
    for (const jargon of ACADEMIC_JARGON_BLACKLIST) {
      if (!reviewBlob.includes(jargon)) continue;
      const list = jargonHits.get(jargon) ?? [];
      list.push(0);
      jargonHits.set(jargon, list);
    }
  }
  for (const [jargon, positions] of jargonHits) {
    const where = positions.map((pos) => (pos === 0 ? "章级总评" : `段 ${pos}`)).join("、");
    problems.push(`命中学院派黑话「${jargon}」（${where}）：换成具体的话——直接写发生了什么、哪两处差在哪，不用术语代替观察。`);
  }

  // ── 5. 松紧律：至少三分之一短批注；至少五分之一写到读者 ──────────────────
  if (cleaned.length >= 6) {
    const shortCount = cleaned.filter((annotation) => charCount(annotation.note) <= 30).length;
    const shortMinimum = Math.ceil(cleaned.length / 3);
    if (shortCount < shortMinimum) {
      problems.push(`松紧律不合格：${cleaned.length} 条批注里短批注（30 字以内）只有 ${shortCount} 条，至少 ${shortMinimum} 条。过渡段、交代段一笔带过（「写实力。」「回到日常。」），把笔墨留给真正用力的地方，不要逐段平均用力。`);
    }
    const senseCount = cleaned.filter((annotation) => (annotation.readerSense && annotation.readerSense.trim()) || READER_SENSE_RE.test(annotation.note)).length;
    const senseMinimum = Math.max(1, Math.ceil(cleaned.length / 5));
    if (senseCount < senseMinimum) {
      problems.push(`读者体感不足：${cleaned.length} 条批注里只有 ${senseCount} 条写到读者，至少 ${senseMinimum} 条。在 readerSense 里写读者此刻以为什么、会立刻想问什么、预期在哪里被吊起或打破。`);
    }
  }

  // ── 6. 章级总评长度 ───────────────────────────────────────────────────────
  if (input.review) {
    const rows: Array<[string, string | undefined]> = [
      ["主线", input.review.mainline],
      ["转折", input.review.turningPoint],
      ["钩子", input.review.hook],
      ["价值翻转", input.review.valueShift],
    ];
    const longRows = rows.filter(([, value]) => value && charCount(value) > READING_CHAPTER_ROW_CHAR_LIMIT);
    for (const [name, value] of longRows) {
      problems.push(`章级「${name}」${charCount(value ?? "")} 字，超过 ${READING_CHAPTER_ROW_CHAR_LIMIT} 字：改成词组或短句。`);
    }
    if (!input.review.mainline?.trim()) {
      problems.push("缺少章级主线：一句话写谁要什么、谁挡着、结果如何。");
    }
    if (!input.review.conclusion?.trim()) {
      problems.push("缺少 conclusion：写从本章带走的写法经验（带立场的提炼，不是「本章通过……表现了……」）。");
    }
  } else {
    problems.push("缺少章级总评 review：主线、价值翻转、钩子与结论。");
  }

  // ── 7. 证据档案一票否决：跨章引用必须先查证 ───────────────────────────────
  const fullText = [
    ...cleaned.map((annotation) => `${annotation.note}\n${annotation.readerSense ?? ""}`),
    input.review ? [input.review.mainline, input.review.turningPoint, input.review.hook, input.review.valueShift, input.review.conclusion].filter(Boolean).join("\n") : "",
  ].join("\n");
  const uncited: { ordinal: number; segment: number }[] = [];
  for (const citation of extractCitationsForCheck(fullText)) {
    if (citation.ordinal === input.currentOrdinal) continue;
    if (input.hasEvidence(citation.ordinal, citation.segment)) continue;
    uncited.push(citation);
  }
  if (uncited.length > 0) {
    const listed = uncited.slice(0, 8).map((cite) => (cite.segment > 0 ? formatAnchor(cite.ordinal, cite.segment) : `第 ${cite.ordinal} 章`)).join("、");
    problems.push(`跨章引用未查证，一票否决：${listed}。先用 lookup_paragraph 或 search_evidence 实际调取这些位置的原文，确认后再写引用；查不到就改成「后文回收，位置未查证」。凭印象编的章号比不写更坏。`);
  }

  return {
    ok: problems.length === 0,
    problems,
    annotations: cleaned,
    badKeys,
    uncitedReferences: uncited,
  };
}

/** 引用提取（内部复用 paragraphs 的解析，单独包一层便于将来收紧）。 */
function extractCitationsForCheck(text: string) {
  return extractCitations(text);
}

// ─── 宿主拼装：原文 × 批注 → 精读批注 Markdown ──────────────────────────────

export interface AssembleReadingMarkdownInput {
  readonly bookTitle: string;
  readonly ordinal: number;
  readonly chapterTitle: string;
  readonly paragraphs: readonly NumberedParagraph[];
  readonly annotations: readonly ValidatedAnnotation[];
  readonly review?: ReadingChapterReview;
  /** 证据档案里的跨章查证摘要（可选，拼进文末供作者审阅）。 */
  readonly evidenceNote?: string;
}

/**
 * 宿主 100% 拼原文：每一段正文原样落盘，批注紧跟其后；
 * 模型提交的任何文本都不含原文（关键句除外，它是锚点），成品与原文字字对应。
 */
export function assembleReadingMarkdown(input: AssembleReadingMarkdownInput): string {
  const annotationByNumber = new Map<number, ValidatedAnnotation>();
  for (const annotation of input.annotations) annotationByNumber.set(annotation.paragraphIndex, annotation);
  const lines: string[] = [
    `# 精读批注 · 《${input.bookTitle}》第 ${input.ordinal} 章 ${input.chapterTitle}`,
    "",
    "> 原文由宿主逐段拼装，批注为精读模型的段级观察；承重段用 ⭐ 标记，关键句一字不差摘自原文。",
    "",
  ];

  if (input.review) {
    const review = input.review;
    lines.push("## 章级总评", "");
    lines.push(`- **主线**：${review.mainline}`);
    if (review.turningPoint) lines.push(`- **转折**：${review.turningPoint}`);
    if (review.hook) lines.push(`- **钩子**：${review.hook}`);
    if (review.valueShift) lines.push(`- **价值翻转**：${review.valueShift}`);
    if (review.temperature) lines.push(`- **温度**：${review.temperature}`);
    if (review.conclusion) {
      lines.push("");
      lines.push(`**结论**：${review.conclusion}`);
    }
    lines.push("", "---", "");
  }

  for (const paragraph of input.paragraphs) {
    const annotation = annotationByNumber.get(paragraph.number);
    const star = annotation?.isLoadBearing ? " ⭐" : "";
    lines.push(`### ${formatAnchor(input.ordinal, paragraph.number)}${star}`, "");
    lines.push(paragraph.text, "");
    if (annotation) {
      lines.push(`> **批注**：${annotation.note}`);
      if (annotation.readerSense) lines.push(`> **读者体感**：${annotation.readerSense}`);
      if (annotation.keySentence) lines.push(`> **关键句**：${annotation.keySentence}`);
    } else {
      lines.push("> （本段无批注）");
    }
    lines.push("");
  }

  if (input.evidenceNote?.trim()) {
    lines.push("---", "", "## 跨章查证", "", input.evidenceNote.trim(), "");
  }
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n")}\n`;
}

/** 段级统计：供横评账本使用（字数、批注覆盖、承重段数）。 */
export function readingChapterStats(paragraphs: readonly NumberedParagraph[], annotations: readonly ValidatedAnnotation[]) {
  const words = paragraphs.reduce((sum, paragraph) => sum + paragraph.text.replace(/\s/g, "").length, 0);
  return {
    words,
    paragraphs: paragraphs.length,
    annotated: annotations.length,
    loadBearing: annotations.filter((annotation) => annotation.isLoadBearing).length,
    keySentences: annotations.filter((annotation) => annotation.keySentence).length,
  };
}
