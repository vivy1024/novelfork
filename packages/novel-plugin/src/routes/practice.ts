/**
 * 刻意练笔工坊 + 输入法词库导出路由：
 *
 * - GET  /api/books/:bookId/practice/prompts
 *        手写种子题库（出题透明化：题从哪来作者看得见）。
 * - POST /api/books/:bookId/practice/sessions
 *        开题：{ topic?, techniqueHint?, referenceBookTitle?/bookTitle?, draft? }，
 *        返回题目卡（含脱敏素材卡）与会话编号；带 draft 时顺带存初稿并下发看稿协议。
 * - POST /api/books/:bookId/practice/sessions/:id/drafts
 *        交稿：{ draft }。轮次由会话状态决定（有看稿 → 第二稿），返回双视角看稿协议。
 * - POST /api/books/:bookId/practice/sessions/:id/review
 *        存看稿：{ review }。宿主结构校验（两视角齐全/各一追问/只改一件事/禁替写），
 *        不合格 422 原样打回并附 problems。
 * - GET  /api/books/:bookId/practice/sessions
 *        练笔历史列表。
 * - GET  /api/books/:bookId/practice/sessions/:id
 *        单次练笔详情 + 前后稿对照。
 * - GET  /api/books/:bookId/ime-dictionary?format=sogou|rime
 *        导出当前书经纬专名（正名+别名去重）输入法词库，文本 + Content-Disposition 下载。
 *
 * NO_GHOSTWRITING：路由只出题、存稿、校验看稿——正文永远作者写。
 * 书根只走服务端可信解析（resolveBookRoot），bookId 先过 isSafeBookId。
 */
import { Hono } from "hono";
import { getStorageDatabase, isSafeBookId, type StorageDatabase } from "@vivy1024/novelfork-core";

import {
  handlePracticeDelete,
  handlePracticeDraft,
  handlePracticeOpen,
  handlePracticeReview,
  handlePracticeSession,
  handlePracticeSessions,
  listPracticeSeeds,
} from "../handlers/practice.js";
import {
  exportRimeDictYaml,
  exportSogouTxt,
  loadImeEntryInputs,
  normalizeImeFormat,
} from "../engine/practice/index.js";

export interface CreatePracticeRouterOptions {
  readonly storage?: StorageDatabase;
  /** 服务端可信的书根解析（必选：练笔记录读写只走这条路）。 */
  readonly resolveBookRoot: (bookId: string) => string;
}

function failure(code: string, explanation: string, extra?: Record<string, unknown>) {
  return { code, summary: explanation, explanation, ...(extra ?? {}) };
}

export function createPracticeRouter(options: CreatePracticeRouterOptions): Hono {
  const app = new Hono();
  const storageOf = () => {
    try {
      return options.storage ?? getStorageDatabase();
    } catch {
      return undefined;
    }
  };

  const resolveBook = (c: { req: { param: (key: string) => string } }) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return { error: failure("invalid-book-id", "书籍 ID 不合法。"), bookId, bookRoot: "" };
    return { error: null, bookId, bookRoot: options.resolveBookRoot(bookId) };
  };

  // ─── 种子题库 ────────────────────────────────────────────────────────────
  app.get("/api/books/:bookId/practice/prompts", async (c) => {
    const { error } = resolveBook(c);
    if (error) return c.json(error, 400);
    const seeds = await listPracticeSeeds();
    return c.json({ seeds, count: seeds.length });
  });

  // ─── 开题 ────────────────────────────────────────────────────────────────
  app.post("/api/books/:bookId/practice/sessions", async (c) => {
    const { error, bookId, bookRoot } = resolveBook(c);
    if (error) return c.json(error, 400);
    const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    const result = await handlePracticeOpen({ bookRoot, bookId }, body);
    if (!result.ok) return c.json(failure(result.error ?? "practice-open-failed", result.summary, result.data), 400);
    return c.json(result.data, 201);
  });

  // ─── 交稿 ────────────────────────────────────────────────────────────────
  app.post("/api/books/:bookId/practice/sessions/:id/drafts", async (c) => {
    const { error, bookId, bookRoot } = resolveBook(c);
    if (error) return c.json(error, 400);
    const sessionId = c.req.param("id");
    const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    const result = await handlePracticeDraft({ bookRoot, bookId }, { ...body, sessionId });
    if (!result.ok) {
      const status = result.error === "session-not-found" ? 404 : result.error === "draft-already-exists" ? 409 : 400;
      return c.json(failure(result.error ?? "practice-draft-failed", result.summary, result.data), status);
    }
    return c.json(result.data, 201);
  });

  // ─── 存看稿（宿主结构校验） ───────────────────────────────────────────────
  app.post("/api/books/:bookId/practice/sessions/:id/review", async (c) => {
    const { error, bookId, bookRoot } = resolveBook(c);
    if (error) return c.json(error, 400);
    const sessionId = c.req.param("id");
    const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    const result = await handlePracticeReview({ bookRoot, bookId }, { ...body, sessionId });
    if (!result.ok) {
      const status = result.error === "session-not-found"
        ? 404
        : result.error === "review-rejected"
          ? 422
          : result.error === "review-already-exists"
            ? 409
            : 400;
      return c.json(failure(result.error ?? "practice-review-failed", result.summary, result.data), status);
    }
    return c.json(result.data, 201);
  });

  // ─── 练笔历史与详情 ───────────────────────────────────────────────────────
  app.get("/api/books/:bookId/practice/sessions", async (c) => {
    const { error, bookId, bookRoot } = resolveBook(c);
    if (error) return c.json(error, 400);
    const result = await handlePracticeSessions({ bookRoot, bookId });
    return c.json(result.data ?? { sessions: [] });
  });

  app.get("/api/books/:bookId/practice/sessions/:id", async (c) => {
    const { error, bookId, bookRoot } = resolveBook(c);
    if (error) return c.json(error, 400);
    const result = await handlePracticeSession({ bookRoot, bookId }, { sessionId: c.req.param("id") });
    if (!result.ok) {
      const status = result.error === "session-not-found" ? 404 : 400;
      return c.json(failure(result.error ?? "practice-session-failed", result.summary), status);
    }
    return c.json(result.data);
  });

  app.delete("/api/books/:bookId/practice/sessions/:id", async (c) => {
    const { error, bookId, bookRoot } = resolveBook(c);
    if (error) return c.json(error, 400);
    const result = await handlePracticeDelete({ bookRoot, bookId }, { sessionId: c.req.param("id") });
    if (!result.ok) {
      const status = result.error === "session-not-found" ? 404 : 400;
      return c.json(failure(result.error ?? "practice-delete-failed", result.summary), status);
    }
    return c.json(result.data);
  });

  // ─── 输入法词库导出 ───────────────────────────────────────────────────────
  app.get("/api/books/:bookId/ime-dictionary", async (c) => {
    const { error, bookId } = resolveBook(c);
    if (error) return c.json(error, 400);
    const format = normalizeImeFormat(c.req.query("format"));
    if (!format) {
      return c.json(failure("invalid-format", "format 只支持 sogou | rime：sogou 是纯词 txt（仓库无拼音依赖，词 + 空拼音退化格式），rime 是 dict.yaml。"), 400);
    }
    const storage = storageOf();
    if (!storage) return c.json(failure("storage-unavailable", "存储不可用，词库导出没有执行。"), 503);

    const entries = await loadImeEntryInputs(storage, bookId);
    if (entries.length === 0) {
      return c.json(failure("no-entries", "这本书经纬里还没有条目：先有专名（人物/地点/势力/物品/功法）才有词可导。"), 404);
    }
    const exported = format === "rime"
      ? exportRimeDictYaml(entries, { bookSlug: bookId })
      : exportSogouTxt(entries);
    if (exported.termCount === 0) {
      return c.json(failure("no-terms", "经纬条目的正名与别名清理后没有可导出的词（单字、含换行或过长的词不收）。"), 404);
    }

    const filename = format === "rime"
      ? `novelfork-${bookId.replace(/[^a-zA-Z0-9-]/gu, "_")}.dict.yaml`
      : `novelfork-${bookId.replace(/[^a-zA-Z0-9-]/gu, "_")}-sogou.txt`;
    const contentType = format === "rime" ? "text/yaml; charset=utf-8" : "text/plain; charset=utf-8";
    // 文件名 ASCII 化后在 Content-Disposition 直接给出，专名内容在文件体内保持原样 UTF-8。
    return new Response(exported.text, {
      status: 200,
      headers: {
        "content-type": contentType,
        "content-disposition": `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
        "x-novelfork-term-count": String(exported.termCount),
        "x-novelfork-dropped-count": String(exported.dropped),
      },
    });
  });

  return app;
}
