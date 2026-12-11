import { RouterProvider, createMemoryHistory, createRouter } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const useShellDataMock = vi.hoisted(() => vi.fn());
const useRuntimeShellDataMock = vi.hoisted(() => vi.fn());
const fetchMock = vi.hoisted(() => vi.fn());

vi.mock("./shell", async () => {
  const actual = await vi.importActual<typeof import("./shell")>("./shell");
  return {
    ...actual,
    useShellData: useShellDataMock,
  };
});

vi.mock("./runtime/useRuntimeShellData", () => ({
  useRuntimeShellData: useRuntimeShellDataMock,
}));

vi.mock("./runtime/RuntimeWritingWorkbenchRoute", () => ({
  RuntimeWritingWorkbenchRoute: ({ bookId, activeZone, dissectMode, dissectDocPath }: {
    bookId: string;
    activeZone?: string;
    dissectMode?: string;
    dissectDocPath?: string;
  }) => <div data-testid="workbench-route">{[bookId, activeZone, dissectMode, dissectDocPath].filter(Boolean).join(" | ")}</div>,
}));

import { StudioNextApp } from "./StudioNextApp";
import { routeTree } from "./router";
import { RouterTestHarness } from "./test-helpers/router-harness";

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length() { return this.values.size; }
  clear() { this.values.clear(); }
  getItem(key: string) { return this.values.get(key) ?? null; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string) { this.values.delete(key); }
  setItem(key: string, value: string) { this.values.set(key, String(value)); }
}

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: new MemoryStorage() });
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: new MemoryStorage() });
  fetchMock.mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const shellData = {
    books: [{ id: "book-1", title: "测试作品" }],
    sessions: [],
    providerSummary: null,
    providerStatus: { hasUsableModel: true },
    loading: false,
    error: null,
    reload: vi.fn(),
  };
  useShellDataMock.mockReturnValue(shellData);
  useRuntimeShellDataMock.mockReturnValue(shellData);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderProductionRoute(initialPath: string, books: { id: string; title: string }[]) {
  useShellDataMock.mockReturnValue({ ...useShellDataMock(), books });
  useRuntimeShellDataMock.mockReturnValue({ ...useRuntimeShellDataMock(), books });
  const history = createMemoryHistory({ initialEntries: [initialPath] });
  const router = createRouter({ routeTree, history, defaultComponent: StudioNextApp });
  render(<RouterProvider router={router} />);
  return history;
}

const twoBooks = [{ id: "book-1", title: "第一部" }, { id: "book-2", title: "第二部" }];
const reportPath = "story/dissect-library/小说/样书/报告 #1.md";

describe("StudioNextApp 拆书入口（生产路由树）", () => {
  it("空书架直接访问显示空态，且可前往书架", async () => {
    const history = renderProductionRoute("/next/dissect", []);
    const empty = await screen.findByTestId("global-dissect-empty");
    expect(history.location.pathname).toBe("/next/dissect");
    fireEvent.click(within(empty).getByRole("button", { name: "前往作品书架" }));
    expect(history.location.pathname).toBe("/next/books");
  });

  it.each([["打开拆书", "dissect"], ["打开练笔", "dissect | practice"]])("从侧栏进入并为第二本作品%s", async (label, expected) => {
    const history = renderProductionRoute("/next", twoBooks);
    const sidebar = await screen.findByTestId("shell-sidebar");
    fireEvent.click(within(sidebar).getByRole("button", { name: "拆书与练笔" }));
    const page = await screen.findByTestId("global-dissect-page");
    expect(history.location.pathname).toBe("/next/dissect");
    expect(within(page).getByRole("heading", { name: "第一部" })).toBeTruthy();
    const second = within(page).getByRole("heading", { name: "第二部" }).closest("li")!;
    fireEvent.click(within(second).getByRole("button", { name: label }));
    expect((await screen.findByTestId("workbench-route")).textContent).toBe(`book-2 | ${expected}`);
    expect(history.location.pathname).toBe("/next/books/book-2");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/dissect-library"))).toBe(false);
  });

  it("全局指定文档链接选书后与直达单书链接进入同一工作台", async () => {
    const query = `doc=${encodeURIComponent(reportPath)}`;
    renderProductionRoute(`/next/dissect?${query}`, twoBooks);
    const page = await screen.findByTestId("global-dissect-page");
    const second = within(page).getByRole("heading", { name: "第二部" }).closest("li")!;
    fireEvent.click(within(second).getByRole("button", { name: "打开指定文档" }));
    expect((await screen.findByTestId("workbench-route")).textContent).toBe(`book-2 | dissect | ${reportPath}`);
    cleanup();
    renderProductionRoute(`/next/books/book-2?zone=dissect&${query}`, twoBooks);
    expect((await screen.findByTestId("workbench-route")).textContent).toBe(`book-2 | dissect | ${reportPath}`);
  });
});

describe("StudioNextApp product entry", () => {
  it("mounts AgentShell and opens the unified bookshelf directly instead of a duplicate author home", async () => {
    render(<RouterTestHarness component={() => <StudioNextApp />} initialPath="/next" />);

    expect(await screen.findByTestId("shell-sidebar")).toBeTruthy();
    expect(within(screen.getByTestId("shell-sidebar")).getByRole("button", { name: "测试作品" })).toBeTruthy();
    expect(screen.queryByTestId("runtime-p0-shell")).toBeNull();
  });
});
