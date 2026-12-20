import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => ({
  fetchJsonImpl: undefined as undefined | ((path: string, init?: RequestInit) => Promise<unknown>),
  calls: [] as Array<{ path: string; init?: RequestInit }>,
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
    apiMock.calls.push({ path, init });
    if (!apiMock.fetchJsonImpl) return Promise.reject(new Error(`unexpected fetchJson: ${path}`));
    return apiMock.fetchJsonImpl(path, init);
  },
}));

import { LiteHealthAndFactsPanel, WORKBENCH_NARRATOR_PROMPT_EVENT } from "./LiteHealthAndFactsPanel";

function makeIssue(overrides: Record<string, unknown>) {
  return {
    kind: "foreshadow-overdue",
    severity: "warning",
    title: "示例问题",
    detail: "示例说明",
    chapter: 3,
    fingerprint: "fp-1",
    explanation: { whatHappened: "发生了什么", whyItMatters: "为什么重要", suggestedAction: "建议怎么做" },
    ...overrides,
  };
}

function okCheck(issues: unknown[] = [], exempted: unknown[] = [], completed = false) {
  return { issues, exempted, summary: "s", stats: {}, completed };
}

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

beforeEach(() => {
  apiMock.calls.length = 0;
  // 默认全书无问题；事实端点走 fetchJson 给空组；待确认事件走裸 fetch 给空表
  apiMock.fetchJsonImpl = (path) => {
    if (path.includes("/facts/by-entity")) return Promise.resolve({ groups: [] });
    return Promise.resolve(okCheck());
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/events/pending")) return response({ events: [] });
    return response({});
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("LiteHealthAndFactsPanel 连续性体检", () => {
  it("渲染 error / warning 分组徽标与问题列表，可展开说明", async () => {
    apiMock.fetchJsonImpl = () => Promise.resolve(okCheck([
      makeIssue({ severity: "error", title: "主角死而复生", fingerprint: "fp-err", chapter: 8 }),
      makeIssue({ severity: "warning", title: "伏笔逾期未兑现", fingerprint: "fp-warn", chapter: 3 }),
    ]));
    render(<LiteHealthAndFactsPanel bookId="book-1" currentChapter={5} />);

    expect((await screen.findByText(/严重 1/)).textContent).toContain("严重");
    expect(screen.getByText(/警告 1/)).toBeTruthy();
    expect(screen.getByTestId("continuity-issue-fp-err").dataset.severity).toBe("error");
    expect(screen.getByTestId("continuity-issue-fp-warn").dataset.severity).toBe("warning");
    // error 排在 warning 之前
    const list = screen.getByLabelText("连续性问题列表");
    const order = [...list.querySelectorAll("[data-testid^='continuity-issue-fp-']")].map((el) => el.getAttribute("data-testid"));
    expect(order).toEqual(["continuity-issue-fp-err", "continuity-issue-fp-warn"]);

    // 展开说明
    fireEvent.click(screen.getByTestId("continuity-expand-fp-err"));
    expect(screen.getByTestId("continuity-detail-fp-err").textContent).toContain("建议怎么做");
  });

  it("并排显示双原句、跳章，并只发定点修句提示", async () => {
    const issue = makeIssue({ priorQuote: { chapter: 2, text: "林霜把铜镜递给赵宁。" }, currentQuote: { chapter: 3, text: "林霜从袖中拿出铜镜。" } });
    apiMock.fetchJsonImpl = () => Promise.resolve(okCheck([issue]));
    const onOpenChapter = vi.fn();
    const onRequestTargetedFix = vi.fn();
    const eventListener = vi.fn();
    window.addEventListener(WORKBENCH_NARRATOR_PROMPT_EVENT, eventListener);
    try {
      render(<LiteHealthAndFactsPanel bookId="book-1" onOpenChapter={onOpenChapter} onRequestTargetedFix={onRequestTargetedFix} />);
      const compare = await screen.findByLabelText("连续性原句对照");
      expect(compare.textContent).toContain("前文原句");
      expect(compare.textContent).toContain("本章原句");
      fireEvent.click(within(compare).getByRole("button", { name: "第 2 章" }));
      fireEvent.click(within(compare).getByRole("button", { name: "第 3 章" }));
      expect(onOpenChapter.mock.calls).toEqual([[2, issue.priorQuote!.text], [3, issue.currentQuote!.text]]);
      fireEvent.click(screen.getByRole("button", { name: "只修这几句" }));
      const prompt = onRequestTargetedFix.mock.calls[0]?.[1];
      expect(onRequestTargetedFix).toHaveBeenCalledWith(issue, prompt);
      expect(prompt).toContain("林霜把铜镜递给赵宁。");
      expect(prompt).toContain("林霜从袖中拿出铜镜。");
      expect(prompt).toContain("不要重写整章");
      expect(eventListener.mock.calls[0]?.[0].detail).toMatchObject({ bookId: "book-1", prompt });
      expect(screen.getByRole("button", { name: "有意安排（豁免）" })).toBeTruthy();
    } finally {
      window.removeEventListener(WORKBENCH_NARRATOR_PROMPT_EVENT, eventListener);
    }
  });

  it("没有可定位原句时不展示空证据或让叙述者盲改", async () => {
    apiMock.fetchJsonImpl = () => Promise.resolve(okCheck([makeIssue({})]));
    const onSendToNarrator = vi.fn();
    render(<LiteHealthAndFactsPanel bookId="book-1" onSendToNarrator={onSendToNarrator} />);
    fireEvent.click(await screen.findByRole("button", { name: "只修这几句" }));
    expect(screen.queryByLabelText("连续性原句对照")).toBeNull();
    expect(onSendToNarrator.mock.calls[0]?.[0]).toContain("若无法确定具体句子，只说明情况，不要修改");
  });

  it("豁免必须写原因才可确认，确认后移入已豁免列表", async () => {
    let exempted = false;
    apiMock.fetchJsonImpl = (path, init) => {
      if (path.includes("/exemptions") && init?.method === "POST") {
        exempted = true;
        return Promise.resolve({ exemption: { fingerprint: "fp-1", kind: "foreshadow-overdue", reason: "假死伏笔", createdAt: 1 } });
      }
      return Promise.resolve(exempted
        ? okCheck([], [makeIssue({ fingerprint: "fp-1", title: "伏笔逾期未兑现" })])
        : okCheck([makeIssue({ fingerprint: "fp-1", title: "伏笔逾期未兑现" })]));
    };
    render(<LiteHealthAndFactsPanel bookId="book-1" currentChapter={5} />);

    fireEvent.click(await screen.findByTestId("continuity-expand-fp-1"));
    fireEvent.click(screen.getByTestId("continuity-exempt-fp-1"));

    const confirm = screen.getByTestId("continuity-exempt-confirm-fp-1") as HTMLButtonElement;
    // 未填原因：禁用
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/为什么这是刻意安排/), { target: { value: "假死伏笔，第 80 章揭晓" } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);

    await waitFor(() => expect(screen.getByTestId("continuity-exempted-toggle").textContent).toContain("已豁免 1 条"));
    // 请求体带 fingerprint/kind/reason/titleSnapshot
    const exemptionCall = apiMock.calls.find((call) => call.path.includes("/exemptions") && call.init?.method === "POST");
    expect(exemptionCall).toBeTruthy();
    const body = JSON.parse(String(exemptionCall!.init!.body)) as Record<string, unknown>;
    expect(body.fingerprint).toBe("fp-1");
    expect(body.kind).toBe("foreshadow-overdue");
    expect(body.reason).toBe("假死伏笔，第 80 章揭晓");
    expect(body.titleSnapshot).toBe("伏笔逾期未兑现");

    // 展开已豁免列表
    fireEvent.click(screen.getByTestId("continuity-exempted-toggle"));
    expect(screen.getByTestId("continuity-exempted-fp-1").textContent).toContain("伏笔逾期未兑现");
  });

  it("取消豁免需要行内二次确认，确认后请求 remove 端点", async () => {
    let removed = false;
    apiMock.fetchJsonImpl = (path, init) => {
      if (path.includes("/exemptions/remove") && init?.method === "POST") {
        removed = true;
        return Promise.resolve({ removed: true });
      }
      return Promise.resolve(removed ? okCheck() : okCheck([], [makeIssue({ fingerprint: "fp-1", title: "已豁免的伏笔" })]));
    };
    render(<LiteHealthAndFactsPanel bookId="book-1" currentChapter={5} />);

    fireEvent.click(await screen.findByTestId("continuity-exempted-toggle"));
    fireEvent.click(screen.getByTestId("continuity-unexempt-fp-1"));
    fireEvent.click(screen.getByTestId("continuity-unexempt-confirm-fp-1"));

    await waitFor(() => {
      expect(apiMock.calls.some((call) => call.path.includes("/exemptions/remove"))).toBe(true);
    });
    const removeCall = apiMock.calls.find((call) => call.path.includes("/exemptions/remove"));
    expect(JSON.parse(String(removeCall!.init!.body))).toEqual({ fingerprint: "fp-1" });
  });

  it("完结书的 completed-unresolved 问题置顶展示", async () => {
    apiMock.fetchJsonImpl = () => Promise.resolve(okCheck([
      makeIssue({ kind: "bilocation", severity: "error", title: "同章异地分身", fingerprint: "fp-bilo", chapter: 2 }),
      makeIssue({ kind: "completed-unresolved", severity: "warning", title: "完结书未回收伏笔：神秘石符", fingerprint: "fp-unres", chapter: 1 }),
    ], [], true));
    render(<LiteHealthAndFactsPanel bookId="book-1" currentChapter={5} />);

    await screen.findByText("本书已完结");
    const list = screen.getByLabelText("连续性问题列表");
    const order = [...list.querySelectorAll("[data-testid^='continuity-issue-fp-']")].map((el) => el.getAttribute("data-testid"));
    expect(order).toEqual(["continuity-issue-fp-unres", "continuity-issue-fp-bilo"]);
  });

  it("检查请求失败时给出友好错误态与重试按钮", async () => {
    let fail = true;
    apiMock.fetchJsonImpl = () => fail
      ? Promise.reject(new Error("存储不可用"))
      : Promise.resolve(okCheck());
    render(<LiteHealthAndFactsPanel bookId="book-1" currentChapter={5} />);

    const errorBox = await screen.findByTestId("continuity-error");
    expect(errorBox.textContent).toContain("连续性体检没能跑完");
    expect(errorBox.textContent).toContain("存储不可用");

    fail = false;
    fireEvent.click(screen.getByTestId("continuity-retry"));
    await waitFor(() => expect(screen.queryByTestId("continuity-error")).toBeNull());
    expect(await screen.findByTestId("continuity-all-clear")).toBeTruthy();
  });

  it("保留本章事实变动列表与行内二次确认撤销", async () => {
    let retired = false;
    apiMock.fetchJsonImpl = (path, init) => {
      if (path.includes("/facts/fact-1") && init?.method === "DELETE") {
        retired = true;
        return Promise.resolve({ summary: "已作废" });
      }
      if (path.includes("/facts/by-entity")) {
        return Promise.resolve(retired ? { groups: [] } : {
          groups: [{
            entity: "韩立",
            facts: [{ id: "fact-1", subject: "韩立", predicate: "修为", object: "筑基初期", sourceChapter: 5, validFromChapter: 5, sourceType: "event", category: "character_state" }],
          }],
        });
      }
      return Promise.resolve(okCheck());
    };
    render(<LiteHealthAndFactsPanel bookId="book-1" currentChapter={5} />);

    expect((await screen.findByTestId("lite-fact-fact-1")).textContent).toContain("筑基初期");
    fireEvent.click(screen.getByTestId("lite-undo-fact-1"));
    fireEvent.click(screen.getByTestId("lite-confirm-undo-fact-1"));
    await waitFor(() => {
      expect(apiMock.calls.some((call) => call.path.includes("/facts/fact-1") && call.init?.method === "DELETE")).toBe(true);
    });
  });

  it("跳章按钮回调宿主打开对应章节", async () => {
    const openChapter = vi.fn();
    apiMock.fetchJsonImpl = () => Promise.resolve(okCheck([
      makeIssue({ fingerprint: "fp-1", chapter: 7, title: "第七章的问题" }),
    ]));
    render(<LiteHealthAndFactsPanel bookId="book-1" currentChapter={5} onOpenChapter={openChapter} />);

    fireEvent.click(await screen.findByTestId("continuity-jump-fp-1"));
    expect(openChapter).toHaveBeenCalledWith(7);
  });
});
