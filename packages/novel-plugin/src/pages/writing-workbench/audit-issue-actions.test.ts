import { describe, expect, it } from "vitest";

import {
  extractQuotedHint,
  isAutoFixableIssue,
  locateAuditIssueQuote,
  buildAuditFixTask,
} from "./audit-issue-actions";

const CONTENT = "林舟抬手抹掉鼻血，键盘上已经溅了三滴。守门人仍旧站在通道尽头。";

describe("audit-issue-actions", () => {
  it("优先抽取「」引文作为定位 hint", () => {
    expect(extractQuotedHint("描写后盖章：「键盘上已经溅了三滴」")).toBe("键盘上已经溅了三滴");
  });

  it("引文在正文中则 strategy=anchor，否则回退最长命中片段", () => {
    const anchored = locateAuditIssueQuote(CONTENT, {
      description: "总结句盖章：「键盘上已经溅了三滴」",
    });
    expect(anchored).toEqual({ quote: "键盘上已经溅了三滴", strategy: "anchor" });

    const fallback = locateAuditIssueQuote(CONTENT, {
      description: "键盘上已经溅了三滴这种细节被总结盖章了",
    });
    expect(fallback.strategy).toBe("quote");
    expect(fallback.quote && CONTENT.replace(/\s+/g, "").includes(fallback.quote.replace(/\s+/g, ""))).toBe(true);

    expect(locateAuditIssueQuote(CONTENT, { description: "完全无关的外星设定" }).strategy).toBe("none");
  });

  it("auto_fixable 要求能定位且不是结构类/info", () => {
    const locate = { quote: "键盘上已经溅了三滴", strategy: "anchor" as const };
    expect(isAutoFixableIssue({ severity: "warning", category: "文风检查" }, locate)).toBe(true);
    expect(isAutoFixableIssue({ severity: "info", category: "文风检查" }, locate)).toBe(false);
    expect(isAutoFixableIssue({ severity: "critical", category: "时间线检查" }, locate)).toBe(false);
    expect(isAutoFixableIssue({ severity: "warning", category: "文风检查" }, { quote: null, strategy: "none" })).toBe(false);
  });

  it("局部修订携带审稿意见和建议，范围限于选中原文", () => {
    const task = buildAuditFixTask({ severity: "warning", category: "文风检查", description: "总结盖章", suggestion: "删掉总结句" });
    expect(task).toContain("只改选中原文");
    expect(task).toContain("[warning] 文风检查 — 总结盖章");
    expect(task).toContain("建议：删掉总结句");
  });
});
