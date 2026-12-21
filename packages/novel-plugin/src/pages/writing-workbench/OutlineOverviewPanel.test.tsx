import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 大纲总览面板测试：
 * 1. 已写章点亮可跳正文，待写章仅切换选择；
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

type CapsuleProps = { bookId?: string; stage: string; onPrefillNarrator?: (text: string) => void };
const capsuleSectionCalls: CapsuleProps[] = [];
vi.mock("./craft/CraftCapsuleRow", () => ({
  CraftCapsuleSection: (props: CapsuleProps) => {
    capsuleSectionCalls.push(props);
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

  it("章节和场景视图中点击待写章只选中，不打开正文或预填对话", async () => {
    const { fireEvent, render, screen } = await import("@testing-library/react");
    structureState = readyFixture;
    const { OutlineOverviewPanel } = await import("./OutlineOverviewPanel");
    const onPrefillNarrator = vi.fn();
    const onOpenChapter = vi.fn();
    render(<OutlineOverviewPanel bookId="book-1" onPrefillNarrator={onPrefillNarrator} onOpenChapter={onOpenChapter} />);

    fireEvent.click(screen.getByText("第4章"));
    expect(screen.getByTestId("outline-chapter-slot-4").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("outline-selection-banner").textContent).toContain("1 场");
    fireEvent.click(screen.getByTestId("outline-zoom-scene"));
    expect(screen.getByTestId("outline-scene-card-4").textContent).toContain("夜探账房");
    fireEvent.click(screen.getByText("第5章"));
    expect(screen.getByTestId("outline-selection-banner").textContent).toContain("第 5 章");
    expect(screen.queryByText("打开正文")).toBeNull();
    expect(onOpenChapter).not.toHaveBeenCalled();
    expect(onPrefillNarrator).not.toHaveBeenCalled();
  });

  it("卷纲规律胶囊段按 volume-beats 挂载并带上 bookId", async () => {
    const { render, screen } = await import("@testing-library/react");
    structureState = readyFixture;
    const { OutlineOverviewPanel } = await import("./OutlineOverviewPanel");

    const onPrefillNarrator = vi.fn();
    render(<OutlineOverviewPanel bookId="book-1" onPrefillNarrator={onPrefillNarrator} />);

    expect(screen.getByTestId("mock-capsule-section-volume-beats")).toBeTruthy();
    expect(capsuleSectionCalls).toContainEqual({ stage: "volume-beats", bookId: "book-1", onPrefillNarrator });
  });

  it("空卷状态引导作者在经纬里添加卷纲，不提供代发入口", async () => {
    const { render, screen } = await import("@testing-library/react");
    structureState = {
      status: "ready" as const,
      data: { currentChapter: 0, volumes: [], chapters: [], scenes: [] },
    };
    const { OutlineOverviewPanel } = await import("./OutlineOverviewPanel");
    render(<OutlineOverviewPanel bookId="book-1" onPrefillNarrator={vi.fn()} />);

    const empty = screen.getByTestId("outline-overview-empty");
    expect(empty.textContent).toContain("经纬");
    expect(empty.querySelector("button")).toBeNull();
    expect(screen.queryByText(/筹备/)).toBeNull();
  });

  it("P3 · 当前章醒目高亮，切换卷/章节/场景层级与比例缩放时保留选择，支持空卷与百章长卷", async () => {
    const { fireEvent, render, screen } = await import("@testing-library/react");
    structureState = {
      status: "ready" as const,
      data: {
        currentChapter: 105,
        volumes: [
          {
            id: "v-empty",
            title: "序卷 · 未排章空卷",
            chapterRange: { from: 0, to: 0 },
            status: "planned",
            goal: "留待前传补充",
          },
          {
            id: "v-long",
            title: "第一卷 · 雾港长卷",
            chapterRange: { from: 1, to: 120 },
            status: "drafting",
            goal: "百章连载推进",
            mainlineBeats: ["起势破局", "中盘暗涌"],
          },
        ],
        chapters: [
          { number: 1, title: "开篇", wordCount: 3100 },
          { number: 105, title: "断桥夜潮", wordCount: 3400 },
        ],
        scenes: [
          { id: "sc-105", chapterNumber: 105, ordinal: 1, title: "七号桥墩对峙", summary: "核实断桥真相" },
        ],
      },
    };
    const { OutlineOverviewPanel } = await import("./OutlineOverviewPanel");
    const onOpenChapter = vi.fn();

    render(<OutlineOverviewPanel bookId="book-p3" currentChapter={105} onOpenChapter={onOpenChapter} />);

    // 空卷正常渲染提示，不崩溃
    expect(screen.getByTestId("empty-volume-hint-1")).toBeTruthy();

    // 百章长卷中第 105 章（当前章）即使在折叠态也醒目可见，且可一键展开全部 120 章
    expect(screen.getByTestId("outline-current-volume-badge").textContent).toContain("第 105 章");
    const currentSlot = screen.getByTestId("outline-chapter-slot-105");
    expect(currentSlot.getAttribute("data-current-chapter")).toBe("true");
    expect(currentSlot.getAttribute("aria-current")).toBe("step");

    // 选中第 105 章后切换场景级、卷级与比例缩放，选择状态始终保留
    fireEvent.click(currentSlot);
    expect(onOpenChapter).toHaveBeenCalledWith(105);
    expect(screen.getByTestId("outline-selection-banner").textContent).toContain("第 105 章");

    fireEvent.click(screen.getByTestId("outline-zoom-scene"));
    expect(screen.getByTestId("outline-scene-card-105").getAttribute("data-selected")).toBe("true");
    expect(screen.getByTestId("outline-scene-card-105").textContent).toContain("七号桥墩对峙");
    expect(screen.getByTestId("outline-selection-banner").textContent).toContain("第 105 章");

    fireEvent.click(screen.getByTestId("outline-scale-minus"));
    expect(screen.getByTestId("outline-scale-value").textContent).toBe("85%");
    expect(screen.getByTestId("outline-selection-banner").textContent).toContain("第 105 章");

    fireEvent.click(screen.getByTestId("outline-zoom-volume"));
    expect(screen.getByText(/1\. 起势破局/)).toBeTruthy();
    expect(screen.getByTestId("outline-selection-banner").textContent).toContain("第 105 章");

    fireEvent.click(screen.getByTestId("outline-zoom-chapter"));
    fireEvent.click(screen.getByTestId("volume-expand-all-2"));
    expect(screen.getByTestId("outline-chapter-slot-65")).toBeTruthy();
  });
});
