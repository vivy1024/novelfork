import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { handleJingweiRead } from "../../../handlers/jingwei-read-unified.js";
import { buildNarrativeContext } from "../../narrative-memory/build-narrative-context.js";
import { describeDueForeshadow, loadDueForeshadows, renderDueForeshadowSection } from "../../narrative-memory/foreshadow-due.js";
import { buildJingweiContext } from "../context/build-jingwei-context.js";
import { resolveDefaultReadChapter } from "../context/default-read-chapter.js";
import { createBookRepository } from "../repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../repositories/section-repo.js";
import type { CreateStoryJingweiEntryInput, CreateStoryJingweiSectionInput, JingweiVisibilityRule } from "../types.js";
import { buildJingweiBrief } from "./build-jingwei-brief.js";
import { readJingweiCategory } from "./read-jingwei-category.js";
import { searchJingwei } from "./search-jingwei.js";

const tempDirs: string[] = [];
const NOW = new Date("2026-06-22T00:00:00.000Z");
const SECRET = "绝密核心真相：玄冥殿主其实是主角亲生父亲，掌握太初禁术。";
const RUMOR = "江湖传闻北境有一座神秘黑殿。";

async function createStorage(currentChapter = 0): Promise<{ storage: StorageDatabase; dir: string }> {
  const dir = join(tmpdir(), `novelfork-read-disclosure-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  await createBookRepository(storage).create({ id: "book-1", name: "披露读取", jingweiMode: "dynamic", currentChapter, createdAt: NOW, updatedAt: NOW });
  return { storage, dir };
}

function section(input: Pick<CreateStoryJingweiSectionInput, "id" | "key" | "name"> & Partial<CreateStoryJingweiSectionInput>): CreateStoryJingweiSectionInput {
  return {
    bookId: "book-1", description: "", icon: null, order: 0, enabled: true, showInSidebar: true, participatesInAi: true,
    defaultVisibility: "global", fieldsJson: [], builtinKind: null, sourceTemplate: null, createdAt: NOW, updatedAt: NOW,
    ...input,
  };
}

function entry(input: Pick<CreateStoryJingweiEntryInput, "id" | "sectionId" | "title" | "contentMd"> & Partial<CreateStoryJingweiEntryInput>): CreateStoryJingweiEntryInput {
  return {
    bookId: "book-1", tags: [], aliases: [], customFields: {}, relatedChapterNumbers: [], relatedEntryIds: [],
    visibilityRule: { type: "global" }, participatesInAi: true, tokenBudget: null, priorityTier: "core",
    createdAt: NOW, updatedAt: NOW, status: "confirmed", lifecycle: "active",
    ...input,
  };
}

/** 只设传闻起始章（第 8 章）的设定条目：此前 hidden，此后一直是 rumored（没有 visibleAfterChapter）。 */
async function seedRumorOnly(storage: StorageDatabase, rule: JingweiVisibilityRule = { type: "global", rumoredFromChapter: 8 }) {
  await createStoryJingweiSectionRepository(storage).create(section({ id: "sec-world", key: "world-model", name: "世界模型", builtinKind: "world-model" }));
  await createStoryJingweiEntryRepository(storage).create(entry({
    id: "secret", sectionId: "sec-world", title: "玄冥殿秘法", contentMd: SECRET, summaryMd: "绝密摘要：殿主身份", summaryL0: RUMOR,
    category: "world-model", visibilityRule: rule, fields: { truth: "殿主是父亲" },
  }));
}

function allText(value: unknown): string {
  return JSON.stringify(value);
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("经纬读取四入口统一走章节披露（只设 rumoredFromChapter）", () => {
  it("brief：第 5 章 hidden 不返回；第 10 章 rumored 只给标题 + 传闻文案", async () => {
    const { storage } = await createStorage();
    try {
      await seedRumorOnly(storage);
      const ch5 = await buildJingweiBrief({ storage, bookId: "book-1", chapterNumber: 5 });
      expect(ch5.coreBrief.map((item) => item.entryId)).not.toContain("secret");
      expect(allText(ch5)).not.toContain("玄冥殿秘法");

      const ch10 = await buildJingweiBrief({ storage, bookId: "book-1", chapterNumber: 10, tokenBudget: 20_000 });
      const item = ch10.coreBrief.find((candidate) => candidate.entryId === "secret");
      expect(item?.title).toBe("玄冥殿秘法");
      expect(item?.contentMd).toContain(RUMOR);
      expect(allText(ch10)).not.toContain("太初禁术");
      expect(allText(ch10)).not.toContain("殿主身份");
    } finally {
      storage.close();
    }
  });

  it("category：hidden 不返回；rumored 即使 detailLevel=full 也只有传闻文案", async () => {
    const { storage } = await createStorage();
    try {
      await seedRumorOnly(storage);
      const ch5 = await readJingweiCategory({ storage, bookId: "book-1", category: "world-model", chapterNumber: 5, detailLevel: "full" });
      expect(ch5.items).toHaveLength(0);
      const ch10 = await readJingweiCategory({ storage, bookId: "book-1", category: "world-model", chapterNumber: 10, detailLevel: "full" });
      expect(ch10.items.map((item) => item.entryId)).toEqual(["secret"]);
      expect(ch10.items[0]?.contentMd).toBe(`【传闻】${RUMOR}`);
      expect(allText(ch10)).not.toContain("太初禁术");
    } finally {
      storage.close();
    }
  });

  it("search：hidden 搜不到；rumored 标题可搜到但只给传闻，正文里的词搜不出它", async () => {
    const { storage } = await createStorage();
    try {
      await seedRumorOnly(storage);
      const ch5 = await searchJingwei({ storage, bookId: "book-1", query: "玄冥殿秘法", chapterNumber: 5 });
      expect(ch5.returnedCount).toBe(0);
      const ch10 = await searchJingwei({ storage, bookId: "book-1", query: "玄冥殿秘法", chapterNumber: 10, detailLevel: "full" });
      expect(ch10.items.map((item) => item.entryId)).toEqual(["secret"]);
      expect(ch10.items[0]?.contentMd).toBe(`【传闻】${RUMOR}`);
      expect(allText(ch10)).not.toContain("太初禁术");
      const byBody = await searchJingwei({ storage, bookId: "book-1", query: "太初禁术", chapterNumber: 10 });
      expect(byBody.returnedCount).toBe(0);
      // 作者侧搜索（authorView）不按章节披露遮挡，作者能搜到自己写的未揭示设定原文
      const author = await searchJingwei({ storage, bookId: "book-1", query: "太初禁术", authorView: true, includeUnconfirmed: true, detailLevel: "full" });
      expect(author.items[0]?.contentMd).toBe(SECRET);
    } finally {
      storage.close();
    }
  });

  it("旧 context：hidden 不进；rumored 只进传闻文案", async () => {
    const { storage } = await createStorage();
    try {
      await seedRumorOnly(storage);
      const ch5 = await buildJingweiContext({ storage, bookId: "book-1", currentChapter: 5 });
      expect(allText(ch5)).not.toContain("玄冥殿秘法");
      const ch10 = await buildJingweiContext({ storage, bookId: "book-1", currentChapter: 10 });
      expect(allText(ch10)).toContain(RUMOR);
      expect(allText(ch10)).not.toContain("太初禁术");
    } finally {
      storage.close();
    }
  });

  it("visibleAfterChapter 之后转为 revealed，全文照常返回", async () => {
    const { storage } = await createStorage();
    try {
      await seedRumorOnly(storage, { type: "global", rumoredFromChapter: 8, visibleAfterChapter: 30 });
      const ch30 = await readJingweiCategory({ storage, bookId: "book-1", category: "world-model", chapterNumber: 30, detailLevel: "full" });
      expect(ch30.items[0]?.contentMd).toBe(SECRET);
    } finally {
      storage.close();
    }
  });
});

describe("默认章节号 = 已写最大章 + 1", () => {
  async function writeIndex(bookRoot: string, numbers: readonly number[]) {
    await mkdir(join(bookRoot, "chapters"), { recursive: true });
    const index = numbers.map((number) => ({ number, title: `第${number}章`, fileName: `第${number}章.md`, wordCount: 100, updatedAt: NOW.toISOString() }));
    for (const number of numbers) await writeFile(join(bookRoot, "chapters", `第${number}章.md`), "正文");
    await writeFile(join(bookRoot, "chapters", "index.json"), JSON.stringify(index));
  }

  it("取章节索引 / 结算台账 / book.current_chapter 的最大值再加一", async () => {
    const { storage, dir } = await createStorage(2);
    try {
      expect(await resolveDefaultReadChapter({ storage, bookId: "book-1" })).toMatchObject({ chapter: 3, latestWrittenChapter: 2, source: "book" });
      await writeIndex(dir, [1, 2, 7]);
      expect(await resolveDefaultReadChapter({ storage, bookId: "book-1", bookRoot: dir })).toMatchObject({ chapter: 8, latestWrittenChapter: 7, source: "chapter-index" });
    } finally {
      storage.close();
    }
  });

  it("未传 chapterNumber：已写到第 7 章时按第 8 章判定，传闻条目只给传闻，并在 nextStepHint 提示传 chapterNumber", async () => {
    const { storage, dir } = await createStorage(0);
    try {
      await seedRumorOnly(storage);
      // book.current_chapter=0（建书后无人维护）：旧口径会按第 0 章把它当成全文可见。
      const before = await buildJingweiBrief({ storage, bookId: "book-1", bookRoot: dir });
      expect(before.coreBrief.map((item) => item.entryId)).not.toContain("secret");
      expect(before.nextStepHint).toContain("第 1 章");
      expect(before.nextStepHint).toContain("chapterNumber");

      await writeIndex(dir, [1, 2, 3, 4, 5, 6, 7]);
      const brief = await buildJingweiBrief({ storage, bookId: "book-1", bookRoot: dir, tokenBudget: 20_000 });
      const item = brief.coreBrief.find((candidate) => candidate.entryId === "secret");
      expect(item?.contentMd).toContain(RUMOR);
      expect(allText(brief)).not.toContain("太初禁术");
      expect(brief.nextStepHint).toContain("第 8 章");

      const search = await searchJingwei({ storage, bookId: "book-1", bookRoot: dir, query: "玄冥殿秘法", detailLevel: "full" });
      expect(search.items[0]?.contentMd).toBe(`【传闻】${RUMOR}`);
      expect(search.nextStepHint).toContain("第 8 章");
    } finally {
      storage.close();
    }
  });

  it("scope=entry 不传 chapterNumber 也做披露过滤：hidden 屏蔽，rumored 只给传闻", async () => {
    const { storage, dir } = await createStorage(0);
    try {
      await seedRumorOnly(storage);
      const hidden = await handleJingweiRead({ storage, bookId: "book-1", bookRoot: dir, scope: "entry", entryId: "secret" });
      expect(hidden.ok).toBe(true);
      expect(allText(hidden)).not.toContain("太初禁术");
      expect((hidden as { data: { withheldEntryIds?: string[] } }).data.withheldEntryIds).toEqual(["secret"]);

      await writeIndex(dir, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
      const rumored = await handleJingweiRead({ storage, bookId: "book-1", bookRoot: dir, scope: "entry", entryId: "secret" });
      expect(allText(rumored)).toContain(RUMOR);
      expect(allText(rumored)).not.toContain("太初禁术");
      expect(allText(rumored)).not.toContain("殿主是父亲");
      expect(rumored.summary).toContain("第 10 章");
    } finally {
      storage.close();
    }
  });
});

describe("到期伏笔按披露过滤", () => {
  async function seedDueHook(storage: StorageDatabase, rule: JingweiVisibilityRule) {
    await createStoryJingweiSectionRepository(storage).create(section({ id: "sec-hooks", key: "foreshadowing", name: "伏笔", builtinKind: "foreshadowing", defaultVisibility: "tracked" }));
    await createStoryJingweiEntryRepository(storage).create(entry({
      id: "hook-blood", sectionId: "sec-hooks", title: "血脉之谜", category: "foreshadowing",
      contentMd: "真相：主角是魔尊转世，左臂胎记会在满月觉醒。", summaryL0: "坊间说主角身世有古怪。",
      visibilityRule: rule,
      fields: { status: "已埋设", plantedChapter: 2, targetRange: "9-11", payoffConstraint: "由魔尊残魂亲口道破转世" },
    }));
  }

  it("hidden：只注入标题与本章需推进/回收的提示，不带正文与回收要求", async () => {
    const { storage } = await createStorage();
    try {
      await seedDueHook(storage, { type: "tracked", rumoredFromChapter: 20 });
      const due = loadDueForeshadows(storage, "book-1", 10);
      expect(due.map((hook) => hook.entryId)).toEqual(["hook-blood"]);
      const text = renderDueForeshadowSection(due);
      expect(text).toContain("血脉之谜");
      expect(text).toContain("本章需推进或回收");
      expect(text).not.toContain("魔尊转世");
      expect(text).not.toContain("残魂");
      expect(describeDueForeshadow(due[0]!)).not.toContain("胎记");
    } finally {
      storage.close();
    }
  });

  it("rumored：只带传闻文案；revealed：照常带回收要求", async () => {
    const { storage } = await createStorage();
    try {
      await seedDueHook(storage, { type: "tracked", rumoredFromChapter: 5, visibleAfterChapter: 11 });
      const rumoredText = renderDueForeshadowSection(loadDueForeshadows(storage, "book-1", 10));
      expect(rumoredText).toContain("坊间说主角身世有古怪");
      expect(rumoredText).not.toContain("魔尊转世");
      expect(rumoredText).not.toContain("残魂");
      const revealedText = renderDueForeshadowSection(loadDueForeshadows(storage, "book-1", 11));
      expect(revealedText).toContain("由魔尊残魂亲口道破转世");
    } finally {
      storage.close();
    }
  });
});

describe("写前上下文：退场条目输出约束行", () => {
  it("人物退场后不注入正文，只留一行「已退场」硬约束；最多 10 条", async () => {
    const { storage } = await createStorage();
    try {
      await createStoryJingweiSectionRepository(storage).create(section({ id: "sec-people", key: "characters", name: "人物", builtinKind: "characters" }));
      const repo = createStoryJingweiEntryRepository(storage);
      await repo.create(entry({
        id: "elder", sectionId: "sec-people", title: "墨老", category: "characters",
        contentMd: "墨老是韩立的师父，擅长长春功，第 20 章被韩立反杀。", visibilityRule: { type: "global", visibleUntilChapter: 20 },
      }));
      for (let index = 0; index < 12; index += 1) {
        await repo.create(entry({
          id: `extra-${index}`, sectionId: "sec-people", title: `路人${index}`, category: "characters",
          contentMd: `路人${index}的旧设定。`, visibilityRule: { type: "global", visibleUntilChapter: 5 },
        }));
      }

      const pkg = await buildNarrativeContext({
        storage, bookId: "book-1", purpose: "write_chapter", chapterNumber: 25, entities: [], sceneText: "韩立想起墨老", maxTokens: 6000,
        persistRetrievalLog: false,
      });
      const text = Object.values(pkg.sections).join("\n");
      expect(text).toContain("已退场：墨老（第 21 章起），除非作者明确要求，不要让其以活人身份出场。");
      expect(text).not.toContain("擅长长春功");
      const card = pkg.cards.find((candidate) => candidate.id === "jingwei:retired-constraints");
      expect(card?.channel).toBe("hard");
      expect(card?.content.split("\n")).toHaveLength(10);
      // 被本章场景提到的排在最前
      expect(card?.content.split("\n")[0]).toContain("墨老");
    } finally {
      storage.close();
    }
  });
});
