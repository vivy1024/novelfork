import type { Context, Hono } from "hono";
import { z } from "zod";
import {
  createStudyThread,
  deleteStudyThread,
  listStudyThreads,
  readStudyThread,
  renameStudyThread,
  StudyThreadError,
  studyThreadTitle,
} from "../engine/dissect-library/study-threads.js";

const base = "/api/novelfork/study/threads";
const integer = z.string().regex(/^\d+$/u).transform(Number).pipe(z.number().int().safe());
const page = z.object({
  offset: integer.optional().default(0),
  limit: integer.pipe(z.number().min(1).max(50)).optional().default(20),
}).strict();
const remove = z.object({ version: integer.pipe(z.number().positive()).optional() }).strict();
const create = z.object({ title: studyThreadTitle.optional() }).strict();
const rename = z.object({ title: studyThreadTitle, version: z.number().int().safe().positive() }).strict();

function failure(c: Context, error: unknown) {
  const known = error instanceof StudyThreadError;
  const explanation = known ? error.message : "暂时无法访问研究会话，请检查个人库权限后重试。";
  return c.json({ code: known ? error.code : "study-thread-unavailable", explanation, summary: explanation }, known ? error.status : 500);
}

// 按实际字节限额，不依赖客户端声明的 Content-Length。
async function body(c: Context): Promise<unknown> {
  const reader = c.req.raw.body?.getReader();
  if (!reader) return {};
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2048) {
        await reader.cancel();
        throw new StudyThreadError("study-body-too-large", "会话请求超过 2 KiB，请缩短标题。", 413);
      }
      chunks.push(value);
    }
    return size ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  } catch (error) {
    if (error instanceof StudyThreadError) throw error;
    throw new StudyThreadError("invalid-json", "无法读取请求，请检查 JSON 格式。");
  } finally {
    reader.releaseLock();
  }
}

export function mountStudyThreads(app: Hono, options: { resolveRoot: (c: Context) => string }) {
  app.get(base, async (c) => {
    try {
      const parsed = page.safeParse(c.req.query());
      if (!parsed.success) throw new StudyThreadError("invalid-study-page", "请从非负整数位置开始，每次读取 1–50 个会话。");
      return c.json(await listStudyThreads(options.resolveRoot(c), parsed.data.offset, parsed.data.limit));
    } catch (error) {
      return failure(c, error);
    }
  });
  app.post(base, async (c) => {
    try {
      const parsed = create.safeParse(await body(c));
      if (!parsed.success) throw new StudyThreadError("invalid-study-title", "新建会话只能提供 1–80 字的单行标题，也可以不提供标题。");
      return c.json(await createStudyThread(options.resolveRoot(c), parsed.data.title), 201);
    } catch (error) {
      return failure(c, error);
    }
  });
  app.get(`${base}/:id`, async (c) => {
    try {
      return c.json(await readStudyThread(options.resolveRoot(c), c.req.param("id")));
    } catch (error) {
      return failure(c, error);
    }
  });
  app.patch(`${base}/:id`, async (c) => {
    try {
      const parsed = rename.safeParse(await body(c));
      if (!parsed.success) throw new StudyThreadError("invalid-study-rename", "请提交当前会话版本和 1–80 字的单行标题。");
      return c.json(await renameStudyThread(options.resolveRoot(c), c.req.param("id"), parsed.data.title, parsed.data.version));
    } catch (error) {
      return failure(c, error);
    }
  });
  app.delete(`${base}/:id`, async (c) => {
    try {
      const parsed = remove.safeParse(c.req.query());
      if (!parsed.success) throw new StudyThreadError("invalid-study-version", "会话版本无效，请刷新后重新选择。");
      await deleteStudyThread(options.resolveRoot(c), c.req.param("id"), parsed.data.version);
      return c.json({ ok: true });
    } catch (error) {
      return failure(c, error);
    }
  });
}
