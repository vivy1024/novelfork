/**
 * 叙事结构聚合路由（Narrative Structure Aggregate Route）。
 *
 * GET /api/books/:bookId/narrative-structure
 * 一次请求返回卷、章、场景、剧情线、挂载关系、伏笔债务、实体的全书结构快照。
 */

import { Hono } from "hono";
import { getStorageDatabase, isSafeBookId, type StorageDatabase } from "@vivy1024/novelfork-core";

import { readForeshadowEvidence } from "../engine/narrative-taxonomy/foreshadow-evidence.js";
import { buildNarrativeStructure, type NarrativeChapterFileInput } from "../engine/narrative-taxonomy/narrative-structure.js";
import { readChapterIndex } from "../engine/writing-resource/chapter-layout.js";
import { foreshadowDebtThresholdsForBook, type ForeshadowDebtThresholds } from "../engine/narrative-taxonomy/foreshadow-debts.js";
import { loadForeshadowDebtThresholds } from "../engine/narrative-taxonomy/foreshadow-debts-load.js";
import { ensureNarrativeMemorySchema } from "../engine/narrative-memory/storage.js";

export interface NarrativeStructureRouterOptions {
  readonly storage?: StorageDatabase;
  /** 全书快照在配置缺失时仍可用默认阈值；证据接口须先核实书籍归属。 */
  readonly loadBookConfig?: (bookId: string) => Promise<Record<string, unknown> & { readonly id?: string }>;
  /**
   * 服务端可信书籍目录。正式章节存在 chapters/index.json；不提供时只能读到 writing_resource
   * 里的旧行，新书会显示 0 章。
   */
  readonly resolveBookRoot?: (bookId: string) => string;
}

async function readChapterFiles(
  resolveBookRoot: ((bookId: string) => string) | undefined,
  bookId: string,
): Promise<NarrativeChapterFileInput[]> {
  if (!resolveBookRoot) return [];
  // 索引读不到（新书还没有 chapters/）就是没有章节文件，回到旧表，不让整份快照失败。
  try {
    const index = await readChapterIndex(resolveBookRoot(bookId));
    return index.map((entry) => ({ number: entry.number, title: entry.title, wordCount: entry.wordCount }));
  } catch {
    return [];
  }
}

/**
 * 伏笔阈值：有可信书根时按本书节奏档案（含写作法锚点层）；没有书根时只能按 book.json 同步换算。
 * 都读不到时按规则默认，不让整份快照失败。
 */
async function resolveForeshadowThresholds(
  resolveBookRoot: ((bookId: string) => string) | undefined,
  bookId: string,
  db: StorageDatabase,
  bookConfig: object | null,
): Promise<ForeshadowDebtThresholds> {
  let bookRoot: string | undefined;
  try {
    bookRoot = resolveBookRoot?.(bookId);
  } catch {
    bookRoot = undefined;
  }
  if (!bookRoot) return foreshadowDebtThresholdsForBook(bookConfig);
  return loadForeshadowDebtThresholds(bookId, bookRoot, db, bookConfig ? { bookConfig } : {});
}

export function createNarrativeStructureRouter(options: NarrativeStructureRouterOptions = {}): Hono {
  const app = new Hono();
  const storage = () => options.storage ?? getStorageDatabase();

  app.get("/api/books/:bookId/narrative-structure", async (c) => {
    const bookId = c.req.param("bookId");
    if (!bookId?.trim()) {
      return c.json({ error: "invalid-book-id", summary: "bookId 不能为空。" }, 400);
    }

    // 书籍配置缺失或损坏不该拖垮整份结构快照：阈值回到节奏档案规则默认即可。
    let bookConfig: object | null = null;
    try {
      bookConfig = (await options.loadBookConfig?.(bookId)) ?? null;
    } catch {
      bookConfig = null;
    }

    try {
      const chapterFiles = await readChapterFiles(options.resolveBookRoot, bookId);
      const db = storage();
      ensureNarrativeMemorySchema(db);
      const foreshadowThresholds = await resolveForeshadowThresholds(options.resolveBookRoot, bookId, db, bookConfig);
      const payload = buildNarrativeStructure(db, bookId, {
        foreshadowThresholds,
        chapterFiles,
      });
      return c.json(payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json(
        { error: "narrative-structure-read-failed", summary: "读取全书叙事结构失败。", detail: message },
        500,
      );
    }
  });

  app.get("/api/books/:bookId/narrative-structure/foreshadowing/:entryId/evidence", async (c) => {
    c.header("Cache-Control", "no-store");
    const { bookId, entryId } = c.req.param();
    const fail = (status: 400 | 404 | 500 | 503, error: string, explanation: string) =>
      c.json({ ok: false, error, summary: explanation, explanation }, status);
    if (!isSafeBookId(bookId)) return fail(400, "invalid-book-id", "书籍 ID 不合法，请从书架重新打开这本书。");
    if (!entryId.trim() || entryId.trim() !== entryId || /[\\/\0]/u.test(entryId)) {
      return fail(400, "invalid-entry-id", "伏笔条目 ID 不合法，请从伏笔中心重新选择。");
    }
    // 这是作者接口，不能忽略视角等查询条件后静默返回全书证据。
    const links = c.req.queries("includeLinks");
    if (Object.keys(c.req.query()).some((key) => key !== "chapter" && key !== "includeLinks")
      || (links && (links.length !== 1 || links[0] !== "1"))) {
      return fail(400, "invalid-query", "伏笔证据仅用于作者工作台，只能指定截止章 chapter 或用 includeLinks=1 查看关联。");
    }
    const raw = c.req.queries("chapter");
    const chapter = raw ? Number(raw[0]) : undefined;
    if (raw && (raw.length !== 1 || !/^[1-9]\d*$/u.test(raw[0]!) || !Number.isSafeInteger(chapter))) {
      return fail(400, "invalid-chapter", "截止章 chapter 必须是一个正整数，请检查章号。");
    }
    if (!options.loadBookConfig || !options.resolveBookRoot) {
      return fail(503, "book-config-unavailable", "未配置可信书籍读取服务，无法核验伏笔来源，请检查服务配置。");
    }
    let bookRoot: string;
    try {
      const config = await options.loadBookConfig(bookId);
      if (config?.id !== bookId) return fail(404, "book-not-found", "找不到匹配的书籍配置，请从书架重新打开这本书。");
      bookRoot = options.resolveBookRoot(bookId);
      if (!bookRoot?.trim()) throw new Error("book-root-unavailable");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return fail(404, "book-not-found", "找不到这本书的配置，请从书架重新打开这本书。");
      }
      return fail(503, "book-config-unavailable", "无法读取书籍配置或目录，请检查这本书是否可用后重试。");
    }
    try {
      const result = await readForeshadowEvidence(storage(), bookId, bookRoot, entryId, chapter, links?.[0] === "1");
      if (!result) return fail(404, "foreshadow-not-found", "本书中没有可用的这条伏笔，请刷新伏笔中心后重新选择。");
      return c.json(result);
    } catch {
      return fail(500, "foreshadow-evidence-read-failed", "读取伏笔证据失败，请检查章节索引和本书数据后重试。");
    }
  });

  return app;
}
