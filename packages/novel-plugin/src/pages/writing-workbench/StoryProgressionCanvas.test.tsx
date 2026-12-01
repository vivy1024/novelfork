import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./ForeshadowCenterPanel", () => ({
  ForeshadowCenterPanel: ({
    bookId,
    currentChapter,
    onOpenChapter,
  }: {
    bookId: string;
    currentChapter?: number;
    onOpenChapter?: (chapterNumber: number) => void;
  }) => (
    <div data-testid="mock-foreshadow-center" data-book={bookId} data-chapter={currentChapter ?? ""}>
      <button type="button" onClick={() => onOpenChapter?.(30)}>打开第 30 章</button>
    </div>
  ),
}));

vi.mock("./OutlineOverviewPanel", () => ({
  OutlineOverviewPanel: ({
    bookId,
    currentChapter,
    onOpenBoardProgress,
    onOpenStoryTree,
  }: {
    bookId: string;
    currentChapter?: number;
    onOpenBoardProgress?: () => void;
    onOpenStoryTree?: () => void;
  }) => (
    <div data-testid="mock-outline-overview" data-book={bookId} data-chapter={String(currentChapter ?? "")}>
      <button type="button" onClick={() => onOpenBoardProgress?.()}>看伏笔中心</button>
      <button type="button" onClick={() => onOpenStoryTree?.()}>看编年史</button>
    </div>
  ),
}));

vi.mock("./CanonicalTreesPanel", () => ({
  CanonicalTreesPanel: ({
    bookId,
    initialKind,
    kinds,
    showSwitcher,
    onOpenEntry,
  }: {
    bookId: string;
    initialKind?: string;
    kinds?: readonly string[];
    showSwitcher?: boolean;
    onOpenEntry?: (entryId: string, label: string) => void;
  }) => (
    <div
      data-testid="mock-chronicle"
      data-book={bookId}
      data-kind={initialKind ?? "chronicle"}
      data-kinds={kinds?.join(",") ?? ""}
      data-switcher={showSwitcher === false ? "off" : "on"}
    >
      <button type="button" onClick={() => onOpenEntry?.("entry-9", "薛行之")}>打开条目</button>
    </div>
  ),
}));

vi.mock("./NarrativeMemoryPanel", () => ({
  NarrativeMemoryPanel: ({
    bookId,
    currentChapter,
    onOpenChapter,
    onOpenDevelopmentTimeline,
  }: {
    bookId: string;
    currentChapter?: number;
    onOpenChapter?: (chapterNumber: number) => void;
    onOpenDevelopmentTimeline?: () => void;
  }) => (
    <div data-testid="mock-narrative-memory" data-book={bookId} data-chapter={String(currentChapter ?? "")}>
      <button type="button" onClick={() => onOpenChapter?.(17)}>回看第 17 章</button>
      <button type="button" onClick={() => onOpenDevelopmentTimeline?.()}>看发展历程</button>
    </div>
  ),
}));

import { StoryProgressionCanvas, normalizeStoryProgressionView, resolveInitialTreeKind } from "./StoryProgressionCanvas";

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("StoryProgressionCanvas 大纲与脉络四视图", () => {
  it("默认打开「大纲总览」，提供大纲总览 / 伏笔中心 / 编年史时间线 / 章后事实四个平级页签", async () => {
    render(<StoryProgressionCanvas bookId="book-1" currentChapter={29} />);

    expect(screen.getByTestId("story-progression-canvas")).toBeTruthy();
    expect(screen.getByText("大纲与脉络")).toBeTruthy();
    expect(screen.getByTestId("story-progression-chapter-badge").textContent).toContain("第 29 章");

    await waitFor(() => expect(screen.getByTestId("mock-outline-overview")).toBeTruthy());
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent?.trim())).toEqual([
      "大纲总览",
      "伏笔中心",
      "编年史时间线",
      "章后事实",
    ]);
  });

  it("可切换到独立伏笔中心并透传章节号与跳转回调", async () => {
    const onOpenChapter = vi.fn();
    render(<StoryProgressionCanvas bookId="book-1" currentChapter={29} onOpenChapter={onOpenChapter} />);
    fireEvent.click(screen.getByRole("tab", { name: /伏笔中心/ }));
    await waitFor(() => expect(screen.getByTestId("mock-foreshadow-center")).toBeTruthy());
    expect(screen.getByTestId("mock-foreshadow-center").getAttribute("data-chapter")).toBe("29");
    fireEvent.click(screen.getByRole("button", { name: "打开第 30 章" }));
    expect(onOpenChapter).toHaveBeenCalledWith(30);
  });

  it("章后事实页签渲染叙事记忆面板，回跳章节与发展历程都落到正确去向", async () => {
    const onOpenChapter = vi.fn();
    render(<StoryProgressionCanvas bookId="book-1" currentChapter={29} onOpenChapter={onOpenChapter} />);
    fireEvent.click(screen.getByRole("tab", { name: /章后事实/ }));
    await waitFor(() => expect(screen.getByTestId("mock-narrative-memory")).toBeTruthy());
    expect(screen.getByTestId("mock-narrative-memory").getAttribute("data-chapter")).toBe("29");
    fireEvent.click(screen.getByRole("button", { name: "回看第 17 章" }));
    expect(onOpenChapter).toHaveBeenCalledWith(17);
    // 面板里的「发展历程」跳转会切回编年史时间线页签，而不是离开本画布。
    fireEvent.click(screen.getByRole("button", { name: "看发展历程" }));
    await waitFor(() => expect(screen.getByTestId("mock-chronicle")).toBeTruthy());
  });

  it("章后事实兼容 facts/memory/settlement/narrative-memory 历史别名", async () => {
    render(<StoryProgressionCanvas bookId="book-1" initialView="memory" />);
    await waitFor(() => expect(screen.getByTestId("mock-narrative-memory")).toBeTruthy());
    expect(normalizeStoryProgressionView("facts")).toBe("facts");
    expect(normalizeStoryProgressionView("memory")).toBe("facts");
    expect(normalizeStoryProgressionView("settlement")).toBe("facts");
    expect(normalizeStoryProgressionView("narrative-memory")).toBe("facts");
  });

  it("编年史时间线只渲染统一 chronicle 视图，不再嵌套重复正图切换器与因果画布", async () => {
    const onOpenEntityDetail = vi.fn();
    render(<StoryProgressionCanvas bookId="book-1" initialView="timeline" onOpenEntityDetail={onOpenEntityDetail} />);
    await waitFor(() => expect(screen.getByTestId("mock-chronicle")).toBeTruthy());
    expect(screen.getByTestId("mock-chronicle").getAttribute("data-kinds")).toBe("chronicle");
    expect(screen.getByTestId("mock-chronicle").getAttribute("data-switcher")).toBe("off");
    fireEvent.click(screen.getByRole("button", { name: "打开条目" }));
    expect(onOpenEntityDetail).toHaveBeenCalledWith("薛行之", "entry-9");
  });

  it("全屏模式接管整屏并可通过 Esc 退出", async () => {
    render(<StoryProgressionCanvas bookId="book-1" currentChapter={12} />);
    fireEvent.click(screen.getByTestId("story-progression-fullscreen"));
    expect(screen.getByTestId("story-progression-canvas").getAttribute("data-fullscreen")).toBe("true");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByTestId("story-progression-canvas").getAttribute("data-fullscreen")).toBe("false");
  });

  it("未绑定书籍时展示明确提示", () => {
    render(<StoryProgressionCanvas bookId="" />);
    expect(screen.getByText(/请先在左侧选择一本书籍/)).toBeTruthy();
  });
});

describe("normalizeStoryProgressionView 与 resolveInitialTreeKind", () => {
  it("保留合法主视图取值并兼容历史别名", () => {
    expect(normalizeStoryProgressionView("overview")).toBe("overview");
    expect(normalizeStoryProgressionView("clues")).toBe("clues");
    expect(normalizeStoryProgressionView("timeline")).toBe("timeline");
    expect(normalizeStoryProgressionView("board")).toBe("clues");
    expect(normalizeStoryProgressionView("tree")).toBe("timeline");
    expect(normalizeStoryProgressionView("next")).toBe("overview");
    expect(normalizeStoryProgressionView("unknown")).toBe("overview");
    expect(resolveInitialTreeKind("tree")).toBe("chronicle");
  });
});
