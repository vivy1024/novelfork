import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { narratorWSManager } from "@vivy1024/narrafork-runtime-bridge/frontend/narrator-ws";
import { reduceChapterLiveStreamEvent, useChapterLiveStream } from "./use-chapter-live-stream";

vi.mock("@vivy1024/narrafork-runtime-bridge/frontend/narrator-ws", () => ({
  narratorWSManager: { addListener: vi.fn(), removeListener: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn() },
}));

const scope = { bookId: "book-1", narratorId: "narrator-1", bookRoot: "D:\\books\\本书" };
const filePath = "chapters/卷一/0012_暗账风云.md";
const start = {
  type: "tool_use_chunk",
  narratorId: scope.narratorId,
  toolUseId: "write-1",
  toolName: "Write",
};
const complete = { ...start, type: "tool_completed" };
const text = (delta: string, options?: { startsField?: boolean; complete?: boolean }) => ({ name: "content", delta, ...options });

describe("reduceChapterLiveStreamEvent", () => {
  it("识别本书绝对路径，在正文到达前就创建流；只拼接 content 字段", () => {
    const absolutePath = "d:\\books\\本书\\chapters\\卷一\\0012_暗账风云.md";
    const first = reduceChapterLiveStreamEvent(undefined, { ...start, extractedFilePath: absolutePath }, scope, 10);
    expect(first.state.streams.get(start.toolUseId)).toEqual({
      bookId: scope.bookId, chapterNumber: 12, title: "暗账风云", filePath: absolutePath,
      toolName: "Write", toolUseId: start.toolUseId, content: "", status: "streaming", startedAt: 10,
    });
    const second = reduceChapterLiveStreamEvent(first.state, { ...start, streamingField: text("落雪\n", { startsField: true }) }, scope, 20);
    const unrelatedField = reduceChapterLiveStreamEvent(second.state, { ...start, streamingField: { name: "new_string", delta: "忽略" } }, scope, 25);
    const third = reduceChapterLiveStreamEvent(unrelatedField.state, { ...start, streamingField: text("入夜", { complete: true }) }, scope, 30);
    expect(third.state.streams.get(start.toolUseId)).toMatchObject({ content: "落雪\n入夜", status: "completing", startedAt: 10 });
    const restarted = reduceChapterLiveStreamEvent(third.state, { ...start, streamingField: text("重写", { startsField: true }) }, scope, 40);
    expect(restarted.state.streams.get(start.toolUseId)).toMatchObject({ content: "重写", status: "streaming" });
    const finished = reduceChapterLiveStreamEvent(restarted.state, complete, scope, 50);
    expect(finished.state.streams.size).toBe(0);
    expect(finished.completedChapterNumbers).toEqual([12]);
    expect(reduceChapterLiveStreamEvent(finished.state, complete, scope, 60).completedChapterNumbers).toEqual([]);
  });

  it("忽略非本书、非章节、路径穿越和无关工具", () => {
    for (const frame of [
      { ...start, extractedFilePath: "D:/books/他书/chapters/0012_x.md" },
      { ...start, extractedFilePath: "D:/books/本书-copy/chapters/0012_x.md" },
      { ...start, extractedFilePath: "story/0012_x.md" },
      { ...start, extractedFilePath: "chapters/index.json" },
      { ...start, extractedFilePath: "chapters/../story/0012_x.md" },
      { ...start, extractedFilePath: filePath, toolName: "Read" },
      // 其他频道的非 Write/Edit 工具一律忽略
      { ...start, extractedFilePath: filePath, narratorId: "other-narrator", toolName: "Read" },
    ]) {
      const result = reduceChapterLiveStreamEvent(undefined, frame, scope, 10);
      expect(result.state.streams.size).toBe(0);
      expect(result.completedChapterNumbers).toEqual([]);
    }
    // 其他频道的 streaming_reset 不影响本书预览
    const foreignReset = reduceChapterLiveStreamEvent(
      reduceChapterLiveStreamEvent(undefined, { ...start, extractedFilePath: filePath }, scope, 10).state,
      { type: "streaming_reset", narratorId: "other-narrator" },
      scope,
      20,
    );
    expect(foreignReset.state.streams.size).toBe(1);
    expect(foreignReset.completedChapterNumbers).toEqual([]);
  });

  it("其他频道上的写手帧也入账:父副本建流、自副本补正文、任一频道完成收尾", () => {
    // 工作流领导者的父副本:narratorId 是目标频道(领导者),只有路径没有正文。
    const leader = "leader-narrator";
    const writer = "writer-subagent";
    const parentCopy = reduceChapterLiveStreamEvent(undefined, {
      ...start, narratorId: leader, subagentNarratorId: writer, extractedFilePath: filePath,
    }, scope, 10);
    expect(parentCopy.state.streams.get(start.toolUseId)).toMatchObject({
      chapterNumber: 12, content: "", status: "streaming",
    });
    // 写手子代理的自副本:narratorId 是子代理自己的频道,携带正文增量。
    const selfCopy = reduceChapterLiveStreamEvent(parentCopy.state, {
      ...start, narratorId: writer, streamingField: text("落雪\n"),
    }, scope, 20);
    expect(selfCopy.state.streams.get(start.toolUseId)).toMatchObject({ content: "落雪\n" });
    // 完成帧先到父频道再到自频道:第一个生效,第二个幂等。
    const doneParent = reduceChapterLiveStreamEvent(selfCopy.state, { ...complete, narratorId: leader }, scope, 30);
    expect(doneParent.state.streams.size).toBe(0);
    expect(doneParent.completedChapterNumbers).toEqual([12]);
    const doneSelf = reduceChapterLiveStreamEvent(doneParent.state, { ...complete, narratorId: writer }, scope, 40);
    expect(doneSelf.state.streams.size).toBe(0);
    expect(doneSelf.completedChapterNumbers).toEqual([]);
  });

  it("按 toolUseId 隔离正文，允许 content 先到；Edit 不泄漏替换片段到正文", () => {
    const first = reduceChapterLiveStreamEvent(undefined, { ...start, streamingField: text("开头") }, scope, 10);
    expect(first.state.streams.size).toBe(0);
    const second = reduceChapterLiveStreamEvent(first.state, {
      ...start, extractedFields: { file_path: filePath }, streamingField: text("下文"),
    }, scope, 20);
    const edit = reduceChapterLiveStreamEvent(second.state, {
      ...start, toolUseId: "edit-1", toolName: "Edit", extractedFilePath: "chapters/0013_次章.md",
      streamingField: { name: "new_string", delta: "局部内容" },
    }, scope, 30);
    expect(edit.state.streams.get("write-1")).toMatchObject({ chapterNumber: 12, content: "开头下文" });
    expect(edit.state.streams.get("edit-1")).toMatchObject({ chapterNumber: 13, toolName: "Edit", content: "" });
    expect(reduceChapterLiveStreamEvent(edit.state, { ...complete, toolUseId: "unrelated" }, scope, 35).state).toBe(edit.state);
    const reset = reduceChapterLiveStreamEvent(edit.state, { type: "streaming_reset", narratorId: scope.narratorId }, scope, 40);
    expect(reset.state.streams.size).toBe(0);
    expect(reset.completedChapterNumbers).toEqual([12, 13]);
  });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const addListener = vi.mocked(narratorWSManager.addListener);
const removeListener = vi.mocked(narratorWSManager.removeListener);
const subscribe = vi.mocked(narratorWSManager.subscribe);
const unsubscribe = vi.mocked(narratorWSManager.unsubscribe);

describe("useChapterLiveStream", () => {
  it("旁听相关频道并完成时调用最新回调,不重绑监听器", () => {
    const handle = { _id: 1 };
    addListener.mockReturnValue(handle);
    subscribe.mockReturnValue({ _id: 2 });
    const onCompleted = vi.fn();
    const latestOnCompleted = vi.fn();
    const { result, rerender, unmount } = renderHook((props) => useChapterLiveStream(props), {
      initialProps: { ...scope, onChapterWriteCompleted: onCompleted },
    });
    expect(addListener).toHaveBeenCalledWith({
      types: ["tool_use_chunk", "tool_started", "tool_completed", "streaming_reset"],
    }, expect.any(Function));
    expect(subscribe).toHaveBeenCalledWith([scope.narratorId]);
    const receive = addListener.mock.calls[0]![1];
    act(() => receive({ ...start, extractedFilePath: filePath }));
    expect(result.current).toMatchObject({ chapterNumber: 12, status: "streaming", content: "" });
    rerender({ ...scope, onChapterWriteCompleted: latestOnCompleted });
    act(() => receive({ ...start, streamingField: text("正文") }));
    expect(result.current?.content).toBe("正文");
    act(() => receive(complete));
    expect(result.current).toBeNull();
    expect(onCompleted).not.toHaveBeenCalled();
    expect(latestOnCompleted).toHaveBeenCalledExactlyOnceWith(12);
    expect(addListener).toHaveBeenCalledTimes(1);
    unmount();
    expect(removeListener).toHaveBeenCalledWith(handle);
    expect(unsubscribe).toHaveBeenCalledWith({ _id: 2 });
  });

  it("订阅本书其他叙述者频道,并按帧里的 subagentNarratorId 追订阅", () => {
    addListener.mockReturnValue({ _id: 1 });
    subscribe.mockReturnValue({ _id: 2 });
    const { unmount } = renderHook((props) => useChapterLiveStream(props), {
      initialProps: { ...scope, watchedNarratorIds: ["leader-1"], onChapterWriteCompleted: vi.fn() },
    });
    expect(subscribe).toHaveBeenCalledWith(["leader-1"]);
    expect(subscribe).toHaveBeenCalledWith([scope.narratorId]);
    const receive = addListener.mock.calls[0]![1];
    // 领导者频道上的父副本揭示写手子代理 → 追订阅其自频道
    act(() => receive({ ...start, narratorId: "leader-1", subagentNarratorId: "writer-9", extractedFilePath: filePath }));
    expect(subscribe).toHaveBeenCalledWith(["writer-9"]);
    expect(subscribe).toHaveBeenCalledTimes(3);
    act(() => receive({ ...start, narratorId: "writer-9", streamingField: text("正文") }));
    unmount();
    // 三个订阅句柄(同一句柄返回)都交还
    expect(unsubscribe).toHaveBeenCalledTimes(3);
  });

  it("切书或切会话时清空预览并丢弃旧监听帧", () => {
    addListener.mockReturnValueOnce({ _id: 1 }).mockReturnValueOnce({ _id: 2 });
    const onChapterWriteCompleted = vi.fn();
    const { result, rerender } = renderHook((props) => useChapterLiveStream(props), {
      initialProps: { ...scope, onChapterWriteCompleted },
    });
    const oldReceive = addListener.mock.calls[0]![1];
    act(() => oldReceive({ ...start, extractedFilePath: filePath }));
    expect(result.current?.bookId).toBe("book-1");
    rerender({ ...scope, bookId: "book-2", narratorId: "narrator-2", onChapterWriteCompleted });
    expect(result.current).toBeNull();
    expect(removeListener).toHaveBeenCalledWith({ _id: 1 });
    act(() => {
      oldReceive(complete);
      oldReceive({ ...start, extractedFilePath: filePath });
    });
    expect(result.current).toBeNull();
    expect(onChapterWriteCompleted).not.toHaveBeenCalled();
    const receive = addListener.mock.calls[1]![1];
    act(() => receive({ ...start, narratorId: "narrator-2", extractedFilePath: filePath }));
    expect(result.current?.bookId).toBe("book-2");
    act(() => receive({ type: "streaming_reset", narratorId: "narrator-2" }));
    expect(onChapterWriteCompleted).toHaveBeenCalledExactlyOnceWith(12);
    expect(result.current).toBeNull();
  });

  it("没有会话时不挂监听；WS 替身不可用时仍可加载编辑器", () => {
    addListener.mockImplementation(() => { throw new TypeError("listener unavailable"); });
    const onChapterWriteCompleted = vi.fn();
    const { result, rerender } = renderHook(({ narratorId }: { narratorId: string | null }) =>
      useChapterLiveStream({ ...scope, narratorId, onChapterWriteCompleted }), { initialProps: { narratorId: null } });
    expect(addListener).not.toHaveBeenCalled();
    rerender({ narratorId: scope.narratorId });
    expect(result.current).toBeNull();
    expect(onChapterWriteCompleted).not.toHaveBeenCalled();
  });

  it("严格拦截外书相对路径:未归属本书订阅集的书写频道连流都不开", () => {
    addListener.mockReturnValue({ _id: 1 });
    subscribe.mockReturnValue({ _id: 2 });
    const { result } = renderHook((props) => useChapterLiveStream(props), {
      initialProps: { ...scope, onChapterWriteCompleted: vi.fn() },
    });
    const receive = addListener.mock.calls[0]![1];
    // 外书叙述者误发同名相对路径帧 → 必须彻底拦截,不开预览,也不让假 subagent 频道路由混淆
    act(() => receive({ ...start, narratorId: "foreign-narrator", subagentNarratorId: "foreign-writer", extractedFilePath: filePath }));
    expect(result.current).toBeNull();
    expect(subscribe).toHaveBeenCalledTimes(1);
    // 本书订阅集内的频道继续正常开流
    act(() => receive({ ...start, extractedFilePath: filePath }));
    expect(result.current).toMatchObject({ chapterNumber: 12, status: "streaming" });
  });

  it("别的书的叙述者完成写类领域工具：不触发 onDomainToolCompleted（防串书）", () => {
    addListener.mockReturnValue({ _id: 1 });
    subscribe.mockReturnValue({ _id: 2 });
    const onDomainToolCompleted = vi.fn();
    const onChapterWriteCompleted = vi.fn();
    const { result } = renderHook((props) => useChapterLiveStream(props), {
      initialProps: { ...scope, onChapterWriteCompleted, onDomainToolCompleted },
    });
    const receive = addListener.mock.calls[0]![1];
    // 外书频道完成 jingwei_write（用线上下划线名）→ 既不派发域同步，也不开写章预览。
    act(() => receive({ type: "tool_completed", narratorId: "foreign-narrator", toolUseId: "jw-foreign", toolName: "jingwei_write" }));
    act(() => receive({ type: "tool_use_chunk", narratorId: "foreign-narrator", toolUseId: "write-foreign", toolName: "Write", extractedFilePath: filePath }));
    expect(onDomainToolCompleted).not.toHaveBeenCalled();
    expect(result.current).toBeNull();
    // 本书频道正常派发。
    act(() => receive({ type: "tool_completed", narratorId: scope.narratorId, toolUseId: "jw-own", toolName: "jingwei_write" }));
    expect(onDomainToolCompleted).toHaveBeenCalledTimes(1);
  });

  it("练笔过长截断仍能按开始帧定位；失败保留摘要，不广播稿件或触发整书重载", () => {
    addListener.mockReturnValue({ _id: 1 });
    subscribe.mockReturnValue({ _id: 2 });
    const onDomainToolCompleted = vi.fn();
    renderHook((props) => useChapterLiveStream(props), {
      initialProps: { ...scope, onChapterWriteCompleted: vi.fn(), onDomainToolCompleted },
    });
    const receive = addListener.mock.calls[0]![1];
    const tool = { narratorId: scope.narratorId, toolName: "book_import", toolUseId: "p1" };
    const draft = { action: "practice_draft", practiceSessionId: "session-a" };
    act(() => receive({ ...tool, type: "tool_started", input: { ...draft, draft: "稿件" } }));
    act(() => receive({ ...tool, type: "tool_completed", status: "success", output: '{"ok":true,"data":…' }));
    expect(onDomainToolCompleted.mock.calls[0]![0]).toMatchObject({ scopes: ["practice"], reloadWorkspace: false, practice: draft });
    const review = { ...draft, action: "practice_review" };
    act(() => receive({ ...tool, toolUseId: "p2", type: "tool_completed", status: "fail",
      output: JSON.stringify({ ok: false, summary: "请补充追问", data: review }) }));
    expect(onDomainToolCompleted.mock.calls[1]![0].practice).toEqual({ ...review, error: "请补充追问" });
    expect(JSON.stringify(onDomainToolCompleted.mock.calls)).not.toContain("稿件");
  });

  it("memory.events 按 tool_started 携带的 input.action 细分派发；只读动作不打扰", () => {
    addListener.mockReturnValue({ _id: 1 });
    subscribe.mockReturnValue({ _id: 2 });
    const onDomainToolCompleted = vi.fn();
    renderHook((props) => useChapterLiveStream(props), {
      initialProps: { ...scope, onChapterWriteCompleted: vi.fn(), onDomainToolCompleted },
    });
    const receive = addListener.mock.calls[0]![1];
    const started = (toolUseId: string, action: string) => ({
      type: "tool_started",
      narratorId: scope.narratorId,
      toolUseId,
      toolName: "memory_events",
      input: { action },
    });
    // 事实写操作 → memory/hooks/jingwei
    act(() => receive(started("mem-1", "undo_fact")));
    act(() => receive({ type: "tool_completed", narratorId: scope.narratorId, toolUseId: "mem-1", toolName: "memory_events" }));
    expect(onDomainToolCompleted).toHaveBeenCalledTimes(1);
    expect(onDomainToolCompleted.mock.calls[0]![0]).toMatchObject({ scopes: ["memory", "hooks", "jingwei"], action: "undo_fact" });
    // 配置更新 → 只派发 memory
    act(() => receive(started("mem-2", "config_update")));
    act(() => receive({ type: "tool_completed", narratorId: scope.narratorId, toolUseId: "mem-2", toolName: "memory_events" }));
    expect(onDomainToolCompleted).toHaveBeenCalledTimes(2);
    expect(onDomainToolCompleted.mock.calls[1]![0]).toMatchObject({ scopes: ["memory"], action: "config_update" });
    // 只读动作 → 完全不派发
    act(() => receive(started("mem-3", "list")));
    act(() => receive({ type: "tool_completed", narratorId: scope.narratorId, toolUseId: "mem-3", toolName: "memory_events" }));
    expect(onDomainToolCompleted).toHaveBeenCalledTimes(2);
    // 没有 tool_started（订阅挂上时工具已在执行）→ 保守派发写操作域
    act(() => receive({ type: "tool_completed", narratorId: scope.narratorId, toolUseId: "mem-4", toolName: "memory_events" }));
    expect(onDomainToolCompleted).toHaveBeenCalledTimes(3);
    expect(onDomainToolCompleted.mock.calls[2]![0]).toMatchObject({ scopes: ["memory", "hooks", "jingwei"] });
    expect(onDomainToolCompleted.mock.calls[2]![0].action).toBeUndefined();
  });

  it("本书写类领域工具完成时按 toolUseId 去重触发 onDomainToolCompleted", () => {
    addListener.mockReturnValue({ _id: 1 });
    subscribe.mockReturnValue({ _id: 2 });
    const onDomainToolCompleted = vi.fn();
    renderHook((props) => useChapterLiveStream(props), {
      initialProps: { ...scope, onChapterWriteCompleted: vi.fn(), onDomainToolCompleted },
    });
    const receive = addListener.mock.calls[0]![1];
    const jingweiComplete = { ...complete, toolUseId: "jw-1", toolName: "jingwei_write" };
    act(() => receive(jingweiComplete));
    expect(onDomainToolCompleted).toHaveBeenCalledTimes(1);
    expect(onDomainToolCompleted.mock.calls[0]![0]).toMatchObject({
      canonicalToolName: "jingwei.write",
      scopes: expect.arrayContaining(["jingwei", "world-map", "outline", "hooks"]),
    });
    // 同一 toolUseId 的双重广播父副本/自副本只消费一次;只读工具不打扰
    act(() => receive({ ...jingweiComplete, narratorId: "other-channel" }));
    act(() => receive({ ...complete, toolUseId: "rd-1", toolName: "memory.read" }));
    expect(onDomainToolCompleted).toHaveBeenCalledTimes(1);
  });
});
