import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React, { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaletteCommand } from "../command-palette";
import {
  extractHighlightTerms,
  SearchReturnBanner,
  splitHighlightedSegments,
  UnifiedSearchDialog,
  useSearchReturnHistory,
  type AuthorizedJsonFetcher,
  type SearchNavigateTarget,
  type WorkbenchOriginSnapshot,
} from "./index";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

const memoryStorage = createMemoryStorage();

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage);
  memoryStorage.clear();
});

afterEach(() => {
  cleanup();
  memoryStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function hasExactTextContent(expected: string) {
  return (_content: string, element: Element | null) => element?.textContent === expected;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("highlight 关键词分段与章号匹配", () => {
  it("支持多词最长优先匹配、正则特殊字符转义与中文章号同义高亮", () => {
    // 正则特殊字符字面匹配，不误匹配 axb
    expect(splitHighlightedSegments("a.b 与 axb", "a.b")).toEqual([
      { text: "a.b", highlighted: true },
      { text: " 与 axb", highlighted: false },
    ]);

    // 第2章 展开出 第2章 / 第 2 章 / 第0002章 / 第二章
    const terms = extractHighlightTerms("第2章");
    expect(terms).toContain("第2章");
    expect(terms).toContain("第二章");
    expect(terms).toContain("第 2 章");

    const segs = splitHighlightedSegments("第二章 煤铲撞了炉门", "第2章 煤铲");
    const marked = segs.filter((s) => s.highlighted).map((s) => s.text);
    expect(marked).toEqual(["第二章", "煤铲"]);
  });
});

describe("UnifiedSearchDialog — A3 统一搜索核心行为", () => {
  it("默认仅搜当前作品，复用 Bearer 鉴权，严格按 /books/:bookId/narrators 过滤本书会话，并单独标明全局知识库范围", async () => {
    localStorage.setItem("narrafork_token", "tok-wugang-secret");

    const calls: Array<{ url: string; auth: string | null }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get("authorization") });

      if (url.startsWith("/api/books/book-wugang/search?")) {
        return jsonResponse({
          items: [
            {
              kind: "chapter",
              id: "ch-2",
              title: "第 2 章 夜巡雾港",
              snippet: "苏晚听见煤铲撞了炉门，回头望向雾港灯塔。",
              chapterNumber: 2,
              offset: 418,
            },
            {
              kind: "entry",
              id: "entry-suwan",
              title: "苏晚",
              snippet: "别名：阿晚、守塔人。雾港巡夜人小队成员。",
              category: "character",
            },
            {
              kind: "memory",
              id: "mem-1",
              title: "苏晚接管北岸灯塔钥匙",
              snippet: "第 2 章章后结算事实",
              chapterNumber: 2,
            },
            {
              kind: "map",
              id: "map-lighthouse",
              title: "雾港灯塔",
              snippet: "北纬礁石区灯塔地标",
              category: "location",
            },
            {
              kind: "media",
              id: "media-cover-1",
              title: "雾港灯塔概念图",
              snippet: "雨夜煤炉与灯塔光柱参考图",
            },
          ],
          nextOffset: null,
          unavailable: [],
        });
      }

      if (url === "/api/books/book-wugang/narrators") {
        return jsonResponse({
          narrators: [{ id: "nar-wugang-main", bookId: "book-wugang", title: "雾港主叙述者" }],
        });
      }

      if (url.startsWith("/api/search?")) {
        return jsonResponse({
          sections: {
            sessions: {
              items: [
                {
                  type: "session",
                  id: "nar-wugang-main",
                  title: "雾港第2章细纲讨论",
                  hits: [
                    {
                      id: "hit-101",
                      blockId: "blk-9",
                      snippet: "这里让苏晚听见煤铲撞了炉门作为暗语。",
                    },
                  ],
                },
                {
                  // 即使标题含有《雾港巡夜人》，但不在 /books/book-wugang/narrators 返回的真实绑定列表中，必须过滤！
                  type: "session",
                  id: "nar-unbound-spoof",
                  title: "《雾港巡夜人》未绑定野生会话",
                  hits: [{ id: "hit-999", snippet: "苏晚的无关对话" }],
                },
              ],
              nextCursor: null,
            },
            knowledge: {
              items: [
                {
                  type: "knowledge",
                  id: "kn-steam",
                  title: "近代蒸汽锅炉司炉规范",
                  snippet: "煤铲撞了炉门常见于司炉换班信号。",
                  collectionName: "历史资料集",
                },
              ],
              nextCursor: null,
            },
          },
        });
      }

      return jsonResponse({ error: `unexpected url: ${url}` }, 404);
    }) as unknown as typeof fetch;

    const navigated: SearchNavigateTarget[] = [];

    render(
      <UnifiedSearchDialog
        open
        onClose={() => {}}
        bookId="book-wugang"
        bookTitle="雾港巡夜人"
        fetchImpl={fetchMock}
        debounceMs={0}
        onNavigate={(target) => {
          navigated.push(target);
        }}
      />,
    );

    const input = screen.getByTestId("unified-search-input");
    fireEvent.change(input, { target: { value: "苏晚 煤铲撞了炉门" } });

    await waitFor(() => {
      expect(screen.getByTestId("search-group-chapter")).toBeTruthy();
    });

    // 1. 校验所有请求都携带了现有 Bearer 鉴权，且未向 /api/search 自行构造 projectId
    expect(calls.length).toBe(3);
    for (const call of calls) {
      expect(call.auth).toBe("Bearer tok-wugang-secret");
    }
    const runtimeCall = calls.find((c) => c.url.startsWith("/api/search?"));
    expect(runtimeCall?.url).toBeDefined();
    expect(runtimeCall?.url).not.toContain("projectId=");

    // 2. 校验各领域分组都正确渲染
    expect(screen.getByTestId("search-group-chapter")).toBeTruthy();
    expect(screen.getByTestId("search-group-entry")).toBeTruthy();
    expect(screen.getByTestId("search-group-memory")).toBeTruthy();
    expect(screen.getByTestId("search-group-map")).toBeTruthy();
    expect(screen.getByTestId("search-group-media")).toBeTruthy();

    // 3. 校验会话严格过滤：仅展示 nar-wugang-main，绝不混入 nar-unbound-spoof
    const sessionGroup = screen.getByTestId("search-group-sessions");
    expect(within(sessionGroup).getByText("雾港第2章细纲讨论")).toBeTruthy();
    expect(screen.queryByText("《雾港巡夜人》未绑定野生会话")).toBeNull();

    // 4. 校验知识库单独显示全局范围徽标
    const knowledgeGroup = screen.getByTestId("search-group-knowledge");
    expect(within(knowledgeGroup).getByText("全局范围")).toBeTruthy();
    expect(within(knowledgeGroup).getAllByText("全局知识库").length).toBeGreaterThanOrEqual(2);

    // 5. 校验关键词高亮 <mark>
    const marks = screen.getAllByText("煤铲撞了炉门").filter((el: HTMLElement) => el.tagName === "MARK");
    expect(marks.length).toBeGreaterThanOrEqual(2);

    // 6. 校验首项回车激活，携带精确 chapterNumber + offset + snippet
    fireEvent.keyDown(input, { key: "Enter" });
    expect(navigated).toHaveLength(1);
    expect(navigated[0]).toEqual({
      kind: "chapter",
      bookId: "book-wugang",
      bookTitle: "雾港巡夜人",
      chapterId: "ch-2",
      title: "第 2 章 夜巡雾港",
      chapterNumber: 2,
      offset: 418,
      snippet: "苏晚听见煤铲撞了炉门，回头望向雾港灯塔。",
      query: "苏晚 煤铲撞了炉门",
    });
  });

  it("当 /books/:bookId/narrators 不可用时执行 Fail-closed：不放出未验证会话，并把来源不可用与零结果分开提示", async () => {
    const requestJson: AuthorizedJsonFetcher = vi.fn(async (url: string) => {
      if (url.startsWith("/api/books/book-1/search?")) {
        return {
          items: [],
          nextOffset: null,
          unavailable: ["memory", "media"],
        } as never;
      }
      if (url === "/api/books/book-1/narrators") {
        throw Object.assign(new Error("narrator binding db busy"), { status: 503 });
      }
      if (url.startsWith("/api/search?")) {
        return {
          sections: {
            sessions: {
              items: [
                {
                  type: "session",
                  id: "nar-any",
                  title: "疑似会话",
                  hits: [{ id: "h1", snippet: "雾港灯塔" }],
                },
              ],
              nextCursor: "cur-2",
            },
            knowledge: { items: [], nextCursor: null },
          },
        } as never;
      }
      throw new Error(`unexpected ${url}`);
    });

    render(
      <UnifiedSearchDialog
        open
        onClose={() => {}}
        bookId="book-1"
        bookTitle="雾港巡夜人"
        requestJson={requestJson}
        debounceMs={0}
      />,
    );

    fireEvent.change(screen.getByTestId("unified-search-input"), {
      target: { value: "雾港灯塔" },
    });

    await waitFor(() => {
      expect(screen.getByTestId("search-unavailable-banner")).toBeTruthy();
    });

    const banner = screen.getByTestId("search-unavailable-banner");
    expect(banner.textContent).toContain("有效记忆");
    expect(banner.textContent).toContain("媒体资产");
    expect(banner.textContent).toContain("本书会话绑定");

    // 未能证明归属的会话绝对不渲染
    expect(screen.queryByTestId("search-group-sessions")).toBeNull();
    expect(screen.queryByText("疑似会话")).toBeNull();

    // 空状态文案明确区分「可用来源未找到」与不可用来源提示
    const empty = screen.getByTestId("unified-search-empty");
    expect(empty.textContent).toContain("可用来源未找到");
    expect(empty.textContent).toContain("不可用来源尚未完成检索");
  });

  it("跨作品检索须显式切换并逐书鉴权：无权限作品自动隔离报错，不阻断已授权作品命中", async () => {
    const requestedUrls: string[] = [];
    const requestJson: AuthorizedJsonFetcher = vi.fn(async (url: string) => {
      requestedUrls.push(url);
      if (url.startsWith("/api/books/book-a/search?")) {
        return {
          items: [{ kind: "entry", id: "e-a", title: "苏晚", snippet: "雾港守夜人", category: "character" }],
          nextOffset: null,
          unavailable: [],
        } as never;
      }
      if (url === "/api/books/book-a/narrators") {
        return { narrators: [{ id: "nar-a", bookId: "book-a", title: "A书叙述者" }] } as never;
      }
      if (url.startsWith("/api/books/book-b/search?")) {
        return {
          items: [{ kind: "chapter", id: "c-b1", title: "第 1 章 远航", snippet: "苏晚的名字出现在旧航海日志上", chapterNumber: 1, offset: 12 }],
          nextOffset: null,
          unavailable: [],
        } as never;
      }
      if (url === "/api/books/book-b/narrators") {
        return { narrators: [{ id: "nar-b", bookId: "book-b", title: "B书叙述者" }] } as never;
      }
      if (url.startsWith("/api/books/book-denied/")) {
        throw Object.assign(new Error("Forbidden"), { status: 403 });
      }
      if (url.startsWith("/api/search?")) {
        return { sections: { sessions: { items: [], nextCursor: null }, knowledge: { items: [], nextCursor: null } } } as never;
      }
      throw new Error(`unexpected ${url}`);
    });

    render(
      <UnifiedSearchDialog
        open
        onClose={() => {}}
        bookId="book-a"
        bookTitle="雾港巡夜人"
        availableBooks={[
          { id: "book-a", title: "雾港巡夜人" },
          { id: "book-b", title: "旧海航志" },
          { id: "book-denied", title: "受限档案" },
        ]}
        requestJson={requestJson}
        debounceMs={0}
      />,
    );

    fireEvent.change(screen.getByTestId("unified-search-input"), { target: { value: "苏晚" } });

    await waitFor(() => {
      expect(screen.getByTestId("search-group-entry")).toBeTruthy();
    });

    // 默认未开启跨书：绝不请求 book-b 或 book-denied
    expect(requestedUrls.some((u) => u.includes("book-b"))).toBe(false);
    expect(requestedUrls.some((u) => u.includes("book-denied"))).toBe(false);

    // 显式点击「跨作品检索」
    fireEvent.click(screen.getByTestId("search-scope-cross-book"));

    await waitFor(() => {
      expect(screen.getByTestId("search-group-chapter")).toBeTruthy();
    });

    // 验证逐书鉴权请求已发出
    expect(requestedUrls.some((u) => u.startsWith("/api/books/book-b/search?"))).toBe(true);
    expect(requestedUrls.some((u) => u.startsWith("/api/books/book-denied/search?"))).toBe(true);

    // book-a 与 book-b 的结果均显示且带清晰书名归属徽标
    const badges = screen.getAllByTestId("search-item-scope-badge").map((el: HTMLElement) => el.textContent);
    expect(badges).toContain("本书 · 《雾港巡夜人》");
    expect(badges).toContain("跨作品 · 《旧海航志》");

    // book-denied 403 被隔离到不可用横幅中说明无访问权限
    const banner = screen.getByTestId("search-unavailable-banner");
    expect(banner.textContent).toContain("《受限档案》");
    expect(banner.textContent).toContain("无访问权限");
  });

  it("过时请求取消：新输入立即 abort 旧请求，且乱序晚到的旧响应绝不覆盖新结果", async () => {
    const signals: Record<string, AbortSignal | undefined> = {};
    let resolveStale!: (val: unknown) => void;

    const requestJson: AuthorizedJsonFetcher = vi.fn((url: string, init?: RequestInit) => {
      if (url.includes("q=%E6%97%A7%E8%AF%8D")) {
        signals.stale = init?.signal ?? undefined;
        return new Promise<unknown>((resolve) => {
          resolveStale = resolve;
        }) as Promise<never>;
      }
      if (url.includes("q=%E6%96%B0%E8%AF%8D")) {
        signals.fresh = init?.signal ?? undefined;
        if (url.startsWith("/api/books/b1/search?")) {
          return Promise.resolve({
            items: [{ kind: "chapter", id: "c-fresh", title: "新词命中章节", snippet: "新词内容", chapterNumber: 3 }],
            nextOffset: null,
            unavailable: [],
          } as never);
        }
      }
      if (url.endsWith("/narrators")) {
        return Promise.resolve({ narrators: [] } as never);
      }
      return Promise.resolve({ sections: {} } as never);
    });

    render(
      <UnifiedSearchDialog
        open
        onClose={() => {}}
        bookId="b1"
        requestJson={requestJson}
        debounceMs={0}
      />,
    );

    const input = screen.getByTestId("unified-search-input");
    fireEvent.change(input, { target: { value: "旧词" } });
    await waitFor(() => expect(signals.stale).toBeDefined());

    // 立即改输「新词」
    fireEvent.change(input, { target: { value: "新词" } });

    // 旧请求的 AbortSignal 必须已被中止
    expect(signals.stale?.aborted).toBe(true);

    await waitFor(() => {
      expect(screen.getAllByText(hasExactTextContent("新词命中章节")).length).toBeGreaterThan(0);
    });

    // 模拟旧请求无视 signal 晚一步返回，验证序列号保护生效、不污染界面
    await act(async () => {
      resolveStale({
        items: [{ kind: "chapter", id: "c-stale", title: "过时脏数据章节", snippet: "旧词" }],
        nextOffset: null,
        unavailable: [],
      });
    });

    expect(screen.queryAllByText(hasExactTextContent("过时脏数据章节"))).toHaveLength(0);
    expect(screen.getAllByText(hasExactTextContent("新词命中章节")).length).toBeGreaterThan(0);
  });

  it("支持书籍 nextOffset 分页、会话单分区 cursor 分页与删改章后手动刷新", async () => {
    let chapterVersion = 1;
    const calledUrls: string[] = [];

    const requestJson: AuthorizedJsonFetcher = vi.fn(async (url: string) => {
      calledUrls.push(url);
      if (url === "/api/books/b1/search?q=%E7%81%AF%E5%A1%94&offset=0&limit=2") {
        return {
          items: [
            {
              kind: "chapter",
              id: `ch-1-v${chapterVersion}`,
              title: chapterVersion === 1 ? "第 1 章 初见灯塔" : "第 1 章 重修灯塔（已改稿）",
              snippet: "雾港灯塔",
              chapterNumber: 1,
            },
          ],
          nextOffset: 2,
          unavailable: [],
        } as never;
      }
      if (url === "/api/books/b1/search?q=%E7%81%AF%E5%A1%94&offset=2&limit=2") {
        return {
          items: [
            {
              kind: "chapter",
              id: "ch-3000",
              title: "第 3000 章 终焉灯塔",
              snippet: "第 3000 章大书增量分页命中雾港灯塔",
              chapterNumber: 3000,
              offset: 88,
            },
          ],
          nextOffset: null,
          unavailable: [],
        } as never;
      }
      if (url === "/api/books/b1/narrators") {
        return { narrators: [{ id: "nar-1", bookId: "b1", title: "主会话" }] } as never;
      }
      if (url.startsWith("/api/search?sections=sessions%2Cknowledge")) {
        return {
          sections: {
            // 第一页会话全是别的会话，但有 nextCursor，允许继续向后翻出本书会话
            sessions: {
              items: [{ type: "session", id: "other-nar", title: "他书会话", hits: [] }],
              nextCursor: "cursor-page-2",
            },
            knowledge: { items: [], nextCursor: null },
          },
        } as never;
      }
      if (url.startsWith("/api/search?sections=sessions&") && url.includes("cursor=cursor-page-2")) {
        return {
          sections: {
            sessions: {
              items: [
                {
                  type: "session",
                  id: "nar-1",
                  title: "第二页找回的本书灯塔讨论",
                  hits: [{ id: "h-2", snippet: "灯塔设定确认" }],
                },
              ],
              nextCursor: null,
            },
          },
        } as never;
      }
      throw new Error(`unexpected url: ${url}`);
    });

    render(
      <UnifiedSearchDialog
        open
        onClose={() => {}}
        bookId="b1"
        requestJson={requestJson}
        debounceMs={0}
        pageSize={2}
      />,
    );

    fireEvent.change(screen.getByTestId("unified-search-input"), { target: { value: "灯塔" } });

    await waitFor(() => {
      expect(screen.getAllByText(hasExactTextContent("第 1 章 初见灯塔")).length).toBeGreaterThan(0);
    });

    // 点击书籍分页加载更多
    fireEvent.click(screen.getByTestId("search-load-more-chapter"));
    await waitFor(() => {
      expect(screen.getAllByText(hasExactTextContent("第 3000 章 终焉灯塔")).length).toBeGreaterThan(0);
    });

    // 会话第一页过滤后为 0 条但存在 cursor，点击继续检索单分区 sessions&cursor=cursor-page-2
    const loadMoreSessionsBtn = screen.getByTestId("search-load-more-sessions");
    expect(loadMoreSessionsBtn.textContent).toContain("继续检索更早会话记录");
    fireEvent.click(loadMoreSessionsBtn);

    await waitFor(() => {
      expect(screen.getAllByText(hasExactTextContent("第二页找回的本书灯塔讨论")).length).toBeGreaterThan(0);
    });
    expect(
      calledUrls.some(
        (u) => u.startsWith("/api/search?sections=sessions&") && u.includes("cursor=cursor-page-2"),
      ),
    ).toBe(true);

    // 模拟改章后点击刷新按钮重新拉取最新标题
    chapterVersion = 2;
    fireEvent.click(screen.getByTestId("unified-search-refresh"));
    await waitFor(() => {
      expect(screen.getAllByText(hasExactTextContent("第 1 章 重修灯塔（已改稿）")).length).toBeGreaterThan(0);
    });
  });

  it("支持键盘上下跨组选择、跳出前捕获原位置、以及通过 Alt+Left 或回跳横幅回到原位置", async () => {
    const requestJson: AuthorizedJsonFetcher = vi.fn(async (url: string) => {
      if (url.startsWith("/api/books/b1/search?")) {
        return {
          items: [
            { kind: "chapter", id: "c1", title: "第 1 章 起点", snippet: "苏晚", chapterNumber: 1 },
            { kind: "entry", id: "e1", title: "苏晚档案", snippet: "主角设定", category: "character" },
          ],
          nextOffset: null,
          unavailable: [],
        } as never;
      }
      if (url.endsWith("/narrators")) return { narrators: [] } as never;
      return { sections: {} } as never;
    });

    const navigated: SearchNavigateTarget[] = [];
    const restored: WorkbenchOriginSnapshot[] = [];

    function WorkbenchHarness() {
      const [open, setOpen] = useState(true);
      const returnHistory = useSearchReturnHistory();
      return (
        <div>
          <SearchReturnBanner
            history={returnHistory}
            onRestore={(snap) => {
              restored.push(snap);
            }}
          />
          <button type="button" data-testid="reopen-btn" onClick={() => setOpen(true)}>
            重开搜索
          </button>
          <UnifiedSearchDialog
            open={open}
            onClose={() => setOpen(false)}
            bookId="b1"
            bookTitle="雾港巡夜人"
            requestJson={requestJson}
            debounceMs={0}
            returnHistory={returnHistory}
            captureOrigin={() => ({
              label: "《雾港巡夜人》· 第 5 章 #240",
              bookId: "b1",
              bookTitle: "雾港巡夜人",
              chapterNumber: 5,
              selection: { from: 240, to: 240 },
              scrollTop: 680,
            })}
            onNavigate={(t) => {
              navigated.push(t);
            }}
            onRestoreOrigin={(snap) => {
              restored.push(snap);
            }}
          />
        </div>
      );
    }

    render(<WorkbenchHarness />);

    const input = screen.getByTestId("unified-search-input");
    fireEvent.change(input, { target: { value: "苏晚" } });

    await waitFor(() => {
      expect(screen.getAllByText(hasExactTextContent("苏晚档案")).length).toBeGreaterThan(0);
    });

    // 按 ArrowDown 跨分组移到第二项（entry: 苏晚档案），按 Enter 激活跳转
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(navigated).toHaveLength(1);
    expect(navigated[0]?.kind).toBe("entry");

    // 面板已关闭，工作台顶栏出现 SearchReturnBanner 显示原位置
    const banner = screen.getByTestId("search-return-banner");
    expect(banner.textContent).toContain("《雾港巡夜人》· 第 5 章 #240");

    // 重开搜索面板，按 Alt+ArrowLeft 触发回到原位置
    fireEvent.click(screen.getByTestId("reopen-btn"));
    const reopenedInput = screen.getByTestId("unified-search-input");
    fireEvent.keyDown(reopenedInput, { key: "ArrowLeft", altKey: true });

    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({
      label: "《雾港巡夜人》· 第 5 章 #240",
      bookId: "b1",
      chapterNumber: 5,
      selection: { from: 240, to: 240 },
      scrollTop: 680,
    });
    // 回跳栈已消费空，横幅自动消失
    expect(screen.queryByTestId("search-return-banner")).toBeNull();
  });

  it("完整保留快速打开文件（files / fuzzysort）与命令面板（commands）模式及快捷键切换", () => {
    const executed: string[] = [];
    const fileCommands: PaletteCommand[] = [
      { id: "f1", label: "0001_雨夜煤炉.md", category: "文件", execute: () => executed.push("file:1") },
      { id: "f2", label: "0002_雾港灯塔.md", category: "文件", execute: () => executed.push("file:2") },
    ];
    const ideCommands: PaletteCommand[] = [
      { id: "c1", label: "保存当前章节", category: "编辑器", shortcut: "Ctrl+S", execute: () => executed.push("cmd:save") },
      { id: "c2", label: "打开写作设置", category: "设置", execute: () => executed.push("cmd:settings") },
    ];

    let closedCount = 0;
    render(
      <UnifiedSearchDialog
        open
        onClose={() => {
          closedCount += 1;
        }}
        bookId="b1"
        initialMode="files"
        fileCommands={fileCommands}
        ideCommands={ideCommands}
      />,
    );

    const input = screen.getByTestId("unified-search-input");
    // files 模式模糊匹配「灯塔」
    fireEvent.change(input, { target: { value: "灯塔" } });
    expect(screen.getAllByTestId("palette-item-files")).toHaveLength(1);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(executed).toEqual(["file:2"]);
    expect(closedCount).toBe(1);

    // Ctrl+Shift+P 切换到 commands 模式并执行命令
    fireEvent.keyDown(input, { key: "P", ctrlKey: true, shiftKey: true });
    fireEvent.change(input, { target: { value: "设置" } });
    expect(screen.getAllByTestId("palette-item-commands")).toHaveLength(1);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(executed).toEqual(["file:2", "cmd:settings"]);

    // Escape 关闭
    fireEvent.keyDown(input, { key: "Escape" });
    expect(closedCount).toBe(3);
  });
});
