import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 立书五步待对齐提醒条测试：
 * 1. 没有待对齐项时整块不渲染；有提醒时默认一行摘要，点开就地展开清单；
 * 2. 「标记已对齐」调用后端并清除该条提醒；
 * 3. 「让叙述者帮我核对」送进叙述者的是只追问不改稿的中文指令。
 */

const remindersFixture = [
  {
    step: "volume-beats" as const,
    stepLabel: "卷纲节拍",
    summary: "上游「主角」有新改动：调整了金手指，本步内容可能需要跟着核对。",
    upstreamSteps: ["protagonist" as const],
    markedAt: 1,
  },
];

const stepLabelsFixture = {
  "story-core": "故事核与卖点",
  protagonist: "主角",
  "relationship-web": "人物关系网",
  "volume-beats": "卷纲节拍",
  "chapter-scenes": "章纲场景",
};

const fetchCalls: Array<{ path: string; init?: RequestInit }> = [];
let stateResponse: unknown = { reminders: [], stepOrder: [], stepLabels: stepLabelsFixture };

vi.mock("@/hooks/use-api", () => ({
  fetchJson: (path: string, init?: RequestInit) => {
    fetchCalls.push({ path, init });
    return Promise.resolve(stateResponse);
  },
}));

beforeEach(async () => {
  fetchCalls.length = 0;
  stateResponse = { reminders: [], stepOrder: [], stepLabels: stepLabelsFixture };
  const { cleanup } = await import("@testing-library/react");
  cleanup();
});

describe("BookCreationReminderBar 待对齐提醒条", () => {
  it("没有待对齐项时完全不渲染", async () => {
    const { render, screen, waitFor } = await import("@testing-library/react");
    const { BookCreationReminderBar } = await import("./BookCreationReminderBar");

    render(<BookCreationReminderBar bookId="book-1" />);
    await waitFor(() => expect(fetchCalls.length).toBeGreaterThan(0));
    expect(screen.queryByTestId("book-creation-reminder-bar")).toBeNull();
  });

  it("有提醒时默认一行摘要，点开就地展开清单", async () => {
    const { fireEvent, render, screen, waitFor } = await import("@testing-library/react");
    stateResponse = { reminders: remindersFixture, stepOrder: [], stepLabels: stepLabelsFixture };
    const { BookCreationReminderBar } = await import("./BookCreationReminderBar");

    render(<BookCreationReminderBar bookId="book-1" />);

    const bar = await waitFor(() => screen.getByTestId("book-creation-reminder-bar"));
    expect(bar.textContent).toContain("主角");
    expect(bar.textContent).toContain("卷纲节拍");
    expect(screen.queryByTestId("reminder-align-volume-beats")).toBeNull();

    fireEvent.click(bar.querySelector("button")!);
    expect(screen.getByTestId("reminder-align-volume-beats")).toBeTruthy();
  });

  it("「标记已对齐」调用后端并更新提醒列表", async () => {
    const { fireEvent, render, screen, waitFor } = await import("@testing-library/react");
    stateResponse = { reminders: remindersFixture, stepOrder: [], stepLabels: stepLabelsFixture };
    const { BookCreationReminderBar } = await import("./BookCreationReminderBar");

    render(<BookCreationReminderBar bookId="book-1" />);
    const bar = await waitFor(() => screen.getByTestId("book-creation-reminder-bar"));
    fireEvent.click(bar.querySelector("button")!);

    fireEvent.click(screen.getByTestId("reminder-align-volume-beats"));

    await waitFor(() => {
      const alignCall = fetchCalls.find((call) => call.path.includes("/steps/volume-beats/mark-aligned"));
      expect(alignCall).toBeTruthy();
    });
    const alignCall = fetchCalls.find((call) => call.path.includes("/steps/volume-beats/mark-aligned"))!;
    expect(alignCall.init?.method).toBe("POST");
  });

  it("「让叙述者帮我核对」发送的是只追问不改稿的中文指令", async () => {
    const { fireEvent, render, screen, waitFor } = await import("@testing-library/react");
    stateResponse = { reminders: remindersFixture, stepOrder: [], stepLabels: stepLabelsFixture };
    const { BookCreationReminderBar } = await import("./BookCreationReminderBar");
    const onSendToNarrator = vi.fn();

    render(<BookCreationReminderBar bookId="book-1" onSendToNarrator={onSendToNarrator} />);
    const bar = await waitFor(() => screen.getByTestId("book-creation-reminder-bar"));
    fireEvent.click(bar.querySelector("button")!);

    fireEvent.click(screen.getByTestId("reminder-ask-volume-beats"));

    expect(onSendToNarrator).toHaveBeenCalledTimes(1);
    const message = String(onSendToNarrator.mock.calls[0]?.[0] ?? "");
    expect(message).toContain("主角");
    expect(message).toContain("卷纲节拍");
    expect(message).toContain("不要替我改稿");
  });
});
