import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 缩略图与选中浮层依赖浏览器布局/tippy，jsdom 跑不起来；正文仍用真实 TipTap。
vi.mock("./resource-viewers/EditorMinimap", () => ({ EditorMinimap: () => null }));
vi.mock("@tiptap/react", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tiptap/react")>(),
  BubbleMenu: () => null,
}));

vi.mock("./NarrativeMemoryPanel", () => ({
  NarrativeMemoryPanel: ({
    bookId,
    onOpenDevelopmentTimeline,
    onOpenChapter,
  }: {
    bookId?: string;
    onOpenDevelopmentTimeline?: () => void;
    onOpenChapter?: (chapterNumber: number) => void;
  }) => (
    <div>
      <button type="button" data-testid="mock-narrative-memory-panel" onClick={() => onOpenDevelopmentTimeline?.()}>
        {bookId}
      </button>
      <button type="button" data-testid="mock-memory-open-chapter" onClick={() => onOpenChapter?.(7)}>
        打开来源第 7 章
      </button>
    </div>
  ),
}));

vi.mock("./StoryProgressionCanvas", () => ({
  StoryProgressionCanvas: ({
    initialView,
    bookId,
    currentChapter,
    onOpenEntityDetail,
  }: {
    initialView?: string;
    bookId?: string;
    currentChapter?: number;
    onOpenEntityDetail?: (entity: string) => void;
  }) => (
    <button
      type="button"
      data-testid="mock-story-progression"
      onClick={() => onOpenEntityDetail?.("薛行之")}
    >
      {`${initialView}:${bookId}:${currentChapter ?? ""}`}
    </button>
  ),
}));

vi.mock("./WorkflowTimelinePanel", () => ({
  WorkflowTimelinePanel: ({ bookId, currentChapter, narratorId }: { bookId: string; currentChapter?: number; narratorId?: string }) => (
    <div data-testid="mock-workflow" data-book={bookId} data-chapter={String(currentChapter ?? "")} data-narrator={narratorId ?? ""} />
  ),
}));

const settlementProbe = vi.hoisted(() => ({ props: [] as Array<{ onAskResettle?: () => void }> }));
vi.mock("./ChapterSettlementBanner", () => ({
  ChapterSettlementBanner: (props: { onAskResettle?: () => void }) => {
    settlementProbe.props.push(props);
    return null;
  },
}));

// 上下文导轨与伴随大纲板分别覆盖在各自测试文件里，本文件的用例不依赖真实网络。
vi.mock("./ChapterContextRail", () => ({
  ChapterContextRail: () => <div data-testid="mock-context-rail">资料栏</div>,
}));
vi.mock("./ChapterOutlineBoard", () => ({
  ChapterOutlineBoard: () => <div data-testid="mock-outline-board">大纲板</div>,
}));
vi.mock("./ChapterMemoryDiffBoard", () => ({
  ChapterMemoryDiffBoard: () => <div data-testid="mock-memory-diff">记忆改动</div>,
}));
vi.mock("./ChapterQualityRail", () => ({
  ChapterQualityRail: () => <div data-testid="mock-quality-rail">本章质检</div>,
}));

import { WorkbenchCanvas } from "./WorkbenchCanvas";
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

describe("WorkbenchCanvas 本章上下文栏", () => {
  beforeEach(() => {
    const map = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value); },
      removeItem: (key: string) => { map.delete(key); },
      clear: () => map.clear(),
    });
  });
  const chapterNode = () => node({ metadata: { isChapter: true, chapterNumber: 1 } });

  it("栏宽可拖动、按书记住，收起后重新打开章节仍是收起", async () => {
    const { unmount } = render(<WorkbenchCanvas node={chapterNode()} bookId="book-rail" onSave={vi.fn()} />);
    const rail = await screen.findByTestId("chapter-context-rail-pane");
    expect(rail.style.width).toBe("280px");

    const handle = screen.getByRole("separator", { name: "调整本章上下文宽度" });
    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 440, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: 440, pointerId: 1 });
    // 往左拖 60px，栏变宽 60px
    expect(rail.style.width).toBe("340px");

    fireEvent.click(screen.getByTestId("chapter-context-collapse"));
    expect(screen.getByTestId("chapter-context-expand")).toBeTruthy();
    unmount();

    render(<WorkbenchCanvas node={chapterNode()} bookId="book-rail" onSave={vi.fn()} />);
    expect(await screen.findByTestId("chapter-context-expand")).toBeTruthy();
    fireEvent.click(screen.getByTestId("chapter-context-expand"));
    expect((await screen.findByTestId("chapter-context-rail-pane")).style.width).toBe("340px");
  });

  it("分隔条支持键盘：方向键每次调 16px", async () => {
    render(<WorkbenchCanvas node={chapterNode()} bookId="book-rail-kb" onSave={vi.fn()} />);
    const rail = await screen.findByTestId("chapter-context-rail-pane");
    const handle = screen.getByRole("separator", { name: "调整本章上下文宽度" });
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(rail.style.width).toBe("296px");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(rail.style.width).toBe("264px");
  });

  it("伴随画板支持在大纲与资料、质检与记忆之间切换并记住偏好", async () => {
    render(<WorkbenchCanvas node={chapterNode()} bookId="book-rail" onSave={vi.fn()} />);
    await screen.findByTestId("chapter-context-rail-pane");
    expect(screen.getByTestId("mock-outline-board")).toBeTruthy();
    expect(screen.getByTestId("mock-context-rail")).toBeTruthy();
    fireEvent.click(screen.getByTestId("companion-tab-quality"));
    expect(localStorage.getItem("novelfork:chapter-companion-tab")).toBe("quality");
  });
});

describe("WorkbenchCanvas", () => {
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

  it("章节头部常驻展示蓝图状态与正文/目标字数", () => {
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
    expect(within(status).getByText("蓝图：")).toBeTruthy();
    expect(within(status).getByText("未生成")).toBeTruthy();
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

  it("章后事实中央面板渲染，轻量跳转经 onOpenResourceNode 打开发展历程画布", async () => {
    const onOpenResourceNode = vi.fn();
    render(
      <WorkbenchCanvas
        node={node({
          id: "memory-center:book-1",
          kind: "file",
          title: "章后事实",
          content: undefined,
          metadata: { isMemoryCenter: true, bookId: "book-1" },
          capabilities: { open: true, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
        })}
        bookId="book-1"
        onSave={vi.fn()}
        onOpenResourceNode={onOpenResourceNode}
      />,
    );

    const panel = await screen.findByTestId("mock-narrative-memory-panel");
    expect(panel.textContent).toBe("book-1");
    fireEvent.click(panel);
    expect(onOpenResourceNode).toHaveBeenCalledTimes(1);
    const opened = onOpenResourceNode.mock.calls[0]![0] as WorkbenchResourceNode;
    // 跳转目标是发展历程权威入口（故事画布 + timeline 视图）
    expect(opened.id).toBe("story-progression:book-1");
    expect(opened.metadata?.preferredView).toBe("timeline");
  });

  it("工作流中央标签渲染原「执行」页面板，透传书、当前章与叙述者会话", async () => {
    render(
      <WorkbenchCanvas
        node={node({
          id: "workflow:book-1",
          kind: "file",
          title: "工作流",
          content: undefined,
          metadata: { isWorkflowRun: true, bookId: "book-1" },
          capabilities: { open: true, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
        })}
        nodes={[node({ id: "chapter:12", metadata: { chapterNumber: 12 } })]}
        bookId="book-1"
        narratorId="narrator-7"
        onSave={vi.fn()}
      />,
    );

    const panel = await screen.findByTestId("mock-workflow");
    expect(panel.getAttribute("data-book")).toBe("book-1");
    expect(panel.getAttribute("data-chapter")).toBe("12");
    expect(panel.getAttribute("data-narrator")).toBe("narrator-7");
    // 不落到通用编辑器
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
  });

  it("章后事实面板把来源章回跳接到 onJumpToChapter", async () => {
    const onJumpToChapter = vi.fn();
    render(
      <WorkbenchCanvas
        node={node({
          id: "memory-center:book-1",
          kind: "file",
          title: "章后事实",
          content: undefined,
          metadata: { isMemoryCenter: true, bookId: "book-1" },
          capabilities: { open: true, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
        })}
        bookId="book-1"
        onSave={vi.fn()}
        onJumpToChapter={onJumpToChapter}
      />,
    );

    fireEvent.click(await screen.findByTestId("mock-memory-open-chapter"));
    expect(onJumpToChapter).toHaveBeenCalledWith(7);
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

  it("故事画布节点渲染为统一大屏工作台，透传视图/书籍/章节上下文与实体详情回调", async () => {
    const onOpenEntityDetail = vi.fn();
    render(
      <WorkbenchCanvas
        bookId="book-1"
        node={node({
          id: "story-progression:book-1",
          kind: "story-progression",
          title: "故事画布",
          capabilities: { open: true, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
          metadata: { isStoryProgression: true, bookId: "book-1", preferredView: "evolution" },
        })}
        nodes={[node({ id: "chapter:2", kind: "chapter", title: "第 2 章", content: "", metadata: { isChapter: true, chapterNumber: 2 } })]}
        onSave={vi.fn()}
        onOpenEntityDetail={onOpenEntityDetail}
      />,
    );

    const canvas = await screen.findByTestId("mock-story-progression");
    // initialView=evolution + 当前章节锚点（resolveCurrentChapter → 2）透传
    expect(canvas.textContent).toBe("evolution:book-1:2");

    // 节点点击 → 实体详情抽屉协同（Phase 2）
    fireEvent.click(canvas);
    expect(onOpenEntityDetail).toHaveBeenCalledWith("薛行之");
  });

  it("生成蓝图失败或这次没生成蓝图都在界面亮出，不静默", async () => {
    let failOnce = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/scene-spec")) {
        if (failOnce) throw new Error("网络中断");
        return new Response(JSON.stringify({ data: {} }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    }));

    render(
      <WorkbenchCanvas
        node={node({ metadata: { isChapter: true, chapterNumber: 3 }, content: "初始正文" })}
        bookId="book-1"
        onSave={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "生成章节蓝图" }));
    expect((await screen.findByTestId("blueprint-error")).textContent).toContain("这次没生成蓝图");

    failOnce = true;
    fireEvent.click(screen.getByRole("button", { name: "生成章节蓝图" }));
    await waitFor(() => expect(screen.getByTestId("blueprint-error").textContent).toContain("生成蓝图失败"));
    expect(screen.getByTestId("blueprint-error").textContent).toContain("网络中断");
  });

  it("改章横幅的重结算通道只在与叙述者相连时才提供", async () => {
    settlementProbe.props.length = 0;
    const props = {
      node: node({ metadata: { isChapter: true, chapterNumber: 3 }, content: "初始正文" }),
      bookId: "book-1",
      onSave: vi.fn(),
    };
    const { rerender } = render(<WorkbenchCanvas {...props} />);
    editTiptap("章节正文", "修改过的正文");
    await waitFor(() => expect(settlementProbe.props.length).toBeGreaterThan(0));
    // 没有 onSendToNarrator：不传 onAskResettle，由横幅自己呈现禁用态
    expect(settlementProbe.props.at(-1)!.onAskResettle).toBeUndefined();

    rerender(<WorkbenchCanvas {...props} onSendToNarrator={vi.fn()} />);
    await waitFor(() => expect(settlementProbe.props.at(-1)?.onAskResettle).toBeTypeOf("function"));
  });

  it("码字工具条支持零 Token 词频与穿帮词透镜，点击胶囊可打开替换定位", async () => {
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

  it("地点条目默认打开统一设定详情页，点击「在世界地图定位」触发视觉锚点回调", async () => {
    const onLocateEntryOnWorldMap = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ groups: [], events: [], counterparts: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })));

    render(
      <WorkbenchCanvas
        node={node({
          id: "jingwei-entry:loc-1",
          kind: "jingwei-entry",
          title: "苍山剑阁",
          content: "剑修古地",
          metadata: { entryId: "loc-1", category: "locations" },
        })}
        bookId="book-1"
        onSave={vi.fn()}
        jingweiActions={{ onSave: vi.fn().mockResolvedValue(undefined) }}
        onLocateEntryOnWorldMap={onLocateEntryOnWorldMap}
      />,
    );

    const locateBtn = await screen.findByRole("button", { name: /在世界地图定位/ });
    fireEvent.click(locateBtn);
    expect(onLocateEntryOnWorldMap).toHaveBeenCalledWith("loc-1");
  });
});
