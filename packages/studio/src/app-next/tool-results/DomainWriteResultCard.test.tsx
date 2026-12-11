import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../runtime/auth", () => ({
  runtimeJson: vi.fn(),
}));

import { runtimeJson } from "../runtime/auth";
import { renderToolResult, resolveToolResultRendererKey } from "./registry";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const mockedRuntimeJson = vi.mocked(runtimeJson);

describe("DomainWriteResultCard 注册与渲染", () => {
  it("jingwei.write / hooks.manage / writing.method 等写类工具命中 domain-write 渲染器", () => {
    for (const toolName of ["jingwei.write", "hooks.manage", "chapter.discard_range", "style.manage", "mechanism.distill", "writing.method"]) {
      expect(resolveToolResultRendererKey({ toolName, result: { renderer: "domain.write" } }), toolName).toBe("domain-write");
    }
  });

  it("渲染摘要、动作与关键计数，不出现工程黑话", () => {
    render(<>{renderToolResult({
      toolName: "jingwei_write",
      result: {
        renderer: "domain.write",
        data: {
          ok: true,
          bookId: "book-1",
          action: "updated",
          entryId: "entry-1",
          title: "林晚晴",
          summary: "更新了人物的核心动机。",
        },
      },
    })}</>);
    expect(screen.getByTestId("tool-result-domain-write-jingwei-write")).toBeTruthy();
    expect(screen.getByText(/设定条目变更/)).toBeTruthy();
    expect(screen.getByText(/「林晚晴」/)).toBeTruthy();
    expect(screen.getByText("更新了人物的核心动机。")).toBeTruthy();
  });

  it("失败结果展示错误且不给撤销/深链按钮", () => {
    render(<>{renderToolResult({
      toolName: "jingwei_write",
      result: { renderer: "domain.write", data: { ok: false, error: "条目不存在" } },
    })}</>);
    expect(screen.getByTestId("domain-write-error")).toBeTruthy();
    expect(screen.queryByTestId("undo-write-button")).toBeNull();
    expect(screen.queryByTestId("deep-link-open-button")).toBeNull();
  });
});

describe("一键撤销按钮的显隐（不给没有撤销能力的写操作伪造按钮）", () => {
  const renderCard = (data: Record<string, unknown>, toolName = "jingwei_write") =>
    render(<>{renderToolResult({ toolName, result: { renderer: "domain.write", data } })}</>);

  it("经纬条目更新（updated）显示撤销按钮", () => {
    renderCard({ ok: true, bookId: "b", action: "updated", entryId: "e-1" });
    expect(screen.getByTestId("undo-write-button")).toBeTruthy();
  });

  it("新建条目（created）没有可回滚版本，不显示撤销按钮", () => {
    renderCard({ ok: true, bookId: "b", action: "created", entryId: "e-1" });
    expect(screen.queryByTestId("undo-write-button")).toBeNull();
  });

  it("删除条目（deleted）无法经修订还原，不显示撤销按钮", () => {
    renderCard({ ok: true, bookId: "b", action: "deleted", entryId: "e-1" });
    expect(screen.queryByTestId("undo-write-button")).toBeNull();
  });

  it("伏笔兑现（hooks.manage payoff）显示撤销按钮；埋设不显示", () => {
    const { unmount } = renderCard({ ok: true, bookId: "b", action: "payoff", hookId: "h-1" }, "hooks_manage");
    expect(screen.getByTestId("undo-write-button")).toBeTruthy();
    unmount();
    renderCard({ ok: true, bookId: "b", action: "plant", hookId: "h-1" }, "hooks_manage");
    expect(screen.queryByTestId("undo-write-button")).toBeNull();
  });

  it("整段丢弃（chapter.discard_range）归档内容无法经修订还原，不显示撤销按钮", () => {
    renderCard({ ok: true, bookId: "b", action: "discarded", fromChapter: 3, toChapter: 5 }, "chapter_discard_range");
    expect(screen.queryByTestId("undo-write-button")).toBeNull();
  });

  it("写作法切换带 previousMethodId 时显示撤销按钮；没有就不显示", () => {
    const { unmount } = renderCard(
      { ok: true, bookId: "b", action: "set", methodId: "m-2", previousMethodId: "m-1", previousMethodName: "快节奏爽文" },
      "writing_method",
    );
    expect(screen.getByTestId("undo-write-button")).toBeTruthy();
    expect(screen.getByText(/切回「快节奏爽文」/)).toBeTruthy();
    unmount();
    renderCard({ ok: true, bookId: "b", action: "set", methodId: "m-2" }, "writing_method");
    expect(screen.queryByTestId("undo-write-button")).toBeNull();
  });
});

describe("一键撤销的真实后端调用", () => {
  it("条目撤销：先查修订历史取写前快照，再 POST revert，成功后派发热刷新", async () => {
    mockedRuntimeJson.mockImplementation(async (path: string) => {
      if (path.includes("/revisions")) return { revisions: [{ id: "rev-9", created_at: 100 }] };
      if (path.includes("/revert")) return { ok: true };
      return null;
    });
    const progressEvents: Array<Record<string, unknown>> = [];
    const listener = (event: Event) => progressEvents.push((event as CustomEvent).detail as Record<string, unknown>);
    window.addEventListener("novelfork:writing-progress", listener);
    try {
      render(<>{renderToolResult({
        toolName: "jingwei_write",
        result: { renderer: "domain.write", data: { ok: true, bookId: "book-1", action: "updated", entryId: "entry-1" } },
      })}</>);
      fireEvent.click(screen.getByTestId("undo-write-button"));
      await waitFor(() => expect(screen.getByTestId("undo-write-done")).toBeTruthy());
      // 真实调用顺序：GET revisions → POST revert
      expect(mockedRuntimeJson).toHaveBeenCalledWith("/api/books/book-1/jingwei/entries/entry-1/revisions");
      expect(mockedRuntimeJson).toHaveBeenCalledWith(
        "/api/books/book-1/jingwei/entries/entry-1/revert",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ revisionId: "rev-9" }) }),
      );
      // 撤销成功后派发热刷新事件（T2.2 总线让左中栏自动更新）
      expect(progressEvents.length).toBeGreaterThan(0);
      expect(progressEvents[0]).toMatchObject({ reason: "undo-write", bookId: "book-1" });
      expect(progressEvents[0]?.scopes).toEqual(expect.arrayContaining(["jingwei", "hooks", "world-map"]));
    } finally {
      window.removeEventListener("novelfork:writing-progress", listener);
    }
  });

  it("没有可回滚的历史版本时给出人话提示，不卡在工作态", async () => {
    mockedRuntimeJson.mockImplementation(async (path: string) => {
      if (path.includes("/revisions")) return { revisions: [] };
      return null;
    });
    render(<>{renderToolResult({
      toolName: "jingwei_write",
      result: { renderer: "domain.write", data: { ok: true, bookId: "book-1", action: "updated", entryId: "entry-1" } },
    })}</>);
    fireEvent.click(screen.getByTestId("undo-write-button"));
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.getByText(/没有可回滚的历史版本/)).toBeTruthy();
    expect(screen.queryByTestId("undo-write-done")).toBeNull();
  });

  it("写作法撤销：PUT 回原写作法并派发热刷新", async () => {
    mockedRuntimeJson.mockImplementation(async () => ({ ok: true }));
    const progressEvents: Array<Record<string, unknown>> = [];
    const listener = (event: Event) => progressEvents.push((event as CustomEvent).detail as Record<string, unknown>);
    window.addEventListener("novelfork:writing-progress", listener);
    try {
      render(<>{renderToolResult({
        toolName: "writing_method",
        result: {
          renderer: "domain.write",
          data: { ok: true, bookId: "book-1", action: "set", methodId: "m-2", previousMethodId: "m-1", previousMethodName: "老写法" },
        },
      })}</>);
      fireEvent.click(screen.getByTestId("undo-write-button"));
      await waitFor(() => expect(screen.getByTestId("undo-write-done")).toBeTruthy());
      expect(mockedRuntimeJson).toHaveBeenCalledWith(
        "/api/books/book-1/writing-method",
        expect.objectContaining({ method: "PUT", body: JSON.stringify({ methodId: "m-1" }) }),
      );
      expect(progressEvents[0]).toMatchObject({ reason: "undo-write", bookId: "book-1" });
    } finally {
      window.removeEventListener("novelfork:writing-progress", listener);
    }
  });
});
