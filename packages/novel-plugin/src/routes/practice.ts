/**
 * 刻意练笔工坊 + 输入法词库导出路由：
 *
 * - GET  /api/novelfork/study/practice/prompts?referenceBookTitle=书名&referenceBookKind=novel
 *        个人库返回 bookDerivedSeeds；开题传 referenceBookTitle、referenceBookKind 和 seedId。
 *        书种可省略，但同名小说和知识书并存时必须指定。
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
 * 书籍模式先校验 bookId；个人库模式仅使用服务端注入的根，不挂书籍专属词库。
 */
import { Hono, type Context } from "hono";
import { DissectLibraryError, type DissectBookKind } from "../engine/dissect-library/dissect-library.js";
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
  listBookDerivedSeeds,
  loadImeEntryInputs,
  normalizeImeFormat,
  type PracticePrompt,
} from "../engine/practice/index.js";

export type CreatePracticeRouterOptions =
  | { readonly resolveBookRoot: (bookId: string) => string; readonly storage?: StorageDatabase }
  | { readonly resolveRoot: (c: Context) => string };

function failure(code: string, explanation: string, extra?: Record<string, unknown>) {
  return { code, summary: explanation, explanation, ...(extra ?? {}) };
}

function referenceBook(input: Record<string, unknown>): { title?: string; kind?: DissectBookKind } {
  const kind = input.referenceBookKind;
  if (kind !== undefined && kind !== "novel" && kind !== "knowledge") {
    throw new DissectLibraryError("题源书种只能是小说（novel）或知识书（knowledge）。");
  }
  const titles = [input.referenceBookTitle, input.bookTitle, input.slug].filter((value) => value !== undefined);
  if (!titles.length) {
    if (kind !== undefined) throw new DissectLibraryError("指定题源书种时请同时指定参考书名。");
    return {};
  }
  const title = typeof titles[0] === "string" ? titles[0].trim() : "";
  if (!title || titles.some((value) => typeof value !== "string" || value.trim() !== title)) {
    throw new DissectLibraryError("请指定一本有效的参考书，不要同时提交不同书名。");
  }
  return { title, kind };
}

function seedFailure(c: Context, error: unknown) {
  const known = error instanceof DissectLibraryError;
  const explanation = known ? error.message : "无法读取拆书题源，请检查参考书的拆书报告后重试。";
  return c.json(failure("practice-source-unavailable", explanation, { referenceCardNote: explanation }), known ? error.status : 422);
}

// 只信服务端重建的题面。指定参考书必须在本账号命中，绝不回退到其他书或原文素材卡。
async function personalSeed(root: string, body: Record<string, unknown>): Promise<PracticePrompt | undefined> {
  const { title, kind } = referenceBook(body);
  const hint = typeof body.techniqueHint === "string" ? body.techniqueHint.trim() : "";
  const id = body.seedId ?? (hint.startsWith("book-") ? hint : undefined);
  if (body.seedId !== undefined && (typeof body.seedId !== "string" || !body.seedId.trim())) {
    throw new DissectLibraryError("题目编号无效，请重新选题。");
  }
  if (!title && !id) return undefined;
  if (!title && typeof id === "string" && id.startsWith("book-")) throw new DissectLibraryError("请同时指定题目所属的参考书。");
  const seeds = title ? await listBookDerivedSeeds(root, title, kind) : await listPracticeSeeds();
  const seed = id ? seeds.find((item) => item.id === id) : seeds.find((item) => item.technique.includes(hint));
  if (!seed) throw new DissectLibraryError("所选题目与当前题源不符或已失效，请刷新题库后重选。", 409);
  return seed;
}

export function createPracticeRouter(options: CreatePracticeRouterOptions): Hono {
  const app = new Hono();
  const base = "resolveRoot" in options ? "/api/novelfork/study/practice" : "/api/books/:bookId/practice";
  const resolveScope = (c: Context) => {
    if ("resolveRoot" in options) return { error: null, bookRoot: options.resolveRoot(c) };
    const bookId = c.req.param("bookId")!;
    if (!isSafeBookId(bookId)) return { error: failure("invalid-book-id", "书籍 ID 不合法。"), bookRoot: "" };
    return { error: null, bookRoot: options.resolveBookRoot(bookId) };
  };

  // ─── 种子题库 ────────────────────────────────────────────────────────────
  app.get(`${base}/prompts`, async (c) => {
    const { error, bookRoot } = resolveScope(c);
    if (error) return c.json(error, 400);
    const seeds = await listPracticeSeeds();
    if (!("resolveRoot" in options)) return c.json({ seeds, count: seeds.length });
    try {
      for (const key of ["referenceBookTitle", "bookTitle", "slug", "referenceBookKind"]) {
        if ((c.req.queries(key)?.length ?? 0) > 1) throw new DissectLibraryError("请只指定一个参考书名和一种书种。");
      }
      const { title, kind } = referenceBook(c.req.query());
      const bookDerivedSeeds = await listBookDerivedSeeds(bookRoot, title, kind);
      return c.json({ seeds, count: seeds.length, bookDerivedSeeds });
    } catch (error) {
      return seedFailure(c, error);
    }
  });

  // ─── 开题 ────────────────────────────────────────────────────────────────
  app.post(`${base}/sessions`, async (c) => {
    const { error, bookRoot } = resolveScope(c);
    if (error) return c.json(error, 400);
    const body = c.req.raw.body ? await c.req.json().catch(() => null) as Record<string, unknown> | null : {};
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json(failure("invalid-input", "请提交有效的开题参数。"), 400);
    let selectedSeed: PracticePrompt | undefined;
    if ("resolveRoot" in options) {
      try {
        selectedSeed = await personalSeed(bookRoot, body);
      } catch (error) {
        return seedFailure(c, error);
      }
    }
    const result = await handlePracticeOpen({ bookRoot }, body, selectedSeed);
    if (!result.ok) return c.json(failure(result.error ?? "practice-open-failed", result.summary, result.data), 400);
    return c.json(result.data, 201);
  });

  // ─── 交稿 ────────────────────────────────────────────────────────────────
  app.post(`${base}/sessions/:id/drafts`, async (c) => {
    const { error, bookRoot } = resolveScope(c);
    if (error) return c.json(error, 400);
    const sessionId = c.req.param("id");
    const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    const result = await handlePracticeDraft({ bookRoot }, { ...body, practiceSessionId: sessionId });
    if (!result.ok) {
      const status = result.error === "session-not-found" ? 404 : result.error === "draft-already-exists" ? 409 : 400;
      return c.json(failure(result.error ?? "practice-draft-failed", result.summary, result.data), status);
    }
    return c.json(result.data, 201);
  });

  // ─── 存看稿（宿主结构校验） ───────────────────────────────────────────────
  app.post(`${base}/sessions/:id/review`, async (c) => {
    const { error, bookRoot } = resolveScope(c);
    if (error) return c.json(error, 400);
    const sessionId = c.req.param("id");
    const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    const result = await handlePracticeReview({ bookRoot }, { ...body, practiceSessionId: sessionId });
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
  app.get(`${base}/sessions`, async (c) => {
    const { error, bookRoot } = resolveScope(c);
    if (error) return c.json(error, 400);
    const result = await handlePracticeSessions({ bookRoot });
    return c.json(result.data ?? { sessions: [] });
  });

  app.get(`${base}/sessions/:id`, async (c) => {
    const { error, bookRoot } = resolveScope(c);
    if (error) return c.json(error, 400);
    const result = await handlePracticeSession({ bookRoot }, { practiceSessionId: c.req.param("id") });
    if (!result.ok) {
      const status = result.error === "session-not-found" ? 404 : 400;
      return c.json(failure(result.error ?? "practice-session-failed", result.summary), status);
    }
    return c.json(result.data);
  });

  app.delete(`${base}/sessions/:id`, async (c) => {
    const { error, bookRoot } = resolveScope(c);
    if (error) return c.json(error, 400);
    const result = await handlePracticeDelete({ bookRoot }, { sessionId: c.req.param("id") });
    if (!result.ok) {
      const status = result.error === "session-not-found" ? 404 : 400;
      return c.json(failure(result.error ?? "practice-delete-failed", result.summary), status);
    }
    return c.json(result.data);
  });

  // ─── 输入法词库导出 ───────────────────────────────────────────────────────
  if ("resolveRoot" in options) return app;
  const storageOf = () => {
    try {
      return options.storage ?? getStorageDatabase();
    } catch {
      return undefined;
    }
  };
  app.get("/api/books/:bookId/ime-dictionary", async (c) => {
    const { error } = resolveScope(c);
    if (error) return c.json(error, 400);
    const bookId = c.req.param("bookId");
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
