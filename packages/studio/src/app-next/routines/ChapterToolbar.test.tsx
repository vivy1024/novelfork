// @vitest-environment jsdom
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { ChapterToolbar } from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench";

describe("ChapterToolbar (Studio DOM Integration)", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(
      url.includes("/filter/deslop")
        ? { result: { edits: [], manualFlags: [{ rule: "tone", excerpt: "不自然的转折", reason: "过渡生硬" }] } }
        : { issues: [{ issueId: "issue-1", category: "AI套词", severity: "warning", description: "「不自然的转折」用词生硬" }] },
    )));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("章节体检仅保留本地润色、已保存的审稿意见与发布检查", async () => {
    render(<ChapterToolbar bookId="book-1" chapterNumber={1} content="正文中有不自然的转折。" />);
    const toggle = screen.getByRole("button", { name: "章节体检" });
    fireEvent.click(toggle);
    expect(screen.getByText("人味润色")).toBeTruthy();
    expect(screen.queryByText(/叙事审计|对抗审查|审查本章/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "扫描本章" }));
    expect(await screen.findByText(/过渡生硬/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /交叙述者/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "发布检查" }));
    expect(screen.getByText("全书发布检查")).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.queryByText("发布检查")).toBeNull();
  });

  it("审稿记录只提供原文定位，切换章节清除旧定位提示", async () => {
    const props = { bookId: "book-1", content: "正文中有不自然的转折句式出现。" };
    const { rerender } = render(<ChapterToolbar {...props} chapterNumber={1} />);
    fireEvent.click(screen.getByRole("button", { name: "章节体检" }));
    fireEvent.click(screen.getByRole("button", { name: /本章审稿/ }));
    fireEvent.click(await screen.findByRole("button", { name: "定位原文" }));
    expect(screen.getByText("已定位：不自然的转折")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "生成修订提案" })).toBeNull();
    rerender(<ChapterToolbar {...props} chapterNumber={2} />);
    expect(screen.queryByText(/已定位：/)).toBeNull();
  });
});
