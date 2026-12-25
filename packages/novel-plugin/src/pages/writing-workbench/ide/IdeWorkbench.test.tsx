import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { takePendingDeepLinkFocus } from "../deep-link-focus";
import type { WorkbenchCanvasProps } from "../WorkbenchCanvas";
import type { WorkbenchResourceNode } from "../useWorkbenchResources";
import type { UseIdeTabsReturn } from "./use-ide-tabs";
import type { ComponentProps } from "react";
import type { EditorTabs } from "./EditorTabs";
import type { IdeKeybindingActions } from "./use-ide-keybindings";
import type { WorkbenchDialogs } from "./use-workbench-dialogs";

const saveHarness = vi.hoisted(() => ({
  tabs: null as UseIdeTabsReturn | null,
  canvases: new Map<string, WorkbenchCanvasProps>(),
  reportContext: false,
  editorTabs: null as ComponentProps<typeof EditorTabs> | null,
  keybindings: null as IdeKeybindingActions | null,
  commands: null as Parameters<typeof import("./use-ide-commands").useIdeCommands>[0] | null,
  confirm: vi.fn<WorkbenchDialogs["confirm"]>().mockResolvedValue(true),
  alert: vi.fn<WorkbenchDialogs["alert"]>().mockResolvedValue(undefined),
  realSaving: false,
  // true 时 panel-manager mock 返回真实容器，侧栏面板（含被 mock 成探针的面板）才真正渲染。
  renderPanels: false,
  resourceTrees: [] as Array<ComponentProps<typeof import("../WorkbenchResourceTree").WorkbenchResourceTree>>,
  fileTreeNodes: [] as WorkbenchResourceNode[],
  progression: null as ComponentProps<typeof import("../StoryProgressionCanvas").StoryProgressionCanvas> | null,
  loreCompanion: null as ComponentProps<typeof import("../LoreCompanion").LoreCompanion> | null,
  health: null as ComponentProps<typeof import("../LiteHealthAndFactsPanel").LiteHealthAndFactsPanel> | null,
  workflowStudio: null as ComponentProps<typeof import("../BookWorkflowStudio").BookWorkflowStudio> | null,
  dissect: null as ComponentProps<typeof import("../DissectLibraryPanel").DissectLibraryPanel> | null,
  practice: null as ComponentProps<typeof import("../practice/PracticeWorkshopPanel").PracticeWorkshopPanel> | null,
  worldMap: null as ComponentProps<typeof import("../world-studio/WorldMapStudio").WorldMapStudio> | null,
  bookCreationReminder: null as ComponentProps<typeof import("../book-creation/BookCreationReminderBar").BookCreationReminderBar> | null,
  chapterDirectory: null as ComponentProps<typeof import("../ChapterDirectorySidebar").ChapterDirectorySidebar> | null,
  realChapterDirectory: false,
  directoryContainer: null as HTMLDivElement | null,
  overviewCanvas: null as WorkbenchCanvasProps | null,
  allotmentDefaultSizes: [] as Array<readonly number[] | undefined>,
  allotmentResizes: [] as number[][],
}));

vi.mock("allotment", async () => {
  const React = await import("react");
  const Pane = ({ children, visible = true }: { children?: unknown; visible?: boolean }) => (
    React.createElement("div", { "data-pane-visible": String(visible), hidden: !visible }, children)
  );
  const AllotmentInner = React.forwardRef(
    (
      { children, defaultSizes }: { children?: unknown; defaultSizes?: number[] },
      ref: React.ForwardedRef<{ reset: () => void; resize: (sizes: number[]) => void }>,
    ) => {
      if (defaultSizes) saveHarness.allotmentDefaultSizes.push(defaultSizes);
      React.useImperativeHandle(ref, () => ({
        reset: () => undefined,
        resize: (sizes: number[]) => {
          saveHarness.allotmentResizes.push(sizes);
        },
      }));
      return React.createElement(
        "div",
        {
          "data-testid": "mock-allotment",
          ...(defaultSizes ? { "data-default-sizes": defaultSizes.join(",") } : {}),
        },
        children,
      );
    },
  );
  const Allotment = Object.assign(AllotmentInner, { Pane });
  return { Allotment };
});

vi.mock("./use-panel-manager", async () => {
  const React = await import("react");
  return {
    VIEW_IDS: ["resources", "characters-lore", "storyline", "skills-style"],
    usePanelManager: (initial = "resources") => {
      const [activeView, setActiveView] = React.useState(initial);
      const hostRef = React.useRef<HTMLDivElement>(null);
      const containersRef = React.useRef(new Map<string, HTMLDivElement>());
      return {
        activeView,
        showPanel: setActiveView,
        hostRef,
        // renderPanels 开启后给每个视图一个容器，让面板（含 mock 探针）真实渲染。
        getContainer: (view: string) => {
          if (!saveHarness.renderPanels) return null;
          let el = containersRef.current.get(view);
          if (!el) {
            el = document.createElement("div");
            containersRef.current.set(view, el);
          }
          if (view === "resources") saveHarness.directoryContainer = el;
          return el;
        },
        ready: saveHarness.renderPanels,
      };
    },
  };
});

vi.mock("./use-ide-tabs", async (importOriginal) => {
  const React = await import("react");
  const actual = await importOriginal<typeof import("./use-ide-tabs")>();
  return {
    useIdeTabs: (...args: Parameters<typeof actual.useIdeTabs>) => {
      if (saveHarness.realSaving) return actual.useIdeTabs(...args);
      const [tabs, setTabs] = React.useState<never[]>([]);
      if (saveHarness.tabs) return saveHarness.tabs;
      return {
        tabs,
        activeTabId: null,
        openTab: vi.fn(),
        activateTab: vi.fn(),
        closeTab: (id: string) => setTabs((current) => current.filter(() => id !== id)),
        closeOthers: vi.fn(),
        closeAll: () => setTabs([]),
        closeSaved: vi.fn(),
        closeRight: vi.fn(),
        togglePin: vi.fn(),
        reorderTabs: vi.fn(),
      };
    },
  };
});

vi.mock("./use-book-file-tree", () => ({
  useBookFileTree: () => ({ nodes: saveHarness.fileTreeNodes, loading: false, error: null, reload: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("./use-ide-keybindings", () => ({ useIdeKeybindings: (actions: IdeKeybindingActions) => { saveHarness.keybindings = actions; } }));
vi.mock("./use-ide-commands", () => ({ useIdeCommands: (options: NonNullable<typeof saveHarness.commands>) => { saveHarness.commands = options; return []; } }));
vi.mock("./command-palette", () => ({ CommandPalette: () => null }));
vi.mock("../panels/QualityCenterPanel", () => ({ QualityCenterPanel: () => <div data-testid="quality-center-probe" /> }));
vi.mock("./EditorTabs", () => ({ EditorTabs: (props: ComponentProps<typeof EditorTabs>) => { saveHarness.editorTabs = props; return null; } }));
vi.mock("../WorkbenchCanvas", async () => {
  const React = await import("react");
  const { useEffect, useMemo } = React;
  const { useResourceAutosave } = await import("../use-resource-autosave");
  const { ChapterLocationContext } = await import("./chapter-location");
  function SavingCanvas(props: WorkbenchCanvasProps) {
    const node = useMemo(() => props.node && props.mutationPaused
      ? { ...props.node, capabilities: { ...props.node.capabilities, readonly: true, edit: false } }
      : props.node, [props.mutationPaused, props.node]);
    const save = useResourceAutosave(node, props.bookId, props.onSave);
    const location = React.useContext(ChapterLocationContext);
    useEffect(() => {
      if (props.node) props.onCanvasContextChange?.({
        activeResourceId: props.node.id, activeKind: props.node.kind, activeTabId: props.node.id,
        dirty: save.dirty, saving: save.saving, flushDraft: save.flushAndVerify, contentPreview: save.content,
      });
    }, [props.node, props.onCanvasContextChange, save.dirty, save.saving, save.flushAndVerify, save.content]);
    return props.node ? <>
      <textarea aria-label="测试正文" value={save.content} readOnly={props.mutationPaused} onChange={event => save.setContent(event.target.value)} />
      <button disabled={props.mutationPaused} onClick={() => { void save.save(); }}>测试保存</button>
      {location ? <span data-testid="active-location-quote">{`${location.chapterNumber}:${location.quote}`}</span> : null}
    </> : null;
  }
  return {
    WorkbenchCanvas: (props: WorkbenchCanvasProps) => {
      if (props.node) saveHarness.canvases.set(props.node.id, props);
      else saveHarness.overviewCanvas = props;
      useEffect(() => {
        if (saveHarness.reportContext && props.node) props.onCanvasContextChange?.({
          activeResourceId: props.node.id, activeKind: props.node.kind, activeTabId: props.node.id,
          dirty: false, contentPreview: props.node.content ?? "",
        });
      }, [props.node, props.onCanvasContextChange]);
      return saveHarness.realSaving ? <SavingCanvas {...props} /> : null;
    },
  };
});
vi.mock("../WorkbenchResourceTree", () => ({
  WorkbenchResourceTree: (props: ComponentProps<typeof import("../WorkbenchResourceTree").WorkbenchResourceTree>) => {
    saveHarness.resourceTrees.push(props);
    return null;
  },
}));
vi.mock("../panels/BookSettingsPanel", () => ({
  BookSettingsPanel: (props: ComponentProps<typeof import("../panels/BookSettingsPanel").BookSettingsPanel>) => (
    <div data-testid="book-settings-probe">
      {props.projectSettingsSlot}
      {props.onOpenNewBookGuide ? (
        <button type="button" data-testid="reopen-new-book-guide-btn" onClick={props.onOpenNewBookGuide}>
          重新打开开书向导
        </button>
      ) : null}
    </div>
  ),
}));
vi.mock("../NewBookGuide", () => ({
  NewBookGuide: (props: ComponentProps<typeof import("../NewBookGuide").NewBookGuide>) => (
    <button type="button" onClick={() => props.onComplete({
      bookTitle: "测试作品",
      recommendedWritingSkills: [{ name: "写开头", reason: "匹配题材" }],
    } as Parameters<typeof props.onComplete>[0])}>
      完成测试向导
    </button>
  ),
}));
// 中栏浮层各有独立测试；这里只验证工作台的挂载位置与传参。
vi.mock("../LoreCompanion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../LoreCompanion")>();
  return {
    ...actual,
    LoreCompanion: (props: ComponentProps<typeof actual.LoreCompanion>) => {
      saveHarness.loreCompanion = props;
      return <div data-testid="lore-companion-probe">{props.onOpenWorldMap && <button onClick={() => props.onOpenWorldMap?.()}>世界地图</button>}</div>;
    },
  };
});
vi.mock("../LiteHealthAndFactsPanel", () => ({
  LiteHealthAndFactsPanel: (props: ComponentProps<typeof import("../LiteHealthAndFactsPanel").LiteHealthAndFactsPanel>) => {
    saveHarness.health = props;
    return <div data-testid="health-probe" />;
  },
}));
vi.mock("../BookWorkflowStudio", () => ({
  BookWorkflowStudio: (props: ComponentProps<typeof import("../BookWorkflowStudio").BookWorkflowStudio>) => {
    saveHarness.workflowStudio = props;
    return <div data-testid="workflow-studio-probe" />;
  },
}));
vi.mock("../DissectLibraryPanel", () => ({
  DissectLibraryPanel: (props: ComponentProps<typeof import("../DissectLibraryPanel").DissectLibraryPanel>) => {
    saveHarness.dissect = props;
    return <div data-testid="dissect-probe" />;
  },
}));
vi.mock("../practice/PracticeWorkshopPanel", () => ({
  PracticeWorkshopPanel: (props: ComponentProps<typeof import("../practice/PracticeWorkshopPanel").PracticeWorkshopPanel>) => {
    saveHarness.practice = props;
    return <div data-testid="practice-probe" />;
  },
}));
vi.mock("../world-studio/WorldMapStudio", () => ({
  WorldMapStudio: (props: ComponentProps<typeof import("../world-studio/WorldMapStudio").WorldMapStudio>) => {
    saveHarness.worldMap = props;
    return (
      <div data-testid="world-map-probe">
        {props.onBackToWrite ? (
          <button type="button" data-testid={props.backButtonTestId ?? "center-overlay-back"} onClick={props.onBackToWrite}>
            回到稿纸
          </button>
        ) : null}
      </div>
    );
  },
}));
vi.mock("../StoryProgressionCanvas", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../StoryProgressionCanvas")>();
  return {
    ...actual,
    StoryProgressionCanvas: (props: ComponentProps<typeof import("../StoryProgressionCanvas").StoryProgressionCanvas>) => {
      saveHarness.progression = props;
      return <div data-testid="progression-probe" />;
    },
  };
});
vi.mock("./CharactersAndLoreSidebarPanel", () => ({ CharactersAndLoreSidebarPanel: () => null }));
// 写正文分区的章节目录：探针只把原始文件树插槽渲染出来，文件树操作经 WorkbenchResourceTree 探针取回。
vi.mock("../ChapterDirectorySidebar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ChapterDirectorySidebar")>();
  return {
    ...actual,
    ChapterDirectorySidebar: (props: ComponentProps<typeof actual.ChapterDirectorySidebar>) => {
      saveHarness.chapterDirectory = props;
      return saveHarness.realChapterDirectory ? <actual.ChapterDirectorySidebar {...props} /> : <div data-testid="chapter-directory-probe">{props.rawFilesSlot}</div>;
    },
  };
});
// 立书五步待对齐提醒条：真实请求与展开交互在组件自身测试覆盖，这里只验证挂载位置与传参。
vi.mock("../book-creation/BookCreationReminderBar", () => ({
  BookCreationReminderBar: (props: ComponentProps<typeof import("../book-creation/BookCreationReminderBar").BookCreationReminderBar>) => {
    saveHarness.bookCreationReminder = props;
    return <div data-testid="book-creation-reminder-probe" />;
  },
}));
vi.mock("./use-workbench-dialogs", () => ({
  useWorkbenchDialogs: () => ({
    confirm: saveHarness.confirm,
    prompt: vi.fn().mockResolvedValue(null),
    alert: saveHarness.alert,
    element: null,
  }),
}));
vi.mock("../useWorkbenchResources", () => ({
  createToolSectionNodes: () => ({ children: [] }),
  createMemoryCenterNode: () => null,
  createStoryProgressionNode: () => null,
  createLoreTreesNode: () => null,
  createWorkflowNode: () => null,
}));
vi.mock("../lore-workspace-split", () => ({
  // 按 category 真实分组（设定/推进两个分区参数在此不作区分），
  // 让「一键修跳分类」之类的测试能看到与生产一致的嵌套分类树。
  groupEntriesByCategory: (entries: Array<{ category?: string }>) => {
    const byCategory = new Map<string, Array<{ category?: string }>>();
    for (const entry of entries) {
      const category = entry.category ?? "unclassified";
      if (!byCategory.has(category)) byCategory.set(category, []);
      byCategory.get(category)!.push(entry);
    }
    return [...byCategory.entries()].map(([category, list]) => ({ category, name: category, entries: list }));
  },
  memoryFactLabel: (value: string) => value,
  workspaceForCategory: (value: string) => (["outline", "foreshadowing", "conflicts", "relationships", "timeline", "chapter-summaries"].includes(value) ? "progress" : "settings"),
}));
vi.mock("../../../engine/jingwei/unified-categories", async (importOriginal) => ({
  // 只替换测试关心的两个导出；其余导出（JINGWEI_CATEGORIES 等）保留真实实现，供间接依赖的模块加载。
  ...(await importOriginal<typeof import("../../../engine/jingwei/unified-categories")>()),
  CATEGORY_META: [],
  normalizeCategory: (value: string) => value,
}));
vi.mock("@/components/ui/toast", () => ({ toast: vi.fn() }));

import { IdeWorkbench, buildJingweiEntryBody, loadedFileKey, type IdeWorkbenchProps } from "./IdeWorkbench";
import { toast } from "@/components/ui/toast";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

describe("IdeWorkbench 文件缓存", () => {
  it("使用 bookId 隔离相同资源 ID，避免跨书复用正文", () => {
    expect(loadedFileKey("book-1", "chapter:1")).not.toBe(loadedFileKey("book-2", "chapter:1"));
    expect(loadedFileKey("book-1", "chapter:1")).toBe("book-1:chapter:1");
  });
});

function stubHostWidth(width: number) {
  Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      width,
      height: 720,
      top: 0,
      left: 0,
      right: width,
      bottom: 720,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
  });
}

function renderWorkbench() {
  const runtimeFetch = vi.fn(async (input: string) => (
    input.includes("narrative-memory/facts") ? jsonResponse({ facts: [] }).json() : { entries: [] }
  ));
  return render(
    <IdeWorkbench
      bookId="book-1"
      nodes={[]}
      selectedNode={null}
      onOpen={vi.fn()}
      onSave={vi.fn()}
      runtimeFetch={runtimeFetch}
      chatSlot={<div data-testid="chat-slot">对话内容</div>}
      bookSessions={[{ id: "session-1", title: "测试对话" }]}
      activeSessionId="session-1"
    />,
  );
}

describe("IdeWorkbench 窄屏覆盖层与自由分栏", () => {
  const originalRect = HTMLElement.prototype.getBoundingClientRect;
  const localStore = new Map<string, string>();

  beforeEach(() => {
    localStore.clear();
    vi.stubGlobal("localStorage", {
      getItem: (name: string) => localStore.get(name) ?? null,
      setItem: (name: string, value: string) => { localStore.set(name, value); },
      removeItem: (name: string) => { localStore.delete(name); },
      clear: () => { localStore.clear(); },
    });
    saveHarness.allotmentDefaultSizes = [];
    saveHarness.allotmentResizes = [];
    saveHarness.overviewCanvas = null;
    saveHarness.renderPanels = false;
  });

  afterEach(() => {
    cleanup();
    localStore.clear();
    saveHarness.renderPanels = false;
    Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", { configurable: true, value: originalRect });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("陪写栏提醒与新建对话入口共存，不替代空会话区", async () => {
    stubHostWidth(1440);
    const onCreateSession = vi.fn();
    render(<IdeWorkbench bookId="book-1" nodes={[]} selectedNode={null} onOpen={vi.fn()} onSave={vi.fn()}
      onCreateSession={onCreateSession} chatNoticeSlot={<span>模型提醒</span>} />);
    const pane = within(await screen.findByTestId("ide-chat-pane"));
    expect(pane.getByText("模型提醒")).toBeTruthy();
    fireEvent.click(pane.getByText("新建对话"));
    expect(onCreateSession).toHaveBeenCalledOnce();
  });

  it("窄屏默认只保留编辑区，顶栏直接提供目录与陪写入口，查设定自动收起遮罩并可一键回稿纸", async () => {
    saveHarness.renderPanels = true;
    stubHostWidth(390);
    renderWorkbench();

    const workbench = await screen.findByTestId("ide-workbench");
    await waitFor(() => expect(workbench.getAttribute("data-layout-mode")).toBe("narrow"));
    expect(workbench.getAttribute("data-pane-overlay")).toBe("true");
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("false");
    expect(workbench.getAttribute("data-chat-visible")).toBe("false");

    const dirButton = screen.getByRole("button", { name: "目录" });
    const chatButton = screen.getByRole("button", { name: "陪写" });
    expect(dirButton.className).toContain("min-h-8");
    expect(chatButton.className).toContain("min-h-8");

    fireEvent.click(chatButton);
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("false");
    expect(workbench.getAttribute("data-chat-visible")).toBe("true");
    expect(screen.getByTestId("ide-chat-overlay")).not.toBeNull();
    expect(screen.getByTestId("chat-slot")).not.toBeNull();

    // 触控直接点顶栏「目录」展开本书目录，并与「陪写」覆盖层互斥
    fireEvent.click(dirButton);
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("true");
    expect(workbench.getAttribute("data-chat-visible")).toBe("false");
    expect(screen.queryByTestId("ide-chat-overlay")).toBeNull();
    expect(screen.getByTestId("ide-sidebar-overlay").getAttribute("aria-hidden")).toBe("false");

    // 窄屏从目录进入设定时自动收起左侧覆盖层，避免遮挡中栏设定视图；顶栏仍保留「目录」「回到稿纸」「陪写」
    act(() => { saveHarness.chapterDirectory?.onOpenLore?.(); });
    await waitFor(() => expect(workbench.getAttribute("data-sidebar-visible")).toBe("false"));
    expect(screen.getByTestId("center-overlay").getAttribute("data-overlay-kind")).toBe("lore");

    fireEvent.click(screen.getAllByRole("button", { name: "回到稿纸" })[0]!);
    await waitFor(() => expect(screen.queryByTestId("center-overlay")).toBeNull());

    fireEvent.click(dirButton);
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("true");
    fireEvent.click(screen.getByTestId("ide-overlay-backdrop"));
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("false");
    expect(workbench.getAttribute("data-chat-visible")).toBe("false");
  });

  it("1024px 与 900px 统一归入紧凑屏（保留侧栏、默认收起对话避免挤压稿纸），1100px 展开三栏", async () => {
    stubHostWidth(1024);
    const view = renderWorkbench();

    const workbench = await screen.findByTestId("ide-workbench");
    await waitFor(() => expect(workbench.getAttribute("data-layout-mode")).toBe("compact"));
    expect(workbench.getAttribute("data-pane-overlay")).toBe("false");
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("true");
    expect(workbench.getAttribute("data-chat-visible")).toBe("false");
    expect(screen.queryByTestId("ide-overlay-backdrop")).toBeNull();
    expect(screen.queryByTestId("ide-sidebar-overlay")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "陪写" }));
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("true");
    expect(workbench.getAttribute("data-chat-visible")).toBe("true");
    expect(screen.queryByTestId("ide-chat-overlay")).toBeNull();
    expect(screen.getByTestId("chat-slot")).not.toBeNull();

    view.unmount();
    localStore.clear();
    stubHostWidth(1100);
    renderWorkbench();
    const wideWorkbench = await screen.findByTestId("ide-workbench");
    await waitFor(() => expect(wideWorkbench.getAttribute("data-layout-mode")).toBe("comfortable"));
    expect(wideWorkbench.getAttribute("data-sidebar-visible")).toBe("true");
    expect(wideWorkbench.getAttribute("data-chat-visible")).toBe("true");
  });

  it("外层两栏二元尺寸、键盘/双击复位、切书隔离、缩窗再放大及切地图返回均保留作者偏好", async () => {
    let currentWidth = 1440;
    const resizeCallbacks = new Set<(entries: Array<{ contentRect: { width: number } }>) => void>();
    Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", {
      configurable: true,
      value: function (this: HTMLElement) {
        const w = this.dataset?.sidebarWidth ? Number(this.dataset.sidebarWidth) : currentWidth;
        return {
          width: w,
          height: 800,
          top: 0,
          left: 0,
          right: w,
          bottom: 800,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      },
    });
    vi.stubGlobal("ResizeObserver", class {
      private cb: (entries: Array<{ contentRect: { width: number } }>) => void;
      constructor(cb: (entries: Array<{ contentRect: { width: number } }>) => void) {
        this.cb = cb;
        resizeCallbacks.add(cb);
      }
      observe() {}
      disconnect() { resizeCallbacks.delete(this.cb); }
    });

    const runtimeFetch = vi.fn(async (input: string) => {
      if (input.includes("/write/state")) {
        return {
          summary: {
            bookId: "book-1",
            chapters: [{ chapterNumber: 1, chapterPath: "chapters/0001_开篇.md", settled: false, stale: false }],
          },
        };
      }
      if (input.includes("narrative-memory/facts")) return { facts: [] };
      return { entries: [] };
    });

    const baseProps = {
      nodes: [] as WorkbenchResourceNode[],
      selectedNode: null,
      onOpen: vi.fn(),
      onSave: vi.fn(),
      runtimeFetch,
      chatSlot: <textarea aria-label="原生对话输入" defaultValue="未发送的对话草稿" />,
    };

    const view = render(<IdeWorkbench {...baseProps} bookId="book-1" />);
    const workbench = await screen.findByTestId("ide-workbench");
    await waitFor(() => expect(workbench.getAttribute("data-layout-mode")).toBe("comfortable"));

    // 外层 Allotment 只传两栏尺寸 [sidebar, editor]，不再误传三元数组
    expect(saveHarness.allotmentDefaultSizes[0]).toEqual([260, 800]);
    // 作品总览画布透传 chapterStageSummary（A0 回归点）
    await waitFor(() => expect(saveHarness.overviewCanvas?.chapterStageSummary).toBeDefined());

    // 左侧目录分隔条：方向键调宽与按书记忆
    const leftGrip = screen.getByRole("separator", { name: "调整章节目录宽度" });
    fireEvent.keyDown(leftGrip, { key: "ArrowRight", shiftKey: true });
    expect(leftGrip.getAttribute("aria-valuenow")).toBe("308");

    // 右侧陪写分隔条：方向键调宽、折叠成窄边条再由顶栏「陪写」一步展开
    const rightGrip = screen.getByRole("separator", { name: "调整陪写抽屉宽度" });
    fireEvent.keyDown(rightGrip, { key: "ArrowLeft", shiftKey: true });
    expect(screen.getByTestId("companion-rail").style.width).toBe("428px");

    fireEvent.click(screen.getByTestId("companion-rail-collapse"));
    expect(screen.getByTestId("companion-rail-collapsed")).toBeTruthy();
    expect(screen.getByTestId("topbar-chat-toggle").getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByTestId("topbar-chat-toggle"));
    expect(screen.getByTestId("companion-rail").style.width).toBe("428px");
    expect((screen.getByRole("textbox", { name: "原生对话输入" }) as HTMLTextAreaElement).value).toBe("未发送的对话草稿");

    // 切到 book-2：回退到默认尺寸，不混用 book-1 的宽度
    view.rerender(<IdeWorkbench {...baseProps} bookId="book-2" />);
    expect(screen.getByRole("separator", { name: "调整章节目录宽度" }).getAttribute("aria-valuenow")).toBe("260");
    expect(screen.getByTestId("companion-rail").style.width).toBe("380px");

    // 切回 book-1：恢复 308px 与 428px；手动收起目录后打开地图再返回，目录保持收起不被强行展开
    view.rerender(<IdeWorkbench {...baseProps} bookId="book-1" />);
    expect(screen.getByRole("separator", { name: "调整章节目录宽度" }).getAttribute("aria-valuenow")).toBe("308");
    expect(screen.getByTestId("companion-rail").style.width).toBe("428px");

    fireEvent.click(screen.getByRole("button", { name: "目录" }));
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("false");
    view.rerender(
      <IdeWorkbench
        {...baseProps}
        bookId="book-1"
        deepLinkRequest={{ bookId: "book-1", seq: 1, target: { type: "world-map", entryId: "loc-1" } }}
      />,
    );
    expect(await screen.findByTestId("world-map-probe")).toBeTruthy();
    fireEvent.click(screen.getByTestId("center-overlay-back"));
    await waitFor(() => expect(screen.queryByTestId("world-map-probe")).toBeNull());
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("false");

    // 重新展开目录，验证缩窗到 390px 再放大回 1440px 仍恢复 308px / 428px 偏好，最后双击复位默认宽度
    fireEvent.click(screen.getByRole("button", { name: "目录" }));
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("true");

    currentWidth = 390;
    act(() => { for (const cb of resizeCallbacks) cb([{ contentRect: { width: 390 } }]); });
    expect(workbench.getAttribute("data-layout-mode")).toBe("narrow");
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("false");
    expect(workbench.getAttribute("data-chat-visible")).toBe("false");

    currentWidth = 1440;
    act(() => { for (const cb of resizeCallbacks) cb([{ contentRect: { width: 1440 } }]); });
    expect(workbench.getAttribute("data-layout-mode")).toBe("comfortable");
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("true");
    expect(workbench.getAttribute("data-chat-visible")).toBe("true");
    const restoredLeftGrip = screen.getByRole("separator", { name: "调整章节目录宽度" });
    const restoredRightGrip = screen.getByRole("separator", { name: "调整陪写抽屉宽度" });
    expect(restoredLeftGrip.getAttribute("aria-valuenow")).toBe("308");
    expect(screen.getByTestId("companion-rail").style.width).toBe("428px");

    fireEvent.doubleClick(restoredLeftGrip);
    fireEvent.doubleClick(restoredRightGrip);
    expect(restoredLeftGrip.getAttribute("aria-valuenow")).toBe("260");
    expect(screen.getByTestId("companion-rail").style.width).toBe("380px");
  });
});

describe("IdeWorkbench 宿主打开请求", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    saveHarness.tabs = null;
  });

  it("顶栏不再挂载质检页签，事实核对从目录进入", async () => {
    saveHarness.renderPanels = true;
    stubHostWidth(1440);
    renderWorkbench();

    const workbench = await screen.findByTestId("ide-workbench");
    expect(workbench.getAttribute("data-studio-unified")).toBe("true");
    expect(workbench.getAttribute("data-studio-zone")).toBe("write");
    expect(screen.getByTestId("studio-book-topbar").textContent).toContain("写章");
    expect(workbench.querySelector("[data-nf-surface='rail']")).toBeNull();
    expect(screen.queryByRole("button", { name: "写作设置" })).toBeNull();

    expect(screen.queryByTestId("write-zone-mode-switcher")).toBeNull();
    expect(screen.queryByRole("tab", { name: "全书质检" })).toBeNull();
    expect(within(saveHarness.directoryContainer!).getByRole("button", { name: "事实核对" })).toBeTruthy();
    saveHarness.renderPanels = false;

    // 写章分区的侧栏是章节目录
    await waitFor(() => expect(workbench.getAttribute("data-sidebar-visible")).toBe("true"));
  });

  it("空态说明第一步；侧栏收起时给出展开按钮", async () => {
    stubHostWidth(1440);
    renderWorkbench();

    const workbench = await screen.findByTestId("ide-workbench");
    await waitFor(() => expect(workbench.getAttribute("data-sidebar-visible")).toBe("true"));
    act(() => { saveHarness.keybindings!.switchView("storyline"); });
    const empty = await screen.findByTestId("view-empty-state");
    // 旧「故事推进」侧栏已下线，兜底空态指向谋篇 · 大纲与脉络中央画布而非被删除的左侧窄侧栏。
    expect(empty.textContent).toContain("谋篇 · 大纲与脉络");
    expect(screen.queryByRole("button", { name: "展开左侧栏" })).toBeNull();

    act(() => { saveHarness.keybindings!.toggleSidebar(); });
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "展开左侧栏" }));
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("true");
  });

  it("写前筹备整页已下线：命令面板不再有筹备台入口", async () => {
    stubHostWidth(1440);
    render(<IdeWorkbench bookId="book-1" nodes={[]} selectedNode={null} onOpen={vi.fn()} onSave={vi.fn()} />);
    await screen.findByTestId("ide-workbench");
    expect(saveHarness.commands?.openPrepWorkspace).toBeUndefined();
    expect(screen.queryByTestId("write-mode-tab-prep")).toBeNull();
  });

  it("专注模式：一键收起侧栏与对话，再按恢复进入前的开合；专注中手动开栏即退出专注", async () => {
    stubHostWidth(1440);
    renderWorkbench();
    const workbench = await screen.findByTestId("ide-workbench");
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("true");
    expect(workbench.getAttribute("data-chat-visible")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "专注" }));
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("false");
    expect(workbench.getAttribute("data-chat-visible")).toBe("false");
    expect(screen.getByRole("button", { name: "退出专注" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "退出专注" }));
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("true");
    expect(workbench.getAttribute("data-chat-visible")).toBe("true");

    // 再进专注，然后作者自己点开对话：按作者当下的操作走，专注随之结束，侧栏不被强行恢复
    fireEvent.click(screen.getByRole("button", { name: "专注" }));
    fireEvent.click(screen.getByRole("button", { name: "陪写" }));
    expect(workbench.getAttribute("data-chat-visible")).toBe("true");
    expect(workbench.getAttribute("data-sidebar-visible")).toBe("false");
    expect(screen.getByRole("button", { name: "专注" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("每个 openRequest.seq 只打开一次，别的书的请求忽略", () => {
    const onOpen = vi.fn();
    const chapter = { id: "chapter:7", kind: "chapter", title: "第7章 夜雪", capabilities: { open: true, edit: true } } as const;
    const props = { bookId: "book-1", nodes: [], selectedNode: null, onOpen, onSave: vi.fn() };
    const { rerender } = render(<IdeWorkbench {...props} openRequest={{ bookId: "book-1", node: chapter, seq: 1 }} />);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenLastCalledWith(chapter);

    // 后台刷新让宿主换了新的节点对象，但不是新请求：不重开（否则会把侧栏拽回章节视图）。
    rerender(<IdeWorkbench {...props} selectedNode={{ ...chapter }} openRequest={{ bookId: "book-1", node: { ...chapter }, seq: 1 }} />);
    expect(onOpen).toHaveBeenCalledTimes(1);

    rerender(<IdeWorkbench {...props} openRequest={{ bookId: "book-1", node: chapter, seq: 2 }} />);
    expect(onOpen).toHaveBeenCalledTimes(2);

    rerender(<IdeWorkbench {...props} openRequest={{ bookId: "book-2", node: chapter, seq: 3 }} />);
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it("从故事推进打开章节：tab 落在当前视图，不把侧栏拽去资源", async () => {
    stubHostWidth(1440);
    const openTab = vi.fn();
    saveHarness.tabs = {
      tabs: [], activeTabId: null, setDirty: vi.fn(), openTab, activateTab: vi.fn(), closeTab: vi.fn(),
      closeOthers: vi.fn(), closeAll: vi.fn(), closeSaved: vi.fn(), closeRight: vi.fn(), togglePin: vi.fn(),
      reorderTabs: vi.fn(), hasDirtyTabs: () => false,
    } as unknown as UseIdeTabsReturn;
    const chapter = { id: "chapter:10", kind: "chapter", title: "第10章 拓扑同构", capabilities: { open: true, edit: true } } as const;
    const props = { bookId: "book-1", nodes: [chapter], selectedNode: null, onOpen: vi.fn(), onSave: vi.fn() };
    const { rerender } = render(<IdeWorkbench {...props} />);
    await screen.findByTestId("ide-workbench");

    act(() => { saveHarness.keybindings!.switchView("storyline"); });
    rerender(<IdeWorkbench {...props} openRequest={{ bookId: "book-1", node: chapter, seq: 1 }} />);

    await waitFor(() => expect(openTab).toHaveBeenCalledWith("chapter:10", expect.any(String), "chapter", "storyline"));
    // 侧栏留在故事推进，不被拽去资源
    expect(saveHarness.editorTabs!.activeView).toBe("storyline");
  });
});

describe("IdeWorkbench 保存归属与缓存", () => {
  function chapter(id: string): WorkbenchResourceNode {
    return { id, kind: "chapter", title: id, content: "树中旧正文",
      metadata: { isFile: true, filePath: `${id}.md` },
      capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: false, apply: false } };
  }

  function setupTabs(nodes: WorkbenchResourceNode[], activeTabId: string) {
    const setDirty = vi.fn();
    saveHarness.tabs = {
      tabs: nodes.map((node) => ({ id: node.id, nodeId: node.id, title: node.title, dirty: true, kind: "chapter", view: "resources" })),
      activeTabId, setDirty, openTab: vi.fn(), activateTab: vi.fn(), closeTab: vi.fn(), closeOthers: vi.fn(),
      closeAll: vi.fn(), closeSaved: vi.fn(), closeRight: vi.fn(), togglePin: vi.fn(), reorderTabs: vi.fn(), hasDirtyTabs: () => true,
    };
    return setDirty;
  }

  beforeEach(() => {
    saveHarness.confirm.mockReset().mockResolvedValue(true);
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => jsonResponse({
      content: String(input).includes("book-b") ? "乙书磁盘正文" : "甲书磁盘正文", entries: [], facts: [], changes: [],
    })));
  });

  afterEach(() => {
    cleanup();
    saveHarness.tabs = null;
    saveHarness.canvases.clear();
    saveHarness.reportContext = false;
    saveHarness.editorTabs = null;
    saveHarness.keybindings = null;
    saveHarness.commands = null;
    saveHarness.realSaving = false;
    saveHarness.realChapterDirectory = false;
    saveHarness.renderPanels = false;
    saveHarness.directoryContainer = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const livePath = "chapters/卷一/0001_现稿.md";
  const recycled = {
    trashId: "old", chapterNumber: 1, title: "旧稿", wordCount: 2,
    relativePath: "chapters/0001_旧稿.md", volumeDirectory: null, deletedAt: "2026-12-06T00:00:00Z",
  };
  function liveChapter(): WorkbenchResourceNode {
    return { ...chapter("chapter:1"), title: "现稿", path: livePath, content: "磁盘现稿",
      metadata: { chapterNumber: 1, chapterPath: livePath, chapterContentHash: "live-hash" } };
  }
  function renderSavingChapter(onSave: IdeWorkbenchProps["onSave"], split = false) {
    saveHarness.realSaving = true;
    const node = liveChapter();
    const props = { bookId: "trash-guard-test", nodes: [node], selectedNode: null, onOpen: vi.fn(), onSave,
      openRequest: { bookId: "trash-guard-test", node, seq: 1 } };
    const view = render(<IdeWorkbench {...props} />);
    if (split) act(() => { saveHarness.editorTabs!.onSplitRight!(node.id); });
    return { view, props, node };
  }

  it("正文提及按条目身份打开角色卡，未保存稿纸仍挂载", async () => {
    stubHostWidth(1440);
    const { node } = renderSavingChapter(vi.fn());
    const editor = await screen.findByRole("textbox", { name: "测试正文" });
    fireEvent.change(editor, { target: { value: "老陈守着炉火。" } });
    act(() => saveHarness.canvases.get(node.id)!.onOpenEntityDrawer!("老陈", "chen-id"));
    expect(await screen.findByTestId("lore-companion-probe")).toBeTruthy();
    expect(saveHarness.loreCompanion?.openCardRequest?.entryId).toBe("chen-id");
    expect(editor).toHaveProperty("isConnected", true);
    expect(editor).toHaveProperty("value", "老陈守着炉火。");
  });
  it("角色与设定中打开世界地图，返回稿纸时不卸载脏稿和对话", async () => {
    stubHostWidth(1440);
    const onSave = vi.fn();
    const { view, props } = renderSavingChapter(onSave);
    const chat = await screen.findByTestId("ide-chat-pane");
    const editor = await screen.findByRole("textbox", { name: "测试正文" });
    fireEvent.change(editor, { target: { value: "未保存的地图场景" } });
    view.rerender(<IdeWorkbench {...props} activeZone="lore" />);
    fireEvent.click(await screen.findByRole("button", { name: "世界地图" }));
    expect((await screen.findByTestId("world-map-probe")).closest("[data-overlay-kind]")?.getAttribute("data-overlay-kind")).toBe("world-map");
    expect(saveHarness.worldMap).toMatchObject({ bookId: props.bookId, focusEntryId: null });
    expect(editor.closest("[inert]")).not.toBeNull();
    expect(screen.getByTestId("ide-chat-pane")).toBe(chat);

    fireEvent.click(screen.getByRole("button", { name: "回到稿纸" }));
    expect(screen.queryByTestId("world-map-probe")).toBeNull();
    expect(screen.getByRole("textbox", { name: "测试正文" })).toBe(editor);
    expect((editor as HTMLTextAreaElement).value).toBe("未保存的地图场景");
    expect(screen.getByTestId("ide-chat-pane")).toBe(chat);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("地图定位深链传入地点，从地图打开设定卡，切书清除原地图定位", async () => {
    stubHostWidth(1440);
    const props = { bookId: "book-1", nodes: [], selectedNode: null, onOpen: vi.fn(), onSave: vi.fn() };
    const deepLink = (seq: number) => ({ bookId: props.bookId, seq, target: { type: "world-map", entryId: "loc-1" } as const });
    const { rerender } = render(<IdeWorkbench {...props} activeZone="workflow" deepLinkRequest={deepLink(1)} />);
    expect(await screen.findByTestId("world-map-probe")).toBeTruthy();
    expect(saveHarness.worldMap).toMatchObject({ bookId: "book-1", focusEntryId: "loc-1" });

    rerender(<IdeWorkbench {...props} activeZone="write" deepLinkRequest={deepLink(2)} />);
    expect(await screen.findByTestId("world-map-probe")).toBeTruthy();
    act(() => { saveHarness.worldMap!.onOpenEntry!("loc-2", "渡口"); });
    expect((await screen.findByTestId("lore-companion-probe")).closest("[data-overlay-kind]")?.getAttribute("data-overlay-kind")).toBe("lore");
    expect(saveHarness.loreCompanion?.openCardRequest?.entryId).toBe("loc-2");

    rerender(<IdeWorkbench {...props} deepLinkRequest={deepLink(3)} />);
    expect(await screen.findByTestId("world-map-probe")).toBeTruthy();
    rerender(<IdeWorkbench {...props} bookId="book-2" deepLinkRequest={deepLink(3)} />);
    expect(screen.queryByTestId("world-map-probe")).toBeNull();
  });

  it("切质检隐藏主稿纸和分屏且不停自动保存，返回仍是原输入", async () => {
    saveHarness.renderPanels = true;
    const onSave = vi.fn().mockResolvedValue({ contentHash: "saved-hash" });
    renderSavingChapter(onSave, true);
    const editor = screen.getAllByRole("textbox", { name: "测试正文" })[0]!;
    fireEvent.change(editor, { target: { value: "立即切质检的输入" } });
    fireEvent.click(within(saveHarness.directoryContainer!).getByRole("button", { name: "事实核对" }));
    expect(screen.queryAllByRole("textbox", { name: "测试正文" })).toHaveLength(0);
    expect(editor).toHaveProperty("isConnected", true);
    expect(editor.closest("[inert]")).not.toBeNull();
    const saved = vi.fn();
    window.addEventListener("ide:save", saved, { once: true });
    try { saveHarness.keybindings!.save(); expect(saved).not.toHaveBeenCalled(); }
    finally { window.removeEventListener("ide:save", saved); }
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ id: "chapter:1" }), "立即切质检的输入", {
      expectedHash: "live-hash", previousText: "磁盘现稿",
    }), { timeout: 4_000 });
    fireEvent.click(screen.getByRole("button", { name: "回到稿纸" }));
    expect(screen.getAllByRole("textbox", { name: "测试正文" })[0] === editor).toBe(true);
    expect(editor).toHaveProperty("value", "立即切质检的输入");
    expect(saveHarness.editorTabs!.tabs[0]?.dirty).toBe(false);
  });

  it.each(["主稿纸", "分屏"])("回收与覆盖恢复拒绝%s的脏稿和在途保存", async (pane) => {
    saveHarness.renderPanels = true;
    saveHarness.realChapterDirectory = true;
    const waiting = deferred<{ contentHash: string }>();
    const onSave = vi.fn().mockReturnValue(waiting.promise);
    const network = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/old/restore")) return jsonResponse({ error: { code: "CHAPTER_TRASH_RESTORE_CONFLICT", message: "原章号已被占用" } }, 409);
      if (String(input).endsWith("/chapter-trash") && !init?.method) return jsonResponse({ entries: [recycled] });
      return jsonResponse({ entries: [], facts: [], changes: [], affectedBlueprints: [] });
    });
    vi.stubGlobal("fetch", network);
    renderSavingChapter(onSave, pane === "分屏");
    const dir = within(saveHarness.directoryContainer!);
    const editor = screen.getAllByRole("textbox", { name: "测试正文" }).at(-1)!;
    fireEvent.change(editor, { target: { value: "不能丢掉的稿件" } });
    fireEvent.click(dir.getByRole("button", { name: /将.*现稿移入回收站/ }));
    const move = dir.getByRole("button", { name: "移入回收站" });
    fireEvent.click(move);
    expect(dir.getByRole("alert").textContent).toMatch(/未保存.*先保存/);
    await act(async () => { fireEvent.click(screen.getAllByText("测试保存").at(-1)!); });
    expect(onSave).toHaveBeenCalledTimes(1);
    fireEvent.click(move);
    expect(dir.getByRole("alert").textContent).toMatch(/正在保存/);
    fireEvent.click(await dir.findByRole("button", { name: "回收站（1）" }));
    fireEvent.click(dir.getByRole("button", { name: "恢复" }));
    fireEvent.click(await dir.findByRole("button", { name: "覆盖恢复" }));
    expect(dir.getAllByRole("alert").some(alert => alert.textContent?.includes("正在保存"))).toBe(true);
    expect(network.mock.calls.filter(([input, init]) => /chapter-trash/u.test(String(input)) && init?.method === "POST")).toHaveLength(1);
    expect(editor).toHaveProperty("value", "不能丢掉的稿件");
    await act(async () => { waiting.resolve({ contentHash: "new-hash" }); });
  });

  it("移入请求期间只暂停目标；网络失败后解锁，彻底删除旧副本不碰活稿", async () => {
    saveHarness.renderPanels = true;
    saveHarness.realChapterDirectory = true;
    const failure = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/chapter-trash")) return init?.method === "POST" ? failure.promise : jsonResponse({ entries: [recycled] });
      if (String(input).endsWith("/old")) return jsonResponse({ entry: recycled });
      return jsonResponse({ entries: [], facts: [], changes: [] });
    }));
    const onSave = vi.fn();
    renderSavingChapter(onSave, true);
    const dir = within(saveHarness.directoryContainer!);
    fireEvent.click(dir.getByRole("button", { name: /将.*现稿移入回收站/ }));
    fireEvent.click(dir.getByRole("button", { name: "移入回收站" }));
    expect(screen.getAllByRole("textbox", { name: "测试正文" }).every(editor => (editor as HTMLTextAreaElement).readOnly)).toBe(true);
    const side = saveHarness.canvases.get("chapter:1")!;
    await expect(side.onSave(side.node!, "竞争写入")).rejects.toThrow(/回收站正在处理/);
    expect(onSave).not.toHaveBeenCalled();
    await act(async () => { failure.resolve(jsonResponse({ error: { message: "网络失败" } }, 500)); });
    expect(dir.getByRole("alert").textContent).toContain("网络失败");
    const editor = screen.getAllByRole("textbox", { name: "测试正文" })[0] as HTMLTextAreaElement;
    expect(editor.readOnly).toBe(false);
    fireEvent.change(editor, { target: { value: "清空回收站时的活稿" } });
    fireEvent.click(await dir.findByRole("button", { name: "回收站（1）" }));
    fireEvent.click(dir.getByRole("button", { name: "彻底删除" }));
    fireEvent.click(dir.getByRole("button", { name: "确认彻底删除" }));
    await waitFor(() => expect(dir.queryByRole("button", { name: "回收站（1）" })).toBeNull());
    expect(screen.getAllByRole("textbox", { name: "测试正文" })[0] === editor).toBe(true);
    expect(editor.value).toBe("清空回收站时的活稿");
    expect(saveHarness.editorTabs!.tabs[0]?.dirty).toBe(true);
  });

  it("移入成功只关闭实际路径的标签和分屏，同章号异路径的草稿保留", async () => {
    saveHarness.renderPanels = true;
    saveHarness.realChapterDirectory = true;
    saveHarness.realSaving = true;
    const moved = { ...recycled, relativePath: livePath };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/chapter-trash") && init?.method === "POST"
        ? jsonResponse({ entry: moved }) : jsonResponse({ entries: [], facts: [], changes: [] })));
    const target = liveChapter();
    const other = { ...target, id: "file:chapters/0001_另稿.md", path: "chapters/0001_另稿.md", title: "另稿",
      metadata: { chapterNumber: 1, chapterContentHash: "other-hash" } };
    const props = { bookId: "trash-path-test", nodes: [target, other], selectedNode: null, onOpen: vi.fn(), onSave: vi.fn() };
    const { rerender } = render(<IdeWorkbench {...props} openRequest={{ bookId: props.bookId, node: target, seq: 1 }} />);
    act(() => { saveHarness.editorTabs!.onSplitRight!(target.id); });
    rerender(<IdeWorkbench {...props} openRequest={{ bookId: props.bookId, node: other, seq: 2 }} />);
    const editor = screen.getAllByRole("textbox", { name: "测试正文" })[0] as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "同章号不同路径的草稿" } });
    const dir = within(saveHarness.directoryContainer!);
    fireEvent.click(dir.getByRole("button", { name: /将.*现稿移入回收站/ }));
    fireEvent.click(dir.getByRole("button", { name: "移入回收站" }));
    await waitFor(() => expect(saveHarness.editorTabs!.tabs.map(tab => tab.id)).toEqual([other.id]));
    expect(screen.queryByRole("button", { name: "关闭分屏" })).toBeNull();
    expect(editor.value).toBe("同章号不同路径的草稿");
    expect(editor.isConnected).toBe(true);
  });

  it("覆盖恢复读回实际替换的正文及修订标识后才解除主稿纸和分屏限制", async () => {
    saveHarness.renderPanels = true;
    saveHarness.realChapterDirectory = true;
    const readBack = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/chapter-trash")) return jsonResponse({ entries: [recycled] });
      if (url.endsWith("/old/restore")) return String(init?.body).includes("overwrite")
        ? jsonResponse({ entry: { ...recycled, displacedRelativePath: livePath } })
        : jsonResponse({ error: { code: "CHAPTER_TRASH_RESTORE_CONFLICT", message: "原章号已被占用" } }, 409);
      if (url.includes("/files/read")) return readBack.promise;
      return jsonResponse({ entries: [], facts: [], changes: [], affectedBlueprints: [] });
    }));
    const onSave = vi.fn().mockResolvedValue({ contentHash: "next-hash" });
    renderSavingChapter(onSave, true);
    const dir = within(saveHarness.directoryContainer!);
    fireEvent.click(await dir.findByRole("button", { name: "回收站（1）" }));
    fireEvent.click(dir.getByRole("button", { name: "恢复" }));
    fireEvent.click(await dir.findByRole("button", { name: "覆盖恢复" }));
    expect((screen.getAllByRole("textbox", { name: "测试正文" })[0] as HTMLTextAreaElement).readOnly).toBe(true);
    await act(async () => { readBack.resolve(jsonResponse({ content: "恢复的旧稿", chapterContentHash: "restored-hash" })); });
    const editors = screen.getAllByRole("textbox", { name: "测试正文" }) as HTMLTextAreaElement[];
    expect(editors.map(editor => editor.value)).toEqual(["恢复的旧稿", "恢复的旧稿"]);
    expect(editors.every(editor => !editor.readOnly)).toBe(true);
    fireEvent.change(editors[1]!, { target: { value: "恢复后新改稿" } });
    await act(async () => { fireEvent.click(screen.getAllByText("测试保存")[1]!); });
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ path: recycled.relativePath }), "恢复后新改稿", {
      expectedHash: "restored-hash", previousText: "恢复的旧稿",
    });
  });

  it("只接收最新涟漪回包；检查只展开并预填对话，切书后旧请求不影响新通知", async () => {
    const previews: Array<ReturnType<typeof deferred<Response>>> = [];
    const body: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/ripple-preview")) {
        const call = deferred<Response>();
        previews.push(call);
        body.push(JSON.parse(String(init?.body)));
        return call.promise;
      }
      return jsonResponse({ entries: [], facts: [], changes: [] });
    }));
    const onPrefillNarrator = vi.fn();
    const onSendToNarrator = vi.fn();
    const onSave = vi.fn().mockResolvedValue({ contentHash: "saved" });
    const first = liveChapter();
    const second = { ...first, id: "chapter:2", path: "chapters/0002_后续.md", metadata: { chapterNumber: 2 } };
    setupTabs([first, second], first.id);
    const props = { bookId: "ripple-a", nodes: [first, second], selectedNode: null, onOpen: vi.fn(), onSave, onSendToNarrator, onPrefillNarrator };
    const { rerender } = render(<IdeWorkbench {...props} />);
    const save = (node: WorkbenchResourceNode, text: string) => act(async () => {
      expect(await saveHarness.canvases.get(node.id)!.onSave(node, text, { previousText: "实际保存基准", expectedHash: "source" }))
        .toEqual({ contentHash: "saved" });
    });
    const reply = (index: number, impact = true) => act(async () => {
      previews[index]!.resolve(jsonResponse({ affectedBlueprints: impact ? [{ chapterNumber: 6, title: "未写章纲", sharedEntities: ["线索"] }] : [] }));
    });
    const notice = () => screen.queryByRole("complementary", { name: "后续章纲检查" });
    await save(first, "第一次保存");
    await save(second, "第二次保存");
    expect(body[0]).toEqual({ editedChapter: 1, updatedText: "第一次保存", previousText: "实际保存基准" });
    expect(onSave).toHaveBeenLastCalledWith(second, "第二次保存", { previousText: "实际保存基准", expectedHash: "source" });
    await reply(1);
    await reply(0);
    expect(notice()?.textContent).toContain("第 2 章已修改");
    if (screen.getByTestId("topbar-chat-toggle").getAttribute("aria-pressed") === "true") {
      fireEvent.click(screen.getByTestId("topbar-chat-toggle"));
    }
    fireEvent.click(within(notice()!).getByRole("button", { name: /让 AI 检查/ }));
    expect(onPrefillNarrator).toHaveBeenCalledWith(expect.stringContaining("第 6 章 未写章纲"));
    expect(onSendToNarrator).not.toHaveBeenCalled();
    expect(screen.getByTestId("topbar-chat-toggle").getAttribute("aria-pressed")).toBe("true");
    expect(notice()).toBeNull();
    await save(first, "预填后再次保存");
    await reply(2);
    expect(notice()?.textContent).toContain("第 1 章已修改");
    await save(first, "没有涟漪");
    await reply(3, false);
    expect(notice()).toBeNull();
    await save(first, "切书前保存");
    rerender(<IdeWorkbench {...props} bookId="ripple-b" />);
    rerender(<IdeWorkbench {...props} />);
    await reply(4);
    expect(notice()).toBeNull();
  });

  it("后台章节保存状态只更新自己的标签，不清除当前章节的 dirty 或替换会话上下文", () => {
    const nodes = [chapter("chapter:1"), chapter("chapter:2")];
    const setDirty = setupTabs(nodes, "chapter:2");
    const onCanvasContextChange = vi.fn();
    render(<IdeWorkbench nodes={nodes} selectedNode={null} onOpen={vi.fn()} onSave={vi.fn()} onCanvasContextChange={onCanvasContextChange} />);
    const background = saveHarness.canvases.get("chapter:1")!;
    expect(background.onCanvasContextChange).toBeTypeOf("function");
    act(() => background.onCanvasContextChange!({
      activeResourceId: "chapter:1", activeKind: "chapter", activeTabId: "chapter:1", dirty: false, contentPreview: "后台已保存正文",
    }));
    expect(setDirty).toHaveBeenLastCalledWith("chapter:1", false);
    expect(onCanvasContextChange).not.toHaveBeenCalled();
    act(() => saveHarness.canvases.get("chapter:2")!.onCanvasContextChange!({
      activeResourceId: "chapter:2", activeKind: "chapter", activeTabId: "chapter:2", dirty: true, contentPreview: "前台草稿",
    }));
    expect(setDirty).toHaveBeenLastCalledWith("chapter:2", true);
    expect(onCanvasContextChange).toHaveBeenLastCalledWith(expect.objectContaining({ activeTabId: "chapter:2", dirty: true }));
  });

  it("真实保存完成后更新已加载文件缓存；换书后的旧请求不能写入新书缓存", async () => {
    const nodes = [chapter("chapter:1")];
    setupTabs(nodes, "chapter:1");
    let finish!: () => void;
    const firstRequest = new Promise<void>((resolve) => { finish = resolve; });
    let finishOld!: () => void;
    const oldRequest = new Promise<void>((resolve) => { finishOld = resolve; });
    const onSave = vi.fn().mockReturnValueOnce(firstRequest).mockReturnValueOnce(oldRequest);
    const props = { nodes, selectedNode: null, onOpen: vi.fn(), onSave };
    const { rerender } = render(<IdeWorkbench {...props} bookId="book-a" />);
    await waitFor(() => expect(saveHarness.canvases.get("chapter:1")?.node?.content).toBe("甲书磁盘正文"));
    const first = saveHarness.canvases.get("chapter:1")!;
    const saving = first.onSave(first.node!, "甲书保存快照");
    expect(saveHarness.canvases.get("chapter:1")!.node!.content).toBe("甲书磁盘正文");
    await act(async () => { finish(); await saving; });
    expect(saveHarness.canvases.get("chapter:1")!.node!.content).toBe("甲书保存快照");

    const previous = saveHarness.canvases.get("chapter:1")!;
    const staleSave = previous.onSave(previous.node!, "甲书在途快照");
    rerender(<IdeWorkbench {...props} bookId="book-b" />);
    await waitFor(() => expect(saveHarness.canvases.get("chapter:1")?.node?.content).toBe("乙书磁盘正文"));
    await act(async () => { finishOld(); await staleSave; });
    expect(saveHarness.canvases.get("chapter:1")!.node!.content).toBe("乙书磁盘正文");
  });

  it("切换已挂载的标签会重新发布新前台上下文", () => {
    const nodes = [chapter("chapter:1"), chapter("chapter:2")];
    setupTabs(nodes, "chapter:2");
    saveHarness.reportContext = true;
    const onCanvasContextChange = vi.fn();
    const props = { nodes, selectedNode: null, onOpen: vi.fn(), onSave: vi.fn(), onCanvasContextChange };
    const { rerender } = render(<IdeWorkbench {...props} />);
    expect(onCanvasContextChange).toHaveBeenLastCalledWith(expect.objectContaining({ activeTabId: "chapter:2" }));
    saveHarness.tabs = { ...saveHarness.tabs!, activeTabId: "chapter:1" };
    rerender(<IdeWorkbench {...props} />);
    expect(onCanvasContextChange).toHaveBeenLastCalledWith(expect.objectContaining({ activeTabId: "chapter:1" }));
  });

  it.each(["标签", "快捷键", "命令面板", "全部", "其他", "右侧"])("%s关闭遇到未保存标签须等确认；取消保留正文", async (entry) => {
    const nodes = [chapter("chapter:1"), chapter("chapter:2")];
    setupTabs(nodes, "chapter:2");
    let decide!: (confirmed: boolean) => void;
    saveHarness.confirm.mockReturnValueOnce(new Promise<boolean>(resolve => { decide = resolve; }));
    render(<IdeWorkbench nodes={nodes} selectedNode={null} onOpen={vi.fn()} onSave={vi.fn()} />);
    act(() => {
      if (entry === "标签") saveHarness.editorTabs!.onClose("chapter:2");
      if (entry === "快捷键") saveHarness.keybindings!.closeTab();
      if (entry === "命令面板") saveHarness.commands!.closeAllTabs();
      if (entry === "全部") saveHarness.editorTabs!.onCloseAll!();
      if (entry === "其他") saveHarness.editorTabs!.onCloseOthers!("chapter:1");
      if (entry === "右侧") saveHarness.editorTabs!.onCloseRight!("chapter:1");
    });
    expect(saveHarness.confirm).toHaveBeenCalledTimes(1);
    expect(saveHarness.tabs!.closeTab).not.toHaveBeenCalled();
    expect(saveHarness.tabs!.closeAll).not.toHaveBeenCalled();
    expect(saveHarness.tabs!.closeOthers).not.toHaveBeenCalled();
    expect(saveHarness.tabs!.closeRight).not.toHaveBeenCalled();
    await act(async () => { decide(false); });
    expect(saveHarness.tabs!.closeTab).not.toHaveBeenCalled();
  });

  it("确认批量关闭只处理原目标，保留固定标签和弹窗等待期间新开的标签", async () => {
    const nodes = [chapter("chapter:1"), chapter("chapter:2")];
    setupTabs(nodes, "chapter:2");
    saveHarness.tabs!.tabs[0].pinned = true;
    let decide!: (confirmed: boolean) => void;
    saveHarness.confirm.mockReturnValueOnce(new Promise<boolean>(resolve => { decide = resolve; }));
    const props = { nodes, selectedNode: null, onOpen: vi.fn(), onSave: vi.fn() };
    const { rerender } = render(<IdeWorkbench {...props} />);
    act(() => { saveHarness.editorTabs!.onCloseAll!(); });
    saveHarness.tabs!.tabs.push({ ...saveHarness.tabs!.tabs[1], id: "chapter:3" });
    rerender(<IdeWorkbench {...props} />);
    await act(async () => { decide(true); });
    expect(saveHarness.tabs!.closeTab).toHaveBeenCalledExactlyOnceWith("chapter:2");
  });

  it("关闭确认等待期间切书后，旧确认不能关闭新书同编号标签", async () => {
    const nodes = [chapter("chapter:1")];
    setupTabs(nodes, "chapter:1");
    let decide!: (confirmed: boolean) => void;
    saveHarness.confirm.mockReturnValueOnce(new Promise<boolean>(resolve => { decide = resolve; }));
    const props = { nodes, selectedNode: null, onOpen: vi.fn(), onSave: vi.fn() };
    const { rerender } = render(<IdeWorkbench {...props} bookId="book-a" />);
    act(() => { saveHarness.editorTabs!.onClose("chapter:1"); });
    rerender(<IdeWorkbench {...props} bookId="book-b" />);
    await act(async () => { decide(true); });
    expect(saveHarness.tabs!.closeTab).not.toHaveBeenCalled();
  });

  it.each(["工作区", "写作设置"])("打开%s不再弹未保存确认：浮层覆盖稿纸，画布全程保活不卸载", async (entry) => {
    const nodes = [chapter("chapter:1")];
    setupTabs(nodes, "chapter:1");
    render(<IdeWorkbench bookId="book-a" nodes={nodes} selectedNode={null} onOpen={vi.fn()} onSave={vi.fn()} />);
    act(() => {
      if (entry === "工作区") saveHarness.keybindings!.switchView("characters-lore");
      else saveHarness.commands!.setShowSettings(true);
    });
    // 中栏浮层（设定/地图/拆书/工坊）只是盖在稿纸上，稿纸从不卸载，所以不再需要切视图前的未保存确认；
    // 侧栏视图切换也不再被拦截——工作区直接切过去，写作设置浮层则不动侧栏视图。
    expect(saveHarness.confirm).not.toHaveBeenCalled();
    expect(saveHarness.editorTabs!.activeView).toBe(entry === "工作区" ? "characters-lore" : "resources");
  });

  it.each(["工作区", "写作设置"])("真实标签在保存中收到新输入：打开%s不弹确认、稿纸不卸载，草稿照常重试失败保存", async (entry) => {
    saveHarness.realSaving = true;
    let finish!: () => void;
    const first = new Promise<void>(resolve => { finish = resolve; });
    const onSave = vi.fn().mockReturnValueOnce(first).mockRejectedValueOnce(new Error("临时保存失败")).mockResolvedValue(undefined);
    const node = { ...chapter("chapter:deferred"), metadata: undefined };
    render(<IdeWorkbench bookId="temporary-guard-book" nodes={[node]} selectedNode={null} onZoneChange={vi.fn()}
      openRequest={{ bookId: "temporary-guard-book", node, seq: 1 }} onOpen={vi.fn()} onSave={onSave}
      runtimeFetch={vi.fn(async (input: string) => input.includes("/files/read") ? { content: "原文" } : input.includes("narrative-memory/facts") ? { facts: [] } : { entries: [] })} />);
    await screen.findByLabelText("测试正文");
    fireEvent.change(screen.getByLabelText("测试正文"), { target: { value: "已发出的第一版" } });
    await act(async () => { fireEvent.click(screen.getByText("测试保存")); });
    fireEvent.change(screen.getByLabelText("测试正文"), { target: { value: "在途新输入" } });
    act(() => {
      if (entry === "工作区") saveHarness.keybindings!.switchView("characters-lore");
      else saveHarness.commands!.setShowSettings(true);
    });
    // 浮层不卸载稿纸：无确认弹窗，正文始终在 DOM 里（只是被盖住）。
    expect(saveHarness.confirm).not.toHaveBeenCalled();
    await act(async () => { finish(); });
    expect(screen.getByLabelText("测试正文")).toHaveProperty("value", "在途新输入");
    expect(saveHarness.editorTabs!.tabs[0].dirty).toBe(true);
    await act(async () => { fireEvent.click(screen.getByText("测试保存")); });
    expect(saveHarness.editorTabs!.tabs[0].dirty).toBe(true);
    expect(screen.getByLabelText("测试正文")).toHaveProperty("value", "在途新输入");
    await act(async () => { fireEvent.click(screen.getByText("测试保存")); });
    expect(onSave).toHaveBeenLastCalledWith(node, "在途新输入");
    expect(saveHarness.editorTabs!.tabs[0].dirty).toBe(false);
    // 再开浮层：草稿早已保存，纸面依旧保活在场。
    act(() => {
      if (entry === "工作区") saveHarness.keybindings!.switchView("characters-lore");
      else saveHarness.commands!.setShowSettings(true);
    });
    expect(saveHarness.confirm).not.toHaveBeenCalled();
    expect(screen.getByLabelText("测试正文")).toBeTruthy();
  });

  it("快捷键关闭真实标签在保存中收到新输入：取消后保留草稿并可重试失败保存", async () => {
    saveHarness.realSaving = true;
    let finish!: () => void;
    const first = new Promise<void>(resolve => { finish = resolve; });
    const onSave = vi.fn().mockReturnValueOnce(first).mockRejectedValueOnce(new Error("临时保存失败")).mockResolvedValue(undefined);
    const node = { ...chapter("chapter:deferred"), metadata: undefined };
    let decide!: (confirmed: boolean) => void;
    saveHarness.confirm.mockReturnValueOnce(new Promise<boolean>(resolve => { decide = resolve; }));
    render(<IdeWorkbench bookId="temporary-guard-book" nodes={[node]} selectedNode={null} onZoneChange={vi.fn()}
      openRequest={{ bookId: "temporary-guard-book", node, seq: 1 }} onOpen={vi.fn()} onSave={onSave}
      runtimeFetch={vi.fn(async (input: string) => input.includes("/files/read") ? { content: "原文" } : input.includes("narrative-memory/facts") ? { facts: [] } : { entries: [] })} />);
    await screen.findByLabelText("测试正文");
    fireEvent.change(screen.getByLabelText("测试正文"), { target: { value: "已发出的第一版" } });
    await act(async () => { fireEvent.click(screen.getByText("测试保存")); });
    fireEvent.change(screen.getByLabelText("测试正文"), { target: { value: "在途新输入" } });
    act(() => { saveHarness.keybindings!.closeTab(); });
    expect(saveHarness.confirm).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); decide(false); });
    expect(screen.getByLabelText("测试正文")).toHaveProperty("value", "在途新输入");
    expect(saveHarness.editorTabs!.tabs[0].dirty).toBe(true);
    await act(async () => { fireEvent.click(screen.getByText("测试保存")); });
    expect(saveHarness.editorTabs!.tabs[0].dirty).toBe(true);
    expect(screen.getByLabelText("测试正文")).toHaveProperty("value", "在途新输入");
    await act(async () => { fireEvent.click(screen.getByText("测试保存")); });
    expect(onSave).toHaveBeenLastCalledWith(node, "在途新输入");
    expect(saveHarness.editorTabs!.tabs[0].dirty).toBe(false);
    act(() => { saveHarness.keybindings!.closeTab(); });
    expect(saveHarness.confirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText("测试正文")).toBeNull();
  });

  it("关闭分屏也须确认其独立草稿，取消后仍保留分屏", async () => {
    const nodes = [chapter("chapter:1")];
    setupTabs(nodes, "chapter:1");
    render(<IdeWorkbench nodes={nodes} selectedNode={null} onOpen={vi.fn()} onSave={vi.fn()} />);
    act(() => { saveHarness.editorTabs!.onSplitRight!("chapter:1"); });
    act(() => saveHarness.canvases.get("chapter:1")!.onCanvasContextChange!({
      activeResourceId: "chapter:1", activeKind: "chapter", activeTabId: "chapter:1", dirty: true, contentPreview: "分屏新输入",
    }));
    saveHarness.confirm.mockResolvedValueOnce(false);
    await act(async () => { fireEvent.click(screen.getByTitle("关闭分屏")); });
    expect(saveHarness.confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByTitle("关闭分屏")).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByTitle("关闭分屏")); });
    expect(screen.queryByTitle("关闭分屏")).toBeNull();
  });

  it("宿主离开守卫实时读取真实草稿，取消返回 false，明确确认或保存完成返回 true", async () => {
    saveHarness.realSaving = true;
    let finish!: () => void;
    const first = new Promise<void>(resolve => { finish = resolve; });
    const onSave = vi.fn().mockReturnValueOnce(first).mockResolvedValue(undefined);
    const node = { ...chapter("chapter:host-guard"), metadata: undefined };
    const onBeforeLeaveChange = vi.fn<NonNullable<IdeWorkbenchProps["onBeforeLeaveChange"]>>();
    render(<IdeWorkbench bookId="temporary-host-guard" nodes={[node]} selectedNode={null}
      openRequest={{ bookId: "temporary-host-guard", node, seq: 1 }} onOpen={vi.fn()} onSave={onSave}
      onBeforeLeaveChange={onBeforeLeaveChange} />);
    await screen.findByLabelText("测试正文");
    expect(onBeforeLeaveChange).toHaveBeenCalledTimes(1);
    const guard = onBeforeLeaveChange.mock.calls[0][0]!;
    await expect(guard()).resolves.toBe(true);
    expect(saveHarness.confirm).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("测试正文"), { target: { value: "请求中的第一版" } });
    await act(async () => { fireEvent.click(screen.getByText("测试保存")); });
    fireEvent.change(screen.getByLabelText("测试正文"), { target: { value: "离开前的新输入" } });
    let decide!: (confirmed: boolean) => void;
    saveHarness.confirm.mockReturnValueOnce(new Promise<boolean>(resolve => { decide = resolve; }));
    let leaving!: Promise<boolean>;
    act(() => { leaving = guard(); });
    // 重复导航不能叠加确认，也不能绕过正在等待的确认。
    await expect(guard()).resolves.toBe(false);
    expect(saveHarness.confirm).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); decide(false); await expect(leaving).resolves.toBe(false); });
    expect(screen.getByLabelText("测试正文")).toHaveProperty("value", "离开前的新输入");
    expect(saveHarness.editorTabs!.tabs[0].dirty).toBe(true);
    await expect(guard()).resolves.toBe(true);
    expect(saveHarness.confirm).toHaveBeenCalledTimes(2);
    await act(async () => { fireEvent.click(screen.getByText("测试保存")); });
    await expect(guard()).resolves.toBe(true);
    expect(saveHarness.confirm).toHaveBeenCalledTimes(2);
    expect(onBeforeLeaveChange).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("宿主离开确认包含独立分屏草稿及后台标签（后台 dirty=%s）", async (backgroundDirty) => {
    const nodes = [chapter("后台章节"), chapter("前台章节"), chapter("分屏章节")];
    setupTabs(nodes, "前台章节");
    saveHarness.tabs!.tabs.forEach(tab => { tab.dirty = backgroundDirty && tab.id === "后台章节"; });
    const onBeforeLeaveChange = vi.fn<NonNullable<IdeWorkbenchProps["onBeforeLeaveChange"]>>();
    render(<IdeWorkbench nodes={nodes} selectedNode={null} onOpen={vi.fn()} onSave={vi.fn()}
      onBeforeLeaveChange={onBeforeLeaveChange} />);
    const guard = onBeforeLeaveChange.mock.calls[0][0]!;
    act(() => { saveHarness.editorTabs!.onSplitRight!("分屏章节"); });
    act(() => saveHarness.canvases.get("分屏章节")!.onCanvasContextChange!({
      activeResourceId: "分屏章节", activeKind: "chapter", activeTabId: "分屏章节", dirty: true, contentPreview: "独立分屏草稿",
    }));
    saveHarness.confirm.mockResolvedValueOnce(false);
    await expect(guard()).resolves.toBe(false);
    expect(saveHarness.confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: backgroundDirty ? "「后台章节」「分屏章节」有未保存的修改" : "「分屏章节」有未保存的修改",
    }));
  });

  it.each(["换书", "换书再返回", "卸载", "更换注册回调", "撤销注册"])("宿主守卫在%s后清空注册，旧确认即使同意也不能放行", async (change) => {
    const nodes = [chapter("chapter:1")];
    setupTabs(nodes, "chapter:1");
    const onBeforeLeaveChange = vi.fn<NonNullable<IdeWorkbenchProps["onBeforeLeaveChange"]>>();
    const props = { nodes, selectedNode: null, onOpen: vi.fn(), onSave: vi.fn(), onBeforeLeaveChange };
    const { rerender, unmount } = render(<IdeWorkbench {...props} bookId="book-a" />);
    const guard = onBeforeLeaveChange.mock.calls[0][0]!;
    let decide!: (confirmed: boolean) => void;
    saveHarness.confirm.mockReturnValueOnce(new Promise<boolean>(resolve => { decide = resolve; }));
    let leaving!: Promise<boolean>;
    act(() => { leaving = guard(); });
    if (change === "卸载") unmount();
    else if (change === "更换注册回调") rerender(<IdeWorkbench {...props} bookId="book-a" onBeforeLeaveChange={vi.fn()} />);
    else if (change === "撤销注册") rerender(<IdeWorkbench {...props} bookId="book-a" onBeforeLeaveChange={undefined} />);
    else {
      rerender(<IdeWorkbench {...props} bookId="book-b" />);
      if (change === "换书再返回") rerender(<IdeWorkbench {...props} bookId="book-a" />);
    }
    expect(onBeforeLeaveChange).toHaveBeenCalledWith(null);
    await expect(guard()).resolves.toBe(false);
    await act(async () => { decide(true); await expect(leaving).resolves.toBe(false); });
    expect(saveHarness.confirm).toHaveBeenCalledTimes(1);
  });
});


describe("IdeWorkbench 静默交互修复", () => {
  function makeTabs(tab: { id: string; kind: string; view: string }) {
    saveHarness.tabs = {
      tabs: [{ id: tab.id, nodeId: tab.id, title: tab.id, dirty: false, kind: tab.kind, view: tab.view }],
      activeTabId: tab.id,
      setDirty: vi.fn(), openTab: vi.fn(), activateTab: vi.fn(), closeTab: vi.fn(), closeOthers: vi.fn(),
      closeAll: vi.fn(), closeSaved: vi.fn(), closeRight: vi.fn(), togglePin: vi.fn(), reorderTabs: vi.fn(),
      hasDirtyTabs: () => false,
    } as unknown as UseIdeTabsReturn;
  }

  beforeEach(() => {
    saveHarness.confirm.mockReset().mockResolvedValue(true);
    saveHarness.alert.mockReset().mockResolvedValue(undefined);
    // 章节目录里的原始文件树只在书里有文件时出现；给一个文件，文件树操作才有入口。
    saveHarness.fileTreeNodes = [{
      id: "file:notes/readme.md",
      kind: "file",
      title: "readme.md",
      capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: false, apply: false },
      metadata: { isFile: true, filePath: "notes/readme.md" },
    }];
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ content: "磁盘正文", entries: [], facts: [], changes: [] })));
  });

  afterEach(() => {
    cleanup();
    saveHarness.tabs = null;
    saveHarness.canvases.clear();
    saveHarness.editorTabs = null;
    saveHarness.commands = null;
    saveHarness.resourceTrees.length = 0;
    saveHarness.fileTreeNodes = [];
    saveHarness.renderPanels = false;
    saveHarness.bookCreationReminder = null;
    vi.mocked(toast).mockClear();
    vi.unstubAllGlobals();
  });

  it("章节目录底部挂载立书五步提醒条，只透传鉴权取数", async () => {
    stubHostWidth(1440);
    saveHarness.renderPanels = true;
    const onSendToNarrator = vi.fn();
    const runtimeFetch = vi.fn(async () => ({}));
    render(<IdeWorkbench bookId="book-1" nodes={[]} selectedNode={null} onOpen={vi.fn()} onSave={vi.fn()} onSendToNarrator={onSendToNarrator} runtimeFetch={runtimeFetch} />);
    await screen.findByTestId("ide-workbench");
    await waitFor(() => expect(saveHarness.bookCreationReminder).toBeTruthy());
    expect(saveHarness.bookCreationReminder?.bookId).toBe("book-1");
    expect(saveHarness.bookCreationReminder).not.toHaveProperty("onSendToNarrator");
    expect(saveHarness.bookCreationReminder?.fetchImpl).toBe(runtimeFetch);
  });

  it("「在侧边打开」先读正文写入缓存再分屏，而不是开一片空白", async () => {
    stubHostWidth(1440);
    saveHarness.renderPanels = true;
    render(<IdeWorkbench bookId="book-1" nodes={[]} selectedNode={null} onOpen={vi.fn()} onSave={vi.fn()} />);
    await screen.findByTestId("ide-workbench");
    const treeProps = saveHarness.resourceTrees.at(-1)!;
    expect(treeProps.onAction).toBeTypeOf("function");
    const fileNode: WorkbenchResourceNode = {
      id: "file:notes/a.md",
      kind: "file",
      title: "a.md",
      capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: false, apply: false },
      metadata: { isFile: true, filePath: "notes/a.md" },
    };
    act(() => { void treeProps.onAction!({ type: "open-side", node: fileNode }); });
    await waitFor(() => expect(screen.queryByTitle("关闭分屏")).toBeTruthy());
    const urls = vi.mocked(globalThis.fetch).mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.includes("/api/books/book-1/files/read"))).toBe(true);
  });

  it("「在侧边打开」读文件失败时弹出错误提示，不静默", async () => {
    stubHostWidth(1440);
    saveHarness.renderPanels = true;
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      if (String(input).includes("/files/read")) throw new Error("网络中断");
      return jsonResponse({ content: "磁盘正文", entries: [], facts: [], changes: [] });
    });
    render(<IdeWorkbench bookId="book-1" nodes={[]} selectedNode={null} onOpen={vi.fn()} onSave={vi.fn()} />);
    await screen.findByTestId("ide-workbench");
    const treeProps = saveHarness.resourceTrees.at(-1)!;
    const fileNode: WorkbenchResourceNode = {
      id: "file:notes/a.md",
      kind: "file",
      title: "a.md",
      capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: false, apply: false },
      metadata: { isFile: true, filePath: "notes/a.md" },
    };
    act(() => { void treeProps.onAction!({ type: "open-side", node: fileNode }); });
    await waitFor(() => expect(saveHarness.alert).toHaveBeenCalledWith(expect.objectContaining({ title: "在侧边打开失败" })));
    expect(screen.queryByTitle("关闭分屏")).toBeNull();
  });

  /** 文件树新建与复制粘贴以 create 意图写入：重名时服务端拒绝，界面原样展示服务端说明，不覆盖已有文件。 */
  describe("文件树新建 / 复制粘贴不覆盖已有文件", () => {
    const existsExplanation = "发生了什么：notes/a.md 已经存在，这次新建 / 粘贴没有写入。\n为什么要看：……\n建议怎么做：换一个文件名再试";
    const dirNode: WorkbenchResourceNode = {
      id: "dir:notes",
      kind: "file",
      title: "notes",
      capabilities: { open: false, readonly: false, unsupported: false, edit: false, delete: false, apply: false },
      metadata: { isDirectory: true, filePath: "notes" },
    };
    const fileNode: WorkbenchResourceNode = {
      id: "file:story/a.md",
      kind: "file",
      title: "a.md",
      capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: false, apply: false },
      metadata: { isFile: true, filePath: "story/a.md" },
    };

    function stubFilesGateway(conflict: boolean) {
      stubHostWidth(1440);
      saveHarness.renderPanels = true;
      vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/api/books/book-1/files") && init?.method === "PUT") {
          return conflict
            ? new Response(JSON.stringify({ code: "WORKSPACE_PATH_EXISTS", error: existsExplanation }), { status: 409, headers: { "content-type": "application/json" } })
            : jsonResponse({ path: "ok" });
        }
        if (url.includes("/files/read")) return jsonResponse({ path: "story/a.md", content: "源文件正文" });
        return jsonResponse({ content: "", entries: [], facts: [], changes: [] });
      });
    }

    function putBodies(): Array<Record<string, unknown>> {
      return vi.mocked(globalThis.fetch).mock.calls
        .filter(([input, init]) => String(input).endsWith("/api/books/book-1/files") && init?.method === "PUT")
        .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
    }

    it("新建文件带 create 意图；重名时弹出服务端说明", async () => {
      stubFilesGateway(true);
      render(<IdeWorkbench bookId="book-1" nodes={[]} selectedNode={null} onOpen={vi.fn()} onSave={vi.fn()} />);
      await screen.findByTestId("ide-workbench");
      const treeProps = saveHarness.resourceTrees.at(-1)!;
      await act(async () => { await treeProps.onAction!({ type: "create-file", node: dirNode, name: "a.md" }); });
      expect(putBodies()).toEqual([{ path: "notes/a.md", content: "", mode: "create" }]);
      expect(saveHarness.alert).toHaveBeenCalledWith(expect.objectContaining({ title: "操作失败", description: existsExplanation }));
    });

    it("复制粘贴带 create 意图，目标重名时不覆盖", async () => {
      stubFilesGateway(true);
      render(<IdeWorkbench bookId="book-1" nodes={[]} selectedNode={null} onOpen={vi.fn()} onSave={vi.fn()} />);
      await screen.findByTestId("ide-workbench");
      await act(async () => { await saveHarness.resourceTrees.at(-1)!.onAction!({ type: "copy", node: fileNode }); });
      await act(async () => { await saveHarness.resourceTrees.at(-1)!.onAction!({ type: "paste", node: dirNode }); });
      expect(putBodies()).toEqual([{ path: "notes/a.md", content: "源文件正文", mode: "create" }]);
      expect(saveHarness.alert).toHaveBeenCalledWith(expect.objectContaining({ title: "操作失败", description: existsExplanation }));
    });
  });

  /**
   * D6：建书收尾发给叙述者失败时必须让作者看见。
   *
   * 原先末尾是 `.catch(() => undefined)`：四步编排（推荐技能、确认启用、追问设定、写入经纬）
   * 被静默丢弃，而工作台已经刷新、设定也已经落库，界面上看不出任何区别——
   * 作者以为已经交给叙述者了。这里钉住「失败要 toast 说明，并且说清去哪补」。
   */
  it("建书收尾发送失败时提示作者，不静默丢弃编排步骤", async () => {
    // renderPanels 关着时 canvas 仍会被 mock 记录到 saveHarness.canvases（其余用例依赖这一点），
    // 所以这里不需要真渲染面板，用 book:1 这个节点取回 props 即可。
    const node: WorkbenchResourceNode = {
      id: "book:1", kind: "book", title: "测试书", content: "",
      capabilities: { open: true, readonly: false, unsupported: false, edit: false, delete: false, apply: false },
    };
    makeTabs({ id: "book:1", kind: "book", view: "resources" });
    const onSendToNarrator = vi.fn().mockRejectedValue(new Error("叙述者会话已断开"));
    render(<IdeWorkbench bookId="book-1" nodes={[node]} selectedNode={node} onOpen={vi.fn()} onSave={vi.fn()} onSendToNarrator={onSendToNarrator} />);

    const canvas = saveHarness.canvases.get("book:1")!;
    expect(canvas.onGuideComplete).toBeTypeOf("function");
    act(() => { canvas.onGuideComplete!({ bookTitle: "测试书" } as never); });

    await waitFor(() => expect(onSendToNarrator).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(vi.mocked(toast)).toHaveBeenCalled());
    const [message, level] = vi.mocked(toast).mock.calls.at(-1)!;
    expect(level).toBe("error");
    expect(String(message)).toContain("建书设定已保存");
    expect(String(message)).toContain("叙述者会话已断开");
    // 说清去哪补，而不是只报错。
    expect(String(message)).toContain("手动");
  });

  it("建书收尾发送成功时不弹任何提示", async () => {
    const node: WorkbenchResourceNode = {
      id: "book:1", kind: "book", title: "测试书", content: "",
      capabilities: { open: true, readonly: false, unsupported: false, edit: false, delete: false, apply: false },
    };
    makeTabs({ id: "book:1", kind: "book", view: "resources" });
    const onSendToNarrator = vi.fn().mockResolvedValue(undefined);
    render(<IdeWorkbench bookId="book-1" nodes={[node]} selectedNode={node} onOpen={vi.fn()} onSave={vi.fn()} onSendToNarrator={onSendToNarrator} />);

    act(() => { saveHarness.canvases.get("book:1")!.onGuideComplete!({ bookTitle: "测试书" } as never); });

    await waitFor(() => expect(onSendToNarrator).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast)).not.toHaveBeenCalled();
  });

  it("按章号跳转找不到章文件时 toast 提示，不再静默 miss；找得到时照常打开", async () => {
    const chapter: WorkbenchResourceNode = {
      id: "chapter:1",
      kind: "chapter",
      title: "第 1 章 雨夜",
      content: "正文",
      capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: false, apply: false },
      metadata: { isFile: true, isChapter: true, chapterNumber: 1, filePath: "chapters/卷01/0001_雨夜.md" },
    };
    makeTabs({ id: "chapter:1", kind: "chapter", view: "resources" });
    render(<IdeWorkbench nodes={[chapter]} selectedNode={null} onOpen={vi.fn()} onSave={vi.fn()} />);
    await waitFor(() => expect(saveHarness.canvases.get("chapter:1")).toBeTruthy());

    act(() => { saveHarness.canvases.get("chapter:1")!.onJumpToChapter!(99); });
    expect(vi.mocked(toast)).toHaveBeenCalledWith("找不到第 99 章的章文件", expect.any(String));

    act(() => { saveHarness.canvases.get("chapter:1")!.onJumpToChapter!(1); });
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(saveHarness.tabs!.openTab).toHaveBeenCalledWith("chapter:1", expect.any(String), "chapter", "resources"));
  });

  it("命令面板不再代发导入或拆书请求", () => {
    render(<IdeWorkbench nodes={[]} selectedNode={null} onOpen={vi.fn()} onSave={vi.fn()} onSendToNarrator={vi.fn()} />);
    expect(saveHarness.commands).not.toHaveProperty("openImportWizard");
    expect(saveHarness.commands).not.toHaveProperty("sendToNarrator");
  });

  it("命令面板与宿主 focusRequest 落到右栏「大纲与伏笔」的对应页签；章后事实落到「手机与体检」", async () => {
    saveHarness.renderPanels = true;
    saveHarness.progression = null;
    const runtimeFetch = vi.fn(async (input: string) => {
      if (input.includes("/jingwei/entries")) {
        return { entries: [{ id: "t1", title: "前史", category: "timeline", contentMd: "" }, { id: "c1", title: "韩立", category: "characters", contentMd: "" }] };
      }
      if (input.includes("narrative-memory/facts")) return { facts: [] };
      return {};
    });
    const onZoneChange = vi.fn();
    const baseProps = { bookId: "book-1", nodes: [], selectedNode: null, onOpen: vi.fn(), onSave: vi.fn(), runtimeFetch, onZoneChange, activeZone: "outline" as const };
    const { rerender } = render(<IdeWorkbench {...baseProps} />);
    await screen.findByTestId("ide-workbench");
    await waitFor(() => expect(saveHarness.commands?.openStorylineTab).toBeTypeOf("function"));
    // 极简三栏：outline 分区在中栏浮层展开「大纲与伏笔」，右栏保持纯 AI 对话；命令面板定位以 seq 递增的 initialView 驱动。
    await waitFor(() => expect(saveHarness.progression).toBeTruthy());
    expect(screen.getByTestId("center-overlay").getAttribute("data-overlay-kind")).toBe("outline-fullscreen");
    onZoneChange.mockClear();

    act(() => { saveHarness.commands!.openStorylineTab!("foreshadowing"); });
    await waitFor(() => expect(saveHarness.progression?.initialView).toMatchObject({ view: "clues", seq: 1 }));
    expect(onZoneChange).toHaveBeenCalledWith("outline");
    expect(screen.getByTestId("center-overlay").getAttribute("data-overlay-kind")).toBe("outline-fullscreen");

    act(() => { saveHarness.commands!.openStorylineTab!("timeline"); });
    await waitFor(() => expect(saveHarness.progression?.initialView).toMatchObject({ view: "timeline", seq: 2 }));

    // 章后事实类定位：关闭中栏浮层并切到事实核对/事实视图，画布 seq 不再前进。
    act(() => { saveHarness.commands!.openStorylineTab!("memory"); });
    await waitFor(() => expect(screen.queryByTestId("center-overlay")).toBeNull());
    expect(onZoneChange).toHaveBeenCalledWith("write");

    rerender(<IdeWorkbench {...baseProps} focusRequest={{ bookId: "book-1", tab: "chapter-summaries", seq: 1 }} />);
    await waitFor(() => expect(saveHarness.progression?.initialView).toMatchObject({ view: "clues", seq: 3 }));
    // 别的书的请求不认
    rerender(<IdeWorkbench {...baseProps} focusRequest={{ bookId: "book-2", tab: "timeline", seq: 2 }} />);
    expect(saveHarness.progression?.initialView).toMatchObject({ view: "clues", seq: 3 });
  });

  it("极简三栏中栏浮层（角色与设定 / 大纲与伏笔）：浮层与主体占满中栏宽高，右栏纯 AI 对话保活，回到稿纸后干净收起", async () => {
    stubHostWidth(1440);
    saveHarness.renderPanels = true;
    saveHarness.loreCompanion = null;
    const runtimeFetch = vi.fn(async () => ({}));
    render(<IdeWorkbench bookId="book-1" nodes={[]} selectedNode={null} onOpen={vi.fn()} onSave={vi.fn()} runtimeFetch={runtimeFetch} />);
    await screen.findByTestId("ide-chat-pane");
    await waitFor(() => expect(saveHarness.chapterDirectory?.onOpenLore).toBeTypeOf("function"));

    act(() => { saveHarness.chapterDirectory!.onOpenLore!(); });
    const overlay = await screen.findByTestId("center-overlay");
    expect(overlay.getAttribute("data-overlay-kind")).toBe("lore");
    for (const cls of ["absolute", "inset-0", "flex", "flex-col", "min-w-0"]) expect(overlay.classList.contains(cls)).toBe(true);
    const body = screen.getByTestId("center-overlay-body");
    expect(body.parentElement).toBe(overlay);
    for (const cls of ["flex-1", "min-h-0", "min-w-0", "overflow-hidden"]) expect(body.classList.contains(cls)).toBe(true);
    const probe = await screen.findByTestId("lore-companion-probe");
    expect(body.contains(probe)).toBe(true);
    expect(screen.getByTestId("ide-chat-pane")).toBeTruthy();

    fireEvent.click(screen.getByTestId("center-overlay-back"));
    await waitFor(() => expect(screen.queryByTestId("center-overlay")).toBeNull());
    expect(screen.getByTestId("ide-chat-pane")).toBeTruthy();
  });

  it("书内顶栏直接打开本书拆书与练笔中栏浮层", async () => {
    const onZoneChange = vi.fn();
    const props = { bookId: "book-1", nodes: [], selectedNode: null, onOpen: vi.fn(), onSave: vi.fn(), onZoneChange };
    const view = render(<IdeWorkbench {...props} activeZone="write" />);
    fireEvent.click(await screen.findByRole("button", { name: "拆书与练笔" }));
    expect(onZoneChange).toHaveBeenCalledWith("dissect");
    view.rerender(<IdeWorkbench {...props} activeZone="dissect" />);
    expect((await screen.findByTestId("center-overlay")).getAttribute("data-overlay-kind")).toBe("dissect");
    await screen.findByTestId("dissect-probe");
    expect(saveHarness.dissect?.bookId).toBe("book-1");
  });

  it("开书向导可从本书设置重新作为独立中栏浮层打开，不受已有章节影响，返回后回到稿纸", async () => {
    const runtimeFetch = vi.fn(async () => ({}));
    render(
      <IdeWorkbench
        bookId="book-1"
        nodes={[{ id: "chapter:1", title: "第1章", kind: "chapter", content: "已有正文", metadata: { chapterNumber: 1 } }]}
        selectedNode={null}
        onOpen={vi.fn()}
        onSave={vi.fn()}
        runtimeFetch={runtimeFetch}
        projectSettingsSlot={<div data-testid="project-slot" />}
        activeZone="settings"
      />,
    );
    const settingsOverlay = await screen.findByTestId("center-overlay");
    expect(await screen.findByTestId("project-slot")).toBeTruthy();
    expect(settingsOverlay.getAttribute("data-overlay-kind")).toBe("settings");
    const reopenBtn = await screen.findByTestId("reopen-new-book-guide-btn");
    fireEvent.click(reopenBtn);
    await waitFor(() => expect(screen.getByTestId("center-overlay").getAttribute("data-overlay-kind")).toBe("new-book-guide"));
    fireEvent.click(screen.getByTestId("center-overlay-back"));
    await waitFor(() => expect(screen.queryByTestId("center-overlay")).toBeNull());
  });

  it("重开向导完成后刷新工作台，并把同一份技能建议交给本书叙述者", async () => {
    const onGuideComplete = vi.fn();
    const onSendToNarrator = vi.fn(async () => undefined);
    render(
      <IdeWorkbench
        bookId="book-1"
        nodes={[]}
        selectedNode={null}
        onOpen={vi.fn()}
        onSave={vi.fn()}
        onGuideComplete={onGuideComplete}
        onSendToNarrator={onSendToNarrator}
        activeZone="settings"
      />,
    );
    fireEvent.click(await screen.findByTestId("reopen-new-book-guide-btn"));
    fireEvent.click(await screen.findByRole("button", { name: "完成测试向导" }));
    expect(screen.queryByTestId("center-overlay")).toBeNull();
    expect(onGuideComplete).toHaveBeenCalledTimes(1);
    expect(onSendToNarrator).toHaveBeenCalledOnce();
    expect(onSendToNarrator).toHaveBeenCalledWith(expect.stringContaining("写开头"));
  });

  it("拆书库全屏浮层内可在「拆书笔记 / 刻意练笔」间切换，练笔工坊拿到同一套取数与叙述者回调", async () => {
    saveHarness.dissect = null;
    saveHarness.practice = null;
    const runtimeFetch = vi.fn(async () => ({}));
    const onSendToNarrator = vi.fn();
    const onPrefillNarrator = vi.fn();
    render(<IdeWorkbench bookId="book-1" nodes={[]} selectedNode={null} onOpen={vi.fn()} onSave={vi.fn()} runtimeFetch={runtimeFetch} onSendToNarrator={onSendToNarrator} onPrefillNarrator={onPrefillNarrator} onZoneChange={vi.fn()} activeZone="dissect" />);
    const overlay = await screen.findByTestId("center-overlay");
    expect(overlay.getAttribute("data-overlay-kind")).toBe("dissect");
    expect(await screen.findByTestId("dissect-probe")).toBeTruthy();
    expect(screen.queryByTestId("practice-probe")).toBeNull();
    expect(screen.getByTestId("dissect-overlay-mode-dissect").getAttribute("aria-selected")).toBe("true");

    fireEvent.click(screen.getByTestId("dissect-overlay-mode-practice"));
    expect(await screen.findByTestId("practice-probe")).toBeTruthy();
    expect(screen.queryByTestId("dissect-probe")).toBeNull();
    expect(screen.getByTestId("dissect-overlay-mode-practice").getAttribute("aria-selected")).toBe("true");
    expect(saveHarness.practice?.bookId).toBe("book-1");
    expect(screen.getByTestId("dissect-overlay-mode-personal")).toBeTruthy();
    expect(saveHarness.practice?.onSendToNarrator).toBe(onSendToNarrator);
    await saveHarness.practice?.fetchJson?.("/api/books/book-1/practice/sessions");
    expect(runtimeFetch).toHaveBeenCalledWith("/api/books/book-1/practice/sessions", undefined);

    fireEvent.click(screen.getByTestId("dissect-overlay-mode-personal"));
    expect(await screen.findByTestId("dissect-probe")).toBeTruthy();
    expect(saveHarness.dissect?.personal).toBe(true);
    expect(saveHarness.dissect?.onSendToNarrator).toBe(onSendToNarrator);
    act(() => saveHarness.dissect?.onPrefillNarrator?.("引用原文"));
    expect(onPrefillNarrator).toHaveBeenCalledWith("引用原文");
    expect(onSendToNarrator).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("dissect-overlay-mode-dissect"));
    expect(saveHarness.dissect?.personal).toBe(false);
  });

  it("全局入口可直接进练笔或指定拆书文档，不依赖浮层先挂载", async () => {
    const props = { bookId: "book-1", nodes: [], selectedNode: null, onOpen: vi.fn(), onSave: vi.fn(), activeZone: "dissect" as const };
    const path = "story/dissect/样书/报告.md";
    const { rerender } = render(<IdeWorkbench {...props} dissectMode="practice" />);
    expect(await screen.findByTestId("practice-probe")).toBeTruthy();
    rerender(<IdeWorkbench {...props} dissectDocPath={path} />);
    expect(await screen.findByTestId("dissect-probe")).toBeTruthy();
    expect(saveHarness.dissect).toMatchObject({ bookId: "book-1", openDocPath: path });
  });

  it("拆书笔记未保存时，切换练笔或回稿纸先请求确认", async () => {
    saveHarness.confirm.mockResolvedValue(false);
    render(<IdeWorkbench bookId="book-1" nodes={[]} selectedNode={null} onOpen={vi.fn()} onSave={vi.fn()} activeZone="dissect" />);
    await screen.findByTestId("dissect-probe");
    act(() => saveHarness.dissect?.onDirtyChange?.("未保存的逐章笔记"));
    fireEvent.click(screen.getByTestId("dissect-overlay-mode-practice"));
    await waitFor(() => expect(saveHarness.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining("未保存的逐章笔记") })));
    expect(screen.queryByTestId("practice-probe")).toBeNull();
    await act(async () => fireEvent.click(screen.getByTestId("center-overlay-back")));
    expect(saveHarness.confirm).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("dissect-probe")).toBeTruthy();
  });

  it("P0 导航链路：脏稿跨人物·地图·伏笔往返保留，同目标重复定位递增 seq，跨章脏稿保存失败留在原处、成功后定位原句，切书清空旧上下文", async () => {
    saveHarness.realSaving = true;
    saveHarness.renderPanels = true;
    const ch1: WorkbenchResourceNode = {
      id: "chapter:1",
      kind: "chapter",
      title: "第1章 雾桥",
      content: "第一章初始稿",
      path: "chapters/0001_雾桥.md",
      metadata: { bookId: "book-p0", chapterNumber: 1, chapterContentHash: "hash-1", detailSource: "detail" },
      capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: true, apply: false },
    };
    const ch2: WorkbenchResourceNode = {
      id: "chapter:2",
      kind: "chapter",
      title: "第2章 潮声",
      content: "第二章正文含断桥七号墩原句",
      path: "chapters/0002_潮声.md",
      metadata: { bookId: "book-p0", chapterNumber: 2, chapterContentHash: "hash-2", detailSource: "detail" },
      capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: true, apply: false },
    };

    const onSave = vi.fn()
      .mockRejectedValueOnce(new Error("模拟磁盘写入失败"))
      .mockResolvedValue({ contentHash: "hash-1-saved" });

    let finishBookALore!: (val: unknown) => void;
    const slowBookALore = new Promise((resolve) => { finishBookALore = resolve; });
    const runtimeFetch = vi.fn(async (input: string) => {
      if (input.includes("/books/book-p0/jingwei/entries")) {
        return { entries: [{ id: "entry-char-1", title: "陆沉", category: "characters", status: "confirmed" }] };
      }
      if (input.includes("/books/book-slow/jingwei/entries")) {
        return slowBookALore;
      }
      return { entries: [], facts: [] };
    });

    const { rerender } = render(
      <IdeWorkbench
        bookId="book-p0"
        nodes={[ch1, ch2]}
        selectedNode={ch1}
        openRequest={{ bookId: "book-p0", node: ch1, seq: 1 }}
        onOpen={vi.fn()}
        onSave={onSave}
        runtimeFetch={runtimeFetch}
        chatSlot={<div data-testid="kept-alive-narrator">AI会话常驻</div>}
      />,
    );

    const editorInput = await screen.findByLabelText("测试正文");
    fireEvent.change(editorInput, { target: { value: "第一章未保存的新输入" } });
    expect(saveHarness.editorTabs?.tabs[0]?.dirty).toBe(true);

    // 1. 拒绝把叙事实体 ID（ent:...）当作经纬条目 ID
    const activeCanvas = saveHarness.canvases.get("chapter:1")!;
    expect(activeCanvas.onOpenJingweiEntry!("ent:book-p0:entry-char-1")).toBe(false);

    // 2. 打开人物卡 -> 打开地图（重复同一定位 seq 递增）-> 打开伏笔 -> 回到稿纸：同章脏稿与右侧会话均不丢
    act(() => { activeCanvas.onOpenJingweiEntry!("entry-char-1"); });
    expect((await screen.findByTestId("center-overlay")).getAttribute("data-overlay-kind")).toBe("lore");
    expect(saveHarness.loreCompanion?.openCardRequest).toMatchObject({ entryId: "entry-char-1", seq: 1 });
    act(() => { activeCanvas.onOpenJingweiEntry!("entry-char-1"); });
    expect(saveHarness.loreCompanion?.openCardRequest).toMatchObject({ entryId: "entry-char-1", seq: 2 });

    act(() => { saveHarness.loreCompanion?.onOpenWorldMap?.("entry-bridge"); });
    await waitFor(() => expect(screen.getByTestId("center-overlay").getAttribute("data-overlay-kind")).toBe("world-map"));
    const firstMapSeq = saveHarness.worldMap?.focusEntrySeq;
    expect(saveHarness.worldMap?.focusEntryId).toBe("entry-bridge");
    expect(typeof firstMapSeq).toBe("number");
    act(() => { activeCanvas.onLocateEntryOnWorldMap?.("entry-bridge"); });
    expect(saveHarness.worldMap?.focusEntrySeq).toBe((firstMapSeq ?? 0) + 1);

    act(() => { saveHarness.worldMap!.onOpenForeshadow!("entry-hook-1"); });
    await waitFor(() => expect(screen.getByTestId("center-overlay").getAttribute("data-overlay-kind")).toBe("outline-fullscreen"));
    expect(saveHarness.progression?.initialView).toMatchObject({ view: "clues" });
    expect(takePendingDeepLinkFocus("foreshadow")).toEqual({ type: "foreshadow", bookId: "book-p0", entryId: "entry-hook-1" });
    expect(screen.getByTestId("kept-alive-narrator")).toBeTruthy();

    fireEvent.click(screen.getByTestId("center-overlay-back"));
    await waitFor(() => expect(screen.queryByTestId("center-overlay")).toBeNull());
    expect((screen.getByLabelText("测试正文") as HTMLTextAreaElement).value).toBe("第一章未保存的新输入");
    expect(onSave).not.toHaveBeenCalled();

    // 3. 跨章查看原文：第一次保存失败 -> 留在原处（浮层不关、仍停在第 1 章且草稿不丢）
    act(() => { saveHarness.chapterDirectory?.onOpenLore?.(); });
    await screen.findByTestId("lore-companion-probe");
    await act(async () => {
      saveHarness.loreCompanion?.onOpenChapter?.(2, "断桥七号墩");
    });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("center-overlay").getAttribute("data-overlay-kind")).toBe("lore");
    expect(saveHarness.editorTabs?.activeTabId).toBe("chapter:1");

    // 4. 第二次保存成功 -> 自动落盘第 1 章，收起浮层并跳到第 2 章定位原句
    await act(async () => {
      saveHarness.loreCompanion?.onOpenChapter?.(2, "断桥七号墩");
    });
    expect(onSave).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByTestId("center-overlay")).toBeNull());
    expect(saveHarness.editorTabs?.activeTabId).toBe("chapter:2");
    expect(await screen.findByTestId("active-location-quote")).toHaveProperty("textContent", "2:断桥七号墩");

    // 5. 切书清空旧上下文并丢弃迟到响应
    rerender(
      <IdeWorkbench
        bookId="book-slow"
        nodes={[]}
        selectedNode={null}
        onOpen={vi.fn()}
        onSave={onSave}
        runtimeFetch={runtimeFetch}
      />,
    );
    expect(screen.queryByTestId("active-location-quote")).toBeNull();
    rerender(
      <IdeWorkbench
        bookId="book-next"
        nodes={[]}
        selectedNode={null}
        onOpen={vi.fn()}
        onSave={onSave}
        runtimeFetch={runtimeFetch}
        activeZone="lore"
      />,
    );
    await act(async () => {
      finishBookALore({ entries: [{ id: "stale-entry", title: "迟到旧书人物", category: "characters" }] });
    });
    expect(saveHarness.loreCompanion?.nodes.some((n) => n.title === "迟到旧书人物")).toBe(false);
    expect(saveHarness.loreCompanion?.openCardRequest).toBeNull();
  });
});

describe("buildJingweiEntryBody 乐观并发（T-24）", () => {
  it("把编辑器读到的 expectedVersion 随保存回传到请求体", () => {
    const body = buildJingweiEntryBody({ title: "林舟", contentMd: "设定", expectedVersion: 7 });

    expect(body).toMatchObject({ title: "林舟", contentMd: "设定", expectedVersion: 7 });
  });

  it("没有 expectedVersion 时请求体不含该字段，走原有无版本路径", () => {
    const body = buildJingweiEntryBody({ title: "林舟", contentMd: "设定" });

    expect(body).not.toHaveProperty("expectedVersion");
  });

  it("抽取后其余字段规则不变：可见性窗口与分类仍按原条件写入", () => {
    const body = buildJingweiEntryBody({
      title: "林舟",
      contentMd: "设定",
      category: "characters",
      visibility: "nested",
      visibleAfterChapter: 3,
      visibleUntilChapter: null,
    });

    expect(body.category).toBe("characters");
    expect(body.visibilityRule).toEqual({ type: "nested", visibleAfterChapter: 3 });
  });
});
