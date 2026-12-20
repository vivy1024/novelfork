import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { PacingProfilePayload } from "../engine/pacing-profile/payload.js";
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

  it("任何覆写写入都先把旧伏笔阈值折成字数覆写，数值不变", async () => {
    await writeBook({ foreshadowDebtThresholds: { watchChapters: 5, overdueChapters: 12 } });
    const res = await router().request("/api/books/book-1/pacing-overrides", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ overrides: { remindLimit: 5 } }),
    });
    expect(res.status).toBe(200);
    const saved = await readBook();
    expect(saved.foreshadowDebtThresholds).toBeUndefined();
    expect(saved.pacingOverrides).toEqual({ remindLimit: 5, foreshadowWatchWords: 15000, foreshadowOverdueWords: 36000 });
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

describe("本书节奏档位（pacingPreset）", () => {
  it("GET 返回档位：没设置按「标准」，留有手调数值的旧书为「自定义」", async () => {
    await writeBook({ chapterWordCount: 3000 });
    const fresh = await (await router().request("/api/books/book-1/pacing-profile")).json() as { pacingPreset: string };
    expect(fresh.pacingPreset).toBe("standard");

    await writeBook({ chapterWordCount: 3000, pacingOverrides: { localStallWords: 20000 } });
    const custom = await (await router().request("/api/books/book-1/pacing-profile")).json() as { pacingPreset: string };
    expect(custom.pacingPreset).toBe("custom");

    await writeBook({ chapterWordCount: 3000, foreshadowDebtThresholds: { watchChapters: 5, overdueChapters: 12 } });
    const legacy = await (await router().request("/api/books/book-1/pacing-profile")).json() as { pacingPreset: string };
    expect(legacy.pacingPreset).toBe("custom");
  });

  const putPreset = (preset: string) => router().request("/api/books/book-1/pacing-preset", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ preset }),
  });

  it("旧字段折算后停用，不影响命名档位，多次切档和刷新后仍能恢复同样的数值", async () => {
    const original = {
      pacingPreset: "slow-burn", // 旧配置中，未手调的规则也可能回落到已有的命名档位。
      pacingOverrides: { localStallWords: 20000, remindLimit: 9, unknownRule: "旧值" },
      foreshadowDebtThresholds: { watchChapters: 5, overdueChapters: 12, note: "保留原值" },
    };
    const otherFields = { chapterWordCount: 3000, tone: "冷峻", writingMethodId: "mckee-three-act" };
    // 旧伏笔阈值（5 / 12 章 × 3000 字）折成字数覆写后一起停用。
    const migrated = {
      pacingPreset: "slow-burn",
      pacingOverrides: { ...original.pacingOverrides, foreshadowWatchWords: 15000, foreshadowOverdueWords: 36000 },
    };
    await writeBook({ ...original, ...otherFields });
    const refresh = async () => (await router().request("/api/books/book-1/pacing-profile")).json<PacingProfilePayload>();
    const before = await refresh();
    expect(before).toMatchObject({ pacingPreset: "custom", hasInactiveCustomPacing: false });

    const res = await putPreset("brisk");
    expect(res.status).toBe(200);
    const body = await res.json<PacingProfilePayload>();
    expect(body).toMatchObject({ pacingPreset: "brisk", hasInactiveCustomPacing: true });
    expect(body.items.find((item) => item.id === "localStallWords")).toMatchObject({ value: 6000, origin: "preset", presetId: "brisk", chapters: 2 });
    expect(body.items.find((item) => item.id === "foreshadowWatchWords")).toMatchObject({ value: 6000, origin: "preset" });
    expect(body.items.find((item) => item.id === "foreshadowOverdueWords")).toMatchObject({ value: 20000, origin: "preset" });
    expect(body.items.find((item) => item.id === "remindLimit")).toMatchObject({ origin: "default" });
    expect(await refresh()).toEqual(body);

    for (const preset of ["slow-burn", "standard", "brisk"]) {
      expect((await putPreset(preset)).status).toBe(200);
      expect(await refresh()).toMatchObject({ pacingPreset: preset, hasInactiveCustomPacing: true });
      const saved = await readBook();
      expect(saved.pacingOverrides).toBeUndefined();
      expect(saved.foreshadowDebtThresholds).toBeUndefined();
      expect(saved.inactivePacingCustom).toEqual(migrated);
      expect(saved).toMatchObject(otherFields);
    }

    expect((await putPreset("custom")).status).toBe(200);
    expect(await refresh()).toEqual(before);
    const restored = await readBook();
    expect(restored.inactivePacingCustom).toBeUndefined();
    expect(restored).toMatchObject({ ...migrated, ...otherFields });
    expect(restored.foreshadowDebtThresholds).toBeUndefined();
    expect((await putPreset("standard")).status).toBe(200);
    expect((await readBook()).inactivePacingCustom).toEqual(migrated);
  });

  it("旧覆写 API 从停用的配置恢复后应用修改，不产生两份覆写", async () => {
    await writeBook({ pacingOverrides: { remindLimit: 9 }, foreshadowDebtThresholds: { watchChapters: 5, overdueChapters: 12 } });
    expect((await putPreset("brisk")).status).toBe(200);
    const res = await router().request("/api/books/book-1/pacing-overrides", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ overrides: { localStallWords: 20000 } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ pacingPreset: "custom", hasInactiveCustomPacing: false });
    const saved = await readBook();
    expect(saved.pacingOverrides).toEqual({ remindLimit: 9, localStallWords: 20000, foreshadowWatchWords: 15000, foreshadowOverdueWords: 36000 });
    expect(saved.foreshadowDebtThresholds).toBeUndefined();
    expect(saved.inactivePacingCustom).toBeUndefined();
    expect(saved.pacingPreset).toBeUndefined();
  });

  it("「慢热长线」放宽伏笔与高潮间隔；「标准」回到规则默认", async () => {
    await writeBook({ chapterWordCount: 3000 });
    const slow = await (await router().request("/api/books/book-1/pacing-preset", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ preset: "slow-burn" }),
    })).json() as { pacingPreset: string; items: Array<Record<string, unknown>> };
    expect(slow.pacingPreset).toBe("slow-burn");
    expect(slow.items.find((item) => item.id === "foreshadowOverdueWords")).toMatchObject({ value: 60000, origin: "preset" });

    const standard = await (await router().request("/api/books/book-1/pacing-preset", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ preset: "standard" }),
    })).json() as { pacingPreset: string; items: Array<Record<string, unknown>> };
    expect(standard.pacingPreset).toBe("standard");
    expect(standard.items.find((item) => item.id === "foreshadowOverdueWords")).toMatchObject({ value: 30000, origin: "default" });
    expect((await readBook()).pacingPreset).toBe("standard");
  });

  it("不认识的档位 400 且带说明，不写盘；书不存在 404", async () => {
    await writeBook({ chapterWordCount: 3000 });
    const bad = await putPreset("turbo");
    expect(bad.status).toBe(400);
    const failure = await bad.json() as { code: string; explanation: string };
    expect(failure.code).toBe("invalid-pacing-preset");
    expect(failure.explanation).toContain("快节奏爽文");

    const unavailable = await putPreset("custom");
    expect(unavailable.status).toBe(422);
    expect(await unavailable.json()).toMatchObject({ code: "no-custom-pacing", explanation: expect.stringContaining("没有保留过") });
    expect((await readBook()).pacingPreset).toBeUndefined();

    const missing = await router().request("/api/books/missing/pacing-preset", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ preset: "brisk" }),
    });
    expect(missing.status).toBe(404);
  });
});
