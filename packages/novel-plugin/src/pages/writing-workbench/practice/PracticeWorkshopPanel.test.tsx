import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchWritingProgress } from "../writing-progress-event";
import { B4InlinePracticeSandbox } from "../B4InlinePracticeSandbox";
import {
  buildReviewRequestMessage,
  practiceDraftStorageKey,
  PracticeWorkshopPanel,
  type PracticeSessionDetail,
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
    expect(message).toContain("practiceReview");
    expect(message).toContain("practiceSessionId");
    expect(message).not.toContain("sessionId");
    expect(message).toContain("不要替我改写");
    expect(message).toContain("正文一二三");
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

describe("个人练笔", () => {
  const sessionsPath = "/api/novelfork/study/practice/sessions";
  const { id, createdAt, updatedAt, prompt, review } = detailFixture().session;
  const sessionPath = `${sessionsPath}/${id}`;
  const blank = { id, createdAt, updatedAt, prompt };
  const select = async () => {
    fireEvent.click(await screen.findByTestId(`practice-session-${id}`));
    return screen.findByRole<HTMLTextAreaElement>("textbox", { name: "练笔稿" });
  };

  it("个人、同名书籍与不同身份互不串稿，删除只清当前身份的两稿", async () => {
    const fetchJson = vi.fn(makeFetch({ detail: { session: blank } }));
    const panel = (scope: string) => <PracticeWorkshopPanel bookId={scope} personalScopeId={scope} fetchJson={fetchJson} />;
    const bookKey = practiceDraftStorageKey("a", id);
    const aKey = practiceDraftStorageKey("a", id, "a");
    const bKey = practiceDraftStorageKey("b", id, "b");
    store.set(bookKey, "书中的稿子");
    const { rerender } = render(panel("a"));
    expect(screen.queryByTestId("ime-format-select")).toBeNull();
    expect(screen.queryByTestId("ime-export-button")).toBeNull();
    const first = await select();
    expect(first.value).toBe("");
    fireEvent.change(first, { target: { value: "甲的初稿" } });
    store.set(`${aKey}:draft2`, "甲的第二稿");
    rerender(panel("b"));
    expect(screen.queryByRole("textbox")).toBeNull();
    const second = await select();
    expect(second.value).toBe("");
    fireEvent.change(second, { target: { value: "乙的初稿" } });
    rerender(panel("a"));
    expect((await select()).value).toBe("甲的初稿");
    fireEvent.click(screen.getByTestId(`practice-delete-${id}`));
    await waitFor(() => expect(store.has(aKey)).toBe(false));
    expect(store.has(`${aKey}:draft2`)).toBe(false);
    expect(store.get(bKey)).toBe("乙的初稿");
    expect(store.get(bookKey)).toBe("书中的稿子");
    expect(fetchJson).toHaveBeenCalledWith(sessionPath, { method: "DELETE" });
    expect(fetchJson.mock.calls.every(([path]) => path.startsWith(sessionsPath))).toBe(true);
  });

  it("开题、单独交初稿、用已交稿请求看稿、交第二稿并对照，均不调用本书叙述者", async () => {
    const session: PracticeSessionDetail = { ...blank };
    const fetchJson = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === sessionsPath) return init?.method === "POST" ? { sessionId: id } : { sessions: summaryFixture() };
      if (path === sessionPath) return { session: { ...session } };
      if (path === `${sessionPath}/drafts`) session.draft1 = "第一稿";
      if (path === `${sessionPath}/feedback`) {
        if (session.review) {
          session.draft2 = "第二稿";
          session.drafts = { draft1: "第一稿", draft2: "第二稿", oneThingToChange: review.oneThingToChange };
          session.reviewRound = 2;
        } else session.reviewRound = 1;
        session.review = review;
      }
      return {};
    });
    const onSendToNarrator = vi.fn();
    render(<PracticeWorkshopPanel bookId="a" personalScopeId="a" fetchJson={fetchJson} onSendToNarrator={onSendToNarrator} />);
    fireEvent.click(screen.getByTestId("practice-open-prompt"));
    const editor = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "练笔稿" });
    fireEvent.change(editor, { target: { value: "第一稿" } });
    fireEvent.click(screen.getByTestId("practice-submit-draft"));
    await waitFor(() => expect(editor.disabled).toBe(true));
    expect(fetchJson).not.toHaveBeenCalledWith(`${sessionPath}/feedback`, expect.anything());
    fireEvent.click(screen.getByTestId("practice-send-review"));
    await screen.findByText("初稿看稿意见");
    expect(editor.disabled).toBe(false);
    expect(screen.getByTestId<HTMLButtonElement>("practice-submit-draft").disabled).toBe(true);
    expect(screen.getByTestId<HTMLButtonElement>("practice-send-review").disabled).toBe(true);
    fireEvent.change(editor, { target: { value: "第二稿" } });
    expect(store.get(`${practiceDraftStorageKey("a", id, "a")}:draft2`)).toBe("第二稿");
    fireEvent.click(screen.getByTestId("practice-send-review"));
    await screen.findByText("第二稿看稿意见");
    expect(screen.queryByTestId("practice-send-review")).toBeNull();
    fireEvent.click(screen.getByTestId("practice-compare-toggle"));
    expect(screen.getByTestId("practice-compare").textContent).toContain("第一稿");
    expect(screen.getByTestId("practice-compare").textContent).toContain("第二稿");
    expect(onSendToNarrator).not.toHaveBeenCalled();
    const posts = fetchJson.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts.map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual([
      [sessionsPath, {}],
      [`${sessionPath}/drafts`, { draft: "第一稿" }],
      [`${sessionPath}/feedback`, { draft: "第一稿" }],
      [`${sessionPath}/feedback`, { draft: "第二稿" }],
    ]);
  });

  it("交稿失败保留可编辑草稿，看稿中途失败可直接重试已保存的原稿", async () => {
    const session: PracticeSessionDetail = { ...blank };
    const fetchJson = vi.fn(async (path: string) => {
      if (path === sessionsPath) return { sessions: summaryFixture() };
      if (path === sessionPath) return { session: { ...session } };
      if (path.endsWith("/drafts")) throw new Error("提交失败");
      if (!session.draft1) {
        session.draft1 = "未丢失的稿子";
        throw new Error("暂时无法看稿，请重试");
      }
      session.review = review;
      return {};
    });
    render(<PracticeWorkshopPanel bookId="a" personalScopeId="a" fetchJson={fetchJson} />);
    const editor = await select();
    fireEvent.change(editor, { target: { value: "未丢失的稿子" } });
    fireEvent.click(screen.getByTestId("practice-submit-draft"));
    await screen.findByText("提交失败");
    expect(editor.value).toBe("未丢失的稿子");
    expect(editor.disabled).toBe(false);
    fireEvent.click(screen.getByTestId("practice-send-review"));
    await screen.findByText("暂时无法看稿，请重试");
    expect(editor.disabled).toBe(true);
    expect(store.get(practiceDraftStorageKey("a", id, "a"))).toBe("未丢失的稿子");
    fireEvent.click(screen.getByTestId("practice-send-review"));
    await screen.findByText("第二稿草稿");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(fetchJson.mock.calls.filter(([url]) => url === `${sessionPath}/feedback`)).toHaveLength(2);
  });
});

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

  it.each(["工坊", "沙盒"])("%s：单书交稿跟踪到同书同题看稿落盘；失败保留错误，重试不再交稿", async (source) => {
    const bookId = `book-${source}`;
    const id = summaryFixture()[0]!.id;
    const sample = detailFixture().session;
    const session: PracticeSessionDetail = { ...sample, draft1: undefined, draft2: undefined, review: undefined, drafts: undefined };
    const fetchJson = vi.fn(async (path: string) => {
      if (path.endsWith("/practice/sessions")) return { sessions: summaryFixture() };
      if (path.endsWith("/practice/prompts")) return { seeds: [] };
      return { session: { ...session } };
    });
    const onSendToNarrator = vi.fn();
    const props = { bookId, fetchJson, onSendToNarrator };
    const workshop = source === "工坊";
    if (workshop) {
      render(<PracticeWorkshopPanel {...props} />);
      fireEvent.click(await screen.findByTestId(`practice-session-${id}`));
    } else {
      render(<B4InlinePracticeSandbox {...props} referenceBookTitle="参考书" referenceBookKind="novel" />);
      await screen.findByText(sample.prompt.prompt);
    }
    const editor = await screen.findByTestId(workshop ? "practice-draft-editor" : "b4-practice-textarea");
    const button = screen.getByTestId<HTMLButtonElement>(workshop ? "practice-send-review" : "b4-send-review-btn");
    fireEvent.change(editor, { target: { value: "自己的初稿" } });
    fireEvent.click(button);
    await waitFor(() => expect(onSendToNarrator).toHaveBeenCalledTimes(1));
    const emit = (action: "practice_draft" | "practice_review", error?: string, book = bookId, target = id) =>
      dispatchWritingProgress({ bookId: book, reason: "narrator-tool:book.import", scopes: ["practice"], practice: { action, practiceSessionId: target, error } });
    emit("practice_review", "别的书", "other");
    emit("practice_review", "别的题", bookId, "other");
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(onSendToNarrator).toHaveBeenCalledTimes(1);
    session.draft1 = "自己的初稿";
    emit("practice_draft");
    await waitFor(() => expect(button.disabled).toBe(true));
    emit("practice_review", "需要补一个追问");
    expect(await screen.findByText("需要补一个追问")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "重试看稿" }));
    expect(onSendToNarrator).toHaveBeenCalledTimes(2);
    expect(onSendToNarrator.mock.calls[1]![0]).not.toContain("practice_draft");
    expect(onSendToNarrator.mock.calls[1]![0]).toContain("practiceReview");
    session.review = sample.review;
    session.reviewRound = 1;
    emit("practice_review");
    await screen.findByText(sample.review.oneThingToChange);
    expect(screen.queryByText("需要补一个追问")).toBeNull();
    fireEvent.change(editor, { target: { value: "我的第二稿" } });
    fireEvent.click(button);
    await waitFor(() => expect(onSendToNarrator).toHaveBeenCalledTimes(3));
    session.draft2 = "我的第二稿";
    emit("practice_draft");
    expect(button.disabled).toBe(true);
    session.review = { ...sample.review, oneThingToChange: "第二稿反馈" };
    session.reviewRound = 2;
    emit("practice_review");
    await screen.findByText("第二稿反馈");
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

  it("支持展开定向选题面板并按技法或自定义题眼生成新练笔", async () => {
    const customFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/practice/prompts")) {
        return {
          seeds: [
            { id: "s1", technique: "潜台词", prompt: "两人喝茶，谁也不提桌底下的刀。" },
            { id: "s2", technique: "感官锚点", prompt: "用三种触觉写出角色刚撒了谎。" },
          ],
          count: 2,
        };
      }
      return makeFetch()(url, init);
    });
    render(<PracticeWorkshopPanel bookId="book-a" fetchJson={customFetch as never} />);
    await waitFor(() => expect(screen.getByTestId("practice-custom-open-toggle")).toBeTruthy());

    fireEvent.click(screen.getByTestId("practice-custom-open-toggle"));
    expect(await screen.findByTestId("practice-custom-box")).toBeTruthy();
    expect(await screen.findByRole("option", { name: "潜台词" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText("专项技法选择"), { target: { value: "潜台词" } });
    fireEvent.change(screen.getByLabelText("练笔自定义情境"), { target: { value: "雨夜客栈对峙" } });
    fireEvent.click(screen.getByRole("button", { name: "按此条件开题" }));

    await waitFor(() => {
      const postCall = customFetch.mock.calls.find(([u, i]) => u.endsWith("/practice/sessions") && i?.method === "POST");
      expect(postCall).toBeTruthy();
      expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({
        techniqueHint: "潜台词",
        topic: "雨夜客栈对峙",
      });
    });
  });

  it("个人练笔支持选择拆书库参考书、展示真实 bookDerivedSeeds 并以 seedId 开题；无题源时诚实说明并提供返回拆书入口", async () => {
    const onBackToDissect = vi.fn();
    const customFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/dissect-library/tree")) {
        return {
          tree: {
            children: [
              {
                title: "小说",
                children: [
                  { title: "雾港夜航录", kind: "directory", meta: { category: "悬疑" } },
                  { title: "空短篇", kind: "directory", meta: { category: "随笔" } },
                ],
              },
            ],
          },
        };
      }
      if (url.includes("/practice/prompts?")) {
        const parsed = new URL(url, "http://x");
        const ref = parsed.searchParams.get("referenceBookTitle") ?? "";
        const refKind = parsed.searchParams.get("referenceBookKind") ?? undefined;
        return {
          seeds: [{ id: "gen-1", technique: "通用潜台词", prompt: "通用题" }],
          count: 1,
          bookDerivedSeeds:
            ref === "雾港夜航录"
              ? [
                  {
                    id: "book-derived-hook-01",
                    referenceBookTitle: "雾港夜航录",
                    referenceBookKind: (refKind as "novel" | "knowledge" | undefined) ?? "novel",
                    technique: "章末留扣",
                    prompt: "练习「章节结构 · 第2章 · 章末钩子候选 2 处」：用最后一个动作暴露新麻烦。",
                    constraints: "300–500 字；结尾不出现问句。",
                    source: "章节结构 · 第2章 · 章末钩子候选 2 处",
                    ordinal: 2,
                  },
                ]
              : [],
        };
      }
      if (url.endsWith("/practice/sessions") && init?.method === "POST") {
        return { sessionId: "p-20260101t100000-aaa111" };
      }
      return makeFetch()(url, init);
    });

    render(
      <PracticeWorkshopPanel
        bookId="scope-1"
        personalScopeId="scope-1"
        initialReferenceBookTitle="雾港夜航录"
        initialReferenceBookKind="novel"
        onOpenReferenceBookInDissect={onBackToDissect}
        fetchJson={customFetch as never}
      />,
    );

    expect(await screen.findByTestId("practice-derived-seed-book-derived-hook-01")).toBeTruthy();
    expect(screen.getByText(/来源：章节结构 · 第2章 · 章末钩子候选 2 处/)).toBeTruthy();
    expect(
      customFetch.mock.calls.some(([u]) =>
        u.includes("/practice/prompts?referenceBookTitle=%E9%9B%BE%E6%B8%AF%E5%A4%9C%E8%88%AA%E5%BD%95&referenceBookKind=novel"),
      ),
    ).toBe(true);

    // 切换到无派生题的《空短篇》（novel:空短篇）：绝不静默回退到通用题，而是给出说明与带书种的返回拆书入口
    fireEvent.change(screen.getByTestId("practice-stage-ref-book-select"), { target: { value: "novel:空短篇" } });
    expect(await screen.findByTestId("practice-book-seeds-empty")).toBeTruthy();
    fireEvent.click(screen.getByTestId("practice-back-to-dissect-btn"));
    expect(onBackToDissect).toHaveBeenCalledWith("空短篇", "novel");

    // 切回《雾港夜航录》并点选该题，校验 POST /practice/sessions 同时提交 referenceBookTitle + referenceBookKind + seedId
    fireEvent.change(screen.getByTestId("practice-stage-ref-book-select"), { target: { value: "novel:雾港夜航录" } });
    fireEvent.click(await screen.findByTestId("practice-start-seed-book-derived-hook-01"));

    await waitFor(() => {
      const postCall = customFetch.mock.calls.find(([u, i]) => u.endsWith("/practice/sessions") && i?.method === "POST");
      expect(postCall).toBeTruthy();
      expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({
        referenceBookTitle: "雾港夜航录",
        referenceBookKind: "novel",
        seedId: "book-derived-hook-01",
      });
    });
  });

  it("同名小说与知识书按书名+书种独立取题、筛选、刷新恢复、删除后选与回跳；无书种歧义保留 409 且旧无书种记录绝不猜测归属", async () => {
    const onBackToDissect = vi.fn();
    let sessionsList = [
      {
        id: "p-20261214t090000-know01",
        createdAt: "2026-12-14T09:00:00.000Z",
        updatedAt: "2026-12-14T09:00:00.000Z",
        technique: "信息差",
        prompt: "知识书《山海》派生练习",
        hasDraft1: true,
        hasReview: false,
        hasDraft2: false,
        referenceBookTitle: "山海",
        referenceBookKind: "knowledge" as const,
      },
      {
        id: "p-20261214t080000-nov001",
        createdAt: "2026-12-14T08:00:00.000Z",
        updatedAt: "2026-12-14T08:00:00.000Z",
        technique: "对白推进",
        prompt: "小说《山海》派生练习",
        hasDraft1: true,
        hasReview: false,
        hasDraft2: false,
        referenceBookTitle: "山海",
        referenceBookKind: "novel" as const,
      },
      {
        id: "p-20261201t080000-legacy",
        createdAt: "2026-12-01T08:00:00.000Z",
        updatedAt: "2026-12-01T08:00:00.000Z",
        technique: "章末留扣",
        prompt: "旧版未记录书种的《山海》练习",
        hasDraft1: true,
        hasReview: false,
        hasDraft2: false,
        referenceBookTitle: "山海",
      },
    ];

    const detailMap: Record<string, PracticeSessionDetail> = {
      "p-20261214t090000-know01": {
        id: "p-20261214t090000-know01",
        createdAt: "2026-12-14T09:00:00.000Z",
        updatedAt: "2026-12-14T09:00:00.000Z",
        prompt: {
          id: "book-know-gap",
          technique: "信息差",
          prompt: "知识书《山海》信息差训练",
          constraints: "300–500 字",
          referenceBookTitle: "山海",
          referenceBookKind: "knowledge",
        },
        draft1: "知识书练笔初稿",
      },
      "p-20261214t080000-nov001": {
        id: "p-20261214t080000-nov001",
        createdAt: "2026-12-14T08:00:00.000Z",
        updatedAt: "2026-12-14T08:00:00.000Z",
        prompt: {
          id: "book-nov-dlg",
          technique: "对白推进",
          prompt: "小说《山海》对白训练",
          constraints: "300–500 字",
          referenceBookTitle: "山海",
          referenceBookKind: "novel",
        },
        draft1: "小说练笔初稿",
      },
      "p-20261201t080000-legacy": {
        id: "p-20261201t080000-legacy",
        createdAt: "2026-12-01T08:00:00.000Z",
        updatedAt: "2026-12-01T08:00:00.000Z",
        prompt: {
          id: "book-old-hook",
          technique: "章末留扣",
          prompt: "旧版未存书种训练",
          constraints: "300–500 字",
          referenceBookTitle: "山海",
        },
        draft1: "旧版初稿",
      },
    };

    const customFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/dissect-library/tree")) {
        return {
          tree: {
            children: [
              { title: "小说", children: [{ title: "山海", kind: "directory", meta: { category: "奇幻" } }] },
              { title: "知识书", children: [{ title: "山海", kind: "directory", meta: { category: "叙事理论" } }] },
            ],
          },
        };
      }
      if (url.includes("/practice/prompts?")) {
        const parsed = new URL(url, "http://x");
        const title = parsed.searchParams.get("referenceBookTitle");
        const kind = parsed.searchParams.get("referenceBookKind");
        if (title === "山海" && !kind) {
          throw new Error("个人库中有同名小说和知识书，无法确定题源。请指定书种后重新选题。");
        }
        return {
          seeds: [],
          count: 0,
          bookDerivedSeeds: [
            {
              id: kind === "knowledge" ? "book-know-seed" : "book-nov-seed",
              referenceBookTitle: "山海",
              referenceBookKind: kind,
              technique: kind === "knowledge" ? "信息差" : "对白推进",
              prompt: kind === "knowledge" ? "知识书派生题面" : "小说派生题面",
              constraints: "300–500 字",
              source: kind === "knowledge" ? "方法论清单 · 第1节" : "技法库 · 第1章",
            },
          ],
        };
      }
      if (url.endsWith("/practice/sessions") && init?.method === "POST") {
        return { sessionId: "p-20261214t090000-know01" };
      }
      if (url.includes("/practice/sessions/") && init?.method === "DELETE") {
        const delId = decodeURIComponent(url.split("/practice/sessions/")[1]!);
        sessionsList = sessionsList.filter((s) => s.id !== delId);
        return { deleted: true };
      }
      if (url.includes("/practice/sessions/")) {
        const sid = decodeURIComponent(url.split("/practice/sessions/")[1]!);
        return { session: detailMap[sid] };
      }
      if (url.endsWith("/practice/sessions")) {
        return { sessions: sessionsList };
      }
      return {};
    });

    // 1. 未传 initialReferenceBookKind 时绝不猜测书种，保留后端 409 歧义保护
    const mount1 = render(
      <PracticeWorkshopPanel
        bookId="scope-dup"
        personalScopeId="scope-dup"
        initialReferenceBookTitle="山海"
        onOpenReferenceBookInDissect={onBackToDissect}
        fetchJson={customFetch as never}
      />,
    );
    const errBox = await screen.findByTestId("practice-book-seeds-error");
    expect(errBox.textContent).toContain("个人库中有同名小说和知识书，无法确定题源");

    // 2. 显式选择「知识书《山海》」，精确发送 referenceBookTitle + referenceBookKind=knowledge 并开题
    fireEvent.change(screen.getByTestId("practice-stage-ref-book-select"), { target: { value: "knowledge:山海" } });
    expect(await screen.findByTestId("practice-derived-seed-book-know-seed")).toBeTruthy();
    fireEvent.click(screen.getByTestId("practice-start-seed-book-know-seed"));

    await waitFor(() => {
      const postCall = customFetch.mock.calls.find(([u, i]) => u.endsWith("/practice/sessions") && i?.method === "POST");
      expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({
        referenceBookTitle: "山海",
        referenceBookKind: "knowledge",
        seedId: "book-know-seed",
      });
    });

    // 3. 回跳参考书携带精确书种 ("山海", "knowledge")
    fireEvent.click(await screen.findByTestId("practice-prompt-return-book-btn"));
    expect(onBackToDissect).toHaveBeenLastCalledWith("山海", "knowledge");

    // 4. 历史筛选按「书名+书种」严格区分：筛选 knowledge:山海 时绝不混入 novel:山海 或旧无书种记录
    const filterSelect = screen.getByTestId("practice-history-filter");
    fireEvent.change(filterSelect, { target: { value: "knowledge:山海" } });
    expect(screen.queryByTestId("practice-session-p-20261214t090000-know01")).toBeTruthy();
    expect(screen.queryByTestId("practice-session-p-20261214t080000-nov001")).toBeNull();
    expect(screen.queryByTestId("practice-session-p-20261201t080000-legacy")).toBeNull();

    // 5. 模拟刷新（卸载重挂载且不带 initialReferenceBookTitle），自动恢复知识书《山海》会话与筛选状态
    mount1.unmount();
    render(
      <PracticeWorkshopPanel
        bookId="scope-dup"
        personalScopeId="scope-dup"
        onOpenReferenceBookInDissect={onBackToDissect}
        fetchJson={customFetch as never}
      />,
    );
    expect(await screen.findByText("知识书《山海》信息差训练")).toBeTruthy();

    // 6. 删除知识书《山海》会话后，在 knowledge:山海 筛选下不会串选到小说《山海》或无书种旧记录
    fireEvent.click(screen.getByTestId("practice-delete-p-20261214t090000-know01"));
    await waitFor(() => expect(screen.queryByText("知识书《山海》信息差训练")).toBeNull());
    expect(screen.queryByText("小说《山海》对白训练")).toBeNull();

    // 7. 切到「旧记录（未标书种）」打开旧会话：明确提示未保存书种，不渲染猜测性的回跳按钮
    fireEvent.change(screen.getByTestId("practice-history-filter"), { target: { value: "legacy-untyped" } });
    fireEvent.click(await screen.findByTestId("practice-session-p-20261201t080000-legacy"));
    expect(await screen.findByTestId("practice-legacy-untyped-note")).toBeTruthy();
    expect(screen.queryByTestId("practice-prompt-return-book-btn")).toBeNull();
  });
});
