import { Hono } from "hono";

import {
  ChapterAnnotationsError,
  parseAnnotationChapterNumber,
  readChapterAnnotations,
  saveChapterAnnotations,
  type ChapterAnnotationsErrorCode,
} from "../engine/chapter-annotations/store.js";

export interface CreateChapterAnnotationsRouterOptions {
  /** 书根只经服务端可信绑定解析；前端只给 bookId 与章号。 */
  readonly resolveBookRoot: (bookId: string) => string;
}

const ERROR_CODES: ReadonlySet<ChapterAnnotationsErrorCode> = new Set([
  "CHAPTER_ANNOTATIONS_INVALID_CHAPTER",
  "CHAPTER_ANNOTATIONS_INVALID_BODY",
  "CHAPTER_ANNOTATIONS_TOO_MANY",
  "CHAPTER_ANNOTATIONS_PATH_OUTSIDE_BOOK",
  "CHAPTER_ANNOTATIONS_REVISION_CONFLICT",
  "CHAPTER_ANNOTATIONS_CHAPTER_MISSING",
  "CHAPTER_ANNOTATIONS_MANUSCRIPT_CHANGED",
  "CHAPTER_ANNOTATIONS_UNREADABLE",
]);

/** 按 code 识别拒绝（不依赖 instanceof 的模块同一性），错误体结构与 routes/writing-layers.ts 一致。 */
function errorResponse(error: unknown) {
  if (!(error instanceof Error)) return null;
  const candidate = error as Partial<ChapterAnnotationsError>;
  if (typeof candidate.code !== "string" || !ERROR_CODES.has(candidate.code) || !candidate.explanation) return null;
  return {
    status: (candidate.statusCode ?? 400) as 400 | 403 | 409 | 422 | 503,
    body: {
      error: { code: candidate.code, message: error.message },
      explanation: candidate.explanation,
      ...(candidate.details?.currentRevision ? { currentRevision: candidate.details.currentRevision } : {}),
    },
  };
}

function invalidBody(reason: string): ChapterAnnotationsError {
  return new ChapterAnnotationsError("CHAPTER_ANNOTATIONS_INVALID_BODY", 400, {
    whatHappened: `旁批保存请求不完整（${reason}），没有写入任何文件。`,
    whyItMatters: "整章覆盖保存必须带上完整的旁批列表和读取时的 revision，缺一项都可能误删或覆盖别处的改动。",
    suggestedAction: "刷新页面重新打开这一章后再改；问题持续时反馈给开发者。",
  });
}

/**
 * 章节旁批：按书按章读写 `<书根>/story/annotations/chapter-NNNN.json`。
 *
 * - GET 零写入：文件不存在返回空列表，revision 同时区分章位是否已换稿。
 * - PUT 整章覆盖：body `{ annotations, revision }`，revision 必须是读取时拿到的值，不一致返回 409。
 */
export function createChapterAnnotationsRouter(options: CreateChapterAnnotationsRouterOptions): Hono {
  const app = new Hono();

  app.onError((error, c) => {
    const response = errorResponse(error);
    if (response) return c.json(response.body, response.status);
    throw error;
  });

  app.get("/api/books/:bookId/chapters/:chapterNumber/annotations", async (c) => {
    const bookId = c.req.param("bookId");
    const chapterNumber = parseAnnotationChapterNumber(c.req.param("chapterNumber"));
    const snapshot = await readChapterAnnotations(options.resolveBookRoot(bookId), chapterNumber);
    return c.json({ bookId, ...snapshot });
  });

  app.put("/api/books/:bookId/chapters/:chapterNumber/annotations", async (c) => {
    const bookId = c.req.param("bookId");
    const chapterNumber = parseAnnotationChapterNumber(c.req.param("chapterNumber"));
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw invalidBody("请求体不是 JSON 对象");
    if (!Array.isArray(body.annotations)) throw invalidBody("缺少 annotations 数组");
    if (typeof body.revision !== "string" || !body.revision) throw invalidBody("缺少 revision");
    const snapshot = await saveChapterAnnotations(options.resolveBookRoot(bookId), chapterNumber, {
      annotations: body.annotations,
      baseRevision: body.revision,
    });
    return c.json({ bookId, ...snapshot });
  });

  return app;
}
