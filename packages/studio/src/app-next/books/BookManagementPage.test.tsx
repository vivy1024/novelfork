import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BookManagementPage, bookShelfStatusLabel } from "./BookManagementPage";
import type { RuntimeBookProvisionOperation } from "../runtime/product-contract";

const { sampleFetch } = vi.hoisted(() => ({ sampleFetch: vi.fn() }));
vi.mock("@/lib/api-client", () => ({ fetchJson: sampleFetch }));
beforeEach(() => { sampleFetch.mockReset(); });
afterEach(cleanup);

function operation(bookId: string): RuntimeBookProvisionOperation {
  return { id: `operation-${bookId}`, bookId, state: "ready" };
}

describe("书架示例作品入口", () => {
  function props(books: Array<{ id: string; title: string }> = []) {
    return { books, loading: false, error: null, onNavigateToBook: vi.fn(), onCreateBook: vi.fn(), onClaimLegacyBook: vi.fn(), onRepairBook: vi.fn(), onRebindBookWorkspace: vi.fn(), onDeleteBook: vi.fn(), onBooksChanged: vi.fn(async () => undefined) };
  }

  it("空书架展示免配置说明，创建后刷新绑定摘要并进入写作台", async () => {
    sampleFetch.mockResolvedValue({ bookId: "sample-1", created: true, title: "雾港巡夜人" });
    const callbacks = props();
    render(<BookManagementPage {...callbacks} />);
    expect(screen.getByText("内置 3 章正文、角色设定、伏笔账本与页边批注，无需填写 API Key 即可逛透工作台")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "体验完整示例作品（免配模型）" }));
    await waitFor(() => expect(callbacks.onNavigateToBook).toHaveBeenCalledWith("sample-1"));
    expect(sampleFetch).toHaveBeenCalledWith("/api/novelfork/books/sample", { method: "POST" });
    expect(callbacks.onBooksChanged).toHaveBeenCalledTimes(1);
    expect(callbacks.onBooksChanged.mock.invocationCallOrder[0]).toBeLessThan(callbacks.onNavigateToBook.mock.invocationCallOrder[0]!);
  });

  it("非空书架使用次要按钮，可直接打开已存在示例，不新建副本", async () => {
    sampleFetch.mockResolvedValue({ bookId: "existing-sample", created: false, title: "雾港巡夜人" });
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
    sampleFetch.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    const callbacks = props();
    render(<BookManagementPage {...callbacks} />);
    fireEvent.click(screen.getByRole("button", { name: "体验完整示例作品（免配模型）" }));
    const pending = screen.getByRole("button", { name: "正在准备示例作品…" });
    expect((pending as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(pending);
    expect(sampleFetch).toHaveBeenCalledTimes(1);
    reject(new Error("目录暂时不可写，请重试"));
    expect(await screen.findByText("目录暂时不可写，请重试")).toBeTruthy();
    expect(callbacks.onNavigateToBook).not.toHaveBeenCalled();
    sampleFetch.mockResolvedValueOnce({ bookId: "sample-retry", created: true, title: "雾港巡夜人" });
    fireEvent.click(screen.getByRole("button", { name: "体验完整示例作品（免配模型）" }));
    await waitFor(() => expect(callbacks.onNavigateToBook).toHaveBeenCalledWith("sample-retry"));
  });
});

describe("书架状态标签", () => {
  it("可写的书不挂英文状态徽标，其他阶段显示中文", () => {
    expect(bookShelfStatusLabel("ready")).toBeNull();
    expect(bookShelfStatusLabel(undefined)).toBeNull();
    expect(bookShelfStatusLabel("runtime-bound")).toBe("准备中");
    expect(bookShelfStatusLabel("failed")).toBe("创建失败");
    expect(bookShelfStatusLabel("compensation-required")).toBe("需要修复");
    expect(bookShelfStatusLabel("something-new")).toBe("状态异常");
  });

  it("书架卡片上不出现原始状态值 ready", () => {
    render(
      <BookManagementPage
        books={[{ id: "book-1", title: "长夜", status: "ready" }, { id: "book-2", title: "旧梦", status: "failed" }]}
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

    fireEvent.click(screen.getByRole("button", { name: "修复绑定" }));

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

    fireEvent.click(screen.getByRole("button", { name: "修正目录" }));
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

    fireEvent.click(screen.getAllByRole("button", { name: "接管旧作品" })[0]);
    fireEvent.change(screen.getByLabelText("作品编号"), { target: { value: "legacy-book" } });
    fireEvent.click(screen.getByRole("button", { name: "确认接管" }));

    await waitFor(() => expect(onClaimLegacyBook).toHaveBeenCalledWith("legacy-book"));
    expect(await screen.findByText(/旧作品 legacy-book 已接管/)).not.toBeNull();
  });

  it("删除确认与成功提示说明外部目录不会被删除，不再声称删除作品文件", async () => {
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

    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("放在你自己文件夹里的文件保留不动");
    expect(dialog.textContent).toContain("放在默认位置的作品文件会一并删除");
    expect(dialog.textContent).not.toContain("会删除作品文件");

    fireEvent.change(screen.getByLabelText("作品名"), { target: { value: "长夜" } });
    fireEvent.click(screen.getByRole("button", { name: "永久删除" }));

    await waitFor(() => expect(onDeleteBook).toHaveBeenCalledWith("book-1"));
    expect(await screen.findByText(/作品 长夜 已删除.*你自己文件夹里的文件保留不动/)).not.toBeNull();
  });

  it("provides cover and per-book settings shortcut on shelf cards", () => {
    const onNavigateToBook = vi.fn();
    render(
      <BookManagementPage
        books={[{ id: "book-1", title: "长夜", platform: "qidian", chapterWordCount: 3000 }]}
        loading={false}
        error={null}
        onNavigateToBook={onNavigateToBook}
        onCreateBook={vi.fn()}
        onClaimLegacyBook={vi.fn()}
        onRepairBook={vi.fn()}
        onRebindBookWorkspace={vi.fn()}
        onDeleteBook={vi.fn()}
      />,
    );

    expect(screen.getByTestId("book-cover")).toBeTruthy();
    expect(screen.getByText(/起点 · 每章 3000 字/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "本书设置" }));
    expect(onNavigateToBook).toHaveBeenCalledWith("book-1", "settings");
  });
});
