import { describe, expect, it } from "vitest";
import type { NarrativeContextPackage } from "../engine/narrative-memory/types.js";
import { buildContextReceipt } from "./context-receipt";

function makePack(overrides?: Partial<NarrativeContextPackage>): NarrativeContextPackage {
  return {
    text: "",
    sections: {},
    cards: [
      { id: "c1", channel: "state", title: "林渊当前状态", content: "筑基初期", score: 1, estimatedTokens: 200 },
      { id: "c2", channel: "hooks", title: "青铜古镜伏笔", content: "待回收", score: 1, estimatedTokens: 100 },
      { id: "c3", channel: "hooks", title: "杜陵镇旧约", content: "待回收", score: 1, estimatedTokens: 100 },
      { id: "c4", channel: "story-arc", title: "第一卷摘要（未确认）", content: "草稿", score: 1, estimatedTokens: 100 },
    ],
    diagnostics: {
      totalEstimatedTokens: 500,
      maxTokens: 24000,
      channelStats: [
        { channel: "state", status: "ok", returnedCount: 1, estimatedTokens: 200 },
        { channel: "hooks", status: "ok", returnedCount: 2, estimatedTokens: 200 },
        { channel: "story-arc", status: "ok", returnedCount: 1, estimatedTokens: 100 },
      ],
      injectedTokensByChannel: { state: 200, hooks: 200, "story-arc": 100 },
      droppedCardIds: ["c9"],
      droppedCards: [{ id: "c9", title: "陈年宗门旧事", channel: "facts", refetchHint: "jingwei.read" }],
      degradedCards: [],
      trimReasons: [{ id: "c9", kind: "token-budget", reason: "篇幅紧张，已转为回查指针" }],
    },
    ...overrides,
  } as unknown as NarrativeContextPackage;
}

describe("buildContextReceipt", () => {
  it("builds author-friendly receipt with asOfChapter, categories, folded pointers, and unconfirmed volume flag", () => {
    const receipt = buildContextReceipt({ pack: makePack(), asOfChapter: 11 });

    expect(receipt.asOfChapter).toBe(11);
    expect(receipt.id).toHaveLength(10);
    expect(receipt.headline).toContain("这章带上了：");
    expect(receipt.headline).toContain("2 条伏笔");
    expect(receipt.categories).toHaveLength(3);
    expect(receipt.categories[0]?.sharePercent).toBe(40);
    expect(receipt.foldedPointers).toEqual([
      {
        title: "陈年宗门旧事",
        categoryLabel: "前文关键事实",
        reason: "篇幅紧张，已转为回查指针",
        refetchHint: "jingwei.read",
      },
    ]);
    expect(receipt.includesUnconfirmedVolumeSummary).toBe(true);
  });

  it("sets includesUnconfirmedVolumeSummary to false when volume summary is confirmed", () => {
    const pack = makePack({
      cards: [{ id: "c4", channel: "story-arc", title: "第一卷摘要", content: "已定稿", score: 1, estimatedTokens: 100 }] as never,
    });
    const receipt = buildContextReceipt({ pack, asOfChapter: 5 });
    expect(receipt.includesUnconfirmedVolumeSummary).toBe(false);
  });
});
