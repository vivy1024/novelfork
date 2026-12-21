import { describe, expect, it } from "vitest";

import { BOOK_WORKBENCH_ZONES, getShellNavItems, isShellNavItemActive, parseShellRoute, toShellPath } from "./shell-route";

describe("Agent Shell route parsing", () => {
  it("parses supported /next routes with params", () => {
    expect(parseShellRoute("/next")).toEqual({ kind: "home" });
    expect(parseShellRoute("/next/narrators/s-1")).toEqual({ kind: "narrator", sessionId: "s-1" });
    expect(parseShellRoute("/next/books/book-1")).toEqual({ kind: "book", bookId: "book-1" });
    expect(parseShellRoute("/next/sessions")).toEqual({ kind: "sessions" });
    expect(parseShellRoute("/next/sessions/new")).toEqual({ kind: "sessions", create: true });
    expect(parseShellRoute("/next/search")).toEqual({ kind: "search" });
    expect(parseShellRoute("/next/routines")).toEqual({ kind: "routines" });
    expect(parseShellRoute("/next/knowledge")).toEqual({ kind: "knowledge" });
    expect(parseShellRoute("/next/scheduled-tasks")).toEqual({ kind: "scheduled-tasks" });
    expect(parseShellRoute("/next/settings")).toEqual({ kind: "settings" });
    expect(parseShellRoute("/next/learn")).toEqual({ kind: "learn" });
    expect(parseShellRoute("/next/market")).toEqual({ kind: "market" });
  });

  it("normalizes slashes, query strings, hashes, and encoded ids", () => {
    expect(parseShellRoute("next/narrators/session%201/?tab=chat#top")).toEqual({ kind: "narrator", sessionId: "session 1" });
    expect(parseShellRoute("/next/books/book%2Fpart")).toEqual({ kind: "book", bookId: "book/part" });
    expect(parseShellRoute("/next/books/book-1?panel=settings")).toEqual({ kind: "book", bookId: "book-1", panel: "settings" });
    expect(toShellPath({ kind: "book", bookId: "book-1", panel: "settings" })).toBe("/next/books/book-1?panel=settings");
    expect(BOOK_WORKBENCH_ZONES).toEqual(["lore", "outline", "write", "workflow", "dissect", "settings"]);
    expect(parseShellRoute("/next/books/book-1?zone=lore")).toEqual({ kind: "book", bookId: "book-1", zone: "lore" });
    expect(toShellPath({ kind: "book", bookId: "book-1", zone: "lore" })).toBe("/next/books/book-1?zone=lore");
    expect(parseShellRoute("/next/books/book-1?zone=outline")).toEqual({ kind: "book", bookId: "book-1", zone: "outline" });
    expect(toShellPath({ kind: "book", bookId: "book-1", zone: "outline" })).toBe("/next/books/book-1?zone=outline");
    expect(parseShellRoute("/next/books/book-1?zone=dissect")).toEqual({ kind: "book", bookId: "book-1", zone: "dissect" });
    expect(toShellPath({ kind: "book", bookId: "book-1", zone: "dissect" })).toBe("/next/books/book-1?zone=dissect");
    expect(parseShellRoute("/next/books/book-1?zone=workflow")).toEqual({ kind: "book", bookId: "book-1", zone: "workflow" });
    expect(toShellPath({ kind: "book", bookId: "book-1", zone: "workflow" })).toBe("/next/books/book-1?zone=workflow");
    expect(parseShellRoute("/next/books/book-1?zone=settings")).toEqual({ kind: "book", bookId: "book-1", zone: "settings" });
    expect(toShellPath({ kind: "book", bookId: "book-1", zone: "settings" })).toBe("/next/books/book-1?zone=settings");
    expect(toShellPath({ kind: "book", bookId: "book-1", zone: "write" })).toBe("/next/books/book-1");
  });

  it("全局拆书入口及单书拆书、练笔和文档深链往返不丢", () => {
    const doc = "story/dissect-library/小说/样书/报告 #1.md";
    const encodedDoc = encodeURIComponent(doc);
    expect(parseShellRoute("/next/dissect")).toEqual({ kind: "dissect" });
    expect(toShellPath(parseShellRoute(`/next/dissect?doc=${encodedDoc}#top`))).toBe(`/next/dissect?doc=${encodedDoc}`);
    const workbench = "/next/books/book-1?zone=dissect";
    expect(parseShellRoute(`${workbench}&doc=${encodedDoc}`)).toEqual({ kind: "book", bookId: "book-1", zone: "dissect", dissectDocPath: doc });
    expect(toShellPath(parseShellRoute(`${workbench}&doc=${encodedDoc}`))).toBe(`${workbench}&doc=${encodedDoc}`);
    expect(toShellPath(parseShellRoute(`${workbench}&mode=practice&doc=${encodedDoc}`))).toBe(`${workbench}&mode=practice`);
    expect(parseShellRoute(`/next/books/book-1?zone=outline&mode=practice&doc=${encodedDoc}`)).toEqual({ kind: "book", bookId: "book-1", zone: "outline" });
  });

  it("个人拆书深链保留书种、含特殊字符的书名与章序，异常参数回退到书架", () => {
    for (const kind of ["knowledge", "novel"] as const) {
      const route = { kind: "dissect", dissectTarget: { slug: "山海 #1 & +", kind, ordinal: 2 } } as const;
      expect(parseShellRoute(`${toShellPath(route)}#top`)).toEqual(route);
    }
    for (const query of [
      "slug=书&kind=novel", "slug=%20&kind=novel&ordinal=2", "slug=书&kind=other&ordinal=2",
      "slug=书&kind=novel&ordinal=2&ordinal=3", "slug=%E0%A4&kind=knowledge&ordinal=1",
      ...["0", "-1", "1.5", "1e2", "9007199254740992"].map((n) => `slug=书&kind=novel&ordinal=${n}`),
    ]) {
      const fallback = parseShellRoute(`/next/dissect?${query}`);
      expect(fallback).toEqual({ kind: "dissect", dissectTarget: null });
      expect(toShellPath(fallback)).toBe("/next/dissect");
    }
  });

  it("书架可带「直接打开新建作品」的一次性请求，来回不丢", () => {
    expect(toShellPath({ kind: "books", create: true })).toBe("/next/books?create=1");
    expect(parseShellRoute("/next/books?create=1")).toEqual({ kind: "books", create: true });
    expect(parseShellRoute("/next/books?create=0")).toEqual({ kind: "books" });
    expect(parseShellRoute("/next/books")).toEqual({ kind: "books" });
    expect(toShellPath({ kind: "books" })).toBe("/next/books");
  });

  it("嵌入的 Runtime 原页保留入口内的子路径与查询串，原样来回", () => {
    expect(parseShellRoute("/next/knowledge/entry-1?tab=links#v2")).toEqual({ kind: "knowledge", path: "/knowledge/entry-1?tab=links#v2" });
    expect(parseShellRoute("/next/search?type=all&sort=time")).toEqual({ kind: "search", path: "/search?type=all&sort=time" });
    expect(parseShellRoute("/next/scheduled-tasks/task%201")).toEqual({ kind: "scheduled-tasks", path: "/scheduled-tasks/task%201" });
    expect(parseShellRoute("/next/learn/")).toEqual({ kind: "learn" });
    for (const href of ["/next/knowledge/entry-1?tab=links#v2", "/next/search?type=all&sort=time", "/next/scheduled-tasks/t-1"]) {
      expect(toShellPath(parseShellRoute(href))).toBe(href);
    }
    expect(toShellPath({ kind: "learn" })).toBe("/next/learn");
  });

  it("套路页 › 工作流：/novelfork/workflows 是 NovelFork 面板，往返一致", () => {
    expect(parseShellRoute("/next/routines/novelfork/workflows")).toEqual({ kind: "routines", panel: "workflows" });
    expect(toShellPath({ kind: "routines", panel: "workflows" })).toBe("/next/routines/novelfork/workflows");
  });

  it("套路页：Runtime 原页子路径；已删面板的老地址 /novelfork/… 收回套路页", () => {
    expect(parseShellRoute("/next/routines/tool-permissions")).toEqual({ kind: "routines", path: "/routines/tool-permissions" });
    // 已删的 NovelFork 面板：段名保留只为把老地址收回来，不产生任何面板路由
    expect(parseShellRoute("/next/routines/novelfork/book")).toEqual({ kind: "routines" });
    expect(parseShellRoute("/next/routines/novelfork/subagent-tools?x=1")).toEqual({ kind: "routines" });
    expect(parseShellRoute("/next/routines/novelfork/unknown")).toEqual({ kind: "routines" });
    expect(toShellPath({ kind: "routines", path: "/routines/tool-permissions" })).toBe("/next/routines/tool-permissions");
    for (const href of ["/next/routines", "/next/routines/tool-permissions"]) {
      expect(toShellPath(parseShellRoute(href))).toBe(href);
    }
  });

  it("设置页：所有地址都是 Runtime 设置页的子路径；旧的 embedding 地址映射进产品侧栏页", () => {
    expect(parseShellRoute("/next/settings")).toEqual({ kind: "settings" });
    expect(parseShellRoute("/next/settings/profile")).toEqual({ kind: "settings", path: "/settings/profile" });
    expect(parseShellRoute("/next/settings/providers?tab=custom")).toEqual({ kind: "settings", path: "/settings/providers?tab=custom" });
    expect(parseShellRoute("/next/settings/plugins/some.plugin")).toEqual({ kind: "settings", path: "/settings/plugins/some.plugin" });
    // 外观 / 用户 / 关于 是 Runtime 原页自己的子页，直通
    expect(parseShellRoute("/next/settings/appearance")).toEqual({ kind: "settings", path: "/settings/appearance" });
    expect(parseShellRoute("/next/settings/users")).toEqual({ kind: "settings", path: "/settings/users" });
    expect(parseShellRoute("/next/settings/about")).toEqual({ kind: "settings", path: "/settings/about" });
    // 旧的 NovelFork 面板段已取消，不再有特殊含义，按 Runtime 路径直通
    expect(parseShellRoute("/next/settings/novelfork/embedding")).toEqual({ kind: "settings", path: "/settings/novelfork/embedding" });
    // 旧的 embedding 地址映射到侧栏「小说」分组里的向量模型页
    expect(parseShellRoute("/next/settings/embedding")).toEqual({ kind: "settings", path: "/settings/host/embedding" });
    // 旧版 Studio 子页地址映射到 Runtime 原页路径
    expect(parseShellRoute("/next/settings/agents")).toEqual({ kind: "settings", path: "/settings/agent" });
    expect(parseShellRoute("/next/settings/data")).toEqual({ kind: "settings", path: "/settings/storage" });
    expect(parseShellRoute("/next/settings/resources")).toEqual({ kind: "settings", path: "/settings/runtime" });
    expect(toShellPath({ kind: "settings", path: "/settings/profile" })).toBe("/next/settings/profile");
    expect(toShellPath({ kind: "settings", path: "/settings/host/embedding" })).toBe("/next/settings/host/embedding");
    for (const href of ["/next/settings", "/next/settings/profile", "/next/settings/plugins/some.plugin", "/next/settings/host/embedding"]) {
      expect(toShellPath(parseShellRoute(href))).toBe(href);
    }
  });

  it("过期的全局书籍运行环境链接回设置首页，不从查询参数选书", () => {
    const route = parseShellRoute("/next/settings/host/book-runtime?bookId=book-1#tools");
    expect(route).toEqual({ kind: "settings" });
    expect(toShellPath(route)).toBe("/next/settings");
  });

  it("falls back to the shell home for unknown routes", () => {
    expect(parseShellRoute("/next/dashboard")).toEqual({ kind: "home" });
    expect(parseShellRoute("/other/path")).toEqual({ kind: "home" });
  });

  it("builds canonical shell paths", () => {
    expect(toShellPath({ kind: "home" })).toBe("/next");
    expect(toShellPath({ kind: "narrator", sessionId: "session 1" })).toBe("/next/narrators/session%201");
    expect(toShellPath({ kind: "book", bookId: "book/part" })).toBe("/next/books/book%2Fpart");
    expect(toShellPath({ kind: "sessions" })).toBe("/next/sessions");
    expect(toShellPath({ kind: "sessions", create: true })).toBe("/next/sessions/new");
    expect(toShellPath({ kind: "search" })).toBe("/next/search");
    expect(toShellPath({ kind: "routines" })).toBe("/next/routines");
    expect(toShellPath({ kind: "knowledge" })).toBe("/next/knowledge");
    expect(toShellPath({ kind: "scheduled-tasks" })).toBe("/next/scheduled-tasks");
    expect(toShellPath({ kind: "settings" })).toBe("/next/settings");
    expect(toShellPath({ kind: "learn" })).toBe("/next/learn");
    expect(toShellPath({ kind: "market" })).toBe("/next/market");
  });

  it("marks sidebar nav items active from route kind and params", () => {
    const items = getShellNavItems({ books: [{ id: "b1", title: "第一本书" }], sessions: [{ id: "s1", title: "叙述者", status: "active" }] });

    expect(isShellNavItemActive(items.find((item) => item.id === "book:b1")!, { kind: "book", bookId: "b1" })).toBe(true);
    expect(isShellNavItemActive(items.find((item) => item.id === "narrator:s1")!, { kind: "narrator", sessionId: "s1" })).toBe(true);
    expect(isShellNavItemActive(items.find((item) => item.id === "search")!, { kind: "search" })).toBe(true);
    expect(isShellNavItemActive(items.find((item) => item.id === "routines")!, { kind: "settings" })).toBe(false);
    expect(items.find((item) => item.id === "market")?.label).toBe("市场");
    expect(isShellNavItemActive(items.find((item) => item.id === "market")!, { kind: "market" })).toBe(true);
  });
});
