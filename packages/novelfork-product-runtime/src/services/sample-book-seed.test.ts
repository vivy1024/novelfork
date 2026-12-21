import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getStorageDatabase } from "@vivy1024/novelfork-core";
import { initializeNovelRuntimeStorage } from "../adapters/storage";
import { novelForkProductBookService, type ProductActor, type ProductBookInput } from "./book-provision";
import { bookRuntimeBindingService } from "./book-binding";
import { createSampleBookSeeder, SAMPLE_BOOK_TITLE, SAMPLE_CHAPTERS } from "./sample-book-seed";
import { readChapterAnnotations } from "../../../novel-plugin/src/engine/chapter-annotations/store";
import { listLedgerEntries } from "../../../novel-plugin/src/handlers/jingwei-ledger-store";
import { createJingweiPremiseRepository } from "../../../novel-plugin/src/engine/jingwei/repositories/premise-repo";
import { createBookRepository } from "../../../novel-plugin/src/engine/jingwei/repositories/book-repo";
import { readBookSettlementFreshness } from "../../../novel-plugin/src/engine/narrative-memory/settlement-freshness";
import { readChapterSettlementRecord } from "../../../novel-plugin/src/engine/narrative-memory/settlement-idempotency";
import { handleWritePreflight, listRecentMemoryChapterSummaries } from "../../../novel-plugin/src/handlers/write-preflight";

let root: string;
const owner: ProductActor = { userId: `sample-owner-${crypto.randomUUID()}`, role: "user" };
const bookRoots = new Map<string, string>();
const createCalls: Array<{ actor: ProductActor; input: ProductBookInput }> = [];
let failSaveOnce = false;
let denyAccess = false;
const books = {
  async create(actor: ProductActor, key: string, input: ProductBookInput) {
    createCalls.push({ actor, input });
    const bookRoot = join(root, input.bookId!);
    bookRoots.set(input.bookId!, bookRoot);
    // 正式建书/鉴权/绑定/文件服务均保留；仅将测试书安放在隔离外部目录，测试不执行 git 状态变更。
    return novelForkProductBookService.create(actor, key, { ...input, projectInit: { source: "new", workspaceRoot: bookRoot, managedByNovelFork: false } });
  },
  async getTrustedBookConfiguration(bookId: string, actor: ProductActor) {
    if (denyAccess) throw new Error("trusted access denied");
    return novelForkProductBookService.getTrustedBookConfiguration(bookId, actor);
  },
  createWorkspaceChapter: novelForkProductBookService.createWorkspaceChapter.bind(novelForkProductBookService),
  async saveWorkspaceResource(...args: Parameters<typeof novelForkProductBookService.saveWorkspaceResource>) {
    if (failSaveOnce) { failSaveOnce = false; throw new Error("simulated interrupted write"); }
    return novelForkProductBookService.saveWorkspaceResource(...args);
  },
  writeWorkspaceFile: novelForkProductBookService.writeWorkspaceFile.bind(novelForkProductBookService),
  readWorkspaceFile: novelForkProductBookService.readWorkspaceFile.bind(novelForkProductBookService),
};

beforeAll(async () => {
  initializeNovelRuntimeStorage();
  root = await mkdtemp(join(tmpdir(), "novelfork-sample-seed-"));
});
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

describe("原创示例作品", () => {
  test("三章各有1200–1800字，正文段首为两个全角空格，保留可检查的连续性练习", () => {
    for (const chapter of SAMPLE_CHAPTERS) {
      const body = chapter.content.split("\n\n").slice(1);
      const length = body.join("").replace(/\s/gu, "").length;
      expect(length).toBeGreaterThanOrEqual(1200);
      expect(length).toBeLessThanOrEqual(1800);
      expect(body.filter((paragraph) => paragraph.trim()).every((paragraph) => paragraph.startsWith("　　"))).toBe(true);
    }
    expect(SAMPLE_CHAPTERS[0].content).toContain("挂左腕");
    expect(SAMPLE_CHAPTERS[2].content).toContain("铜哨在右腕");
  });

  test("零模型调用，经正规建书服务生成元数据、三章、旁批、卷纲、角色和伏笔", async () => {
    const seed = createSampleBookSeeder({ books });
    const result = await seed(owner);
    expect(result).toMatchObject({ created: true, title: SAMPLE_BOOK_TITLE });
    expect(createCalls[0]).toMatchObject({ actor: owner, input: { genre: "悬疑奇幻", language: "zh", projectInit: { source: "new", managedByNovelFork: true } } });
    const { root: trustedRoot, config } = await novelForkProductBookService.getTrustedBookConfiguration(result.bookId, owner);
    expect(config).toMatchObject({ title: SAMPLE_BOOK_TITLE, pacingPreset: "standard", license: "MIT", sampleBookSeed: { complete: true } });
    expect((await createJingweiPremiseRepository(getStorageDatabase()).getByBook(result.bookId))?.logline).toContain("修钟学徒");
    expect((await createBookRepository(getStorageDatabase()).getById(result.bookId))?.currentChapter).toBe(3);
    const binding = await bookRuntimeBindingService.getByBookId(result.bookId);
    expect(binding?.createdByUserId).toBe(owner.userId);
    expect((await novelForkProductBookService.listBookNarrators(result.bookId, owner)).length).toBeGreaterThan(0);
    const workspace = await novelForkProductBookService.getWorkspace(result.bookId, owner);
    const chapters = workspace.resources.filter((resource) => resource.kind === "chapter");
    expect(chapters).toHaveLength(3);
    for (const chapter of chapters) {
      const number = Number(chapter.metadata.chapterNumber);
      expect(chapter.content).toBe(SAMPLE_CHAPTERS[number - 1]!.content);
      expect(chapter.path).toMatch(/^chapters\//u);
      expect(await readFile(join(trustedRoot, chapter.path), "utf8")).toBe(chapter.content);
    }
    const annotations = await readChapterAnnotations(trustedRoot, 1);
    expect(annotations.annotations).toHaveLength(2);
    for (const note of annotations.annotations) {
      expect(note.kind).toBe("instruction");
      expect(SAMPLE_CHAPTERS[0].content.slice(note.quoteOffset, note.quoteOffset! + note.quote.length)).toBe(note.quote);
    }
    const rawAnnotations = JSON.parse(await readFile(join(trustedRoot, "story/annotations/chapter-0001.json"), "utf8"));
    expect(rawAnnotations).toMatchObject({ version: 1, chapterNumber: 1 });
    const storage = getStorageDatabase();
    expect(listLedgerEntries(storage, result.bookId, "characters").map((entry) => entry.title).sort()).toEqual(["林岚", "老陈", "苏晚"].sort());
    expect(listLedgerEntries(storage, result.bookId, "locations")).toHaveLength(1);
    expect(listLedgerEntries(storage, result.bookId, "rules")).toHaveLength(1);
    const outline = listLedgerEntries(storage, result.bookId, "outline");
    expect(outline).toHaveLength(5);
    expect(outline.find((entry) => entry.title.startsWith("第4章"))?.fields).toMatchObject({ chapterNumber: 4, status: "planned" });
    expect(outline.find((entry) => entry.title === "卷纲")?.fields).toMatchObject({ volumes: [{ title: "潮声与旧钟", chapterRange: { from: 1, to: 4 } }] });
    const hooks = listLedgerEntries(storage, result.bookId, "foreshadowing");
    expect(hooks).toHaveLength(2);
    expect(hooks.some((entry) => entry.fields.targetChapter === 4 && entry.fields.status === "planted")).toBe(true);
    expect(await readFile(join(trustedRoot, "story/volume_outline.md"), "utf8")).toContain("第4章");
  });

  test("示例原稿逐章结算，第4章写前预检可召回前三章", async () => {
    const actor: ProductActor = { userId: `sample-preflight-${crypto.randomUUID()}`, role: "user" };
    const { bookId } = await createSampleBookSeeder({ books })(actor);
    const { root: bookRoot } = await books.getTrustedBookConfiguration(bookId, actor);
    const storage = getStorageDatabase();
    const preflight = await handleWritePreflight({
      bookId, bookRoot, storage, chapterNumber: 4, sessionId: crypto.randomUUID(), buildRecall: true,
      userDirectives: "按第4章章纲续写，林岚与苏晚拒绝补盖准归印。",
    });
    expect(preflight.blockers).toEqual([]);
    expect(preflight.ok).toBe(true);
    expect(preflight.recall?.text).toContain("乳牙");
    expect(preflight.recentChapters.map(({ number }) => number).sort()).toEqual([1, 2, 3]);
    expect(preflight.recentChapters.find(({ number }) => number === 3)?.summary).toContain("陈长生");
    expect(preflight.memoryHealth).toMatchObject({ timeline: "ok", facts: "ok", events: "ok" });
    const freshness = await readBookSettlementFreshness(storage, bookId, bookRoot);
    expect(freshness.chapters.map(({ status }) => status)).toEqual(["fresh", "fresh", "fresh"]);
    expect(listRecentMemoryChapterSummaries(storage, bookId, 4).map(({ number }) => number)).toEqual([3, 2, 1]);
    expect(listLedgerEntries(storage, bookId, "chapter-summaries")).toHaveLength(3);
  });

  test("并发重入只创建一本，重复打开不覆盖作者改过的正文、书名与旁批", async () => {
    const seed = createSampleBookSeeder({ books });
    const actor: ProductActor = { userId: `sample-concurrent-${crypto.randomUUID()}`, role: "user" };
    const [first, second] = await Promise.all([seed(actor), seed(actor)]);
    expect(first.bookId).toBe(second.bookId);
    expect([first.created, second.created]).toEqual([true, false]);
    const { resource } = await books.createWorkspaceChapter(first.bookId, { chapterNumber: 1 }, actor);
    await novelForkProductBookService.saveWorkspaceResource(first.bookId, "chapter:1", "# 作者修订\n\n　　这是作者留下的新正文。\n", actor, { expectedHash: String(resource.metadata.chapterContentHash) });
    await novelForkProductBookService.updateBasicSettings(first.bookId, { title: "我的雾港" }, actor);
    const again = await seed(actor);
    expect(again).toMatchObject({ created: false, title: "我的雾港" });
    const workspace = await novelForkProductBookService.getWorkspace(first.bookId, actor);
    expect(workspace.resources.find((resource) => resource.id === "chapter:1")?.content).toContain("作者留下的新正文");
    expect((await readChapterAnnotations(bookRoots.get(first.bookId)!, 1)).annotations).toHaveLength(2);
  });

  test("中途失败可从持久化进度补全，不重复条目；不同用户样书互不可见", async () => {
    const seed = createSampleBookSeeder({ books });
    const actor: ProductActor = { userId: `sample-retry-${crypto.randomUUID()}`, role: "user" };
    failSaveOnce = true;
    await expect(seed(actor)).rejects.toThrow("simulated interrupted write");
    const result = await seed(actor);
    expect(result.created).toBe(true);
    expect(result.bookId).not.toBe((await seed(owner)).bookId);
    expect(listLedgerEntries(getStorageDatabase(), result.bookId, "characters")).toHaveLength(3);
    await expect(novelForkProductBookService.getTrustedBookConfiguration(result.bookId, owner)).rejects.toThrow();
    expect((await novelForkProductBookService.getWorkspace(result.bookId, actor)).resources.filter((resource) => resource.kind === "chapter")).toHaveLength(3);
  });

  test("建书中断后只补结原稿，不重复结算、不把预置事实套在作者改稿上", async () => {
    const actor: ProductActor = { userId: `sample-modified-${crypto.randomUUID()}`, role: "user" };
    const seed = createSampleBookSeeder({ books: {
      ...books,
      async saveWorkspaceResource(...args) {
        const saved = await books.saveWorkspaceResource(...args);
        if (args[1] === "chapter:2") throw new Error("第二章保存后中断");
        return saved;
      },
    } });
    await expect(seed(actor)).rejects.toThrow("第二章保存后中断");
    const bookId = createCalls[createCalls.length - 1]!.input.bookId!;
    const { resource } = await books.createWorkspaceChapter(bookId, { chapterNumber: 2 }, actor);
    await books.saveWorkspaceResource(bookId, resource.id, "# 第二章\n\n　　他们没有出门验灯。\n", actor, { expectedHash: String(resource.metadata.chapterContentHash) });
    await createSampleBookSeeder({ books })(actor);
    const storage = getStorageDatabase();
    expect(readChapterSettlementRecord(storage, { bookId, chapterNumber: 1 })?.settlementCount).toBe(1);
    expect(readChapterSettlementRecord(storage, { bookId, chapterNumber: 2 })).toBeUndefined();
    expect(listRecentMemoryChapterSummaries(storage, bookId, 4).map(({ number }) => number)).toEqual([3, 1]);
    expect(listLedgerEntries(storage, bookId, "chapter-summaries").map(({ fields }) => fields.chapterNumber).sort()).toEqual([1, 3]);
  });

  test("可信根鉴权失败时不会访问任何领域数据", async () => {
    const actor: ProductActor = { userId: `sample-denied-${crypto.randomUUID()}`, role: "user" };
    denyAccess = true;
    try {
      await expect(createSampleBookSeeder({ books })(actor)).rejects.toThrow("trusted access denied");
      const call = createCalls[createCalls.length - 1]!;
      expect(listLedgerEntries(getStorageDatabase(), call.input.bookId!, "characters")).toHaveLength(0);
    } finally { denyAccess = false; }
  });
});
