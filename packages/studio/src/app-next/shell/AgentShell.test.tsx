import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentShell } from "./AgentShell";
import type { ShellRoute } from "./shell-route";

const books = [{ id: "b1", title: "第一本书", platform: "qidian", chapterWordCount: 3500 }];
const sessions = [{ id: "s1", title: "主叙述者", status: "active" as const, projectId: "b1", projectName: "第一本书" }];
const standaloneSessions = [{ id: "s2", title: "独立叙述者", status: "active" as const }];

// 本仓库 jsdom 的 localStorage 是缺方法的最小实现，与 use-local-preferences.test.ts 同一套路
// 用 Map 替身；「系统工具」折叠状态的记忆正是写在这里，替身还能隔离用例间状态。
let localStore: Map<string, string>;

beforeEach(() => {
  localStore = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => localStore.get(key) ?? null,
    setItem: (key: string, value: string) => void localStore.set(key, value),
    removeItem: (key: string) => void localStore.delete(key),
    clear: () => localStore.clear(),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function visibleText(element: HTMLElement): string {
  const clone = element.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('[aria-hidden="true"]').forEach((node) => node.remove());
  return clone.textContent ?? "";
}

describe("AgentShell (author-first top navigation)", () => {
  it("hides the global outer sidebar on single-book routes so the writing workbench stays strictly <= 3 columns", () => {
    const onNavigate = vi.fn<(route: ShellRoute) => void>();
    render(
      <AgentShell
        route={{ kind: "book", bookId: "b1" }}
        books={books}
        sessions={sessions}
        onNavigate={onNavigate}
      >
        <div>画布挂载点</div>
      </AgentShell>,
    );

    expect(screen.getByTestId("agent-shell")).toBeTruthy();
    expect(screen.queryByTestId("shell-sidebar")).toBeNull();
    expect(screen.getByText("画布挂载点")).toBeTruthy();
  });

  it("侧栏「+ 新建作品」跳到书架并要求直接打开新建对话框", () => {
    const onNavigate = vi.fn<(route: ShellRoute) => void>();
    render(
      <AgentShell route={{ kind: "home" }} books={books} sessions={sessions} onNavigate={onNavigate}>
        <div>首页挂载点</div>
      </AgentShell>,
    );
    fireEvent.click(screen.getByTestId("sidebar-create-book"));
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith({ kind: "books", create: true });
  });

  it("全局侧栏列出书架作品，点击进入对应书籍工作台（不在全局栏重复堆砌单书内部分区）", () => {
    const onNavigate = vi.fn<(route: ShellRoute) => void>();
    render(
      <AgentShell
        route={{ kind: "books" }}
        books={books}
        sessions={sessions}
        onNavigate={onNavigate}
      >
        <div>书架挂载点</div>
      </AgentShell>,
    );

    expect(screen.queryByTestId("book-zone-lore")).toBeNull();
    expect(screen.queryByTestId("book-zone-outline")).toBeNull();
    expect(screen.queryByTestId("book-zone-write")).toBeNull();
    expect(screen.queryByTestId("book-zone-dissect")).toBeNull();
    expect(screen.queryByText("立书")).toBeNull();
    expect(screen.queryByText("谋篇")).toBeNull();
    expect(screen.queryByText("创作五步")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "第一本书" }));
    expect(onNavigate).toHaveBeenCalledWith({ kind: "book", bookId: "b1" });
  });

  it("exposes 市场风向与拆书与练笔为全局一级独立页面入口（不依赖是否已建书）", () => {
    const onNavigate = vi.fn<(route: ShellRoute) => void>();
    render(
      <AgentShell
        route={{ kind: "home" }}
        books={[...books, { id: "b2", title: "第二本书" }]}
        sessions={sessions}
        onNavigate={onNavigate}
      >
        <div>首页</div>
      </AgentShell>,
    );

    fireEvent.click(screen.getByTestId("sidebar-market"));
    expect(onNavigate).toHaveBeenCalledWith({ kind: "market" });

    fireEvent.click(screen.getByTestId("sidebar-dissect-library"));
    expect(onNavigate).toHaveBeenCalledWith({ kind: "dissect" });
  });

  it("书架为空时拆书与练笔全局入口依然可直接进入独立拆书页", () => {
    const onNavigate = vi.fn<(route: ShellRoute) => void>();
    render(
      <AgentShell route={{ kind: "home" }} books={[]} sessions={sessions} onNavigate={onNavigate}>
        <div>首页</div>
      </AgentShell>,
    );

    const dissectBtn = screen.getByTestId("sidebar-dissect-library");
    expect(dissectBtn.textContent).toContain("拆书与练笔");
    fireEvent.click(dissectBtn);
    expect(onNavigate).toHaveBeenCalledWith({ kind: "dissect" });
  });

  it("supports manual collapse to rail on global routes and labels every collapsed rail entry with visible text", () => {
    const onNavigate = vi.fn<(route: ShellRoute) => void>();
    const onLogout = vi.fn();
    render(
      <AgentShell
        route={{ kind: "home" }}
        books={books}
        sessions={[...sessions, ...standaloneSessions]}
        onNavigate={onNavigate}
        onLogout={onLogout}
      >
        <div>首页挂载点</div>
      </AgentShell>,
    );

    const sidebar = screen.getByTestId("shell-sidebar");
    fireEvent.click(within(sidebar).getByRole("button", { name: "折叠侧栏" }));
    expect(sidebar.getAttribute("data-collapsed")).toBe("true");
    expect(sidebar.className).toContain("w-16");

    const railButtons = within(sidebar).getAllByRole("button");
    for (const button of railButtons) {
      expect(visibleText(button)).toBe(button.getAttribute("aria-label"));
    }

    fireEvent.click(within(sidebar).getByRole("button", { name: "作品书架" }));
    expect(onNavigate).toHaveBeenCalledWith({ kind: "books" });
    fireEvent.click(within(sidebar).getByRole("button", { name: "市场风向" }));
    expect(onNavigate).toHaveBeenCalledWith({ kind: "market" });
    fireEvent.click(within(sidebar).getByRole("button", { name: "拆书与练笔" }));
    expect(onNavigate).toHaveBeenCalledWith({ kind: "dissect" });
    fireEvent.click(within(sidebar).getByRole("button", { name: "系统工具" }));
    fireEvent.click(within(sidebar).getByRole("button", { name: "知识库" }));
    expect(onNavigate).toHaveBeenCalledWith({ kind: "knowledge" });
    fireEvent.click(within(sidebar).getByRole("button", { name: "退出登录" }));
    expect(onLogout).toHaveBeenCalledTimes(1);
    fireEvent.click(within(sidebar).getByRole("button", { name: "对话" }));
    expect(screen.getByRole("dialog", { name: "对话" })).toBeTruthy();
  });

  it("keeps the collapse/expand toggle working and restores the full study sidebar", () => {
    render(
      <AgentShell route={{ kind: "home" }} books={books} sessions={sessions} onNavigate={vi.fn()}>
        <div>首页挂载点</div>
      </AgentShell>,
    );

    const sidebar = screen.getByTestId("shell-sidebar");
    fireEvent.click(within(sidebar).getByRole("button", { name: "折叠侧栏" }));
    expect(sidebar.getAttribute("data-collapsed")).toBe("true");

    fireEvent.click(within(sidebar).getByRole("button", { name: "展开侧栏" }));
    expect(sidebar.className).toContain("w-[212px]");
    expect(sidebar.getAttribute("data-collapsed")).toBe("false");
    expect(within(sidebar).getByRole("button", { name: "折叠侧栏" })).toBeTruthy();
    expect(sidebar.textContent).toContain("作品书架");
  });

  it("folds system tools and standalone narrators by default on non-system routes, expanding on click", () => {
    const onNavigate = vi.fn<(route: ShellRoute) => void>();
    render(
      <AgentShell route={{ kind: "home" }} books={books} sessions={[...sessions, ...standaloneSessions]} onNavigate={onNavigate}>
        <div>占位</div>
      </AgentShell>,
    );

    const toggle = screen.getByTestId("system-tools-fold-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("系统工具");
    // 折叠时学习中心等系统入口不可见
    expect(screen.queryByRole("button", { name: "学习" })).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    // Only standalone sessions appear in the narrator list inside system tools fold
    fireEvent.click(screen.getByRole("button", { name: "独立叙述者" }));
    expect(onNavigate).toHaveBeenCalledWith({ kind: "narrator", sessionId: "s2" });
    expect(screen.queryByRole("button", { name: "主叙述者" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    expect(onNavigate).toHaveBeenCalledWith({ kind: "search" });
    // 学习中心收进系统工具组
    fireEvent.click(screen.getByRole("button", { name: "学习" }));
    expect(onNavigate).toHaveBeenCalledWith({ kind: "learn" });
  });

  it("remembers the system tools fold state across remounts", () => {
    const onNavigate = vi.fn<(route: ShellRoute) => void>();
    const { unmount } = render(
      <AgentShell route={{ kind: "home" }} books={books} sessions={sessions} onNavigate={onNavigate}>
        <div>占位</div>
      </AgentShell>,
    );

    fireEvent.click(screen.getByTestId("system-tools-fold-toggle"));
    expect(screen.getByTestId("system-tools-fold-toggle").getAttribute("aria-expanded")).toBe("true");
    unmount();

    render(
      <AgentShell route={{ kind: "books" }} books={books} sessions={sessions} onNavigate={onNavigate}>
        <div>占位</div>
      </AgentShell>,
    );
    expect(screen.getByTestId("system-tools-fold-toggle").getAttribute("aria-expanded")).toBe("true");

    // 手动收起同样被记住
    fireEvent.click(screen.getByTestId("system-tools-fold-toggle"));
    expect(screen.getByTestId("system-tools-fold-toggle").getAttribute("aria-expanded")).toBe("false");
    unmount();
    cleanup();

    render(
      <AgentShell route={{ kind: "search" }} books={books} sessions={sessions} onNavigate={onNavigate}>
        <div>占位</div>
      </AgentShell>,
    );
    // 即使是系统页路由，作者手动收起的选择也优先
    expect(screen.getByTestId("system-tools-fold-toggle").getAttribute("aria-expanded")).toBe("false");
  });

  it("auto-expands system tools on system routes when the author has not chosen", () => {
    render(
      <AgentShell route={{ kind: "knowledge" }} books={books} sessions={sessions} onNavigate={vi.fn()}>
        <div>占位</div>
      </AgentShell>,
    );
    expect(screen.getByTestId("system-tools-fold-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("system-tools-fold-body")).toBeTruthy();
  });

  it("keeps the narrator list focused on recent sessions and links to the full session center when system tools fold is opened", () => {
    const onNavigate = vi.fn<(route: ShellRoute) => void>();
    const manySessions = Array.from({ length: 8 }, (_, index) => ({
      id: `session-${index + 1}`,
      title: index < 5 ? `最近会话 ${index + 1}` : `历史会话 ${index + 1}`,
      status: "active" as const,
      lastModified: `2026-05-0${Math.min(index + 1, 9)}T00:00:00.000Z`,
    }));

    render(
      <AgentShell route={{ kind: "home" }} books={books} sessions={manySessions} onNavigate={onNavigate}>
        <div>占位</div>
      </AgentShell>,
    );

    fireEvent.click(screen.getByTestId("system-tools-fold-toggle"));
    const sidebar = screen.getByTestId("shell-sidebar");
    expect(sidebar.textContent).toContain("最近会话 1");
    expect(sidebar.textContent).toContain("最近会话 5");
    expect(sidebar.textContent).not.toContain("历史会话 6");
    expect(sidebar.textContent).toContain("还有 3 个对话");

    fireEvent.click(screen.getByRole("button", { name: "查看全部叙述者" }));
    expect(onNavigate).toHaveBeenCalledWith({ kind: "sessions" });
  });

  it("renders Runtime recent tabs, opens the desktop drawer, and closes stale entries", () => {
    const onNavigate = vi.fn<(route: ShellRoute) => void>();
    const onRemoveRecentTab = vi.fn();
    render(
      <AgentShell
        route={{ kind: "narrator", sessionId: "s2" }}
        books={books}
        sessions={[...sessions, ...standaloneSessions]}
        recentTabs={[
          { type: "narrator", id: "s2", narratorId: "s2", title: "独立叙述者", lastVisitedAt: 30 },
          { type: "chapter", id: "chapter-1", narratorId: "s1", title: "书籍主叙述者", lastVisitedAt: 20 },
          { type: "narrator", id: "gone", title: "失效会话", lastVisitedAt: 10 },
        ]}
        onNavigate={onNavigate}
        onRemoveRecentTab={onRemoveRecentTab}
        onClearInactiveRecentTabs={vi.fn()}
      >
        <div>正文</div>
      </AgentShell>,
    );

    // route.kind === "narrator" auto-opens the system tools fold
    expect(screen.getByTestId("shell-sidebar").textContent).toContain("独立叙述者");
    expect(screen.getByTestId("shell-sidebar").textContent).toContain("书籍主叙述者");
    fireEvent.click(screen.getAllByRole("button", { name: "打开对话列表" })[0]);

    const drawer = screen.getByRole("dialog", { name: "对话" });
    expect(drawer.textContent).toContain("失效会话");
    expect(drawer.textContent).toContain("对话已不存在");
    fireEvent.click(within(drawer).getByRole("button", { name: "关闭最近项 失效会话" }));
    expect(onRemoveRecentTab).toHaveBeenCalledWith(expect.objectContaining({ id: "gone" }));

    const bookRecentButton = within(drawer).getAllByRole("button")
      .find((button) => button.textContent?.includes("书籍主叙述者") && !button.getAttribute("aria-label"));
    expect(bookRecentButton).toBeTruthy();
    fireEvent.click(bookRecentButton as HTMLButtonElement);
    expect(onNavigate).toHaveBeenCalledWith({ kind: "narrator", sessionId: "s1" });
    expect(screen.queryByRole("dialog", { name: "对话" })).toBeNull();
  });

  it("pins and reorders recent tabs and navigates with Ctrl+Arrow keys", () => {
    vi.useFakeTimers();
    const onNavigate = vi.fn<(route: ShellRoute) => void>();
    const onPinRecentTab = vi.fn();
    const onMoveRecentTab = vi.fn();
    const recentTabs = [
      { type: "narrator" as const, id: "s2", narratorId: "s2", title: "独立叙述者", lastVisitedAt: 30 },
      { type: "narrator" as const, id: "s3", narratorId: "s3", title: "第二叙述者", lastVisitedAt: 20 },
    ];

    render(
      <AgentShell
        route={{ kind: "home" }}
        books={books}
        sessions={[...sessions, ...standaloneSessions, { id: "s3", title: "第二叙述者", status: "active" as const }]}
        recentTabs={recentTabs}
        onNavigate={onNavigate}
        onPinRecentTab={onPinRecentTab}
        onMoveRecentTab={onMoveRecentTab}
      >
        <div>正文</div>
      </AgentShell>,
    );

    fireEvent.click(screen.getByTestId("system-tools-fold-toggle"));
    fireEvent.click(screen.getByRole("button", { name: "置顶最近项 独立叙述者" }));
    expect(onPinRecentTab).toHaveBeenCalledWith(recentTabs[0], true);

    const source = screen.getByText("独立叙述者").closest('[draggable="true"]') as HTMLElement;
    const target = screen.getByText("第二叙述者").closest('[draggable="true"]') as HTMLElement;
    const dataTransfer = { effectAllowed: "", dropEffect: "", setData: vi.fn() };
    fireEvent.dragStart(source, { dataTransfer });
    fireEvent.dragOver(target, { dataTransfer });
    fireEvent.drop(target, { dataTransfer });
    expect(onMoveRecentTab).toHaveBeenCalledWith(recentTabs[0], recentTabs[1]);

    const input = document.createElement("input");
    const select = document.createElement("select");
    document.body.append(input, select);
    fireEvent.keyDown(input, { key: "ArrowDown", ctrlKey: true });
    fireEvent.keyDown(select, { key: "ArrowDown", ctrlKey: true });
    vi.advanceTimersByTime(400);
    expect(onNavigate).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "ArrowDown", ctrlKey: true });
    vi.advanceTimersByTime(400);
    expect(onNavigate).toHaveBeenCalledWith({ kind: "narrator", sessionId: "s2" });
    input.remove();
    select.remove();
  });

  it("switches sessions from the mobile overlay without replacing the content pane", () => {
    const onNavigate = vi.fn<(route: ShellRoute) => void>();
    render(
      <AgentShell
        route={{ kind: "narrator", sessionId: "s2" }}
        books={books}
        sessions={[...sessions, ...standaloneSessions]}
        recentTabs={[
          { type: "chapter", id: "chapter-1", narratorId: "s1", title: "书籍主叙述者", lastVisitedAt: 20 },
        ]}
        onNavigate={onNavigate}
      >
        <div data-testid="mobile-conversation-body">会话正文</div>
      </AgentShell>,
    );

    const mobileHeader = document.querySelector('[data-slot="mobile-shell-header"]');
    expect(mobileHeader).toBeTruthy();
    fireEvent.click(within(mobileHeader as HTMLElement).getByRole("button", { name: "打开对话列表" }));
    expect(screen.getByTestId("mobile-conversation-body")).toBeTruthy();

    const drawer = screen.getByRole("dialog", { name: "对话" });
    fireEvent.click(within(drawer).getByRole("button", { name: /书籍主叙述者/ }));
    expect(onNavigate).toHaveBeenCalledWith({ kind: "narrator", sessionId: "s1" });
    expect(screen.getByTestId("mobile-conversation-body")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "对话" })).toBeNull();
  });

  it("opens the mobile shell as a labelled sheet and closes it after navigation", () => {
    const onNavigate = vi.fn<(route: ShellRoute) => void>();
    render(
      <AgentShell route={{ kind: "settings" }} books={books} sessions={sessions} onNavigate={onNavigate}>
        <div>设置画布</div>
      </AgentShell>,
    );

    const trigger = screen.getByRole("button", { name: "打开主导航" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);

    const sheet = screen.getByRole("dialog", { name: "NovelFork 主导航" });
    expect(within(sheet).getByRole("button", { name: "关闭主导航" })).toBeTruthy();
    fireEvent.click(within(sheet).getByTestId("system-tools-fold-toggle"));
    fireEvent.click(within(sheet).getByRole("button", { name: "搜索" }));

    expect(onNavigate).toHaveBeenCalledWith({ kind: "search" });
    expect(screen.queryByRole("dialog", { name: "NovelFork 主导航" })).toBeNull();
  });

  it("navigates directly to per-book settings from the shelf card", () => {
    const onNavigate = vi.fn<(route: ShellRoute) => void>();
    render(
      <AgentShell route={{ kind: "home" }} books={books} sessions={sessions} onNavigate={onNavigate}>
        <div>首页</div>
      </AgentShell>,
    );

    fireEvent.click(screen.getByRole("button", { name: "设置 第一本书" }));
    expect(onNavigate).toHaveBeenCalledWith({ kind: "book", bookId: "b1", zone: "settings" });
  });
});
