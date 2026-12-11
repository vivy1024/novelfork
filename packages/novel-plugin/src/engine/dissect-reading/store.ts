/**
 * 全局共享拆书中心的存储编排：
 * - 拆书库解析：优先当前书 story/dissect-library，其次同机兄弟书的拆书库（跨书全局共享），
 *   完全兼容已有单书拆书数据（目录结构与 _meta.json 不变）；
 * - 章节正文加载：_sections.json 直读或 _source.txt 重新切章，带 LRU 缓存避免千章书每次重扫；
 * - 精读会话、《证据档案》、精读记录的读写（全部经过双重哈希手改保护）。
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";

import { splitChapters } from "@vivy1024/novelfork-core";

import { parseEvidenceLog, serializeEvidenceLog, type EvidenceLog } from "./evidenceLog.js";
import { checkArtifactStatus, writeProtectedArtifact } from "./protectedWrite.js";
import { DEFAULT_READING_METHOD_CARD, clampMethodCard } from "./methodCard.js";
import { extractParagraphs, type NumberedParagraph } from "./paragraphs.js";

export const DISSECT_LIBRARY_DIR = join("story", "dissect-library");
const ARTIFACT_MANIFEST = "_artifacts.json";
const READING_DIR = "精读";
const EVIDENCE_FILE = "证据档案.md";
const SESSION_FILE = "session.json";
const RECORD_DIR = "records";

// ─── 拆书库解析（跨书全局共享） ─────────────────────────────────────────────

export interface DissectBookLocation {
  /** 书名（拆书库目录名）。 */
  readonly bookTitle: string;
  /** 拆书库内该书目录的绝对路径。 */
  readonly bookDir: string;
  /** 拥有该拆书库的书籍根目录绝对路径。 */
  readonly ownerRoot: string;
  /** novel | knowledge。 */
  readonly kind: "novel" | "knowledge";
  /** 发现来源：current-book 当前书 | shared 兄弟书全局共享。 */
  readonly scope: "current-book" | "shared";
  readonly totalChapters: number;
  readonly category?: string;
}

interface DissectMetaLite {
  readonly bookTitle?: string;
  readonly bookKind?: string;
  readonly totalChapters?: number;
  readonly category?: string;
}

async function readMetaLite(bookDir: string): Promise<DissectMetaLite | null> {
  try {
    return JSON.parse(await readFile(join(bookDir, "_meta.json"), "utf8")) as DissectMetaLite;
  } catch {
    return null;
  }
}

async function scanLibraryRoot(libraryRootAbs: string, ownerRootAbs: string, scope: "current-book" | "shared"): Promise<DissectBookLocation[]> {
  const out: DissectBookLocation[] = [];
  for (const kindDir of ["小说", "知识书"] as const) {
    let entries: import("node:fs").Dirent[] = [];
    try {
      entries = await readdir(join(libraryRootAbs, kindDir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const bookDir = join(libraryRootAbs, kindDir, entry.name);
      const meta = await readMetaLite(bookDir);
      if (!meta) continue;
      out.push({
        bookTitle: meta.bookTitle ?? entry.name,
        bookDir,
        ownerRoot: ownerRootAbs,
        kind: (meta.bookKind ?? (kindDir === "知识书" ? "knowledge" : "novel")) === "knowledge" ? "knowledge" : "novel",
        scope,
        totalChapters: typeof meta.totalChapters === "number" ? meta.totalChapters : 0,
        ...(meta.category ? { category: meta.category } : {}),
      });
    }
  }
  return out;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 列出可全局共享的拆书库书籍：
 * 1. 当前书的 story/dissect-library（兼容已有单书拆书数据）；
 * 2. 兄弟书的拆书库——当前书位于受控 books 根内时（<booksRoot>/<x>/<bookId> 结构），
 *    扫描同级书籍目录；绑在外部仓库的书不盲扫磁盘，只共享受控根内的库。
 */
export async function listSharedDissectBooks(bookRoot: string): Promise<DissectBookLocation[]> {
  const ownerRootAbs = resolve(bookRoot);
  const merged = new Map<string, DissectBookLocation>();

  const currentLibrary = join(ownerRootAbs, DISSECT_LIBRARY_DIR);
  for (const location of await scanLibraryRoot(currentLibrary, ownerRootAbs, "current-book")) {
    merged.set(location.bookTitle, location);
  }

  // 兄弟书扫描：booksRoot = dirname(dirname(bookRoot))（<booksRoot>/<子目录>/<书> 或 <booksRoot>/<书> 两种深度都试）。
  const candidateRoots = [dirname(ownerRootAbs), dirname(dirname(ownerRootAbs))];
  const scanned = new Set<string>();
  for (const maybeBooksRoot of candidateRoots) {
    if (scanned.has(maybeBooksRoot) || !maybeBooksRoot || maybeBooksRoot === ownerRootAbs) continue;
    scanned.add(maybeBooksRoot);
    let entries: import("node:fs").Dirent[] = [];
    try {
      entries = await readdir(maybeBooksRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    // 防御：目录下没有第二本书时无需继续（避免扫到无关大目录）。
    const bookDirs = entries.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith("."));
    if (bookDirs.length < 1) continue;
    for (const entry of bookDirs) {
      const childRoot = join(maybeBooksRoot, entry.name);
      if (resolve(childRoot) === ownerRootAbs) continue;
      // 只认「本身就是书」或「书的直接父目录」两层结构内的拆书库，最多下钻一层。
      for (const candidateRoot of [childRoot]) {
        const library = join(candidateRoot, DISSECT_LIBRARY_DIR);
        if (!(await isDirectory(library))) continue;
        for (const location of await scanLibraryRoot(library, candidateRoot, "shared")) {
          if (!merged.has(location.bookTitle)) merged.set(location.bookTitle, location);
        }
      }
      // 下钻一层（<booksRoot>/<分组>/<书>）。
      try {
        const subEntries = await readdir(childRoot, { withFileTypes: true });
        for (const sub of subEntries) {
          if (!sub.isDirectory() || sub.isSymbolicLink() || sub.name.startsWith(".")) continue;
          const subRoot = join(childRoot, sub.name);
          if (resolve(subRoot) === ownerRootAbs) continue;
          const library = join(subRoot, DISSECT_LIBRARY_DIR);
          if (!(await isDirectory(library))) continue;
          for (const location of await scanLibraryRoot(library, subRoot, "shared")) {
            if (!merged.has(location.bookTitle)) merged.set(location.bookTitle, location);
          }
        }
      } catch {
        // 单本书扫描失败不影响全局。
      }
    }
    // 已经找到任何共享库就不再继续向更外层扫（booksRoot 一般两种深度只命中一种）。
    if ([...merged.values()].some((location) => location.scope === "shared")) break;
  }
  return [...merged.values()].sort((a, b) => a.bookTitle.localeCompare(b.bookTitle, "zh-CN"));
}

/** 按书名定位拆书库；找不到返回 null。 */
export async function resolveDissectBook(bookRoot: string, bookTitle: string): Promise<DissectBookLocation | null> {
  const wanted = bookTitle.trim();
  if (!wanted) return null;
  const books = await listSharedDissectBooks(bookRoot);
  return books.find((book) => book.bookTitle === wanted) ?? null;
}

// ─── 章节正文加载（带 LRU 缓存） ────────────────────────────────────────────

export interface DissectChapterText {
  readonly ordinal: number;
  readonly title: string;
  readonly text: string;
  readonly words: number;
}

interface ChapterCacheEntry {
  readonly key: string;
  readonly chapters: DissectChapterText[];
}

const chapterCache = new Map<string, ChapterCacheEntry>();
const CHAPTER_CACHE_LIMIT = 4;

function cacheGet(key: string): DissectChapterText[] | undefined {
  const entry = chapterCache.get(key);
  if (!entry) return undefined;
  chapterCache.delete(key);
  chapterCache.set(key, entry);
  return entry.chapters;
}

function cacheSet(key: string, chapters: DissectChapterText[]): void {
  chapterCache.delete(key);
  chapterCache.set(key, { key, chapters });
  while (chapterCache.size > CHAPTER_CACHE_LIMIT) {
    const oldest = chapterCache.keys().next().value;
    if (oldest === undefined) break;
    chapterCache.delete(oldest);
  }
}

/** 切章（轻量版，不做量化分析，只保证与建库同一套分章规则与章号）。 */
function lightSplitChapters(sourceText: string): DissectChapterText[] {
  const normalized = sourceText.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const split = splitChapters(normalized);
  const raw = split.length > 0
    ? split
    : (() => {
        const headings = [
          ...normalized.matchAll(/^(?:#{1,4}\s*)?(?:第[零〇一二两三四五六七八九十百千万\d]+[章节回](?:[^\n]{0,100})|Chapter\s+\d+[^\n]{0,100})\s*$/gim),
        ];
        return headings.length
          ? headings.map((hit, index) => ({
              title: hit[0]!.replace(/^#+\s*/, "").trim(),
              content: normalized.slice((hit.index ?? 0) + hit[0].length, headings[index + 1]?.index ?? normalized.length).trim(),
            }))
          : [{ title: "正文", content: normalized.trim() }];
      })();
  return raw.map((chapter, index) => {
    const text = chapter.content.trim();
    return {
      ordinal: index + 1,
      title: chapter.title || `第${index + 1}章`,
      text,
      words: text.replace(/\s/g, "").length,
    };
  });
}

interface StoredSection {
  readonly ordinal: number;
  readonly title: string;
  readonly text: string;
}

/**
 * 加载拆书库整本书的章节正文：
 * - 知识书/新版小说库有 `_sections.json` 时直读；
 * - 否则用 `_source.txt` 轻量重切（与建库同一套 splitChapters，章号一致）；
 * - 结果按 (bookDir, sourceHash) 缓存，千章书只在第一次付出代价。
 */
export async function loadDissectChapters(location: DissectBookLocation): Promise<DissectChapterText[]> {
  const sectionsPath = join(location.bookDir, "_sections.json");
  const sourcePath = join(location.bookDir, "_source.txt");

  // 直读 _sections.json（知识书天然有；小说库若有也优先——它建库时就是按同一套切分写的）。
  try {
    const raw = await readFile(sectionsPath, "utf8");
    const parsed = JSON.parse(raw) as { sections?: StoredSection[] };
    if (Array.isArray(parsed.sections) && parsed.sections.length > 0) {
      const key = `${location.bookDir}:sections:${createHash("sha256").update(raw).digest("hex").slice(0, 16)}`;
      const cached = cacheGet(key);
      if (cached) return cached;
      const chapters = parsed.sections.map((section) => ({
        ordinal: section.ordinal,
        title: section.title,
        text: section.text.trim(),
        words: section.text.replace(/\s/g, "").length,
      }));
      cacheSet(key, chapters);
      return chapters;
    }
  } catch {
    // 没有 _sections.json 走原文重切。
  }

  let sourceText: string;
  try {
    sourceText = await readFile(sourcePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const key = `${location.bookDir}:source:${createHash("sha256").update(sourceText).digest("hex").slice(0, 16)}`;
  const cached = cacheGet(key);
  if (cached) return cached;
  const chapters = lightSplitChapters(sourceText);
  cacheSet(key, chapters);
  return chapters;
}

/** 单章正文 + 段落切分。 */
export async function loadChapterParagraphs(
  location: DissectBookLocation,
  ordinal: number,
): Promise<{ chapter: DissectChapterText; paragraphs: NumberedParagraph[] } | null> {
  const chapters = await loadDissectChapters(location);
  const chapter = chapters.find((item) => item.ordinal === ordinal);
  if (!chapter) return null;
  return { chapter, paragraphs: extractParagraphs(chapter.text) };
}

// ─── 手改保护的产物读写 ─────────────────────────────────────────────────────

function manifestPath(bookDir: string): string {
  return join(bookDir, READING_DIR, ARTIFACT_MANIFEST);
}

function readingDir(bookDir: string): string {
  return join(bookDir, READING_DIR);
}

export function evidenceFilePath(bookDir: string): string {
  return join(readingDir(bookDir), EVIDENCE_FILE);
}

export function sessionFilePath(bookDir: string): string {
  return join(readingDir(bookDir), SESSION_FILE);
}

/** 精读批注成品路径：精读/批注/第NNNN章.md。 */
export function annotationFilePath(bookDir: string, ordinal: number): string {
  return join(readingDir(bookDir), "批注", `第${String(ordinal).padStart(4, "0")}章.md`);
}

/** 精读结构化记录路径：精读/records/第NNNN章.json。 */
export function recordFilePath(bookDir: string, ordinal: number): string {
  return join(readingDir(bookDir), RECORD_DIR, `第${String(ordinal).padStart(4, "0")}章.json`);
}

export interface ProtectedWriteOutcome {
  readonly written: boolean;
  readonly skippedUserModified: boolean;
  readonly backupPath?: string;
}

async function writeArtifact(
  bookDir: string,
  absPath: string,
  content: string,
  kind: string,
  forceOverwriteUserEdits: boolean | undefined,
): Promise<ProtectedWriteOutcome> {
  const result = await writeProtectedArtifact(absPath, content, manifestPath(bookDir), {
    kind,
    ...(forceOverwriteUserEdits !== undefined ? { forceOverwriteUserEdits } : {}),
  });
  return {
    written: result.written,
    skippedUserModified: result.skippedUserModified,
    ...(result.backupPath ? { backupPath: result.backupPath } : {}),
  };
}

/** 读《证据档案》（没有则返回空档案）。 */
export async function loadEvidenceLog(bookDir: string): Promise<EvidenceLog> {
  try {
    return parseEvidenceLog(await readFile(evidenceFilePath(bookDir), "utf8"));
  } catch {
    return { hits: [], rereads: [] };
  }
}

/** 写《证据档案》（机器台账，始终可更新；作者删行是合法的——删行后文件哈希变化，但证据档案豁免手改保护，以文件内容为准）。 */
export async function saveEvidenceLog(bookDir: string, log: EvidenceLog, bookTitle: string): Promise<void> {
  const content = serializeEvidenceLog(log, { bookTitle });
  // 证据档案豁免手改保护：它是「查证一次、全书可用」的共享台账，
  // 作者手动删行本身就是有效的否决操作，不需要 force 语义。
  const result = await writeProtectedArtifact(evidenceFilePath(bookDir), content, manifestPath(bookDir), {
    kind: "evidence",
    forceOverwriteUserEdits: true,
  });
  void result;
}

// ─── 精读会话状态 ───────────────────────────────────────────────────────────

export interface ReadingSession {
  readonly version: 1;
  /** 下一章待精读的章序（cursor 之后的进度指针）。 */
  readonly cursor: number;
  /** 精读停止章序（0 = 不限）。 */
  readonly stopAt: number;
  readonly startedAt: string;
  readonly updatedAt: string;
  /** 已完成的章序清单（含非顺序重读）。 */
  readonly completedOrdinals: readonly number[];
}

export function defaultReadingSession(totalChapters: number): ReadingSession {
  const now = new Date().toISOString();
  return { version: 1, cursor: 0, stopAt: totalChapters, startedAt: now, updatedAt: now, completedOrdinals: [] };
}

export async function loadReadingSession(bookDir: string, totalChapters: number): Promise<{ session: ReadingSession; created: boolean }> {
  try {
    const parsed = JSON.parse(await readFile(sessionFilePath(bookDir), "utf8")) as ReadingSession;
    if (parsed && parsed.version === 1 && typeof parsed.cursor === "number") {
      return { session: { ...parsed, completedOrdinals: Array.isArray(parsed.completedOrdinals) ? parsed.completedOrdinals : [] }, created: false };
    }
  } catch {
    // 不存在或损坏都按新会话处理（保守，不丢文件——损坏文件留着，写会话时才覆盖）。
  }
  return { session: defaultReadingSession(totalChapters), created: true };
}

export async function saveReadingSession(bookDir: string, session: ReadingSession): Promise<void> {
  await writeArtifact(bookDir, sessionFilePath(bookDir), `${JSON.stringify({ ...session, updatedAt: new Date().toISOString() }, null, 2)}\n`, "session", true);
}

// ─── 精读记录与成品落盘 ─────────────────────────────────────────────────────

export interface SaveReadingArtifactsInput {
  readonly bookDir: string;
  readonly ordinal: number;
  readonly markdown: string;
  readonly record: unknown;
  readonly forceOverwriteUserEdits?: boolean;
}

export interface SaveReadingArtifactsResult {
  readonly annotation: ProtectedWriteOutcome & { path: string };
  readonly record: ProtectedWriteOutcome & { path: string };
  readonly userModified: boolean;
}

/** 精读成品（md）与结构化记录（json）双落盘，双双过手改保护。 */
export async function saveReadingArtifacts(input: SaveReadingArtifactsInput): Promise<SaveReadingArtifactsResult> {
  const annotationPath = annotationFilePath(input.bookDir, input.ordinal);
  const recordPath = recordFilePath(input.bookDir, input.ordinal);
  const [annotation, record] = await Promise.all([
    writeArtifact(input.bookDir, annotationPath, input.markdown, "reading-annotation", input.forceOverwriteUserEdits),
    writeArtifact(input.bookDir, recordPath, `${JSON.stringify(input.record, null, 2)}\n`, "reading-record", input.forceOverwriteUserEdits),
  ]);
  return {
    annotation: { ...annotation, path: annotationPath },
    record: { ...record, path: recordPath },
    userModified: annotation.skippedUserModified || record.skippedUserModified,
  };
}

/** 检查某章成品是否被作者手改过（重跑前给模型/界面提示）。 */
export async function checkReadingArtifactStatus(bookDir: string, ordinal: number): Promise<{ annotationModified: boolean; recordModified: boolean }> {
  const { readArtifactManifest } = await import("./protectedWrite.js");
  const manifest = await readArtifactManifest(manifestPath(bookDir));
  const [annotation, record] = await Promise.all([
    checkArtifactStatus(annotationFilePath(bookDir, ordinal), manifest),
    checkArtifactStatus(recordFilePath(bookDir, ordinal), manifest),
  ]);
  return { annotationModified: annotation.userModified, recordModified: record.userModified };
}

/** 读已保存的精读结构化记录（横评统计账本用）。 */
export async function loadReadingRecord(bookDir: string, ordinal: number): Promise<{
  readonly ordinal: number;
  readonly words: number;
  readonly paragraphs: number;
  readonly loadBearing: number;
  readonly keySentences: number;
} | null> {
  try {
    const parsed = JSON.parse(await readFile(recordFilePath(bookDir, ordinal), "utf8")) as {
      stats?: { words?: number; paragraphs?: number; loadBearing?: number; keySentences?: number };
    };
    if (!parsed?.stats) return null;
    return {
      ordinal,
      words: parsed.stats.words ?? 0,
      paragraphs: parsed.stats.paragraphs ?? 0,
      loadBearing: parsed.stats.loadBearing ?? 0,
      keySentences: parsed.stats.keySentences ?? 0,
    };
  } catch {
    return null;
  }
}

/** 列出已完成的精读记录章序。 */
export async function listReadingRecordOrdinals(bookDir: string): Promise<number[]> {
  try {
    const entries = await readdir(join(readingDir(bookDir), RECORD_DIR), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => Number(entry.name.replace(/^第0*(\d+)章\.json$/, "$1")))
      .filter((value) => Number.isSafeInteger(value) && value >= 1)
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
}

// ─── 方法卡（全局共享，一份） ───────────────────────────────────────────────

function globalMethodCardDir(): string {
  // 全局共享精读中心的方法卡放在全局数据目录，跨所有书共用一份；
  // 惰性计算保证测试用 NOVELFORK_HOME 隔离。
  const fromEnv = typeof process !== "undefined" ? process.env?.NOVELFORK_HOME?.trim() : undefined;
  const base = fromEnv ? resolve(fromEnv) : join((process.env.HOME ?? process.env.USERPROFILE ?? "."), ".novelfork");
  return join(base, "dissect-reading");
}

/**
 * 读《精读方法卡》：全局一份，作者可以自由修改；
 * 不存在时按默认稿写入一次（绝不覆盖已有文件）；任何异常都回落到默认稿。
 */
export async function loadGlobalMethodCard(): Promise<{ text: string; source: "file" | "created" | "default"; path: string }> {
  const cardPath = join(globalMethodCardDir(), "精读方法卡.md");
  const fallback = clampMethodCard(DEFAULT_READING_METHOD_CARD);
  try {
    const content = await readFile(cardPath, "utf8");
    const body = content.trim();
    return { text: clampMethodCard(body || DEFAULT_READING_METHOD_CARD), source: "file", path: cardPath };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return { text: fallback, source: "default", path: cardPath };
    }
  }
  try {
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(globalMethodCardDir(), { recursive: true });
    await writeFile(cardPath, DEFAULT_READING_METHOD_CARD, { encoding: "utf8", flag: "wx" });
    return { text: fallback, source: "created", path: cardPath };
  } catch {
    // 并发创建冲突或权限问题都照用默认稿。
    return { text: fallback, source: "default", path: cardPath };
  }
}
