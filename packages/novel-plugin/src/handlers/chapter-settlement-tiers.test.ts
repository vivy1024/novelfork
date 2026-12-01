/**
 * P1-4 / P1-5：事件三档、每章上限、故事走向提示与作者否决记忆。
 */
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import { extractNarrativeEventsFromChapter } from "../engine/narrative-memory/chapter-event-extractor.js";
import { capSettlementDrafts, effectiveTier } from "../engine/narrative-memory/event-tier.js";
import {
  isRejected,
  listRejections,
  recordAuthorRejection,
  storyDecisionRejectionKey,
} from "../engine/narrative-memory/author-rejections.js";
import type { NarrativeEventDraft, StoryDecisionNotice } from "../engine/narrative-memory/settlement-risk-gate.js";
import { ensureNarrativeMemorySchema, insertNarrativeEvent } from "../engine/narrative-memory/storage.js";
import { upsertNarrativeFact } from "../engine/narrative-memory/facts.js";
import { purgeTransientNoise } from "../engine/narrative-memory/purge-transient.js";
import { buildStorylineStateCard } from "../engine/narrative-memory/storyline-state-card.js";
import { settleConfirmedChapter } from "./chapter-settlement-service.js";
import { formatStoryDecisionNoticePrompt, formatForeshadowSuggestionPrompt } from "./foreshadow-suggestions.js";
import { handleMemoryEvents } from "./lore-memory-boundary-handlers.js";

const tempDirs: string[] = [];

async function createStorage(): Promise<StorageDatabase> {
  const dir = join(tmpdir(), `novelfork-settlement-tiers-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  ensureNarrativeMemorySchema(storage);
  return storage;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function draft(partial: Partial<NarrativeEventDraft> & Pick<NarrativeEventDraft, "subject">): NarrativeEventDraft {
  return {
    eventType: "character_state_changed",
    predicate: "境界",
    object: "筑基",
    evidenceText: "证据",
    confidence: 0.8,
    source: "settle",
    ...partial,
  };
}

describe("抽取解析：tier 与 storyDecision", () => {
  it("合法值保留，非法值只丢该字段、不丢事件", async () => {
    const content = "韩立突破筑基。墨大夫气绝身亡。韩立冷笑一声。";
    const result = await extractNarrativeEventsFromChapter({
      bookId: "b",
      chapterNumber: 1,
      content,
      llmExtractor: async () => ({
        events: [
          { eventType: "character_state_changed", subject: "韩立", predicate: "境界", object: "筑基", evidenceText: "韩立突破筑基", confidence: 0.9, source: "settle", tier: "state" },
          { eventType: "character_state_changed", subject: "墨大夫", predicate: "生死", object: "死亡", evidenceText: "墨大夫气绝身亡", confidence: 0.9, source: "settle", tier: "plot", storyDecision: "death" },
          { eventType: "character_state_changed", subject: "韩立", predicate: "情绪", object: "冷笑", evidenceText: "韩立冷笑一声", confidence: 0.7, source: "settle", tier: "瞬时", storyDecision: "big-twist" },
        ],
        mentionedEntities: [],
      }),
    });
    expect(result.drafts).toHaveLength(3);
    expect(result.drafts[0]).toMatchObject({ tier: "state" });
    expect(result.drafts[1]).toMatchObject({ tier: "plot", storyDecision: "death" });
    expect(result.drafts[2]).not.toHaveProperty("tier");
    expect(result.drafts[2]).not.toHaveProperty("storyDecision");
  });
});

describe("每章上限截断", () => {
  it("按 plot > state > transient、再按置信度保留，保持原顺序", () => {
    const drafts = [
      draft({ subject: "a", tier: "transient", confidence: 0.99 }),
      draft({ subject: "b", confidence: 0.6 }),
      draft({ subject: "c", tier: "state", confidence: 0.9 }),
      draft({ subject: "d", tier: "plot", confidence: 0.5 }),
      draft({ subject: "e", storyDecision: "death", confidence: 0.4 }),
    ];
    const capped = capSettlementDrafts(drafts, 3);
    expect(capped.kept.map((item) => item.subject)).toEqual(["c", "d", "e"]);
    expect(capped.dropped.map((item) => item.subject)).toEqual(["a", "b"]);
    expect(effectiveTier(draft({ subject: "x", tier: "transient", storyDecision: "death" }))).toBe("plot");
    expect(capSettlementDrafts(drafts, 10).dropped).toEqual([]);
  });
});

describe("章后结算：分档入库与故事走向提示", () => {
  const content = "韩立突破筑基。墨大夫气绝身亡。韩立冷笑一声。厉飞雨抵达七玄门。";
  const extractor = async () => ({
    events: [
      { eventType: "character_state_changed", subject: "韩立", predicate: "境界", object: "筑基", evidenceText: "韩立突破筑基", confidence: 0.9, source: "settle", tier: "state" },
      { eventType: "character_state_changed", subject: "墨大夫", predicate: "生死", object: "死亡", evidenceText: "墨大夫气绝身亡", confidence: 0.9, source: "settle", tier: "plot", storyDecision: "death" },
      { eventType: "character_state_changed", subject: "韩立", predicate: "情绪", object: "冷笑", evidenceText: "韩立冷笑一声", confidence: 0.95, source: "settle", tier: "transient" },
      { eventType: "location_changed", subject: "厉飞雨", predicate: "所在", object: "七玄门", evidenceText: "厉飞雨抵达七玄门", confidence: 0.8, source: "settle" },
    ],
    mentionedEntities: [],
  });

  it("transient 不进事件与事实台账，只留证据；超上限的按重要程度舍弃并告警；死亡事件生效且生成提示", async () => {
    const storage = await createStorage();
    try {
      const result = await settleConfirmedChapter(
        { bookId: "book-1", chapterNumber: 2, content },
        { storage, llmExtractor: extractor, eventsPerChapterMax: 2 },
      );
      expect(result.status).toBe("completed");
      const events = storage.sqlite.prepare<{ subject: string; tier: string | null; storyDecision: string | null }>(
        "SELECT subject, tier, story_decision AS storyDecision FROM narrative_event ORDER BY subject",
      ).all();
      // 冷笑（transient）不入库；上限 2：保留 plot 的墨大夫 + 置信度高的 state 韩立，舍弃厉飞雨
      expect(events).toEqual([
        { subject: "墨大夫", tier: "plot", storyDecision: "death" },
        { subject: "韩立", tier: "state", storyDecision: null },
      ]);
      const facts = storage.sqlite.prepare<{ subject: string; predicate: string }>("SELECT subject, predicate FROM narrative_fact ORDER BY subject").all();
      expect(facts.map((fact) => fact.subject)).toEqual(["墨大夫", "韩立"]);
      expect(facts.some((fact) => fact.predicate === "情绪")).toBe(false);
      expect(result.warnings.some((warning) => warning.includes("舍弃了 1 条") && warning.includes("厉飞雨"))).toBe(true);

      const artifact = JSON.parse(storage.sqlite.prepare<{ json: string }>("SELECT artifact_json AS json FROM narrative_settlement_artifact").get()!.json) as { drafts: Array<{ subject: string; outcome: string }> };
      expect(artifact.drafts).toEqual(expect.arrayContaining([
        expect.objectContaining({ subject: "韩立", outcome: "transient-evidence-only" }),
        expect.objectContaining({ subject: "厉飞雨", outcome: "dropped-over-limit" }),
      ]));

      expect(result.storyDecisionNotices).toEqual([
        { kind: "death", subject: "墨大夫", summary: "墨大夫生死死亡", evidenceText: "墨大夫气绝身亡", chapterNumber: 2 },
      ]);
    } finally {
      storage.close();
    }
  });

  it("作者否决过的故事走向不再提示，事件仍照常生效", async () => {
    const storage = await createStorage();
    try {
      recordAuthorRejection(storage, { bookId: "book-1", kind: "story-decision", key: storyDecisionRejectionKey("墨大夫", "death"), text: "墨大夫" });
      const result = await settleConfirmedChapter({ bookId: "book-1", chapterNumber: 2, content }, { storage, llmExtractor: extractor });
      expect(result.storyDecisionNotices).toBeUndefined();
      expect(storage.sqlite.prepare<{ n: number }>("SELECT COUNT(*) AS n FROM narrative_event WHERE subject = '墨大夫' AND status = 'applied'").get()!.n).toBe(1);
    } finally {
      storage.close();
    }
  });

  it("作者否决过的伏笔建议不再返回", async () => {
    const storage = await createStorage();
    try {
      const text = "他在石壁上发现一道血色符文。";
      const hookExtractor = async () => [{ eventType: "hook_planted", subject: "血色符文", predicate: "埋设", object: "石壁上的血色符文", evidenceText: text, confidence: 0.9, source: "settle" }];
      const first = await settleConfirmedChapter({ bookId: "book-1", chapterNumber: 3, content: text }, { storage, llmExtractor: hookExtractor });
      expect(first.suggestedForeshadows?.map((item) => item.name)).toEqual(["血色符文"]);

      const rejected = await handleMemoryEvents({ bookId: "book-1", action: "reject_suggestion", title: "血色符文（第3章）", reason: "作者不打算展开" }, storage);
      expect(rejected.ok).toBe(true);
      expect(isRejected(storage, "book-1", "foreshadow-suggestion", "血色 符文")).toBe(true);

      const again = await settleConfirmedChapter({ bookId: "book-1", chapterNumber: 3, content: text, force: true }, { storage, llmExtractor: hookExtractor });
      expect(again.suggestedForeshadows).toBeUndefined();
    } finally {
      storage.close();
    }
  });
});

describe("作者否决记忆", () => {
  it("幂等记录、按种类列出；story-decision 不给种类时否决该主体全部走向", async () => {
    const storage = await createStorage();
    try {
      recordAuthorRejection(storage, { bookId: "b", kind: "writing-suggestion", text: "加一场雨戏" });
      recordAuthorRejection(storage, { bookId: "b", kind: "writing-suggestion", text: "加一场 雨戏。" });
      expect(listRejections(storage, "b", "writing-suggestion")).toHaveLength(1);
      expect(listRejections(storage, "other")).toEqual([]);

      const result = await handleMemoryEvents({ bookId: "b", action: "reject_suggestion", kind: "story-decision", title: "林远" }, storage);
      expect(result.ok).toBe(true);
      expect(isRejected(storage, "b", "story-decision", storyDecisionRejectionKey("林远", "*"))).toBe(true);

      const bad = await handleMemoryEvents({ bookId: "b", action: "reject_suggestion", kind: "nope" }, storage);
      expect(bad.ok).toBe(false);
    } finally {
      storage.close();
    }
  });
});

describe("结算文案", () => {
  it("故事走向提示列 1–3 条并要求 AskUserQuestion 确认", () => {
    const notices: StoryDecisionNotice[] = [
      { kind: "death", subject: "甲", summary: "甲死亡", evidenceText: "", chapterNumber: 1 },
      { kind: "identity-reveal", subject: "乙", summary: "乙是魔尊", evidenceText: "", chapterNumber: 1 },
      { kind: "turning-point", subject: "丙", summary: "丙叛出宗门", evidenceText: "", chapterNumber: 1 },
      { kind: "allegiance-flip", subject: "丁", summary: "丁投敌", evidenceText: "", chapterNumber: 1 },
    ];
    const text = formatStoryDecisionNoticePrompt(notices);
    expect(text).toContain("本章出现 4 处故事走向变化");
    expect(text).toContain("人物死亡「甲死亡」");
    expect(text).toContain("身份揭晓「乙是魔尊」");
    expect(text).not.toContain("丁投敌");
    expect(text).toContain("AskUserQuestion");
    expect(text).toContain("reject_suggestion");
    expect(formatStoryDecisionNoticePrompt([])).toBe("");
    expect(formatForeshadowSuggestionPrompt([{ kind: "plant", name: "x", chapterNumber: 1, evidenceText: "" }])).toContain("reject_suggestion");
  });
});

describe("写前剧情线状态卡：plot 档优先", () => {
  it("带主线节点的主体排在事实更多的主体前面，state 不被过滤", async () => {
    const storage = await createStorage();
    try {
      const now = "2026-12-01T00:00:00.000Z";
      const baseEvent = { bookId: "b", chapterNumber: 1, eventType: "character_state_changed" as const, evidenceText: "e", confidence: 0.9, source: "settle" as const, status: "applied" as const, riskLevel: "low" as const, createdAt: now };
      insertNarrativeEvent(storage, { ...baseEvent, id: "ev-plot", subject: "墨大夫", predicate: "生死", object: "死亡", tier: "plot", storyDecision: "death" });
      const baseFact = { bookId: "b", category: "character", layer: "dynamic" as const, confidence: 0.9, sourceChapter: 1, validFromChapter: 1, createdAt: now, updatedAt: now };
      upsertNarrativeFact(storage, { ...baseFact, id: "f-plot", subject: "墨大夫", predicate: "生死", object: "死亡", sourceType: "event", sourceId: "ev-plot" });
      for (const [index, predicate] of ["境界", "所在", "持有"].entries()) {
        upsertNarrativeFact(storage, { ...baseFact, id: `f-state-${index}`, subject: "韩立", predicate, object: `值${index}`, sourceType: "manual", updatedAt: "2026-12-02T00:00:00.000Z" });
      }
      const card = buildStorylineStateCard(storage, { bookId: "b", chapterNumber: 2 });
      const lines = card.split("\n").slice(1);
      expect(lines[0]).toContain("墨大夫");
      expect(lines[1]).toContain("韩立");
    } finally {
      storage.close();
    }
  });
});

describe("历史噪声清理 purgeTransient", () => {
  it("dryRun 只报告数量；实际执行删除事件（进回收站）与派生事实，不动正常状态与故事决策", async () => {
    const storage = await createStorage();
    try {
      const now = "2026-12-01T00:00:00.000Z";
      const base = { bookId: "b", eventType: "character_state_changed" as const, evidenceText: "e", confidence: 0.9, source: "settle" as const, status: "applied" as const, riskLevel: "low" as const, createdAt: now };
      insertNarrativeEvent(storage, { ...base, id: "e1", chapterNumber: 1, subject: "王建军", predicate: "情绪", object: "震骇僵住" });
      insertNarrativeEvent(storage, { ...base, id: "e2", chapterNumber: 1, subject: "王建军", predicate: "境界", object: "炼气" });
      insertNarrativeEvent(storage, { ...base, id: "e3", chapterNumber: 2, subject: "李四", predicate: "反应", object: "扑救", tier: "transient" });
      insertNarrativeEvent(storage, { ...base, id: "e4", chapterNumber: 2, subject: "张三", predicate: "情绪", object: "绝望", storyDecision: "death" });
      insertNarrativeEvent(storage, { ...base, id: "e5", chapterNumber: 9, subject: "赵五", predicate: "情绪", object: "愤怒" });
      const fact = { bookId: "b", category: "character", layer: "dynamic" as const, confidence: 0.9, sourceType: "event" as const, createdAt: now, updatedAt: now };
      upsertNarrativeFact(storage, { ...fact, id: "f1", subject: "王建军", predicate: "情绪", object: "震骇僵住", sourceId: "e1", sourceChapter: 1, validFromChapter: 1 });
      upsertNarrativeFact(storage, { ...fact, id: "f2", subject: "王建军", predicate: "境界", object: "炼气", sourceId: "e2", sourceChapter: 1, validFromChapter: 1 });

      const dry = purgeTransientNoise(storage, { bookId: "b", fromChapter: 1, toChapter: 5, dryRun: true });
      expect(dry).toMatchObject({ dryRun: true, events: 2, facts: 1, eventIds: ["e1", "e3"] });
      expect(storage.sqlite.prepare<{ n: number }>("SELECT COUNT(*) AS n FROM narrative_event").get()!.n).toBe(5);

      const real = purgeTransientNoise(storage, { bookId: "b", fromChapter: 1, toChapter: 5 });
      expect(real).toMatchObject({ dryRun: false, events: 2, facts: 1 });
      expect(storage.sqlite.prepare<{ id: string }>("SELECT id FROM narrative_event ORDER BY id").all().map((row) => row.id)).toEqual(["e2", "e4", "e5"]);
      expect(storage.sqlite.prepare<{ id: string }>("SELECT id FROM narrative_fact").all().map((row) => row.id)).toEqual(["f2"]);
      expect(storage.sqlite.prepare<{ id: string }>("SELECT id FROM narrative_event_trash ORDER BY id").all().map((row) => row.id)).toEqual(["e1", "e3"]);
    } finally {
      storage.close();
    }
  });
});
