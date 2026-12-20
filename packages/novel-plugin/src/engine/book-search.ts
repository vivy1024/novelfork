import { readFile, realpath } from "node:fs/promises";
import { join, relative, isAbsolute } from "node:path";
import type { StorageDatabase } from "@vivy1024/novelfork-core";
import { searchJingwei } from "./jingwei/read-model/search-jingwei.js";
import { listMediaAssets } from "./media-assets/index.js";
import { ensureBookPassageIndexFresh, passageQueryTerms, searchPassageCandidates } from "./narrative-memory/chapter-passage-index.js";
import { queryNarrativeFactSlotHeads } from "./narrative-memory/storage.js";
import { readInvalidSettlementChapters } from "./narrative-memory/settlement-freshness.js";
import { loadWorldMap } from "./world-map/store.js";

export interface BookSearchHit {
  kind: "chapter" | "entry" | "memory" | "map" | "media";
  id: string;
  title: string;
  snippet: string;
  category?: string;
  chapterNumber?: number;
  /** 章节文件中首次命中的 UTF-16 偏移，编辑器定位前还需检查当前草稿。 */
  offset?: number;
}

interface SearchInput {
  bookId: string;
  bookRoot: string;
  storage: StorageDatabase;
  q: string;
  limit: number;
  offset: number;
  signal?: AbortSignal;
}

function excerpt(text: string, at: number, length: number) {
  return text.slice(Math.max(0, at - 36), Math.max(0, at) + length + 54).replace(/\s+/gu, " ").trim();
}

async function chapters(input: SearchInput, count: number): Promise<BookSearchHit[]> {
  const { bookId, bookRoot, storage, signal } = input;
  const q = input.q.toLowerCase();
  const number = /^第\s*(\d+)\s*章$/u.exec(q)?.[1];
  const root = await realpath(bookRoot);
  const dir = await realpath(join(root, "chapters")).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!dir) return [];
  const subdir = relative(root, dir);
  if (subdir.startsWith("..") || isAbsolute(subdir) || !subdir) throw new Error("章节目录越界");
  const { files, pending } = await ensureBookPassageIndexFresh(storage, bookId, root, { budgetMs: 450 });
  signal?.throwIfAborted();
  // 用短词作候选，再回读全文核对完整短语，避免分段和前后标点改变精确匹配。
  const { terms } = passageQueryTerms([Array.from(q).slice(0, 2).join("")]);
  const indexed = terms.length > 0 && /^\p{Script=Han}{2}/u.test(q);
  const possible = new Set(indexed ? pending : files.keys());
  if (indexed) {
    const limit = Math.max(256, files.size * 2);
    const matches = searchPassageCandidates(storage, { bookId, phrases: terms.map(t => t.phrase), mode: "all", limit });
    for (const hit of matches) possible.add(hit.chapterNumber);
    // 高频词触达候选上限时不可把没进窗口的章当成无命中。
    if (matches.length === limit) for (const n of files.keys()) possible.add(n);
  }
  const candidates = [...files.values()].filter(f => number ? f.number === Number(number) : possible.has(f.number) || f.title.toLowerCase().includes(q));
  const results: BookSearchHit[] = [];
  for (let i = 0; i < candidates.length && results.length < count; i += 16) {
    signal?.throwIfAborted();
    const batch = await Promise.all(candidates.slice(i, i + 16).map(async file => {
      const content = await readFile(join(root, file.relativePath), "utf8");
      const title = `第${file.number}章 ${file.title}`;
      const at = content.toLowerCase().indexOf(q);
      if (at < 0 && !number && !title.toLowerCase().includes(q)) return null;
      return { kind: "chapter", id: `chapter:${file.number}`, chapterNumber: file.number, title,
        snippet: excerpt(content, at, q.length), ...(at >= 0 ? { offset: at } : {}) } satisfies BookSearchHit;
    }));
    for (const row of batch) if (row) results.push(row);
  }
  return results;
}

/** 仅供已鉴权的作者视图调用；不同来源交织分页，避免大量章节命中淹没角色和地点。 */
export async function searchBook(input: SearchInput) {
  const { bookId, bookRoot, storage, q, offset, limit, signal } = input;
  const count = offset + limit + 1;
  const needle = q.toLowerCase();
  const matches = (value: string) => value.toLowerCase().includes(needle);
  const snippet = (value: string) => excerpt(value, value.toLowerCase().indexOf(needle), q.length);
  const sources: Record<string, () => Promise<BookSearchHit[]>> = {
    正文: () => chapters(input, count),
    经纬: async () => {
      const { items } = await searchJingwei({ bookId, bookRoot, storage, query: q, limit: count,
        authorView: true, includeUnconfirmed: true, detailLevel: "full" });
      return items.map(row => ({ kind: "entry", id: row.entryId, title: row.title, category: row.category,
        snippet: snippet([...row.aliases, row.contentMd || row.summaryMd].join(" ")) }));
    },
    记忆: async () => {
      const staleChapters = await readInvalidSettlementChapters(storage, bookId, bookRoot);
      const facts = queryNarrativeFactSlotHeads(storage, { bookId, staleChapters });
      const hits: BookSearchHit[] = [];
      for (const fact of facts) {
        if (fact.validUntilChapter != null) continue;
        const text = `${fact.subject} ${fact.predicate} ${fact.object} ${fact.evidenceText ?? ""}`;
        if (!matches(text)) continue;
        hits.push({ kind: "memory", id: fact.id, title: `${fact.subject} · ${fact.predicate}`, snippet: snippet(text),
          ...(fact.sourceChapter ? { chapterNumber: fact.sourceChapter } : {}) });
        if (hits.length >= count) break;
      }
      return hits;
    },
    地图: async () => {
      const { map } = await loadWorldMap(bookRoot);
      const nodes = [...map.maps.map(m => ({ ...m, category: "map", text: m.name })),
        ...map.locations.map(l => ({ ...l, category: "location", text: [l.name, l.summary, ...(l.tags ?? [])].join(" ") }))];
      return nodes.filter(n => matches(n.text)).slice(0, count).map(n => ({ kind: "map", category: n.category,
        id: n.id, title: n.name, snippet: snippet(n.text) }));
    },
    媒体: async () => (await listMediaAssets(bookRoot, { status: "ready" }))
      .filter(a => a.bookId === bookId && matches(`${a.title} ${a.prompt}`)).slice(0, count)
      .map(a => ({ kind: "media", id: a.assetId, title: a.title, snippet: snippet(a.prompt) })),
  };
  const unavailable: string[] = [];
  const groups = await Promise.all(Object.entries(sources).map(async ([name, run]) => {
    try { return await run(); } catch { signal?.throwIfAborted(); unavailable.push(name); return []; }
  }));
  const items: BookSearchHit[] = [];
  for (let i = 0; items.length < count && groups.some(group => i < group.length); i++) {
    for (const group of groups) if (group[i]) items.push(group[i]!);
  }
  return { items: items.slice(offset, offset + limit), nextOffset: items.length >= count ? offset + limit : null, unavailable };
}
