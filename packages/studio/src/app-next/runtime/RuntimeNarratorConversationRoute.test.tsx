import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RuntimeNarratorSummary } from "./product-contract";
import type { RuntimeNarratorRecord } from "./runtime-narrator-client";

const mocks = vi.hoisted(() => ({
  bookMountProps: [] as Array<{ bookId: string; narrator: RuntimeNarratorSummary }>,
  standaloneMountProps: [] as Array<{ narrator: RuntimeNarratorRecord }>,
}));

vi.mock("./RuntimeNarratorPanelMount", () => ({
  RuntimeNarratorPanelMount: (props: { bookId: string; narrator: RuntimeNarratorSummary }) => {
    mocks.bookMountProps.push(props);
    return <div data-testid="runtime-book-narrator-panel-mount-mock" data-narrator-id={props.narrator.id} />;
  },
  RuntimeStandaloneNarratorPanelMount: (props: { narrator: RuntimeNarratorRecord }) => {
    mocks.standaloneMountProps.push(props);
    return <div data-testid="runtime-standalone-narrator-panel-mount-mock" data-narrator-id={props.narrator.id} />;
  },
}));

import {
  RuntimeNarratorConversationLoader,
  RuntimeNarratorConversationRoute,
  RuntimeStandaloneNarratorConversationRoute,
} from "./RuntimeNarratorConversationRoute";

const narrator: RuntimeNarratorSummary = {
  id: "narrator-1",
  bookId: "book-1",
  title: "写作叙述者",
  status: "idle",
  capabilities: { read: true, send: true, interrupt: true },
};

const standalone: RuntimeNarratorRecord = {
  id: "standalone-1",
  chapterId: null,
  type: "primary",
  variant: "primary",
  title: "独立叙述者",
  model: "sub2api:gpt-5.6",
  reasoningEffort: "high",
  permissionMode: "default",
  planMode: false,
  cwd: null,
  status: "idle",
  substatus: [],
  traits: ["standalone"],
  messageCount: 2,
  createdAt: "2026-07-15T01:00:00.000Z",
  updatedAt: "2026-07-15T02:00:00.000Z",
  lastMessageAt: "2026-07-15T02:00:00.000Z",
  errorMessage: null,
  pinned: false,
  lastVisitedAt: null,
  working: false,
  unread: false,
  binding: { kind: "standalone" },
};

afterEach(() => {
  cleanup();
  mocks.bookMountProps.length = 0;
  mocks.standaloneMountProps.length = 0;
  vi.clearAllMocks();
});

describe("RuntimeNarratorConversationRoute", () => {
  it("独立书籍对话把可信书籍身份交给统一 mount，沿用 Dock 标签", () => {
    render(<RuntimeNarratorConversationRoute bookId="book-1" narrator={narrator} />);

    expect(screen.getByTestId("runtime-book-narrator-panel-mount-mock").getAttribute("data-narrator-id")).toBe("narrator-1");
    expect(mocks.bookMountProps.at(-1)).toEqual({ bookId: "book-1", narrator });
  });

  it("把 canonical standalone narrator 交给独立 guard", () => {
    render(<RuntimeStandaloneNarratorConversationRoute narrator={standalone} />);
    expect(screen.getByTestId("runtime-standalone-narrator-panel-mount-mock").getAttribute("data-narrator-id")).toBe("standalone-1");
    expect(mocks.standaloneMountProps.at(-1)).toEqual({ narrator: standalone });
  });

  it("loader 优先通过 bootstrap 解析可信书籍 narrator", async () => {
    const client = { getBootstrap: vi.fn(async () => ({ narrators: [narrator] })) };
    const narratorClient = { getNarrator: vi.fn(), openNarrator: vi.fn() };

    render(<RuntimeNarratorConversationLoader narratorId="narrator-1" client={client as never} narratorClient={narratorClient as never} />);

    expect((await screen.findByTestId("runtime-book-narrator-panel-mount-mock")).getAttribute("data-narrator-id")).toBe("narrator-1");
    expect(client.getBootstrap).toHaveBeenCalledOnce();
    expect(narratorClient.getNarrator).not.toHaveBeenCalled();
    expect(narratorClient.openNarrator).toHaveBeenCalledWith({
      id: "narrator-1",
      title: "写作叙述者",
      status: "idle",
    });
  });

  it("loader 在 bootstrap 未命中时加载并记录独立 narrator", async () => {
    const client = { getBootstrap: vi.fn(async () => ({ narrators: [] })) };
    const narratorClient = {
      getNarrator: vi.fn(async () => standalone),
      openNarrator: vi.fn(async () => undefined),
    };

    render(<RuntimeNarratorConversationLoader narratorId="standalone-1" client={client as never} narratorClient={narratorClient as never} />);

    expect((await screen.findByTestId("runtime-standalone-narrator-panel-mount-mock")).getAttribute("data-narrator-id")).toBe("standalone-1");
    expect(narratorClient.openNarrator).toHaveBeenCalledWith(standalone);
  });

  it("不允许未获授权的书籍会话回退到裸 Runtime", async () => {
    const client = { getBootstrap: vi.fn(async () => ({ narrators: [
      { ...narrator, capabilities: { ...narrator.capabilities, read: false } },
    ] })) };
    const narratorClient = { getNarrator: vi.fn(), openNarrator: vi.fn() };
    render(<RuntimeNarratorConversationLoader narratorId="narrator-1" client={client as never} narratorClient={narratorClient as never} />);
    expect((await screen.findByRole("alert")).textContent).toContain("作品的对话已无法打开");
    expect(narratorClient.getNarrator).not.toHaveBeenCalled();
    expect(narratorClient.openNarrator).not.toHaveBeenCalled();
  });

  it("产品绑定查询失败时不退回裸 Runtime", async () => {
    const client = { getBootstrap: vi.fn().mockRejectedValue(new Error("无法确认会话绑定，请重试")) };
    const narratorClient = { getNarrator: vi.fn(), openNarrator: vi.fn() };
    render(<RuntimeNarratorConversationLoader narratorId={standalone.id} client={client as never} narratorClient={narratorClient as never} />);
    expect((await screen.findByRole("alert")).textContent).toContain("无法确认会话绑定");
    expect(narratorClient.getNarrator).not.toHaveBeenCalled();
    expect(narratorClient.openNarrator).not.toHaveBeenCalled();
  });

  it("独立查询发现产品书籍绑定时不以裸 Runtime 打开", async () => {
    const client = { getBootstrap: vi.fn(async () => ({ narrators: [] })) };
    const narratorClient = {
      getNarrator: vi.fn(async () => ({ ...standalone, binding: { kind: "novel.book", bookId: "book-1" } })),
      openNarrator: vi.fn(),
    };
    render(<RuntimeNarratorConversationLoader narratorId={standalone.id} client={client as never} narratorClient={narratorClient as never} />);
    expect((await screen.findByRole("alert")).textContent).toContain("请从作品里打开");
    expect(narratorClient.openNarrator).not.toHaveBeenCalled();
  });

  it("拒绝 raw chapter narrator 绕过书籍绑定，并通知外壳恢复到安全路由", async () => {
    const client = { getBootstrap: vi.fn(async () => ({ narrators: [] })) };
    const narratorClient = {
      getNarrator: vi.fn(async () => ({ ...standalone, id: "chapter-narrator", chapterId: "chapter-1" })),
      openNarrator: vi.fn(),
    };
    const onInvalidNarrator = vi.fn();

    render(
      <RuntimeNarratorConversationLoader
        narratorId="chapter-narrator"
        client={client as never}
        narratorClient={narratorClient as never}
        onInvalidNarrator={onInvalidNarrator}
      />,
    );

    expect((await screen.findByRole("alert")).textContent).toContain("请从作品里打开");
    expect(screen.queryByTestId("runtime-standalone-narrator-panel-mount-mock")).toBeNull();
    expect(narratorClient.openNarrator).not.toHaveBeenCalled();
    expect(onInvalidNarrator).toHaveBeenCalledWith("chapter-narrator");
  });
});
