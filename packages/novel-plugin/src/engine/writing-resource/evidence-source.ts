import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CHAPTERS_DIRECTORY, readChapterIndex } from "./chapter-layout.js";
import { createChapterFileResolver } from "./chapter-path-guard.js";

export interface EvidenceSource {
  readonly chapterAvailable: boolean;
  readonly quote?: string;
}

/** 一次请求共用只读目录和最近的正文；不把证据摘录、手标备注直接当成可定位的原文。 */
export async function createEvidenceSourceResolver(bookRoot: string | undefined) {
  const paths = new Map<number, string | null>();
  const resolve = bookRoot ? createChapterFileResolver(join(bookRoot, CHAPTERS_DIRECTORY)) : undefined;
  if (bookRoot) {
    const index = await readChapterIndex(bookRoot, { readOnly: true }).catch(() => []);
    for (const { number, fileName } of index) {
      // 重号时无法保证工作台会打开同一份正文，不能给出定位承诺。
      paths.set(number, paths.has(number) ? null : fileName);
    }
  }
  // 同一章多条证据合并读取。请求可能覆盖长篇全书，不并行打开所有章节，也不永久缓存旧稿。
  const pending = new Map<number, Promise<string | null>>();
  const recent = new Map<number, string | null>();
  let queue = Promise.resolve();
  function chapterText(number: number, path: string) {
    if (recent.has(number)) return Promise.resolve(recent.get(number) ?? null);
    const existing = pending.get(number);
    if (existing) return existing;
    const read = queue.then(() => {
      const verified = resolve?.(path);
      return verified ? readFile(verified, "utf8").catch(() => null) : null;
    });
    pending.set(number, read);
    queue = read.then(text => {
      pending.delete(number);
      if (recent.size >= 8) recent.delete(recent.keys().next().value!);
      recent.set(number, text);
    });
    return read;
  }
  return async (chapterNumber: number, evidenceText?: string | null): Promise<EvidenceSource> => {
    const path = paths.get(chapterNumber);
    if (!path) return { chapterAvailable: false };
    const text = await chapterText(chapterNumber, path);
    if (text === null) return { chapterAvailable: false };
    const quote = evidenceText?.trim();
    const start = quote ? text.indexOf(quote) : -1;
    if (!quote || start < 0 || text.indexOf(quote, start + 1) >= 0) return { chapterAvailable: true };
    return { chapterAvailable: true, quote };
  };
}
