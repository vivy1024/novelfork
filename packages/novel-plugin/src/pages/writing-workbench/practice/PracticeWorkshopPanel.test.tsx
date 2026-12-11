import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchWritingProgress } from "../writing-progress-event";
import {
  buildPromptRequestMessage,
  buildReviewRequestMessage,
  practiceDraftStorageKey,
  PracticeWorkshopPanel,
  practiceStageLabel,
} from "./PracticeWorkshopPanel";

// jsdom 的 localStorage 是缺方法的最小实现，用 Map 替身（与 chapter-annotations 测试同款）。
const store = new Map<string, string>();

beforeEach(() => {
  store.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() { return store.size; },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// ─── 纯函数 ─────────────────────────────────────────────────────────────────

describe("练笔面板纯函数", () => {
  it("草稿键一书一会话一格", () => {
    expect(practiceDraftStorageKey("book-a", "p-1")).toBe("novelfork-practice-draft:book-a:p-1");
    expect(practiceDraftStorageKey("book-a", "p-1")).not.toBe(practiceDraftStorageKey("book-a", "p-2"));
  });

  it("阶段徽标递进", () => {
    expect(practiceStageLabel({ hasDraft1: false, hasReview: false, hasDraft2: false })).toBe("等初稿");
    expect(practiceStageLabel({ hasDraft1: true, hasReview: false, hasDraft2: false })).toBe("等看稿");
    expect(practiceStageLabel({ hasDraft1: true, hasReview: true, hasDraft2: false })).toBe("等第二稿");
    expect(practiceStageLabel({ hasDraft1: true, hasReview: true, hasDraft2: true })).toBe("已交第二稿");
  });

  it("看稿请求带会话编号与全文且禁止改写", () => {
    const message = buildReviewRequestMessage("p-20260101t000000-ab12", "正文一二三");
    expect(message).toContain("p-20260101t000000-ab12");
    expect(message).toContain("practice_draft");
    expect(message).toContain("practice_review");
    expect(message).toContain("不要替我改写");
    expect(message).toContain("正文一二三");
  });

  it("出题请求空主题不带 topic", () => {
    expect(buildPromptRequestMessage("")).toContain("practice_open");
    expect(buildPromptRequestMessage("")).not.toContain("topic 是");
    expect(buildPromptRequestMessage("雪夜")).toContain("「雪夜」");
  });
});

// ─── 渲染交互 ───────────────────────────────────────────────────────────────

function summaryFixture() {
  return [
    {
      id: "p-20260101t100000-aaa111",
      createdAt: "2026-01-01T10:00:00.000Z",
      updatedAt: "2026-01-01T10:00:00.000Z",
      technique: "开篇钩子",
      prompt: "写一个开篇……",
      hasDraft1: true,
      hasReview: true,
      hasDraft2: false,
    },
  ];
}

function detailFixture() {
  return {
    session: {
      id: "p-20260101t100000-aaa111",
      createdAt: "2026-01-01T10:00:00.000Z",
      updatedAt: "2026-01-01T10:05:00.000Z",
      prompt: {
        id: "seed-opening-hook",
        prompt: "写一个开篇：主角正在做一件很平常的事。",
        technique: "开篇钩子",
        constraints: "300–600 字",
      },
      draft1: "初稿的内容",
      draft2: "第二稿的内容",
      review: {
        editorView: {
          verdict: "开头三行没有事，读者大概率划走。",
          points: ["第一段四句天气。"],
          followUp: "最想让人担心什么？",
        },
        authorView: {
          verdict: "细节换人名也成立。",
          points: ["「他很紧张」是结论。"],
          followUp: "独有的小动作是什么？",
        },
        oneThingToChange: "把第一段天气删掉一半。",
      },
      drafts: { draft1: "初稿的内容", draft2: "第二稿的内容", oneThingToChange: "把第一段天气删掉一半。" },
    },
  };
}

function makeFetch(overrides?: Partial<Record<"sessions" | "detail" | "open", unknown>>) {
  return vi.fn(async (path: string, init?: RequestInit) => {
    if (path.includes("/practice/sessions") && init?.method === "POST") {
      return overrides?.open ?? { sessionId: "p-new" };
    }
    if (path.includes("/practice/sessions/")) {
      return overrides?.detail ?? detailFixture();
    }
    if (path.includes("/practice/sessions")) {
      return { sessions: overrides?.sessions ?? summaryFixture() };
    }
    throw new Error(`unexpected path ${path}`);
  }) as unknown as (path: string, init?: RequestInit) => Promise<unknown>;
}

describe("练笔工坊面板", () => {
  it("历史列表渲染并选中后展示题目卡与两视角看稿", async () => {
    render(<PracticeWorkshopPanel bookId="book-a" fetchJson={makeFetch()} />);
    await waitFor(() => expect(screen.getByTestId("practice-session-p-20260101t100000-aaa111")).toBeTruthy());

    fireEvent.click(screen.getByTestId("practice-session-p-20260101t100000-aaa111"));
    await waitFor(() => expect(screen.getByTestId("practice-prompt-card")).toBeTruthy());

    expect(screen.getByTestId("practice-prompt-card").textContent).toContain("开篇钩子");
    expect(screen.getByTestId("practice-review")).toBeTruthy();
    expect(screen.getByTestId("review-editor-view").textContent).toContain("划走");
    expect(screen.getByTestId("review-editor-view").textContent).toContain("责编视角");
    expect(screen.getByTestId("review-author-view").textContent).toContain("换人名也成立");
    // 「下一稿只改这一件事」醒目落点
    const oneThing = screen.getByTestId("practice-one-thing");
    expect(oneThing.textContent).toContain("下一稿只改这一件事");
    expect(oneThing.textContent).toContain("把第一段天气删掉一半");
  });

  it("前后稿对照可展开收起", async () => {
    render(<PracticeWorkshopPanel bookId="book-a" fetchJson={makeFetch()} />);
    await waitFor(() => expect(screen.getByTestId("practice-session-p-20260101t100000-aaa111")).toBeTruthy());
    fireEvent.click(screen.getByTestId("practice-session-p-20260101t100000-aaa111"));
    await waitFor(() => expect(screen.getByTestId("practice-compare-toggle")).toBeTruthy());

    expect(screen.queryByTestId("practice-compare")).toBeNull();
    fireEvent.click(screen.getByTestId("practice-compare-toggle"));
    const compare = screen.getByTestId("practice-compare");
    expect(compare.textContent).toContain("初稿的内容");
    expect(compare.textContent).toContain("第二稿的内容");
    fireEvent.click(screen.getByTestId("practice-compare-toggle"));
    expect(screen.queryByTestId("practice-compare")).toBeNull();
  });

  it("出一道题调用 POST 并选中新会话", async () => {
    const fetchJson = makeFetch();
    render(<PracticeWorkshopPanel bookId="book-a" fetchJson={fetchJson} />);
    await waitFor(() => expect(screen.getByTestId("practice-open-prompt")).toBeTruthy());
    fireEvent.click(screen.getByTestId("practice-open-prompt"));
    await waitFor(() => {
      const calls = (fetchJson as unknown as ReturnType<typeof vi.fn>).mock.calls;
      expect(calls.some(([path, init]) => String(path).includes("/practice/sessions") && (init as RequestInit)?.method === "POST")).toBe(true);
    });
  });

  it("未落盘稿子输入后写入 localStorage 自动保存", async () => {
    const noDraftDetail = {
      session: {
        ...detailFixture().session,
        draft1: undefined,
        draft2: undefined,
        review: undefined,
        drafts: { draft1: null, draft2: null, oneThingToChange: null },
      },
    };
    render(<PracticeWorkshopPanel bookId="book-a" fetchJson={makeFetch({ detail: noDraftDetail })} />);
    await waitFor(() => expect(screen.getByTestId("practice-session-p-20260101t100000-aaa111")).toBeTruthy());
    fireEvent.click(screen.getByTestId("practice-session-p-20260101t100000-aaa111"));
    await waitFor(() => expect(screen.getByTestId("practice-draft-editor")).toBeTruthy());

    fireEvent.change(screen.getByTestId("practice-draft-editor"), { target: { value: "雪下了半夜。" } });
    await waitFor(() => {
      expect(window.localStorage.getItem(practiceDraftStorageKey("book-a", "p-20260101t100000-aaa111"))).toBe("雪下了半夜。");
    }, { timeout: 2000 });
    expect(screen.getByTestId("practice-char-count").textContent).toContain("6 字");
  });

  it("交给 AI 看稿把带会话编号的请求发给叙述者", async () => {
    const noDraftDetail = {
      session: {
        ...detailFixture().session,
        draft1: undefined,
        draft2: undefined,
        review: undefined,
        drafts: { draft1: null, draft2: null, oneThingToChange: null },
      },
    };
    const sent: string[] = [];
    render(
      <PracticeWorkshopPanel
        bookId="book-a"
        fetchJson={makeFetch({ detail: noDraftDetail })}
        onSendToNarrator={(message) => { sent.push(message); }}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("practice-session-p-20260101t100000-aaa111")).toBeTruthy());
    fireEvent.click(screen.getByTestId("practice-session-p-20260101t100000-aaa111"));
    await waitFor(() => expect(screen.getByTestId("practice-draft-editor")).toBeTruthy());

    fireEvent.change(screen.getByTestId("practice-draft-editor"), { target: { value: "练笔正文" } });
    const button = screen.getByTestId("practice-send-review") as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toContain("p-20260101t100000-aaa111");
    expect(sent[0]).toContain("练笔正文");
    expect(sent[0]).toContain("不要替我改写");
  });

  it("叙述者完成看稿后自动刷新，第二稿切走即存，并由同一入口交回", async () => {
    const id = summaryFixture()[0]!.id;
    let reviewed = false;
    const baseDetail = detailFixture().session;
    const fetchJson = vi.fn(async (path: string) => path.endsWith("/practice/sessions")
      ? { sessions: summaryFixture() }
      : { session: { ...baseDetail, draft2: undefined, review: reviewed ? baseDetail.review : undefined } });
    const onSendToNarrator = vi.fn();
    const mount = () => render(<PracticeWorkshopPanel bookId="book-a" fetchJson={fetchJson} onSendToNarrator={onSendToNarrator} />);
    const select = async () => fireEvent.click(await screen.findByTestId(`practice-session-${id}`));
    mount();
    await select();
    expect((await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "练笔稿" })).disabled).toBe(true);
    reviewed = true;
    dispatchWritingProgress({ reason: "fixture", bookId: "book-a", scopes: ["dissect"] });
    await screen.findByText("第二稿草稿");
    const revised = "第二稿只改开头的天气。";
    fireEvent.change(screen.getByRole("textbox", { name: "练笔稿" }), { target: { value: revised } });
    cleanup();
    mount();
    await select();
    const editor = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "练笔稿" });
    await waitFor(() => expect(editor.value).toBe(revised));
    fireEvent.click(screen.getByRole("button", { name: "交给 AI 看稿" }));
    expect(onSendToNarrator).toHaveBeenCalledWith(expect.stringContaining(revised));
  });

  it("等待首轮看稿期间，已落盘的第一稿不可修改或重复提交", async () => {
    const onlyDraft1 = {
      session: {
        ...detailFixture().session,
        draft2: undefined,
        review: undefined,
        drafts: { draft1: "初稿的内容", draft2: null, oneThingToChange: null },
      },
    };
    const sent: string[] = [];
    render(
      <PracticeWorkshopPanel
        bookId="book-a"
        fetchJson={makeFetch({ detail: onlyDraft1 })}
        onSendToNarrator={(message) => { sent.push(message); }}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("practice-session-p-20260101t100000-aaa111")).toBeTruthy());
    fireEvent.click(screen.getByTestId("practice-session-p-20260101t100000-aaa111"));
    await waitFor(() => expect((screen.getByTestId("practice-send-review") as HTMLButtonElement).disabled).toBe(true));
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "练笔稿" }).disabled).toBe(true);
  });

  it("词库导出区有格式选择与导出按钮", async () => {
    render(<PracticeWorkshopPanel bookId="book-a" fetchJson={makeFetch()} />);
    await waitFor(() => expect(screen.getByTestId("ime-format-select")).toBeTruthy());
    expect(screen.getByTestId("ime-export-button")).toBeTruthy();
    fireEvent.change(screen.getByTestId("ime-format-select"), { target: { value: "rime" } });
    expect((screen.getByTestId("ime-format-select") as HTMLSelectElement).value).toBe("rime");
  });
});
