import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { closeStorageDatabase, createStorageDatabase, initializeStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { handlePublishCheck, type PublishCheckResult } from "./publish-check.js";
import { executeRuntimeDomainTool } from "./runtime-domain-tools.js";
import { checkPublishReadiness } from "../engine/compliance/publish-readiness.js";
import { runBookRegisterGuardrail } from "../engine/compliance/register-guardrail.js";
import { MECHANISM_CARDS_RELATIVE_PATH } from "../engine/writing-layers/mechanism-cards.js";
import { createStylePreset } from "../engine/writing-layers/style-preset.js";
import { saveStylePreset, STYLE_PRESET_RELATIVE_PATH } from "../engine/writing-layers/style-preset-store.js";
import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../engine/jingwei/repositories/section-repo.js";
import * as referenceGuard from "../engine/reference-guard/proper-noun-leak.js";

const tempDirs: string[] = [];

async function createBook(options: {
  platform?: string;
  title?: string;
  referenceProperNouns?: unknown;
  bookAllowedNouns?: unknown;
  chapterWordCount?: number;
  chapters?: Array<{ number: number; content: string }>;
} = {}): Promise<string> {
  const dir = join(tmpdir(), `novelfork-publish-${crypto.randomUUID()}`);
  await mkdir(join(dir, "chapters"), { recursive: true });
  tempDirs.push(dir);
  await writeFile(join(dir, "book.json"), JSON.stringify({
    id: "book-1",
    title: options.title ?? "测试书",
    referenceProperNouns: options.referenceProperNouns,
    bookAllowedNouns: options.bookAllowedNouns,
    platform: options.platform ?? "tomato",
    chapterWordCount: options.chapterWordCount ?? 2200,
  }), "utf8");
  const index = [];
  for (const chapter of options.chapters ?? []) {
    const fileName = `${String(chapter.number).padStart(4, "0")}-ch.md`;
    await writeFile(join(dir, "chapters", fileName), chapter.content, "utf8");
    index.push({
      number: chapter.number,
      title: `第${chapter.number}章`,
      fileName,
      wordCount: chapter.content.length,
      status: "accepted",
    });
  }
  await writeFile(join(dir, "chapters", "index.json"), JSON.stringify(index), "utf8");
  return dir;
}

async function writeReferenceSources(bookRoot: string): Promise<void> {
  await saveStylePreset(bookRoot, {
    ...createStylePreset(),
    sources: [{ id: "source-style", title: "潮音录", forbiddenSourceTerms: ["归雁台", "照水盟", "赤尾印", "回澜坞"], rules: [], samples: [] }],
    registerGuardrail: { extraForbiddenTerms: ["墨玉牒"] },
  }, null);
  await writeFile(join(bookRoot, MECHANISM_CARDS_RELATIVE_PATH), JSON.stringify({
    schemaVersion: 1,
    cards: [{
      id: "mechanism", name: "引线破局", sourceTitle: "山川旧事", sourceChapterRange: "第1章",
      readerDesire: "逻辑推演", emotionChain: "危机到破局", triggerAndPayoff: "线索回收",
      abstractSlots: [{ slot: "钥匙", roleDescription: "回收伏笔的道具" }],
      forbiddenSourceTerms: ["星铃谷", "归雁台"], tags: [], status: "confirmed", validationStatus: "single_book",
    }],
  }), "utf8");
}

async function runBoundPublish(bookRoot: string): Promise<PublishCheckResult> {
  const result = await executeRuntimeDomainTool("chapter.audit", { mode: "publish" }, { bookId: "book-1", root: bookRoot }, {} as never);
  expect(result?.ok).toBe(true);
  return result!.data as unknown as PublishCheckResult;
}

function referenceEvidence(result: PublishCheckResult) {
  return result.report!.evidence.filter((item) => item.ruleId === "reference:proper-noun-leak");
}

afterEach(async () => {
  closeStorageDatabase();
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("handlePublishCheck", () => {
  it("resolves the platform from book.json and reports a chapter", async () => {
    const bookRoot = await createBook({
      chapters: [{ number: 1, content: `第一章 山门\n${"韩立走进山门。".repeat(200)}` }],
    });
    const result = await handlePublishCheck({ bookId: "book-1", bookRoot });
    expect(result.ok).toBe(true);
    expect(result.platform).toBe("fanqie");
    expect(result.platformLabel).toBe("番茄小说");
    expect(result.checkedChapters).toBe(1);
    expect(result.report).not.toBeNull();
    expect(["ready", "has-warnings", "needs-review"]).toContain(result.status);
    expect(result.report?.rulePack.name).toContain("投稿风险自检");
  });

  it("honors an explicit platform override", async () => {
    const bookRoot = await createBook({
      platform: "tomato",
      chapters: [{ number: 1, content: `第一章\n${"正文".repeat(600)}` }],
    });
    const result = await handlePublishCheck({ bookId: "book-1", bookRoot, platform: "qidian" });
    expect(result.platform).toBe("qidian");
    expect(result.profile.notes.join(" ")).toContain("人工复核");
  });

  it("warns when the configured chapter target is outside the platform window", async () => {
    const bookRoot = await createBook({
      platform: "tomato",
      chapterWordCount: 9000,
      chapters: [{ number: 1, content: `第一章\n${"正文".repeat(600)}` }],
    });
    const result = await handlePublishCheck({ bookId: "book-1", bookRoot });
    expect(result.chapterTarget?.status).toBe("above-max");
    expect(result.summary).toContain("高于");
  });

  it("checks explicit single-chapter content without touching disk chapters", async () => {
    const bookRoot = await createBook();
    const result = await handlePublishCheck({
      bookId: "book-1",
      bookRoot,
      chapterNumber: 7,
      content: `第七章\n${"正文".repeat(500)}`,
    });
    expect(result.ok).toBe(true);
    expect(result.checkedChapters).toBe(1);
    expect(result.report?.formatCheck).toBeDefined();
  });

  it("skips when the range has no readable chapters", async () => {
    const bookRoot = await createBook({ chapters: [{ number: 1, content: "正文".repeat(400) }] });
    const result = await handlePublishCheck({ bookId: "book-1", bookRoot, fromChapter: 50, toChapter: 60 });
    expect(result.ok).toBe(true);
    expect(result.status).toBe("skipped");
    expect(result.checkedChapters).toBe(0);
  });

  it("参考专名命中进入既有 evidence，保留原文、次数与逐章定位", async () => {
    const bookRoot = await createBook({
      referenceProperNouns: ["韩立", "七玄门", " 韩立 "],
      chapters: [{ number: 1, content: "韩立走进七玄门。韩立回头！" }, { number: 2, content: "韩立回到七玄门。" }],
    });
    const result = await handlePublishCheck({ bookId: "book-1", bookRoot });
    const evidence = result.report!.evidence.filter((item) => item.ruleId === "reference:proper-noun-leak");
    expect(evidence).toHaveLength(4);
    expect(evidence[0]).toMatchObject({ chapterNumber: 1, matchedText: "韩立", severity: "medium" });
    expect(evidence[0]?.message).toContain("2 次");
    expect(evidence[0]?.context).toContain("韩立走进七玄门。");
    expect(evidence[0]?.suggestion).toContain("人工");
    expect(result.warnCount).toBe(result.report!.evidence.filter((item) => item.severity === "medium").length);
    expect(result.summary).toContain(`提醒 ${result.warnCount}`);
    expect(result.status).not.toBe("ready");
  });

  it("可信拆书绑定传入列表与配置合并，本书书名及显式白名单不误报", async () => {
    const bookRoot = await createBook({ title: "七玄门", referenceProperNouns: ["七玄门", "韩立"], bookAllowedNouns: [" 韩立 "] });
    const result = await handlePublishCheck({
      bookId: "book-1", bookRoot, chapterNumber: 3, content: "七玄门里，韩立拿出掌天瓶，黄枫谷传来急讯。",
      referenceProperNouns: ["掌天瓶", "黄枫谷", "韩立"], bookAllowedNouns: ["掌天瓶"],
    });
    expect(result.report!.evidence.filter((item) => item.ruleId === "reference:proper-noun-leak")
      .map((item) => item.matchedText)).toEqual(["黄枫谷"]);
  });

  it("无参考专名时跳过专名扫描，正常语域不改变既有各项检查", async () => {
    const scan = vi.spyOn(referenceGuard, "detectReferenceProperNounLeaks");
    const bookRoot = await createBook();
    const content = `第一章\n${"李明走进山门。".repeat(200)}`;
    const result = await handlePublishCheck({ bookId: "book-1", bookRoot, chapterNumber: 1, content });
    expect(scan).not.toHaveBeenCalled();
    expect(result.report).toMatchObject(checkPublishReadiness("book-1", "fanqie", [{ chapterNumber: 1, title: "第1章", content }], { title: "测试书" }));
    expect(result.report?.registerGuardrail).toEqual({ passed: true, chapters: [], unavailableSources: [] });
    expect(result.report?.continuityNote).toContain("未执行全书连续性检查");
  });

  it("忽略旧配置的非法专名列表与无效单字", async () => {
    const scan = vi.spyOn(referenceGuard, "detectReferenceProperNounLeaks");
    const bookRoot = await createBook({ referenceProperNouns: [null, 123, " ", "韩"], bookAllowedNouns: {} });
    const result = await handlePublishCheck({ bookId: "book-1", bookRoot, chapterNumber: 1, content: "韩立" });
    expect(result.ok).toBe(true);
    expect(scan).not.toHaveBeenCalled();
  });

  it("自动读取本书经纬确认专名与别名，不放行草稿、参考层或别书专名", async () => {
    const bookRoot = await createBook();
    const storage = createStorageDatabase({ databasePath: join(bookRoot, "test.db") });
    try {
      runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
      const now = new Date();
      for (const bookId of ["book-1", "book-other"]) {
        await createBookRepository(storage).create({ id: bookId, name: bookId, jingweiMode: "dynamic", currentChapter: 1, createdAt: now, updatedAt: now });
        await createStoryJingweiSectionRepository(storage).create({
          id: `section-${bookId}`, bookId, key: "characters", name: "角色", description: "", icon: null, order: 1,
          enabled: true, showInSidebar: true, participatesInAi: true, defaultVisibility: "tracked", fieldsJson: [],
          builtinKind: "characters", sourceTemplate: null, createdAt: now, updatedAt: now,
        });
      }
      const entries = createStoryJingweiEntryRepository(storage);
      for (const spec of [
        { title: "韩立", category: "characters", aliases: ["韩老魔"], fields: { aliases: ["韩小子"] } },
        { title: "七玄门", category: "locations" },
        { title: "黄枫谷", category: "factions" },
        { title: "掌天瓶", category: "props", status: "draft" as const },
        { title: "青元剑诀", category: "power-system", layer: "reference" as const },
        { title: "南宫婉", category: "characters", bookId: "book-other" },
      ]) {
        const bookId = spec.bookId ?? "book-1";
        await entries.create({
          id: crypto.randomUUID(), bookId, sectionId: `section-${bookId}`, title: spec.title, category: spec.category,
          contentMd: "", tags: [], aliases: spec.aliases ?? [], fields: spec.fields ?? {}, customFields: {},
          status: spec.status ?? "confirmed", layer: spec.layer ?? "dynamic", relatedChapterNumbers: [], relatedEntryIds: [],
          visibilityRule: { type: "tracked" }, participatesInAi: true, tokenBudget: null, createdAt: now, updatedAt: now,
        });
      }
      const result = await handlePublishCheck({
        bookId: "book-1", bookRoot, storage, chapterNumber: 1,
        content: "韩立又名韩老魔、韩小子，在七玄门和黄枫谷之间找掌天瓶，南宫婉带来青元剑诀。",
        referenceProperNouns: ["韩立", "韩老魔", "韩小子", "七玄门", "黄枫谷", "掌天瓶", "青元剑诀", "南宫婉"],
      });
      expect(result.report!.evidence.filter((item) => item.ruleId === "reference:proper-noun-leak")
        .map((item) => item.matchedText)).toEqual(["掌天瓶", "青元剑诀", "南宫婉"]);
    } finally {
      storage.close();
    }
  });

  it("经纬白名单读取失败如实提示，但仍完成扫描", async () => {
    const bookRoot = await createBook({ referenceProperNouns: ["韩立"], chapters: [{ number: 1, content: "韩立来了。" }] });
    // 真实数据库未应用经纬迁移，书内章节与显式参考词仍可从磁盘读取。
    initializeStorageDatabase({ databasePath: ":memory:" });
    const result = await runBoundPublish(bookRoot);
    expect(result.notes.join(" ")).toContain("专名白名单读取失败");
    expect(referenceEvidence(result).map((item) => item.matchedText)).toEqual(["韩立"]);
  });

  it("真实投稿入口复用正式提交词表，只发提醒，并豁免本书已确认别名", async () => {
    const content = "归雁台中，照水盟派人带上赤尾印、墨玉牒与回澜坞旧图，前往星铃谷。";
    const bookRoot = await createBook({ platform: "generic", chapters: [{ number: 1, content }] });
    const storage = initializeStorageDatabase({ databasePath: ":memory:" });
    runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
    const now = new Date();
    await createBookRepository(storage).create({ id: "book-1", name: "测试书", jingweiMode: "dynamic", currentChapter: 1, createdAt: now, updatedAt: now });
    await createStoryJingweiSectionRepository(storage).create({
      id: "confirmed-locations", bookId: "book-1", key: "locations", name: "地点", description: "", icon: null, order: 1,
      enabled: true, showInSidebar: true, participatesInAi: true, defaultVisibility: "tracked", fieldsJson: [],
      builtinKind: "locations", sourceTemplate: null, createdAt: now, updatedAt: now,
    });
    await createStoryJingweiEntryRepository(storage).create({
      id: "own-lore", bookId: "book-1", sectionId: "confirmed-locations", category: "locations", title: "回澜坞（旧址）",
      contentMd: "港口的旧址。", tags: [], aliases: ["照水盟"], fields: { aliases: ["赤尾印"] }, customFields: {},
      status: "confirmed", layer: "canon", relatedChapterNumbers: [], relatedEntryIds: [],
      visibilityRule: { type: "tracked" }, participatesInAi: true, tokenBudget: null, createdAt: now, updatedAt: now,
    });
    const clean = await runBoundPublish(bookRoot);
    expect(referenceEvidence(clean)).toEqual([]);
    expect(clean.summary).not.toContain("参考专名检查未完成");

    await writeReferenceSources(bookRoot);
    const submitted = await runBookRegisterGuardrail({ bookId: "book-1", bookRoot, storage, content });
    const result = await runBoundPublish(bookRoot);
    const evidence = referenceEvidence(result);
    const expected = ["归雁台", "墨玉牒", "星铃谷"].sort();
    expect(submitted.passed).toBe(false);
    expect(submitted.sourceTermHits.map((item) => item.matched).sort()).toEqual(expected);
    expect(evidence.map((item) => item.matchedText).sort()).toEqual(expected);
    expect(evidence.every((item) => item.severity === "medium" && item.chapterNumber === 1 && item.message.includes("不能据此认定抄袭"))).toBe(true);
    expect(evidence.find((item) => item.matchedText === "归雁台")?.source).toContain("潮音录");
    expect(evidence.find((item) => item.matchedText === "归雁台")?.source).toContain("山川旧事");
    expect(result.blockCount).toBe(clean.blockCount);
    expect(result.warnCount).toBe(clean.warnCount + expected.length);
  });

  it("真实投稿入口遇损坏文风仍检查机制卡，没有命中也提示检查不完整", async () => {
    const content = `${"石桥那头风声渐紧，行人忙着收拾摊子。".repeat(65)}众人前往星铃谷。`;
    const bookRoot = await createBook({ platform: "generic", chapters: [{ number: 1, content }] });
    const storage = initializeStorageDatabase({ databasePath: ":memory:" });
    runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
    const baseline = await runBoundPublish(bookRoot);
    expect(referenceEvidence(baseline)).toEqual([]);
    expect(baseline.summary).not.toContain("参考专名检查未完成");
    await writeReferenceSources(bookRoot);
    await writeFile(join(bookRoot, STYLE_PRESET_RELATIVE_PATH), "{损坏文风", "utf8");
    const partial = await runBoundPublish(bookRoot);
    expect(referenceEvidence(partial).map((item) => item.matchedText)).toEqual(["星铃谷"]);
    expect(partial.notes.join(" ")).toContain("文风预设读取失败");
    expect(partial.summary).toContain("参考专名检查未完成");

    await writeFile(join(bookRoot, "book.json"), "{损坏书籍配置", "utf8");
    const withoutMeta = await runBoundPublish(bookRoot);
    expect(referenceEvidence(withoutMeta).map((item) => item.matchedText)).toEqual(["星铃谷"]);
    expect(withoutMeta.notes.join(" ")).toContain("书籍配置（book.json）读取失败");

    await writeFile(join(bookRoot, MECHANISM_CARDS_RELATIVE_PATH), "{损坏机制卡", "utf8");
    const unavailable = await runBoundPublish(bookRoot);
    expect(referenceEvidence(unavailable)).toEqual([]);
    expect(unavailable.notes.join(" ")).toContain("机制卡读取失败");
    expect(unavailable.summary).toContain("参考专名检查未完成");
    expect(unavailable.status).toBe("has-warnings");
    expect(unavailable.report?.status).toBe("has-warnings");
    expect(unavailable.report?.evidence).toContainEqual(expect.objectContaining({ ruleId: "reference:source-unavailable", severity: "medium" }));
    expect(unavailable.warnCount).toBe(baseline.warnCount + 1);
  });

  it("requires bookId and bookRoot", async () => {
    expect((await handlePublishCheck({ bookId: "", bookRoot: "/tmp" })).error).toBe("missing-book-id");
    expect((await handlePublishCheck({ bookId: "book-1", bookRoot: "" })).error).toBe("missing-book-root");
  });
});
