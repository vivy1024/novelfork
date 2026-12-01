import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RouterContext } from "./context.js";
import { checkPacingOverrides, createPacingProfileRouter } from "./pacing-profile.js";

let root: string;

function router() {
  const ctx = { state: { bookDir: (bookId: string) => join(root, bookId) } } as unknown as RouterContext;
  // storage: 测试不读卷纲，传一个读失败的空对象即可（loadPacingProfile 会吞掉错误，不填 currentVolume）
  return createPacingProfileRouter(ctx, { storage: {} as never });
}

async function writeBook(config: Record<string, unknown>) {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(root, "book-1"), { recursive: true });
  await writeFile(join(root, "book-1", "book.json"), JSON.stringify({ id: "book-1", title: "测试", ...config }), "utf8");
}

async function readBook(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(root, "book-1", "book.json"), "utf8")) as Record<string, unknown>;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pacing-route-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("GET /api/books/:bookId/pacing-profile", () => {
  it("返回每项值、来源层级、出处与按每章字数换算的章数", async () => {
    await writeBook({ chapterWordCount: 4000, targetChapters: 300, pacingOverrides: { localStallWords: 20000 } });
    const res = await router().request("/api/books/book-1/pacing-profile");
    expect(res.status).toBe(200);
    const body = await res.json() as { chapterWordCount: number; targetChapters: number; writingMethodId: string; items: Array<Record<string, unknown>> };
    expect(body).toMatchObject({ chapterWordCount: 4000, targetChapters: 300, writingMethodId: "webnovel-qidian" });
    const stall = body.items.find((item) => item.id === "localStallWords")!;
    expect(stall).toMatchObject({ value: 20000, origin: "author", chapters: 5, unit: "words", group: "writing" });
    expect((stall.source as { book: string }).book).toContain("千幻冰云");
    const memory = body.items.find((item) => item.id === "readerMemoryWords")!;
    expect(memory).toMatchObject({ value: 60000, origin: "default", chapters: 15 });
    const ratio = body.items.find((item) => item.id === "convergenceRatio")!;
    expect(ratio.chapters).toBeUndefined();
  });

  it("没有 book.json 时按默认值返回；非法 bookId 400", async () => {
    const ok = await router().request("/api/books/missing/pacing-profile");
    expect(ok.status).toBe(200);
    expect((await ok.json() as { chapterWordCount: number }).chapterWordCount).toBe(3000);
    const bad = await router().request("/api/books/..%2F..%2Fetc/pacing-profile");
    expect(bad.status).toBe(400);
  });
});

describe("PUT /api/books/:bookId/pacing-overrides", () => {
  it("写回 book.json 并返回新档案；null 恢复默认；其他字段保留", async () => {
    await writeBook({ chapterWordCount: 3000, tone: "冷峻", pacingOverrides: { finaleWords: 50000 } });
    const res = await router().request("/api/books/book-1/pacing-overrides", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ overrides: { readerMemoryWords: 90000, finaleWords: null } }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { items: Array<Record<string, unknown>> };
    expect(body.items.find((item) => item.id === "readerMemoryWords")).toMatchObject({ value: 90000, origin: "author", chapters: 30 });
    expect(body.items.find((item) => item.id === "finaleWords")).toMatchObject({ value: 30000, origin: "default" });
    const saved = await readBook();
    expect(saved.pacingOverrides).toEqual({ readerMemoryWords: 90000 });
    expect(saved.tone).toBe("冷峻");
  });

  it("未知 id 或越界值整单拒绝，不写入，并带 explanation", async () => {
    await writeBook({});
    for (const overrides of [{ nope: 1 }, { readerMemoryWords: 10 }, { convergenceRatio: 1.5 }]) {
      const res = await router().request("/api/books/book-1/pacing-overrides", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ overrides }),
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { code: string; explanation: string };
      expect(body.code).toBe("invalid-pacing-overrides");
      expect(body.explanation).toContain("本次没有写入");
    }
    expect((await readBook()).pacingOverrides).toBeUndefined();
  });

  it("恢复伏笔规则默认时一并清掉旧字段 foreshadowDebtThresholds，另一半按每章字数换成字数覆写保留", async () => {
    await writeBook({ chapterWordCount: 2000, foreshadowDebtThresholds: { watchChapters: 6, overdueChapters: 20 } });
    const before = await (await router().request("/api/books/book-1/pacing-profile")).json() as { items: Array<Record<string, unknown>> };
    expect(before.items.find((item) => item.id === "foreshadowWatchWords")).toMatchObject({ value: 12000, origin: "author" });

    const res = await router().request("/api/books/book-1/pacing-overrides", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ overrides: { foreshadowWatchWords: null } }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { items: Array<Record<string, unknown>> };
    expect(body.items.find((item) => item.id === "foreshadowWatchWords")).toMatchObject({ value: 10000, origin: "default", chapters: 5 });
    expect(body.items.find((item) => item.id === "foreshadowOverdueWords")).toMatchObject({ value: 40000, origin: "author", chapters: 20 });
    const saved = await readBook();
    expect(saved.foreshadowDebtThresholds).toBeUndefined();
    expect(saved.pacingOverrides).toEqual({ foreshadowOverdueWords: 40000 });
  });

  it("旧字段的另一半已被 pacingOverrides 同名项压住时不再换算，两条都清除后回到默认", async () => {
    await writeBook({
      chapterWordCount: 3000,
      foreshadowDebtThresholds: { watchChapters: 5, overdueChapters: 12 },
      pacingOverrides: { foreshadowOverdueWords: 45000 },
    });
    const first = await router().request("/api/books/book-1/pacing-overrides", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ overrides: { foreshadowWatchWords: 15000 } }),
    });
    expect(first.status).toBe(200);
    let saved = await readBook();
    expect(saved.foreshadowDebtThresholds).toBeUndefined();
    expect(saved.pacingOverrides).toEqual({ foreshadowOverdueWords: 45000, foreshadowWatchWords: 15000 });

    const second = await router().request("/api/books/book-1/pacing-overrides", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ overrides: { foreshadowWatchWords: null, foreshadowOverdueWords: null } }),
    });
    const body = await second.json() as { items: Array<Record<string, unknown>> };
    expect(body.items.find((item) => item.id === "foreshadowWatchWords")).toMatchObject({ origin: "default" });
    expect(body.items.find((item) => item.id === "foreshadowOverdueWords")).toMatchObject({ origin: "default" });
    saved = await readBook();
    expect(saved.pacingOverrides).toBeUndefined();
  });

  it("没动伏笔规则时旧字段原样保留", async () => {
    await writeBook({ foreshadowDebtThresholds: { watchChapters: 5, overdueChapters: 12 } });
    const res = await router().request("/api/books/book-1/pacing-overrides", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ overrides: { remindLimit: 5 } }),
    });
    expect(res.status).toBe(200);
    const saved = await readBook();
    expect(saved.foreshadowDebtThresholds).toEqual({ watchChapters: 5, overdueChapters: 12 });
    expect(saved.pacingOverrides).toEqual({ remindLimit: 5 });
  });

  it("book.json 不存在时 404", async () => {
    const res = await router().request("/api/books/missing/pacing-overrides", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ overrides: { remindLimit: 5 } }),
    });
    expect(res.status).toBe(404);
  });
});

describe("checkPacingOverrides", () => {
  it("区分写入与清除", () => {
    expect(checkPacingOverrides({ remindLimit: 5, finaleWords: null })).toEqual({ ok: true, set: { remindLimit: 5 }, clear: ["finaleWords"] });
    expect(checkPacingOverrides([]).ok).toBe(false);
  });
});
