import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkbenchCanvas } from "./WorkbenchCanvas";
import type { WorkbenchResourceNode } from "./useWorkbenchResources";
import { ChapterLocationContext } from "./ide/chapter-location";

// 去掉依赖浏览器布局的缩略图和浮层；正文仍用真实 TipTap，验证输入传到保存回调。
vi.mock("./resource-viewers/EditorMinimap", () => ({ EditorMinimap: () => null }));
vi.mock("@tiptap/react", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tiptap/react")>(),
  BubbleMenu: () => null,
}));

function chapter(id = "chapter:1", content = "初始正文"): WorkbenchResourceNode {
  return { id, kind: "chapter", title: id, content,
    capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: false, apply: false } };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function edit(text: string, editor = screen.getByLabelText("章节正文")) {
  await act(async () => {
    const paragraph = document.createElement("p");
    paragraph.textContent = text;
    editor.replaceChildren(paragraph);
    fireEvent.input(editor);
  });
}

async function advance(ms = 3000) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

async function manualSave() {
  await act(async () => { window.dispatchEvent(new CustomEvent("ide:save")); });
}

function editorResponse(input: RequestInfo | URL, latest?: { content: string; chapterContentHash: string }) {
  const url = String(input);
  if (url.endsWith("/annotations")) return Response.json({ annotations: [], revision: "snow:missing" });
  if (url.includes("/audit-issues?")) return Response.json({ issues: [] });
  if (latest && url.includes("/files/read?")) return Response.json(latest);
  return Response.json({}, { status: 404 });
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => editorResponse(input));
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("真实章节编辑器自动保存", () => {
  const opened = { ...chapter(), path: "chapters/卷01/0001_雪.md", metadata: { chapterNumber: 1, chapterContentHash: "base", manuscriptId: "snow" } };

  it("首次跨章回看等正文进入草稿会话再定位，不在空的占位内容上消费请求", async () => {
    const request = { bookId: "book", chapterNumber: 1, quote: "桥下的信", consumed: vi.fn() };
    const onSave = vi.fn();
    const view = (loaded: boolean) => (
      <ChapterLocationContext.Provider value={request}>
        <WorkbenchCanvas bookId="book" node={{ ...opened, content: loaded ? "她看见桥下的信。" : undefined,
          metadata: { ...opened.metadata, detailSource: loaded ? "detail" : "preview" } }} onSave={onSave} />
      </ChapterLocationContext.Provider>
    );
    const { rerender, container } = render(view(false));
    expect(request.consumed).not.toHaveBeenCalled();
    rerender(view(true));
    await advance(100);
    expect(screen.queryByTestId("chapter-locate-notice")).toBeNull();
    expect(container.querySelector(".search-highlight-current")?.textContent).toBe(request.quote);
    expect(request.consumed).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();
  });

  async function restore() {
    fireEvent.keyDown(screen.getByTestId("chapter-tools-btn"), { key: "ArrowDown" });
    fireEvent.click(screen.getByTestId("chapter-history-btn"));
    await advance(0);
    fireEvent.click(screen.getByTestId("chapter-history-restore-old"));
    fireEvent.click(screen.getByTestId("chapter-history-restore-confirm-old"));
    await advance(0);
  }

  function historyFetch(result: () => Promise<Response>) {
    const request = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      if (String(input).endsWith("/restore")) return result();
      if (String(input).includes("/history?")) return Response.json({ commits: ["now", "old"].map(sha => ({ sha, shortSha: sha, committedAt: "2026-05-01", message: sha, author: "作者" })) });
      return editorResponse(input);
    });
    vi.stubGlobal("fetch", request);
    return request;
  }

  it("历史恢复直接推进正文、已保存和新基准，下一次输入沿用恢复版本", async () => {
    const request = historyFetch(async () => Response.json({ content: "雪后天晴", chapterContentHash: "restored" }));
    const onSave = vi.fn().mockResolvedValue({ contentHash: "next" });
    const accept = vi.fn();
    render(<WorkbenchCanvas bookId="book" node={opened} onSave={onSave} onChapterSnapshot={accept} />);
    await restore();
    expect(JSON.parse(String(request.mock.calls.find(([url]) => String(url).endsWith("/restore"))?.[1]?.body))).toEqual({ commitSha: "old", expectedHash: "base", expectedManuscriptId: "snow" });
    expect(accept).toHaveBeenCalledWith(opened, "雪后天晴", "restored");
    expect(screen.getByLabelText("章节正文").textContent).toBe("雪后天晴");
    await advance();
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText("已保存")).toBeTruthy();
    await edit("雪后天晴，船又开了。");
    await advance();
    expect(onSave).toHaveBeenCalledWith(opened, "雪后天晴，船又开了。", { expectedHash: "restored", previousText: "雪后天晴" });
  });

  it("恢复请求不能覆盖迟到的新输入，也不自动覆盖刚恢复的正文", async () => {
    const gate = deferred();
    historyFetch(async () => { await gate.promise; return Response.json({ content: "旧稿", chapterContentHash: "restored" }); });
    const onSave = vi.fn();
    render(<WorkbenchCanvas bookId="book" node={opened} onSave={onSave} />);
    await restore();
    await edit("发出恢复请求后的输入");
    await act(async () => gate.resolve());
    await advance(5000);
    expect(screen.getByLabelText("章节正文").textContent).toBe("发出恢复请求后的输入");
    expect(screen.getByLabelText("核对正文")).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("冲突逐段合并只用核对时版本，再次冲突继续保留新稿", async () => {
    const conflict = Object.assign(new Error("正文已在别处修改"), { code: "CHAPTER_CONTENT_CONFLICT" });
    const onSave = vi.fn().mockRejectedValue(conflict);
    vi.stubGlobal("fetch", async (url: string) => editorResponse(url, { content: "磁盘新段", chapterContentHash: "fresh" }));
    render(<WorkbenchCanvas bookId="book" node={opened} onSave={onSave} />);
    await edit("本地改动");
    await manualSave();
    fireEvent.click(screen.getByText("对比最新正文"));
    await advance(0);
    fireEvent.click(screen.getByText("采用此处磁盘稿"));
    expect(screen.getByLabelText("章节正文").textContent).toBe("磁盘新段");
    await edit("磁盘新段与本地改动");
    await advance();
    expect(onSave).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("保存核对稿"));
    await advance();
    expect(onSave).toHaveBeenLastCalledWith(opened, "磁盘新段与本地改动", { expectedHash: "fresh", previousText: "磁盘新段" });
    expect(screen.getByLabelText("章节正文").textContent).toBe("磁盘新段与本地改动");
    expect(screen.getByText("对比最新正文")).toBeTruthy();
  });

  it("刷新后临时稿按账号、书、换稿身份隔离；显式放弃后不再恢复", async () => {
    const onSave = vi.fn();
    const draft = (owner = "alice", book = "book", node = opened) => render(<WorkbenchCanvas bookId={book} draftOwnerId={owner} node={node} onSave={onSave} />);
    vi.stubGlobal("fetch", async (url: string) => editorResponse(url, { content: opened.content, chapterContentHash: "base" }));
    draft();
    await edit("需要找回的临时稿");
    cleanup();
    draft("bob");
    expect(screen.queryByLabelText("核对正文")).toBeNull();
    cleanup();
    draft("alice", "book2");
    expect(screen.queryByLabelText("核对正文")).toBeNull();
    cleanup();
    draft("alice", "book", { ...opened, metadata: { ...opened.metadata, manuscriptId: "later" } });
    expect(screen.queryByLabelText("核对正文")).toBeNull();
    cleanup();
    draft();
    await advance(6000);
    expect(screen.getByLabelText("章节正文").textContent).toBe("需要找回的临时稿");
    fireEvent.click(screen.getByText("对比最新正文"));
    await advance(0);
    fireEvent.click(screen.getByText("改用磁盘稿"));
    fireEvent.click(screen.getByText("确认放弃本地稿"));
    cleanup();
    draft();
    expect(screen.queryByLabelText("核对正文")).toBeNull();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("磁盘稿已换代时可以核对、复制和放弃旧稿，不能把旧稿直接写到新稿", async () => {
    const onSave = vi.fn().mockRejectedValue(Object.assign(new Error("已换稿"), { code: "CHAPTER_CONTENT_CONFLICT" }));
    const accept = vi.fn();
    const latest = { content: "本章新稿", chapterContentHash: "next", manuscriptId: "rain" };
    vi.stubGlobal("fetch", async (url: string) => editorResponse(url, latest));
    render(<WorkbenchCanvas bookId="book" node={opened} onSave={onSave} onChapterSnapshot={accept} />);
    await edit("旧窗口输入");
    await manualSave();
    fireEvent.click(screen.getByText("对比最新正文"));
    await advance(0);
    expect(screen.queryByText("保存核对稿")).toBeNull();
    expect(screen.getByText("本章新稿")).toBeTruthy();
    fireEvent.click(screen.getByText("改用磁盘稿"));
    fireEvent.click(screen.getByText("确认放弃本地稿"));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(accept).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ manuscriptId: "rain" }) }), latest.content, latest.chapterContentHash);
  });
  it("同路径同正文换稿不沿用旧防抖，原稿只在原身份下可恢复", async () => {
    const onSave = vi.fn();
    const page = (id: string) => <WorkbenchCanvas bookId="book" draftOwnerId="switch" onSave={onSave}
      node={{ ...opened, metadata: { ...opened.metadata, manuscriptId: id } }} />;
    const { rerender } = render(page("snow"));
    await edit("上一稿的未保存改动");
    rerender(page("rain"));
    await advance();
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByLabelText("章节正文").textContent).toBe(opened.content);
    rerender(page("snow"));
    expect(screen.getByLabelText("章节正文").textContent).toBe("上一稿的未保存改动");
    expect(screen.getByLabelText("核对正文").textContent).toContain("已找回");
  });
  it("关闭或刷新时保护防抖草稿、在途新输入和失败草稿，全部保存成功后解除提示", async () => {
    const first = deferred();
    const retry = deferred();
    const onSave = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
    const { unmount } = render(<WorkbenchCanvas node={chapter()} onSave={onSave} />);
    const unload = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(unload()).toBe(false);
    await edit("关闭前尚未到防抖的正文");
    expect(unload()).toBe(true);
    expect(onSave).not.toHaveBeenCalled();
    await manualSave();
    await edit("保存中的新输入");
    expect(unload()).toBe(true);
    await act(async () => { first.reject(new Error("保存失败")); });
    expect(unload()).toBe(true);
    await manualSave();
    expect(unload()).toBe(true);
    await act(async () => { retry.resolve(); });
    expect(onSave).toHaveBeenLastCalledWith(chapter(), "保存中的新输入");
    expect(unload()).toBe(false);
    await edit("卸载前输入");
    unmount();
    expect(unload()).toBe(false);
  });

  it("后台标签仍有新输入时，前台与旧快照保存完成都不能解除离开提示", async () => {
    const background = deferred();
    const onSave = vi.fn().mockReturnValueOnce(background.promise).mockResolvedValue(undefined);
    render(<>
      <div data-testid="background"><WorkbenchCanvas node={chapter()} isActive={false} onSave={onSave} /></div>
      <WorkbenchCanvas node={chapter("chapter:2")} onSave={onSave} />
    </>);
    const editor = within(screen.getByTestId("background")).getByLabelText("章节正文");
    await edit("后台第一版", editor);
    await advance();
    await edit("后台未保存的第二版", editor);
    await act(async () => { background.resolve(); });
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await advance();
    const savedEvent = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(savedEvent);
    expect(savedEvent.defaultPrevented).toBe(false);
  });

  it("打开含 frontmatter 的正文不算输入，也不会自动保存编辑器规范化后的 Markdown", async () => {
    const onSave = vi.fn();
    const onCanvasContextChange = vi.fn();
    const source = "---\ntitle: 第一章\n---\n# 第一章\n\n原始正文。";
    render(<WorkbenchCanvas node={chapter("chapter:1", source)} onSave={onSave} onCanvasContextChange={onCanvasContextChange} />);
    await advance(6000);
    expect(onSave).not.toHaveBeenCalled();
    expect(onCanvasContextChange).toHaveBeenLastCalledWith(expect.objectContaining({ dirty: false, contentPreview: source }));
  });
  it("防抖到期才保存；在途新输入串行写入，旧响应不能把新正文标为已保存", async () => {
    const first = deferred();
    const second = deferred();
    const onSave = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const onCanvasContextChange = vi.fn();
    render(<WorkbenchCanvas node={chapter()} onSave={onSave} onCanvasContextChange={onCanvasContextChange} />);
    await edit("第一版");
    await advance(2999);
    expect(onSave).not.toHaveBeenCalled();
    await advance(1);
    expect(onSave).toHaveBeenNthCalledWith(1, chapter(), "第一版");

    await edit("第二版继续输入");
    await advance();
    await manualSave();
    await manualSave();
    expect(onSave).toHaveBeenCalledTimes(1);
    await act(async () => { first.resolve(); });
    expect(onSave).toHaveBeenNthCalledWith(2, chapter(), "第二版继续输入");
    expect(screen.getByText("未保存")).toBeTruthy();
    expect(onCanvasContextChange).toHaveBeenLastCalledWith(expect.objectContaining({ dirty: true, contentPreview: "第二版继续输入" }));
    await act(async () => { second.resolve(); });
    expect(screen.getByText("已保存")).toBeTruthy();
    await advance();
    expect(onSave).toHaveBeenCalledTimes(2);

    // 成功后必须推进脏状态基准，撤回到最初内容也是一次需要保存的修改。
    await edit("初始正文");
    expect(screen.getByText("未保存")).toBeTruthy();
  });

  it("在途输入尚未到防抖时限，旧成功响应仍保持 dirty，剩余计时正常执行", async () => {
    const request = deferred();
    const onSave = vi.fn().mockReturnValueOnce(request.promise).mockResolvedValue(undefined);
    render(<WorkbenchCanvas node={chapter()} onSave={onSave} />);
    await edit("第一版");
    await manualSave();
    await edit("第二版");
    await advance(1000);
    await act(async () => { request.resolve(); });
    expect(screen.getByText("未保存")).toBeTruthy();
    await advance(1999);
    expect(onSave).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(onSave).toHaveBeenLastCalledWith(chapter(), "第二版");
    expect(screen.getByText("已保存")).toBeTruthy();
  });

  it("保存中撤回旧基准仍需补写，不能把正在写入的版本当成撤回成功", async () => {
    const request = deferred();
    const onSave = vi.fn().mockReturnValueOnce(request.promise).mockResolvedValue(undefined);
    render(<WorkbenchCanvas node={chapter()} onSave={onSave} />);
    await edit("将被撤回的版本");
    await manualSave();
    await edit("初始正文");
    expect(screen.getByText("未保存")).toBeTruthy();
    await advance();
    await act(async () => { request.resolve(); });
    expect(onSave).toHaveBeenLastCalledWith(chapter(), "初始正文");
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(screen.getByText("已保存")).toBeTruthy();
  });

  it("失败保留最新草稿与真实错误，清理计时后可手动重试", async () => {
    const request = deferred();
    const retry = deferred();
    const onSave = vi.fn().mockReturnValueOnce(request.promise).mockReturnValueOnce(retry.promise);
    render(<WorkbenchCanvas node={chapter()} onSave={onSave} />);
    await edit("第一版");
    await advance();
    await edit("失败时的新输入");
    await act(async () => { request.reject(new Error("磁盘不可写")); });
    expect(screen.getByRole("alert").textContent).toContain("磁盘不可写");
    expect(screen.getByText("未保存")).toBeTruthy();
    expect(screen.getByLabelText("章节正文").textContent).toBe("失败时的新输入");
    await advance(6000);
    expect(onSave).toHaveBeenCalledTimes(1);
    await manualSave();
    expect(onSave).toHaveBeenLastCalledWith(chapter(), "失败时的新输入");
    await act(async () => { retry.resolve(); });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("已保存")).toBeTruthy();
  });

  it("改名刷新不能替换脏稿基准；冲突保留正文且不自动重试", async () => {
    const before = { ...chapter(), metadata: { chapterContentHash: "base" } };
    const after = { ...before, content: "改名后的磁盘正文", metadata: { chapterContentHash: "renamed" } };
    const conflict = Object.assign(new Error("正文已在别处修改"), { code: "CHAPTER_CONTENT_CONFLICT" });
    const onSave = vi.fn().mockRejectedValue(conflict);
    const { rerender } = render(<WorkbenchCanvas node={before} onSave={onSave} />);
    await edit("旧版本上的未保存修改");
    rerender(<WorkbenchCanvas node={after} onSave={onSave} />);
    await advance();
    expect(onSave).toHaveBeenCalledWith(after, "旧版本上的未保存修改", { expectedHash: "base", previousText: "初始正文" });
    expect(screen.getByRole("alert").textContent).toContain("未保存的正文仍在稿纸中");
    await edit("继续修改本地草稿");
    await advance(6000);
    await manualSave();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("章节正文").textContent).toBe("继续修改本地草稿");
  });

  it("在途的后续保存只使用前一次成功回包带回的基准", async () => {
    let resolve!: (result: { contentHash: string }) => void;
    const pending = new Promise<{ contentHash: string }>((done) => { resolve = done; });
    const node = { ...chapter(), metadata: { chapterContentHash: "base" } };
    const onSave = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ contentHash: "v2" });
    render(<WorkbenchCanvas node={node} onSave={onSave} />);
    await edit("正文一");
    await manualSave();
    await edit("正文二");
    await advance();
    expect(onSave).toHaveBeenCalledTimes(1);
    await act(async () => { resolve({ contentHash: "v1" }); });
    expect(onSave).toHaveBeenNthCalledWith(2, node, "正文二", { expectedHash: "v1", previousText: "正文一" });
  });

  it("同一章节对象刷新和保存回包均不能覆盖脏草稿，干净时仍接纳外部正文", async () => {
    const request = deferred();
    const onSave = vi.fn().mockReturnValueOnce(request.promise).mockResolvedValue(undefined);
    const { rerender } = render(<WorkbenchCanvas node={chapter()} onSave={onSave} />);
    await edit("第一版");
    await manualSave();
    await edit("尚未保存的第二版");
    rerender(<WorkbenchCanvas node={chapter()} onSave={onSave} />);
    expect(screen.getByLabelText("章节正文").textContent).toBe("尚未保存的第二版");
    rerender(<WorkbenchCanvas node={chapter("chapter:1", "第一版")} onSave={onSave} />);
    await act(async () => { request.resolve(); });
    expect(screen.getByText("未保存")).toBeTruthy();
    expect(screen.getByLabelText("章节正文").textContent).toBe("尚未保存的第二版");
    await advance();
    expect(screen.getByText("已保存")).toBeTruthy();
    rerender(<WorkbenchCanvas node={chapter("chapter:1", "外部后续修改")} onSave={onSave} />);
    expect(screen.getByLabelText("章节正文").textContent).toBe("外部后续修改");
  });

  it("请求失败后即使撤回旧正文也保持未保存，直到重试得到成功确认", async () => {
    const request = deferred();
    const onSave = vi.fn().mockReturnValueOnce(request.promise).mockResolvedValue(undefined);
    render(<WorkbenchCanvas node={chapter()} onSave={onSave} />);
    await edit("可能已落盘但响应丢失的正文");
    await manualSave();
    await act(async () => { request.reject(new Error("连接中断")); });
    await edit("其他草稿");
    await edit("初始正文");
    expect(screen.getByText("未保存")).toBeTruthy();
    await advance();
    expect(onSave).toHaveBeenLastCalledWith(chapter(), "初始正文");
    expect(screen.getByText("已保存")).toBeTruthy();
  });

  it.each(["成功", "失败"])("切换同编号的书籍后，旧请求%s不能清脏、清除新请求的 saving 或污染错误", async (outcome) => {
    const oldRequest = deferred();
    const newRequest = deferred();
    const oldSave = vi.fn(() => oldRequest.promise);
    const newSave = vi.fn(() => newRequest.promise);
    const { rerender } = render(<WorkbenchCanvas bookId="book-a" node={chapter()} onSave={oldSave} />);
    await edit("甲书输入");
    await manualSave();
    rerender(<WorkbenchCanvas bookId="book-b" node={chapter("chapter:1", "乙书正文")} onSave={newSave} />);
    expect(screen.getByLabelText("章节正文").textContent).toBe("乙书正文");
    await edit("乙书输入");
    await manualSave();
    await act(async () => {
      if (outcome === "成功") oldRequest.resolve();
      else oldRequest.reject(new Error("甲书失败"));
    });
    expect(oldSave).toHaveBeenCalledTimes(1);
    expect(oldSave).toHaveBeenCalledWith(chapter(), "甲书输入");
    expect(newSave).toHaveBeenCalledWith(chapter("chapter:1", "乙书正文"), "乙书输入");
    expect(screen.getByText("未保存")).toBeTruthy();
    expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", true);
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => { newRequest.resolve(); });
    expect(screen.getByText("已保存")).toBeTruthy();
  });

  it("切换章节取消旧防抖，卸载取消防抖和在途排队，空画布不残留旧保存快捷键", async () => {
    const request = deferred();
    const onSave = vi.fn(() => request.promise);
    const { rerender, unmount } = render(<WorkbenchCanvas node={chapter()} onSave={onSave} />);
    await edit("未到期的第一章");
    rerender(<WorkbenchCanvas node={chapter("chapter:2", "第二章正文")} onSave={onSave} />);
    await advance();
    expect(onSave).not.toHaveBeenCalled();
    await edit("第二章修改");
    await manualSave();
    await edit("第二章在途新输入");
    await advance();
    rerender(<WorkbenchCanvas node={null} onSave={onSave} />);
    await manualSave();
    await act(async () => { request.resolve(); });
    expect(onSave).toHaveBeenCalledTimes(1);
    rerender(<WorkbenchCanvas node={chapter()} onSave={onSave} />);
    await edit("卸载前输入");
    unmount();
    await advance(6000);
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("隐藏标签不响应手动保存，但其独立自动保存仍写入原章节", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<>
      <div data-testid="first"><WorkbenchCanvas node={chapter()} isActive={false} onSave={onSave} /></div>
      <div data-testid="second"><WorkbenchCanvas node={chapter("chapter:2")} onSave={onSave} /></div>
    </>);
    await edit("第一章输入", within(screen.getByTestId("first")).getByLabelText("章节正文"));
    await edit("第二章输入", within(screen.getByTestId("second")).getByLabelText("章节正文"));
    await manualSave();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenLastCalledWith(chapter("chapter:2"), "第二章输入");
    await advance();
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave).toHaveBeenLastCalledWith(chapter(), "第一章输入");
  });

  it("资源变成只读时取消待发防抖，保留草稿；恢复编辑权限后仍可手动保存", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const node = chapter();
    const { rerender } = render(<WorkbenchCanvas node={node} onSave={onSave} />);
    await edit("权限变化前的草稿");
    rerender(<WorkbenchCanvas node={{ ...node, capabilities: { ...node.capabilities, readonly: true } }} onSave={onSave} />);
    await advance();
    await manualSave();
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText("未保存")).toBeTruthy();
    rerender(<WorkbenchCanvas node={node} onSave={onSave} />);
    await manualSave();
    expect(onSave).toHaveBeenCalledWith(node, "权限变化前的草稿");
    expect(screen.getByText("已保存")).toBeTruthy();
  });
});
