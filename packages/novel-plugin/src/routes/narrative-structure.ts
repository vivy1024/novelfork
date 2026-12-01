/**
 * 叙事结构聚合路由（Narrative Structure Aggregate Route）。
 *
 * GET /api/books/:bookId/narrative-structure
 * 一次请求返回卷、章、场景、剧情线、挂载关系、伏笔债务、实体的全书结构快照。
 */

import { Hono } from "hono";
import { getStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core";

import { buildNarrativeStructure, type NarrativeChapterFileInput } from "../engine/narrative-taxonomy/narrative-structure.js";
import { readChapterIndex } from "../engine/writing-resource/chapter-layout.js";
import { foreshadowDebtThresholdsForBook, type ForeshadowDebtThresholds } from "../engine/narrative-taxonomy/foreshadow-debts.js";
import { loadForeshadowDebtThresholds } from "../engine/narrative-taxonomy/foreshadow-debts-load.js";
import { ensureNarrativeMemorySchema } from "../engine/narrative-memory/storage.js";

export interface NarrativeStructureRouterOptions {
  readonly storage?: StorageDatabase;
  /** 读取 book.json；用于取作者设置的伏笔阈值。不提供或读取失败时用默认阈值。 */
  readonly loadBookConfig?: (bookId: string) => Promise<{ readonly foreshadowDebtThresholds?: unknown }>;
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

  return app;
}
