import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../LiteHealthAndFactsPanel", () => ({
  LiteHealthAndFactsPanel: ({ onPrefillNarrator }: { onPrefillNarrator?: (text: string) => void }) => (
    <button data-testid="facts" onClick={() => onPrefillNarrator?.("定点修句")}>只修这几句</button>
  ),
}));
vi.mock("../NarrativeConsistencyPanel", () => ({
  NarrativeConsistencyPanel: ({
    bookId,
    currentChapter,
    onJumpToChapter,
    onOpenJingweiEntry,
  }: {
    bookId: string;
    currentChapter?: number;
    onJumpToChapter?: (chapterNumber: number) => void;
    onOpenJingweiEntry?: (entryId: string) => boolean;
  }) => (
    <div
      data-testid="mock-consistency"
      data-current={currentChapter ?? ""}
      onClick={() => {
        onJumpToChapter?.(7);
        onOpenJingweiEntry?.("entry-1");
      }}
    >
      {bookId}
    </div>
  ),
}));

import { QualityCenterPanel } from "./QualityCenterPanel";

afterEach(() => {
  cleanup();
});

describe("QualityCenterPanel 质量中心（F2 收敛）", () => {
  const props = {
    bookId: "book-1",
    currentChapter: 12,
    onJumpToChapter: vi.fn(),
    onOpenJingweiEntry: vi.fn(() => true),
  };

  it("旧入口仅显示事实与一致性，不再挂载评分、趋势或健康大盘", () => {
    render(<QualityCenterPanel {...props} />);
    expect(screen.getByRole("region", { name: "事实核对" })).toBeTruthy();
    expect(screen.getByTestId("facts")).toBeTruthy();
    expect(screen.queryByTestId("quality-center-trend")).toBeNull();
    expect(screen.queryByTestId("quality-center-metrics")).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("把定点修句的预填回调传给事实核对", () => {
    const onPrefillNarrator = vi.fn();
    render(<QualityCenterPanel {...props} onPrefillNarrator={onPrefillNarrator} />);
    fireEvent.click(screen.getByRole("button", { name: "只修这几句" }));
    expect(onPrefillNarrator).toHaveBeenCalledWith("定点修句");
  });

  it("保留事实跳章与经纬定位", () => {
    render(<QualityCenterPanel {...props} />);
    const consistency = screen.getByTestId("mock-consistency");
    expect(consistency.textContent).toBe("book-1");
    // 一致性分区透传章节锚点与跳转回调
    expect(consistency.getAttribute("data-current")).toBe("12");
    fireEvent.click(consistency);
    expect(props.onJumpToChapter).toHaveBeenCalledWith(7);
    expect(props.onOpenJingweiEntry).toHaveBeenCalledWith("entry-1");
  });

  it("「文风检测」分区已下线：没有真实正文源时展示的是伪造对比，不再出现", () => {
    render(<QualityCenterPanel {...props} />);
    expect(screen.queryByRole("tab", { name: /文风检测/ })).toBeNull();
    expect(screen.queryByTestId("quality-center-style")).toBeNull();
  });
});
