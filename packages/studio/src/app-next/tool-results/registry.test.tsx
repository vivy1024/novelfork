import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GenericToolResultRenderer, renderToolResult, resolveToolResultRendererKey } from "./registry";

afterEach(() => cleanup());

describe("tool-results registry", () => {
  it.each([
    ["book.overview", "cockpit"],
    ["chapter.preflight", "write-preflight"],
    ["chapter.blueprint", "scene-spec"],
    ["chapter.commit", "pipeline"],
    ["book.import", "book-dissect"],
    ["jingwei.read", "lore-tree"],
    ["workflow.step", "workflow"],
    ["workflow.manage", "workflow"],
    ["memory.read", "memory-read"],
    ["memory.graph", "memory-graph"],
    ["memory.events", "memory-events"],
    ["memory.settle", "memory-settle"],
  ])("%s 的目录名和线上名都解析到 %s", (toolName, renderer) => {
    for (const name of [toolName, toolName.replaceAll(".", "_")]) {
      expect(resolveToolResultRendererKey({ toolName: name, result: { data: {} } })).toBe(renderer);
    }
  });

  it("保留专用 renderer 声明与精确匹配", () => {
    // 补了专属卡后，这些工具名也会解析到对应保留键（不再退回 generic）。
    expect(resolveToolResultRendererKey({ toolName: "chapter.audit", result: { data: {} } })).toBe("chapter-audit");
    expect(resolveToolResultRendererKey({ toolName: "chapter.propose_selection", result: { data: {} } })).toBe("selection-candidate");
    expect(resolveToolResultRendererKey({ toolName: "custom.tool", result: { renderer: "chapter.selection-candidate" } })).toBe("selection-candidate");
    expect(resolveToolResultRendererKey({ toolName: "memory.read", result: { renderer: "narrative.line" } })).toBe("narrative");
  });

  it("result.renderer 优先于 toolName 且不会按前缀误匹配", () => {
    expect(resolveToolResultRendererKey({ toolName: "custom.wrapper", result: { renderer: "pipeline.chapter-result" } })).toBe("pipeline");
    expect(resolveToolResultRendererKey({ toolName: "book.import_extra", result: { renderer: "book.import_extra" } })).toBe("generic");
    expect(resolveToolResultRendererKey({ toolName: "jingwei.write", result: { renderer: "generic", data: { applied: [] } } })).toBe("domain-write");
    expect(resolveToolResultRendererKey({ toolName: "jingwei_write", result: { renderer: "generic", data: { applied: [] } } })).toBe("domain-write");
    expect(resolveToolResultRendererKey({ toolName: "jingwei.write", result: { renderer: "cockpit.snapshot", data: {} } })).toBe("cockpit");
  });

  it("unknown fallback 保留 raw data，且支持解包 _truncated 长载荷为友好中文摘要卡", () => {
    const raw = { ok: true, nested: { value: "保留原始载荷" } };
    render(<GenericToolResultRenderer toolName="unknown.tool" result={raw} />);

    expect(screen.getByTestId("tool-result-generic")).toBeTruthy();
    expect(screen.getByText("unknown.tool")).toBeTruthy();
    expect(screen.getByText(/"value": "保留原始载荷"/)).toBeTruthy();

    cleanup();
    const truncated = {
      _truncated: true,
      preview: '{"ok":true,"summary":"已置顶写入运行时负反馈铁律：【负反馈铁律】严禁使用过多英语缩写',
      fullLength: 9788,
      renderer: "generic",
    };
    render(<GenericToolResultRenderer toolName="style_manage" result={truncated} />);
    expect(screen.getByText("文风管理")).toBeTruthy();
    expect(screen.getAllByText(/已置顶写入运行时负反馈铁律/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/长载荷 9.8 KB/)).toBeTruthy();
  });

  it("文风蒸馏精简结果：显示任务号、后台状态、批次汇总与失败原因", () => {
    const result = {
      ok: true,
      summary: "已在后台启动文风蒸馏任务 job-12345678。",
      data: {
        job: { jobId: "job-12345678", status: "running" },
        batches: { total: 4, done: 1, failed: 1, pending: 2, failures: [{ batchId: "batch-002", explanation: { what: "模型调用失败：供应商 500" } }] },
        reviewItems: { ruleCount: 9, needsReviewCount: 7, sampleCount: 3, recommendedRuleIds: [] },
      },
    };
    render(<GenericToolResultRenderer toolName="style_manage" result={result} />);
    expect(screen.getByText("job-12345678")).toBeTruthy();
    expect(screen.getByText("后台处理中")).toBeTruthy();
    expect(screen.getByText("批次 2/4")).toBeTruthy();
    expect(screen.getByText("待审规则 7")).toBeTruthy();
    expect(screen.getByText("batch-002：模型调用失败：供应商 500")).toBeTruthy();
  });

  it("renderToolResult 为 unknown renderer 使用 generic fallback", () => {
    render(<>{renderToolResult({ toolName: "third.party", result: { renderer: "unknown.renderer", data: { hello: "world" } } })}</>);

    expect(screen.getByTestId("tool-result-generic")).toBeTruthy();
    expect(screen.getByText(/"hello": "world"/)).toBeTruthy();
  });

  it.each([
    ["tool-result-cockpit", "book.overview", { renderer: "cockpit.snapshot", data: { book: { id: "b", title: "灵潮纪元", status: "active" }, progress: { chapterCount: 3, totalWords: 9000 } } }, "灵潮纪元"],
    ["tool-result-pipeline", "chapter.commit", { renderer: "pipeline.chapter-result", data: { title: "第三章", chapterNumber: 3, auditPassed: true } }, "第3章 第三章"],
  ])("渲染 %s smoke card", (testId, toolName, result, expectedText) => {
    render(<>{renderToolResult({ toolName, result })}</>);

    expect(screen.getByTestId(testId)).toBeTruthy();
    expect(screen.getByText(expectedText)).toBeTruthy();
  });

  it("驾驶舱卡片按快照结构显示进度、焦点、风险、伏笔，并可在画布打开近期章节", () => {
    const onOpenArtifact = vi.fn();
    const artifact = { id: "chapter:2", kind: "chapter", title: "第二章", renderer: "chapter.result", openInCanvas: true };
    render(<>{renderToolResult({
      toolName: "book.overview",
      onOpenArtifact,
      result: {
        renderer: "cockpit.snapshot",
        data: {
          book: { id: "b", title: "青云剑录", status: "outlining" },
          progress: { status: "available", chapterCount: 2, targetChapters: 100, totalWords: 6100, chapterWordTarget: 3000 },
          currentFocus: { status: "available", content: "林砚入门试炼" },
          riskCards: { status: "available", items: [{ id: "r1", kind: "expired-hook", title: "伏笔超期", detail: "锈剑来历已 12 章未推进", level: "warning" }] },
          openHooks: { status: "available", items: [{ id: "h1", text: "锈剑来历", sourceChapter: 1, status: "open" }] },
          recentChapterResults: { status: "available", items: [{ id: "c2", chapterNumber: 2, title: "试剑", wordCount: 3000, artifact }] },
        },
      },
    })}</>);

    expect(screen.getByText("规划中")).toBeTruthy();
    expect(screen.getByText(/2 章 \/ 目标 100 章 · 共 6,100 字/)).toBeTruthy();
    expect(screen.getByText("林砚入门试炼")).toBeTruthy();
    expect(screen.getByText(/锈剑来历已 12 章未推进/)).toBeTruthy();
    expect(screen.getByText(/1 条（锈剑来历）/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "在画布打开" }));
    expect(onOpenArtifact).toHaveBeenCalledWith(artifact);
  });

  it("驾驶舱快照为空时给出缺省文案，不误报", () => {
    render(<>{renderToolResult({ toolName: "book.overview", result: { renderer: "cockpit.snapshot", data: {} } })}</>);
    expect(screen.getByText("驾驶舱快照")).toBeTruthy();
    expect(screen.getByText("暂无风险提示")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "在画布打开" })).toBeNull();
  });

  it("选区候选卡显示原文与候选，「在正文里审阅」把 artifact 交回工作台", () => {
    const onOpenArtifact = vi.fn();
    const artifact = {
      kind: "selection-candidate",
      id: "req-1",
      requestId: "req-1",
      bookId: "book-1",
      chapterNumber: 2,
      from: 3,
      to: 9,
      sourceText: "他不禁抬头看向门口。",
      candidateText: "他抬起头，看向门口。",
      action: "polish",
    };
    render(<>{renderToolResult({
      toolName: "chapter.propose_selection",
      result: { renderer: "chapter.selection-candidate", data: { artifact } },
      onOpenArtifact,
    })}</>);

    expect(screen.getByTestId("selection-candidate-card-source").textContent).toContain("不禁");
    expect(screen.getByTestId("selection-candidate-card-text").textContent).toContain("抬起头");
    expect(screen.getByText(/确认前不会覆盖正文/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("selection-candidate-open"));
    expect(onOpenArtifact).toHaveBeenCalledWith(artifact);
  });

  it("artifact 结果提供在画布打开动作", () => {
    const onOpenArtifact = vi.fn();
    const artifact = { kind: "chapter", id: "chapter:3", title: "第三章" };
    render(<>{renderToolResult({ toolName: "chapter.commit", result: { renderer: "pipeline.chapter-result", data: { title: "第三章" }, artifact }, onOpenArtifact })}</>);

    fireEvent.click(screen.getByRole("button", { name: "在画布打开" }));

    expect(onOpenArtifact).toHaveBeenCalledWith(artifact);
  });

  it("也能从 Runtime data.artifact 提供画布打开动作", () => {
    const onOpenArtifact = vi.fn();
    const artifact = { kind: "chapter", id: "chapter:4", title: "第四章" };
    render(<>{renderToolResult({
      toolName: "chapter.commit",
      result: { renderer: "pipeline.chapter-result", data: { title: "第四章", artifact } },
      onOpenArtifact,
    })}</>);

    fireEvent.click(screen.getByRole("button", { name: "在画布打开" }));

    expect(onOpenArtifact).toHaveBeenCalledWith(artifact);
  });
});
