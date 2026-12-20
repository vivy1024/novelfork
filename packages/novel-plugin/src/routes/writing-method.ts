/**
 * 写作法路由（供前端开书分层、写章三问、卡文引导使用）：
 * - GET /api/writing-methods                     内置写作法列表
 * - GET /api/books/:bookId/writing-methods       本书可选写作法（含作者自定义 + 坏文件报告）
 * - GET /api/books/:bookId/writing-method        当前写作法 + 阶段（层完成情况、锚点章号、本章三问）
 * - PUT /api/books/:bookId/writing-method        切换写作法：{ methodId }，只改 book.json writingMethodId（加锁写）
 *
 * 书根只走服务端可信解析（resolveBookRoot / ctx.state.bookDir），bookId 先过 isSafeBookId。
 * 挂载在产品 Runtime 的 book 路由守卫之下，与节奏档案路由同一层鉴权。
 */
import { Hono } from "hono";
import { getStorageDatabase, isSafeBookId, type StorageDatabase } from "@vivy1024/novelfork-core";

import { handleWritingMethod } from "../handlers/writing-method-handler.js";
import { getBookWritingMethod, listWritingMethods } from "../engine/writing-methods/registry.js";
import type { RouterContext } from "./context.js";

export interface CreateWritingMethodRouterOptions {
  readonly storage?: StorageDatabase;
  /** 服务端可信的书根解析；缺省回退 ctx.state.bookDir。 */
  readonly resolveBookRoot?: (bookId: string) => string;
}

const ERROR_STATUS: Readonly<Record<string, 400 | 404 | 409 | 422>> = {
  "writing-method-conflict": 409,
  "method-id-required": 400,
  "unknown-writing-method": 400,
  "book-not-found": 404,
  BOOK_CONFIG_UNREADABLE: 422,
};

export function createWritingMethodRouter(ctx: RouterContext, options: CreateWritingMethodRouterOptions = {}): Hono {
  const app = new Hono();
  const bookRootOf = (bookId: string) => options.resolveBookRoot?.(bookId) ?? ctx.state.bookDir(bookId);
  const storageOf = () => {
    try {
      return options.storage ?? getStorageDatabase();
    } catch {
      return undefined;
    }
  };
  const depsOf = (bookId: string) => {
    const storage = storageOf();
    return { bookId, bookRoot: bookRootOf(bookId), ...(storage ? { storage } : {}) };
  };

  app.get("/api/writing-methods", async (c) => {
    const { methods } = await listWritingMethods();
    return c.json({ methods });
  });

  app.get("/api/books/:bookId/writing-methods", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json({ error: "invalid-book-id", summary: "书籍 ID 不合法。" }, 400);
    const bookRoot = bookRootOf(bookId);
    const [{ methods, errors }, current] = await Promise.all([listWritingMethods(bookRoot), getBookWritingMethod(bookRoot)]);
    return c.json({ currentMethodId: current.method.id, methods, errors });
  });

  app.get("/api/books/:bookId/writing-method", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json({ error: "invalid-book-id", summary: "书籍 ID 不合法。" }, 400);
    const chapter = Number(c.req.query("chapter"));
    const result = await handleWritingMethod(
      { action: "get", ...(Number.isSafeInteger(chapter) && chapter > 0 ? { chapterNumber: chapter } : {}) },
      depsOf(bookId),
    );
    if (!result.ok) return c.json({ error: result.error, summary: result.summary }, 500);
    return c.json({ summary: result.summary, ...result.data });
  });

  app.put("/api/books/:bookId/writing-method", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json({ error: "invalid-book-id", summary: "书籍 ID 不合法。" }, 400);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid-json", summary: "请求体不是合法 JSON。" }, 400);
    }
    const methodId = body && typeof body === "object" ? (body as Record<string, unknown>).methodId : undefined;
    const expectedMethodId = body && typeof body === "object" ? (body as Record<string, unknown>).expectedMethodId : undefined;
        const set = await handleWritingMethod({ action: "set", methodId, expectedMethodId }, depsOf(bookId));
    if (!set.ok) return c.json({ error: set.error, summary: set.summary }, ERROR_STATUS[set.error] ?? 500);
    const current = await handleWritingMethod({ action: "get" }, depsOf(bookId));
    if (!current.ok) return c.json({ error: current.error, summary: current.summary }, 500);
    return c.json({ summary: current.summary, ...current.data });
  });

  return app;
}
