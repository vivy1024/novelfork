import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BookCover, invalidateBookCoverCache } from "@/components/BookCover";
import { BookManagementPage, bookShelfStatusLabel } from "./BookManagementPage";
import type { RuntimeBookProvisionOperation } from "../runtime/product-contract";

const { mockFetchJson } = vi.hoisted(() => ({ mockFetchJson: vi.fn() }));
vi.mock("@/lib/api-client", () => ({ fetchJson: mockFetchJson }));

vi.mock("./BookCoverEditor", () => ({
  BookCoverEditor: ({
    bookId,
    title,
    onClose,
    onApplied,
  }: {
    bookId: string;
    title: string;
    onClose: () => void;
    onApplied: () => void;
  }) => (
    <div data-testid="mock-cover-editor" data-book-id={bookId}>
      <span>封面编辑：{title}</span>
      <button type="button" onClick={onApplied}>
        应用封面
      </button>
      <button type="button" onClick={onClose}>
        关闭封面编辑
      </button>
    </div>
  ),
}));

beforeEach(() => {
  invalidateBookCoverCache();
  mockFetchJson.mockReset();
  mockFetchJson.mockImplementation(async (path: string) => {
    if (path.endsWith("/cover")) {
      return { current: null };
    }
    return {};
  });
});

afterEach(() => {
  cleanup();
  invalidateBookCoverCache();
});

function operation(bookId: string): RuntimeBookProvisionOperation {
  return { id: `operation-${bookId}`, bookId, state: "ready" };
}

function openBookMoreMenu(title: string) {
  const trigger = screen.getByRole("button", { name: `更多操作：${title}` });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "Enter" });
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
}

describe("书架示例作品入口与空态", () => {
  function props(books: Array<{ id: string; title: string }> = []) {
    return {
      books,
      loading: false,
      error: null,
      onNavigateToBook: vi.fn(),
      onCreateBook: vi.fn(),
      onClaimLegacyBook: vi.fn(),
      onRepairBook: vi.fn(),
      onRebindBookWorkspace: vi.fn(),
      onDeleteBook: vi.fn(),
      onBooksChanged: vi.fn(async () => undefined),
    };
  }

  it("空书架只保留一个突出主动作，并展示免配置示例说明", async () => {
    mockFetchJson.mockResolvedValueOnce({ bookId: "sample-1", created: true, title: "雾港巡夜人" });
    const callbacks = props();
    render(<BookManagementPage {...callbacks} />);

    const emptySection = screen.getByTestId("empty-bookshelf");
    const primaryButtons = Array.from(emptySection.querySelectorAll("button")).filter(
      (btn) => btn.getAttribute("data-variant") === "default",
    );
    expect(primaryButtons.map((btn) => btn.textContent?.trim())).toEqual(["新建作品"]);

    expect(
      screen.getByText("内置 3 章正文、角色设定、伏笔账本与页边批注，无需填写 API Key 即可逛透工作台"),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "体验完整示例作品（免配模型）" }));
    await waitFor(() => expect(callbacks.onNavigateToBook).toHaveBeenCalledWith("sample-1"));
    expect(mockFetchJson).toHaveBeenCalledWith("/api/novelfork/books/sample", { method: "POST" });
    expect(callbacks.onBooksChanged).toHaveBeenCalledTimes(1);
    expect(callbacks.onBooksChanged.mock.invocationCallOrder[0]).toBeLessThan(
      callbacks.onNavigateToBook.mock.invocationCallOrder[0]!,
    );
  });

  it("非空书架使用次要按钮，可直接打开已存在示例，不新建副本", async () => {
    mockFetchJson.mockImplementation(async (path: string) => {
      if (path === "/api/novelfork/books/sample") {
        return { bookId: "existing-sample", created: false, title: "雾港巡夜人" };
      }
      return { current: null };
    });
    const callbacks = props([{ id: "other", title: "我的书" }]);
    render(<BookManagementPage {...callbacks} />);
    const button = screen.getByRole("button", { name: "示例作品" });
    expect(button.getAttribute("data-variant")).toBe("ghost");
    fireEvent.click(button);
    await waitFor(() => expect(callbacks.onNavigateToBook).toHaveBeenCalledWith("existing-sample"));
    expect(screen.queryByText("体验完整示例作品（免配模型）")).toBeNull();
  });

  it("准备期间阻止重复点击；失败留在书架并显示常驻错误，可重试", async () => {
    let reject!: (reason: Error) => void;
    mockFetchJson.mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
    );
    const callbacks = props();
    render(<BookManagementPage {...callbacks} />);
    fireEvent.click(screen.getByRole("button", { name: "体验完整示例作品（免配模型）" }));
    const pending = screen.getByRole("button", { name: "正在准备示例作品…" });
    expect((pending as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(pending);
    expect(mockFetchJson).toHaveBeenCalledTimes(1);
    reject(new Error("目录暂时不可写，请重试"));
    expect(await screen.findByText("目录暂时不可写，请重试")).toBeTruthy();
    expect(callbacks.onNavigateToBook).not.toHaveBeenCalled();
    mockFetchJson.mockResolvedValueOnce({ bookId: "sample-retry", created: true, title: "雾港巡夜人" });
    fireEvent.click(screen.getByRole("button", { name: "体验完整示例作品（免配模型）" }));
    await waitFor(() => expect(callbacks.onNavigateToBook).toHaveBeenCalledWith("sample-retry"));
  });
});

describe("书架状态标签与真实进度", () => {
  it("可写的书不挂英文状态徽标，其他阶段显示中文", () => {
    expect(bookShelfStatusLabel("ready")).toBeNull();
    expect(bookShelfStatusLabel(undefined)).toBeNull();
    expect(bookShelfStatusLabel("runtime-bound")).toBe("准备中");
    expect(bookShelfStatusLabel("failed")).toBe("创建失败");
    expect(bookShelfStatusLabel("compensation-required")).toBe("需要修复");
    expect(bookShelfStatusLabel("something-new")).toBe("状态异常");
  });

  it("书架卡片上不出现原始状态值 ready，多书区分最近创作与全部作品", () => {
    render(
      <BookManagementPage
        books={[
          { id: "book-1", title: "长夜", status: "ready", updatedAt: "2026-04-01T10:00:00Z" },
          { id: "book-2", title: "旧梦", status: "failed", updatedAt: "2026-03-01T10:00:00Z" },
        ]}
        loading={false}
        error={null}
        onNavigateToBook={vi.fn()}
        onCreateBook={vi.fn()}
        onClaimLegacyBook={vi.fn()}
        onRepairBook={vi.fn()}
        onRebindBookWorkspace={vi.fn()}
        onDeleteBook={vi.fn()}
      />,
    );
    expect(screen.queryByText("ready")).toBeNull();
    expect(screen.queryByText("failed")).toBeNull();
    expect(screen.getAllByTestId("book-shelf-status").map((node) => node.textContent)).toEqual(["创建失败"]);
    expect(screen.getByTestId("recent-book-hero").textContent).toContain("长夜");
    expect(screen.getAllByTestId("book-shelf-card")).toHaveLength(2);
  });

  it("展示 /books/:bookId/cover 返回的真实进度字段，无数据时不编造", async () => {
    mockFetchJson.mockImplementation(async (path: string) => {
      if (path === "/books/book-1/cover") {
        return {
          current: null,
          progress: {
            volume: "第一卷",
            chapterNumber: 3,
            chapterTitle: "雾港灯塔",
            wordCount: 12800,
          },
        };
      }
      return { current: null };
    });

    render(
      <BookManagementPage
        books={[{ id: "book-1", title: "雾港巡夜人", status: "ready" }]}
        loading={false}
        error={null}
        onNavigateToBook={vi.fn()}
        onCreateBook={vi.fn()}
        onClaimLegacyBook={vi.fn()}
        onRepairBook={vi.fn()}
        onRebindBookWorkspace={vi.fn()}
        onDeleteBook={vi.fn()}
      />,
    );

    expect(await screen.findByText("第一卷")).toBeTruthy();
    expect(screen.getByText("第 3 章 · 雾港灯塔")).toBeTruthy();
    expect(screen.getByText("1.3 万字")).toBeTruthy();
  });

  it("地址要求新建作品时直接打开新建对话框，并通知宿主清掉一次性请求", async () => {
    const onCreateRequestHandled = vi.fn();
    const props = {
      books: [{ id: "book-1", title: "长夜", status: "ready" }],
      loading: false,
      error: null,
      onNavigateToBook: vi.fn(),
      onCreateBook: vi.fn(),
      onClaimLegacyBook: vi.fn(),
      onRepairBook: vi.fn(),
      onRebindBookWorkspace: vi.fn(),
      onDeleteBook: vi.fn(),
      onCreateRequestHandled,
    };
    const { rerender } = render(<BookManagementPage {...props} />);
    expect(screen.queryByRole("dialog")).toBeNull();

    rerender(<BookManagementPage {...props} createRequested />);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("新建作品");
    expect(onCreateRequestHandled).toHaveBeenCalledTimes(1);

    // 宿主清掉请求后对话框保持打开，由作者自己取消或提交。
    rerender(<BookManagementPage {...props} createRequested={false} />);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(onCreateRequestHandled).toHaveBeenCalledTimes(1);
  });
});

describe("BookCover 真实缩略图、叠字与失效回退", () => {
  it("按需加载真实缩略图并在 showText=true 时叠排书名与作者名", async () => {
    mockFetchJson.mockResolvedValueOnce({
      current: {
        thumbnail: "data:image/png;base64,AAAA",
        showText: true,
        author: "林雾",
      },
    });

    render(<BookCover bookId="book-cover-1" title="雾港巡夜人" />);
    const cover = await screen.findByTestId("book-cover");
    await waitFor(() => expect(cover.getAttribute("data-has-cover")).toBe("true"));
    expect(mockFetchJson).toHaveBeenCalledWith("/books/book-cover-1/cover");
    const overlay = screen.getByTestId("book-cover-overlay");
    expect(overlay.textContent).toContain("雾港巡夜人");
    expect(overlay.textContent).toContain("林雾");
  });

  it("showText=false 时不叠字，图片加载失败时回退到主题题签", async () => {
    mockFetchJson.mockResolvedValueOnce({
      current: {
        thumbnail: "data:image/png;base64,BROKEN",
        showText: false,
        author: "林雾",
      },
    });

    render(<BookCover bookId="book-cover-2" title="长夜灯塔" />);
    const cover = await screen.findByTestId("book-cover");
    await waitFor(() => expect(cover.getAttribute("data-has-cover")).toBe("true"));
    expect(screen.queryByTestId("book-cover-overlay")).toBeNull();

    const img = cover.querySelector("img")!;
    fireEvent.error(img);
    await waitFor(() => expect(cover.getAttribute("data-has-cover")).toBe("false"));
    expect(cover.querySelector(".nf-book-cover__slip")).toBeTruthy();
  });
});

describe("BookCoverEditor 挂载与应用刷新", () => {
  it("默认不挂载，点击更换封面后挂载，应用时刷新封面与书架", async () => {
    const onBooksChanged = vi.fn(async () => undefined);
    render(
      <BookManagementPage
        books={[{ id: "book-1", title: "长夜" }]}
        loading={false}
        error={null}
        onNavigateToBook={vi.fn()}
        onCreateBook={vi.fn()}
        onClaimLegacyBook={vi.fn()}
        onRepairBook={vi.fn()}
        onRebindBookWorkspace={vi.fn()}
        onDeleteBook={vi.fn()}
        onBooksChanged={onBooksChanged}
      />,
    );

    expect(screen.queryByTestId("mock-cover-editor")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更换封面" }));
    const editor = await screen.findByTestId("mock-cover-editor");
    expect(editor.getAttribute("data-book-id")).toBe("book-1");

    fireEvent.click(screen.getByRole("button", { name: "应用封面" }));
    expect(onBooksChanged).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "关闭封面编辑" }));
    expect(screen.queryByTestId("mock-cover-editor")).toBeNull();
  });
});

describe("BookManagementPage Runtime maintenance actions", () => {
  it("repairs a listed book through the Runtime product callback", async () => {
    const onRepairBook = vi.fn(async (bookId: string) => operation(bookId));
    render(
      <BookManagementPage
        books={[{ id: "book-1", title: "长夜" }]}
        loading={false}
        error={null}
        onNavigateToBook={vi.fn()}
        onCreateBook={vi.fn()}
        onClaimLegacyBook={vi.fn()}
        onRepairBook={onRepairBook}
        onRebindBookWorkspace={vi.fn()}
        onDeleteBook={vi.fn()}
      />,
    );

    openBookMoreMenu("长夜");
    fireEvent.click(await screen.findByRole("menuitem", { name: "修复绑定" }));

    await waitFor(() => expect(onRepairBook).toHaveBeenCalledWith("book-1"));
    expect(await screen.findByText(/作品已检查/)).not.toBeNull();
  });

  it("rebinds a listed book workspace through the product callback", async () => {
    const onRebindBookWorkspace = vi.fn(async (bookId: string, workspaceRoot: string) => ({
      bookId,
      bookRoot: workspaceRoot,
      runtimeProjectId: "project-1",
    }));
    render(
      <BookManagementPage
        books={[{ id: "book-1", title: "长夜" }]}
        loading={false}
        error={null}
        onNavigateToBook={vi.fn()}
        onCreateBook={vi.fn()}
        onClaimLegacyBook={vi.fn()}
        onRepairBook={vi.fn()}
        onRebindBookWorkspace={onRebindBookWorkspace}
        onDeleteBook={vi.fn()}
      />,
    );

    openBookMoreMenu("长夜");
    fireEvent.click(await screen.findByRole("menuitem", { name: "修正目录" }));
    fireEvent.change(screen.getByLabelText("正确目录"), {
      target: { value: "D:\\\\Books\\\\changye" },
    });
    fireEvent.click(screen.getByRole("button", { name: "确认修正" }));

    await waitFor(() =>
      expect(onRebindBookWorkspace).toHaveBeenCalledWith(
        "book-1",
        "D:\\\\Books\\\\changye",
      ),
    );
    expect(await screen.findByText(/工作目录已修正/)).not.toBeNull();
  });

  it("requires exact book title confirmation before deleting a book", async () => {
    const onDeleteBook = vi.fn(async () => undefined);
    render(
      <BookManagementPage
        books={[{ id: "book-1", title: "长夜" }]}
        loading={false}
        error={null}
        onNavigateToBook={vi.fn()}
        onCreateBook={vi.fn()}
        onClaimLegacyBook={vi.fn()}
        onRepairBook={vi.fn()}
        onRebindBookWorkspace={vi.fn()}
        onDeleteBook={onDeleteBook}
      />,
    );

    openBookMoreMenu("长夜");
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除作品" }));
    const confirmBtn = screen.getByRole("button", { name: "永久删除" }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("作品名"), { target: { value: "长夜" } });
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(onDeleteBook).toHaveBeenCalledWith("book-1"));
  });

  it("claims a legacy book by bookId without accepting a browser path", async () => {
    const onClaimLegacyBook = vi.fn(async (bookId: string) => operation(bookId));
    render(
      <BookManagementPage
        books={[]}
        loading={false}
        error={null}
        onNavigateToBook={vi.fn()}
        onCreateBook={vi.fn()}
        onClaimLegacyBook={onClaimLegacyBook}
        onRepairBook={vi.fn()}
        onRebindBookWorkspace={vi.fn()}
        onDeleteBook={vi.fn()}
      />,
    );

    fireEvent.click(screen.getAllByRole("button", { name: "接管旧作品" })[0]!);
    fireEvent.change(screen.getByLabelText("作品编号"), { target: { value: "legacy-book" } });
    fireEvent.click(screen.getByRole("button", { name: "确认接管" }));

    await waitFor(() => expect(onClaimLegacyBook).toHaveBeenCalledWith("legacy-book"));
    expect(await screen.findByText(/旧作品 legacy-book 已接管/)).not.toBeNull();
  });
});
