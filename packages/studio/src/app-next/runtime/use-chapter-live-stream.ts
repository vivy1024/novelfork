import { useEffect, useMemo, useRef, useState } from "react";
import {
  narratorWSManager,
  type NarratorWsListenerHandle,
  type NarratorWsSubscriptionHandle,
} from "@vivy1024/narrafork-runtime-bridge/frontend/narrator-ws";

import { chapterNumberFromRuntimeFilePath } from "./chapter-file-open";
import {
  resolveCompletedDomainToolSync,
  type CompletedDomainToolSyncEvent,
} from "./domain-tool-sync";

export interface LiveChapterStreamState {
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly title: string;
  readonly filePath: string;
  readonly toolName: "Write" | "Edit";
  readonly toolUseId: string;
  readonly content: string;
  readonly status: "streaming" | "completing";
  readonly startedAt: number;
}

type WriteBuffer = Pick<LiveChapterStreamState, "content" | "status">;

interface ChapterStreamMachine {
  readonly streams: ReadonlyMap<string, LiveChapterStreamState>;
  readonly pendingWrites: ReadonlyMap<string, WriteBuffer>;
}

interface ChapterStreamScope {
  readonly bookId: string;
  readonly narratorId: string | null | undefined;
  readonly bookRoot?: string | null;
}

interface ChapterStreamTransition {
  readonly state: ChapterStreamMachine;
  readonly completedChapterNumbers: readonly number[];
}

const EMPTY_BUFFER: WriteBuffer = { content: "", status: "streaming" };
const EMPTY_MACHINE: ChapterStreamMachine = { streams: new Map(), pendingWrites: new Map() };
// JSON 字段没有固定顺序；限量等候尚未识别路径的 Write，不为任意文件积攒整份正文。
const MAX_PENDING_WRITE_CHARS = 64 * 1024;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

/** 只读消费 Runtime 帧；完成通知作为返回值，不能在 reducer 内触发刷新。 */
export function reduceChapterLiveStreamEvent(
  state: ChapterStreamMachine = EMPTY_MACHINE,
  frame: Record<string, unknown>,
  scope: ChapterStreamScope,
  now: number,
): ChapterStreamTransition {
  const unchanged = { state, completedChapterNumbers: [] };
  if (!scope.narratorId) return unchanged;
  // 帧可能来自绑定频道,也可能来自本书其他叙述者 / 写手子代理的频道(订阅侧负责送达)。
  // 跨频道归属不按 frame.narratorId 过滤:父副本里它是目标频道,自副本里它是子代理 id;
  // 真正的边界由章节路径(必须落在本书 bookRoot)与已跟踪的 toolUseId 裁决。
  if (frame.type === "streaming_reset") {
    if (frame.narratorId !== scope.narratorId) return unchanged;
    return {
      state: EMPTY_MACHINE,
      completedChapterNumbers: [...new Set([...state.streams.values()].map((stream) => stream.chapterNumber))],
    };
  }

  const { toolUseId, toolName } = frame;
  if (typeof toolUseId !== "string" || !toolUseId) return unchanged;
  const current = state.streams.get(toolUseId);
  const pending = state.pendingWrites.get(toolUseId);
  const forget = (completedChapterNumbers: readonly number[] = []): ChapterStreamTransition => {
    if (!current && !pending) return unchanged;
    const streams = new Map(state.streams);
    const pendingWrites = new Map(state.pendingWrites);
    streams.delete(toolUseId);
    pendingWrites.delete(toolUseId);
    return { state: { streams, pendingWrites }, completedChapterNumbers };
  };
  // toolUseId 全局唯一:任何频道上的完成帧都能关闭对应流,未跟踪的 id 直接忽略。
  if (frame.type === "tool_completed") return forget(current ? [current.chapterNumber] : []);
  // 其余帧:只收 Write/Edit 的输入流;未识别路径的先限量缓冲,路径出界即丢弃。
  if (frame.type !== "tool_use_chunk" || (toolName !== "Write" && toolName !== "Edit")) return unchanged;

  const extractedPath = frame.extractedFilePath;
  const fieldPath = asRecord(frame.extractedFields)?.file_path;
  const filePath = (typeof extractedPath === "string" && extractedPath)
    || (typeof fieldPath === "string" && fieldPath)
    || current?.filePath;
  const chapterNumber = filePath ? chapterNumberFromRuntimeFilePath(filePath, scope.bookRoot) : null;
  if (filePath && chapterNumber === null) return forget();

  const field = asRecord(frame.streamingField);
  const previous = current ?? pending ?? EMPTY_BUFFER;
  let { content, status } = previous;
  if (field?.name === (toolName === "Write" ? "content" : "new_string") && typeof field.delta === "string") {
    if (toolName === "Write") content = (field.startsField === true ? "" : content) + field.delta;
    status = field.complete === true ? "completing" : "streaming";
  }

  if (!filePath || chapterNumber === null) {
    if (toolName === "Edit" || (content === previous.content && status === previous.status)) return unchanged;
    return {
      state: {
        ...state,
        pendingWrites: new Map(state.pendingWrites).set(toolUseId, { content: content.slice(0, MAX_PENDING_WRITE_CHARS), status }),
      },
      completedChapterNumbers: [],
    };
  }
  if (current?.filePath === filePath && current.content === content && current.status === status) return unchanged;

  const fileName = filePath.split(/[\\/]/u).at(-1) ?? "";
  const title = /^\d{1,9}[_-](.+)\.md$/iu.exec(fileName)?.[1]?.trim() || `第${chapterNumber}章`;
  const streams = new Map(state.streams).set(toolUseId, {
    bookId: scope.bookId,
    chapterNumber,
    title,
    filePath,
    toolName,
    toolUseId,
    content,
    status,
    startedAt: current?.startedAt ?? now,
  });
  const pendingWrites = pending ? new Map(state.pendingWrites) : null;
  pendingWrites?.delete(toolUseId);
  return { state: { streams, pendingWrites: pendingWrites ?? state.pendingWrites }, completedChapterNumbers: [] };
}

function visibleStream(state: ChapterStreamMachine): LiveChapterStreamState | null {
  let write: LiveChapterStreamState | null = null;
  let edit: LiveChapterStreamState | null = null;
  for (const stream of state.streams.values()) {
    if (stream.toolName === "Write") write = stream;
    else edit = stream;
  }
  return write ?? edit;
}

interface UseChapterLiveStreamOptions extends ChapterStreamScope {
  /**
   * 本书其他叙述者(如工作流领导者)的频道:写手子代理的帧经双广播送到
   * 其直接父频道,不追订阅这些频道就永远看不到别人的写章。
   */
  readonly watchedNarratorIds?: readonly string[];
  readonly onChapterWriteCompleted: (chapterNumber: number) => void;
  /** 本书叙述者或子代理完成写类领域工具时触发（按 toolUseId 去重）。 */
  readonly onDomainToolCompleted?: (event: CompletedDomainToolSyncEvent) => void;
}

export function useChapterLiveStream({
  bookId,
  narratorId,
  bookRoot,
  watchedNarratorIds,
  onChapterWriteCompleted,
  onDomainToolCompleted,
}: UseChapterLiveStreamOptions): LiveChapterStreamState | null {
  const scope = useMemo(() => ({ bookId, narratorId, bookRoot }), [bookId, narratorId, bookRoot]);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const onCompleted = useRef(onChapterWriteCompleted);
  onCompleted.current = onChapterWriteCompleted;
  const onDomainCompleted = useRef(onDomainToolCompleted);
  onDomainCompleted.current = onDomainToolCompleted;
  // narratorId 是 nanoid([A-Za-z0-9_-]),不会含 "|"。
  const watchedKey = (watchedNarratorIds ?? []).join("|");
  const [published, setPublished] = useState<{ scope: ChapterStreamScope; stream: LiveChapterStreamState | null } | null>(null);

  useEffect(() => {
    setPublished(null);
    if (!scope.narratorId) return;
    let state = EMPTY_MACHINE;
    let visible: LiveChapterStreamState | null = null;
    let disposed = false;
    let handle: NarratorWsListenerHandle;
    const subscriptions: NarratorWsSubscriptionHandle[] = [];
    const subscribed = new Set<string>();
    const handledDomainToolIds = new Set<string>();
    // tool_completed 帧不带入参；流式参数帧的 extractedFields 才带 action（memory.events 等按 action 细分派发）。
    const toolInputActions = new Map<string, { action: string; practiceSessionId?: string }>();
    const subscribeTo = (id: string | null | undefined) => {
      if (!id || subscribed.has(id) || disposed) return;
      subscribed.add(id);
      try {
        subscriptions.push(narratorWSManager.subscribe([id]));
      } catch {
        // 轻量宿主或测试替身可能没有 WS 管理器;原有工作区刷新仍可用。
      }
    };
    try {
      // list 级订阅只引实时帧:不动 Dock 的消息游标,也不拉快照;引用计数互不干扰。
      // 绑定频道覆盖主会话与其直属子代理的父副本;watched 频道覆盖其他本书叙述者
      // (工作流领导者)的直属子代理;再按帧里的 subagentNarratorId 逐层追订阅,
      // 拿到子代理自副本——只有自副本带 streamingField 正文增量。
      for (const id of watchedKey ? watchedKey.split("|") : []) subscribeTo(id);
      subscribeTo(scope.narratorId);
      handle = narratorWSManager.addListener({
        types: ["tool_use_chunk", "tool_started", "tool_completed", "streaming_reset"],
      }, (frame) => {
        if (disposed || currentScope.current !== scope) return;
        const frameNarratorId = typeof frame.narratorId === "string" ? frame.narratorId : null;
        const frameToolUseId = typeof frame.toolUseId === "string" ? frame.toolUseId : null;
        const alreadyTrackedTool = Boolean(
          frameToolUseId && (state.streams.has(frameToolUseId) || state.pendingWrites.has(frameToolUseId)),
        );
        // 严格防串书:全局 WS 单例会收到其他已打开书籍会话的帧;只有发送频道已归属本书订阅集
        // (或关闭本机已建档的 toolUseId)时才放行,杜绝外书相对路径 chapters/... 自动开错稿纸或跨书误追订阅。
        if (frameNarratorId && !subscribed.has(frameNarratorId) && !alreadyTrackedTool) {
          return;
        }
        const subagentId = frame.subagentNarratorId;
        if (typeof subagentId === "string" && (!frameNarratorId || subscribed.has(frameNarratorId))) {
          subscribeTo(subagentId);
        }
        // 记录工具的 action 入参：tool_started 帧携带完整 input；
        // 流式参数帧的 extractedFields（未来若开放非 file 字段）与块元数据作为后备来源。
        if (frameToolUseId && (frame.type === "tool_started" || frame.type === "tool_use_chunk")) {
          const input = frame.input && typeof frame.input === "object" ? frame.input as Record<string, unknown> : undefined;
          const extracted = frame.extractedFields && typeof frame.extractedFields === "object"
            ? frame.extractedFields as Record<string, unknown>
            : undefined;
          const action = typeof input?.action === "string" && input.action.trim()
            ? input.action.trim()
            : typeof extracted?.action === "string" ? extracted.action.trim() : "";
          if (action) {
            // 只保留定位信息；看稿协议或稿件太长时，完成帧的 JSON 会被截断。
            const id = input?.practiceSessionId ?? extracted?.practiceSessionId;
            toolInputActions.set(frameToolUseId, {
              action,
              ...(typeof id === "string" ? { practiceSessionId: id } : {}),
            });
            if (toolInputActions.size > 512) {
              const oldest = toolInputActions.keys().next().value;
              if (oldest) toolInputActions.delete(oldest);
            }
          }
        }
        if (frame.type === "tool_completed" && (!frameNarratorId || subscribed.has(frameNarratorId))) {
          const trackedAction = frameToolUseId ? toolInputActions.get(frameToolUseId) : undefined;
          if (frameToolUseId) toolInputActions.delete(frameToolUseId);
          const domainEvent = resolveCompletedDomainToolSync(
            frame.toolName,
            frameToolUseId,
            { input: trackedAction, output: frame.output, status: frame.status },
          );
          if (domainEvent && !handledDomainToolIds.has(domainEvent.toolUseId)) {
            handledDomainToolIds.add(domainEvent.toolUseId);
            if (handledDomainToolIds.size > 512) {
              const oldest = handledDomainToolIds.values().next().value;
              if (oldest) handledDomainToolIds.delete(oldest);
            }
            onDomainCompleted.current?.(domainEvent);
          }
        }
        const transition = reduceChapterLiveStreamEvent(state, frame, scope, Date.now());
        state = transition.state;
        const next = visibleStream(state);
        if (next !== visible) {
          visible = next;
          setPublished({ scope, stream: next });
        }
        for (const chapterNumber of transition.completedChapterNumbers) {
          onCompleted.current(chapterNumber);
        }
      });
    } catch {
      // 轻量宿主或测试替身可能没有 WS 管理器;原有工作区刷新仍可用。
      for (const sub of subscriptions) {
        try { narratorWSManager.unsubscribe(sub); } catch { /* 测试替身可能未实现清理。 */ }
      }
      return;
    }
    return () => {
      disposed = true;
      try { narratorWSManager.removeListener(handle); } catch { /* 测试替身可能未实现清理。 */ }
      for (const sub of subscriptions) {
        try { narratorWSManager.unsubscribe(sub); } catch { /* 测试替身可能未实现清理。 */ }
      }
    };
  }, [scope, watchedKey]);

  return published?.scope === scope ? published.stream : null;
}
