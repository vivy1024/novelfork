import { RouterProvider, createMemoryHistory, createRouter } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  RuntimeWritingWorkbenchRoute: ({ bookId, activeZone, dissectMode, dissectDocPath, modelSetupRequired, onConfigureModel }: {
    bookId: string;
    activeZone?: string;
    dissectMode?: string;
    dissectDocPath?: string;
    modelSetupRequired?: boolean;
    onConfigureModel?: () => void;
  }) => <div data-testid="workbench-route">
    {[bookId, activeZone, dissectMode, dissectDocPath].filter(Boolean).join(" | ")}
    {modelSetupRequired ? <button type="button" onClick={onConfigureModel}>去设置模型</button> : null}
  </div>,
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

describe("StudioNextApp 工作台的模型设置入口", () => {
  it.each([
    { hasProvider: false, path: "/next/settings/providers" },
    { hasProvider: true, path: "/next/settings/models" },
  ])("按照服务商状态进入 $path", async ({ hasProvider, path }) => {
    useRuntimeShellDataMock.mockReturnValue({ ...useRuntimeShellDataMock(), providerStatus: { hasUsableModel: false, hasProvider } });
    const history = renderProductionRoute("/next/books/book-1", twoBooks);
    const workbench = await screen.findByTestId("workbench-route");
    fireEvent.click(within(workbench).getByRole("button", { name: "去设置模型" }));
    await waitFor(() => expect(history.location.pathname).toBe(path));
  });

  it("连接中的空状态不能当成模型未配置", async () => {
    useRuntimeShellDataMock.mockReturnValue({ ...useRuntimeShellDataMock(), providerStatus: { hasUsableModel: false }, loading: true });
    renderProductionRoute("/next/books/book-1", twoBooks);
    const workbench = await screen.findByTestId("workbench-route");
    expect(within(workbench).queryByRole("button", { name: "去设置模型" })).toBeNull();
  });
});

describe("StudioNextApp 拆书入口（生产路由树）", () => {
  beforeEach(() => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path === "/api/novelfork/study") return Response.json({ scopeId: "private-user-1" });
      if (path.endsWith("/tree")) return Response.json({ tree: null, referenceFiles: [] });
      if (path.endsWith("/sessions")) return Response.json({ sessions: [] });
      return Response.json({});
    });
  });

  it.each(["2", "0", "7"])("个人库深链优先于旧书签，章序 %s 无效或越界时停在书架", async (ordinal) => {
    localStorage.setItem("novelfork:b4-active-reading:personal:private-user-1", JSON.stringify({
      slug: "山海", kind: "novel", ordinal: 1, activeInDesk: true,
    }));
    const chapters: string[] = [];
    fetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/novelfork/study") return Response.json({ scopeId: "private-user-1" });
      if (url.endsWith("/tree")) return Response.json({
        tree: {
          path: "story/dissect-library", title: "拆书库", kind: "directory",
          children: ["小说", "知识书"].map((title) => ({
            path: `story/dissect-library/${title}`, title, kind: "directory",
            children: [{
              path: `story/dissect-library/${title}/山海`, title: "山海", kind: "directory", children: [],
              meta: { bookTitle: "山海", bookKind: title === "小说" ? "novel" : "knowledge", totalChapters: 3, analyzedRanges: [] },
            }],
          })),
        },
        referenceFiles: [],
      });
      if (url.includes("/chapters/")) {
        chapters.push(decodeURIComponent(url));
        return Response.json({ slug: "山海", bookKind: "knowledge", chapterNumber: 2, paragraphs: ["知识书第二节原文"] });
      }
      return Response.json({});
    });
    renderProductionRoute(`/next/dissect?slug=${encodeURIComponent("山海")}&kind=knowledge&ordinal=${ordinal}`, twoBooks);
    const page = await screen.findByTestId("global-dissect-page", {}, { timeout: 8000 });
    if (ordinal === "2") {
      await within(page).findByRole("button", { name: "让 AI 精读本节" });
      expect(chapters).toEqual(["/api/novelfork/study/dissect-library/books/山海/chapters/2?kind=knowledge"]);
    } else {
      await within(page).findAllByRole("button", { name: "进入拆书研习" });
      expect(chapters).toEqual([]);
    }
  });

  it("空书架直接导入参考书、切换个人练笔，不创建或借用作品", async () => {
    const history = renderProductionRoute("/next/dissect", []);
    const page = await screen.findByTestId("global-dissect-page", {}, { timeout: 8000 });
    fireEvent.click(await within(page).findByRole("button", { name: "导入参考书" }));
    expect(await within(page).findByText("参考书信息")).toBeTruthy();
    fireEvent.mouseDown(within(page).getByRole("tab", { name: "刻意练笔" }), { button: 0 });
    expect(await screen.findByTestId("practice-workshop")).toBeTruthy();
    expect(history.location.pathname).toBe("/next/dissect");
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls).toContain("/api/novelfork/study/dissect-library/tree");
    expect(urls).toContain("/api/novelfork/study/practice/sessions");
    expect(urls.some(url => url.includes("/api/books/"))).toBe(false);
  }, 15000);

  it("从侧栏默认进个人库，切换作品资料仍在拆书页", async () => {
    const history = renderProductionRoute("/next", twoBooks);
    const sidebar = await screen.findByTestId("shell-sidebar");
    fetchMock.mockClear();
    fireEvent.click(within(sidebar).getByRole("button", { name: "拆书与练笔" }));
    const page = await screen.findByTestId("global-dissect-page");
    expect(await within(page).findByText("AI 研究助手")).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => /\/api\/books\/[^/]+\/(dissect-library|practice)/.test(String(url)))).toBe(false);
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/novelfork/study/dissect-library/tree")).toBe(true);
    fireEvent.change(within(page).getByLabelText("资料来源"), { target: { value: "book-2" } });
    expect(history.location.pathname).toBe("/next/dissect");
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/books/book-2/dissect-library/tree")).toBe(true);
    fireEvent.click(within(page).getByRole("button", { name: "在作品中打开" }));
    expect((await screen.findByTestId("workbench-route")).textContent).toBe("book-2 | dissect");
  });

  it("个人引用必须点选作品和叙述者，换书清空上个目标，不自动发送", async () => {
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (path: string) => {
      const bookId = /^\/api\/books\/([^/]+)\/narrators$/.exec(path)?.[1];
      if (!bookId) return fallback(path);
      return Response.json({ narrators: [
        { id: `n-${bookId}`, bookId, title: `对话-${bookId}`, capabilities: { read: true, send: true } },
        { id: "foreign", bookId: "foreign", title: "不属于本书", capabilities: { read: true } },
      ] });
    });
    renderProductionRoute("/next/dissect", twoBooks);
    fireEvent.click(await screen.findByRole("button", { name: "AI 研究助手" }));
    fireEvent.change(await screen.findByLabelText("研究问题或引用"), { target: { value: "对比两章的节奏" } });
    fireEvent.click(screen.getByText("将输入框内容引用到作品"));
    const submit = screen.getByRole<HTMLButtonElement>("button", { name: "发送到选中对话" });
    const book = screen.getByLabelText("引用到作品");
    const sends = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/messages"));
    expect(submit.disabled).toBe(true);
    fireEvent.change(book, { target: { value: "book-1" } });
    const pick = await screen.findByLabelText("选择作品对话");
    expect(screen.queryByText("不属于本书")).toBeNull();
    expect(submit.disabled).toBe(true);
    fireEvent.change(pick, { target: { value: "n-book-1" } });
    expect(submit.disabled).toBe(false);
    fireEvent.change(book, { target: { value: "book-2" } });
    await screen.findByText("对话-book-2");
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("选择作品对话"), { target: { value: "n-book-2" } });
    expect(sends()).toHaveLength(0);
    fireEvent.click(submit);
    await screen.findByText(/已发给《第二部》/);
    expect(sends()).toHaveLength(1);
    expect(sends()[0]?.[0]).toBe("/api/narrators/n-book-2/messages");
  });
  it("全局指定文档链接选书后与直达单书链接进入同一工作台", async () => {
    const query = `doc=${encodeURIComponent(reportPath)}`;
    renderProductionRoute(`/next/dissect?${query}`, twoBooks);
    const page = await screen.findByTestId("global-dissect-page");
    fireEvent.click(within(page).getByRole("button", { name: "第二部" }));
    expect((await screen.findByTestId("workbench-route")).textContent).toBe(`book-2 | dissect | ${reportPath}`);
    cleanup();
    renderProductionRoute(`/next/books/book-2?zone=dissect&${query}`, twoBooks);
    expect((await screen.findByTestId("workbench-route")).textContent).toBe(`book-2 | dissect | ${reportPath}`);
  });

  it("支持切换到多书横评并在右侧展开常驻 AI 研究助手", async () => {
    renderProductionRoute("/next/dissect", twoBooks);
    const page = await screen.findByTestId("global-dissect-page");
    const compareTab = within(page).getByRole("tab", { name: "多书横评" });
    fireEvent.mouseDown(compareTab);
    fireEvent.click(compareTab);
    expect(await within(page).findByTestId("dissect-compare-board")).toBeTruthy();

    fireEvent.click(within(page).getByRole("button", { name: "AI 研究助手" }));
    const pane = await screen.findByTestId("study-assistant-pane");
    expect(within(pane).getByText("独立技法研讨")).toBeTruthy();
  });

  it("常驻研究助手支持服务端会话新建/切换/重命名/删除、单条续聊版本递增及 POST /chat/cancel 真实中断", async () => {
    const threads: Array<{
      id: string;
      title: string;
      version: number;
      createdAt: string;
      updatedAt: string;
      messages: Array<{ role: "user" | "assistant"; content: string; notePath?: string }>;
    }> = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        title: "开篇节奏研讨",
        version: 2,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        messages: [
          { role: "user", content: "第一轮旧问题" },
          { role: "assistant", content: "第一轮服务端已存回复", notePath: "story/dissect-library/研究笔记/横评-1.md" },
        ],
      },
    ];
    let pendingChatResolve: ((res: Response) => void) | null = null;
    const chatPayloads: Array<Record<string, unknown>> = [];
    const cancelPayloads: Array<Record<string, unknown>> = [];

    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/novelfork/study") return Response.json({ scopeId: "private-user-1" });
      if (url.endsWith("/tree")) return Response.json({ tree: null, referenceFiles: [] });
      if (url.startsWith("/api/novelfork/study/threads")) {
        const idMatch = /^\/api\/novelfork\/study\/threads\/([^?]+)/.exec(url);
        if (!idMatch && method === "GET") {
          return Response.json({
            threads: threads.map(({ messages, ...t }) => ({ ...t, messageCount: messages.length })),
            total: threads.length,
            offset: 0,
            limit: 50,
          });
        }
        if (!idMatch && method === "POST") {
          const created = {
            id: "22222222-2222-4222-8222-222222222222",
            title: "新会话",
            version: 1,
            createdAt: "2026-12-02T00:00:00.000Z",
            updatedAt: "2026-12-02T00:00:00.000Z",
            messageCount: 0,
            messages: [],
          };
          threads.unshift({ ...created });
          return Response.json(created, { status: 201 });
        }
        const target = threads.find((t) => t.id === decodeURIComponent(idMatch![1]!));
        if (!target) return Response.json({ code: "study-thread-not-found", explanation: "会话不存在" }, { status: 404 });
        if (method === "GET") {
          return Response.json({ ...target, messageCount: target.messages.length });
        }
        if (method === "PATCH") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { title: string; version: number };
          target.title = body.title;
          target.version = body.version + 1;
          return Response.json({ ...target, messageCount: target.messages.length });
        }
        if (method === "DELETE") {
          const idx = threads.findIndex((t) => t.id === target.id);
          if (idx >= 0) threads.splice(idx, 1);
          return Response.json({ ok: true });
        }
      }
      if (url === "/api/novelfork/study/chat" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        chatPayloads.push(body);
        if ((body.messages as Array<{ content: string }>)[0]?.content === "慢请求测试中断") {
          return new Promise<Response>((resolve) => {
            pendingChatResolve = resolve;
          });
        }
        const target = threads.find((t) => t.id === body.threadId)!;
        target.version += 1;
        const q = (body.messages as Array<{ content: string }>)[0]!.content;
        target.messages.push({ role: "user", content: q }, { role: "assistant", content: "第二轮续聊服务端回复" });
        return Response.json({ reply: "第二轮续聊服务端回复", threadId: target.id, version: target.version });
      }
      if (url === "/api/novelfork/study/chat/cancel" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        cancelPayloads.push(body);
        pendingChatResolve?.(Response.json({ code: "study-cancelled", explanation: "已取消" }, { status: 409 }));
        return Response.json({ cancelled: true });
      }
      return Response.json({});
    });

    renderProductionRoute("/next/dissect", twoBooks);
    const page = await screen.findByTestId("global-dissect-page");
    fireEvent.click(await within(page).findByRole("button", { name: "AI 研究助手" }));
    const pane = await screen.findByTestId("study-assistant-pane");

    // 1. 从服务端恢复已有会话历史与研究笔记按钮
    expect(await within(pane).findByText("第一轮服务端已存回复")).toBeTruthy();
    expect(within(pane).getByTestId("study-open-note-btn")).toBeTruthy();

    // 2. 续聊：只传 threadId、version=2 和 1 条新 user 消息，不重传旧历史
    fireEvent.change(within(pane).getByLabelText("研究问题或引用"), { target: { value: "第二轮续聊提问" } });
    fireEvent.click(within(pane).getByRole("button", { name: "向研究助手提问" }));
    expect(await within(pane).findByText("第二轮续聊服务端回复")).toBeTruthy();
    expect(chatPayloads[0]).toMatchObject({
      threadId: "11111111-1111-4111-8111-111111111111",
      version: 2,
      messages: [{ role: "user", content: "第二轮续聊提问" }],
    });
    expect(typeof chatPayloads[0]?.requestId).toBe("string");

    // 3. 重命名当前会话（乐观锁 version=3 -> 4）
    fireEvent.click(within(pane).getByTestId("study-thread-rename-toggle"));
    fireEvent.change(within(pane).getByLabelText("研究会话新标题"), { target: { value: "双书钩子深研" } });
    fireEvent.click(within(pane).getByTestId("study-thread-rename-confirm"));
    expect(await within(pane).findByRole("option", { name: /双书钩子深研/ })).toBeTruthy();

    // 4. 生成过程中点击停止：调用 POST /chat/cancel 且 requestId 完全一致，状态转为 stopped
    fireEvent.change(within(pane).getByLabelText("研究问题或引用"), { target: { value: "慢请求测试中断" } });
    fireEvent.click(within(pane).getByRole("button", { name: "向研究助手提问" }));
    const stopBtn = await within(pane).findByTestId("study-chat-stop-btn");
    fireEvent.click(stopBtn);
    await waitFor(() => {
      expect(within(pane).getByTestId("study-assistant-status").getAttribute("data-status")).toBe("stopped");
    });
    expect(cancelPayloads).toHaveLength(1);
    expect(cancelPayloads[0]?.requestId).toBe(chatPayloads[1]?.requestId);

    // 5. 新建会话并删除新会话，切回原持久化会话
    fireEvent.click(within(pane).getByTestId("study-thread-create"));
    await within(pane).findByRole("option", { name: /新会话（0 轮）/ });
    fireEvent.click(within(pane).getByTestId("study-thread-delete-toggle"));
    fireEvent.click(await within(pane).findByTestId("study-thread-delete-confirm-btn"));
    expect(await within(pane).findByText("第二轮续聊服务端回复")).toBeTruthy();
  });

  it("持久化恢复多轮独立 comparison 卡片（含专项与通用回退），普通消息不串卡片，来源书已删时安全提示不误跳同名异种书", async () => {
    const chatPayloads: Array<Record<string, unknown>> = [];
    const openedChapters: string[] = [];

    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/novelfork/study") return Response.json({ scopeId: "private-user-1" });
      if (url.endsWith("/tree")) {
        // 小说《山海》已被删除，库内只剩知识书《山海》与小说《雾港》
        return Response.json({
          tree: {
            path: "story/dissect-library",
            title: "拆书库",
            kind: "directory",
            children: [
              {
                path: "story/dissect-library/小说",
                title: "小说",
                kind: "directory",
                children: [
                  {
                    path: "story/dissect-library/小说/雾港",
                    title: "雾港",
                    kind: "directory",
                    meta: { bookTitle: "雾港", bookKind: "novel", category: "悬疑", totalChapters: 3, analyzedRanges: [], updatedAt: "" },
                    children: [],
                  },
                ],
              },
              {
                path: "story/dissect-library/知识书",
                title: "知识书",
                kind: "directory",
                children: [
                  {
                    path: "story/dissect-library/知识书/山海",
                    title: "山海",
                    kind: "directory",
                    meta: { bookTitle: "山海", bookKind: "knowledge", category: "理论", totalChapters: 3, analyzedRanges: [], updatedAt: "" },
                    children: [],
                  },
                ],
              },
            ],
          },
          referenceFiles: [],
        });
      }
      if (url.includes("/workspace")) {
        return Response.json({
          slug: "雾港",
          bookKind: "novel",
          meta: { bookTitle: "雾港", category: "悬疑", totalChapters: 3, analyzedRanges: [] },
          hasStoredSource: true,
          chapters: [],
        });
      }
      if (url.includes("/chapters/")) {
        openedChapters.push(url);
        return Response.json({
          slug: "山海",
          bookKind: "knowledge",
          chapterNumber: 2,
          title: "知识书第二节",
          sourceText: "知识书《山海》第 2 节真实原文。",
          paragraphs: ["知识书《山海》第 2 节真实原文。"],
          analysisPath: "story/dissect-library/知识书/山海/学习分析/第2节.md",
          analysisContent: "# 学习分析",
          metrics: { words: 800 },
        });
      }
      if (url.startsWith("/api/novelfork/study/threads")) {
        const threadDetail = {
          id: "33333333-3333-4333-8333-333333333333",
          title: "多轮横评历史会话",
          version: 4,
          createdAt: "2026-12-05T00:00:00.000Z",
          updatedAt: "2026-12-05T00:00:00.000Z",
          messageCount: 6,
          messages: [
            { role: "user", content: "第一轮同名异种横评" },
            {
              role: "assistant",
              content: "第一轮横评结论正文",
              notePath: "story/dissect-library/研究笔记/横评-r1.md",
              comparison: {
                slugs: ["山海", "山海"],
                focusDimension: "hooks",
                chapterOrdinal: 2,
                samples: [
                  { slug: "山海", kind: "novel", title: "第2章 旧城", metrics: { words: 3100, hookCount: 2 } },
                  { slug: "山海", kind: "knowledge", title: "第2节 悬念结构", metrics: { words: 1900 } },
                ],
              },
            },
            { role: "user", content: "第二轮报告横评" },
            {
              role: "assistant",
              content: "第二轮报告横评结论正文",
              comparison: {
                slugs: ["山海", "雾港"],
                focusDimension: "dialogue",
                samples: [
                  { slug: "山海", kind: "knowledge", title: "本书精华（通用节选，未匹配专项条目）" },
                  { slug: "雾港", kind: "novel", title: "节奏" },
                ],
              },
            },
            { role: "user", content: "第三轮普通追问" },
            { role: "assistant", content: "第三轮普通追问回复（不应继承横评卡片）" },
          ],
        };
        if (url.includes("/33333333-")) return Response.json(threadDetail);
        return Response.json({
          threads: [{ id: threadDetail.id, title: threadDetail.title, version: 4, createdAt: threadDetail.createdAt, updatedAt: threadDetail.updatedAt, messageCount: 6 }],
          total: 1,
          offset: 0,
          limit: 50,
        });
      }
      if (url === "/api/novelfork/study/chat" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        chatPayloads.push(body);
        return Response.json({ reply: "第四轮续聊回复", threadId: body.threadId, version: 5 });
      }
      return Response.json({});
    });

    renderProductionRoute("/next/dissect", twoBooks);
    const page = await screen.findByTestId("global-dissect-page");
    await within(page).findByTestId("dissect-book-雾港");
    fireEvent.click(within(page).getByRole("button", { name: "AI 研究助手" }));
    const pane = await screen.findByTestId("study-assistant-pane");

    // 1. 第一轮、第二轮横评卡片各自独立恢复，第三轮普通聊天无横评卡片
    const card1 = await within(pane).findByTestId("study-msg-comparison-1");
    const card2 = await within(pane).findByTestId("study-msg-comparison-3");
    expect(within(card1).getByText(/对照序次 2 · 悬念与钩子/)).toBeTruthy();
    expect(within(card1).getByText("打开第 2 章")).toBeTruthy();
    expect(within(card1).getByText("打开第 2 节")).toBeTruthy();
    expect(within(card2).getByText(/报告横评 · 对白设计/)).toBeTruthy();
    expect(within(card2).getByText("通用节选 · 未匹配专项条目")).toBeTruthy();
    expect(within(pane).queryByTestId("study-msg-comparison-5")).toBeNull();

    // 2. 点击已删除的「小说《山海》」来源卡：给出明确失效提示，绝不误跳仍存在的「知识书《山海》」
    fireEvent.click(within(card1).getByTestId("study-sample-open-chapter-1-novel-山海"));
    expect((await within(card1).findByTestId("study-sample-missing-alert-1")).textContent).toContain("《山海》（小说）已不在当前拆书库中");
    expect(openedChapters).toHaveLength(0);

    // 3. 点击仍存在的「知识书《山海》」第 2 节：精确携带 kind=knowledge 打开第 2 节
    fireEvent.click(within(card1).getByTestId("study-sample-open-chapter-1-knowledge-山海"));
    expect(await within(page).findByText("知识书《山海》第 2 节真实原文。")).toBeTruthy();
    expect(openedChapters[0]).toContain("/chapters/2?kind=knowledge");

    // 4. 在此会话续聊：仅传 version=4 与单条新消息，不重传旧消息或 comparison；同时上下文自动携带刚定位的「知识书《山海》第 2 节」
    fireEvent.change(within(pane).getByLabelText("研究问题或引用"), { target: { value: "针对第二节继续提问" } });
    fireEvent.click(within(pane).getByRole("button", { name: "向研究助手提问" }));
    await within(pane).findByText("第四轮续聊回复");
    expect(chatPayloads[0]).toMatchObject({
      threadId: "33333333-3333-4333-8333-333333333333",
      version: 4,
      slug: "山海",
      bookKind: "knowledge",
      ordinal: 2,
      messages: [{ role: "user", content: "针对第二节继续提问" }],
    });
    expect(chatPayloads[0]).not.toHaveProperty("comparison");
  });

  it("停止生成状态机严格区分 cancelled:false 已落盘同步、取消请求网络失败未确认，以及上下文解除/切练笔零暗带旧书", async () => {
    const threadState = {
      id: "44444444-4444-4444-8444-444444444444",
      title: "竞态验证会话",
      version: 1,
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T00:00:00.000Z",
      messages: [] as Array<{ role: "user" | "assistant"; content: string }>,
    };
    let chatGate: ((res: Response) => void) | null = null;
    let cancelMode: "declined-committed" | "network-fail" = "declined-committed";
    const chatBodies: Array<Record<string, unknown>> = [];

    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/novelfork/study") return Response.json({ scopeId: "private-user-1" });
      if (url.endsWith("/tree")) {
        return Response.json({
          tree: {
            path: "story/dissect-library",
            title: "拆书库",
            kind: "directory",
            children: [
              {
                path: "story/dissect-library/小说",
                title: "小说",
                kind: "directory",
                children: [
                  {
                    path: "story/dissect-library/小说/雾港",
                    title: "雾港",
                    kind: "directory",
                    meta: { bookTitle: "雾港", bookKind: "novel", category: "悬疑", totalChapters: 2, analyzedRanges: [], updatedAt: "" },
                    children: [],
                  },
                ],
              },
            ],
          },
          referenceFiles: [],
        });
      }
      if (url.includes("/workspace")) {
        return Response.json({
          slug: "雾港",
          bookKind: "novel",
          meta: { bookTitle: "雾港", category: "悬疑", totalChapters: 2, analyzedRanges: [] },
          hasStoredSource: true,
          chapters: [],
        });
      }
      if (url.endsWith("/practice/sessions")) return Response.json({ sessions: [] });
      if (url.startsWith("/api/novelfork/study/threads")) {
        if (url.includes(threadState.id)) {
          return Response.json({ ...threadState, messageCount: threadState.messages.length });
        }
        return Response.json({
          threads: [{ ...threadState, messageCount: threadState.messages.length }],
          total: 1,
          offset: 0,
          limit: 50,
        });
      }
      if (url === "/api/novelfork/study/chat" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        chatBodies.push(body);
        if ((body.messages as Array<{ content: string }>)[0]?.content === "无上下文练笔页提问") {
          return Response.json({ reply: "独立提问回复", threadId: threadState.id, version: threadState.version + 1 });
        }
        return new Promise<Response>((resolve) => {
          chatGate = resolve;
        });
      }
      if (url === "/api/novelfork/study/chat/cancel" && method === "POST") {
        if (cancelMode === "network-fail") {
          throw new Error("Network disconnected");
        }
        // 模拟场景 B：服务端生成刚好完成并已写入 v2，因此返回 cancelled: false，随后原 /chat 返回真实结果
        threadState.version = 2;
        threadState.messages = [
          { role: "user", content: "即将完成的提问" },
          { role: "assistant", content: "取消到达前服务端已落盘的真实回复" },
        ];
        setTimeout(() => {
          chatGate?.(Response.json({
            reply: "取消到达前服务端已落盘的真实回复",
            threadId: threadState.id,
            version: 2,
          }));
        }, 15);
        return Response.json({ cancelled: false });
      }
      return Response.json({});
    });

    renderProductionRoute("/next/dissect", twoBooks);
    const page = await screen.findByTestId("global-dissect-page");
    await within(page).findByTestId("dissect-book-雾港");
    fireEvent.click(within(page).getByRole("button", { name: "AI 研究助手" }));
    const pane = await screen.findByTestId("study-assistant-pane");

    // 场景 B：cancelled === false 时绝不宣称已停止未写入，而是展示服务端真实已保存的回复
    fireEvent.change(within(pane).getByLabelText("研究问题或引用"), { target: { value: "即将完成的提问" } });
    fireEvent.click(within(pane).getByRole("button", { name: "向研究助手提问" }));
    fireEvent.click(await within(pane).findByTestId("study-chat-stop-btn"));
    expect(await within(pane).findByText("取消到达前服务端已落盘的真实回复")).toBeTruthy();
    expect(within(pane).queryByTestId("study-assistant-status")).toBeNull();

    // 场景 C：取消请求网络断开时，进入 cancel-unconfirmed，绝不假称服务端已取消，且支持同步会话
    cancelMode = "network-fail";
    fireEvent.change(within(pane).getByLabelText("研究问题或引用"), { target: { value: "断网取消提问" } });
    fireEvent.click(within(pane).getByRole("button", { name: "向研究助手提问" }));
    fireEvent.click(await within(pane).findByTestId("study-chat-stop-btn"));
    await waitFor(() => {
      expect(within(pane).getByTestId("study-assistant-status").getAttribute("data-status")).toBe("cancel-unconfirmed");
    });
    expect(within(pane).getByTestId("study-assistant-status").textContent).toContain("服务端状态尚未确认");
    expect((within(pane).getByLabelText("研究问题或引用") as HTMLTextAreaElement).value).toBe("断网取消提问");
    fireEvent.click(within(pane).getByTestId("study-sync-thread-btn"));
    await waitFor(() => expect(within(pane).queryByTestId("study-assistant-status")).toBeNull());

    // 上下文核对：先从个人书架打开《雾港》，再点击「解除」或切换到「刻意练笔」页签后提问，请求体不得暗带《雾港》
    fireEvent.click(await within(page).findByRole("button", { name: "《雾港》" }));
    fireEvent.click(await within(pane).findByTestId("study-context-detach-btn"));
    const practiceTab = within(page).getByRole("tab", { name: "刻意练笔" });
    fireEvent.mouseDown(practiceTab);
    fireEvent.click(practiceTab);
    fireEvent.change(within(pane).getByLabelText("研究问题或引用"), { target: { value: "无上下文练笔页提问" } });
    fireEvent.click(within(pane).getByRole("button", { name: "向研究助手提问" }));
    await within(pane).findByText("独立提问回复");
    const lastPayload = chatBodies.at(-1)!;
    expect(lastPayload).not.toHaveProperty("slug");
    expect(lastPayload).not.toHaveProperty("bookKind");
    expect(lastPayload).not.toHaveProperty("ordinal");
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
