import { useCallback, useLayoutEffect, useMemo, useReducer } from "react";
import { resourceNeedsDetailHydration } from "./ResourceDetailLoader";
import type { WorkbenchResourceNode } from "./useWorkbenchResources";

export interface ChapterSnapshot {
  content: string;
  chapterContentHash: string;
  manuscriptId?: string | null;
  summary?: string;
}

export type RestoreChapter = (commitSha: string) => Promise<string>;
export type AcceptSnapshot = (node: WorkbenchResourceNode, content: string, hash: string) => void;

interface DraftOptions {
  ownerId?: string;
  pane?: "split";
  onSnapshot?: AcceptSnapshot;
  restore?: (sha: string, expectedHash: string) => Promise<ChapterSnapshot>;
}
export interface ResourceSaveBaseline {
  readonly expectedHash?: string;
  readonly previousText?: string;
}

export interface ResourceSaveResult {
  readonly contentHash?: string;
}

export type SaveResource = (node: WorkbenchResourceNode, content: string, baseline?: ResourceSaveBaseline) => Promise<void | ResourceSaveResult> | void | ResourceSaveResult;

function chapterContentHash(node: WorkbenchResourceNode | null): string | undefined {
  const hash = node?.metadata?.chapterContentHash;
  return typeof node?.content === "string" && typeof hash === "string" ? hash : undefined;
}

interface SaveSession {
  node: WorkbenchResourceNode | null;
  onSave: SaveResource;
  content: string;
  savedContent: string | null;
  baseHash: string | undefined;
  baseText: string | undefined;
  sourceContent: string | undefined;
  sourceHash: string | undefined;
  revision: number;
  dirty: boolean;
  conflict: boolean;
  error: string | null;
  writable: boolean;
  automatic: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: Promise<void> | null;
  queued: boolean;
  restoring: boolean;
  recovered: boolean;
  backupKey?: string;
  backupError: boolean;
  externalRevision: number;
  notify?: () => void;
}

function clearTimer(session: SaveSession) {
  if (session.timer !== null) clearTimeout(session.timer);
  session.timer = null;
}

/** 只保留本标签页的临时稿。账号不明、没有真实版本的预览均不读写浏览器存储。 */
function backup(session: SaveSession) {
  if (!session.backupKey || !session.notify) return;
  try {
    if (session.dirty) window.sessionStorage.setItem(session.backupKey, JSON.stringify({ content: session.content, hash: session.baseHash }));
    else window.sessionStorage.removeItem(session.backupKey);
    session.backupError = false;
  } catch {
    session.backupError = true;
  }
}

function loadBackup(session: SaveSession, key: string) {
  session.backupKey = key;
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return;
    const draft = JSON.parse(raw);
    if (typeof draft?.content !== "string" || typeof draft.hash !== "string" || draft.content === session.content) {
      window.sessionStorage.removeItem(key);
      return;
    }
    // 即使磁盘基准没变也先交给作者核对，绝不自动提交浏览器残留的旧稿。
    session.content = draft.content;
    session.dirty = session.conflict = session.recovered = true;
    session.externalRevision++;
  } catch {
    session.backupError = true;
  }
}

function adopt(session: SaveSession, latest: ChapterSnapshot, content: string) {
  clearTimer(session);
  session.baseText = session.savedContent = latest.content;
  session.baseHash = latest.chapterContentHash;
  session.content = content;
  session.dirty = content !== latest.content;
  session.error = null;
  session.recovered = session.conflict = false;
  session.revision++;
  session.externalRevision++;
  backup(session);
  session.notify?.();
}
function flush(session: SaveSession): Promise<void> {
  clearTimer(session);
  if (!session.writable || !session.node || !session.dirty || session.conflict || session.restoring) return Promise.resolve();
  session.queued = true;
  if (session.inFlight) return session.inFlight;

  // 同步占住在途槽位，连按保存或防抖到期都只能排队，不能并发覆盖同一章节。
  session.inFlight = Promise.resolve().then(async () => {
    while (session.queued && session.dirty && session.writable && session.node) {
      session.queued = false;
      const snapshot = {
        node: { ...session.node, ...(session.node.metadata ? { metadata: { ...session.node.metadata } } : {}) },
        content: session.content,
        revision: session.revision,
        baseline: session.baseHash === undefined ? undefined : {
          expectedHash: session.baseHash,
          ...(session.baseText !== undefined ? { previousText: session.baseText } : {}),
        },
        onSave: session.onSave,
      };
      session.error = null;
      session.notify?.();
      try {
        const saved = await (snapshot.baseline === undefined
          ? snapshot.onSave(snapshot.node, snapshot.content)
          : snapshot.onSave(snapshot.node, snapshot.content, snapshot.baseline));
        session.savedContent = snapshot.content;
        session.baseText = snapshot.content;
        session.baseHash = saved?.contentHash;
        session.conflict = false;
        session.dirty = session.revision !== snapshot.revision && session.content !== snapshot.content;
      } catch (cause) {
        // 冲突时维持旧基准，不用服务器的新指纹替脏稿解锁；其他失败保留手动重试。
        session.conflict = cause instanceof Error && "code" in cause && cause.code === "CHAPTER_CONTENT_CONFLICT";
        if (!session.conflict) session.savedContent = null;
        session.error = cause instanceof Error ? cause.message : String(cause);
        session.dirty = true;
        session.queued = false;
        clearTimer(session);
      }
      backup(session);
      session.notify?.();
    }
  }).finally(() => {
    session.inFlight = null;
    session.notify?.();
  });
  session.notify?.();
  return session.inFlight;
}

/** 真实画布的保存状态：每本书/资源独立会话，保存响应只推进发出的正文快照。 */
export function useResourceAutosave(
  node: WorkbenchResourceNode | null,
  bookId: string | undefined,
  onSave: SaveResource,
  options: DraftOptions = {},
) {
  const [, render] = useReducer((value: number) => value + 1, 0);
  // 同号同路径换稿也必须撤销旧稿防抖、重建编辑会话，不能只隔离存储键。
  const locationKey = JSON.stringify([options.ownerId, options.pane, bookId ?? node?.metadata?.bookId, node?.id, node?.path, node?.metadata?.filePath]);
  const resourceKey = `${locationKey}:${String(node?.metadata?.manuscriptId ?? "original")}`;
  const session = useMemo<SaveSession>(() => ({
    node, onSave,
    content: node?.content ?? "",
    savedContent: node?.content ?? "",
    baseHash: chapterContentHash(node),
    baseText: node?.content,
    sourceContent: node?.content,
    sourceHash: chapterContentHash(node),
    revision: 0,
    restoring: false, recovered: false, backupError: false, externalRevision: 0,
    dirty: false,
    conflict: false,
    error: null,
    writable: false,
    automatic: false,
    timer: null,
    inFlight: null,
    queued: false,
    // 同一身份的服务端刷新由下方 effect 合并，不能重建本地草稿。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [resourceKey]);

  useLayoutEffect(() => {
    session.notify = render;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!session.dirty && !session.inFlight && !session.restoring) return;
      // 页面关闭不能等待异步保存，只请求浏览器显示离开确认。
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", warnBeforeUnload);
      session.notify = undefined;
      clearTimer(session);
      session.queued = false;
      // 已发出的请求仍属于旧会话；卸载后不再启动排队写入或更新新画布。
    };
  }, [session]);

  useLayoutEffect(() => {
    session.node = node;
    session.onSave = onSave;
    session.writable = !!node && node.capabilities.edit && !node.capabilities.readonly
      && !node.capabilities.unsupported && !resourceNeedsDetailHydration(node);
    session.automatic = !!node && (node.kind === "chapter" || node.metadata?.isChapter === true);
    if (!session.writable) {
      clearTimer(session);
      session.queued = false;
    }
    const sourceHash = chapterContentHash(node);
    if (session.sourceContent !== node?.content || session.sourceHash !== sourceHash) {
      session.sourceContent = node?.content;
      session.sourceHash = sourceHash;
      // 保存回包、资源树刷新都可能返回较旧的正文，不能覆盖在途请求或未保存输入的基准。
      if (!session.dirty && !session.inFlight && !session.restoring) {
        session.content = node?.content ?? "";
        session.savedContent = session.content;
        session.baseText = node?.content;
        session.baseHash = sourceHash;
        session.revision += 1;
        session.externalRevision += 1;
        render();
      }
    }
    if (options.ownerId && bookId && session.automatic && session.writable && session.baseHash) {
      if (!session.backupKey) {
        loadBackup(session, `novelfork:chapter-draft:v1:${resourceKey}`);
        if (session.recovered || session.backupError) render();
      }
    }
  }, [node, onSave, session, bookId, options.ownerId, resourceKey]);

  const setContent = useCallback((content: string) => {
    if (!session.writable || content === session.content) return;
    session.content = content;
    session.revision += 1;
    // 即使撤回到旧基准，在途写入仍可能改变磁盘，必须等它结束再核对。
    session.dirty = session.conflict || session.restoring || !!session.inFlight || content !== session.savedContent;
    if (!session.conflict) session.error = null;
    clearTimer(session);
    backup(session);
    if (session.automatic && session.dirty && !session.conflict && !session.restoring) {
      session.timer = setTimeout(() => { void flush(session); }, 3000);
    }
    session.notify?.();
  }, [session]);

  const forgetDraft = useCallback(() => {
    if (!session.backupKey || !session.notify) return;
    clearTimer(session);
    session.queued = false;
    try { window.sessionStorage.removeItem(session.backupKey); } catch { /* 存储不可用时仍可离开 */ }
    session.backupKey = undefined;
  }, [session]);
  const save = useCallback(() => flush(session), [session]);
  const flushAndVerify = useCallback(async (): Promise<boolean> => {
    await flush(session);
    return !session.dirty && !session.conflict && !session.error;
  }, [session]);
  const setSaveError = useCallback((error: string) => {
    session.error = error;
    session.notify?.();
  }, [session]);

  const restoreChapter: RestoreChapter = async (sha) => {
    if (!options.restore || !session.writable || !session.baseHash || session.dirty || session.inFlight || session.restoring) {
      throw new Error("请先保存或核对当前稿，再恢复历史版本。");
    }
    const revision = session.revision;
    session.restoring = true;
    session.notify?.();
    try {
      const snapshot = await options.restore(sha, session.baseHash);
      if (!session.notify || !session.node) return "";
      if (typeof snapshot.content !== "string" || !snapshot.chapterContentHash) throw new Error("未取得恢复后的完整版本，请重新读取本章。");
      options.onSnapshot?.(session.node, snapshot.content, snapshot.chapterContentHash);
      if (session.revision !== revision) {
        session.conflict = session.dirty = true;
        session.error = "恢复期间有新输入，请核对两份正文。";
        backup(session);
        return "已恢复历史版本，恢复期间的输入仍留在稿纸上。";
      }
      adopt(session, snapshot, snapshot.content);
      return snapshot.summary ?? "已恢复历史版本，已生成新的恢复记录。";
    } catch (error) {
      if (error instanceof Error && "status" in error && error.status === 409) {
        session.conflict = session.dirty = true;
        session.error = error.message;
        backup(session);
      }
      throw error;
    } finally {
      session.restoring = false;
      session.notify?.();
    }
  };

  const resolveConflict = (latest: ChapterSnapshot, discard: boolean) => {
    if (!session.notify || !session.writable || !session.node || !session.conflict || session.inFlight || session.restoring || !latest.chapterContentHash) return;
    adopt(session, latest, discard ? latest.content : session.content);
    if (session.dirty) void flush(session);
    else {
      const node = latest.manuscriptId === undefined ? session.node : {
        ...session.node, metadata: { ...session.node.metadata, manuscriptId: latest.manuscriptId },
      };
      options.onSnapshot?.(node, latest.content, latest.chapterContentHash);
    }
  };

  // 详情刚到时，本次渲染的草稿仍是上一版；布局效应合入后才可消费原文定位。
  const sourcePending = session.sourceContent !== node?.content && !session.dirty && !session.inFlight && !session.restoring;
  return { resourceKey, forgetDraft, sourcePending, content: session.content, dirty: session.dirty, saving: !!session.inFlight || session.restoring,
    saveError: session.error, saveConflict: session.conflict, setContent, save, flushAndVerify, setSaveError,
    recovered: session.recovered, backupError: session.backupError, externalRevision: session.externalRevision,
    restoreChapter: session.baseHash && !session.dirty && !session.inFlight && !session.restoring ? restoreChapter : undefined,
    resolveConflict };
}
