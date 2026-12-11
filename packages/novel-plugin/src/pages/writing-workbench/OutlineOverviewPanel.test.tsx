import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 大纲总览面板测试：
 * 1. 已写章点亮可跳正文；待写章点击把写作意图送进叙述者（只商量不动稿纸）；
 * 2. 卷纲规律胶囊段挂出、stage 正确；
 * 3. 空卷状态没有指向已删「写前筹备」页的悬空入口。
 */

let structureState: unknown = { status: "loading" };
const reloadSpy = vi.fn();

vi.mock("./useNarrativeStructure", () => ({
  useNarrativeStructure: () => ({ state: structureState, reload: reloadSpy }),
}));

vi.mock("./use-writing-progress-refresh", () => ({
  useWritingProgressRefresh: () => undefined,
}));

const capsuleSectionCalls: Array<{ bookId?: string; stage: string }> = [];
vi.mock("./craft/CraftCapsuleRow", () => ({
  CraftCapsuleSection: (props: { bookId?: string; stage: string }) => {
    capsuleSectionCalls.push({ bookId: props.bookId, stage: props.stage });
    return <div data-testid={`mock-capsule-section-${props.stage}`} />;
  },
}));

const readyFixture = {
  status: "ready" as const,
  data: {
    currentChapter: 3,
    volumes: [
      { id: "v1", title: "初入山门", chapterRange: { from: 1, to: 5 }, status: "drafting", goal: "立住主角的困境" },
    ],
    chapters: [
      { number: 1, title: "第一章", wordCount: 3000 },
      { number: 2, title: "第二章", wordCount: 3200 },
    ],
    scenes: [{ id: "s1", chapterNumber: 4, ordinal: 1, title: "夜探账房" }],
  },
};

beforeEach(async () => {
  structureState = { status: "loading" };
  capsuleSectionCalls.length = 0;
  reloadSpy.mockClear();
  const { cleanup } = await import("@testing-library/react");
  cleanup();
});

describe("OutlineOverviewPanel 大纲总览", () => {
  it("渲染分卷与章节槽位，已写章点击直接跳正文", async () => {
    const { fireEvent, render, screen } = await import("@testing-library/react");
    structureState = readyFixture;
    const { OutlineOverviewPanel } = await import("./OutlineOverviewPanel");
    const onOpenChapter = vi.fn();

    render(<OutlineOverviewPanel bookId="book-1" currentChapter={3} onOpenChapter={onOpenChapter} />);

    expect(screen.getByTestId("outline-overview-panel")).toBeTruthy();
    expect(screen.getByText("初入山门")).toBeTruthy();
    expect(screen.getByText("立住主角的困境")).toBeTruthy();
    expect(screen.getByText(/已完成 2\/5 章/)).toBeTruthy();

    fireEvent.click(screen.getByText("第1章"));
    expect(onOpenChapter).toHaveBeenCalledWith(1);
  });

  it("待写章点击把商量意图送进叙述者，带上已排场景，且明确不替作者动笔", async () => {
    const { fireEvent, render, screen } = await import("@testing-library/react");
    structureState = readyFixture;
    const { OutlineOverviewPanel } = await import("./OutlineOverviewPanel");
    const onSendToNarrator = vi.fn();
    const onOpenChapter = vi.fn();

    render(
      <OutlineOverviewPanel bookId="book-1" currentChapter={3} onSendToNarrator={onSendToNarrator} onOpenChapter={onOpenChapter} />,
    );

    fireEvent.click(screen.getByText("第4章"));
    expect(onOpenChapter).not.toHaveBeenCalled();
    expect(onSendToNarrator).toHaveBeenCalledTimes(1);
    const message = String(onSendToNarrator.mock.calls[0]?.[0] ?? "");
    expect(message).toContain("第 4 章");
    expect(message).toContain("夜探账房");
    expect(message).toContain("不要直接动笔写正文");
  });

  it("待写章在没传叙述者回调时不可点，绝不会落到已删的筹备页", async () => {
    const { render, screen } = await import("@testing-library/react");
    structureState = readyFixture;
    const { OutlineOverviewPanel } = await import("./OutlineOverviewPanel");

    render(<OutlineOverviewPanel bookId="book-1" currentChapter={3} />);

    const undrafted = screen.getByText("第4章").closest("button");
    expect(undrafted?.disabled).toBe(true);
    // 整块面板里不存在任何指向「写前筹备」页的入口
    expect(screen.queryByText(/筹备/)).toBeNull();
  });

  it("卷纲规律胶囊段按 volume-beats 挂载并带上 bookId", async () => {
    const { render, screen } = await import("@testing-library/react");
    structureState = readyFixture;
    const { OutlineOverviewPanel } = await import("./OutlineOverviewPanel");

    render(<OutlineOverviewPanel bookId="book-1" />);

    expect(screen.getByTestId("mock-capsule-section-volume-beats")).toBeTruthy();
    expect(capsuleSectionCalls.some((call) => call.stage === "volume-beats" && call.bookId === "book-1")).toBe(true);
  });

  it("空卷状态提供让叙述者起草第一卷的入口，没有任何筹备页字样", async () => {
    const { fireEvent, render, screen } = await import("@testing-library/react");
    structureState = {
      status: "ready" as const,
      data: { currentChapter: 0, volumes: [], chapters: [], scenes: [] },
    };
    const { OutlineOverviewPanel } = await import("./OutlineOverviewPanel");
    const onSendToNarrator = vi.fn();

    render(<OutlineOverviewPanel bookId="book-1" onSendToNarrator={onSendToNarrator} />);

    expect(screen.getByTestId("outline-overview-empty")).toBeTruthy();
    expect(screen.queryByText(/筹备/)).toBeNull();
    fireEvent.click(screen.getByText("让叙述者起草第一卷卷纲"));
    expect(onSendToNarrator).toHaveBeenCalledTimes(1);
    expect(String(onSendToNarrator.mock.calls[0]?.[0] ?? "")).toContain("第一卷卷纲");
  });
});
