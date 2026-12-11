import { describe, expect, it } from "vitest";

import { packNarrativeContext } from "./budget.js";
import type { NarrativeContextCard } from "./types.js";

function card(input: Partial<NarrativeContextCard> & Pick<NarrativeContextCard, "id" | "channel" | "title" | "content">): NarrativeContextCard {
  return {
    id: input.id,
    bookId: input.bookId ?? "book-1",
    sourceType: input.sourceType ?? "jingwei",
    sourceId: input.sourceId ?? input.id,
    channel: input.channel,
    title: input.title,
    content: input.content,
    normal: input.normal,
    summary: input.summary,
    brief: input.brief ?? input.title,
    tags: input.tags ?? [],
    entities: input.entities ?? [],
    priority: input.priority ?? 50,
    importance: input.importance ?? 50,
    accessCount: input.accessCount ?? 0,
    lastAccessedAt: input.lastAccessedAt,
    validFromChapter: input.validFromChapter,
    validUntilChapter: input.validUntilChapter,
    reason: input.reason ?? "test reason",
    estimatedTokens: input.estimatedTokens ?? 100,
    score: input.score,
    scoreBreakdown: input.scoreBreakdown,
  };
}

describe("packNarrativeContext", () => {
  it("keeps hard cards by degrading instead of dropping them", () => {
    const result = packNarrativeContext([
      card({ id: "hard-1", channel: "hard", title: "硬约束", content: "硬约束 full", normal: "硬约束 normal", summary: "硬约束 summary", brief: "硬约束 brief", estimatedTokens: 500, priority: 10 }),
    ], {
      maxTokens: 1,
    });

    expect(result.cards.map((item) => item.card.id)).toEqual(["hard-1"]);
    expect(result.droppedCards).toHaveLength(0);
    expect(result.degradedCards).toContainEqual({ id: "hard-1", from: "full", to: "brief" });
    expect(result.cards[0]?.detailLevel).toBe("brief");
  });

  it("degrades then drops non-hard cards when their channel budget is exhausted", () => {
    const result = packNarrativeContext([
      card({ id: "state-keep", channel: "state", title: "高优先", content: "state full", summary: "state summary", brief: "s", estimatedTokens: 200, priority: 90, score: 90 }),
      card({ id: "state-drop", channel: "state", title: "低优先", content: "drop full", summary: "drop summary", brief: "d", estimatedTokens: 200, priority: 10, score: 10 }),
    ], {
      maxTokens: 1,
      channelBudgets: { state: 1 },
    });

    expect(result.cards.map((item) => item.card.id)).toEqual(["state-keep"]);
    expect(result.cards[0]?.detailLevel).toBe("brief");
    expect(result.droppedCards.map((item) => item.id)).toEqual(["state-drop"]);
    expect(result.degradedCards.some((item) => item.id === "state-keep")).toBe(true);
  });

  it("scales default channel budgets down to the caller maxTokens", () => {
    const result = packNarrativeContext([
      card({ id: "hard", channel: "hard", title: "硬约束", content: "hard", brief: "h", estimatedTokens: 100, priority: 100 }),
      card({ id: "state", channel: "state", title: "状态", content: "state", brief: "s", estimatedTokens: 100, priority: 90 }),
      card({ id: "style", channel: "style", title: "风格", content: "style", brief: "st", estimatedTokens: 100, priority: 10 }),
    ], { maxTokens: 60 });

    const allocatedTotal = Object.values(result.channelBudgets).reduce((sum, value) => sum + value, 0);
    expect(allocatedTotal).toBeLessThanOrEqual(60);
    expect(result.channelBudgets.hard).toBeGreaterThan(result.channelBudgets.style ?? 0);
  });

  it("reports packed/degraded/dropped cards and injected tokens by channel", () => {
    const result = packNarrativeContext([
      card({ id: "fact", channel: "facts", title: "事实", content: "fact full", summary: "fact summary", brief: "f", estimatedTokens: 100, priority: 80 }),
      card({ id: "style", channel: "style", title: "风格", content: "style full", summary: "style summary", brief: "s", estimatedTokens: 100, priority: 20 }),
    ], {
      maxTokens: 12,
      channelBudgets: { facts: 8, style: 4 },
    });

    expect(result.totalEstimatedTokens).toBeGreaterThan(0);
    expect(result.injectedTokensByChannel.facts).toBeGreaterThan(0);
    expect(result.degradedCards.length + result.droppedCards.length).toBeGreaterThan(0);
  });

  it("同配额下新近变动的 fact（高 score）胜出，旧 fact 被丢弃", () => {
    const result = packNarrativeContext([
      card({ id: "fact-new", channel: "facts", title: "新事实", content: "new full", summary: "new summary", brief: "n", estimatedTokens: 200, priority: 50, score: 80 }),
      card({ id: "fact-old", channel: "facts", title: "旧事实", content: "old full", summary: "old summary", brief: "o", estimatedTokens: 200, priority: 50, score: 20 }),
    ], {
      maxTokens: 1,
      channelBudgets: { facts: 1 },
    });

    expect(result.cards.map((item) => item.card.id)).toEqual(["fact-new"]);
    expect(result.droppedCards.map((item) => item.id)).toEqual(["fact-old"]);
  });

  it("hard 卡片不因『旧』被丢弃，只降级（新近度负加权也不伤 canon）", () => {
    const result = packNarrativeContext([
      card({
        id: "hard-old",
        channel: "hard",
        title: "旧硬约束",
        content: "hard full",
        normal: "hard normal",
        summary: "hard summary",
        brief: "h",
        estimatedTokens: 500,
        priority: 10,
        score: 5,
        scoreBreakdown: { recentChangeBoost: -20 },
      }),
    ], {
      maxTokens: 1,
      channelBudgets: { hard: 1 },
    });

    expect(result.cards.map((item) => item.card.id)).toEqual(["hard-old"]);
    expect(result.droppedCards).toHaveLength(0);
  });

  it("因『旧』被丢弃/降级的卡片产出可解释 warning，且不指向 hard", () => {
    const result = packNarrativeContext([
      card({ id: "state-fresh", channel: "state", title: "新状态", content: "fresh full", summary: "fresh summary", brief: "f", estimatedTokens: 200, priority: 50, score: 80, scoreBreakdown: { recentChangeBoost: 20 } }),
      card({ id: "state-aged", channel: "state", title: "旧状态", content: "aged full", summary: "aged summary", brief: "a", estimatedTokens: 200, priority: 50, score: 10, scoreBreakdown: { recentChangeBoost: -18 } }),
    ], {
      maxTokens: 1,
      channelBudgets: { state: 1 },
    });

    expect(result.droppedCards.map((item) => item.id)).toContain("state-aged");
    expect(result.warnings.some((w) => w.includes("state-aged") && w.includes("未变动"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("state-fresh"))).toBe(false);
  });
});

describe("层级前情档位与实体型 canon（长篇）", () => {
  it("统一候选池装箱：层级前情与前章尾部按优先级/分值竞争，高优保留、低优（全书梗概/远卷）先落入目录", () => {
    const arc = (id: string, priority: number) => card({
      id, channel: "timeline", title: id, content: "长".repeat(400), summary: "短".repeat(60), brief: "简".repeat(30),
      tags: ["story-arc"], priority, score: priority, estimatedTokens: 400,
    });
    const tail = card({ id: "tail", channel: "timeline", title: "前章尾部", content: "尾".repeat(100), brief: "尾", priority: 88, score: 88, estimatedTokens: 100 });
    const result = packNarrativeContext([arc("current", 56), arc("vol-5", 48), arc("synopsis", 12), tail], {
      maxTokens: 150,
    });
    // 高优前章尾部先装入
    expect(result.cards.map((item) => item.card.id)).toContain("tail");
    // 剩余 50 token 只够保住降档后的本卷前情，更低优的全书梗概与远卷落入目录
    expect(result.droppedCards.map((item) => item.id).sort()).toEqual(["synopsis", "vol-5"]);
    expect(result.cards.find((item) => item.card.id === "current")?.detailLevel).toBe("brief");
  });

  it("默认预算表里层级前情档从 timeline 拆出，hard 的缩放份额不变", () => {
    const result = packNarrativeContext([], { maxTokens: 24000 });
    // 改前：hard 12000 / 总表 68100 × 24000 → 4229 + 余数 1 = 4230；timeline 9000 → 3171
    expect(result.channelBudgets.hard).toBe(4230);
    expect(result.channelBudgets.timeline + result.storyArcBudget).toBeGreaterThanOrEqual(3170);
  });

  it("出场实体的 canon 设定在 state 通道里最后才动：先丢其它 state 卡，只降档不丢", () => {
    const result = packNarrativeContext([
      card({ id: "canon-a", channel: "state", title: "角色甲", content: "甲".repeat(200), brief: "甲".repeat(40), tags: ["entity-canon"], priority: 90, estimatedTokens: 200 }),
      card({ id: "other", channel: "state", title: "别的状态", content: "乙".repeat(200), brief: "乙".repeat(40), priority: 95, score: 200, estimatedTokens: 200 }),
    ], { channelBudgets: { state: 60 } });
    expect(result.cards.map((item) => item.card.id)).toEqual(["canon-a"]);
    expect(result.droppedCards.map((item) => item.id)).toEqual(["other"]);
  });

  it("出场实体的 canon 设定属必带档：极紧预算下降档不丢，装不下时产出诚实溢出告警", () => {
    const result = packNarrativeContext([
      card({ id: "canon-a", channel: "state", title: "角色甲", content: "甲".repeat(200), brief: "甲".repeat(50), tags: ["entity-canon"], priority: 90, estimatedTokens: 200 }),
    ], { maxTokens: 10 });
    expect(result.cards.map((item) => item.card.id)).toEqual(["canon-a"]);
    expect(result.droppedCards).toHaveLength(0);
    expect(result.warnings.some((warning) => warning.includes("hard channel exceeds hard cap after degradation"))).toBe(true);
  });
});

describe("关键通道裁剪点名告警（批次 2：state/hooks/facts 被裁不许静默）", () => {
  it("state/hooks/facts 被整卡裁掉时按通道分别汇总：条数、前 3 条标题、预算建议", () => {
    const result = packNarrativeContext([
      card({ id: "state-a", channel: "state", title: "韩立的伤势", content: "x".repeat(400), estimatedTokens: 300, priority: 10, score: 10 }),
      card({ id: "state-b", channel: "state", title: "墨大夫的位置", content: "x".repeat(400), estimatedTokens: 300, priority: 9, score: 9 }),
      card({ id: "state-c", channel: "state", title: "小瓶的秘密", content: "x".repeat(400), estimatedTokens: 300, priority: 8, score: 8 }),
      card({ id: "state-d", channel: "state", title: "第四条状态", content: "x".repeat(400), estimatedTokens: 300, priority: 7, score: 7 }),
      card({ id: "hook-1", channel: "hooks", title: "师父的遗言", content: "x".repeat(400), estimatedTokens: 300, priority: 6, score: 6 }),
      card({ id: "fact-1", channel: "facts", title: "药园被毁", content: "x".repeat(400), estimatedTokens: 300, priority: 5, score: 5 }),
    ], {
      maxTokens: 1,
      channelBudgets: { state: 1, hooks: 1, facts: 1 },
    });

    const stateWarning = result.warnings.find((warning) => warning.includes("角色当前状态"));
    expect(stateWarning, JSON.stringify(result.warnings)).toBeTruthy();
    // 前 3 条标题点名 + 真实总数（4 条）。
    expect(stateWarning).toContain("《韩立的伤势》");
    expect(stateWarning).toContain("《墨大夫的位置》");
    expect(stateWarning).toContain("《小瓶的秘密》");
    expect(stateWarning).toContain("共 4 条");
    expect(stateWarning).not.toContain("《第四条状态》");
    // 零参数化：告警不再建议调预算（没有调预算的口子），只建议精简内容或按需取用。
    expect(stateWarning).not.toContain("调高本书召回预算");
    expect(stateWarning).toContain("精简");

    const hookWarning = result.warnings.find((warning) => warning.includes("伏笔线索"));
    expect(hookWarning).toBeTruthy();
    expect(hookWarning).toContain("《师父的遗言》");
    expect(hookWarning).toContain("漏推进或误回收伏笔");

    const factWarning = result.warnings.find((warning) => warning.includes("已发生事实"));
    expect(factWarning).toBeTruthy();
    expect(factWarning).toContain("《药园被毁》");
    expect(factWarning).toContain("与前文既成事实矛盾");
  });

  it("没有卡片被裁时不产生这类告警；entity-canon 卡走专属告警不重复点名", () => {
    const packed = packNarrativeContext([
      card({ id: "state-ok", channel: "state", title: "状态", content: "短", brief: "s", estimatedTokens: 10, priority: 90 }),
    ], { maxTokens: 4000 });
    expect(packed.warnings.filter((warning) => warning.startsWith("召回预算不足，"))).toEqual([]);
  });
});
