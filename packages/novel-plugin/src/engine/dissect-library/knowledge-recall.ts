/**
 * 拆书库「知识书」召回 —— 写前预检的跨书方法论注入。
 *
 * 拆书库里拆过的写作方法论书（《雪花写作法》《故事工程》……）产出的《本书精华.md》/
 * 《方法论清单.md》是作者主动整理过的技巧资产；写正文时按本章指示命中相关条目，
 * 把核心要点带进写前上下文，让「拆过的书」真正参与「写的书」。
 *
 * 纪律：
 * - 纯读取、纯降级：目录不存在 / 没有知识书 / 报告缺失都安静返回 null，绝不阻断写前预检；
 * - 安全扫描：目录项逐一 lstat，软链接与越界路径一律跳过（拆书库允许作者手工放文件，不可盲信）；
 * - 预算封顶：默认最多 1200 字、最多 3 本书，宁缺毋滥——这是辅助参考，不是前情事实。
 */

import { readdir, readFile, realpath } from "node:fs/promises";
import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export interface KnowledgeBookGuidanceItem {
  readonly bookTitle: string;
  /** 相对书籍根目录的源文件路径（posix 风格），便于回看原文。 */
  readonly sourcePath: string;
  readonly excerpt: string;
}

export interface KnowledgeBookGuidance {
  /** 本次纳入指导的知识书本数。 */
  readonly totalBooks: number;
  readonly items: readonly KnowledgeBookGuidanceItem[];
  /** 渲染好的指导文本；非空时并入写前召回文本。 */
  readonly formattedText: string;
  /** formattedText 的字符数，供预算核算。 */
  readonly charCount: number;
}

export interface LoadKnowledgeBookGuidanceOptions {
  /** 本章写作指示；有内容时优先关键词命中的条目，未命中取最靠前核心要点。 */
  readonly query?: string;
  /** 全部摘录合计字数上限，默认 1200。 */
  readonly maxChars?: number;
  /** 最多纳入几本书，默认 3。 */
  readonly maxBooks?: number;
}

const KNOWLEDGE_LIBRARY_DIR = join("story", "dissect-library", "知识书");
const ESSENCE_REPORT = join("报告", "本书精华.md");
const CATALOG_REPORT = join("报告", "方法论清单.md");

const DEFAULT_MAX_CHARS = 1200;
const DEFAULT_MAX_BOOKS = 3;
/** 单份报告最多读 64 KiB：精华报告正常只有几 KiB，超限按损坏/异常处理。 */
const MAX_REPORT_BYTES = 64 * 1024;
const MAX_ITEM_FALLBACK = 2;
const MAX_UNMATCHED_PER_BOOK = 1;

function insideDir(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** 软链接（含指向库内的链接）一律视为不可信，跳过。 */
function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return true;
  }
}

interface ParsedItem {
  readonly title: string;
  readonly text: string;
}

/**
 * 从《本书精华.md》抽取核心条目：每个 `###` 小节是一条。
 * 剥掉 YAML front matter、一级标题与「回看原文」引用行——那些是定位锚点，不是方法论内容。
 */
function extractEssenceItems(markdown: string, fallbackLimit = 6): ParsedItem[] {
  const withoutFrontMatter = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u, "");
  const blocks = withoutFrontMatter.split(/(?=^### )/mu);
  const items: ParsedItem[] = [];
  for (const block of blocks) {
    const headerMatch = block.match(/^### (.+?)\s*$/mu);
    if (!headerMatch) continue;
    const title = (headerMatch[1] ?? "").trim();
    const body = block
      .slice(block.indexOf("\n") + 1)
      .split(/\r?\n/u)
      .filter((line) => !line.trimStart().startsWith(">"))
      .join("\n")
      .replace(/#{1,6}\s/u, "")
      .trim();
    const text = title ? (body ? `**${title}**\n${body}` : `**${title}**`) : "";
    if (title && text.trim().length > 0) items.push({ title, text: text.trim() });
  }
  if (items.length > 0) return items;
  // 兜底：没有 ### 结构（手工写或旧版导出）时按 `##` 小节取内容，仍无则取正文前两段。
  const sections = withoutFrontMatter.split(/(?=^## )/mu).map((block) => block.trim()).filter(Boolean);
  const fallback = sections
    .filter((block) => !block.startsWith("# 《"))
    .map((block, index) => ({
      title: block.match(/^## (.+)$/mu)?.[1]?.trim() || `要点 ${index + 1}`,
      text: block.replace(/^## (.+)\r?\n/u, "**$1**\n").trim(),
    }))
    .filter((item) => item.text.length > 0);
  return fallback.slice(0, fallbackLimit);
}

/**
 * 从《方法论清单.md》速查表抽取条目：每行表格是一条「条目 + 解决什么问题」。
 */
function extractCatalogItems(markdown: string): ParsedItem[] {
  const items: ParsedItem[] = [];
  for (const line of markdown.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    if (/^\|\s*[-#]/u.test(trimmed) || trimmed.includes("核心条目")) continue;
    const cells = trimmed.split(/(?<!\\)\|/u).slice(1, -1).map((cell) => cell.trim().replace(/\\\|/gu, "|"));
    if (cells.length < 5) continue;
    const [, title, topic, kind, problem] = cells;
    if (!title || title === "暂未提炼条目") continue;
    const parts = [
      `**${title}**`,
      topic && topic !== "—" ? `主题：${topic}${kind && kind !== "—" ? `（${kind}）` : ""}` : "",
      problem && problem !== "—" ? `解决什么问题：${problem}` : "",
    ].filter(Boolean);
    items.push({ title, text: parts.join(" · ") });
  }
  return items;
}

/** 连续 2 字以上的中文/字母数字片段拆成关键词；长片段再叠加二字 bigram 提高命中颗粒度。 */
export function extractQueryTokens(query: string): readonly string[] {
  const tokens = new Set<string>();
  for (const segment of query.split(/[\s,，。；;：:、!！?？()（）\[\]「」『』""''<>《》…—\-_/\\.]+/u)) {
    const word = segment.trim();
    if (word.length < 2) continue;
    tokens.add(word.slice(0, 12));
    if (/^[一-鿿]{3,}$/u.test(word)) {
      for (let index = 0; index + 2 <= word.length; index += 1) {
        tokens.add(word.slice(index, index + 2));
      }
    }
  }
  return [...tokens].slice(0, 24);
}

function itemScore(item: ParsedItem, tokens: readonly string[]): number {
  if (tokens.length === 0) return 0;
  let score = 0;
  for (const token of tokens) {
    if (token.length >= 2 && item.title.includes(token)) score += 3;
    if (token.length >= 2 && item.text.includes(token)) score += 1;
  }
  return score;
}

function truncateExcerpt(text: string, budget: number): string {
  if (text.length <= budget) return text;
  return `${text.slice(0, Math.max(0, budget - 1)).trimEnd()}…`;
}

// 长条目命中在尾部时保留命中位置，不能只送开头却标注为专项材料。
function matchedExcerpt(item: ParsedItem, terms: readonly string[], budget: number) {
  const first = Math.min(...terms.map(term => item.text.indexOf(term)).filter(index => index >= 0));
  if (!Number.isFinite(first) || first < budget - 16) return truncateExcerpt(item.text, budget);
  const heading = truncateExcerpt(item.title, 60);
  const start = Math.max(0, first - Math.floor(budget / 3));
  return `${heading}：…${truncateExcerpt(item.text.slice(start), budget - heading.length - 2)}`;
}
/** 只在已选中的知识书内按维度筛选，避免跨书召回或把未命中条目当作专项材料。 */
export function focusedKnowledgeExcerpt(essence: string, catalog: string, terms: readonly string[]) {
  const rows = extractCatalogItems(catalog);
  const allSections = Number.POSITIVE_INFINITY;
  const reports = [
    { title: "本书精华", items: extractEssenceItems(essence, allSections) },
    { title: "方法论清单", items: rows.length ? rows : extractEssenceItems(catalog, allSections) },
  ];
  const matches = reports.map(({ title, items }) => ({
    title,
    ranked: items.map(item => ({ item, score: itemScore(item, terms) }))
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score).slice(0, 3),
  })).filter(report => report.ranked.length);
  if (!matches.length) return null;
  const excerpts = matches.map(({ title, ranked }) => {
    const budget = Math.floor((matches.length === 1 ? 2450 : title === "本书精华" ? 1650 : 750) / ranked.length);
    return `【${title}】\n${ranked.map(({ item }) => matchedExcerpt(item, terms, budget)).join("\n\n")}`;
  });
  return { title: matches.map(match => match.title).join("、"), excerpt: excerpts.join("\n\n") };
}

interface ScannedBook {
  readonly title: string;
  readonly sourcePath: string;
  readonly items: readonly ParsedItem[];
}

async function readReport(libraryRoot: string, bookDirName: string, reportRel: string): Promise<{ readonly text: string; readonly relPath: string } | null> {
  const target = join(libraryRoot, bookDirName, reportRel);
  // 目标文件与「报告」目录本身都不能是软链接；书目录取名不含路径字符，逐级 confined 在扫描侧已保证。
  if (!insideDir(libraryRoot, target) || isSymlink(target) || isSymlink(join(libraryRoot, bookDirName, "报告"))) return null;
  try {
    const text = await readFile(target, "utf8");
    if (!text.trim()) return null;
    const relPath = join("story/dissect-library/知识书", bookDirName, reportRel).split(sep).join("/");
    return { text, relPath };
  } catch {
    return null;
  }
}

/**
 * 安全扫描 `story/dissect-library/知识书/`，按本章指示召回最相关的技法条目。
 * 无目录 / 无知识书 / 无任何可读报告时返回 null（安静降级，不算异常）。
 */
export async function loadKnowledgeBookGuidance(
  bookRoot: string,
  options?: LoadKnowledgeBookGuidanceOptions,
): Promise<KnowledgeBookGuidance | null> {
  const maxChars = Math.max(200, Math.floor(options?.maxChars ?? DEFAULT_MAX_CHARS));
  const maxBooks = Math.max(1, Math.floor(options?.maxBooks ?? DEFAULT_MAX_BOOKS));
  const query = typeof options?.query === "string" ? options.query.trim() : "";

  const rootReal = await realpath(bookRoot).catch(() => resolve(bookRoot));
  const libraryRoot = resolve(rootReal, KNOWLEDGE_LIBRARY_DIR);
  if (!insideDir(rootReal, libraryRoot) || isSymlink(libraryRoot)) return null;

  const dirEntries = await readdir(libraryRoot, { withFileTypes: true }).catch(() => null);
  if (!dirEntries) return null;

  const books: ScannedBook[] = [];
  for (const entry of dirEntries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
    const bookDir = join(libraryRoot, entry.name);
    if (!insideDir(libraryRoot, bookDir) || isSymlink(bookDir)) continue;

    // 优先《本书精华.md》；读不到再退《方法论清单.md》；都没有的书本次跳过。
    let report = await readReport(libraryRoot, entry.name, ESSENCE_REPORT);
    let items = report ? extractEssenceItems(report.text) : [];
    if ((!report || items.length === 0)) {
      const catalog = await readReport(libraryRoot, entry.name, CATALOG_REPORT);
      if (catalog) {
        const catalogItems = extractCatalogItems(catalog.text);
        if (catalogItems.length > 0) {
          report = catalog;
          items = catalogItems;
        }
      }
    }
    if (!report || items.length === 0) continue;

    const titleMatch = report.text.match(/^# 《(.+?)》/mu);
    books.push({
      title: (titleMatch?.[1] ?? "").trim() || entry.name,
      sourcePath: report.relPath,
      items,
    });
  }
  if (books.length === 0) return null;

  const tokens = query ? extractQueryTokens(query) : [];
  const picked: KnowledgeBookGuidanceItem[] = [];
  let usedChars = 0;

  const candidates = books.slice(0, maxBooks);
  for (const [bookIndex, book] of candidates.entries()) {
    const scored = book.items.map((item, index) => ({ item, index, score: itemScore(item, tokens) }));
    const ranked = tokens.length > 0
      ? [...scored].sort((left, right) => (right.score - left.score) || (left.index - right.index))
      : scored;
    // 余额均分给还没处理的书：前一本书没用完的额度自然让给后一本。
    const perBookBudget = Math.max(150, Math.floor((maxChars - usedChars) / (candidates.length - bookIndex)));
    let bookChars = 0;
    let bookCount = 0;
    let unmatchedCount = 0;
    const excerpts: string[] = [];
    const hasMatch = ranked.some((entry) => entry.score > 0);

    for (const entry of ranked) {
      if (bookCount >= MAX_ITEM_FALLBACK) break;
      const matched = entry.score > 0;
      if (!matched && tokens.length > 0) {
        if (hasMatch) {
          // 有命中时：未命中条目最多带原本排第一的一条核心要点，凑满上下文但不喧宾夺主。
          if (entry.index !== 0 || unmatchedCount >= MAX_UNMATCHED_PER_BOOK) continue;
        } else {
          // 整本无命中：只取最靠前的一条核心要点（ranked 无命中时保持原顺序，第一条即最靠前）。
          if (unmatchedCount >= 1) continue;
        }
        unmatchedCount += 1;
      }
      const remaining = Math.min(perBookBudget - bookChars, maxChars - usedChars);
      if (remaining < 60) break;
      const excerpt = truncateExcerpt(entry.item.text, remaining);
      if (excerpt.trim().length < 20) continue;
      excerpts.push(excerpt);
      bookChars += excerpt.length;
      usedChars += excerpt.length;
      bookCount += 1;
      if (usedChars >= maxChars) break;
    }

    if (excerpts.length === 0) continue;
    picked.push({
      bookTitle: book.title,
      sourcePath: book.sourcePath,
      excerpt: excerpts.join("\n\n"),
    });
    if (usedChars >= maxChars) break;
  }

  if (picked.length === 0) return null;

  const header = [
    "【知识书参考 · 拆书库方法论】",
    "以下是本书拆书库中知识书的核心要点，属于参考技巧而非本书事实；只在适用时借鉴，不要照搬进正文，也不要当作剧情设定引用。",
  ].join("\n");
  const sections = picked.map((item) => `《${item.bookTitle}》：\n${item.excerpt}`).join("\n\n");
  const formattedText = `${header}\n\n${sections}`;
  return {
    totalBooks: picked.length,
    items: picked,
    formattedText,
    charCount: formattedText.length,
  };
}
