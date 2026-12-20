import { lstat, opendir, readFile } from "node:fs/promises";
import {
  DISSECT_LIBRARY,
  DissectLibraryError,
  MAX_DISSECT_BYTES,
  dissectParagraphs,
  readDissectChapters,
  resolveConfinedDissectPath,
  resolveExistingBookLocation,
  type DissectBookKind,
} from "./dissect-library.js";

interface SearchQuery {
  q: string;
  kind: "all" | DissectBookKind;
  limit: number;
}

export interface DissectSearchHit {
  type: "source" | "annotation" | "technique" | "note";
  slug: string | null;
  bookKind: DissectBookKind | null;
  title: string;
  chapterNumber: number | null;
  paragraph: number | null;
  path: string | null;
  snippet: string;
}

const MAX_BOOKS = 128;
const MAX_ENTRIES = 8192;
const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;
const TECHNIQUE_REPORTS = new Set(["技法库.md", "方法论清单.md", "本书精华.md"]);

function snippet(text: string, match: RegExpExecArray) {
  const start = Math.max(0, match.index - 40);
  const end = match.index + match[0].length + 60;
  return `${start ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`;
}

/** 只在当前个人根逐本读正文与可见材料，不查找其他作品，也不读取树或每章扫描底稿。 */
export async function searchDissectLibrary(root: string, query: SearchQuery, signal?: AbortSignal) {
  const needle = new RegExp(query.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const hits: DissectSearchHit[] = [];
  const budget = { remaining: 2 * MAX_DISSECT_BYTES, signal };
  let books = 0;
  let inspected = 0;
  let truncated = false;

  function stop() {
    signal?.throwIfAborted();
    return hits.length > query.limit || inspected > MAX_ENTRIES || books > MAX_BOOKS;
  }

  // 单个损坏、已删除或被链接替换的条目不能暴露内容，也不妨碍读取其他书。
  function skip(error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    if (error instanceof DissectLibraryError || error instanceof SyntaxError) {
      truncated = true;
      return;
    }
    throw error;
  }

  async function* entries(path: string) {
    try {
      const directory = await opendir(await resolveConfinedDissectPath(root, path));
      for await (const entry of directory) {
        inspected++;
        if (stop()) break;
        if (!entry.isSymbolicLink() && !/[\\:\x00-\x1f]/.test(entry.name)) yield entry;
      }
    } catch (error) {
      skip(error);
    }
  }

  async function documents(folder: string, group: string, slug: string | null, bookKind: DissectBookKind | null) {
    if (stop()) return;
    const dir = `${folder}/${group}`;
    for await (const entry of entries(dir)) {
      if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name.startsWith(".")) continue;
      if (group === "报告" && !TECHNIQUE_REPORTS.has(entry.name)) continue;
      const type = group === "精读/批注" ? "annotation" : group === "研究笔记" ? "note" : "technique";
      const ordinal = /^(?:精读)?第(\d{1,6})[章节](?:-|\.md$)/u.exec(entry.name);
      const chapterNumber = Number(ordinal?.[1]) || null;
      if (type === "annotation" && !chapterNumber) continue;
      const path = `${dir}/${entry.name}`;
      let text: string;
      try {
        const target = await resolveConfinedDissectPath(root, path);
        const info = await lstat(target);
        if (!info.isFile() || info.nlink !== 1 || info.size > Math.min(MAX_DOCUMENT_BYTES, budget.remaining)) {
          truncated = true;
          continue;
        }
        budget.remaining -= info.size;
        text = await readFile(target, { encoding: "utf8", signal });
      } catch (error) {
        skip(error);
        continue;
      }
      if (!needle.test(text)) continue;
      const title = (text.match(/^# (.+)$/m)?.[1] || entry.name.slice(0, -3)).slice(0, 200);
      let paragraph: number | null = null;
      for (const line of text.split(/\r?\n/)) {
        if (line.startsWith("<!-- NovelFork")) break;
        if (type === "annotation") {
          const anchor = /^###\s+\[(\d+)-(\d+)\]/u.exec(line);
          if (anchor || line.startsWith("## ")) {
            paragraph = Number(anchor?.[1]) === chapterNumber ? Number(anchor?.[2]) || null : null;
          }
          // 成品中还嵌有逐段原文；只命中段落的批注部分，不重复上报正文。
          if (paragraph && !line.startsWith(">")) continue;
        }
        const match = needle.exec(line);
        if (!match) continue;
        const evidence = type === "technique" ? /第\s*(\d{1,6})\s*节[^|]{0,200}?·\s*段\s*(\d{1,6})/u.exec(line) : null;
        const row = entry.name === "技法库.md" ? /^\|\s*(\d+)\s*\|/u.exec(line) : null;
        hits.push({ type, slug, bookKind, title, path, snippet: snippet(line, match),
          chapterNumber: chapterNumber ?? (Number(evidence?.[1] ?? row?.[1]) || null),
          paragraph: paragraph ?? (Number(evidence?.[2]) || null) });
        if (stop() || type === "note") break;
      }
    }
  }

  for (const kind of ["novel", "knowledge"] as const) {
    if (stop() || (query.kind !== "all" && query.kind !== kind)) continue;
    const dir = `${DISSECT_LIBRARY}/${kind === "novel" ? "小说" : "知识书"}`;
    for await (const entry of entries(dir)) {
      if (!entry.isDirectory()) continue;
      if (++books > MAX_BOOKS) break;
      const slug = entry.name;
      const book = await resolveExistingBookLocation(root, slug, kind).catch(skip);
      if (!book || book.folder !== `${dir}/${slug}` || book.kind !== kind) continue;
      const chapters = await readDissectChapters(root, book, budget).catch(skip);
      for (const chapter of chapters ?? []) {
        if (stop()) break;
        if (!needle.test(chapter.text)) continue;
        const paragraphs = dissectParagraphs(kind, chapter.text);
        for (const [i, text] of paragraphs.entries()) {
          const match = needle.exec(text);
          if (!match) continue;
          hits.push({ type: "source", slug, bookKind: kind, title: chapter.title.slice(0, 200),
            chapterNumber: chapter.number, paragraph: i + 1, path: null, snippet: snippet(text, match) });
          if (stop()) break;
        }
      }
      await documents(book.folder, "精读/批注", slug, kind);
      await documents(book.folder, "研究笔记", slug, kind);
      await documents(book.folder, "报告", slug, kind);
      if (kind === "knowledge") await documents(book.folder, "学习分析", slug, kind);
    }
  }
  if (query.kind === "all") await documents(DISSECT_LIBRARY, "研究笔记", null, null);
  return { hits: hits.slice(0, query.limit), truncated: truncated || stop() };
}
