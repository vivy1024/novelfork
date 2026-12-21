import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./ForeshadowCenterPanel", () => ({
  ForeshadowCenterPanel: ({
    bookId,
    currentChapter,
    onOpenChapter,
    onOpenWorldMap,
    onPrefillNarrator,
  }: {
    bookId: string;
    onPrefillNarrator?: (text: string) => void;
    currentChapter?: number;
    onOpenChapter?: (chapterNumber: number, quote?: string) => void;
    onOpenWorldMap?: (entryId?: string | null) => void;
  }) => (
    <div data-testid="mock-foreshadow-center" data-book={bookId} data-chapter={currentChapter ?? ""}>
      <button type="button" onClick={() => onOpenChapter?.(30)}>打开第 30 章</button>
      <button type="button" onClick={() => onOpenChapter?.(30, "桥墩铜牌原句")}>打开第 30 章原句</button>
      <button type="button" onClick={() => onPrefillNarrator?.("伏笔")}>预填伏笔</button>
      <button type="button" onClick={() => onOpenWorldMap?.("loc-bridge")}>定位断桥</button>
    </div>
  ),
}));

vi.mock("./OutlineOverviewPanel", () => ({
  OutlineOverviewPanel: ({
    bookId,
    currentChapter,
    onOpenBoardProgress,
    onOpenStoryTree,
    onPrefillNarrator,
  }: {
    bookId: string;
    onPrefillNarrator?: (text: string) => void;
    currentChapter?: number;
    onOpenBoardProgress?: () => void;
    onOpenStoryTree?: () => void;
  }) => (
    <div data-testid="mock-outline-overview" data-book={bookId} data-chapter={String(currentChapter ?? "")}>
      <button type="button" onClick={() => onPrefillNarrator?.("卷纲")}>预填卷纲</button>
      <button type="button" onClick={() => onOpenBoardProgress?.()}>看伏笔中心</button>
      <button type="button" onClick={() => onOpenStoryTree?.()}>看编年史</button>
    </div>
  ),
}));

import { StoryProgressionCanvas, normalizeStoryProgressionView } from "./StoryProgressionCanvas";

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("StoryProgressionCanvas 大纲与脉络两分段", () => {
  it("默认打开「大纲总览」，提供大纲总览 / 伏笔中心两个平级页签", async () => {
    render(<StoryProgressionCanvas bookId="book-1" currentChapter={29} />);

    expect(screen.getByTestId("story-progression-canvas")).toBeTruthy();
    expect(screen.getByText("大纲与脉络")).toBeTruthy();
    expect(screen.getByTestId("story-progression-chapter-badge").textContent).toContain("第 29 章");

    await waitFor(() => expect(screen.getByTestId("mock-outline-overview")).toBeTruthy());
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent?.trim())).toEqual([
      "大纲总览",
      "伏笔中心",
    ]);
  });

  it("总览和伏笔中心共用预填回调，切换页签不会自动填入", async () => {
    const onPrefillNarrator = vi.fn();
    render(<StoryProgressionCanvas bookId="book-1" onPrefillNarrator={onPrefillNarrator} />);
    fireEvent.click(await screen.findByText("预填卷纲"));
    fireEvent.click(screen.getByRole("tab", { name: /伏笔中心/ }));
    fireEvent.click(await screen.findByText("预填伏笔"));
    expect(onPrefillNarrator.mock.calls).toEqual([["卷纲"], ["伏笔"]]);
  });

  it("可切换到独立伏笔中心并透传章节号与跳转回调", async () => {
    const onOpenChapter = vi.fn();
    render(<StoryProgressionCanvas bookId="book-1" currentChapter={29} onOpenChapter={onOpenChapter} />);
    fireEvent.click(screen.getByRole("tab", { name: /伏笔中心/ }));
    await waitFor(() => expect(screen.getByTestId("mock-foreshadow-center")).toBeTruthy());
    expect(screen.getByTestId("mock-foreshadow-center").getAttribute("data-chapter")).toBe("29");
    fireEvent.click(screen.getByRole("button", { name: "打开第 30 章" }));
    expect(onOpenChapter).toHaveBeenCalledWith(30);
    fireEvent.click(screen.getByRole("button", { name: "打开第 30 章原句" }));
    expect(onOpenChapter).toHaveBeenCalledWith(30, "桥墩铜牌原句");
  });

  it("支持带 seq 的重复深链视图定位与地图定位透传", async () => {
    const onOpenWorldMap = vi.fn();
    const { rerender } = render(
      <StoryProgressionCanvas bookId="book-1" initialView={{ view: "foreshadow", seq: 1 }} onOpenWorldMap={onOpenWorldMap} />,
    );
    await waitFor(() => expect(screen.getByTestId("mock-foreshadow-center")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "定位断桥" }));
    expect(onOpenWorldMap).toHaveBeenCalledWith("loc-bridge");

    // 用户手动切回大纲总览后，再次收到相同目标但 seq 递增的深链请求时能重新跳回伏笔中心
    fireEvent.click(screen.getByRole("tab", { name: /大纲总览/ }));
    await waitFor(() => expect(screen.getByTestId("mock-outline-overview")).toBeTruthy());
    rerender(
      <StoryProgressionCanvas bookId="book-1" initialView={{ view: "foreshadow", seq: 2 }} onOpenWorldMap={onOpenWorldMap} />,
    );
    await waitFor(() => expect(screen.getByTestId("mock-foreshadow-center")).toBeTruthy());
  });

  it("大纲总览里的看板/编年史跳转都平滑落到伏笔中心，不离开画布", async () => {
    render(<StoryProgressionCanvas bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("mock-outline-overview")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "看伏笔中心" }));
    await waitFor(() => expect(screen.getByTestId("mock-foreshadow-center")).toBeTruthy());
    fireEvent.click(screen.getByRole("tab", { name: /大纲总览/ }));
    await waitFor(() => expect(screen.getByTestId("mock-outline-overview")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "看编年史" }));
    await waitFor(() => expect(screen.getByTestId("mock-foreshadow-center")).toBeTruthy());
  });

  it("章后事实/记忆相关历史别名落伏笔中心，时间线/编年史落大纲总览，旧深链不崩", async () => {
    for (const [alias, expected] of [
      ["facts", "clues"],
      ["memory", "clues"],
      ["settlement", "clues"],
      ["narrative-memory", "clues"],
      ["timeline", "overview"],
      ["chronicle", "overview"],
      ["evolution", "overview"],
    ] as const) {
      const { unmount } = render(<StoryProgressionCanvas bookId="book-1" initialView={alias} />);
      const target = expected === "clues" ? "mock-foreshadow-center" : "mock-outline-overview";
      await waitFor(() => expect(screen.getByTestId(target)).toBeTruthy());
      unmount();
    }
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

describe("normalizeStoryProgressionView", () => {
  it("保留合法主视图取值并兼容历史别名", () => {
    expect(normalizeStoryProgressionView("overview")).toBe("overview");
    expect(normalizeStoryProgressionView("clues")).toBe("clues");
    // timeline / facts 已下线，但旧深链（含持久化 Tab、命令面板）仍平滑落到承接页签
    expect(normalizeStoryProgressionView("timeline")).toBe("overview");
    expect(normalizeStoryProgressionView("facts")).toBe("clues");
    expect(normalizeStoryProgressionView("board")).toBe("clues");
    expect(normalizeStoryProgressionView("tree")).toBe("overview");
    expect(normalizeStoryProgressionView("next")).toBe("overview");
    expect(normalizeStoryProgressionView("unknown")).toBe("overview");
    expect(normalizeStoryProgressionView(undefined)).toBe("overview");
  });
});
