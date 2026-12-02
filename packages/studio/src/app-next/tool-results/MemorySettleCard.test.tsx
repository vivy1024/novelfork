import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { renderToolResult, resolveToolResultRendererKey } from "./registry";

afterEach(() => cleanup());

const SUGGESTIONS = [
  { kind: "plant", name: "青铜钥匙", chapterNumber: 12, evidenceText: "他把钥匙塞进了砖缝。", description: "钥匙来历不明" },
  { kind: "payoff", name: "师父的遗言", chapterNumber: 12, evidenceText: "原来那句话说的是这座塔。", entryId: "hook-1" },
];

const NOTICES = [
  { kind: "death", subject: "老周", summary: "老周在塔下身亡", evidenceText: "老周再没有起来。", chapterNumber: 12 },
];

describe("memory.settle 结算结果卡：渲染器解析", () => {
  it("目录名、线上名与 renderer 声明都解析到 memory-settle；memory.search 仍走 generic", () => {
    for (const toolName of ["memory.settle", "memory_settle"]) {
      expect(resolveToolResultRendererKey({ toolName, result: { data: {} } })).toBe("memory-settle");
    }
    expect(resolveToolResultRendererKey({ toolName: "contract.probe", result: { renderer: "narrative-memory.settle" } })).toBe("memory-settle");
    expect(resolveToolResultRendererKey({ toolName: "memory_search", result: { data: {} } })).toBe("generic");
    expect(resolveToolResultRendererKey({ toolName: "contract.probe", result: { renderer: "narrative-memory.admin" } })).toBe("generic");
  });
});

describe("memory.settle 结算结果卡：单章", () => {
  it("展示章号、生效数、暂未生效数，并逐条列出伏笔建议与故事走向变化", () => {
    render(<>{renderToolResult({
      toolName: "memory_settle",
      result: {
        ok: true,
        summary: "第12章章后结算完成……请用 AskUserQuestion 问作者",
        data: {
          chapterNumber: 12,
          settlement: {
            status: "completed",
            chapterNumber: 12,
            extracted: 6,
            autoApplied: 5,
            pending: 1,
            highRiskPending: 0,
            warnings: [],
            events: [
              { id: "e1", subject: "林舟", predicate: "抵达", object: "古塔", status: "applied" },
              { id: "e2", subject: "林舟", predicate: "怀疑", object: "师父", status: "pending" },
            ],
            idempotency: { outcome: "first", contentFingerprint: "x", settlementCount: 1 },
            suggestedForeshadows: SUGGESTIONS,
            convergencePhase: true,
            storyDecisionNotices: NOTICES,
          },
        },
      },
    })}</>);

    expect(screen.getByTestId("tool-result-memory-settle")).toBeTruthy();
    expect(screen.getByText("第12章 章后结算")).toBeTruthy();
    expect(screen.getByText("直接生效 5 条")).toBeTruthy();
    expect(screen.getByText("抽取事件 6 条")).toBeTruthy();
    expect(screen.getByText("暂未生效 1 条")).toBeTruthy();
    expect(screen.getByText(/可在「谋篇 › 章后事实」的待确认队列里核对/u)).toBeTruthy();
    // 伏笔建议：逐条列名字与新埋 / 回收，而不是只给条数
    const foreshadows = screen.getByTestId("settlement-decisions-foreshadows");
    expect(foreshadows.textContent).toContain("青铜钥匙");
    expect(foreshadows.textContent).toContain("新埋");
    expect(foreshadows.textContent).toContain("师父的遗言");
    expect(foreshadows.textContent).toContain("回收");
    expect(foreshadows.textContent).toContain("收敛期");
    const story = screen.getByTestId("settlement-decisions-story");
    expect(story.textContent).toContain("人物死亡");
    expect(story.textContent).toContain("老周在塔下身亡");
    expect(screen.getByTestId("settlement-decisions-hint").textContent).toContain("叙述者会在对话里就这些问你");
    // 只列生效事件，不展示面向模型的 summary 提示词
    expect(screen.getByTestId("memory-settle-applied-events").textContent).toContain("林舟 · 抵达 · 古塔");
    expect(screen.queryByText(/AskUserQuestion/u)).toBeNull();
  });

  it("没有伏笔建议和走向变化时不渲染决策区", () => {
    render(<>{renderToolResult({
      toolName: "memory.settle",
      result: { ok: true, data: { chapterNumber: 3, settlement: { status: "completed", chapterNumber: 3, extracted: 2, autoApplied: 2, pending: 0, warnings: [], events: [] } } },
    })}</>);
    expect(screen.getByText("直接生效 2 条")).toBeTruthy();
    expect(screen.queryByTestId("settlement-decisions")).toBeNull();
    expect(screen.queryByText(/暂未生效/u)).toBeNull();
  });

  it("幂等跳过时原样展示后端三段式说明", () => {
    render(<>{renderToolResult({
      toolName: "memory.settle",
      result: {
        ok: true,
        data: {
          chapterNumber: 8,
          alreadySettled: true,
          settlement: {
            status: "skipped",
            skipReason: "already-settled",
            chapterNumber: 8,
            extracted: 0,
            autoApplied: 0,
            pending: 0,
            warnings: [],
            events: [],
            explanation: { whatHappened: "第8章的正文与上一次结算时完全一致。", whyItMatters: "重复结算会重复记事实。", suggestedAction: "不用处理。" },
          },
        },
      },
    })}</>);
    expect(screen.getByText("已是最新")).toBeTruthy();
    expect(screen.getByTestId("memory-settle-skipped").textContent).toContain("第8章的正文与上一次结算时完全一致。");
  });

  it("结算失败（无 data）时展示后端 summary", () => {
    render(<>{renderToolResult({
      toolName: "memory_settle",
      result: { ok: false, error: "chapter-not-persisted", summary: "发生了什么：第9章没有可读的已保存正文。" },
    })}</>);
    expect(screen.getByTestId("memory-settle-failure").textContent).toContain("第9章没有可读的已保存正文");
  });
});

describe("memory.settle 结算结果卡：范围补结算", () => {
  it("汇总各章结果，列出未结算的章，伏笔建议不许诺叙述者会问", () => {
    render(<>{renderToolResult({
      toolName: "memory.settle",
      result: {
        ok: true,
        data: {
          ok: true,
          fromChapter: 1,
          toChapter: 3,
          dryRun: false,
          chaptersAttempted: 3,
          chaptersSettled: 1,
          chaptersSkipped: 1,
          chaptersFailed: 1,
          totalExtracted: 4,
          totalAutoApplied: 4,
          totalPending: 0,
          results: [
            { chapterNumber: 1, ok: true, settlement: { status: "completed", suggestedForeshadows: [SUGGESTIONS[0]] } },
            { chapterNumber: 2, ok: false, skipped: true, reason: "章节正文不存在或为空。" },
            { chapterNumber: 3, ok: false, reason: "抽取超时" },
          ],
          summary: "已结算 1/3 章",
        },
      },
    })}</>);

    expect(screen.getByTestId("tool-result-memory-settle-range")).toBeTruthy();
    expect(screen.getByText("第1–3章 范围补结算")).toBeTruthy();
    expect(screen.getByText("1/3 章已结算")).toBeTruthy();
    const chapters = screen.getByTestId("memory-settle-range-chapters").textContent ?? "";
    expect(chapters).toContain("第2章：跳过");
    expect(chapters).toContain("第3章：失败（抽取超时）");
    expect(screen.getByTestId("settlement-decisions-foreshadows").textContent).toContain("青铜钥匙");
    expect(screen.getByTestId("settlement-decisions-hint").textContent).toContain("叙述者不会逐条来问");
  });
});

describe("chapter.commit 结果卡里的结算部分", () => {
  it("列出伏笔建议与故事走向变化内容，不再显示「待审」", () => {
    render(<>{renderToolResult({
      toolName: "chapter.commit",
      result: {
        renderer: "pipeline.chapter-result",
        data: {
          chapterNumber: 12,
          title: "塔下",
          auditPassed: true,
          narrativeSettlement: { extracted: 6, autoApplied: 5, pending: 1, suggestedForeshadows: SUGGESTIONS, storyDecisionNotices: NOTICES },
        },
      },
    })}</>);

    const counts = screen.getByTestId("pipeline-settlement-counts").textContent ?? "";
    expect(counts).toContain("直接生效 5");
    expect(counts).toContain("暂未生效 1");
    expect(counts).not.toContain("待审");
    const decisions = screen.getByTestId("pipeline-settlement-decisions");
    expect(decisions.textContent).toContain("青铜钥匙");
    expect(decisions.textContent).toContain("老周");
    expect(screen.getByTestId("pipeline-settlement-decisions-hint").textContent).toContain("叙述者会在对话里就这些问你");
  });

  it("high-risk-pending 只表示读不出叙事记忆存储，不再叫作者去处理待审条目", () => {
    render(<>{renderToolResult({
      toolName: "chapter.commit",
      result: { ok: false, error: "high-risk-pending", data: { ok: false, code: "high-risk-pending", error: "无法读取本书的叙事记忆存储，已阻止写入。" } },
    })}</>);
    const failure = screen.getByTestId("pipeline-failure").textContent ?? "";
    expect(failure).toContain("读不出叙事记忆存储");
    expect(failure).not.toContain("待审");
  });
});
