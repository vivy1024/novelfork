import { getStorageDatabase } from "@vivy1024/novelfork-core";
import { Hono } from "hono";
import {
  ChapterTrashError, listTrashedChapters, moveChapterToTrash, purgeTrashedChapter, restoreTrashedChapter,
} from "../engine/chapter-trash/trash-store.js";

export interface CreateChapterTrashRouterOptions {
  readonly resolveBookRoot: (bookId: string) => string;
}

async function readBody(request: { json(): Promise<unknown> }): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ChapterTrashError(400, "CHAPTER_TRASH_INVALID_BODY", "请提供 JSON 对象。");
  }
  return body as Record<string, unknown>;
}

export function createChapterTrashRouter({ resolveBookRoot }: CreateChapterTrashRouterOptions): Hono {
  const app = new Hono();
  const path = "/api/books/:bookId/chapter-trash";

  app.onError((error, c) => {
    if (!(error instanceof ChapterTrashError)) throw error;
    return c.json({
      error: { code: error.code, message: error.message },
      explanation: {
        whatHappened: error.message,
        whyItMatters: error.code === "CHAPTER_TRASH_RESTORE_CONFLICT" ? "直接恢复可能覆盖现有章节或旁批。" : "贸然继续可能改错章节或丢失书稿数据。",
        suggestedAction: error.code === "CHAPTER_TRASH_RESTORE_CONFLICT" ? "检查目标位置后覆盖恢复，或另存为未占用的新章。" : "刷新目录，检查条目和文件状况后再试。",
      },
    }, error.statusCode);
  });

  app.get(path, async (c) => c.json({ entries: await listTrashedChapters(resolveBookRoot(c.req.param("bookId"))) }));
  app.post(path, async (c) => {
    const { chapterNumber, relativePath } = await readBody(c.req);
    if ((chapterNumber !== undefined && typeof chapterNumber !== "number") || (relativePath !== undefined && typeof relativePath !== "string")) {
      throw new ChapterTrashError(400, "CHAPTER_TRASH_INVALID_BODY", "章号应为数字，章节相对路径应为文本。");
    }
    const bookId = c.req.param("bookId");
    const entry = await moveChapterToTrash(resolveBookRoot(bookId), { chapterNumber, relativePath }, { bookId, storage: getStorageDatabase() });
    return c.json({ entry }, 201);
  });
  app.post(`${path}/:trashId/restore`, async (c) => {
    const { overwrite, newChapterNumber } = await readBody(c.req);
    if ((overwrite !== undefined && typeof overwrite !== "boolean") || (newChapterNumber !== undefined && typeof newChapterNumber !== "number")) {
      throw new ChapterTrashError(400, "CHAPTER_TRASH_INVALID_BODY", "请正确填写覆盖选项或另存的章号。");
    }
    const bookId = c.req.param("bookId");
    const entry = await restoreTrashedChapter(resolveBookRoot(bookId), c.req.param("trashId"), { overwrite, newChapterNumber }, { bookId, storage: getStorageDatabase() });
    return c.json({ entry });
  });
  app.delete(`${path}/:trashId`, async (c) => {
    const bookId = c.req.param("bookId");
    const entry = await purgeTrashedChapter(resolveBookRoot(bookId), c.req.param("trashId"), { bookId, storage: getStorageDatabase() });
    return c.json({ entry });
  });
  return app;
}
