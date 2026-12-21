import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChapterEditor, normalizePaperText, type SelectionCandidate } from "./ChapterEditor";
import { proposeSelectionCandidate } from "../../../handlers/selection-candidate-tools";
vi.mock("./EditorMinimap", () => ({ EditorMinimap: () => null }));
vi.mock("@tiptap/react", async (original) => ({
  ...await original<typeof import("@tiptap/react")>(),
  // 复现真实 @tiptap/extension-bubble-menu 的 DOM 生命周期：BubbleMenuView 构造时会调用
  // element.remove() 将自身节点移出原父容器交给 tippy 托管，用于回归拦截 insertBefore NotFoundError。
  BubbleMenu: ({ children }: { children?: ReactNode }) => {
    const [el, setEl] = useState<HTMLDivElement | null>(null);
    useEffect(() => {
      if (!el) return;
      el.remove();
    }, [el]);
    return <div ref={setEl}>{children}</div>;
  },
}));
beforeEach(() => { const store = new Map<string, string>(); vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value), removeItem: (key: string) => store.delete(key), clear: () => store.clear() }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function openTools() {
  const trigger = screen.getByRole("button", { name: "更多工具" });
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  return trigger;
}

it("工具条单一 Tab 停靠点，左右键循环，菜单支持方向键、Esc 和焦点归还", async () => {
  render(<ChapterEditor content="雨落下来。" />);
  const toolbar = screen.getByRole("toolbar", { name: "码字工具条" });
  const format = screen.getByRole("button", { name: "一键排版" });
  const tools = screen.getByTestId("chapter-tools-btn");
  expect(toolbar.querySelectorAll('button[tabindex="0"]')).toHaveLength(1);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(screen.queryByTestId("zero-token-clean-btn")).toBeNull();
  act(() => format.focus());
  fireEvent.keyDown(format, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(tools);
  fireEvent.keyDown(tools, { key: "ArrowRight" });
  expect(document.activeElement).toBe(format);
  fireEvent.keyDown(format, { key: "End" });
  expect(document.activeElement).toBe(tools);
  fireEvent.keyDown(tools, { key: "Enter" });
  expect(screen.getByRole("menu", { name: "更多工具" })).toBeTruthy();
  expect(screen.getByRole("group", { name: "清理与检查" })).toBeTruthy();
  expect(screen.getByRole("group", { name: "稿纸外观" })).toBeTruthy();
  expect(screen.queryByTestId("chapter-history-btn")).toBeNull();
  const clean = screen.getByTestId("zero-token-clean-btn");
  await waitFor(() => expect(document.activeElement).toBe(clean));
  fireEvent.keyDown(clean, { key: "ArrowDown" });
  const lens = screen.getByTestId("chapter-prose-lens-btn");
  await waitFor(() => expect(document.activeElement).toBe(lens));
  fireEvent.keyDown(lens, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(tools));
  expect(tools.tabIndex).toBe(0);
  fireEvent.keyDown(tools, { key: "Home" });
  expect(document.activeElement).toBe(format);
});

it("分隔线收进章节操作，键盘插入后焦点归还正文", async () => {
  const changed = vi.fn();
  render(<ChapterEditor content="雨落下来。" onContentChange={changed} />);
  const toolbar = screen.getByRole("toolbar", { name: "码字工具条" });
  expect(toolbar.querySelectorAll("button")).toHaveLength(4);
  const tools = openTools();
  expect(tools.title).toContain("分隔线");
  const insert = screen.getByRole("menuitem", { name: "插入分隔线" });
  expect(screen.getByRole("group", { name: "章节操作" }).contains(insert)).toBe(true);
  fireEvent.keyDown(screen.getByRole("menu"), { key: "End" });
  await waitFor(() => expect(document.activeElement).toBe(insert));
  fireEvent.keyDown(insert, { key: "Enter" });
  const doc = screen.getByLabelText("章节正文");
  expect(screen.queryByRole("menu")).toBeNull();
  expect(doc.querySelectorAll("hr")).toHaveLength(1);
  expect(changed).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(document.activeElement).toBe(doc));
});

it("审稿和穿帮共用更多工具计数，展开后分别显示定位入口", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    ok: true, exists: true,
    issues: [{ issueId: "a", category: "style", severity: "warning", description: "「大殿」用词重复。" }],
  })));
  render(<ChapterEditor content="延续上一章的余波，他走进大殿。" bookId="paper" chapterNumber={2} />);
  const tools = screen.getByRole("button", { name: "更多工具" });
  await waitFor(() => expect(tools.title).toContain("审稿 1 处"));
  expect(tools.title).toContain("穿帮 1");
  expect(tools.textContent).toBe("更多工具2");
  expect(screen.getByRole("toolbar").textContent).not.toMatch(/审稿|穿帮/);
  openTools();
  expect(screen.getByRole("group", { name: "清理与检查" }).textContent).toContain("审稿 1 处，点正文波浪线看建议");
  expect(screen.getByTestId("chapter-prose-lens-btn").textContent).toContain("穿帮 1");
});

it("Tab 关闭菜单，菜单内按替换快捷键后焦点留在搜索框", async () => {
  render(<ChapterEditor content="雨落下来。" />);
  const tools = openTools();
  fireEvent.keyDown(screen.getByTestId("zero-token-clean-btn"), { key: "Tab" });
  expect(screen.queryByRole("menu")).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(tools));
  openTools();
  fireEvent.keyDown(screen.getByTestId("zero-token-clean-btn"), { key: "h", metaKey: true });
  expect(screen.getByRole("textbox", { name: "替换文本" })).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "搜索关键词" }));
});

it("只读态跳过编辑动作，键盘可开关历史；隐藏工具条时不留菜单，查找快捷键仍可用", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ commits: [] })));
  const props = { readonly: true, content: "正文", bookId: "paper", chapterNumber: 5 };
  const { rerender } = render(<ChapterEditor {...props} />);
  const find = screen.getByRole("button", { name: "查找替换" });
  expect(find.tabIndex).toBe(0);
  act(() => find.focus());
  fireEvent.keyDown(find, { key: "ArrowLeft" });
  const trigger = openTools();
  expect(screen.getByTestId("zero-token-clean-btn").getAttribute("aria-disabled")).toBe("true");
  expect(screen.getByRole("menuitem", { name: "插入分隔线" }).getAttribute("aria-disabled")).toBe("true");
  const history = screen.getByRole("menuitemcheckbox", { name: "版本历史" });
  fireEvent.keyDown(screen.getByRole("menu"), { key: "End" });
  await waitFor(() => expect(document.activeElement).toBe(history));
  fireEvent.keyDown(history, { key: "Enter" });
  expect(screen.getByTestId("chapter-history-drawer")).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  openTools();
  expect(screen.getByTestId("chapter-history-btn").getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByTestId("chapter-history-btn"));
  expect(screen.queryByTestId("chapter-history-drawer")).toBeNull();
  openTools();
  rerender(<ChapterEditor {...props} showPaperBar={false} />);
  expect(screen.queryByRole("toolbar")).toBeNull();
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.keyDown(screen.getByLabelText("章节正文"), { key: "f", ctrlKey: true });
  expect(screen.getByPlaceholderText("搜索…")).toBe(document.activeElement);
});

it("排版规范化与中文标点不丢失原文", () => {
  expect(normalizePaperText('　 唐三说："来了..."\n\n\n  长老--转身。')).toBe("唐三说：“来了……”\n\n长老——转身。");
});
it("稿纸模式(无/横/方)、手机阅读宽持久化与阅读态，且不渲染今日码字目标", () => {
  const { container, unmount, rerender } = render(<ChapterEditor content="唐三转身。" bookId="paper" showMinimap={false} />);
  expect(screen.queryByLabelText("今日目标字数")).toBeNull();
  expect(screen.queryByText(/今日目标|已码/)).toBeNull();
  openTools();
  fireEvent.click(screen.getByRole("menuitemradio", { name: "无稿纸" }));
  expect(container.querySelector("[data-paper-lines=false]")?.getAttribute("data-paper-mode")).toBe("none");
  openTools();
  fireEvent.click(screen.getByRole("menuitemradio", { name: "横格" }));
  expect(container.querySelector("[data-paper-lines=true]")?.getAttribute("data-paper-mode")).toBe("lines");
  openTools();
  fireEvent.click(screen.getByRole("menuitemradio", { name: "方格" }));
  expect(container.querySelector("[data-paper-lines=true]")?.getAttribute("data-paper-mode")).toBe("grid");
  openTools();
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "手机宽" }));
  expect(container.querySelector("[data-mobile-width=true]")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "阅读本章" }));
  rerender(<ChapterEditor content="唐三转身。" bookId="paper" showMinimap={false} />);
  expect(container.querySelector(".tiptap")?.getAttribute("contenteditable")).toBe("false");
  expect((screen.getByRole("button", { name: "一键排版" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "返回码字" })); expect(container.querySelector(".tiptap")?.getAttribute("contenteditable")).toBe("true");
  unmount(); render(<ChapterEditor content="正文" bookId="paper" showMinimap={false} />);
  openTools();
  expect(screen.getByRole("menuitemradio", { name: "方格", checked: true })).toBeTruthy();
  expect(screen.getByRole("menuitemcheckbox", { name: "手机宽", checked: true })).toBeTruthy();
});
it("快速清理（不调用 AI）条可预览并应用规则替换", async () => {
  const changed = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    result: {
      text: "他深吸一口气，随后迈步出门。",
      edits: [{ rule: "redundant-filler", reason: "去掉冗余套词" }],
      manualFlags: [{ rule: "tone", excerpt: "随后", reason: "可进一步精简", instruction: "直接写动作" }],
    },
  }), { status: 200, headers: { "Content-Type": "application/json" } })));
  const send = vi.fn();
  render(<ChapterEditor content="他不禁深吸一口气，随后迈步出门。" bookId="paper" chapterNumber={1} onSendToNarrator={send} onContentChange={changed} showMinimap={false} />);
  openTools();
  // 工具条按效果命名，不露「零 Token」这类工程说法。
  expect(screen.getByTestId("zero-token-clean-btn").textContent).toBe("快速清理（不调用 AI）");
  expect(screen.queryByText(/零 Token/u)).toBeNull();
  fireEvent.click(screen.getByTestId("zero-token-clean-btn"));
  await waitFor(() => expect(screen.getByTestId("zero-token-clean-bar")).not.toBeNull());
  expect(screen.getByTestId("zero-token-clean-bar").textContent).toContain("快速清理预览（不调用 AI）");
  expect(screen.queryByRole("button", { name: /送叙述者处理语义项/ })).toBeNull();
  expect(screen.getByTestId("zero-token-clean-bar").textContent).toContain("「随后」可进一步精简");
  fireEvent.click(screen.getByRole("button", { name: /应用 1 处清理/ }));
  expect(send).not.toHaveBeenCalled();
  expect(changed).toHaveBeenCalledWith("他深吸一口气，随后迈步出门。");
});
it("BubbleMenu 移出 DOM 后点击词频透镜与快速清理不会触发 insertBefore 崩溃", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    result: { text: "他转身离开。", edits: [], manualFlags: [] },
  }), { status: 200, headers: { "Content-Type": "application/json" } })));
  render(
    <ChapterEditor
      content="他深吸一口气，又深吸一口气，再深吸一口气，随后转身离开。"
      bookId="paper"
      chapterNumber={1}
      showMinimap={false}
    />,
  );
  openTools();
  fireEvent.click(screen.getByTestId("chapter-prose-lens-btn"));
  expect(screen.getByTestId("chapter-prose-lens-bar")).not.toBeNull();
  openTools();
  fireEvent.click(screen.getByTestId("zero-token-clean-btn"));
  await waitFor(() => expect(screen.getByTestId("zero-token-clean-bar")).not.toBeNull());
  openTools();
  fireEvent.click(screen.getByTestId("chapter-prose-lens-btn"));
  expect(screen.queryByTestId("chapter-prose-lens-bar")).toBeNull();
});
it("正文审稿波浪线点击弹出原地 PopConfirm 建议卡并可送叙述者", async () => {
  const send = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    ok: true,
    exists: true,
    issues: [{
      issueId: "iss-1",
      category: "style",
      severity: "warning",
      description: "玉佩描写「摸出那枚完好无损的玉佩」重复赘余。",
    }],
  }), { status: 200, headers: { "Content-Type": "application/json" } })));
  const changed = vi.fn();
  const props = {
    content: "林风抬手摸出那枚完好无损的玉佩，端详片刻。",
    bookId: "paper", chapterNumber: 2, onSendToNarrator: send, showMinimap: false, onContentChange: changed,
  };
  const { container, rerender } = render(<ChapterEditor {...props} />);
  const underline = await waitFor(() => {
    const el = container.querySelector(".nf-audit-underline");
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  fireEvent.click(underline);
  const popup = await waitFor(() => screen.getByTestId("audit-issue-popconfirm"));
  expect(popup.textContent).toContain("重复赘余");
  const propose = screen.getByRole("button", { name: "生成修订提案" });
  send.mockRejectedValueOnce(new Error("叙述者忙碌中"));
  fireEvent.click(propose);
  expect(await screen.findByText("叙述者忙碌中")).toBeTruthy();
  fireEvent.click(propose);
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  const [message, request] = send.mock.calls[1]!;
  expect(message).toContain("chapter_propose_selection");
  expect(message).toContain("重复赘余");
  expect(message).toContain(JSON.stringify(request));
  expect(request).toMatchObject({ bookId: "paper", chapterNumber: 2, from: 5, sourceText: "摸出那枚完好无损的玉佩", action: "rewrite" });
  const reply = await proposeSelectionCandidate({ ...request, candidateText: "摸出玉佩" }, "paper");
  expect(reply.ok).toBe(true);
  rerender(<ChapterEditor {...props} selectionCandidate={(reply.data as { artifact: SelectionCandidate }).artifact} />);
  expect(changed).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("selection-candidate-apply"));
  expect(changed).toHaveBeenCalledExactlyOnceWith("林风抬手摸出玉佩，端详片刻。");
});
it("本章提及匹配规范名或别名，未出现实体不渲染，点击打开资料", () => {
  const open = vi.fn(); render(<ChapterEditor content="小三转身，长老来了。" bookId="paper" mentionEntities={[{ name: "唐三", aliases: ["小三"], entityType: "character" }, { name: "长老" }, { name: "未出场" }]} onOpenEntity={open} />);
  expect(screen.queryByRole("button", { name: /未出场/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "唐三" })); expect(open).toHaveBeenCalledWith("唐三");
});
it("格式调整触发正文保存，外部加载同步字数且不误触发保存，查找栏保留", () => {
  const changed = vi.fn(); const { rerender } = render(<ChapterEditor content={'　 唐三说："来..."'} bookId="paper" onContentChange={changed} />);
  fireEvent.click(screen.getByTestId("chapter-format-btn"));
  expect(changed).toHaveBeenCalledExactlyOnceWith("　　唐三说：“来……”");
  fireEvent.click(screen.getByTestId("chapter-format-btn"));
  expect(changed).toHaveBeenCalledTimes(1);
  const callCountBeforeExternal = changed.mock.calls.length;
  act(() => rerender(<ChapterEditor content="外部加载的一整篇更长章节，只同步字数不触发保存。" bookId="paper" onContentChange={changed} />));
  expect(changed.mock.calls.length).toBe(callCountBeforeExternal);
  fireEvent.click(screen.getByRole("button", { name: "查找替换" })); expect(screen.getByPlaceholderText("搜索…")).not.toBeNull();
});

it("稿纸冷启动完成后排版只通知一次，撤销和重做也恢复对应 Markdown 原稿", async () => {
  const structure = '---\n标题: "设定!"\n---\n\n| 问! | 答? |\n| --- | --- |\n| 甲? | 乙! |\n\n见[设定](./设定.md "路径?")和 `代码!`。';
  const source = `${structure}\n\n开场说:"来了..."`;
  const formatted = `${structure}\n\n　　开场说：“来了……”`;
  const changed = vi.fn();
  function SavedEditor() {
    const [content, setContent] = useState(source);
    return <ChapterEditor content={content} onContentChange={(markdown) => { changed(markdown); setContent(markdown); }} />;
  }
  render(<StrictMode><SavedEditor /></StrictMode>);
  // 等待 TipTap 的延迟 create 回调，包括 StrictMode 丢弃的编辑器实例。
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(changed).not.toHaveBeenCalled();
  const doc = screen.getByLabelText("章节正文");
  const format = screen.getByTestId("chapter-format-btn");
  fireEvent.click(format);
  expect(changed).toHaveBeenCalledExactlyOnceWith(formatted);
  expect(doc.textContent).toContain("　　开场说：“来了……”");
  fireEvent.click(format);
  expect(changed).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(doc, { key: "z", ctrlKey: true });
  expect(changed.mock.calls).toEqual([[formatted], [source]]);
  fireEvent.keyDown(doc, { key: "y", ctrlKey: true });
  expect(changed.mock.calls).toEqual([[formatted], [source], [formatted]]);
});

it("空稿纸异步载入章节后，首次排版仍使用服务端 Markdown 原文", async () => {
  const structure = '---\n标题: "设定!"\n---\n\n见[设定](./设定.md "路径?")和 `代码!`。\n\n| 问! | 答? |\n| --- | --- |\n| 甲? | 乙! |';
  const changed = vi.fn();
  const view = (content: string) => <StrictMode><ChapterEditor content={content} onContentChange={changed} /></StrictMode>;
  const { rerender } = render(view(""));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  rerender(view(`${structure}\n\n后记!`));
  expect(changed).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("chapter-format-btn"));
  expect(changed).toHaveBeenCalledExactlyOnceWith(`${structure}\n\n　　后记！`);
});

it("排版只折叠空行、渲染内容不变时，仍可撤销到原始空行", () => {
  const source = "　　首段。\n\n\n　　末段。";
  const formatted = "　　首段。\n\n　　末段。";
  const changed = vi.fn();
  render(<ChapterEditor content={source} onContentChange={changed} />);
  fireEvent.click(screen.getByTestId("chapter-format-btn"));
  fireEvent.keyDown(screen.getByLabelText("章节正文"), { key: "z", ctrlKey: true });
  expect(changed.mock.calls).toEqual([[formatted], [source]]);
});

it("撤销排版只撤本次操作，不撤掉紧邻的作者输入", async () => {
  const changed = vi.fn();
  render(<ChapterEditor content="初稿。" onContentChange={changed} />);
  const doc = screen.getByLabelText("章节正文");
  await act(async () => {
    doc.replaceChildren(Object.assign(document.createElement("p"), { textContent: "作者刚加了这句!" }));
    fireEvent.input(doc);
  });
  expect(changed).toHaveBeenLastCalledWith("作者刚加了这句!");
  fireEvent.click(screen.getByTestId("chapter-format-btn"));
  expect(changed).toHaveBeenLastCalledWith("　　作者刚加了这句！");
  fireEvent.keyDown(doc, { key: "z", ctrlKey: true });
  expect(changed).toHaveBeenLastCalledWith("作者刚加了这句!");
  fireEvent.keyDown(doc, { key: "z", ctrlKey: true });
  expect(changed).toHaveBeenLastCalledWith("初稿。");
});

it("Tab 写入两个全角空格；IME、Shift+Tab 与只读态不拦截", () => {
  const changed = vi.fn();
  const { rerender } = render(<ChapterEditor content="正文。" onContentChange={changed} />);
  const doc = screen.getByLabelText("章节正文");
  expect(fireEvent.keyDown(doc, { key: "Tab", isComposing: true })).toBe(true);
  expect(fireEvent.keyDown(doc, { key: "Tab", keyCode: 229 })).toBe(true);
  expect(fireEvent.keyDown(doc, { key: "Tab", shiftKey: true })).toBe(true);
  expect(changed).not.toHaveBeenCalled();
  expect(fireEvent.keyDown(doc, { key: "Tab" })).toBe(false);
  expect(changed).toHaveBeenCalledExactlyOnceWith("　　正文。");
  rerender(<ChapterEditor content="　　正文。" readonly onContentChange={changed} />);
  expect(fireEvent.keyDown(doc, { key: "Tab" })).toBe(true);
  expect(changed).toHaveBeenCalledTimes(1);
});

it.each([
  ["叙事审计", "nf-narrative-risk-audit", "fork_turns=none"],
  ["对抗审查", "多视角对抗式审查", "不修改正文"],
])("审查本章 → %s：发送稿纸最新正文，失败时提示作者", async (label, keyword, constraint) => {
  const send = vi.fn().mockRejectedValue(new Error("审查发送失败，请重试"));
  render(<ChapterEditor content="第一版。" chapterNumber={3} onSendToNarrator={send} />);
  const doc = screen.getByLabelText("章节正文");
  await act(async () => {
    doc.replaceChildren(Object.assign(document.createElement("p"), { textContent: "手动修改的正文。" }));
    fireEvent.input(doc);
  });
  openTools();
  expect(screen.queryByRole("menuitem", { name: label })).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "审查本章" }));
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("menuitem", { name: label }));
  expect(await screen.findByText("审查发送失败，请重试")).toBeTruthy();
  expect(send).toHaveBeenCalledTimes(1);
  const message = send.mock.calls[0]?.[0];
  for (const clause of ["第 3 章", "手动修改的正文。", keyword, constraint]) expect(message).toContain(clause);
  expect(message).not.toContain("第一版。");
});

it("轻审稿只在作者点击并有正文时发请求，不自动修改正文", async () => {
  const send = vi.fn();
  const changed = vi.fn();
  const { rerender } = render(<ChapterEditor content="" chapterNumber={7} onSendToNarrator={send} onContentChange={changed} />);
  openTools();
  const button = screen.getByRole("menuitem", { name: "审查本章" });
  expect(button.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(button);
  expect(send).not.toHaveBeenCalled();
  rerender(<ChapterEditor content="他从街口走到书铺。" chapterNumber={7} onSendToNarrator={send} onContentChange={changed} />);
  expect(button.getAttribute("aria-disabled")).not.toBe("true");
  expect(send).not.toHaveBeenCalled();
  expect(screen.queryByRole("menuitem", { name: "看看哪里能更好" })).toBeNull();
  fireEvent.keyDown(button, { key: "ArrowRight" });
  const gentle = await screen.findByRole("menuitem", { name: "看看哪里能更好" });
  expect(send).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(gentle));
  expect(send).toHaveBeenCalledTimes(1);
  const request = send.mock.calls[0]?.[0];
  for (const clause of ["第 7 章当前正文", "最多给出 3 条", "原文原句", "不打分", "不套八股", "过渡章", "不要强塞", "无需硬改", "他从街口走到书铺。"]) {
    expect(request).toContain(clause);
  }
  expect(changed).not.toHaveBeenCalled();
});
