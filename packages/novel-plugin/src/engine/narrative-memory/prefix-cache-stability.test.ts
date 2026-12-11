import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createStorageDatabase, runStorageMigrations } from "@vivy1024/novelfork-core/storage";

import { renderRecallText } from "../../handlers/write-preflight.js";
import { createBookRepository } from "../jingwei/repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../jingwei/repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../jingwei/repositories/section-repo.js";
import { buildNarrativeContext } from "./build-narrative-context.js";
import { ensureNarrativeMemorySchema } from "./storage.js";

/** 真仓储 + 真预算 + 写前真实渲染出口，不用手工拼装的假前缀代替验证。 */
describe("连续写章静态前缀", () => {
  it("第 5、6 章更换角色、地点及场景文本，公共前缀逐字节稳定且不丢本章设定", async () => {
    const storage = createStorageDatabase({ databasePath: ":memory:" });
    try {
      runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
      ensureNarrativeMemorySchema(storage);
      const bookId = "prefix-book";
      const now = new Date("2026-01-01T00:00:00.000Z");
      await createBookRepository(storage).create({ id: bookId, name: "海上旧契", jingweiMode: "dynamic", currentChapter: 4, createdAt: now, updatedAt: now });
      await createStoryJingweiSectionRepository(storage).create({
        id: "prefix-section", bookId, key: "world-model", name: "本书设定", description: "", icon: null,
        order: 0, enabled: true, showInSidebar: true, participatesInAi: true, defaultVisibility: "global",
        fieldsJson: [], builtinKind: "world-model", sourceTemplate: null, createdAt: now, updatedAt: now,
      });
      const entries = createStoryJingweiEntryRepository(storage);
      // 特意按 id 倒序创建，并用不同优先级、不同章龄干扰评分排序。
      for (const item of [
        { id: "z-rule", title: "等价铁律", category: "rules", contentMd: "所有契约都必须付出等价代价。" },
        { id: "m-character", title: "林晚", category: "characters", contentMd: "林晚是守约的航海师，绝不拿同伴换取利益。" },
        { id: "n-character", title: "沈渡", category: "characters", contentMd: "沈渡只信铜秤，从不收纸票。" },
        { id: "m-location", title: "白礁港", category: "locations", contentMd: "白礁港用两道水闸防御潮灾。" },
        { id: "n-location", title: "石钟岛", category: "locations", contentMd: "石钟岛的古钟只能在落潮时敲响。" },
        { id: "y-rule", title: "公秤律", category: "rules", contentMd: "各港交易均须遵守同一秤制。" },
        { id: "y-prop", title: "公秤律", category: "props", contentMd: "这把秤刻有岛主的私印。" },
        { id: "a-world", title: "海潮世界", category: "world-model", contentMd: "这片海的潮汐由月石控制。" },
      ]) {
        await entries.create({
          ...item, bookId, sectionId: "prefix-section", summaryMd: item.contentMd, summaryL0: item.contentMd,
          layer: "canon", status: "confirmed", priorityTier: "core", importance: 90,
          tags: [], aliases: [], customFields: { category: item.category }, fields: {},
          relatedChapterNumbers: [], relatedEntryIds: [], visibilityRule: { type: "global" },
          participatesInAi: true, tokenBudget: null, createdAt: now, updatedAt: now,
        });
      }
      const fifthScene = { entities: ["林晚"], sceneText: "白礁港 等价铁律" };
      const sixthScene = { entities: ["沈渡"], sceneText: "石钟岛 海潮世界 公秤律" };
      const build = (chapterNumber: number) => buildNarrativeContext({
        storage, bookId, purpose: "write_chapter", chapterNumber,
        ...(chapterNumber === 5 ? fifthScene : sixthScene),
        bookRulesText: "本书不写重生与穿越。", complianceRules: ["禁止血腥猎奇。"],
        authorIntentText: "以守约的代价贯穿全书。", currentFocusText: "本卷追查失踪月石。",
        chapterIntent: `第 ${chapterNumber} 章追查新线索。`,
        previousChapterTail: `第 ${chapterNumber - 1} 章末，林晚发现一道暗门。`,
        pendingHooks: ["未解线索：无字契约"], maxTokens: 12000, persistRetrievalLog: false,
      });
      const [fifth, sixth] = await Promise.all([build(5), build(6)]);
      const prefix = fifth.writingContext!.static;
      expect(prefix.length).toBeGreaterThan(0);
      expect(Buffer.from(sixth.writingContext!.static)).toEqual(Buffer.from(prefix));
      for (const text of ["等价代价", "月石控制", "均须遵守同一秤制", "本书不写重生与穿越", "禁止血腥猎奇", "守约的代价贯穿全书"]) {
        expect(prefix).toContain(text);
      }
      expect(prefix).not.toMatch(/林晚|沈渡|白礁港|石钟岛|第\s*[56]\s*章|追查新线索|一道暗门|当前阶段方针|2026-/u);
      expect(fifth.writingContext!.semiStatic).toContain("本卷追查失踪月石");
      const fifthOnly = /绝不拿同伴|两道水闸/u;
      const sixthOnly = /从不收纸票|落潮时敲响|岛主的私印/u;
      expect(fifth.writingContext!.dynamic).toContain("第 5 章追查新线索");
      expect(fifth.writingContext!.dynamic).toContain("绝不拿同伴");
      expect(fifth.writingContext!.dynamic).toContain("两道水闸");
      expect(fifth.writingContext!.dynamic).not.toMatch(sixthOnly);
      expect(sixth.writingContext!.dynamic).toContain("第 6 章追查新线索");
      expect(sixth.writingContext!.dynamic).toContain("从不收纸票");
      expect(sixth.writingContext!.dynamic).toContain("落潮时敲响");
      expect(sixth.writingContext!.dynamic).toContain("岛主的私印");
      expect(sixth.writingContext!.dynamic).not.toMatch(fifthOnly);
      // 验证 write.preflight 实际调用的 renderRecallText：章号与动态扩展都在稳定前缀之后。
      const text5 = renderRecallText(fifth, "本章留白五", "第 5 章到期任务", { knowledgeText: "第五章候选资料" });
      const text6 = renderRecallText(sixth, "本章留白六", "第 6 章到期任务", { knowledgeText: "第六章候选资料" });
      expect(Buffer.from(text5.slice(0, prefix.length))).toEqual(Buffer.from(prefix));
      expect(Buffer.from(text6.slice(0, prefix.length))).toEqual(Buffer.from(prefix));
      expect(text5.indexOf("本卷追查失踪月石")).toBeLessThan(text5.indexOf("【第 5 章写前召回包】"));
      expect(text6.indexOf("第 6 章到期任务")).toBeGreaterThan(prefix.length);
      expect(text5).not.toEqual(text6);

      // 章六必带动态资料骤增时，也不能为了给它让预算而重写静态段的降档或统计元信息。
      const pressure = (chapterNumber: number, chapterIntent: string) => buildNarrativeContext({
        storage, bookId, purpose: "write_chapter", chapterNumber,
        ...(chapterNumber === 5 ? fifthScene : sixthScene),
        bookRulesText: "守约需要付出等价代价。".repeat(35), chapterIntent,
        maxTokens: 800, persistRetrievalLog: false,
      });
      const short = await pressure(5, "查线索");
      const long = await pressure(6, "必须沿既定线索查清月石去向，不可凭空引入凶手。".repeat(100));
      const shortPrefix = Buffer.from(short.writingContext!.static);
      expect(Buffer.from(long.writingContext!.static)).toEqual(shortPrefix);
      expect(Buffer.from(renderRecallText(short)).subarray(0, shortPrefix.length)).toEqual(shortPrefix);
      expect(Buffer.from(renderRecallText(long)).subarray(0, shortPrefix.length)).toEqual(shortPrefix);
      expect(short.writingContext!.static).toContain("月石控制");
      expect(long.diagnostics.mustHaveCardIds).toContain("hard:author-intent:chapter");
      expect(long.cards.filter((card) => card.tags.includes("entity-canon")).map((card) => card.title).sort())
        .toEqual(["沈渡", "石钟岛", "公秤律"].sort());
      expect(long.diagnostics.mustHaveCardIds).toEqual(expect.arrayContaining(
        long.cards.filter((card) => card.tags.includes("entity-canon")).map((card) => card.id),
      ));
      expect(long.writingContext!.dynamic).toContain("沈渡");
      expect(long.writingContext!.dynamic).toContain("石钟岛");
    } finally {
      storage.close();
    }
  });
});
