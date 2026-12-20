import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../runtime/auth", () => ({
  runtimeJson: vi.fn(),
}));

import { runtimeJson } from "../runtime/auth";
import { restoreWritingMethod, revertEntryWithCredentials } from "./DomainWriteResultCard";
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
          writeBeforeRevisionId: "rev-1",
          version: 2,
        },
      },
    })}</>);
    const card = screen.getByTestId("tool-result-domain-write-jingwei-write");
    expect(card).toBeTruthy();
    expect(screen.getByText(/设定条目变更/)).toBeTruthy();
    expect(screen.getByText(/「林晚晴」/)).toBeTruthy();
    expect(screen.getByText("更新了人物的核心动机。")).toBeTruthy();
    expect(card.textContent).not.toContain("writeBeforeRevisionId");
    expect(card.textContent).not.toContain("expectedVersion");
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

describe("精确撤销按钮显隐与失败关闭门禁", () => {
  const renderCard = (data: Record<string, unknown>, toolName = "jingwei_write", hostBookId?: string) =>
    render(<>{renderToolResult({
      toolName,
      ...(hostBookId ? { bookId: hostBookId } : {}),
      result: { renderer: "domain.write", data },
    })}</>);

  it("经纬条目更新带齐 writeBeforeRevisionId 与 version 时显示撤销按钮", () => {
    renderCard({
      ok: true,
      bookId: "b",
      action: "updated",
      entryId: "e-1",
      writeBeforeRevisionId: "rev-before",
      version: 2,
    });
    expect(screen.getByTestId("undo-write-button")).toBeTruthy();
  });

  it("缺凭据旧卡失败关闭：缺少 writeBeforeRevisionId 或 version 时不出自动撤销按钮，提供安全历史对比", async () => {
    const { unmount } = renderCard({ ok: true, bookId: "b", action: "updated", entryId: "e-1", title: "旧卡片" });
    expect(screen.queryByTestId("undo-write-button")).toBeNull();
    expect(screen.getByTestId("undo-missing-credentials")).toBeTruthy();
    expect(screen.getByTestId("compare-history-button")).toBeTruthy();
    expect(mockedRuntimeJson).not.toHaveBeenCalled();
    unmount();

    renderCard({ ok: true, bookId: "b", action: "updated", entryId: "e-1", writeBeforeRevisionId: "rev-only" });
    expect(screen.queryByTestId("undo-write-button")).toBeNull();
    expect(screen.getByTestId("compare-history-button")).toBeTruthy();

    await expect(revertEntryWithCredentials("b", "e-1", null)).resolves.toMatchObject({
      status: "missing-credentials",
    });
    expect(mockedRuntimeJson).not.toHaveBeenCalled();
  });

  it("跨书 bookId 不匹配时失败关闭，不渲染撤销或对比按钮", () => {
    renderCard(
      {
        ok: true,
        bookId: "other-book",
        action: "updated",
        entryId: "e-1",
        writeBeforeRevisionId: "rev-1",
        version: 2,
      },
      "jingwei_write",
      "book-1",
    );
    expect(screen.queryByTestId("undo-write-button")).toBeNull();
    expect(screen.queryByTestId("compare-history-button")).toBeNull();
  });

  it("新建条目（created）、删除条目（deleted）、整段丢弃（chapter.discard_range）不显示撤销按钮", () => {
    const { unmount: u1 } = renderCard({ ok: true, bookId: "b", action: "created", entryId: "e-1", version: 1 });
    expect(screen.queryByTestId("undo-write-button")).toBeNull();
    expect(screen.queryByTestId("compare-history-button")).toBeNull();
    u1();

    const { unmount: u2 } = renderCard({ ok: true, bookId: "b", action: "deleted", entryId: "e-1" });
    expect(screen.queryByTestId("undo-write-button")).toBeNull();
    u2();

    renderCard({ ok: true, bookId: "b", action: "discarded", fromChapter: 3, toChapter: 5 }, "chapter_discard_range");
    expect(screen.queryByTestId("undo-write-button")).toBeNull();
  });

  it("伏笔兑现（hooks.manage payoff）带凭据时显示撤销按钮；埋设（plant）不显示", () => {
    const { unmount } = renderCard(
      { ok: true, action: "payoff", hookId: "h-1", writeBeforeRevisionId: "rev-h1", version: 2 },
      "hooks_manage",
      "trusted-book-1",
    );
    expect(screen.getByTestId("undo-write-button")).toBeTruthy();
    unmount();

    renderCard({ ok: true, bookId: "b", action: "plant", hookId: "h-1", version: 1 }, "hooks_manage");
    expect(screen.queryByTestId("undo-write-button")).toBeNull();
  });

  it("写作法切换同时具备 previousMethodId 与切换后方法 ID 时显示撤销按钮；缺少切换后方法 ID 则失败关闭", async () => {
    const { unmount } = renderCard(
      { ok: true, bookId: "b", action: "set", method: { id: "mckee-three-act", name: "麦基三幕" }, previousMethodId: "m-1", previousMethodName: "快节奏爽文" },
      "writing_method",
    );
    expect(screen.getByTestId("undo-write-button")).toBeTruthy();
    expect(screen.getByText(/切回「快节奏爽文」/)).toBeTruthy();
    unmount();

    const { unmount: u2 } = renderCard({ ok: true, bookId: "b", action: "set", methodId: "m-2" }, "writing_method");
    expect(screen.queryByTestId("undo-write-button")).toBeNull();
    u2();

    renderCard({ ok: true, bookId: "b", action: "set", previousMethodId: "m-1", previousMethodName: "旧方法" }, "writing_method");
    expect(screen.queryByTestId("undo-write-button")).toBeNull();
    expect(screen.getByTestId("undo-missing-credentials")).toBeTruthy();

    await expect(restoreWritingMethod("b", "m-1", "")).rejects.toThrow(/凭据/);
    expect(mockedRuntimeJson).not.toHaveBeenCalled();
  });
});

describe("精确撤销、防覆盖冲突与历史对比恢复", () => {
  it("单条精确撤销：直接携带绑定的 writeBeforeRevisionId 与 expectedVersion 请求 /revert，绝不拉取最新修订猜测", async () => {
    mockedRuntimeJson.mockImplementation(async (path: string) => {
      if (path.includes("/revert")) return { ok: true };
      throw new Error(`不应调用其他接口: ${path}`);
    });
    const progressEvents: Array<Record<string, unknown>> = [];
    const listener = (event: Event) => progressEvents.push((event as CustomEvent).detail as Record<string, unknown>);
    window.addEventListener("novelfork:writing-progress", listener);
    try {
      render(<>{renderToolResult({
        toolName: "jingwei_write",
        result: {
          ok: true,
          summary: "已更新设定。",
          renderer: "jingwei.write",
          data: {
            action: "updated",
            bookId: "book-1",
            entryId: "entry-1",
            title: "苏晚",
            writeBeforeRevisionId: "rev-before-ai",
            version: 2,
          },
        },
      })}</>);
      fireEvent.click(screen.getByTestId("undo-write-button"));
      await waitFor(() => expect(screen.getByTestId("undo-write-done")).toBeTruthy());

      expect(mockedRuntimeJson).toHaveBeenCalledTimes(1);
      expect(mockedRuntimeJson).toHaveBeenCalledWith(
        "/api/books/book-1/jingwei/entries/entry-1/revert",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ revisionId: "rev-before-ai", expectedVersion: 2 }),
        }),
      );
      expect(progressEvents).toHaveLength(1);
      expect(progressEvents[0]).toMatchObject({ reason: "undo-write", bookId: "book-1" });
      expect(progressEvents[0]?.scopes).toEqual(expect.arrayContaining(["jingwei", "hooks", "world-map"]));
    } finally {
      window.removeEventListener("novelfork:writing-progress", listener);
    }
  });

  it("复现防覆盖（AI 改 → 作者再改 → 点旧卡）：携带 expectedVersion=2 被 409 拒绝，作者 v3 内容保留，支持展开历史对比并显式确认恢复", async () => {
    const revertBodies: Array<Record<string, unknown>> = [];
    let currentContent = "作者手动精修的第三版内容";
    let currentVersion = 3;

    mockedRuntimeJson.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/entries/entry-1")) {
        return {
          entry: {
            id: "entry-1",
            title: "苏晚",
            contentMd: currentContent,
            version: currentVersion,
            fields: { roleType: "女主", secret: "守塔人后裔" },
          },
        };
      }
      if (path.endsWith("/entries/entry-1/revisions")) {
        return {
          revisions: [
            {
              id: "rev-2-ai-snapshot",
              created_at: 2000,
              changed_by: "user",
              content_md: "AI 改过的第二版内容",
              snapshot: { version: 2, title: "苏晚", contentMd: "AI 改过的第二版内容", fields: { roleType: "女主" } },
            },
            {
              id: "rev-1-before-ai",
              created_at: 1000,
              changed_by: "agent",
              content_md: "AI 写入前的第一版原稿",
              snapshot: { version: 1, title: "苏晚", contentMd: "AI 写入前的第一版原稿", fields: { roleType: "配角" } },
            },
          ],
        };
      }
      if (path.endsWith("/entries/entry-1/revert")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          revisionId: string;
          expectedVersion?: number;
          manualExpectedVersion?: number;
        };
        revertBodies.push(parsed);
        if (parsed.expectedVersion !== undefined && parsed.expectedVersion !== currentVersion) {
          throw Object.assign(new Error("条目已在别处更新，请重新载入后再保存。"), {
            status: 409,
            code: "ENTRY_VERSION_CONFLICT",
          });
        }
        if (parsed.manualExpectedVersion !== undefined && parsed.manualExpectedVersion !== currentVersion) {
          throw Object.assign(new Error("条目已在别处更新，请重新载入后再保存。"), {
            status: 409,
            code: "ENTRY_VERSION_CONFLICT",
          });
        }
        if (parsed.revisionId === "rev-1-before-ai") {
          currentContent = "AI 写入前的第一版原稿";
          currentVersion += 1;
        }
        return { ok: true };
      }
      return null;
    });

    const progressEvents: unknown[] = [];
    const listener = (event: Event) => progressEvents.push((event as CustomEvent).detail);
    window.addEventListener("novelfork:writing-progress", listener);
    try {
      render(<>{renderToolResult({
        toolName: "jingwei_write",
        bookId: "book-1",
        result: {
          ok: true,
          summary: "已更新苏晚设定。",
          renderer: "jingwei.write",
          data: {
            action: "updated",
            bookId: "book-1",
            entryId: "entry-1",
            title: "苏晚",
            writeBeforeRevisionId: "rev-1-before-ai",
            version: 2,
          },
        },
      })}</>);

      // 1. 点击旧卡撤销：带 expectedVersion=2，触发 409，绝不覆盖作者的 v3
      fireEvent.click(screen.getByTestId("undo-write-button"));
      await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
      expect(revertBodies).toEqual([{ revisionId: "rev-1-before-ai", expectedVersion: 2 }]);
      expect(currentContent).toBe("作者手动精修的第三版内容");
      expect(currentVersion).toBe(3);
      expect(progressEvents).toHaveLength(0);
      expect(screen.queryByTestId("undo-write-done")).toBeNull();

      // 2. 打开对比面板：默认选中本次写前快照（rev-1-before-ai），而非最新修订（rev-2）
      fireEvent.click(screen.getByTestId("compare-history-button"));
      const panel = await screen.findByTestId("history-compare-panel");
      await waitFor(() => {
        expect(within(panel).getByTestId("compare-current-pane").textContent).toContain("作者手动精修的第三版内容");
        expect(within(panel).getByTestId("compare-revision-pane").textContent).toContain("AI 写入前的第一版原稿");
      });

      // 3. 点击恢复需经 Inline Confirm 二次确认，取消不会发请求
      fireEvent.click(within(panel).getByTestId("manual-restore-trigger"));
      expect(within(panel).getByTestId("manual-restore-confirm-bar")).toBeTruthy();
      expect(revertBodies).toHaveLength(1);
      fireEvent.click(within(panel).getByTestId("manual-restore-cancel"));
      expect(within(panel).queryByTestId("manual-restore-confirm-bar")).toBeNull();
      expect(revertBodies).toHaveLength(1);

      // 4. 对比面板打开期间若作者又在别处保存了 v4，提交 manualExpectedVersion=3 会被 409 拦住并自动重拉 v4
      currentContent = "对比期间作者刚保存的第四版内容";
      currentVersion = 4;
      fireEvent.click(within(panel).getByTestId("manual-restore-trigger"));
      fireEvent.click(within(panel).getByTestId("manual-restore-confirm"));
      await waitFor(() => {
        expect(within(panel).getByRole("alert").textContent).toContain("对比期间该条目又有新的修改");
        expect(within(panel).getByTestId("compare-current-pane").textContent).toContain("对比期间作者刚保存的第四版内容");
      });
      expect(revertBodies).toEqual([
        { revisionId: "rev-1-before-ai", expectedVersion: 2 },
        { revisionId: "rev-1-before-ai", manualExpectedVersion: 3 },
      ]);
      expect(currentContent).toBe("对比期间作者刚保存的第四版内容");
      expect(progressEvents).toHaveLength(0);

      // 5. 看到刷新后的 v4 内容，再次明确点击「确认恢复此版本」，携带 manualExpectedVersion=4（绝不混用 expectedVersion）完成恢复
      fireEvent.click(within(panel).getByTestId("manual-restore-trigger"));
      fireEvent.click(within(panel).getByTestId("manual-restore-confirm"));
      await waitFor(() => expect(screen.getByTestId("undo-write-done")).toBeTruthy());
      expect(revertBodies).toEqual([
        { revisionId: "rev-1-before-ai", expectedVersion: 2 },
        { revisionId: "rev-1-before-ai", manualExpectedVersion: 3 },
        { revisionId: "rev-1-before-ai", manualExpectedVersion: 4 },
      ]);
      expect(revertBodies[2]).not.toHaveProperty("expectedVersion");
      expect(currentContent).toBe("AI 写入前的第一版原稿");
      expect(currentVersion).toBe(5);
      expect(progressEvents).toHaveLength(1);
    } finally {
      window.removeEventListener("novelfork:writing-progress", listener);
    }
  });

  it("缺凭据旧卡打开历史对比时若读不到当前条目版本号，失败关闭不开放直接覆盖按钮", async () => {
    mockedRuntimeJson.mockImplementation(async (path: string) => {
      if (path.endsWith("/entries/entry-1")) {
        throw Object.assign(new Error("网络暂时不可用"), { status: 503 });
      }
      if (path.endsWith("/entries/entry-1/revisions")) {
        return {
          revisions: [{ id: "rev-old", created_at: 1000, changed_by: "agent", content_md: "旧快照" }],
        };
      }
      return null;
    });

    render(<>{renderToolResult({
      toolName: "jingwei_write",
      result: {
        renderer: "domain.write",
        data: { ok: true, bookId: "book-1", action: "updated", entryId: "entry-1", title: "旧卡片" },
      },
    })}</>);

    fireEvent.click(screen.getByTestId("compare-history-button"));
    const panel = await screen.findByTestId("history-compare-panel");
    await waitFor(() => expect(within(panel).getByTestId("manual-restore-missing-version")).toBeTruthy());
    expect(within(panel).queryByTestId("manual-restore-trigger")).toBeNull();
  });

  it("批量写入结果卡（首条为 created、后续含 updated）：逐项报告已撤销、已跳过与未覆盖冲突", async () => {
    const revertCalls: Array<{ path: string; body: unknown }> = [];
    mockedRuntimeJson.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.includes("/revert")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        revertCalls.push({ path, body });
        if (path.includes("/e-conflict/")) {
          throw Object.assign(new Error("条目已在别处更新"), { status: 409, code: "ENTRY_VERSION_CONFLICT" });
        }
        return { ok: true };
      }
      return null;
    });

    const results = [
      { action: "created", entryId: "e-created", bookId: "book-1", title: "雾港灯塔", version: 1 },
      { action: "updated", entryId: "e-ok", bookId: "book-1", title: "苏晚", version: 2, writeBeforeRevisionId: "rev-suwan" },
      { action: "updated", entryId: "e-conflict", bookId: "book-1", title: "老船长", version: 2, writeBeforeRevisionId: "rev-captain" },
      { action: "updated", entryId: "e-legacy", bookId: "book-1", title: "旧码头" },
    ];

    render(<>{renderToolResult({
      toolName: "jingwei_write",
      result: {
        ok: true,
        summary: "已批量写入 4 条静态设定。",
        renderer: "jingwei.write",
        // 真实 handleJingweiWrite 批量返回形态：{ ...results[0]!, results }
        data: { ...results[0]!, results },
      },
    })}</>);

    const undoButton = screen.getByTestId("undo-write-button");
    expect(undoButton.textContent).toContain("撤销本次可回退修改");
    fireEvent.click(undoButton);

    await waitFor(() => expect(screen.getByTestId("undo-write-partial")).toBeTruthy());
    expect(screen.getByTestId("undo-write-partial").textContent).toContain("成功 1 条，跳过 2 条，未覆盖/失败 1 条");

    // 只对具备完整凭据的 updated 项发过 revert 请求，created 与缺凭据项零请求
    expect(revertCalls).toHaveLength(2);
    expect(revertCalls).toEqual(
      expect.arrayContaining([
        {
          path: "/api/books/book-1/jingwei/entries/e-ok/revert",
          body: { revisionId: "rev-suwan", expectedVersion: 2 },
        },
        {
          path: "/api/books/book-1/jingwei/entries/e-conflict/revert",
          body: { revisionId: "rev-captain", expectedVersion: 2 },
        },
      ]),
    );

    expect(screen.getByTestId("undo-batch-item-e-created").textContent).toContain("已跳过");
    expect(screen.getByTestId("undo-batch-item-e-ok").textContent).toContain("已撤销");
    expect(screen.getByTestId("undo-batch-item-e-conflict").textContent).toContain("未覆盖");
    expect(screen.getByTestId("undo-batch-item-e-legacy").textContent).toContain("已跳过");
    expect(within(screen.getByTestId("undo-batch-item-e-conflict")).getByRole("button", { name: /对比历史版本/ })).toBeTruthy();
  });

  it("写作法撤销（真实 Runtime 载荷）：读取 data.method.id 作为 expectedMethodId 发送 PUT，冲突时显示友好中文说明", async () => {
    mockedRuntimeJson.mockImplementationOnce(async () => ({ summary: "已切回" }));
    const progressEvents: Array<Record<string, unknown>> = [];
    const listener = (event: Event) => progressEvents.push((event as CustomEvent).detail as Record<string, unknown>);
    window.addEventListener("novelfork:writing-progress", listener);
    try {
      const { unmount } = render(<>{renderToolResult({
        toolName: "writing_method",
        bookId: "book-1",
        result: {
          ok: true,
          summary: "已切换为「麦基三幕结构」。",
          renderer: "generic",
          data: {
            renderer: "generic",
            bookId: "book-1",
            action: "set",
            method: { id: "mckee-three-act", name: "麦基三幕结构" },
            previousMethodId: "webnovel-qidian",
            previousMethodName: "起点主流连载",
          },
        },
      })}</>);
      fireEvent.click(screen.getByTestId("undo-write-button"));
      await waitFor(() => expect(screen.getByTestId("undo-write-done")).toBeTruthy());
      expect(mockedRuntimeJson).toHaveBeenCalledWith(
        "/api/books/book-1/writing-method",
        expect.objectContaining({
          method: "PUT",
          body: JSON.stringify({ methodId: "webnovel-qidian", expectedMethodId: "mckee-three-act" }),
        }),
      );
      expect(progressEvents[0]).toMatchObject({ reason: "undo-write", bookId: "book-1" });
      unmount();

      // 作者后续已改成第三种写作法 → 后端返回 409 writing-method-conflict
      mockedRuntimeJson.mockImplementationOnce(async () => {
        throw Object.assign(new Error("writing-method-conflict"), { status: 409 });
      });
      render(<>{renderToolResult({
        toolName: "writing_method",
        bookId: "book-1",
        result: {
          ok: true,
          summary: "已切换为「麦基三幕结构」。",
          renderer: "generic",
          data: {
            renderer: "generic",
            action: "set",
            method: { id: "mckee-three-act", name: "麦基三幕结构" },
            previousMethodId: "webnovel-qidian",
            previousMethodName: "起点主流连载",
          },
        },
      })}</>);
      fireEvent.click(screen.getByTestId("undo-write-button"));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("已调整过");
      expect(alert.textContent).not.toContain("writing-method-conflict");
      expect(progressEvents).toHaveLength(1);
    } finally {
      window.removeEventListener("novelfork:writing-progress", listener);
    }
  });
});
