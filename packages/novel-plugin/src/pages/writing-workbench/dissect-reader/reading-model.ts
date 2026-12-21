/**
 * 拆书阅览室的数据模型（纯函数，无 IO）：
 * - 从拆书库目录树整理出「书籍 → 精读批注 / 证据档案 / 架构报告」的阅读索引；
 * - 解析 AI 精读批注 Markdown（宿主拼装格式）为结构化段落，供富文本阅读视图使用；
 * - 解析失败一律返回 null/空，调用方降级为通用 Markdown 渲染，绝不空白。
 *
 * 锚点 [章-段] 的解析复用 engine/dissect-reading 里的纯函数（单一权威源），
 * 证据档案行格式与《证据档案.md》落盘格式保持同一套正则。
 */

import { parseEvidenceLog, type EvidenceHit, type EvidenceReread } from "../../../engine/dissect-reading/evidenceLog.js";
import type { DissectMeta, DissectNode } from "../../../engine/dissect-library/dissect-library.js";

// ─── 阅读索引 ───────────────────────────────────────────────────────────────

export interface ReadingDocEntry {
  readonly path: string;
  readonly title: string;
  readonly wordCount: number;
}

export interface ReadingDocGroup {
  /** 目录名：结构卡 / 报告 / 卷摘要 / 逐章拆解 / 学习分析 / 其他。 */
  readonly group: string;
  readonly docs: readonly ReadingDocEntry[];
}

export interface ReadingBookInfo {
  readonly slug: string;
  readonly kind: "novel" | "knowledge";
  readonly meta: DissectMeta | null;
  /** 精读批注已完成的章序（升序）。 */
  readonly annotatedOrdinals: readonly number[];
  /** 研究助手的章级笔记不是原文逐段批注；不要据此拼接批注路径。 */
  readonly studiedOrdinals: readonly number[];
  /** 《证据档案.md》的库内路径；没有则为 null。 */
  readonly evidencePath: string | null;
  /** 架构报告类文档，按目录分组。 */
  readonly docGroups: readonly ReadingDocGroup[];
  /** 后端透传的手改标记（暂无该字段时为 false，不伪造）。 */
  readonly userModified: boolean;
}

/** 批注文件名 → 章序：`第0003章` / `第3章` 都认。 */
export function annotationOrdinalOf(title: string): number | null {
  const match = /^第0*(\d{1,5})章$/u.exec(title.trim());
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/** 精读批注的库内路径（与宿主落盘命名一致：第NNNN章，四位补齐）。 */
export function annotationDocPath(bookPath: string, ordinal: number): string {
  return `${bookPath}/精读/批注/第${String(Math.trunc(ordinal)).padStart(4, "0")}章.md`;
}

const KNOWN_GROUPS = ["研究笔记", "结构卡", "报告", "卷摘要", "逐章拆解", "学习分析"] as const;

function collectDocs(dir: DissectNode): ReadingDocEntry[] {
  return (dir.children ?? [])
    .filter((child) => child.kind === "document")
    .map((child) => ({ path: child.path, title: child.title, wordCount: child.wordCount }))
    .sort((a, b) => a.title.localeCompare(b.title, "zh-CN", { numeric: true }));
}

export function studyNotes(node: DissectNode | null): ReadingDocEntry[] {
  const notes = node?.children?.find(child => child.kind === "directory" && child.title === "研究笔记");
  return (notes?.children ?? []).filter(child => child.kind === "document")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map(({ path, title, wordCount, updatedAt }) => ({
      path, wordCount,
      title: title.replace(/^(精读第\d+[章节]|横评)-[\da-f-]{36}$/u, `$1 · ${updatedAt.slice(0, 10)}`),
    }));
}
/** 从库树提取一本书的阅读索引；树里没有「精读」目录时批注清单为空（不臆造）。 */
export function readingBookInfo(bookNode: DissectNode): ReadingBookInfo {
  const meta = bookNode.meta ?? null;
  const bookPath = bookNode.path;

  const readingDir = (bookNode.children ?? []).find((child) => child.kind === "directory" && child.title === "精读");
  const annotationDir = readingDir?.children?.find((child) => child.kind === "directory" && child.title === "批注");
  const annotatedOrdinals = (annotationDir?.children ?? [])
    .filter((child) => child.kind === "document")
    .map((child) => annotationOrdinalOf(child.title))
    .filter((value): value is number => value !== null)
    .sort((a, b) => a - b);
  const evidenceNode = readingDir?.children?.find((child) => child.kind === "document" && child.title === "证据档案");

  const notes = studyNotes(bookNode);
  const studiedOrdinals = new Set<number>();
  for (const note of notes) {
    const match = /^精读第(\d+)[章节]-[\da-f-]+\.md$/u.exec(note.path.split("/").at(-1) ?? "");
    if (match) studiedOrdinals.add(Number(match[1]));
  }
  const docGroups: ReadingDocGroup[] = [];
  const otherDocs: ReadingDocEntry[] = [];
  for (const child of bookNode.children ?? []) {
    if (child.kind === "document") {
      otherDocs.push({ path: child.path, title: child.title, wordCount: child.wordCount });
      continue;
    }
    if (child.kind !== "directory" || child.title === "精读") continue;
    const docs = child.title === "研究笔记" ? notes : collectDocs(child);
    if (docs.length > 0) docGroups.push({ group: child.title, docs });
  }
  docGroups.sort((a, b) => {
    const ai = (KNOWN_GROUPS as readonly string[]).indexOf(a.group);
    const bi = (KNOWN_GROUPS as readonly string[]).indexOf(b.group);
    return (ai < 0 ? KNOWN_GROUPS.length : ai) - (bi < 0 ? KNOWN_GROUPS.length : bi);
  });
  if (otherDocs.length > 0) docGroups.push({ group: "其他", docs: otherDocs });

  return {
    slug: bookNode.title,
    kind: (meta?.bookKind ?? (bookPath.includes("/知识书/") ? "knowledge" : "novel")) === "knowledge" ? "knowledge" : "novel",
    meta,
    annotatedOrdinals,
    studiedOrdinals: [...studiedOrdinals].sort((a, b) => a - b),
    evidencePath: evidenceNode?.path ?? null,
    docGroups,
    userModified: (meta as unknown as Record<string, unknown> | null)?.userModified === true,
  };
}

/** 提取书架：小说 + 知识书两类目录下的书（与旧面板同一套兼容逻辑）。 */
export function listReadingBooks(tree: DissectNode | null): { node: DissectNode; info: ReadingBookInfo }[] {
  if (!tree) return [];
  const out: { node: DissectNode; info: ReadingBookInfo }[] = [];
  for (const kindDir of ["小说", "知识书"] as const) {
    const dir = tree.children?.find((child) => child.title === kindDir);
    for (const book of dir?.children ?? []) {
      if (book.kind !== "directory") continue;
      out.push({ node: book, info: readingBookInfo(book) });
    }
  }
  return out;
}

// ─── 精读批注 Markdown 解析 ─────────────────────────────────────────────────

export interface AnnotationReviewRow {
  readonly label: string;
  readonly value: string;
}

export interface AnnotationSegment {
  readonly ordinal: number;
  readonly paragraph: number;
  readonly loadBearing: boolean;
  /** 原文段落（宿主拼装的正文，一字未动）。 */
  readonly source: string;
  readonly note: string;
  readonly readerSense: string;
  readonly keySentence: string;
  /** 该段的原始 Markdown 切片（引用给叙述者时原样带出）。 */
  readonly raw: string;
}

export interface ParsedAnnotation {
  readonly title: string;
  readonly reviewRows: readonly AnnotationReviewRow[];
  readonly conclusion: string;
  readonly segments: readonly AnnotationSegment[];
  /** 文末「跨章查证」等附录原始文本（原样渲染，不结构化）。 */
  readonly appendix: string;
}

const SEGMENT_HEADING = /^###\s+\[(\d{1,5})-(\d{1,4})\](\s*⭐)?\s*$/;
const REVIEW_ROW = /^-\s*\*\*(.+?)\*\*：(.*)$/;
const CONCLUSION_ROW = /^\*\*结论\*\*：(.*)$/;

/**
 * 解析宿主拼装的精读批注 Markdown。结构不符（如旧版手写笔记）返回 null，
 * 调用方降级为通用 Markdown 阅读，不丢内容。
 */
export function parseAnnotationMarkdown(markdown: string): ParsedAnnotation | null {
  const lines = String(markdown ?? "").replace(/\r\n?/g, "\n").split("\n");
  const segments: AnnotationSegment[] = [];
  const reviewRows: AnnotationReviewRow[] = [];
  let title = "";
  let conclusion = "";
  const appendixLines: string[] = [];

  let current: {
    ordinal: number;
    paragraph: number;
    loadBearing: boolean;
    sourceLines: string[];
    noteLines: string[];
    senseLines: string[];
    keyLines: string[];
    rawLines: string[];
    channel: "source" | "note" | "sense" | "key";
  } | null = null;
  let inAppendix = false;

  const flush = () => {
    if (!current) return;
    segments.push({
      ordinal: current.ordinal,
      paragraph: current.paragraph,
      loadBearing: current.loadBearing,
      source: current.sourceLines.join("\n").trim(),
      note: current.noteLines.join("\n").trim(),
      readerSense: current.senseLines.join("\n").trim(),
      keySentence: current.keyLines.join("\n").trim(),
      raw: current.rawLines.join("\n").trim(),
    });
    current = null;
  };

  for (const line of lines) {
    if (!title && line.startsWith("# ")) {
      title = line.slice(2).trim();
      continue;
    }
    const heading = SEGMENT_HEADING.exec(line);
    if (heading) {
      flush();
      current = {
        ordinal: Number(heading[1]),
        paragraph: Number(heading[2]),
        loadBearing: Boolean(heading[3]),
        sourceLines: [],
        noteLines: [],
        senseLines: [],
        keyLines: [],
        rawLines: [line],
        channel: "source",
      };
      continue;
    }
    if (current) {
      current.rawLines.push(line);
      if (line.startsWith("## ") || line.trim() === "---") {
        // 段区结束，进入附录（如「## 跨章查证」）。
        flush();
        inAppendix = true;
        appendixLines.push(line);
        continue;
      }
      const quote = /^>\s?(.*)$/.exec(line);
      if (quote) {
        const body = quote[1] ?? "";
        // 行首标记剥离：`> **批注**：…` / `> 批注：…`（容忍星号缺失），剥离后剩下的就是正文。
        const strip = /^\*{0,2}(批注|读者体感|关键句)\*{0,2}：\s?/;
        const marked = strip.exec(body);
        const channel = marked ? (marked[1] === "批注" ? "note" : marked[1] === "读者体感" ? "sense" : "key") : null;
        const text = marked ? body.slice(marked[0].length) : body;
        if (body.startsWith("（本段无批注）") || body.startsWith("**(本段无批注)**")) {
          continue;
        }
        if (channel === "note") {
          current.channel = "note";
          current.noteLines.push(text);
        } else if (channel === "sense") {
          current.channel = "sense";
          current.senseLines.push(text);
        } else if (channel === "key") {
          current.channel = "key";
          current.keyLines.push(text);
        } else if (current.channel === "note") {
          current.noteLines.push(body);
        } else if (current.channel === "sense") {
          current.senseLines.push(body);
        } else if (current.channel === "key") {
          current.keyLines.push(body);
        }
        continue;
      }
      if (line.trim()) current.sourceLines.push(line);
      continue;
    }
    if (inAppendix) {
      appendixLines.push(line);
      continue;
    }
    // 段区之前：标题与章级总评。
    const row = REVIEW_ROW.exec(line);
    if (row) {
      reviewRows.push({ label: row[1]!.trim(), value: (row[2] ?? "").trim() });
      continue;
    }
    const conclusionRow = CONCLUSION_ROW.exec(line);
    if (conclusionRow) {
      conclusion = (conclusionRow[1] ?? "").trim();
    }
  }
  flush();

  if (segments.length === 0) return null;
  return {
    title: title || "精读批注",
    reviewRows,
    conclusion,
    segments,
    appendix: appendixLines.join("\n").trim(),
  };
}

// ─── 证据档案解析（复用引擎同一套行格式） ───────────────────────────────────

export interface ParsedEvidence {
  readonly hits: readonly EvidenceHit[];
  readonly rereads: readonly EvidenceReread[];
}

export function parseEvidenceMarkdown(markdown: string): ParsedEvidence {
  const log = parseEvidenceLog(markdown);
  return { hits: log.hits, rereads: log.rereads };
}

// ─── 快捷指令与引用文本 ─────────────────────────────────────────────────────

/** 精读本章或下一章的预填文本。 */
export function buildReadChapterCommand(bookTitle: string, ordinal: number, unit: "章" | "节"): string {
  return `请精读拆书库《${bookTitle}》第 ${ordinal} ${unit}：逐段写下批注——这段发生了什么、写法上为什么这样处理、读者此刻在想什么，标出承重段和关键句，最后给这一${unit}的总评，并存进拆书库的精读批注。`;
}

/** 按作者选书顺序、书种和对照范围生成横评草稿。 */
export function buildCompareCommand(
  books: readonly Pick<ReadingBookInfo, "slug" | "kind">[],
  dimension: string,
  chapterOrdinal?: number,
): string {
  const listed = books.map(({ slug, kind }) => {
    const knowledge = kind === "knowledge";
    const scope = chapterOrdinal ? `第 ${chapterOrdinal} ${knowledge ? "节" : "章"}原文` : "的拆书报告";
    return `${knowledge ? "知识书" : "小说"}《${slug}》${scope}`;
  }).join("、");
  return `请围绕「${dimension}」横评拆书库里的${listed}，比较写法取舍，告诉我哪些手法值得迁移到本书。注意只学写法结构，不搬原文句子和设定。`;
}

/** 引用只带出处与材料，不替作者指定任务。 */
export function wrapQuoteForNarrator(label: string, body: string): string {
  return `【拆书引用：${label}】\n\n${body}`;
}
