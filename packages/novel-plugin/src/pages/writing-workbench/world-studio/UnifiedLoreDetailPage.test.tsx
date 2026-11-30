import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const fetchJsonMock = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/use-api", () => ({
  fetchJson: fetchJsonMock,
  ApiRequestError: class ApiRequestError extends Error {
    status?: number;
    constructor(message: string, status?: number) {
      super(message);
      this.status = status;
    }
  },
}));

vi.mock("@tiptap/react", () => ({
  useEditor: (options?: { content?: string }) => {
    let content = options?.content ?? "";
    return {
      storage: { markdown: { getMarkdown: () => content } },
      getText: () => content,
      commands: { setContent: (next: string) => { content = next; } },
      setEditable: vi.fn(),
    };
  },
  EditorContent: () => null,
}));

import { UnifiedLoreDetailPage } from "./UnifiedLoreDetailPage";

afterEach(() => {
  cleanup();
  fetchJsonMock.mockReset();
});

/** 默认全部动态数据为空。 */
function stubEmptyApis() {
  fetchJsonMock.mockImplementation(async (url: string) => {
    if (url.includes("/revisions")) return { revisions: [] };
    if (url.includes("facts/by-entity")) return { groups: [] };
    if (url.includes("/graph")) return {};
    return {};
  });
}

const characterEntry = {
  id: "char-1",
  title: "薛行之",
  contentMd: "北境游侠",
  category: "characters",
  status: "confirmed",
  fields: { core_motive: "为家族复仇" },
};

const locationEntry = {
  id: "loc-1",
  title: "青云宗",
  contentMd: "山门在北境",
  category: "locations",
  status: "confirmed",
  fields: {},
};

describe("UnifiedLoreDetailPage 统一编辑态与分类胶囊区", () => {
  it("默认即处于可编辑态：标题/定位/别名直接是输入框，顶栏有字数与保存状态", () => {
    stubEmptyApis();
    render(<UnifiedLoreDetailPage entry={characterEntry} bookId="book-1" saving={false} onSave={vi.fn(async () => undefined)} />);

    expect(screen.getByLabelText("条目标题")).toBeTruthy();
    expect(screen.getByLabelText("一句话定位")).toBeTruthy();
    expect(screen.getByLabelText("别名")).toBeTruthy();
    expect(screen.getByTestId("lore-word-count").textContent).toMatch(/\d+ 字/);
    expect(screen.getByTestId("lore-word-count").className).toContain("tabular-nums");
    expect(screen.getByTestId("lore-save-status")).toBeTruthy();
    expect(screen.getByRole("button", { name: /历史版本/ })).toBeTruthy();
    // 不存在「编辑」切换按钮：默认即编辑。
    expect(screen.queryByRole("button", { name: "编辑" })).toBeNull();
  });

  it("characters 分类渲染角色内核胶囊区，locations 渲染地点档案胶囊区", () => {
    stubEmptyApis();
    const { unmount } = render(<UnifiedLoreDetailPage entry={characterEntry} bookId="book-1" saving={false} onSave={vi.fn(async () => undefined)} />);
    expect(screen.getByTestId("capsule-characters")).toBeTruthy();
    expect(screen.queryByTestId("capsule-locations")).toBeNull();
    unmount();

    render(<UnifiedLoreDetailPage entry={locationEntry} bookId="book-1" saving={false} onSave={vi.fn(async () => undefined)} onLocateOnMap={vi.fn()} />);
    expect(screen.getByTestId("capsule-locations")).toBeTruthy();
    expect(screen.queryByTestId("capsule-characters")).toBeNull();
    expect(screen.getByRole("button", { name: /在世界地图定位/ })).toBeTruthy();
  });

  it("factions 分类渲染势力档案胶囊区", () => {
    stubEmptyApis();
    render(<UnifiedLoreDetailPage entry={{ ...locationEntry, id: "fac-1", category: "factions" }} bookId="book-1" saving={false} onSave={vi.fn(async () => undefined)} />);
    expect(screen.getByTestId("capsule-factions")).toBeTruthy();
  });

  it("其他分类走 schema 键值区（power-system 显示体系字段）", () => {
    stubEmptyApis();
    render(<UnifiedLoreDetailPage entry={{ ...locationEntry, id: "pw-1", category: "power-system" }} bookId="book-1" saving={false} onSave={vi.fn(async () => undefined)} />);
    expect(screen.getByTestId("capsule-schema")).toBeTruthy();
    expect(screen.getByText("等级/规则")).toBeTruthy();
  });

  it("点击「在世界地图定位」触发 onLocateOnMap 回调", () => {
    stubEmptyApis();
    const onLocateOnMap = vi.fn();
    render(<UnifiedLoreDetailPage entry={locationEntry} bookId="book-1" saving={false} onSave={vi.fn(async () => undefined)} onLocateOnMap={onLocateOnMap} />);
    fireEvent.click(screen.getByRole("button", { name: /在世界地图定位/ }));
    expect(onLocateOnMap).toHaveBeenCalledWith("loc-1");
  });
});

describe("UnifiedLoreDetailPage 按需动态记忆区", () => {
  it("完全没有动态数据时收敛成一行轻提示，不铺空态卡片", async () => {
    stubEmptyApis();
    render(<UnifiedLoreDetailPage entry={characterEntry} bookId="book-1" saving={false} onSave={vi.fn(async () => undefined)} />);

    await waitFor(() => expect(screen.getByTestId("lore-dynamics-quiet")).toBeTruthy());
    expect(screen.queryByTestId("lore-dynamics-section")).toBeNull();
    expect(screen.queryByTestId("lore-dynamics-state")).toBeNull();
    expect(screen.queryByTestId("lore-dynamics-evolution")).toBeNull();
    expect(screen.queryByTestId("lore-dynamics-relations")).toBeNull();
  });

  it("有部分动态数据时只渲染有数据的区块", async () => {
    fetchJsonMock.mockImplementation(async (url: string) => {
      if (url.includes("facts/by-entity")) {
        return {
          groups: [
            { entity: "薛行之", facts: [
              { id: "fact-1", subject: "薛行之", predicate: "修为", object: "金丹后期", sourceChapter: 20 },
            ] },
          ],
        };
      }
      if (url.includes("view=event_chain")) return { events: [] };
      if (url.includes("view=relationship")) return {};
      return {};
    });
    render(<UnifiedLoreDetailPage entry={characterEntry} bookId="book-1" saving={false} onSave={vi.fn(async () => undefined)} />);

    await waitFor(() => expect(screen.getByTestId("lore-dynamics-section")).toBeTruthy());
    // 有事实 → 当前状态区出现；无发展历程与关系 → 那两区不渲染。
    expect(screen.getByTestId("lore-dynamics-state")).toBeTruthy();
    expect(screen.getByText(/修为：金丹后期/)).toBeTruthy();
    expect(screen.queryByTestId("lore-dynamics-evolution")).toBeNull();
    expect(screen.queryByTestId("lore-dynamics-relations")).toBeNull();
    expect(screen.queryByTestId("lore-dynamics-quiet")).toBeNull();
  });
});

describe("UnifiedLoreDetailPage 保存", () => {
  it("改动标题后出现未保存状态，点击保存触发 onSave 并携带字段与并发版本", async () => {
    stubEmptyApis();
    const onSave = vi.fn(async () => undefined);
    render(<UnifiedLoreDetailPage
      entry={{ ...characterEntry, version: 7, priorityTier: "core" as const, visibility: "tracked" as const, layer: "canon" }}
      bookId="book-1"
      saving={false}
      onSave={onSave}
    />);

    fireEvent.change(screen.getByLabelText("条目标题"), { target: { value: "薛行之（北帝）" } });
    expect(screen.getByTestId("lore-save-status").textContent).toBe("未保存");

    fireEvent.click(screen.getByRole("button", { name: /保存/ }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave).toHaveBeenCalledWith("char-1", expect.objectContaining({
      title: "薛行之（北帝）",
      contentMd: "北境游侠",
      expectedVersion: 7,
      category: "characters",
    }));
    await waitFor(() => expect(screen.getByTestId("lore-save-status").textContent).toBe("已保存"));
  });
});

describe("UnifiedLoreDetailPage 历史版本抽屉与回滚", () => {
  it("打开抽屉加载 revisions，预览旧版并两段式确认回滚", async () => {
    fetchJsonMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url.includes("/revert") && init?.method === "POST") {
        return { entry: { id: "char-1", title: "旧标题", contentMd: "旧正文" } };
      }
      if (url.includes("/revisions")) {
        return {
          revisions: [
            {
              id: "rev-1",
              content_md: "旧正文内容",
              changed_by: "user",
              created_at: 1717000000000,
              snapshot: { title: "旧标题", contentMd: "旧正文内容" },
            },
          ],
        };
      }
      if (url.includes("facts/by-entity")) return { groups: [] };
      if (url.includes("/graph")) return {};
      return {};
    });
    const onReverted = vi.fn();
    render(<UnifiedLoreDetailPage entry={characterEntry} bookId="book-1" saving={false} onSave={vi.fn(async () => undefined)} onReverted={onReverted} />);

    fireEvent.click(screen.getByRole("button", { name: /历史版本/ }));
    await waitFor(() => expect(screen.getByTestId("revision-row-rev-1")).toBeTruthy());

    // 预览。
    fireEvent.click(screen.getByRole("button", { name: "预览" }));
    expect(screen.getByTestId("revision-preview").textContent).toContain("旧正文内容");

    // 回滚需要两段式 Inline Confirm：先出现「确认恢复」而不是直接执行。
    fireEvent.click(screen.getByRole("button", { name: "回滚到此版" }));
    expect(screen.getByRole("button", { name: /确认恢复/ })).toBeTruthy();
    expect(fetchJsonMock.mock.calls.some((call) => String(call[0]).includes("/revert"))).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: /确认恢复/ }));
    await waitFor(() => expect(onReverted).toHaveBeenCalled());
    const revertCall = fetchJsonMock.mock.calls.find((call) => String(call[0]).includes("/revert"));
    expect(revertCall).toBeTruthy();
    expect(JSON.parse(String((revertCall![1] as { body: string }).body))).toEqual({ revisionId: "rev-1" });
    // 回滚后标题与输入立即刷新为服务端返回的旧版快照，不残留回滚前内容。
    expect((screen.getByLabelText("条目标题") as HTMLInputElement).value).toBe("旧标题");
  });

  it("角色内核允许收起、经典台词保留尾随换行，且核心动机与顶栏 tagline 双向同步", () => {
    stubEmptyApis();
    render(<UnifiedLoreDetailPage entry={characterEntry} bookId="book-1" saving={false} onSave={vi.fn(async () => undefined)} />);

    // 改角色内核中的核心动机 → 顶栏一句话定位同步更新
    const motiveInput = screen.getByPlaceholderText("最想要什么（复仇 / 守护……）");
    fireEvent.change(motiveInput, { target: { value: "守护北境" } });
    expect((screen.getByLabelText("一句话定位") as HTMLInputElement).value).toBe("守护北境");

    // 经典台词输入尾随换行不被立即吃掉
    const quotesArea = screen.getByPlaceholderText(/每行一句台词/) as HTMLTextAreaElement;
    fireEvent.change(quotesArea, { target: { value: "第一句\n" } });
    expect(quotesArea.value).toBe("第一句\n");

    // 即使已有内容，点击「收起」也能正常折叠
    fireEvent.click(screen.getByRole("button", { name: /收起/ }));
    expect(screen.queryByPlaceholderText("最想要什么（复仇 / 守护……）")).toBeNull();
  });
});
