import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createRuntimeProductClient, type RuntimeNarratorSummary, type RuntimeWorkspaceResource } from "./product-contract";
import type { LiveChapterStreamState } from "./use-chapter-live-stream";
import type { WorkbenchResourceNode } from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench";

const mocks = vi.hoisted(() => ({
  addListener: vi.fn((_options: unknown, _receive: (frame: unknown) => void) => ({ _id: 1 })),
  removeListener: vi.fn(),
  mountProps: [] as Array<{ bookId: string; narrator: RuntimeNarratorSummary; hideDockTabs?: boolean; onOpenArtifact?: (artifact: { kind: string; id: string; [key: string]: unknown }) => void }>,
  workbenchProps: [] as Array<{
    bookId?: string;
    draftOwnerId?: string;
    chapterCursor?: { epoch: string; revision: number; workspaceStamp: string };
    onResourceCreated?: () => Promise<void>;
    onGuideComplete?: () => void;
    nodes: WorkbenchResourceNode[];
    selectedNode?: WorkbenchResourceNode | null;
    openRequest?: { bookId: string; node: WorkbenchResourceNode; seq: number } | null;
    liveChapterStream?: LiveChapterStreamState | null;
    focusRequest?: { bookId: string; tab: string; seq: number } | null;
    chatNoticeSlot?: ReactNode;
    chatSlot?: ReactNode;
    onSwitchSession?: (id: string) => void;
    activeZone?: string;
    projectSettingsSlot?: ReactNode;
    bookSessions?: readonly { id: string; title: string; updatedAt?: string }[];
    activeSessionId?: string | null;
    onCreateSession?: () => void;
    onSendToNarrator?: (message: string) => Promise<void> | void;
    onPrefillNarrator?: (text: string) => void;
    runtimeFetch?: (input: string, init?: RequestInit) => Promise<unknown>;
    onSave?: (node: WorkbenchResourceNode, content: string) => Promise<void>;
    selectionCandidate?: { requestId: string; chapterNumber: number } | null;
    onDismissSelectionCandidate?: () => void;
  }>,
}));

const append = vi.hoisted(() => vi.fn());
vi.mock("@vivy1024/narrafork-runtime-bridge/frontend/composer-append", () => ({ requestComposerAppend: append }));

vi.mock("@vivy1024/narrafork-runtime-bridge/frontend/narrator-ws", () => ({
  narratorWSManager: { addListener: mocks.addListener, removeListener: mocks.removeListener },
}));

vi.mock("./RuntimeProjectSettingsMount", () => ({
  RuntimeProjectSettingsMount: ({ projectId }: { projectId: string }) => (
    <div data-testid="runtime-project-settings-mount" data-runtime-project-id={projectId} />
  ),
}));

vi.mock("./RuntimeNarratorPanelMount", () => ({
  RuntimeNarratorPanelMount: (props: (typeof mocks.mountProps)[number]) => {
    mocks.mountProps.push(props);
    return <div data-testid="runtime-narrator-panel-mount-mock" />;
  },
}));

vi.mock("@vivy1024/novelfork-novel-plugin/pages/writing-workbench/ide", async () => ({
  // 页签模型是纯函数，用真实实现
  parseStorylineViewArtifact: (await import("@vivy1024/novelfork-novel-plugin/pages/writing-workbench/sidebar-tabs-model")).parseStorylineViewArtifact,
  IdeWorkbench: (props: (typeof mocks.workbenchProps)[number]) => {
    mocks.workbenchProps.push(props);
    const [sendError, setSendError] = useState<string | null>(null);
    return (
      <div data-testid="ide-workbench-mock">
        <button type="button" aria-label="创建书籍会话" onClick={() => props.onCreateSession?.()} />
        <button type="button" aria-label="发送给叙述者" onClick={async () => {
          setSendError(null);
          try { await props.onSendToNarrator?.("梳理主线"); }
          catch (error) { setSendError(error instanceof Error ? error.message : String(error)); }
        }} />
        {sendError ? <span data-testid="mock-send-error" role="alert">{sendError}</span> : null}
        {props.chatNoticeSlot}
        {props.chatSlot}
        {props.activeZone === "settings" ? props.projectSettingsSlot : null}
      </div>
    );
  },
}));

import { artifactResourceId, findWorkbenchNode, mapRuntimeWorkspaceToWorkbenchNodes, parseSelectionCandidate, RuntimeWritingWorkbenchRoute } from "./RuntimeWritingWorkbenchRoute";

const narrator: RuntimeNarratorSummary = {
  id: "narrator-1",
  bookId: "book-1",
  title: "写作叙述者",
  status: "idle",
  capabilities: { read: true, send: true, interrupt: true },
};

const historyNarrator: RuntimeNarratorSummary = {
  ...narrator,
  id: "narrator-history",
  title: "历史会话",
};

async function liveReceiver() {
  await waitFor(() => expect(mocks.addListener).toHaveBeenCalled());
  return mocks.addListener.mock.calls[0]![1];
}

afterEach(() => {
  cleanup();
  mocks.mountProps.length = 0;
  mocks.workbenchProps.length = 0;
  vi.clearAllMocks();
});

describe("RuntimeWritingWorkbenchRoute", () => {
  it("仅向本书当前会话追加草稿，长引文按行拆分，不请求发送接口", async () => {
    const client = {
      getWorkspace: vi.fn(async () => ({ book: { id: narrator.bookId, title: "测试书" }, resources: [] })),
      listNarrators: vi.fn(async () => [narrator]),
    };
    render(<RuntimeWritingWorkbenchRoute bookId="book-1" client={client as never}
      onCanvasContextChange={vi.fn()} onNavigateToConversation={vi.fn()} />);
    await screen.findByTestId("runtime-narrator-panel-mount-mock");
    const prefill = mocks.workbenchProps.at(-1)!.onPrefillNarrator!;
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const excerpt = "引文".repeat(1900);
      const end = "结尾".repeat(300);
      act(() => prefill(`${excerpt}\n${end}`));
      expect(append.mock.calls).toEqual([[narrator.id, excerpt], [narrator.id, end]]);
      act(() => prefill("字".repeat(16001)));
      expect(screen.getByTestId("workbench-open-notice").textContent).toContain("未填入对话");
      expect(append).toHaveBeenCalledTimes(2);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
  it("项目设置只用已校验的当前书绑定，切书立即卸载，未绑定或错书不猜项目", async () => {
    const workspace = (id: string, runtimeProjectId: string | null) => ({
      book: { id, title: "测试书", runtimeProjectId }, resources: [],
    });
    let resolveLate!: (value: ReturnType<typeof workspace>) => void;
    const late = new Promise<ReturnType<typeof workspace>>((resolve) => { resolveLate = resolve; });
    const client = {
      getWorkspace: vi.fn()
        .mockResolvedValueOnce(workspace("book-1", "trusted-a"))
        .mockReturnValueOnce(late)
        .mockResolvedValueOnce(workspace("book-3", "trusted-c"))
        .mockResolvedValueOnce(workspace("book-4", null))
        .mockResolvedValueOnce(workspace("book-1", "trusted-a")),
      listNarrators: vi.fn(async () => []),
    };
    const route = (bookId: string) => (
      <RuntimeWritingWorkbenchRoute bookId={bookId} activeZone="settings" client={client as never}
        onCanvasContextChange={vi.fn()} onNavigateToConversation={vi.fn()} />
    );
    const project = () => screen.queryByTestId("runtime-project-settings-mount");
    const view = render(route("book-1"));
    await waitFor(() => expect(project()?.getAttribute("data-runtime-project-id")).toBe("trusted-a"));
    view.rerender(route("book-2"));
    expect(project()).toBeNull();
    await waitFor(() => expect(client.getWorkspace).toHaveBeenCalledTimes(2));
    view.rerender(route("book-3"));
    await waitFor(() => expect(project()?.getAttribute("data-runtime-project-id")).toBe("trusted-c"));
    await act(async () => resolveLate(workspace("book-2", "trusted-b")));
    expect(project()?.getAttribute("data-runtime-project-id")).toBe("trusted-c");
    view.rerender(route("book-4"));
    await screen.findByText(/尚未绑定运行环境/);
    expect(project()).toBeNull();
    view.rerender(route("book-5"));
    await screen.findByText(/工作台与当前书籍不匹配/);
    expect(project()).toBeNull();
  });

  it("Write 提前打开虚拟章节，只在静默刷新后切换到正式正文", async () => {
    const book = { id: "book-1", title: "测试书", capabilities: { read: true } };
    const client = {
      getWorkspace: vi.fn(async () => ({ book, resources: [] as RuntimeWorkspaceResource[], capabilities: { read: true } })),
      listNarrators: vi.fn(async () => [{ ...narrator, cwd: "D:/books/book-1" }]),
    };
    const onZoneChange = vi.fn();
    render(<RuntimeWritingWorkbenchRoute bookId={book.id} activeZone="outline" onZoneChange={onZoneChange}
      onCanvasContextChange={vi.fn()} onNavigateToConversation={vi.fn()} client={client as never} />);
    await screen.findByTestId("ide-workbench-mock");
    const receive = await liveReceiver();
    const start = { type: "tool_use_chunk", narratorId: narrator.id, toolUseId: "write-12", toolName: "Write" };
    const path = "chapters/卷一/0012_初雪.md";
    act(() => receive({ ...start, extractedFilePath: `D:/books/book-1/${path}` }));
    const opened = mocks.workbenchProps.at(-1)!;
    expect(opened.openRequest?.node).toMatchObject({ id: "chapter:12", title: "初雪", path, metadata: { livePreview: true, liveStreaming: true } });
    expect(onZoneChange).toHaveBeenCalledExactlyOnceWith("write");
    act(() => receive({ ...start, streamingField: { name: "content", delta: "雪落无声" } }));
    expect(mocks.workbenchProps.at(-1)?.openRequest).toBe(opened.openRequest);
    expect(mocks.workbenchProps.at(-1)?.liveChapterStream?.content).toBe("雪落无声");

    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    client.getWorkspace.mockImplementationOnce(async () => {
      await pending;
      return { book, capabilities: { read: true }, resources: [{ id: "chapter:12", kind: "chapter", title: "初雪", path,
        content: "落盘正文", capabilities: { read: true, update: true } }] };
    });
    act(() => receive({ ...start, type: "tool_completed" }));
    expect(mocks.workbenchProps.at(-1)?.liveChapterStream).toMatchObject({ status: "completing" });
    expect(await screen.findByTestId("ide-workbench-mock")).toBeTruthy();
    await act(async () => { finish(); });
    const refreshed = mocks.workbenchProps.at(-1)!;
    expect(refreshed.liveChapterStream).toBeNull();
    expect(findWorkbenchNode(refreshed.nodes, "chapter:12")).toMatchObject({ content: "落盘正文", capabilities: { edit: true } });
    expect(findWorkbenchNode(refreshed.nodes, "chapter:12")?.metadata?.liveStreaming).toBeUndefined();
    expect(client.getWorkspace).toHaveBeenCalledTimes(2);
  });

  it("Edit 提示精修并选中已有章，不把替换片段注入正文；reset 后刷新", async () => {
    const book = { id: "book-1", title: "测试书", capabilities: { read: true } };
    const path = "chapters/0007_归来.md";
    const chapter = { id: "chapter:7", kind: "chapter" as const, title: "归来", content: "原正文", path, capabilities: { read: true, update: true } };
    const client = {
      getWorkspace: vi.fn(async () => ({ book, resources: [chapter], capabilities: { read: true } })),
      listNarrators: vi.fn(async () => [narrator]),
    };
    render(<RuntimeWritingWorkbenchRoute bookId={book.id} onCanvasContextChange={vi.fn()} onNavigateToConversation={vi.fn()} client={client as never} />);
    await screen.findByTestId("ide-workbench-mock");
    const receive = await liveReceiver();
    act(() => receive({ type: "tool_use_chunk", narratorId: narrator.id, toolUseId: "edit-7", toolName: "Edit", extractedFilePath: path,
      streamingField: { name: "new_string", delta: "替换片段" } }));
    const editing = mocks.workbenchProps.at(-1)!;
    expect(editing.openRequest?.node).toMatchObject({ id: "chapter:7", content: "原正文", metadata: { liveStreaming: true } });
    expect(editing.liveChapterStream).toMatchObject({ toolName: "Edit", content: "" });
    client.getWorkspace.mockResolvedValueOnce({ book, resources: [{ ...chapter, content: "精修后正文" }], capabilities: { read: true } });
    await act(async () => receive({ type: "streaming_reset", narratorId: narrator.id }));
    const refreshed = mocks.workbenchProps.at(-1)!;
    expect(refreshed.liveChapterStream).toBeNull();
    expect(findWorkbenchNode(refreshed.nodes, chapter.id)?.content).toBe("精修后正文");
    expect(client.getWorkspace).toHaveBeenCalledTimes(2);
  });

  it("文件树章节按真实路径映射到正式资源 ID，保存不使用 UI ID 或猜测章号", async () => {
    const resource = { id: "chapter:7", kind: "chapter", title: "归来", content: "原正文", path: "chapters/卷01/自定义文件.md",
      capabilities: { read: true, update: true } };
    const client = {
      getWorkspace: vi.fn(async () => ({ book: { id: "book-1", title: "测试书", capabilities: { read: true } }, resources: [resource], capabilities: { read: true, update: true } })),
      listNarrators: vi.fn(async () => []),
      saveWorkspaceResource: vi.fn(async (_book: string, _id: string, content: string) => ({
        resource: { ...resource, content, metadata: { chapterContentHash: "next-hash" } },
      })),
    };
    render(<RuntimeWritingWorkbenchRoute bookId="book-1" onCanvasContextChange={vi.fn()} onNavigateToConversation={vi.fn()} client={client as never} />);
    await screen.findByTestId("ide-workbench-mock");
    const fileNode: WorkbenchResourceNode = { id: `file:${resource.path}`, kind: "chapter", title: "自定义文件.md", path: resource.path,
      metadata: { isFile: true, isChapter: true, filePath: resource.path, chapterNumber: 999, manuscriptId: null },
      capabilities: { open: true, edit: true, readonly: false, unsupported: false, delete: true, apply: false } };
    const save = mocks.workbenchProps.at(-1)!.onSave!;
    await expect(save(fileNode, "缺少基准")).rejects.toThrow("缺少章节的编辑版本");
    await act(async () => {
      expect(await save(fileNode, "新正文", { expectedHash: "opened-file-hash" })).toEqual({ contentHash: "next-hash" });
    });
    expect(client.saveWorkspaceResource).toHaveBeenCalledWith("book-1", "chapter:7", "新正文", expect.objectContaining({ signal: expect.any(AbortSignal), expectedHash: "opened-file-hash", expectedManuscriptId: null }));
    await expect(mocks.workbenchProps.at(-1)!.onSave!({ ...fileNode, path: "chapters/未知.md", metadata: { filePath: "chapters/未知.md", isChapter: true } }, "不会误写")).rejects.toThrow("尚未关联");
    expect(client.saveWorkspaceResource).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["第4章 不盖章的天明", "第4章 不盖章的天明"],
    ["第 4 章 不盖章的天明", "第4章 不盖章的天明"],
    ["第4章", "第4章"],
    ["不盖章的天明", "第4章 不盖章的天明"],
    ["第5章的秘密", "第4章 第5章的秘密"],
  ])("目录标题仅去除同一章号的重复前缀：%s", (title, expected) => {
    const nodes = mapRuntimeWorkspaceToWorkbenchNodes("book-1", [{
      id: "chapter:4", kind: "chapter", title, content: "正文",
      path: "chapters/0004_天明.md", capabilities: { read: true, update: true },
    }]);
    expect(nodes[0]?.children?.[0]?.title).toBe(expected);
  });

  it("maps Runtime resources and keeps non-chapter references readable but read-only", () => {
    const nodes = mapRuntimeWorkspaceToWorkbenchNodes("book-1", [
      {
        id: "chapter:1",
        kind: "chapter",
        title: "第一章",
        content: "正文",
        path: "chapters/卷01/0001_first.md",
        capabilities: { read: true, update: true },
      },
      {
        id: "book.json",
        kind: "book-config",
        title: "book.json",
        content: "{}",
        path: "book.json",
        capabilities: { read: true, update: false },
      },
    ]);

    const chapters = nodes.find((node) => node.metadata?.filePath === "chapters");
    const volume = chapters?.children?.find((node) => node.metadata?.filePath === "chapters/卷01");
    const bookConfig = nodes.find((node) => node.id === "book.json");
    expect(chapters).toMatchObject({ kind: "group" });
    expect(volume).toMatchObject({ kind: "group", children: [{ id: "chapter:1", kind: "chapter" }] });
    expect(volume?.children?.[0]?.capabilities).toMatchObject({ open: true, edit: true, readonly: false, delete: false });
    expect(bookConfig).toMatchObject({ id: "book.json", kind: "story" });
    expect(bookConfig?.capabilities).toMatchObject({ open: true, edit: false, readonly: true, unsupported: false, delete: false });
  });

  it("把服务端书籍平台、目标字数与语言透传到工作台根节点", () => {
    const nodes = mapRuntimeWorkspaceToWorkbenchNodes("book-1", [], {
      id: "book-1",
      title: "英文测试作品",
      platform: "tomato",
      chapterWordCount: 2400,
      language: "en",
      capabilities: { read: true },
    });

    expect(nodes[0]?.metadata?.book).toEqual({
      id: "book-1",
      title: "英文测试作品",
      platform: "tomato",
      chapterWordCount: 2400,
      language: "en",
    });
  });

  it("工作台复用同一原生面板，且不重复显示 Dock 标签", async () => {
    const client = {
      getWorkspace: vi.fn(async () => ({
        book: { id: "book-1", title: "测试作品", capabilities: { read: true } },
        resources: [],
        capabilities: { read: true, create: true, update: true },
      })),
      listNarrators: vi.fn(async () => [narrator]),
    };

    render(
      <RuntimeWritingWorkbenchRoute
        bookId="book-1"
        onCanvasContextChange={vi.fn()}
        onNavigateToConversation={vi.fn()}
        client={client as never}
      />,
    );

    await screen.findByTestId("runtime-narrator-panel-mount-mock");
    expect(mocks.mountProps.at(-1)).toEqual({
      bookId: "book-1",
      narrator,
      hideDockTabs: true,
      onOpenArtifact: expect.any(Function),
      // 叙述者面板里点开的章节交给写作台打开。
      onOpenChapter: expect.any(Function),
      // 画布焦点胶囊：面板实时拿到作者当前画布焦点与暂停状态。
      activeFocus: null,
      focusPaused: false,
      onToggleFocusPaused: expect.any(Function),
    });
    expect(mocks.workbenchProps.at(-1)?.bookId).toBe("book-1");
    expect(mocks.workbenchProps.at(-1)?.nodes).toEqual([
      expect.objectContaining({ id: "book:book-1", title: "测试作品" }),
    ]);
  });

  it("父组件重渲染时保持 runtimeFetch 引用稳定，避免工作台加载 effect 循环请求", async () => {
    const client = {
      getWorkspace: vi.fn(async () => ({
        book: { id: "book-1", title: "测试作品", capabilities: { read: true } },
        resources: [],
        capabilities: { read: true, create: true, update: true },
      })),
      listNarrators: vi.fn(async () => [narrator]),
    };
    const firstCanvasHandler = vi.fn();
    const { rerender } = render(
      <RuntimeWritingWorkbenchRoute
        bookId="book-1"
        onCanvasContextChange={firstCanvasHandler}
        onNavigateToConversation={vi.fn()}
        client={client as never}
      />,
    );

    await screen.findByTestId("ide-workbench-mock");
    const firstRuntimeFetch = mocks.workbenchProps.at(-1)?.runtimeFetch;
    expect(firstRuntimeFetch).toBeTypeOf("function");

    rerender(
      <RuntimeWritingWorkbenchRoute
        bookId="book-1"
        onCanvasContextChange={vi.fn()}
        onNavigateToConversation={vi.fn()}
        client={client as never}
      />,
    );

    await waitFor(() => expect(mocks.workbenchProps.at(-1)?.runtimeFetch).toBe(firstRuntimeFetch));
  });

  it("切书时中止旧请求，旧书响应不能覆盖新书", async () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((resolvePromise) => {
        resolve = resolvePromise;
      });
      return { promise, resolve };
    };
    const oldWorkspace = deferred({
      book: { id: "book-1", title: "旧书", capabilities: { read: true } },
      resources: [],
      capabilities: { read: true, create: true, update: true },
    });
    const newWorkspace = deferred({
      book: { id: "book-2", title: "新书", capabilities: { read: true } },
      resources: [],
      capabilities: { read: true, create: true, update: true },
    });
    const oldNarrators = deferred([narrator]);
    const newNarrator: RuntimeNarratorSummary = {
      ...narrator,
      id: "narrator-2",
      bookId: "book-2",
      title: "新书叙述者",
    };
    const newNarrators = deferred([newNarrator]);
    const client = {
      getWorkspace: vi.fn((id: string) => id === "book-1" ? oldWorkspace.promise : newWorkspace.promise),
      listNarrators: vi.fn((id: string) => id === "book-1" ? oldNarrators.promise : newNarrators.promise),
    };
    const { rerender } = render(
      <RuntimeWritingWorkbenchRoute
        bookId="book-1"
        onCanvasContextChange={vi.fn()}
        onNavigateToConversation={vi.fn()}
        client={client as never}
      />,
    );

    await waitFor(() => {
      expect(client.getWorkspace).toHaveBeenCalledWith(
        "book-1",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
    rerender(
      <RuntimeWritingWorkbenchRoute
        bookId="book-2"
        onCanvasContextChange={vi.fn()}
        onNavigateToConversation={vi.fn()}
        client={client as never}
      />,
    );
    await waitFor(() => {
      expect(client.getWorkspace).toHaveBeenCalledWith(
        "book-2",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    const oldWorkspaceSignal = (client.getWorkspace.mock.calls[0]?.[1] as { signal: AbortSignal }).signal;
    const newWorkspaceSignal = (client.getWorkspace.mock.calls[1]?.[1] as { signal: AbortSignal }).signal;
    expect(oldWorkspaceSignal.aborted).toBe(true);
    expect(newWorkspaceSignal.aborted).toBe(false);

    oldWorkspace.resolve({
      book: { id: "book-1", title: "旧书响应", capabilities: { read: true } },
      resources: [],
      capabilities: { read: true, create: true, update: true },
    });
    oldNarrators.resolve([narrator]);
    newWorkspace.resolve({
      book: { id: "book-2", title: "新书响应", capabilities: { read: true } },
      resources: [],
      capabilities: { read: true, create: true, update: true },
    });
    newNarrators.resolve([newNarrator]);

    await waitFor(() => {
      expect(mocks.workbenchProps.at(-1)?.bookId).toBe("book-2");
      expect(mocks.workbenchProps.at(-1)?.nodes).toEqual([
        expect.objectContaining({ id: "book:book-2", title: "新书响应" }),
      ]);
    });
    expect(mocks.workbenchProps.at(-1)?.nodes).not.toEqual([
      expect.objectContaining({ id: "book:book-1" }),
    ]);
  });

  it("切书时旧建会话响应不能写入新书状态", async () => {
    let resolveCreated!: (value: RuntimeNarratorSummary) => void;
    const createdPromise = new Promise<RuntimeNarratorSummary>((resolve) => {
      resolveCreated = resolve;
    });
    const client = {
      getWorkspace: vi.fn(async (id: string) => ({
        book: { id, title: id === "book-1" ? "旧书" : "新书", capabilities: { read: true } },
        resources: [],
        capabilities: { read: true, create: true, update: true },
      })),
      listNarrators: vi.fn(async (id: string) => id === "book-1" ? [narrator] : []),
      createNarrator: vi.fn(() => createdPromise),
    };
    const { rerender } = render(
      <RuntimeWritingWorkbenchRoute
        bookId="book-1"
        onCanvasContextChange={vi.fn()}
        onNavigateToConversation={vi.fn()}
        client={client as never}
      />,
    );
    await screen.findByTestId("runtime-narrator-panel-mount-mock");
    fireEvent.click(screen.getByRole("button", { name: "创建书籍会话" }));
    await waitFor(() => expect(client.createNarrator).toHaveBeenCalledWith(
      "book-1",
      { title: "新建对话" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    ));

    rerender(
      <RuntimeWritingWorkbenchRoute
        bookId="book-2"
        onCanvasContextChange={vi.fn()}
        onNavigateToConversation={vi.fn()}
        client={client as never}
      />,
    );
    await waitFor(() => expect(mocks.workbenchProps.at(-1)?.bookId).toBe("book-2"));
    resolveCreated({ ...narrator, id: "old-book-session", title: "旧书会话" });
    await Promise.resolve();
    expect(mocks.workbenchProps.at(-1)?.bookSessions ?? []).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "old-book-session" })]),
    );
  });

  it("已有书籍会话历史时仍显示全部会话并通过书籍作用域创建新会话", async () => {
    const createdNarrator: RuntimeNarratorSummary = {
      ...narrator,
      id: "narrator-new",
      title: "新建对话",
    };
    const onChanged = vi.fn(async () => undefined);
    const client = {
      getWorkspace: vi.fn(async () => ({
        book: { id: "book-1", title: "测试作品", capabilities: { read: true } },
        resources: [],
        capabilities: { read: true, create: true, update: true },
      })),
      listNarrators: vi.fn(async () => [narrator, historyNarrator]),
      createNarrator: vi.fn(async () => createdNarrator),
    };

    render(
      <RuntimeWritingWorkbenchRoute
        bookId="book-1"
        onCanvasContextChange={vi.fn()}
        onNavigateToConversation={vi.fn()}
        onChanged={onChanged}
        client={client as never}
      />,
    );

    await screen.findByTestId("runtime-narrator-panel-mount-mock");
    expect(mocks.workbenchProps.at(-1)?.bookSessions).toEqual([
      expect.objectContaining({ id: narrator.id, title: narrator.title }),
      expect.objectContaining({ id: historyNarrator.id, title: historyNarrator.title }),
    ]);

    fireEvent.click(screen.getByRole("button", { name: "创建书籍会话" }));
    await waitFor(() => expect(client.createNarrator).toHaveBeenCalledWith(
      "book-1",
      { title: "新建对话" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    ));
    await waitFor(() => expect(mocks.mountProps.at(-1)?.narrator).toEqual(createdNarrator));
    expect(mocks.workbenchProps.at(-1)?.activeSessionId).toBe(createdNarrator.id);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("写章进度事件只静默刷新，不把工作台卸成加载态", async () => {
    const client = {
      getWorkspace: vi.fn(async () => ({
        book: { id: "book-1", title: "测试作品", capabilities: { read: true } },
        resources: [{
          id: "chapter:1",
          kind: "chapter",
          title: "第一章",
          path: "chapters/0001_first.md",
          capabilities: { read: true, update: true },
          metadata: { updatedAt: "t1" },
        }],
        capabilities: { read: true, create: true, update: true },
      })),
      listNarrators: vi.fn(async () => [narrator]),
    };

    render(
      <RuntimeWritingWorkbenchRoute
        bookId="book-1"
        onCanvasContextChange={vi.fn()}
        onNavigateToConversation={vi.fn()}
        client={client as never}
      />,
    );

    await screen.findByTestId("ide-workbench-mock");
    expect(client.getWorkspace).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new CustomEvent("novelfork:writing-progress", { detail: { reason: "pipeline.write", bookId: "book-1" } }));
    await waitFor(() => expect(client.getWorkspace).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId("ide-workbench-mock")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  describe("工作区目录刷新与结果卡「在画布打开」", () => {
    function chapterResource(number: number) {
      return {
        id: `chapter:${number}`,
        kind: "chapter",
        title: `第${number}章`,
        path: `chapters/000${number}_c.md`,
        capabilities: { read: true, update: true },
        metadata: { updatedAt: "t1" },
      };
    }

    function workspaceWith(chapters: number[]) {
      return {
        book: { id: "book-1", title: "测试作品", capabilities: { read: true } },
        resources: chapters.map(chapterResource),
        capabilities: { read: true, create: true, update: true },
      };
    }

    function renderRoute(client: unknown) {
      render(
        <RuntimeWritingWorkbenchRoute
          bookId="book-1"
          onCanvasContextChange={vi.fn()}
          onNavigateToConversation={vi.fn()}
          client={client as never}
        />,
      );
    }

    function pendingWorkspace() {
      let resolve!: (value: ReturnType<typeof workspaceWith>) => void;
      const promise = new Promise<ReturnType<typeof workspaceWith>>((done) => { resolve = done; });
      return { promise, resolve };
    }

    function progress(reason: string, bookId = "book-1", scopes?: string[]) {
      window.dispatchEvent(new CustomEvent("novelfork:writing-progress", { detail: { reason, bookId, scopes } }));
    }

    it("从工作区响应到稿纸保留账号、游标与文件标识，不把目录当作空正文", async () => {
      const chapterCursor = { epoch: "e1", revision: 4, workspaceStamp: "w4" };
      const workspace = {
        ...workspaceWith([]), draftOwnerId: "owner-1", chapterCursor,
        resources: [{ ...chapterResource(1), metadata: { chapterStamp: "s1", chapterNumber: 1 } }],
      };
      const fetchImpl = vi.fn(async (url: RequestInfo | URL) => Response.json(
        String(url).endsWith("/narrators") ? { narrators: [narrator] } : workspace,
      ));
      renderRoute(createRuntimeProductClient({ fetch: { fetchImpl } }));
      await screen.findByTestId("ide-workbench-mock");
      expect(fetchImpl).toHaveBeenCalledWith("/api/books/book-1/workspace?chapters=metadata", expect.anything());
      const workbench = mocks.workbenchProps.at(-1)!;
      expect(workbench).toMatchObject({ draftOwnerId: "owner-1", chapterCursor });
      const chapter = findWorkbenchNode(workbench.nodes, "chapter:1");
      expect(chapter?.metadata).toMatchObject({ chapterStamp: "s1", chapterNumber: 1, filePath: "chapters/0001_c.md" });
      expect(chapter).not.toHaveProperty("content");
      expect(chapter?.metadata).not.toHaveProperty("chapterContentHash");
      expect(chapter?.metadata).not.toHaveProperty("detailSource");
    });

    it("首屏未完成时的多次变更不取消首屏，稿纸先挂载，后台只补取一次目录", async () => {
      const initial = pendingWorkspace();
      const next = pendingWorkspace();
      const client = {
        getWorkspace: vi.fn().mockReturnValueOnce(initial.promise).mockReturnValueOnce(next.promise),
        listNarrators: vi.fn(async () => [narrator]),
      };
      renderRoute(client);
      await waitFor(() => expect(client.getWorkspace).toHaveBeenCalledTimes(1));
      act(() => { progress("chapter-reconcile"); progress("chapter-create"); });
      expect(client.getWorkspace.mock.calls[0]![1].signal.aborted).toBe(false);
      await act(async () => initial.resolve(workspaceWith([1])));
      const editor = screen.getByTestId("ide-workbench-mock");
      expect(screen.queryByRole("status")).toBeNull();
      expect(client.getWorkspace).toHaveBeenCalledTimes(2);
      await act(async () => next.resolve(workspaceWith([1, 2])));
      expect(screen.getByTestId("ide-workbench-mock")).toBe(editor);
      expect(findWorkbenchNode(mocks.workbenchProps.at(-1)!.nodes, "chapter:2")).not.toBeNull();
      expect(client.listNarrators).toHaveBeenCalledTimes(1);
    });

    it("首屏和后台失败均可重试；后台失败、建会话失败不卸载已有稿纸", async () => {
      const client = {
        getWorkspace: vi.fn().mockRejectedValueOnce(new Error("读取超时")).mockResolvedValueOnce(workspaceWith([1]))
          .mockRejectedValueOnce(new Error("暂时离线")).mockResolvedValue(workspaceWith([1, 2])),
        listNarrators: vi.fn(async () => [narrator]),
        createNarrator: vi.fn().mockRejectedValue(new Error("会话不可用")),
      };
      renderRoute(client);
      expect((await screen.findByRole("alert")).textContent).toContain("读取超时");
      expect(screen.queryByRole("status")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "重试" }));
      const editor = await screen.findByTestId("ide-workbench-mock");
      await act(async () => mocks.workbenchProps.at(-1)!.onGuideComplete!());
      expect(screen.getByRole("alert").textContent).toContain("暂时离线");
      expect(screen.getByTestId("ide-workbench-mock")).toBe(editor);
      fireEvent.click(screen.getByRole("button", { name: "重试" }));
      await waitFor(() => expect(findWorkbenchNode(mocks.workbenchProps.at(-1)!.nodes, "chapter:2")).not.toBeNull());
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "创建书籍会话" }));
      expect((await screen.findByRole("alert")).textContent).toContain("会话不可用");
      expect(screen.getByTestId("ide-workbench-mock")).toBe(editor);
      expect(client.listNarrators).toHaveBeenCalledTimes(2);
    });

    it("静置不轮询整书；保存、结果卡挂载、其他书和非目录域不重拉；创建及对账合并同批更新", async () => {
      const client = { getWorkspace: vi.fn(async () => workspaceWith([1])), listNarrators: vi.fn(async () => [narrator]) };
      vi.useFakeTimers();
      try {
        await act(async () => renderRoute(client));
        await act(async () => {
          progress("chapter-save");
          progress("chapter.commit");
          progress("chapter-reconcile", "other-book");
          progress("undo-write", "book-1", ["memory", "jingwei"]);
          await vi.advanceTimersByTimeAsync(15_000);
        });
        expect(client.getWorkspace).toHaveBeenCalledTimes(1);
        await act(async () => {
          const created = mocks.workbenchProps.at(-1)!.onResourceCreated!();
          progress("chapter-create");
          await created;
        });
        expect(client.getWorkspace).toHaveBeenCalledTimes(2);
        await act(async () => { progress("chapter-reconcile"); progress("book-settings"); });
        expect(client.getWorkspace).toHaveBeenCalledTimes(3);
        expect(client.listNarrators).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("领域工具按域通知，不监听自身广播重拉；同一工具重播与结果卡不多拉一次", async () => {
      const client = { getWorkspace: vi.fn(async () => workspaceWith([1])), listNarrators: vi.fn(async () => [narrator]) };
      renderRoute(client);
      await screen.findByTestId("runtime-narrator-panel-mount-mock");
      const receive = await liveReceiver();
      const completed = (toolName: string) => receive({ type: "tool_completed", narratorId: narrator.id, toolUseId: toolName, toolName });
      const listener = vi.fn();
      window.addEventListener("novelfork:writing-progress", listener);
      try {
        await act(async () => { completed("jingwei_write"); completed("memory_settle"); });
        expect(listener).toHaveBeenCalledTimes(2);
        expect(client.getWorkspace).toHaveBeenCalledTimes(1);
        await act(async () => { completed("chapter_commit"); completed("chapter_commit"); });
        expect(listener).toHaveBeenCalledTimes(3);
        expect(listener.mock.calls[2]![0].detail).toMatchObject({
          bookId: "book-1", reason: "narrator-tool:chapter.commit", scopes: expect.arrayContaining(["chapter", "memory"]),
        });
        await act(async () => progress("chapter.commit"));
        expect(client.getWorkspace).toHaveBeenCalledTimes(2);
        expect(client.listNarrators).toHaveBeenCalledTimes(1);
      } finally {
        window.removeEventListener("novelfork:writing-progress", listener);
      }
    });

    it("在途刷新与新建、打开交错时跳过过时目录，等待合并的最后一次读取再开新章", async () => {
      const old = pendingWorkspace();
      const fresh = pendingWorkspace();
      const client = {
        getWorkspace: vi.fn().mockResolvedValueOnce(workspaceWith([1])).mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise),
        listNarrators: vi.fn(async () => [narrator]),
      };
      renderRoute(client);
      await screen.findByTestId("runtime-narrator-panel-mount-mock");
      await act(async () => progress("chapter-reconcile"));
      expect(client.getWorkspace).toHaveBeenCalledTimes(2);
      let created!: Promise<void>;
      await act(async () => {
        created = mocks.workbenchProps.at(-1)!.onResourceCreated!();
        progress("chapter-create");
        mocks.mountProps.at(-1)!.onOpenArtifact!({ kind: "chapter", id: "chapter:2" });
        old.resolve(workspaceWith([]));
      });
      expect(client.getWorkspace).toHaveBeenCalledTimes(3);
      expect(findWorkbenchNode(mocks.workbenchProps.at(-1)!.nodes, "chapter:1")).not.toBeNull();
      expect(screen.queryByTestId("workbench-open-notice")).toBeNull();
      await act(async () => { fresh.resolve(workspaceWith([1, 2])); await created; });
      expect(mocks.workbenchProps.at(-1)!.openRequest?.node.id).toBe("chapter:2");
      expect(client.getWorkspace).toHaveBeenCalledTimes(3);
    });

    it("等待资源创建回调后立即打开新章，不依赖下一次渲染也不再重拉", async () => {
      const client = {
        getWorkspace: vi.fn().mockResolvedValueOnce(workspaceWith([1])).mockResolvedValue(workspaceWith([1, 2])),
        listNarrators: vi.fn(async () => [narrator]),
      };
      renderRoute(client);
      await screen.findByTestId("runtime-narrator-panel-mount-mock");
      await act(async () => {
        await mocks.workbenchProps.at(-1)!.onResourceCreated!();
        mocks.mountProps.at(-1)!.onOpenArtifact!({ kind: "chapter", id: "chapter:2" });
      });
      expect(mocks.workbenchProps.at(-1)!.openRequest?.node.id).toBe("chapter:2");
      expect(client.getWorkspace).toHaveBeenCalledTimes(2);
    });

    it.each([true, false])("打开章节先复用在途目录，仅缺章时补取（在途已含新章：%s）", async (hasChapter) => {
      const current = pendingWorkspace();
      const client = {
        getWorkspace: vi.fn().mockResolvedValueOnce(workspaceWith([1])).mockReturnValueOnce(current.promise)
          .mockResolvedValue(workspaceWith([1, 2])),
        listNarrators: vi.fn(async () => [narrator]),
      };
      renderRoute(client);
      await screen.findByTestId("runtime-narrator-panel-mount-mock");
      await act(async () => progress("chapter-reconcile"));
      await act(async () => {
        mocks.mountProps.at(-1)!.onOpenArtifact!({ kind: "chapter", id: "chapter:2" });
        current.resolve(workspaceWith(hasChapter ? [1, 2] : [1]));
      });
      expect(mocks.workbenchProps.at(-1)!.openRequest?.node.id).toBe("chapter:2");
      expect(client.getWorkspace).toHaveBeenCalledTimes(hasChapter ? 2 : 3);
    });

    it("切书时不暴露旧稿、账号和游标，旧书排队的刷新失效", async () => {
      const old = pendingWorkspace();
      const next = pendingWorkspace();
      const client = {
        getWorkspace: vi.fn().mockResolvedValueOnce({ ...workspaceWith([1]), draftOwnerId: "old-user",
          chapterCursor: { epoch: "old", revision: 2, workspaceStamp: "old" } })
          .mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise),
        listNarrators: vi.fn(async () => [narrator]),
      };
      const props = { client: client as never, onCanvasContextChange: vi.fn(), onNavigateToConversation: vi.fn() };
      const { rerender } = render(<RuntimeWritingWorkbenchRoute bookId="book-1" {...props} />);
      await screen.findByTestId("ide-workbench-mock");
      await act(async () => progress("chapter-reconcile"));
      act(() => progress("chapter-create"));
      rerender(<RuntimeWritingWorkbenchRoute bookId="book-2" {...props} />);
      expect(screen.queryByTestId("ide-workbench-mock")).toBeNull();
      expect(client.getWorkspace.mock.calls[1]![1].signal.aborted).toBe(true);
      await act(async () => {
        old.resolve(workspaceWith([1, 2]));
        const fresh = workspaceWith([]);
        fresh.book.id = "book-2";
        next.resolve(fresh);
      });
      expect(client.getWorkspace).toHaveBeenCalledTimes(3);
      const latest = mocks.workbenchProps.at(-1)!;
      expect(latest.bookId).toBe("book-2");
      expect(latest.draftOwnerId).toBeUndefined();
      expect(latest.chapterCursor).toBeUndefined();
      expect(findWorkbenchNode(latest.nodes, "chapter:1")).toBeNull();
      expect(mocks.workbenchProps.some((props) => props.bookId === "book-2" && props.draftOwnerId === "old-user")).toBe(false);
    });

    it("旧章查找返回前作者已打开另一章，迟到请求不再抢焦点", async () => {
      const old = pendingWorkspace();
      const client = {
        getWorkspace: vi.fn().mockResolvedValueOnce(workspaceWith([1])).mockReturnValueOnce(old.promise),
        listNarrators: vi.fn(async () => [narrator]),
      };
      renderRoute(client);
      await screen.findByTestId("runtime-narrator-panel-mount-mock");
      const open = mocks.mountProps.at(-1)!.onOpenArtifact!;
      await act(async () => open({ kind: "chapter", id: "chapter:2" }));
      act(() => open({ kind: "chapter", id: "chapter:1" }));
      await act(async () => old.resolve(workspaceWith([1, 2])));
      expect(mocks.workbenchProps.at(-1)!.openRequest?.node.id).toBe("chapter:1");
    });

    it("产物按章号解析成工作台资源；别的书、非章节的产物不认", () => {
      expect(artifactResourceId({ kind: "chapter", id: "x", resourceRef: { kind: "chapter", chapterNumber: 3, bookId: "book-1" } }, "book-1")).toBe("chapter:3");
      expect(artifactResourceId({ kind: "chapter", id: "chapter:7" }, "book-1")).toBe("chapter:7");
      expect(artifactResourceId({ kind: "chapter", id: "chapter:3", resourceRef: { kind: "chapter", chapterNumber: 3, bookId: "book-2" } }, "book-1")).toBeNull();
      expect(artifactResourceId({ kind: "chapter", id: "chapter:3", metadata: { bookId: "book-2" } }, "book-1")).toBeNull();
      expect(artifactResourceId({ kind: "report", id: "r-1" }, "book-1")).toBeNull();
    });

    it("选区候选解析：验 kind、归属书与字段形状", () => {
      const artifact = {
        kind: "selection-candidate",
        id: "req-1",
        requestId: "req-1",
        bookId: "book-1",
        chapterNumber: 4,
        from: 10,
        to: 20,
        sourceText: "原文",
        candidateText: "候选",
        action: "rewrite",
      };
      expect(parseSelectionCandidate(artifact, "book-1")).toMatchObject({ kind: "selection-candidate", chapterNumber: 4, action: "rewrite" });
      expect(parseSelectionCandidate(artifact, "book-2")).toBeNull();
      expect(parseSelectionCandidate({ ...artifact, kind: "chapter" }, "book-1")).toBeNull();
      expect(parseSelectionCandidate({ ...artifact, from: 20 }, "book-1")).toBeNull();
      expect(parseSelectionCandidate({ ...artifact, action: "naturalize" }, "book-1")).toBeNull();
      expect(parseSelectionCandidate({ ...artifact, sourceText: "  " }, "book-1")).toBeNull();
      // from/to 可同时省略（编辑器按原文定位）；只给一半会被拒
      const { from: _from, to: _to, ...withoutRange } = artifact;
      expect(parseSelectionCandidate(withoutRange, "book-1")).toMatchObject({ chapterNumber: 4, action: "rewrite" });
      expect(parseSelectionCandidate(withoutRange, "book-1")).not.toHaveProperty("from");
      expect(parseSelectionCandidate({ ...artifact, to: undefined }, "book-1")).toBeNull();
    });

    it("点「在正文里审阅」：打开候选章并把候选带进工作台，放弃后清空", async () => {
      const client = { getWorkspace: vi.fn(async () => workspaceWith([1, 2])), listNarrators: vi.fn(async () => [narrator]) };
      renderRoute(client);
      await screen.findByTestId("runtime-narrator-panel-mount-mock");
      await act(async () => mocks.mountProps.at(-1)!.onOpenArtifact!({
        kind: "selection-candidate",
        id: "req-1",
        requestId: "req-1",
        bookId: "book-1",
        chapterNumber: 2,
        from: 10,
        to: 20,
        sourceText: "他不禁抬头",
        candidateText: "他抬起头",
        action: "polish",
      }));
      await waitFor(() => expect(mocks.workbenchProps.at(-1)?.selectedNode?.id).toBe("chapter:2"));
      expect(mocks.workbenchProps.at(-1)?.selectionCandidate).toMatchObject({ requestId: "req-1", chapterNumber: 2 });

      await act(async () => mocks.workbenchProps.at(-1)!.onDismissSelectionCandidate!());
      await waitFor(() => expect(mocks.workbenchProps.at(-1)?.selectionCandidate ?? null).toBeNull());
    });

    it("别的书或数据不完整的选区候选：给一句说明，不打开章节", async () => {
      const client = { getWorkspace: vi.fn(async () => workspaceWith([1, 2])), listNarrators: vi.fn(async () => [narrator]) };
      renderRoute(client);
      await screen.findByTestId("runtime-narrator-panel-mount-mock");
      await act(async () => mocks.mountProps.at(-1)!.onOpenArtifact!({ kind: "selection-candidate", id: "x", bookId: "book-2" }));
      expect(screen.getByTestId("workbench-open-notice").textContent).toContain("没法送回编辑器");
      expect(mocks.workbenchProps.at(-1)?.selectionCandidate ?? null).toBeNull();
    });

    it("点「在画布打开」打开对应章节", async () => {
      const client = { getWorkspace: vi.fn(async () => workspaceWith([1, 2])), listNarrators: vi.fn(async () => [narrator]) };
      renderRoute(client);
      await screen.findByTestId("runtime-narrator-panel-mount-mock");
      await act(async () => mocks.mountProps.at(-1)!.onOpenArtifact!({ kind: "chapter", id: "chapter:2", title: "第二章" }));
      await waitFor(() => expect(mocks.workbenchProps.at(-1)?.selectedNode?.id).toBe("chapter:2"));
      expect(mocks.workbenchProps.at(-1)?.openRequest).toMatchObject({ bookId: "book-1", node: { id: "chapter:2" }, seq: 1 });
      expect(client.getWorkspace).toHaveBeenCalledTimes(1);

      // 同一章再点一次也是新请求：作者可能已关掉那个 tab。
      await act(async () => mocks.mountProps.at(-1)!.onOpenArtifact!({ kind: "chapter", id: "chapter:2", title: "第二章" }));
      await waitFor(() => expect(mocks.workbenchProps.at(-1)?.openRequest?.seq).toBe(2));
    });

    it("刚写完的章还不在资源树里：先静默重载再打开", async () => {
      const client = {
        getWorkspace: vi.fn()
          .mockResolvedValueOnce(workspaceWith([1]))
          .mockResolvedValue(workspaceWith([1, 2])),
        listNarrators: vi.fn(async () => [narrator]),
      };
      renderRoute(client);
      await screen.findByTestId("runtime-narrator-panel-mount-mock");
      await act(async () => mocks.mountProps.at(-1)!.onOpenArtifact!({
        kind: "chapter",
        id: "chapter:2",
        resourceRef: { kind: "chapter", id: "chapter:2", bookId: "book-1", chapterNumber: 2 },
      }));
      await waitFor(() => expect(mocks.workbenchProps.at(-1)?.selectedNode?.id).toBe("chapter:2"));
      expect(client.getWorkspace).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("ide-workbench-mock")).toBeTruthy();
    });

    it("打不开时给一句说明，不挡住工作台", async () => {
      const client = { getWorkspace: vi.fn(async () => workspaceWith([1])), listNarrators: vi.fn(async () => [narrator]) };
      renderRoute(client);
      await screen.findByTestId("runtime-narrator-panel-mount-mock");
      await act(async () => mocks.mountProps.at(-1)!.onOpenArtifact!({ kind: "report", id: "r-1", title: "体检报告" }));
      expect(screen.getByTestId("workbench-open-notice").textContent).toContain("体检报告");
      await act(async () => mocks.mountProps.at(-1)!.onOpenArtifact!({ kind: "chapter", id: "chapter:9", title: "第九章" }));
      await waitFor(() => expect(screen.getByTestId("workbench-open-notice").textContent).toContain("没在资源树里找到「第九章」"));
      expect(screen.getByTestId("ide-workbench-mock")).toBeTruthy();
      expect(mocks.workbenchProps.at(-1)?.selectedNode ?? null).toBeNull();
      expect(mocks.workbenchProps.at(-1)?.openRequest ?? null).toBeNull();
    });

    it("结果卡「去时间线看」把侧栏切到大纲与脉络 › 时间线，不当成资源去找", async () => {
      const client = { getWorkspace: vi.fn(async () => workspaceWith([1])), listNarrators: vi.fn(async () => [narrator]) };
      renderRoute(client);
      await screen.findByTestId("runtime-narrator-panel-mount-mock");
      await act(async () => mocks.mountProps.at(-1)!.onOpenArtifact!({ kind: "workbench-view", id: "storyline:timeline", title: "大纲与脉络 › 时间线" }));
      await waitFor(() => expect(mocks.workbenchProps.at(-1)?.focusRequest).toEqual({ bookId: "book-1", tab: "timeline", seq: 1 }));
      expect(screen.queryByTestId("workbench-open-notice")).toBeNull();
      expect(mocks.workbenchProps.at(-1)?.openRequest ?? null).toBeNull();
    });
  });

  describe("发送给当前书籍叙述者", () => {
    const book = { id: "book-1", title: "测试书", capabilities: { read: true } };
    const workspace = { book, resources: [] as RuntimeWorkspaceResource[], capabilities: { read: true } };
    const noModelNarrator: RuntimeNarratorSummary = { ...narrator, capabilities: { ...narrator.capabilities, send: false } };

    async function mountWithNarrator(initial: RuntimeNarratorSummary, refreshed = initial) {
      const client = {
        getWorkspace: vi.fn(async () => workspace),
        listNarrators: vi.fn().mockResolvedValueOnce([initial]).mockResolvedValue([refreshed]),
      };
      render(<RuntimeWritingWorkbenchRoute bookId={book.id} onCanvasContextChange={vi.fn()} onNavigateToConversation={vi.fn()} client={client as never} />);
      await screen.findByTestId("runtime-narrator-panel-mount-mock");
      return client;
    }

    function stubFetch(status = 201, body = { buffered: false } as Record<string, unknown>) {
      const fetchMock = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(new Response(JSON.stringify(body), { status })));
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    afterEach(() => vi.unstubAllGlobals());

    it("无可用模型时不等发送即常驻提醒，切换会话与外壳刷新后跟随当前书籍会话能力", async () => {
      const client = {
        getWorkspace: vi.fn(async () => workspace),
        listNarrators: vi.fn(async () => [noModelNarrator, { ...historyNarrator, model: null }]),
      };
      const onConfigureModel = vi.fn();
      const props = { bookId: book.id, client: client as never, onCanvasContextChange: vi.fn(), onNavigateToConversation: vi.fn(), onConfigureModel };
      const { rerender } = render(<RuntimeWritingWorkbenchRoute {...props} />);
      await screen.findByTestId("runtime-narrator-panel-mount-mock");
      expect(screen.getByRole("status").textContent).toContain("当前对话没有可用模型");
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "去设置模型" }));
      expect(onConfigureModel).toHaveBeenCalledOnce();
      expect(screen.getByRole("status")).toBeTruthy();
      act(() => mocks.workbenchProps.at(-1)!.onSwitchSession!(historyNarrator.id));
      rerender(<RuntimeWritingWorkbenchRoute {...props} modelSetupRequired />);
      expect(screen.queryByRole("status")).toBeNull();
      act(() => mocks.workbenchProps.at(-1)!.onSwitchSession!(narrator.id));
      const update = { id: narrator.id, title: narrator.title, status: "active" as const, canSend: true };
      rerender(<RuntimeWritingWorkbenchRoute {...props} shellSessions={[{ ...update, projectId: "other-book" }]} />);
      expect(screen.getByRole("status")).toBeTruthy();
      rerender(<RuntimeWritingWorkbenchRoute {...props} shellSessions={[{ ...update, projectId: book.id }]} />);
      expect(screen.queryByRole("status")).toBeNull();
      expect(client.listNarrators).toHaveBeenCalledOnce();
    });

    it.each([{ sessions: [] }, { sessions: [{ ...narrator, capabilities: { read: true } }] }])("无会话或未声明发送能力，只有明确缺少默认模型才提醒：%j", async ({ sessions }) => {
      const client = { getWorkspace: vi.fn(async () => workspace), listNarrators: vi.fn(async () => sessions) };
      const props = { bookId: book.id, client: client as never, onCanvasContextChange: vi.fn(), onNavigateToConversation: vi.fn(), onConfigureModel: vi.fn() };
      const { rerender } = render(<RuntimeWritingWorkbenchRoute {...props} />);
      await screen.findByTestId("ide-workbench-mock");
      expect(screen.queryByRole("status")).toBeNull();
      rerender(<RuntimeWritingWorkbenchRoute {...props} modelSetupRequired />);
      expect(screen.getByRole("button", { name: "去设置模型" })).toBeTruthy();
      rerender(<RuntimeWritingWorkbenchRoute {...props} modelSetupRequired={false} />);
      expect(screen.queryByRole("status")).toBeNull();
    });

    it("服务端确认没有可用模型：不发消息，只在发起处提示一次", async () => {
      const fetchMock = stubFetch();
      const client = await mountWithNarrator(noModelNarrator);
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "发送给叙述者" }));
      const alert = await screen.findByRole("alert");
      expect(alert).toBe(screen.getByTestId("mock-send-error"));
      expect(alert.textContent).toContain("还没有配置写作模型");
      expect(alert.textContent).toContain("设置 › 模型");
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(client.listNarrators).toHaveBeenCalledTimes(2);
    });

    it("直接发送失败只把安全的中文提示返回发起处", async () => {
      stubFetch(429, { error: "rate_limit: secret-key-123" });
      await mountWithNarrator(narrator);
      fireEvent.click(screen.getByRole("button", { name: "发送给叙述者" }));
      const alert = await screen.findByRole("alert");
      expect(alert).toBe(screen.getByTestId("mock-send-error"));
      expect(alert.textContent).toContain("请求太频繁触发服务商限流");
      expect(alert.textContent).toContain("稍等十几秒再试");
      expect(screen.getByTestId("runtime-writing-workbench").textContent).not.toContain("secret-key-123");
    });

    it.each([narrator, noModelNarrator])("当前有模型或重新确认已配置后走书籍会话消息接口", async (initial) => {
      const fetchMock = stubFetch();
      const client = await mountWithNarrator(initial, narrator);
      await act(async () => { await mocks.workbenchProps.at(-1)!.onSendToNarrator!("梳理主线"); });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe("/api/narrators/narrator-1/messages");
      expect(init.method).toBe("POST");
      expect(JSON.parse(String(init.body))).toEqual({ message: "梳理主线" });
      expect(client.listNarrators).toHaveBeenCalledTimes(initial === noModelNarrator ? 2 : 1);
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("不使用刷新后不属于本书或无读取权限的叙述者发送", async () => {
      const fetchMock = stubFetch();
      await mountWithNarrator(noModelNarrator, { ...narrator, bookId: "other-book" });
      fireEvent.click(screen.getByRole("button", { name: "发送给叙述者" }));
      expect(await screen.findByTestId("mock-send-error")).toBeTruthy();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("Studio 不订阅本书的异步 narrator_error，保留章节与领域工具监听", async () => {
      await mountWithNarrator(narrator);
      const types = mocks.addListener.mock.calls.flatMap(([options]) => (options as { types?: string[] }).types ?? []);
      expect(types).toContain("tool_completed");
      expect(types).not.toContain("narrator_error");
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });
});
