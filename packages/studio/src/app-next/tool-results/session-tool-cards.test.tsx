import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseStorylineViewArtifact } from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench/sidebar-tabs-model";

import { renderToolResult, resolveToolResultRendererKey } from "./registry";

afterEach(() => cleanup());

describe("renderer key 错配修正", () => {
  it("memory.read_line 声明的 renderer 命中 NarrativeLineCard", () => {
    expect(resolveToolResultRendererKey({ toolName: "memory.read_line", result: { renderer: "narrative.line" } })).toBe("narrative");
  });

  it("chapter.blueprint / chapter.audit / memory.* 各自命中专属卡", () => {
    expect(resolveToolResultRendererKey({ toolName: "chapter.blueprint", result: { renderer: "scene.spec" } })).toBe("scene-spec");
    expect(resolveToolResultRendererKey({ toolName: "chapter.audit", result: { renderer: "chapter.audit" } })).toBe("chapter-audit");
    expect(resolveToolResultRendererKey({ toolName: "memory.read", result: { renderer: "narrative-memory.read" } })).toBe("memory-read");
    expect(resolveToolResultRendererKey({ toolName: "memory.graph", result: { renderer: "narrative-memory.graph" } })).toBe("memory-graph");
    expect(resolveToolResultRendererKey({ toolName: "memory.events", result: { renderer: "narrative-memory.events" } })).toBe("memory-events");
  });

  it("narrative.mutationPreview 仍显式走 generic（无差异预览卡）", () => {
    expect(resolveToolResultRendererKey({ toolName: "memory.propose_change", result: { renderer: "narrative.mutationPreview" } })).toBe("generic");
  });
});

describe("memory.read_line 叙事线卡", () => {
  it("展示结构规模、未回收伏笔与告警", () => {
    render(<>{renderToolResult({
      toolName: "memory.read_line",
      result: {
        renderer: "narrative.line",
        data: {
          lines: [{ title: "主叙事线", nodeIds: [], edgeIds: [] }],
          nodes: [{ id: "a" }, { id: "b" }],
          edges: [{ id: "e1" }],
          beats: [{ id: "beat1" }],
          foreshadowThreads: [
            { id: "f1", title: "旧伤来历", status: "due" },
            { id: "f2", title: "已兑现线索", status: "paid-off" },
          ],
          conflictThreads: [{ id: "c1", title: "主角与宗门", status: "escalating" }],
          warnings: [{ severity: "warning", summary: "伏笔已到回收窗口：旧伤来历" }],
        },
      },
    })}</>);

    expect(screen.getByTestId("tool-result-narrative")).toBeTruthy();
    expect(screen.getByText("主叙事线")).toBeTruthy();
    expect(screen.getByText("节点 2")).toBeTruthy();
    expect(screen.getByText("伏笔已到回收窗口：旧伤来历")).toBeTruthy();
    // 未回收伏笔只算 open/due，paid-off 不计入
    expect(screen.getByText("未回收伏笔 1")).toBeTruthy();
  });
});

describe("chapter.blueprint 写作蓝图卡", () => {
  it("展示场景、情节点预算与不合规拦截", () => {
    render(<>{renderToolResult({
      toolName: "chapter.blueprint",
      result: {
        renderer: "scene.spec",
        data: {
          sceneSpec: {
            chapter: 12,
            title: "守门人试炼",
            wordTarget: 3000,
            scenes: [
              { characters: ["林舟"], location: "山门前", conflict: "被守门人拦下", mood: "紧张→释然", outcome: "通过试炼", hooks_used: [], hooks_planted: [] },
            ],
            beatBudget: [
              { summary: "在账单上发现4800元转出", density: "dense", words: 300, function: "信息揭示" },
            ],
            constraints: ["用户指示：让林舟通过守门人试炼"],
          },
          beatBudget: {
            ok: false,
            chapterTarget: 3000,
            ceiling: 3300,
            total: 300,
            budgetLine: "预算合计：300字（目标3000，范围3000-3300）",
            findings: [
              {
                code: "sum-below-target",
                severity: "block",
                whatHappened: "情节点预算合计 300 字，低于本章目标 3000 字。",
                whyItMatters: "缺口会被模型即兴填补，通常填成注水段落。",
                suggestedAction: "把爽点类情节点拆得更细。",
              },
            ],
          },
          modelCalls: [{
            id: "chapter.blueprint:model-call:1",
            purpose: "生成结构化写作蓝图",
            provider: "test-provider",
            model: "test-current-model",
            status: "completed",
            durationMs: 1250,
            request: { messageCount: 2, maxTokens: 4000 },
            usage: { promptTokens: 800, completionTokens: 400, totalTokens: 1200 },
          }],
        },
      },
    })}</>);

    expect(screen.getByTestId("tool-result-scene-spec")).toBeTruthy();
    expect(screen.getByText("写作蓝图 · 第12章")).toBeTruthy();
    expect(screen.getByText("在账单上发现4800元转出（信息揭示）")).toBeTruthy();
    expect(screen.getByText("情节点预算合计 300 字，低于本章目标 3000 字。")).toBeTruthy();
    expect(screen.getByText(/写章会被拒绝/)).toBeTruthy();
    expect(screen.getByTestId("secondary-model-calls")).toBeTruthy();
    expect(screen.getByText("test-provider/test-current-model")).toBeTruthy();
    expect(screen.getAllByText("1200 tokens")).toHaveLength(2);
  });
});

describe("chapter.audit 审计卡", () => {
  it("按硬/软约束分组展示，用后端 description/suggestion，支持跳转正文原地修", () => {
    const onOpenArtifact = vi.fn();
    render(<>{renderToolResult({
      toolName: "chapter.audit",
      onOpenArtifact,
      result: {
        renderer: "chapter.audit",
        data: {
          ok: true,
          passed: false,
          chapterNumber: 8,
          wordCount: 2800,
          hardViolations: [
            { ruleId: "H7", severity: "hard", location: "他心想她不知道", description: "叙述者透露了非 POV 角色的内心想法", suggestion: "只从当前 POV 角色视角描写。" },
          ],
          softViolations: [
            { ruleId: "S1", severity: "soft", description: "章节字数 2800 低于目标 3000 的 80%。", suggestion: "考虑扩展场景描写。" },
          ],
        },
      },
    })}</>);

    expect(screen.getByTestId("tool-result-chapter-audit")).toBeTruthy();
    expect(screen.getByText("章节审计未通过")).toBeTruthy();
    expect(screen.getByText("硬约束违反 1")).toBeTruthy();
    expect(screen.getByText("叙述者透露了非 POV 角色的内心想法")).toBeTruthy();
    expect(screen.getByText("章节字数 2800 低于目标 3000 的 80%。")).toBeTruthy();
    fireEvent.click(screen.getByTestId("audit-card-jump-fix"));
    expect(onOpenArtifact).toHaveBeenCalledWith(expect.objectContaining({
      kind: "chapter",
      id: "chapter:8",
      locateQuote: "他心想她不知道",
    }));
  });
});

describe("chapter.commit 结果卡", () => {
  it("按真实结果字段展示审计、修订、结算与内部模型调用", () => {
    render(<>{renderToolResult({
      toolName: "chapter.commit",
      result: {
        renderer: "pipeline.chapter-result",
        data: {
          chapterNumber: 4,
          title: "铃声之后",
          wordCount: 3120,
          auditPassed: false,
          auditIssueCategories: { critical: 1, warning: 2, info: 0, byType: { continuity: 1, rhythm: 2 } },
          revised: true,
          reviseRounds: 1,
          factCheckRevised: true,
          factCheckRound: 1,
          needsHumanReview: true,
          narrativeSettlement: { extracted: 5, autoApplied: 3, pending: 2 },
          publishHint: { status: "has-warnings", warnings: ["建议抽查关键事实。"] },
          modelCalls: [
            {
              id: "chapter.commit:model-call:1",
              purpose: "执行章节生成、审计、修订与结算",
              provider: "test-provider",
              model: "test-current-model",
              status: "completed",
              durationMs: 2500,
              request: { messageCount: 2 },
              usage: { totalTokens: 2400 },
            },
            {
              id: "chapter.commit:model-call:2",
              purpose: "执行章节生成、审计、修订与结算",
              provider: "test-provider",
              model: "test-current-model",
              status: "completed",
              durationMs: 900,
              request: { messageCount: 2 },
              usage: { totalTokens: 600 },
            },
          ],
        },
      },
    })}</>);

    expect(screen.getByTestId("tool-result-pipeline")).toBeTruthy();
    expect(screen.getByText("第4章 铃声之后")).toBeTruthy();
    expect(screen.getByText("自动修订 1 轮")).toBeTruthy();
    expect(screen.getByText("需要人工复核")).toBeTruthy();
    expect(screen.getByText("章后事实")).toBeTruthy();
    expect(screen.getByText("2 次")).toBeTruthy();
    expect(screen.getByText("3000 tokens")).toBeTruthy();
    expect(screen.getByText("建议抽查关键事实。")).toBeTruthy();
  });

  it("后端返回上下文来源与管线阶段时如实展示", () => {
    render(<>{renderToolResult({
      toolName: "chapter.commit",
      result: {
        renderer: "pipeline.chapter-result",
        data: {
          chapterNumber: 5,
          title: "阻抗匹配",
          wordCount: 3200,
          auditPassed: true,
          contextSources: [
            { source: "chapter.blueprint", reason: "本章写作蓝图与硬约束", chars: 812 },
            { source: "narrative-memory/state", reason: "角色当前状态与位置", chars: 460 },
          ],
          pipelineStages: [
            { stage: "写前预检", status: "ok", detail: "硬门槛已经通过" },
            { stage: "情节点预算", status: "warning", detail: "预算总和低于本章目标" },
            { stage: "章后结算", status: "failed", detail: "章后记忆没写上" },
          ],
        },
      },
    })}</>);

    expect(screen.getByTestId("pipeline-context-sources")).toBeTruthy();
    expect(screen.getByText("本章实际注入的上下文（2 项）")).toBeTruthy();
    expect(screen.getByText("chapter.blueprint")).toBeTruthy();
    expect(screen.getByText("角色当前状态与位置")).toBeTruthy();
    expect(screen.getByText("812 字")).toBeTruthy();

    expect(screen.getByTestId("pipeline-stages")).toBeTruthy();
    expect(screen.getByText("写前预检")).toBeTruthy();
    expect(screen.getByText("有提醒")).toBeTruthy();
    expect(screen.getByText("失败")).toBeTruthy();
    expect(screen.getByText("章后记忆没写上")).toBeTruthy();
  });

  it("后端没返回上下文来源与阶段时不渲染这两块，不伪造内容", () => {
    render(<>{renderToolResult({
      toolName: "chapter.commit",
      result: {
        renderer: "pipeline.chapter-result",
        data: {
          chapterNumber: 6,
          title: "临界回损",
          wordCount: 3050,
          auditPassed: true,
        },
      },
    })}</>);

    expect(screen.getByTestId("tool-result-pipeline")).toBeTruthy();
    expect(screen.queryByTestId("pipeline-context-sources")).toBeNull();
    expect(screen.queryByTestId("pipeline-stages")).toBeNull();
  });
});

describe("memory.read 召回卡", () => {
  it("展示卡数、token、召回告警与条目证据", () => {
    render(<>{renderToolResult({
      toolName: "memory.read",
      result: {
        renderer: "narrative-memory.read",
        data: {
          diagnostics: { totalEstimatedTokens: 1200, warnings: ["近章记忆稀疏"] },
          warnings: ["近章记忆稀疏"],
          cards: [
            { id: "card1", title: "林舟当前状态", channel: "state", brief: "重伤未愈", reason: "写章需要角色现状", content: "林舟右臂骨折，仍在恢复。", estimatedTokens: 40 },
          ],
        },
      },
    })}</>);

    expect(screen.getByTestId("tool-result-memory-read")).toBeTruthy();
    expect(screen.getByText("1 张卡 · 约 1200 tokens")).toBeTruthy();
    expect(screen.getByText("近章记忆稀疏")).toBeTruthy();
    expect(screen.getByText("林舟当前状态")).toBeTruthy();
    expect(screen.getByText("召回理由：写章需要角色现状")).toBeTruthy();
  });
});

describe("memory.graph / jingwei.read 故事树卡", () => {
  it("没有经纬条目时如实说明，并交代事件走时间线", () => {
    render(<>{renderToolResult({
      toolName: "memory.graph",
      result: {
        renderer: "narrative-memory.graph",
        data: {
          view: "relationship",
          facts: [
            { id: "f1", subject: "林舟", predicate: "敌对", object: "宗主", category: "relationship", layer: "dynamic", sourceChapter: 8, evidenceText: "第八章正面冲突" },
          ],
          events: [
            { id: "e1", subject: "林舟", predicate: "结识", object: "苏晚", eventType: "relationship_changed", chapterNumber: 9, riskLevel: "low", status: "applied" },
          ],
          cooccurrence: { edges: [{ source: "林舟", target: "苏晚", coCount: 2 }] },
          causal: [{ id: "e1", chapterNumber: 9, summary: "结识", eventType: "relationship_changed", causes: [] }],
          foreshadows: [{ id: "fs1", label: "旧伤来历", phase: "planted" }],
        },
      },
    })}</>);

    // 改造后统一走树卡：图数据不再渲染成三元组文本行
    expect(screen.getByTestId("tool-result-lore-tree")).toBeTruthy();
    // 这份 fixture 只有 facts/events、没有经纬条目：facts 是动态三元组，不当条目塞进树，
    // 于是树为空并如实说明，同时 relationship 类事实仍派生出关系边。
    const notice = screen.getByTestId("tool-result-lore-tree-no-entries");
    expect(notice.textContent).toContain("没有读到设定条目");
    expect(notice.textContent).toContain("1 个事件");
    expect(screen.getByText("1 条关系 · 1 个事件 · 共现 1 · 因果 1 · 伏笔 1")).toBeTruthy();
  });

  it("jingwei.read 走树卡，不再落 generic 吐原始结构", () => {
    render(<>{renderToolResult({
      toolName: "jingwei.read",
      result: {
        data: {
          scope: "category",
          entries: [
            { id: "c1", category: "characters", title: "林舟", fields: { name: "林舟", roleType: "主角" } },
            { id: "l1", category: "locations", title: "青石镇" },
          ],
        },
      },
    })}</>);

    expect(screen.getByTestId("tool-result-lore-tree")).toBeTruthy();
    expect(screen.getByText(/2 条条目/)).toBeTruthy();
  });

  const treeWithEvents = {
    data: {
      entries: [{ id: "c1", category: "characters", title: "林舟" }],
      events: [
        { id: "e1", chapterNumber: 3, eventType: "relationship_changed" },
        { id: "e2", chapterNumber: 7, eventType: "hook_planted" },
      ],
    },
  };

  it("树卡带事件时，「去编年史看」交出谋篇 › 编年史时间线的产物，工作台据此切画布", () => {
    const onOpenArtifact = vi.fn();
    render(<>{renderToolResult({ toolName: "jingwei.read", result: treeWithEvents, onOpenArtifact })}</>);

    const events = screen.getByTestId("tool-result-lore-tree-events");
    expect(events.textContent).toContain("2 个叙事事件（第 3–7 章）");
    expect(events.textContent).toContain("谋篇 › 编年史时间线");
    fireEvent.click(screen.getByTestId("tool-result-lore-tree-open-timeline"));

    expect(onOpenArtifact).toHaveBeenCalledTimes(1);
    const artifact = onOpenArtifact.mock.calls[0]![0];
    // 这份产物在工作台一侧必须能解析回真实存在的页签
    expect(parseStorylineViewArtifact(artifact)).toBe("timeline");
  });

  it("树卡没有事件时不渲染事件行，杜绝「第 undefined–undefined 章」", () => {
    render(<>{renderToolResult({
      toolName: "jingwei.read",
      result: { data: { entries: [{ id: "c1", category: "characters", title: "林舟" }] } },
    })}</>);
    expect(screen.getByTestId("tool-result-lore-tree")).toBeTruthy();
    expect(screen.queryByTestId("tool-result-lore-tree-events")).toBeNull();
    expect(screen.queryByText(/undefined/)).toBeNull();
  });

  it("独立对话页（没有工作台）只给文字说明，不放点了没反应的按钮", () => {
    render(<>{renderToolResult({ toolName: "jingwei.read", result: treeWithEvents })}</>);
    expect(screen.getByTestId("tool-result-lore-tree-events")).toBeTruthy();
    expect(screen.queryByTestId("tool-result-lore-tree-open-timeline")).toBeNull();
  });
});

describe("memory.events 事件流卡", () => {
  it("展示 pending 事件的三元组与风险", () => {
    render(<>{renderToolResult({
      toolName: "memory.events",
      result: {
        renderer: "narrative-memory.events",
        data: {
          events: [
            { id: "e1", subject: "林舟", predicate: "获得", object: "断刃", eventType: "world_fact_introduced", chapterNumber: 10, riskLevel: "medium", status: "pending", evidenceText: "在废墟中拾得断刃" },
          ],
        },
      },
    })}</>);

    expect(screen.getByTestId("tool-result-memory-events")).toBeTruthy();
    expect(screen.getByText("林舟 · 获得 · 断刃")).toBeTruthy();
    expect(screen.getByText("待确认")).toBeTruthy();
  });
});

describe("新卡片健壮性", () => {
  it("载荷缺失时退回 generic 而不是崩", () => {
    for (const renderer of ["scene.spec", "chapter.audit", "narrative-memory.read", "narrative-memory.graph", "narrative-memory.events", "narrative.line"]) {
      cleanup();
      render(<>{renderToolResult({ toolName: renderer, result: { renderer, data: null } })}</>);
      expect(screen.getByTestId("tool-result-generic")).toBeTruthy();
    }
  });
});
