import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import type { RuntimeStateSnapshot } from "@vivy1024/novelfork-core";
import { afterEach, describe, expect, it } from "vitest";

import { createBookRepository } from "../../jingwei/repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../../jingwei/repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../../jingwei/repositories/section-repo.js";
import { createHooksChannel } from "./hooks-channel.js";
import { resolvePacingProfile } from "../../pacing-profile/profile.js";
import type { SceneSpec } from "../../../handlers/scene-spec-handler.js";

const tempDirs: string[] = [];
const now = new Date("2026-06-22T00:00:00.000Z");

async function createStorage(): Promise<StorageDatabase> {
  const dir = join(tmpdir(), `novelfork-hooks-channel-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  await createBookRepository(storage).create({
    id: "book-1",
    name: "凡人修仙录",
    jingweiMode: "dynamic",
    currentChapter: 20,
    createdAt: now,
    updatedAt: now,
  });
  return storage;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const sceneSpec: SceneSpec = {
  chapter: 20,
  title: "药园旧谜",
  wordTarget: 3000,
  scenes: [{ characters: ["韩立"], location: "七玄门药园", conflict: "小瓶秘密再起波澜", mood: "平静→紧张", outcome: "旧伏笔被重新触发", hooks_used: ["小瓶异动"], hooks_planted: [] }],
  constraints: [],
};

function snapshot(): RuntimeStateSnapshot {
  return {
    manifest: { schemaVersion: 2, language: "zh", lastAppliedChapter: 19, projectionVersion: 1, migrationWarnings: [] },
    currentState: { chapter: 19, facts: [] },
    hooks: {
      hooks: [
        { hookId: "stale-hook", startChapter: 3, type: "item_secret", status: "open", lastAdvancedChapter: 4, expectedPayoff: "小瓶异动", payoffTiming: "slow-burn", notes: "小瓶长期未被解释" },
        { hookId: "active-hook", startChapter: 18, type: "threat", status: "progressing", lastAdvancedChapter: 19, expectedPayoff: "墨大夫逼问", payoffTiming: "near-term", notes: "与韩立本章冲突相关" },
        { hookId: "resolved-hook", startChapter: 1, type: "minor", status: "resolved", lastAdvancedChapter: 5, expectedPayoff: "旧包袱", notes: "已解决，不应优先" },
        { hookId: "future-hook", startChapter: 20, type: "future", status: "open", lastAdvancedChapter: 20, expectedPayoff: "未来伏笔", notes: "当前章不应注入" },
      ],
    },
    chapterSummaries: { rows: [] },
    resourceLedger: { resources: [] },
    knowledge: { events: [] },
    timeline: { entries: [] },
  };
}

describe("hooks channel", () => {
  it("combines runtime hooks, pending hooks and foreshadowing entries with stale active hooks boosted", async () => {
    const storage = await createStorage();
    try {
      const sections = createStoryJingweiSectionRepository(storage);
      const entries = createStoryJingweiEntryRepository(storage);
      await sections.create({ id: "sec-hooks", bookId: "book-1", key: "foreshadowing", name: "伏笔", description: "", icon: null, order: 1, enabled: true, showInSidebar: true, participatesInAi: true, defaultVisibility: "tracked", fieldsJson: [], builtinKind: "foreshadowing", sourceTemplate: null, createdAt: now, updatedAt: now });
      await entries.create({ id: "jingwei-hook", bookId: "book-1", sectionId: "sec-hooks", title: "小瓶旧谜", contentMd: "小瓶异动曾在第3章出现，尚未解释。", summaryMd: "小瓶旧谜未解。", tags: ["小瓶"], aliases: [], customFields: { category: "foreshadowing" }, relatedChapterNumbers: [3, 19], relatedEntryIds: [], visibilityRule: { type: "tracked", keywords: ["小瓶"] }, participatesInAi: true, tokenBudget: null, priorityTier: "relevant", importance: 80, summaryL0: "小瓶旧谜未解。", createdAt: now, updatedAt: now });

      const result = await createHooksChannel().run({
        storage,
        bookId: "book-1",
        currentChapter: 20,
        runtimeSnapshot: snapshot(),
        pendingHooks: ["墨大夫对小瓶产生新怀疑"],
        sceneSpec,
        sceneText: "韩立在药园察觉小瓶异动，墨大夫逼问。",
        entities: ["韩立", "小瓶"],
      });

      const ids = result.cards.map((card) => card.sourceId);
      const text = result.cards.map((card) => `${card.title}\n${card.content}`).join("\n");
      // 经纬伏笔条目是权威，排最前；Runtime 伏笔按相关度排在其后，长期未推进的最靠前
      expect(ids[0]).toBe("jingwei-hook");
      expect(ids[1]).toBe("stale-hook");
      expect(ids).toContain("active-hook");
      expect(ids).toContain("pending-hook:0");
      expect(ids).toContain("jingwei-hook");
      expect(text).not.toContain("future-hook");
      expect(text).not.toContain("未来伏笔");
      expect(ids.indexOf("resolved-hook")).toBeGreaterThan(ids.indexOf("active-hook"));
      expect(result.cards[1]?.reason).toContain("长期未推进");
      expect(result.cards[1]?.reason).toContain("只作证据");
    } finally {
      storage.close();
    }
  });

  it("名额不够时先保经纬伏笔条目，同名的 Runtime 伏笔不重复注入", async () => {
    const storage = await createStorage();
    try {
      const sections = createStoryJingweiSectionRepository(storage);
      const entries = createStoryJingweiEntryRepository(storage);
      await sections.create({ id: "sec-hooks", bookId: "book-1", key: "foreshadowing", name: "伏笔", description: "", icon: null, order: 1, enabled: true, showInSidebar: true, participatesInAi: true, defaultVisibility: "tracked", fieldsJson: [], builtinKind: "foreshadowing", sourceTemplate: null, createdAt: now, updatedAt: now });
      await entries.create({ id: "jingwei-bottle", bookId: "book-1", sectionId: "sec-hooks", title: "小瓶异动", contentMd: "小瓶异动尚未解释。", summaryMd: null, tags: [], aliases: [], customFields: { category: "foreshadowing" }, relatedChapterNumbers: [3], relatedEntryIds: [], visibilityRule: { type: "tracked" }, participatesInAi: true, tokenBudget: null, priorityTier: "relevant", importance: 10, summaryL0: null, createdAt: now, updatedAt: now });

      const merged = await createHooksChannel().run({
        storage,
        bookId: "book-1",
        currentChapter: 20,
        runtimeSnapshot: snapshot(),
        entities: ["小瓶"],
      });
      const mergedIds = merged.cards.map((card) => card.sourceId);
      expect(mergedIds[0]).toBe("jingwei-bottle");
      // stale-hook 的预期兑现就是「小瓶异动」，与经纬条目是同一条伏笔
      expect(mergedIds).not.toContain("stale-hook");
      expect(mergedIds).toContain("active-hook");

      const limited = await createHooksChannel().run({
        storage,
        bookId: "book-1",
        currentChapter: 20,
        runtimeSnapshot: snapshot(),
        pendingHooks: ["墨大夫对小瓶产生新怀疑"],
        entities: ["小瓶"],
        limit: 1,
      });
      expect(limited.cards.map((card) => card.sourceId)).toEqual(["jingwei-bottle"]);
    } finally {
      storage.close();
    }
  });

  it("休眠长线伏笔：第 5 章埋下、无 targetChapter、与本章无关，写第 300 章时仍被提醒；修第 4 章时不提醒", async () => {
    const storage = await createStorage();
    try {
      const sections = createStoryJingweiSectionRepository(storage);
      const entries = createStoryJingweiEntryRepository(storage);
      await sections.create({ id: "sec-hooks", bookId: "book-1", key: "foreshadowing", name: "伏笔", description: "", icon: null, order: 1, enabled: true, showInSidebar: true, participatesInAi: true, defaultVisibility: "tracked", fieldsJson: [], builtinKind: "foreshadowing", sourceTemplate: null, createdAt: now, updatedAt: now });
      await entries.create({ id: "hook-jade", bookId: "book-1", sectionId: "sec-hooks", title: "玉佩来历", contentMd: "老者留下的玉佩背面刻着一个「秦」字。", summaryMd: null, tags: [], aliases: [], customFields: {}, relatedChapterNumbers: [5], relatedEntryIds: [], visibilityRule: { type: "tracked" }, participatesInAi: true, tokenBudget: null, priorityTier: "relevant", importance: 0, summaryL0: null, createdAt: now, updatedAt: now, category: "foreshadowing", fields: { status: "已埋设", plantedChapter: 5 } });
      await entries.create({ id: "hook-fresh", bookId: "book-1", sectionId: "sec-hooks", title: "新埋伏笔", contentMd: "第290章刚埋。", summaryMd: null, tags: [], aliases: [], customFields: {}, relatedChapterNumbers: [290], relatedEntryIds: [], visibilityRule: { type: "tracked" }, participatesInAi: true, tokenBudget: null, priorityTier: "relevant", importance: 0, summaryL0: null, createdAt: now, updatedAt: now, category: "foreshadowing", fields: { status: "已埋设", plantedChapter: 290 } });

      const result = await createHooksChannel().run({ storage, bookId: "book-1", currentChapter: 300, entities: ["韩立"] });
      const dormant = result.cards.filter((card) => card.tags.includes("dormant-hook"));
      expect(dormant.map((card) => card.sourceId)).toEqual(["hook-jade"]);
      expect(dormant[0]?.content).toContain("埋于第 5 章");
      expect(dormant[0]?.content).toContain("已 295 章没有推进");
      expect(dormant[0]?.content).toContain("「秦」字");
      // 同一条伏笔只留提醒卡一份表达
      expect(result.cards.filter((card) => card.sourceId === "hook-jade")).toHaveLength(1);
      expect(result.diagnostics).toMatchObject({ dormantHooks: [expect.objectContaining({ entryId: "hook-jade", idleChapters: 295 })] });

      const tight = await createHooksChannel().run({ storage, bookId: "book-1", currentChapter: 300, entities: ["韩立"], dormantThresholdChapters: 500 });
      expect(tight.cards.some((card) => card.tags.includes("dormant-hook"))).toBe(false);

      const revise = await createHooksChannel().run({ storage, bookId: "book-1", currentChapter: 4, entities: ["韩立"] });
      expect(revise.cards.some((card) => card.tags.includes("dormant-hook"))).toBe(false);
    } finally {
      storage.close();
    }
  });

  it("到期卡的提前量按本书节奏档案 foreshadowDueWindowWords 换算", async () => {
    const storage = await createStorage();
    try {
      const sections = createStoryJingweiSectionRepository(storage);
      const entries = createStoryJingweiEntryRepository(storage);
      await sections.create({ id: "sec-hooks", bookId: "book-1", key: "foreshadowing", name: "伏笔", description: "", icon: null, order: 1, enabled: true, showInSidebar: true, participatesInAi: true, defaultVisibility: "tracked", fieldsJson: [], builtinKind: "foreshadowing", sourceTemplate: null, createdAt: now, updatedAt: now });
      await entries.create({ id: "hook-sword", bookId: "book-1", sectionId: "sec-hooks", title: "断剑来历", contentMd: "第10章埋下的断剑。", summaryMd: null, tags: [], aliases: [], customFields: {}, relatedChapterNumbers: [], relatedEntryIds: [], visibilityRule: { type: "tracked" }, participatesInAi: true, tokenBudget: null, priorityTier: "relevant", importance: 80, summaryL0: null, createdAt: now, updatedAt: now, category: "foreshadowing", fields: { status: "已埋设", plantedChapter: 10, targetRange: "24-30" } });

      // 默认提前量 2 章：起点差 4 章，不算到期
      const base = await createHooksChannel().run({ storage, bookId: "book-1", currentChapter: 20, entities: ["韩立"] });
      expect(base.cards.some((card) => card.tags.includes("due-hook"))).toBe(false);

      // 作者把提前量调到 1.5 万字（5 章）：同一条伏笔进入「即将到期」
      const widened = resolvePacingProfile({ bookId: "book-1", bookConfig: { pacingOverrides: { foreshadowDueWindowWords: 15_000 } } });
      const result = await createHooksChannel().run({ storage, bookId: "book-1", currentChapter: 20, entities: ["韩立"], pacingProfile: widened });
      const due = result.cards.find((card) => card.tags.includes("due-hook"));
      expect(due?.sourceId).toBe("hook-sword");
      expect(due?.content).toContain("即将到期");
    } finally {
      storage.close();
    }
  });

  it("修旧章：埋设章在当前章之后的经纬伏笔不注入（条目没填 relatedChapterNumbers、只在 fields.plantedChapter 记章号时也一样）", async () => {
    const storage = await createStorage();
    try {
      const sections = createStoryJingweiSectionRepository(storage);
      const entries = createStoryJingweiEntryRepository(storage);
      await sections.create({ id: "sec-hooks", bookId: "book-1", key: "foreshadowing", name: "伏笔", description: "", icon: null, order: 1, enabled: true, showInSidebar: true, participatesInAi: true, defaultVisibility: "tracked", fieldsJson: [], builtinKind: "foreshadowing", sourceTemplate: null, createdAt: now, updatedAt: now });
      await entries.create({ id: "hook-future", bookId: "book-1", sectionId: "sec-hooks", title: "小瓶真相", contentMd: "第250章才埋下的小瓶真相。", summaryMd: null, tags: ["小瓶"], aliases: [], customFields: {}, relatedChapterNumbers: [], relatedEntryIds: [], visibilityRule: { type: "tracked" }, participatesInAi: true, tokenBudget: null, priorityTier: "relevant", importance: 80, summaryL0: null, createdAt: now, updatedAt: now, category: "foreshadowing", fields: { status: "已埋设", plantedChapter: 250 } });
      await entries.create({ id: "hook-past", bookId: "book-1", sectionId: "sec-hooks", title: "小瓶异响", contentMd: "第10章埋下的小瓶异响。", summaryMd: null, tags: ["小瓶"], aliases: [], customFields: {}, relatedChapterNumbers: [], relatedEntryIds: [], visibilityRule: { type: "tracked" }, participatesInAi: true, tokenBudget: null, priorityTier: "relevant", importance: 80, summaryL0: null, createdAt: now, updatedAt: now, category: "foreshadowing", fields: { status: "已埋设", plantedChapter: 10 } });

      const result = await createHooksChannel().run({ storage, bookId: "book-1", currentChapter: 20, entities: ["小瓶"] });
      const ids = result.cards.map((card) => card.sourceId);
      expect(ids).toContain("hook-past");
      expect(ids).not.toContain("hook-future");
    } finally {
      storage.close();
    }
  });

  it("第 300 章：200 条久未推进的无关 Runtime 伏笔不再一刀切 +65 挤掉本章场景点名的伏笔", async () => {
    const storage = await createStorage();
    try {
      const stale = Array.from({ length: 200 }, (_, index) => ({
        hookId: `stale-${String(index).padStart(3, "0")}`,
        startChapter: 1 + (index % 50),
        type: "minor",
        status: "open" as const,
        lastAdvancedChapter: 1 + (index % 50),
        expectedPayoff: `旧事${index}`,
        notes: "很久没提",
      }));
      const relevant = { hookId: "bell-hook", startChapter: 296, type: "mystery", status: "open" as const, lastAdvancedChapter: 298, expectedPayoff: "铜铃夜响", notes: "铜铃与青石镇有关" };
      const runtimeSnapshot = { ...snapshot(), hooks: { hooks: [...stale, relevant] } } as RuntimeStateSnapshot;
      const result = await createHooksChannel().run({
        storage,
        bookId: "book-1",
        currentChapter: 300,
        runtimeSnapshot,
        sceneSpec: { ...sceneSpec, chapter: 300, scenes: [{ ...sceneSpec.scenes[0]!, location: "青石镇", hooks_used: ["铜铃夜响"] }] },
        entities: ["韩立"],
        limit: 24,
      });
      const ids = result.cards.map((card) => card.sourceId);
      expect(ids).toHaveLength(24);
      expect(ids[0]).toBe("bell-hook");
    } finally {
      storage.close();
    }
  });

  it("returns skipped warning when no hooks are available", async () => {
    const storage = await createStorage();
    try {
      const result = await createHooksChannel().run({ storage, bookId: "book-1", currentChapter: 20 });

      expect(result.status).toBe("skipped");
      expect(result.cards).toEqual([]);
      expect(result.warnings?.[0]).toContain("hooks channel 为空");
    } finally {
      storage.close();
    }
  });
});
