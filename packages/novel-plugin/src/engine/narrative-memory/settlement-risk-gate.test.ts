import { describe, expect, it } from "vitest";

import { decideSettlementRisk, type NarrativeEventDraft, type ChapterSettlementResult } from "./settlement-risk-gate.js";

function draft(input: Partial<NarrativeEventDraft> = {}): NarrativeEventDraft {
  return {
    eventType: "location_changed",
    subject: "韩立",
    predicate: "抵达",
    object: "药园",
    evidenceText: "韩立抵达药园。",
    confidence: 0.9,
    source: "settle",
    ...input,
  };
}

describe("settlement risk gate", () => {
  it("auto-applies low-risk local events with direct evidence", () => {
    const decision = decideSettlementRisk(draft({ eventType: "location_changed" }));

    expect(decision).toMatchObject({ decision: "auto_apply", riskLevel: "low" });
    expect(decision.reason).toContain("自动应用");
  });

  it("auto-applies medium-risk relationship and character changes when confidence is sufficient", () => {
    expect(decideSettlementRisk(draft({ eventType: "relationship_changed", subject: "韩立", predicate: "信任", object: "厉飞雨", confidence: 0.9 }))).toMatchObject({ decision: "auto_apply", riskLevel: "medium" });
    expect(decideSettlementRisk(draft({ eventType: "character_state_changed", subject: "韩立", predicate: "决定", object: "离开山门", confidence: 0.88 }))).toMatchObject({ decision: "auto_apply", riskLevel: "medium" });
    expect(decideSettlementRisk(draft({ eventType: "character_state_changed", subject: "韩立", predicate: "决定", object: "离开山门", confidence: 0.5 }))).toMatchObject({ decision: "pending", riskLevel: "medium" });
  });

  // 产品决策：AI 写入直接生效，高风险只如实标 riskLevel=high 供回看/撤销，不再默认扣成待审。
  it("applies high-risk irreversible or canon-level events directly while tagging them high risk", () => {
    expect(decideSettlementRisk(draft({ eventType: "character_state_changed", subject: "厉飞雨", predicate: "死亡", object: "战斗中身亡" }))).toMatchObject({ decision: "auto_apply", riskLevel: "high" });
    expect(decideSettlementRisk(draft({ eventType: "world_fact_introduced", subject: "世界规则", predicate: "改变", object: "灵根可被后天逆转" }))).toMatchObject({ decision: "auto_apply", riskLevel: "high" });
    expect(decideSettlementRisk(draft({ eventType: "hook_resolved", subject: "小瓶", predicate: "核心伏笔回收", object: "证明能催熟药草" }))).toMatchObject({ decision: "auto_apply", riskLevel: "high" });
  });

  it("只有显式开启时可信高风险进待确认，低置信度仍走原来的中风险待确认", () => {
    const high = draft({ eventType: "world_fact_introduced", confidence: 0.75 });
    const enabled = { highRiskAlwaysPending: true };
    expect(decideSettlementRisk(high, enabled)).toMatchObject({ decision: "pending", riskLevel: "high", reason: expect.stringContaining("核对正文证据") });
    expect(decideSettlementRisk(high, { highRiskAlwaysPending: false })).toMatchObject({ decision: "auto_apply", riskLevel: "high" });
    expect(decideSettlementRisk({ ...high, confidence: 0.74 }, enabled)).toMatchObject({ decision: "pending", riskLevel: "medium" });
    expect(decideSettlementRisk(draft(), enabled)).toMatchObject({ decision: "auto_apply", riskLevel: "low" });
  });

  it("rejects incomplete drafts without evidence before persistence", () => {
    expect(decideSettlementRisk(draft({ evidenceText: "" }))).toMatchObject({ decision: "reject", reason: expect.stringContaining("evidenceText") });
    expect(decideSettlementRisk(draft({ subject: "" }))).toMatchObject({ decision: "reject", reason: expect.stringContaining("subject") });
  });

  it("exports settlement result shape used by chapter settlement service", () => {
    const completed: ChapterSettlementResult = {
      status: "completed",
      bookId: "book-1",
      chapterNumber: 12,
      extracted: 3,
      autoApplied: 1,
      pending: 2,
      highRiskPending: 1,
      warnings: ["丢弃无效事件草案：schema 不匹配。"],
      events: [],
    };
    expect(completed).toMatchObject({ status: "completed", extracted: 3, autoApplied: 1, pending: 2, highRiskPending: 1 });

    // 抽取失败形态：带 error 码，供 agent 二次调用工具重试。
    const failedResult: ChapterSettlementResult = {
      status: "failed",
      bookId: "book-1",
      chapterNumber: 12,
      extracted: 0,
      autoApplied: 0,
      pending: 0,
      highRiskPending: 0,
      warnings: ["第12章的记忆没抽出来：从正文里读人物位置、伏笔这些事时中断了。"],
      events: [],
      error: "settlement-extraction-failed",
      explanation: {
        whatHappened: "第12章的记忆没抽出来：从正文里读人物位置、伏笔这些事时中断了。",
        whyItMatters: "抽失败时如果继续结算，只能记空账或记错。这次没有写入任何记忆，也没有当成已经结算。",
        suggestedAction: "让叙述者再结算这一章即可。正文已经保存，不会丢稿。",
      },
    };
    expect(failedResult).toMatchObject({ status: "failed", error: "settlement-extraction-failed" });
    expect(failedResult.explanation?.suggestedAction).toBeTruthy();
  });
});
