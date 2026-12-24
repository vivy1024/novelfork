import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { RUNTIME_AUTH_INVALIDATED_EVENT } from "../runtime/auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BookCover, invalidateBookCoverCache } from "@/components/BookCover";
import { BookShelfCard, RecentBookHero } from "./BookShelfCard";
import {
  bookShelfStatusLabel,
  buildBookProgressItems,
  formatBookUpdatedAt,
  formatWordCount,
  pickRecentBook,
} from "./book-shelf-utils";

const { mockFetchJson } = vi.hoisted(() => ({ mockFetchJson: vi.fn() }));
vi.mock("@/lib/api-client", () => ({ fetchJson: mockFetchJson }));

beforeEach(() => {
  invalidateBookCoverCache();
  mockFetchJson.mockReset();
  mockFetchJson.mockResolvedValue({ current: null });
});

afterEach(() => {
  cleanup();
  invalidateBookCoverCache();
});

describe("book-shelf-utils 真实数据格式化与最近作品选择", () => {
  it("按真实 updatedAt 选择最近创作作品，无时间时不编造", () => {
    expect(pickRecentBook([])).toBeNull();
    expect(
      pickRecentBook([
        { id: "a", title: "旧书", updatedAt: "2026-03-01T10:00:00Z" },
        { id: "b", title: "新书", updatedAt: "2026-04-02T10:00:00Z" },
      ])?.id,
    ).toBe("b");
    expect(formatBookUpdatedAt(undefined)).toBeNull();
    expect(formatBookUpdatedAt("not-a-date")).toBeNull();
    expect(formatWordCount(undefined)).toBeNull();
    expect(formatWordCount(12800, "zh")).toBe("1.3 万字");
    expect(formatWordCount(850, "en")).toBe("850 词");
  });

  it("缺失字段直接省略，不虚构章节或字数", () => {
    expect(buildBookProgressItems({ id: "b1", title: "空书" })).toEqual([]);
    expect(
      buildBookProgressItems(
        { id: "b2", title: "雾港巡夜人", platform: "qidian" },
        { volume: "第一卷", chapterNumber: 3, chapterTitle: "雾港灯塔", wordCount: 9500 },
      ),
    ).toEqual(["第一卷", "第 3 章 · 雾港灯塔", "9,500 字", "起点"]);
  });

  it("状态标签映射正确", () => {
    expect(bookShelfStatusLabel("ready")).toBeNull();
    expect(bookShelfStatusLabel("runtime-bound")).toBe("准备中");
    expect(bookShelfStatusLabel("failed")).toBe("创建失败");
    expect(bookShelfStatusLabel("compensation-required")).toBe("需要修复");
  });
});

describe("BookCover 缩略图、独立叠字与失效回退", () => {
  it.each([403, 404])("%i 回退题签，重新进入同书时重新请求", async (status) => {
    mockFetchJson.mockRejectedValueOnce(Object.assign(new Error("不可用"), { status }))
      .mockResolvedValueOnce({ current: { thumbnail: "data:image/png;base64,AAAA", showText: false } });
    const first = render(<BookCover bookId="retry" title="山河" />);
    await act(async () => {});
    expect(screen.getByTestId("book-cover").getAttribute("data-has-cover")).toBe("false");
    expect(mockFetchJson).toHaveBeenCalledTimes(1);
    first.unmount();
    render(<BookCover bookId="retry" title="山河" />);
    await waitFor(() => expect(screen.getByTestId("book-cover").querySelector("img")).toBeTruthy());
    expect(mockFetchJson).toHaveBeenCalledTimes(2);
  });

  it("退出登录清除已显示的书封，同书重登录时旧请求不能覆盖新封面", async () => {
    const previous = { current: { thumbnail: "data:image/png;base64,AAAA", showText: true, author: "甲" } };
    let resolve!: (data: typeof previous) => void;
    const late = new Promise<typeof previous>((done) => { resolve = done; });
    mockFetchJson.mockResolvedValueOnce(previous).mockReturnValueOnce(late)
      .mockResolvedValueOnce({ current: { thumbnail: "data:image/png;base64,BBBB", showText: true, author: "乙" } });
    const first = render(<BookCover bookId="same" title="山河" />);
    expect(await screen.findByText("甲")).toBeTruthy();
    act(() => {
      invalidateBookCoverCache("same");
      window.dispatchEvent(new CustomEvent(RUNTIME_AUTH_INVALIDATED_EVENT));
    });
    expect(screen.queryByText("甲")).toBeNull();
    first.unmount();
    render(<BookCover bookId="same" title="山河" />);
    expect(await screen.findByText("乙")).toBeTruthy();
    await act(async () => { resolve(previous); await late; });
    expect(screen.queryByText("甲")).toBeNull();
    expect(screen.getByText("乙")).toBeTruthy();
    expect(mockFetchJson).toHaveBeenCalledTimes(3);
  });

  it("按需请求 /books/:bookId/cover，showText=true 时叠排书名与作者名", async () => {
    mockFetchJson.mockResolvedValueOnce({
      current: {
        thumbnail: "data:image/png;base64,AAAA",
        showText: true,
        author: "林雾",
      },
    });

    render(<BookCover bookId="book-1" title="雾港巡夜人" />);
    const cover = await screen.findByTestId("book-cover");
    await waitFor(() => expect(cover.getAttribute("data-has-cover")).toBe("true"));
    expect(mockFetchJson).toHaveBeenCalledWith("/books/book-1/cover");
    const overlay = screen.getByTestId("book-cover-overlay");
    expect(overlay.textContent).toContain("雾港巡夜人");
    expect(overlay.textContent).toContain("林雾");
  });

  it("showText=false 不叠字，图片 onError 时回退主题题签", async () => {
    mockFetchJson.mockResolvedValueOnce({
      current: {
        thumbnail: "data:image/png;base64,BROKEN",
        showText: false,
        author: "林雾",
      },
    });

    render(<BookCover bookId="book-2" title="长夜灯塔" />);
    const cover = await screen.findByTestId("book-cover");
    await waitFor(() => expect(cover.getAttribute("data-has-cover")).toBe("true"));
    expect(screen.queryByTestId("book-cover-overlay")).toBeNull();

    fireEvent.error(cover.querySelector("img")!);
    await waitFor(() => expect(cover.getAttribute("data-has-cover")).toBe("false"));
    expect(cover.querySelector(".nf-book-cover__slip")).toBeTruthy();
  });
});

describe("RecentBookHero 与 BookShelfCard 交互", () => {
  it("展示真实进度并触发继续写作与更换封面", async () => {
    mockFetchJson.mockResolvedValueOnce({
      current: null,
      progress: {
        volume: "第一卷",
        chapterNumber: 3,
        chapterTitle: "雾港灯塔",
        wordCount: 12800,
      },
    });
    const onOpenBook = vi.fn();
    const onEditCover = vi.fn();

    render(
      <RecentBookHero
        book={{ id: "book-hero", title: "雾港巡夜人", status: "ready" }}
        busy={false}
        manuscriptImportEnabled={false}
        archiveExportEnabled={false}
        onOpenBook={onOpenBook}
        onResumeManuscript={vi.fn()}
        onEditCover={onEditCover}
        onRepairBook={vi.fn()}
        onRebindBook={vi.fn()}
        onExportArchive={vi.fn()}
        onDeleteBook={vi.fn()}
      />,
    );

    expect(await screen.findByText("第 3 章 · 雾港灯塔")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "继续写作" }));
    expect(onOpenBook).toHaveBeenCalledWith("book-hero");

    fireEvent.click(screen.getByRole("button", { name: "更换封面" }));
    expect(onEditCover).toHaveBeenCalledTimes(1);
  });

  it("书架标明卷章字数含草稿，并保留长标题与封面入口", async () => {
    mockFetchJson.mockResolvedValueOnce({ current: null, progress: { volume: "1 卷 · 4 章", wordCount: 3974 } });
    const onEditCover = vi.fn();
    const longTitle = "这是一本非常非常非常长的书名测试卡片在窄屏下不会撑破布局";
    render(
      <BookShelfCard
        book={{ id: "book-long", title: longTitle, status: "ready" }}
        busy={false}
        manuscriptImportEnabled={false}
        archiveExportEnabled={false}
        onOpenBook={vi.fn()}
        onResumeManuscript={vi.fn()}
        onEditCover={onEditCover}
        onRepairBook={vi.fn()}
        onRebindBook={vi.fn()}
        onExportArchive={vi.fn()}
        onDeleteBook={vi.fn()}
      />,
    );

    expect(await screen.findByText("创作统计（含草稿）：1 卷 · 4 章 · 3,974 字")).toBeTruthy();
    expect(screen.getByText(longTitle)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: `更换《${longTitle}》封面` }));
    expect(onEditCover).toHaveBeenCalledTimes(1);
  });
});
