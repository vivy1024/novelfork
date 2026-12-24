import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 缩略图与选中浮层依赖浏览器布局/tippy，jsdom 跑不起来；正文仍用真实 TipTap。
vi.mock("./resource-viewers/EditorMinimap", () => ({ EditorMinimap: () => null }));
vi.mock("@tiptap/react", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tiptap/react")>(),
  BubbleMenu: () => null,
}));

const settlementProbe = vi.hoisted(() => ({ props: [] as Array<{ content: string }> }));
vi.mock("./ChapterSettlementBanner", () => ({
  ChapterSettlementBanner: (props: { content: string }) => {
    settlementProbe.props.push(props);
    return null;
  },
}));

import { WorkbenchCanvas } from "./WorkbenchCanvas";
import { dispatchWritingProgress } from "./writing-progress-event";
import type { WorkbenchResourceNode } from "./useWorkbenchResources";

function node(overrides: Partial<WorkbenchResourceNode> = {}): WorkbenchResourceNode {
  return {
    id: "chapter:1",
    kind: "chapter",
    title: "城门片段",
    content: "初始正文",
    capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: true, apply: false },
    ...overrides,
  };
}

function editTiptap(label: string, text: string): HTMLElement {
  const editor = screen.getByLabelText(label);
  editor.innerHTML = `<p>${text}</p>`;
  fireEvent.input(editor);
  return editor;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("WorkbenchCanvas", () => {
  it("首页正式进度随入库刷新，创作总字数始终含草稿", async () => {
    let formal = 3;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => Response.json(String(input).includes("/overview-stats")
      ? { chapterCount: formal, volumeProgress: { current: formal, total: 5, percent: formal * 20 }, wordCount: { total: 3974 }, foreshadowing: { planted: 0, recovered: 0, recoveryRate: 0 } }
      : { items: [] })));
    render(<QueryClientProvider client={new QueryClient()}>
      <WorkbenchCanvas node={null} nodes={[node()]} bookId="book-1" onSave={vi.fn()} />
    </QueryClientProvider>);
    expect(await screen.findByText("目标 5 · 60%")).toBeTruthy();
    expect(screen.getByText("正式章节")).toBeTruthy();
    expect(screen.getByText("3 章")).toBeTruthy();
    expect(screen.getByText("3 / 5")).toBeTruthy();
    expect(screen.getByText("正式 3 章")).toBeTruthy();
    expect(screen.getByText("已保存正文，含草稿")).toBeTruthy();
    expect(screen.getByText("3,974 字")).toBeTruthy();
    formal = 4;
    dispatchWritingProgress({ bookId: "book-1", reason: "chapter.commit", scopes: ["chapter"] });
    expect(await screen.findByText("目标 5 · 80%")).toBeTruthy();
    expect(screen.getByText("4 章")).toBeTruthy();
    expect(screen.getByText("4 / 5")).toBeTruthy();
    expect(screen.getByText("3,974 字")).toBeTruthy();
  });

  it("支持打开资源、标记 dirty、输出 canvasContext 并触发保存回调", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onCanvasContextChange = vi.fn();
    render(<WorkbenchCanvas node={node()} onSave={onSave} onCanvasContextChange={onCanvasContextChange} />);

    expect(screen.getAllByRole("heading", { name: "城门片段" }).length).toBeGreaterThan(0);
    expect(screen.getByText("已保存")).toBeTruthy();
    await waitFor(() => expect(onCanvasContextChange).toHaveBeenLastCalledWith(expect.objectContaining({ activeResourceId: "chapter:1", dirty: false })));

    editTiptap("章节正文", "修改正文");
    await waitFor(() => expect(screen.getByText("未保存")).toBeTruthy());
    await waitFor(() => expect(onCanvasContextChange).toHaveBeenLastCalledWith(expect.objectContaining({ activeResourceId: "chapter:1", dirty: true, contentPreview: "修改正文" })));

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(node(), "修改正文"));
    expect(screen.getByText("已保存")).toBeTruthy();
  });

  it("章节头部常驻展示正文/目标字数（蓝图状态已随筹备套件下线）", () => {
    render(
      <WorkbenchCanvas
        node={node({
          metadata: { isChapter: true, chapterNumber: 3, wordTarget: 10 },
          content: "初始正文",
        })}
        onSave={vi.fn()}
      />,
    );

    const status = screen.getByTestId("chapter-status-bar");
    expect(within(status).getByText("第 3 章")).toBeTruthy();
    // 蓝图/规划留白已随写章筹备套件下线，状态栏只保留字数与阶段信息。
    expect(within(status).queryByText("蓝图：")).toBeNull();
    expect(within(status).getByText(/正文 4 \/ 目标 10 字/)).toBeTruthy();
    expect(within(status).getByText("还差 6 字")).toBeTruthy();
  });

  it("字数统计与服务端长度门禁同口径：中文标点计入字数", () => {
    render(
      <WorkbenchCanvas
        node={node({
          metadata: { isChapter: true, chapterNumber: 1, wordTarget: 10 },
          content: "他停了，然后。",
        })}
        onSave={vi.fn()}
      />,
    );

    // 5 个汉字 + 2 个中文标点 = 7；旧实现只数汉字会显示 5，导致编辑器值低于落盘判定值。
    const status = screen.getByTestId("chapter-status-bar");
    expect(within(status).getByText(/正文 7 \/ 目标 10 字/)).toBeTruthy();
  });

  it("字数统计排除 Markdown 元数据与章节标题", () => {
    render(
      <WorkbenchCanvas
        node={node({
          metadata: { isChapter: true, chapterNumber: 1, wordTarget: 10 },
          content: "---\ntitle: 第1章 归来\n---\n# 第1章 归来\n\n他停了，然后。",
        })}
        onSave={vi.fn()}
      />,
    );

    const status = screen.getByTestId("chapter-status-bar");
    expect(within(status).getByText(/正文 7 \/ 目标 10 字/)).toBeTruthy();
  });

  it("英文书按单词统计并排除 frontmatter、标题与代码块", () => {
    const bookNode: WorkbenchResourceNode = {
      id: "book:en-1",
      kind: "book",
      title: "English Book",
      capabilities: { open: false, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
      metadata: { bookId: "en-1", book: { id: "en-1", title: "English Book", chapterWordCount: 10, language: "en" } },
    };
    render(
      <WorkbenchCanvas
        node={node({
          metadata: { isChapter: true, chapterNumber: 1 },
          content: "---\ntitle: Chapter One\n---\n# Chapter One\n\nHello, brave new world.\n\n```txt\nignored code words\n```",
        })}
        nodes={[bookNode]}
        onSave={vi.fn()}
      />,
    );

    const status = screen.getByTestId("chapter-status-bar");
    expect(within(status).getByText(/正文 4 \/ 目标 10 words/)).toBeTruthy();
    expect(within(status).getByText("还差 6 words")).toBeTruthy();
    expect(screen.getByText("4 words")).toBeTruthy();
  });

  it("章节自身无 wordTarget 时回落到书配置 chapterWordCount", () => {
    const bookNode: WorkbenchResourceNode = {
      id: "book:b1",
      kind: "book",
      title: "测试书",
      capabilities: { open: false, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
      metadata: { bookId: "b1", book: { id: "b1", title: "测试书", chapterWordCount: 3000 } },
    };

    render(
      <WorkbenchCanvas
        node={node({ metadata: { isChapter: true, chapterNumber: 1 }, content: "初始正文" })}
        nodes={[bookNode]}
        onSave={vi.fn()}
      />,
    );

    const status = screen.getByTestId("chapter-status-bar");
    expect(within(status).getByText(/目标 3,000 字/)).toBeTruthy();
    expect(within(status).queryByText("未设置")).toBeNull();
  });

  it("只读资源禁用编辑和保存", () => {
    const onSave = vi.fn();
    render(
      <WorkbenchCanvas
        node={node({
          kind: "story",
          title: "原文片段.txt",
          path: "story/source.txt",
          capabilities: { open: true, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
        })}
        onSave={onSave}
      />,
    );

    expect(screen.getByLabelText("Markdown 文件内容").getAttribute("contenteditable")).toBe("false");
    expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", true);
    expect(screen.getByText("只读原因：当前资源由合同标记为只读，保存入口已禁用。")) .toBeTruthy();
  });

  it("RED: 当前资源 header 必须卡片化展示类型、路径、读写能力、保存状态和只读原因", () => {
    render(
      <WorkbenchCanvas
        node={node({
          kind: "story",
          title: "story.md",
          path: "story/story.md",
          capabilities: { open: true, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
        })}
        onSave={vi.fn()}
      />,
    );

    const header = screen.getByTestId("workbench-resource-header");
    expect(within(header).getByText("资源类型：Story")) .toBeTruthy();
    expect(within(header).getByText("真实路径：story/story.md")).toBeTruthy();
    expect(within(header).getByText("读写能力：只读")).toBeTruthy();
    expect(within(header).getByText("保存状态：已保存")).toBeTruthy();
    expect(screen.getByText("只读原因：当前资源由合同标记为只读，保存入口已禁用。")).toBeTruthy();
  });

  it("未选择资源时显示占位状态", () => {
    render(<WorkbenchCanvas node={null} onSave={vi.fn()} />);

    expect(screen.getByText("还没有打开的作品。")).toBeTruthy();
    expect(screen.getByTestId("canvas-empty-state").textContent).toContain("在左侧「资源」里选一本书");
  });

  it("章后事实 / 工作流 / 故事画布等合成节点已迁入右栏，中央只提示去向", async () => {
    const onSave = vi.fn();
    for (const sample of [
      { id: "memory-center:book-1", metadata: { isMemoryCenter: true, bookId: "book-1" } },
      { id: "workflow:book-1", metadata: { isWorkflowRun: true, bookId: "book-1" } },
      { id: "story-progression:book-1", metadata: { isStoryProgression: true, bookId: "book-1" } },
      { id: "lore-trees:book-1", metadata: { isLoreTrees: true, bookId: "book-1" } },
    ]) {
      const { unmount } = render(
        <WorkbenchCanvas
          node={node({
            id: sample.id,
            kind: "file",
            title: sample.id,
            content: undefined,
            metadata: sample.metadata,
            capabilities: { open: true, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
          })}
          bookId="book-1"
          onSave={onSave}
        />,
      );
      expect(screen.getByTestId("canvas-migrated-hint")).toBeTruthy();
      // 不落到通用编辑器
      expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
      unmount();
    }
  });

  it("保存失败时保持 dirty 并显示真实错误", async () => {
    const onSave = vi.fn().mockRejectedValue(new Error("章节保存失败"));
    render(<WorkbenchCanvas node={node()} onSave={onSave} />);

    editTiptap("章节正文", "保存失败正文");
    await waitFor(() => expect(screen.getByText("未保存")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(node(), "保存失败正文"));

    expect((await screen.findByRole("alert")).textContent).toContain("保存失败：章节保存失败");
    expect(screen.getByText("未保存")).toBeTruthy();
    expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", false);
  });

  it("输出可注入会话的 active resource、open tabs 与 dirty canvasContext", async () => {
    const onCanvasContextChange = vi.fn();
    render(<WorkbenchCanvas node={node()} onSave={vi.fn()} onCanvasContextChange={onCanvasContextChange} />);

    await waitFor(() => expect(onCanvasContextChange).toHaveBeenLastCalledWith(expect.objectContaining({
      activeResourceId: "chapter:1",
      activeResource: expect.objectContaining({ kind: "chapter", id: "chapter:1", title: "城门片段" }),
      activeTabId: "chapter:1",
      openTabs: [expect.objectContaining({ id: "chapter:1", nodeId: "chapter:1", kind: "chapter-editor", title: "城门片段", dirty: false, source: "user" })],
      dirty: false,
    })));

    editTiptap("章节正文", "带上下文正文");

    await waitFor(() => expect(onCanvasContextChange).toHaveBeenLastCalledWith(expect.objectContaining({
      activeResource: expect.objectContaining({ kind: "chapter", id: "chapter:1", title: "城门片段" }),
      openTabs: [expect.objectContaining({ id: "chapter:1", dirty: true })],
      dirty: true,
      contentPreview: "带上下文正文",
    })));
  });

  it("artifact 打开后可渲染工具结果 viewer 并输出 canvasContext", async () => {
    const onCanvasContextChange = vi.fn();
    render(
      <WorkbenchCanvas
        node={node({ id: "tool-result:1", kind: "tool-result", title: "生成结果", content: JSON.stringify({ renderer: "pipeline.chapter", data: { title: "正式章节" } }) })}
        onSave={vi.fn()}
        onCanvasContextChange={onCanvasContextChange}
      />,
    );

    expect(screen.getAllByText("工具结果").length).toBeGreaterThan(0);
    expect(screen.getByTestId("raw-resource-node").textContent).toContain("pipeline.chapter");
    await waitFor(() => expect(onCanvasContextChange).toHaveBeenLastCalledWith(expect.objectContaining({ activeResourceId: "tool-result:1", activeKind: "tool-result" })));
  });

  it("RED: 不把未 hydrate 的章节列表预览当作已加载正文编辑器", () => {
    render(
      <WorkbenchCanvas
        node={node({
          id: "chapter:book-1:1",
          kind: "chapter",
          title: "第一章",
          content: "",
          metadata: { bookId: "book-1", chapterNumber: 1, source: "list-preview" },
          capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: false, apply: false },
        })}
        onSave={vi.fn()}
      />,
    );

    expect(screen.queryByLabelText("章节正文")).toBeNull();
    expect(screen.getByText(/章节详情.*加载|未完成详情 hydrate/)).toBeTruthy();
  });

  it("经纬关联条目点击后调用工作台真实打开回调", async () => {
    const onOpenJingweiEntry = vi.fn().mockReturnValue(true);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/revisions")) {
        return new Response(JSON.stringify({ revisions: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({
        entries: [
          { id: "entry-1", title: "当前条目", relatedEntryIds: ["entry-2"] },
          { id: "entry-2", title: "关联条目", relatedEntryIds: [] },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <WorkbenchCanvas
        node={node({
          id: "jingwei-entry:entry-1",
          kind: "jingwei-entry",
          title: "当前条目",
          content: "经纬正文",
          metadata: { entryId: "entry-1", relatedEntryIds: ["entry-2"] },
        })}
        bookId="book-1"
        onSave={vi.fn()}
        jingweiActions={{ onSave: vi.fn().mockResolvedValue(undefined) }}
        onOpenJingweiEntry={onOpenJingweiEntry}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /关联/ }));
    fireEvent.click(await screen.findByRole("button", { name: "关联条目" }));
    expect(onOpenJingweiEntry).toHaveBeenCalledWith("entry-2");
    vi.unstubAllGlobals();
  });

  it("RED: 详情未 hydrate 前禁止把章节 textarea 内容保存回正式资源", () => {
    const onSave = vi.fn();
    render(
      <WorkbenchCanvas
        node={node({
          id: "chapter:book-1:1",
          kind: "chapter",
          title: "第一章",
          content: "",
          metadata: { bookId: "book-1", chapterNumber: 1, source: "list-preview" },
          capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: false, apply: false },
        })}
        onSave={onSave}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("alert").textContent).toMatch(/详情.*未加载|hydrate/);
  });

  it("改章横幅使用当前编辑器的正文检查结算状态", async () => {
    settlementProbe.props.length = 0;
    const props = {
      node: node({ metadata: { isChapter: true, chapterNumber: 3 }, content: "初始正文" }),
      bookId: "book-1",
      onSave: vi.fn(),
    };
    render(<WorkbenchCanvas {...props} />);
    editTiptap("章节正文", "修改过的正文");
    await waitFor(() => expect(settlementProbe.props.at(-1)?.content).toContain("修改过的正文"));
  });

  it("码字工具条支持词频与穿帮词透镜，点击胶囊可打开替换定位", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })));
    const richProse = [
      "延续上一章的余波，沈追深吸一口气，目光投向青铜大殿。",
      "他再次深吸一口气，目光掠过石阶，心中暗道这一处伏笔果然凶险。",
      "殿外寒风呼啸，沈追深吸一口气，收回目光。",
    ].join("\n\n");

    render(
      <WorkbenchCanvas
        node={node({ metadata: { isChapter: true, chapterNumber: 4 }, content: richProse })}
        bookId="book-lens"
        onSave={vi.fn()}
      />,
    );

    fireEvent.keyDown(await screen.findByTestId("chapter-tools-btn"), { key: "ArrowDown" });
    const lensBtn = await screen.findByTestId("chapter-prose-lens-btn");
    expect(lensBtn.textContent).toContain("词频透镜");
    expect(lensBtn.textContent).toContain("穿帮");

    fireEvent.click(lensBtn);
    const bar = await screen.findByTestId("chapter-prose-lens-bar");
    expect(bar.textContent).toContain("上一章");
    expect(bar.textContent).toContain("伏笔");
    expect(bar.textContent).toContain("深吸一口气");
    expect(bar.textContent).toContain("目光");
  });

  it("章节状态栏使用共享映射展示区分保存与记忆更新的作者友好文案，未知状态明确提示未获取到状态", () => {
    const { rerender } = render(
      <WorkbenchCanvas
        node={node({ metadata: { isChapter: true, chapterNumber: 2 }, content: "正文" })}
        bookId="book-stage"
        chapterStageSummary={{ 2: "uncommitted" }}
        onSave={vi.fn()}
      />,
    );
    expect(screen.getByTestId("chapter-stage-badge").textContent).toBe("阶段：草稿未入库 · 未更新记忆");

    rerender(
      <WorkbenchCanvas
        node={node({ metadata: { isChapter: true, chapterNumber: 2 }, content: "正文" })}
        bookId="book-stage"
        chapterStageSummary={{ 2: "unsettled" }}
        onSave={vi.fn()}
      />,
    );
    expect(screen.getByTestId("chapter-stage-badge").textContent).toBe("阶段：已入库 · 待更新记忆");

    rerender(
      <WorkbenchCanvas
        node={node({ metadata: { isChapter: true, chapterNumber: 2 }, content: "正文" })}
        bookId="book-stage"
        chapterStageSummary={{ 2: "unknown" }}
        onSave={vi.fn()}
      />,
    );
    expect(screen.getByTestId("chapter-stage-badge").textContent).toBe("阶段：未获取到状态");
  });

  it("驾驶舱总览近期章节不使用 unknown，优先使用 chapterStageSummary 且未获取到时明确提示", async () => {
    const { resolveOverviewChapterStatus } = await import("./chapter-stage-display");
    expect(resolveOverviewChapterStatus({ sourceChapter: 1 }, { 1: "unsettled" })).toBe("已入库（正文已保存，待更新记忆）");
    expect(resolveOverviewChapterStatus({ sourceChapter: 2, status: "unknown" })).toBe("未获取到状态");
    expect(resolveOverviewChapterStatus({ sourceChapter: 3 })).toBe("未获取到状态");
    expect(resolveOverviewChapterStatus({ chapterNumber: 3, status: "unknown" }, { 3: "unsettled" })).toBe("已入库（正文已保存，待更新记忆）");
    expect(resolveOverviewChapterStatus({ sourceChapter: 4, status: "stale" })).toBe("已改稿（正文已保存，记忆需更新）");
  });

});
