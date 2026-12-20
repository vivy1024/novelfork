/**
 * 选区候选面板：叙述者送回候选后，作者对照并决定应用或放弃。
 * 用真实 TipTap 编辑器验证正文变化；坐标是文档坐标（p 内文本从 1 起算）。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { proposeSelectionCandidate } from "../../../handlers/selection-candidate-tools";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ChapterLocationContext, RETURN_TO_MANUSCRIPT_EVENT } from "../ide/chapter-location";
import { ChapterEditor, type SelectionCandidate } from "./ChapterEditor";

// 去掉依赖浏览器布局的缩略图和浮层；正文仍用真实 TipTap。
vi.mock("./EditorMinimap", () => ({ EditorMinimap: () => null }));
vi.mock("@tiptap/react", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tiptap/react")>(),
  BubbleMenu: () => null,
}));

it("原句只在目标章节就绪后高亮，不改正文，不传给并排编辑器", async () => {
  const request = { bookId: "book-1", chapterNumber: 2, quote: "煤铲撞了炉门", consumed: vi.fn() };
  const onContentChange = vi.fn();
  const editor = (chapterNumber: number) => <ChapterEditor bookId="book-1" chapterNumber={chapterNumber} content="煤铲撞了炉门。" onContentChange={onContentChange} />;
  const view = (chapter: number) => <>
    <ChapterLocationContext.Provider value={request}>{editor(chapter)}</ChapterLocationContext.Provider>
    {editor(2)}
  </>;
  const { container, rerender } = render(view(1));
  expect(request.consumed).not.toHaveBeenCalled();
  rerender(view(2));
  expect(await screen.findByDisplayValue(request.quote)).toBeTruthy();
  const [primary, secondary] = container.querySelectorAll(".ProseMirror");
  await waitFor(() => expect([...primary!.querySelectorAll(".search-highlight-current")].map(span => span.textContent).join("")).toBe(request.quote));
  expect(secondary!.querySelector(".search-highlight-current")).toBeNull();
  expect(request.consumed).toHaveBeenCalledTimes(1);
  expect(onContentChange).not.toHaveBeenCalled();
});

it("原句已修改或有歧义时提示未能精确定位，不乱选第一处，回到稿纸恢复原选区与滚动位置", async () => {
  const onContentChange = vi.fn();
  const missingReq = { bookId: "book-1", chapterNumber: 1, quote: "早已被删改的原句", seq: 1, consumed: vi.fn() };
  const ambiguousReq = { bookId: "book-1", chapterNumber: 1, quote: "断桥残雪", seq: 2, consumed: vi.fn() };

  const renderWithReq = (req: typeof missingReq | null) => (
    <ChapterLocationContext.Provider value={req}>
      <ChapterEditor
        bookId="book-1"
        chapterNumber={1}
        content={"第一段写断桥残雪。\n\n第二段又写断桥残雪。"}
        onContentChange={onContentChange}
      />
    </ChapterLocationContext.Provider>
  );

  const { container, rerender } = render(renderWithReq(missingReq));
  const noticeMissing = await screen.findByTestId("chapter-locate-notice");
  expect(noticeMissing.getAttribute("data-locate-kind")).toBe("missing");
  expect(container.querySelector(".search-highlight-current")).toBeNull();
  expect(missingReq.consumed).toHaveBeenCalledTimes(1);

  rerender(renderWithReq(ambiguousReq));
  const noticeAmbiguous = await screen.findByTestId("chapter-locate-notice");
  expect(noticeAmbiguous.getAttribute("data-locate-kind")).toBe("ambiguous");
  expect(noticeAmbiguous.textContent).toContain("2 处");
  // 有歧义时绝不自动选中或高亮第一处
  expect(container.querySelector(".search-highlight-current")).toBeNull();
  expect(ambiguousReq.consumed).toHaveBeenCalledTimes(1);

  // 作者显式点「逐处搜索」后才打开搜索栏高亮核对
  fireEvent.click(screen.getByTestId("chapter-locate-open-search"));
  expect(await screen.findByDisplayValue("断桥残雪")).toBeTruthy();

  // 关闭搜索并模拟「回到稿纸」恢复滚动位置
  const scroller = container.querySelector(".chapter-editor-wrapper") as HTMLElement;
  Object.defineProperty(scroller, "scrollTop", { value: 180, writable: true });
  fireEvent.scroll(scroller);
  scroller.scrollTop = 0;
  act(() => {
    window.dispatchEvent(new CustomEvent(RETURN_TO_MANUSCRIPT_EVENT));
  });
  expect(scroller.scrollTop).toBe(180);
  expect(onContentChange).not.toHaveBeenCalled();
});
function candidate(overrides: Partial<SelectionCandidate> = {}): SelectionCandidate {
  return {
    kind: "selection-candidate",
    id: "req-1",
    requestId: "req-1",
    bookId: "book-1",
    chapterNumber: 1,
    from: 3,
    to: 5,
    sourceText: "推开",
    candidateText: "推开又合上",
    action: "rewrite",
    ...overrides,
  };
}

function renderEditor(content: string, overrides: Partial<Parameters<typeof ChapterEditor>[0]> = {}) {
  const onContentChange = vi.fn();
  const onDismiss = vi.fn();
  render(
    <ChapterEditor
      content={content}
      bookId="book-1"
      chapterNumber={1}
      onContentChange={onContentChange}
      selectionCandidate={candidate()}
      onDismissSelectionCandidate={onDismiss}
      {...overrides}
    />,
  );
  return { onContentChange, onDismiss };
}

afterEach(() => cleanup());

describe("选区候选面板", () => {
  it("显示原文与候选，应用后正文被替换并触发内容变化与关闭", () => {
    const { onContentChange, onDismiss } = renderEditor("小明推开药坊的门。");
    expect(screen.getByTestId("selection-candidate-source").textContent).toBe("推开");
    expect(screen.getByTestId("selection-candidate-text").textContent).toBe("推开又合上");

    fireEvent.click(screen.getByTestId("selection-candidate-apply"));

    const last = onContentChange.mock.calls.at(-1)?.[0] as string | undefined;
    expect(last).toContain("小明推开又合上药坊的门。");
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("续写候选插在选区之后，不替换原文", () => {
    const { onContentChange } = renderEditor("小明推开药坊的门。", {
      selectionCandidate: candidate({ action: "continue", candidateText: "一股药香扑面而来。" }),
    });
    fireEvent.click(screen.getByTestId("selection-candidate-apply"));

    const last = onContentChange.mock.calls.at(-1)?.[0] as string | undefined;
    expect(last).toContain("推开一股药香扑面而来。药坊的门。");
  });

  it("放弃：正文不动，只关闭候选", () => {
    const { onContentChange, onDismiss } = renderEditor("小明推开药坊的门。");
    fireEvent.click(screen.getByTestId("selection-candidate-dismiss"));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onContentChange).not.toHaveBeenCalled();
  });

  it("候选章号与编辑器不一致：禁用应用并说明原因", () => {
    const { onContentChange } = renderEditor("小明推开药坊的门。", { chapterNumber: 2 });
    expect(screen.getByTestId("selection-candidate-mismatch").textContent).toContain("第 1 章");
    expect((screen.getByTestId("selection-candidate-apply") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("selection-candidate-apply"));
    expect(onContentChange).not.toHaveBeenCalled();
  });

  it("候选生成后选区原文被改动：应用被拒并提示过期", async () => {
    const { onContentChange, onDismiss } = renderEditor("小明推开药坊的门。");
    const editorEl = screen.getByLabelText("章节正文");
    // 直接改文档，让 from/to 处不再是候选生成时的原文
    await act(async () => {
      editorEl.replaceChildren(Object.assign(document.createElement("p"), { textContent: "小明合上药坊的门。" }));
      fireEvent.input(editorEl);
    });

    fireEvent.click(screen.getByTestId("selection-candidate-apply"));

    expect(screen.getByTestId("selection-candidate-error").textContent).toContain("候选已过期");
    const last = onContentChange.mock.calls.at(-1)?.[0] as string | undefined;
    expect(last).toContain("小明合上药坊的门。");
    expect(last).not.toContain("推开又合上");
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("定位模式（无 from/to）：原文唯一出现时按定位替换", () => {
    const { onContentChange, onDismiss } = renderEditor("小明推开药坊的门。\n\n夜里又下起雨。", {
      selectionCandidate: candidate({ from: undefined, to: undefined, sourceText: "推开药坊的门", candidateText: "合上了药坊的门" }),
    });
    expect(screen.getByTestId("selection-candidate-mode").textContent).toContain("按原文定位");

    fireEvent.click(screen.getByTestId("selection-candidate-apply"));

    const last = onContentChange.mock.calls.at(-1)?.[0] as string | undefined;
    expect(last).toContain("小明合上了药坊的门。");
    expect(last).toContain("夜里又下起雨。");
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  const chapterSource = "开场。\n\n他推开门。\n\n街上传来雨声。\n\n他回头看了一眼。";
  const chapterRevision = "开场。\n\n他掩上门。\n\n街上传来雨声。\n\n他举起灯。";
  const chapterCandidate = candidate({
    id: "annotation-chapter-test",
    requestId: "annotation-chapter-test",
    sourceText: chapterSource,
    candidateText: chapterRevision,
  });

  it("整章候选逐处拍板，保留上下文，一次性把混合结果写入稿纸", () => {
    const { onContentChange, onDismiss } = renderEditor(chapterSource, { selectionCandidate: chapterCandidate });
    expect(screen.getByTestId("selection-candidate-panel").textContent).not.toContain("街上传来雨声");
    expect(screen.getByTestId("selection-candidate-hunk-1").textContent).toContain("− 原稿");
    expect(screen.getByTestId("selection-candidate-hunk-2").textContent).toContain("+ 改稿");
    fireEvent.click(screen.getByTestId("accept-hunk-1"));
    expect(onContentChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("keep-hunk-2"));
    const expected = chapterSource.replace("他推开门。", "他掩上门。");
    expect(onContentChange).toHaveBeenCalledExactlyOnceWith(expected);
    expect(screen.getByLabelText("章节正文").textContent).toContain("他掩上门。");
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("提前应用所选时，未拍板的变更保留原稿", () => {
    const { onContentChange } = renderEditor(chapterSource, { selectionCandidate: chapterCandidate });
    fireEvent.click(screen.getByTestId("accept-hunk-2"));
    fireEvent.click(screen.getByTestId("selection-candidate-apply-selected"));
    expect(onContentChange).toHaveBeenCalledExactlyOnceWith(chapterSource.replace("他回头看了一眼。", "他举起灯。"));
  });

  it("批注改稿复用真实候选工具契约，未改 Markdown 原样保留", async () => {
    const original = "# 夜雨\n\n　　他推开门。\n\n***\n\n　　街上传来雨声。";
    const send = vi.fn();
    const changed = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      const annotations = init?.method === "PUT" ? JSON.parse(String(init.body)).annotations : [{
        id: "door", quote: "推开门", text: "换成掩上门。", kind: "instruction",
        createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z",
      }];
      return Response.json({ revision: "r1", annotations });
    }));
    try {
      const props = { content: original, bookId: "book-1", chapterNumber: 1, onSendToNarrator: send, onContentChange: changed };
      const { rerender } = render(<ChapterEditor {...props} />);
      fireEvent.click(await screen.findByTestId("annotation-fab"));
      const batch = await screen.findByTestId("batch-apply-annotations-btn");
      await act(async () => { fireEvent.click(batch); });
      const message = send.mock.calls[0]?.[0] as string;
      expect(message).toContain("chapter_propose_selection");
      const request = JSON.parse(message.split("\n").at(-1)!);
      expect(request.sourceText).toBe(original);
      const revised = original.replace("推开门", "掩上门");
      const reply = await proposeSelectionCandidate({ ...request, candidateText: revised }, "book-1");
      expect(reply.ok).toBe(true);
      rerender(<ChapterEditor {...props} selectionCandidate={(reply.data as { artifact: SelectionCandidate }).artifact} />);
      fireEvent.click(screen.getByTestId("accept-hunk-1"));
      await waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith(revised));
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it("整章候选过期时不能覆盖作者后改的正文", () => {
    const { onContentChange, onDismiss } = renderEditor(chapterSource.replace("开场。", "刚写好的开头。"), { selectionCandidate: chapterCandidate });
    fireEvent.click(screen.getByTestId("selection-candidate-apply"));
    expect(screen.getByTestId("selection-candidate-error").textContent).toContain("本章正文已变化");
    expect(onContentChange).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("定位模式：原文找不到或出现多次时拒绝应用并说明", () => {
    const { onContentChange } = renderEditor("他推开这扇门。他推开那扇门。", {
      selectionCandidate: candidate({ from: undefined, to: undefined, sourceText: "他推开", candidateText: "他合上" }),
    });
    fireEvent.click(screen.getByTestId("selection-candidate-apply"));
    expect(screen.getByTestId("selection-candidate-error").textContent).toContain("出现多次");

    cleanup();
    const second = renderEditor("正文里没有这句话。", {
      selectionCandidate: candidate({ from: undefined, to: undefined, sourceText: "他推开", candidateText: "他合上" }),
    });
    fireEvent.click(screen.getByTestId("selection-candidate-apply"));
    expect(screen.getByTestId("selection-candidate-error").textContent).toContain("找不到");
    expect(second.onContentChange).not.toHaveBeenCalled();
  });
});
