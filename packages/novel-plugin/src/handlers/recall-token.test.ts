/**
 * recall-token 的内存+磁盘双层缓存行为测试（批次 2）：
 * - 内存层：原有 TTL / 会话隔离语义不变；
 * - 磁盘层：recordWriteRecall 传 bookRoot 时落盘（原子写），清空内存（模拟进程重启）后
 *   verifyWriteRecall 能从磁盘恢复记录与召回包；损坏/过期/超容量一律 fail-closed 按没召回处理。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  RECALL_RECORD_TTL_MS,
  WRITE_RECALL_CACHE_FILE,
  recordWriteRecall,
  resetWriteRecallsForTest,
  verifyWriteRecall,
  writeRecallCachePath,
} from "./recall-token.js";
import { NarrativeContextPackageSchema, type NarrativeContextPackage } from "../engine/narrative-memory/types.js";

const roots: string[] = [];

async function makeBookRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "novelfork-recall-token-"));
  roots.push(root);
  await mkdir(join(root, "story"), { recursive: true });
  return root;
}

/** 走 schema.parse 构造合法召回包：与装配产物同一条校验路径，round-trip 必然过检。 */
function makePack(chapterNumber: number): NarrativeContextPackage {
  return NarrativeContextPackageSchema.parse({
    bookId: "book-1",
    chapterNumber,
    purpose: "write_chapter",
    cards: [],
    sections: {
      hard: `<hard_constraints>第${chapterNumber}章的硬约束</hard_constraints>`,
      state: "<narrative_state>状态</narrative_state>",
      timeline: "<timeline_context>前情</timeline_context>",
      hooks: "<active_hooks>伏笔</active_hooks>",
      facts: "<known_facts>事实</known_facts>",
      style: "<style_rules>文风</style_rules>",
      semantic: "",
      "character-kernel": "",
      "recent-summary": "",
      knowledge: "",
      "prose-evidence": "",
    },
    diagnostics: {
      totalMs: 12,
      totalEstimatedTokens: 100,
      channelStats: [],
      injectedTokensByChannel: {},
      droppedCardIds: [],
      degradedCards: [],
      warnings: [],
    },
  }) as NarrativeContextPackage;
}

beforeEach(() => {
  resetWriteRecallsForTest();
});

afterEach(async () => {
  resetWriteRecallsForTest();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("recall-token 内存层（原有语义不变）", () => {
  it("记录后同会话核验命中并带回记录；过期即失效", () => {
    recordWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, packageFingerprint: "fp", now: 1_000, ttlMs: 10 });
    const hit = verifyWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, now: 1_005 });
    expect(hit.ok).toBe(true);
    if (hit.ok) {
      expect(hit.record.packageFingerprint).toBe("fp");
      expect(hit.record.pack).toBeUndefined();
    }
    expect(verifyWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, now: 1_011 })).toMatchObject({ ok: false, reason: "expired" });
  });

  it("失败判决带三段式 explanation（pipeline.write 要拼给作者看）", () => {
    const missing = verifyWriteRecall({ sessionId: "s-x", bookId: "book-1", chapterNumber: 7 });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.explanation.whatHappened).toContain("第7章");
      expect(missing.explanation.suggestedAction).toContain("chapter.preflight");
    }
  });
});

describe("recall-token 磁盘缓存", () => {
  it("传 bookRoot 时落盘 .write-recall-cache.json，结构为 version+entries", async () => {
    const root = await makeBookRoot();
    recordWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, packageFingerprint: "fp", bookRoot: root, pack: makePack(3) });

    const raw = JSON.parse(await readFile(writeRecallCachePath(root), "utf8")) as { version: number; entries: Record<string, { pack?: { bookId?: string } }> };
    expect(raw.version).toBe(1);
    const entries = Object.values(raw.entries);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.pack?.bookId).toBe("book-1");
    // 文件确实在 story/ 下、带点前缀（档案导出排除清单按这个精确路径排除）。
    expect(writeRecallCachePath(root)).toBe(join(root, "story", WRITE_RECALL_CACHE_FILE));
  });

  it("不传 bookRoot 时与升级前行为一致：不落盘，纯内存", async () => {
    const root = await makeBookRoot();
    recordWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, packageFingerprint: "fp" });
    await expect(readFile(writeRecallCachePath(root), "utf8")).rejects.toThrow();
  });

  it("进程重启恢复：清空内存后凭磁盘核验命中，回填内存并带回召回包本体", async () => {
    const root = await makeBookRoot();
    recordWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, packageFingerprint: "fp", bookRoot: root, pack: makePack(3) });

    // 模拟进程重启：内存层清空，磁盘缓存还在。
    resetWriteRecallsForTest();

    const hit = verifyWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, bookRoot: root });
    expect(hit.ok).toBe(true);
    if (!hit.ok) return;
    expect(hit.record.pack?.sections.hard).toContain("第3章的硬约束");
    expect(hit.record.pack?.chapterNumber).toBe(3);

    // 命中后已回填内存：第二次核验不传 bookRoot 也能命中。
    const again = verifyWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3 });
    expect(again.ok).toBe(true);
  });

  it("不传 bookRoot 时即使磁盘有记录也不恢复（磁盘层必须显式启用）", async () => {
    const root = await makeBookRoot();
    recordWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, packageFingerprint: "fp", bookRoot: root, pack: makePack(3) });
    resetWriteRecallsForTest();
    expect(verifyWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3 })).toMatchObject({ ok: false, reason: "missing" });
  });

  it("磁盘上的过期记录按 expired 判决，且不回填内存", async () => {
    const root = await makeBookRoot();
    recordWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, packageFingerprint: "fp", bookRoot: root, now: 1_000, ttlMs: 10 });
    resetWriteRecallsForTest();
    expect(verifyWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, bookRoot: root, now: 1_011 })).toMatchObject({ ok: false, reason: "expired" });
    // 过期记录没有进内存：不带时间参数的核验走真实时钟，只能判 missing 或 expired，绝不允许 ok。
    expect(verifyWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, now: 1_005 }).ok).toBe(false);
  });

  it("写入时清理过期记录并最多保留最近 8 条", async () => {
    const root = await makeBookRoot();
    // 3 条已过期 + 9 条新鲜记录（分属不同章）。
    for (let chapter = 1; chapter <= 3; chapter += 1) {
      recordWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: chapter, packageFingerprint: "old", bookRoot: root, now: 100, ttlMs: 10 });
    }
    for (let chapter = 10; chapter <= 18; chapter += 1) {
      recordWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: chapter, packageFingerprint: `fp-${chapter}`, bookRoot: root, now: 10_000 + chapter, ttlMs: RECALL_RECORD_TTL_MS });
    }
    const raw = JSON.parse(await readFile(writeRecallCachePath(root), "utf8")) as { entries: Record<string, { chapterNumber: number; recordedAt: number }> };
    const chapters = Object.values(raw.entries).map((entry) => entry.chapterNumber).sort((a, b) => a - b);
    expect(chapters).toHaveLength(8);
    // 过期记录已清掉；保留的是最近写入的 8 章（11-18）。
    expect(chapters).toEqual([11, 12, 13, 14, 15, 16, 17, 18]);
  });

  it("JSON 损坏：fail-closed 返回 missing，不抛异常", async () => {
    const root = await makeBookRoot();
    await writeFile(writeRecallCachePath(root), "{ 这不是合法 JSON", "utf8");
    const verdict = verifyWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, bookRoot: root });
    expect(verdict).toMatchObject({ ok: false, reason: "missing" });
  });

  it("版本不符 / 字段校验不通过：整条按没召回处理", async () => {
    const root = await makeBookRoot();
    await writeFile(writeRecallCachePath(root), JSON.stringify({ version: 99, entries: {} }), "utf8");
    expect(verifyWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, bookRoot: root })).toMatchObject({ ok: false, reason: "missing" });

    await writeFile(writeRecallCachePath(root), JSON.stringify({
      version: 1,
      entries: {
        "bad-entry": { sessionId: "s1", bookId: "book-1", chapterNumber: "三", packageFingerprint: "fp", recordedAt: 1, expiresAt: Date.now() + 60_000 },
      },
    }), "utf8");
    expect(verifyWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, bookRoot: root })).toMatchObject({ ok: false, reason: "missing" });
  });

  it("记录键对不上条目的会话/书/章时不被借用（防条目键被改）", async () => {
    const root = await makeBookRoot();
    recordWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, packageFingerprint: "fp", bookRoot: root, pack: makePack(3) });
    resetWriteRecallsForTest();
    // 把缓存里的键换成另一章的键（内容没变）：键值不符的条目整条作废。
    const raw = JSON.parse(await readFile(writeRecallCachePath(root), "utf8")) as { entries: Record<string, unknown> };
    const [onlyKey, onlyValue] = Object.entries(raw.entries)[0]!;
    delete raw.entries[onlyKey];
    raw.entries[onlyKey.replace("3", "4")] = onlyValue;
    await writeFile(writeRecallCachePath(root), JSON.stringify(raw), "utf8");
    expect(verifyWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 4, bookRoot: root })).toMatchObject({ ok: false, reason: "missing" });
    expect(verifyWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, bookRoot: root })).toMatchObject({ ok: false, reason: "missing" });
  });

  it("pack 损坏不拖垮记录：去掉 pack 仍可作为召回凭证放行", async () => {
    const root = await makeBookRoot();
    recordWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, packageFingerprint: "fp", bookRoot: root, pack: makePack(3) });
    resetWriteRecallsForTest();
    const raw = JSON.parse(await readFile(writeRecallCachePath(root), "utf8")) as { entries: Record<string, { pack: unknown }> };
    for (const entry of Object.values(raw.entries)) entry.pack = { corrupted: true };
    await writeFile(writeRecallCachePath(root), JSON.stringify(raw), "utf8");

    const hit = verifyWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, bookRoot: root });
    expect(hit.ok).toBe(true);
    if (hit.ok) expect(hit.record.pack).toBeUndefined();
  });

  it("再次召回同一章刷新磁盘记录（覆盖而非堆积）", async () => {
    const root = await makeBookRoot();
    recordWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, packageFingerprint: "fp-old", bookRoot: root });
    recordWriteRecall({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, packageFingerprint: "fp-new", bookRoot: root, pack: makePack(3) });
    const raw = JSON.parse(await readFile(writeRecallCachePath(root), "utf8")) as { entries: Record<string, { packageFingerprint: string }> };
    expect(Object.values(raw.entries)).toHaveLength(1);
    expect(Object.values(raw.entries)[0]?.packageFingerprint).toBe("fp-new");
  });
});
