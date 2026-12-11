import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => ({
  fetchJsonImpl: undefined as undefined | ((path: string, init?: RequestInit) => Promise<unknown>),
}));

vi.mock("@/hooks/use-api", () => ({
  ApiRequestError: class ApiRequestError extends Error {
    readonly status?: number;
    constructor(message: string, options?: { status?: number }) {
      super(message);
      this.name = "ApiRequestError";
      this.status = options?.status;
    }
  },
  fetchJson: (path: string, init?: RequestInit) => {
    if (!apiMock.fetchJsonImpl) return Promise.reject(new Error(`unexpected fetchJson: ${path}`));
    return apiMock.fetchJsonImpl(path, init);
  },
}));

// 详情编辑器是独立复杂组件，这里替身渲染：暴露返回栈联动的 onNavigateToEntry 按钮
vi.mock("./JingweiEntryEditor", () => ({
  JingweiEntryEditor: ({ entry, onNavigateToEntry }: {
    entry: { id: string; title: string };
    onNavigateToEntry?: (entryId: string) => void;
  }) => (
    <div data-testid="jingwei-entry-editor" data-entry-id={entry.id}>
      {entry.title}
      <button type="button" data-testid="mock-navigate-related" onClick={() => onNavigateToEntry?.("related-1")}>
        跳关联条目
      </button>
    </div>
  ),
}));

import { LoreCompanion, type LoreCardOpenRequest } from "./LoreCompanion";
import type { WorkbenchResourceNode } from "./useWorkbenchResources";

function makeNode(id: string, title: string, category: string, extras: Record<string, unknown> = {}): WorkbenchResourceNode {
  return {
    id,
    kind: "jingwei-entry",
    title,
    capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: true, apply: true },
    metadata: { category, ...extras },
  };
}

const NODES: WorkbenchResourceNode[] = [
  makeNode("jingwei-entry:char-han", "韩立", "characters", { aliases: ["厉师兄"], fields: { roleType: "主角" } }),
  makeNode("jingwei-entry:loc-yao", "药园", "locations"),
  makeNode("jingwei-entry:prop-jian", "青元剑诀", "props"),
  makeNode("jingwei-entry:set-jingjie", "修炼境界体系", "power-system"),
  makeNode("jingwei-entry:related-1", "墨大夫", "characters"),
];

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

beforeEach(() => {
  // fetchJson：事实空表；详情按条目 id 返回该条目
  apiMock.fetchJsonImpl = (path) => {
    if (path.includes("/narrative-memory/facts")) return Promise.resolve({ items: [] });
    if (path.includes("/narrative-memory/kernels")) return Promise.resolve({ kernels: [] });
    const detailMatch = /\/jingwei\/entries\/([^/?]+)$/.exec(path);
    if (detailMatch) {
      const id = decodeURIComponent(detailMatch[1]);
      const node = NODES.find((item) => item.id === `jingwei-entry:${id}`);
      return Promise.resolve({ entry: { id, title: node?.title ?? id, contentMd: "详情正文" } });
    }
    return Promise.reject(new Error(`unexpected fetchJson: ${path}`));
  };
  // 裸 fetch：叙事结构 / 节奏档案
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/narrative-structure")) return response({ ok: true, entities: [], currentChapter: 10 });
    if (url.includes("/pacing-profile")) return response({}, 404);
    return response({}, 404);
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function renderCompanion(props: Partial<Parameters<typeof LoreCompanion>[0]> = {}) {
  render(
    <LoreCompanion
      bookId="book-1"
      nodes={NODES}
      onSaveEntry={async () => undefined}
      {...props}
    />,
  );
  await screen.findByTestId("lore-card-list");
}

describe("LoreCompanion 分类筛选与搜索", () => {
  it("分类筛选：人物/地点/势力·物品/设定各自只出对应分类", async () => {
    await renderCompanion();

    fireEvent.click(screen.getByTestId("lore-filter-characters"));
    expect(screen.getByTestId("lore-card-韩立")).toBeTruthy();
    expect(screen.getByTestId("lore-card-墨大夫")).toBeTruthy();
    expect(screen.queryByTestId("lore-card-药园")).toBeNull();
    expect(screen.queryByTestId("lore-card-青元剑诀")).toBeNull();

    fireEvent.click(screen.getByTestId("lore-filter-locations"));
    expect(screen.getByTestId("lore-card-药园")).toBeTruthy();
    expect(screen.queryByTestId("lore-card-韩立")).toBeNull();

    fireEvent.click(screen.getByTestId("lore-filter-factions-items"));
    expect(screen.getByTestId("lore-card-青元剑诀")).toBeTruthy();
    expect(screen.queryByTestId("lore-card-药园")).toBeNull();

    fireEvent.click(screen.getByTestId("lore-filter-settings"));
    expect(screen.getByTestId("lore-card-修炼境界体系")).toBeTruthy();
    expect(screen.queryByTestId("lore-card-青元剑诀")).toBeNull();

    fireEvent.click(screen.getByTestId("lore-filter-all"));
    expect(screen.getByTestId("lore-card-韩立")).toBeTruthy();
    expect(screen.getByTestId("lore-card-药园")).toBeTruthy();
    expect(screen.getByTestId("lore-card-青元剑诀")).toBeTruthy();
    expect(screen.getByTestId("lore-card-修炼境界体系")).toBeTruthy();
  });

  it("搜索按名字与别名命中，前后空格不影响", async () => {
    await renderCompanion();

    const box = screen.getByLabelText("搜索设定");
    fireEvent.change(box, { target: { value: "厉师兄" } });
    expect(screen.getByTestId("lore-card-韩立")).toBeTruthy();
    expect(screen.queryByTestId("lore-card-药园")).toBeNull();

    fireEvent.change(box, { target: { value: "  韩  " } });
    expect(screen.getByTestId("lore-card-韩立")).toBeTruthy();
    expect(screen.queryByTestId("lore-card-墨大夫")).toBeNull();

    fireEvent.change(box, { target: { value: "不存在的东西" } });
    expect(screen.getByText("没有命中的设定卡。")).toBeTruthy();
  });
});

describe("LoreCompanion 详情与浏览返回栈", () => {
  it("点卡片就地打开详情，返回键回列表", async () => {
    await renderCompanion();

    fireEvent.click(screen.getByTestId("lore-card-韩立"));
    const editor = await screen.findByTestId("jingwei-entry-editor");
    expect(editor.dataset.entryId).toBe("char-han");
    expect(screen.getByTestId("lore-detail-back").textContent).toContain("返回");

    fireEvent.click(screen.getByTestId("lore-detail-back"));
    await waitFor(() => expect(screen.queryByTestId("jingwei-entry-editor")).toBeNull());
    expect(screen.getByTestId("lore-card-list")).toBeTruthy();
  });

  it("A→B 后返回键显示「← 返回 A」并回到 A 的详情", async () => {
    await renderCompanion();

    // A = 韩立
    fireEvent.click(screen.getByTestId("lore-card-韩立"));
    await screen.findByTestId("jingwei-entry-editor");

    // 详情内跳到关联条目 B = 墨大夫
    fireEvent.click(screen.getByTestId("mock-navigate-related"));
    await waitFor(() => {
      expect(screen.getByTestId("jingwei-entry-editor").dataset.entryId).toBe("related-1");
    });
    expect(screen.getByTestId("lore-detail-back").textContent).toContain("返回 韩立");

    fireEvent.click(screen.getByTestId("lore-detail-back"));
    await waitFor(() => {
      expect(screen.getByTestId("jingwei-entry-editor").dataset.entryId).toBe("char-han");
    });

    // 再返回就回列表
    fireEvent.click(screen.getByTestId("lore-detail-back"));
    await waitFor(() => expect(screen.queryByTestId("jingwei-entry-editor")).toBeNull());
  });

  it("openCardRequest 按 entryId 或别名打开指定卡", async () => {
    const onSave = vi.fn(async () => undefined);
    const request: LoreCardOpenRequest = { name: "厉师兄", seq: 1 };
    render(
      <LoreCompanion bookId="book-1" nodes={NODES} onSaveEntry={onSave} openCardRequest={request} />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("jingwei-entry-editor").dataset.entryId).toBe("char-han");
    });
  });
});
