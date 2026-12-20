import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RouterContext } from "./context.js";
import { createWritingMethodRouter } from "./writing-method.js";

let root: string;

function router() {
  const ctx = { state: { bookDir: (bookId: string) => join(root, bookId) } } as unknown as RouterContext;
  // storage：测试不读经纬，传一个读失败的空对象（阶段判定会把各层当作未完成）。
  return createWritingMethodRouter(ctx, { storage: {} as never });
}

async function writeBook(config: Record<string, unknown>) {
  await mkdir(join(root, "book-1", "chapters"), { recursive: true });
  await writeFile(join(root, "book-1", "book.json"), JSON.stringify({ id: "book-1", title: "测试", targetChapters: 100, ...config }), "utf8");
}

async function readBook(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(root, "book-1", "book.json"), "utf8")) as Record<string, unknown>;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "writing-method-route-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("写作法路由", () => {
  it("旧结果卡不能撤掉作者的选择；同一版本竞争只允许一次成功", async () => {
    await writeBook({ writingMethodId: "mckee-three-act" });
    const app = router();
    const put = (expectedMethodId: string, methodId: string) => app.request("/api/books/book-1/writing-method", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedMethodId, methodId }),
    });
    expect((await put("snowflake", "webnovel-qidian")).status).toBe(409);
    expect((await readBook()).writingMethodId).toBe("mckee-three-act");
    const results = await Promise.all([put("mckee-three-act", "snowflake"), put("mckee-three-act", "webnovel-qidian")]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    expect((await readBook()).writingMethodId).toBe(results[0].ok ? "snowflake" : "webnovel-qidian");
  });

  it("GET /api/writing-methods 返回七份内置写作法", async () => {
    const res = await router().request("/api/writing-methods");
    expect(res.status).toBe(200);
    const body = await res.json() as { methods: Array<{ id: string }> };
    expect(body.methods).toHaveLength(7);
    expect(body.methods[0]!.id).toBe("webnovel-qidian");
  });

  it("GET /api/books/:bookId/writing-methods 含作者自定义与坏文件报告", async () => {
    await writeBook({});
    await mkdir(join(root, "book-1", "story", "writing-methods"), { recursive: true });
    await writeFile(join(root, "book-1", "story", "writing-methods", "bad.json"), "{", "utf8");
    const res = await router().request("/api/books/book-1/writing-methods");
    expect(res.status).toBe(200);
    const body = await res.json() as { currentMethodId: string; methods: unknown[]; errors: Array<{ file: string }> };
    expect(body.currentMethodId).toBe("webnovel-qidian");
    expect(body.methods).toHaveLength(7);
    expect(body.errors.map((error) => error.file)).toEqual(["story/writing-methods/bad.json"]);
  });

  it("GET /api/books/:bookId/writing-method 返回当前方法、层状态、锚点章号与本章三问", async () => {
    await writeBook({ writingMethodId: "snowflake" });
    const res = await router().request("/api/books/book-1/writing-method?chapter=10");
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.method).toMatchObject({ id: "snowflake" });
    expect(body.currentChapter).toBe(10);
    expect(body.currentLayerId).toBe("one-sentence");
    expect((body.anchors as Array<{ chapter: number }>).map((anchor) => anchor.chapter)).toEqual([25, 50, 75]);
    expect(body.nextAnchor).toMatchObject({ anchorId: "disaster-1", chaptersAway: 15 });
    expect((body.chapterQuestions as string[]).length).toBe(3);
  });

  it("PUT /api/books/:bookId/writing-method 只改 writingMethodId；未知方法 400、无书 404、非法 id 400", async () => {
    await writeBook({ tone: "冷峻" });
    const res = await router().request("/api/books/book-1/writing-method", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ methodId: "mckee-three-act" }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { method: { id: string } }).method.id).toBe("mckee-three-act");
    expect(await readBook()).toMatchObject({ writingMethodId: "mckee-three-act", tone: "冷峻" });

    const unknown = await router().request("/api/books/book-1/writing-method", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ methodId: "nope" }),
    });
    expect(unknown.status).toBe(400);
    expect((await readBook()).writingMethodId).toBe("mckee-three-act");

    const missing = await router().request("/api/books/missing/writing-method", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ methodId: "snowflake" }),
    });
    expect(missing.status).toBe(404);

    const bad = await router().request("/api/books/..%2F..%2Fetc/writing-method");
    expect(bad.status).toBe(400);
  });
});
