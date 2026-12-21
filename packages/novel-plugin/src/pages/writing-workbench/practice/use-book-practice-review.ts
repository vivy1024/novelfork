import { useEffect, useRef, useSyncExternalStore } from "react";
import { WRITING_PROGRESS_EVENT, type WritingProgressDetail } from "../writing-progress-event";
import type { PracticeSessionDetail } from "./PracticeWorkshopPanel";

interface ReviewRequest {
  round: 1 | 2;
  saved: boolean;
  error?: string;
}

// 单书工坊与沙盒可以互相切换。仅共享当前页面发起的请求，不缓存稿件、点评或个人练笔。
const requests = new Map<string, ReviewRequest>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function publish(key: string, request?: ReviewRequest) {
  if (request) requests.set(key, request);
  else requests.delete(key);
  for (const listener of listeners) listener();
}

function requestKey(bookId: string, id: string) {
  return JSON.stringify([bookId, id]);
}

/** 202 只表示消息入队。先监听再发送，直至目标稿次落盘、工具报错或超时。 */
export function useBookPracticeReview(
  bookId: string | undefined,
  sessionId: string | null,
  detail: PracticeSessionDetail | null,
  refresh: () => Promise<unknown>,
) {
  const key = bookId && sessionId ? requestKey(bookId, sessionId) : "";
  const request = useSyncExternalStore(subscribe, () => requests.get(key));
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const reviewed = detail?.review && detail.id === sessionId ? detail.reviewRound ?? 1 : 0;
  const finished = request && reviewed >= request.round;
  const pending = Boolean(request && !finished && !request.error);

  useEffect(() => {
    if (finished && requests.get(key) === request) publish(key);
  }, [finished, key, request]);

  useEffect(() => {
    if (!bookId || !sessionId) return;
    const receive = (event: Event) => {
      const data = (event as CustomEvent<WritingProgressDetail>).detail;
      if (data?.bookId !== bookId || data.practice?.practiceSessionId !== sessionId) return;
      void refreshRef.current();
    };
    window.addEventListener(WRITING_PROGRESS_EVENT, receive);
    // 重连或切换叙述者时可能漏帧；只在等待期间核对当前会话，不轮询工作区。
    const timer = pending ? setInterval(() => void refreshRef.current(), 15_000) : undefined;
    return () => {
      clearInterval(timer);
      window.removeEventListener(WRITING_PROGRESS_EVENT, receive);
    };
  }, [bookId, sessionId, pending]);

  async function send(id: string, round: 1 | 2, saved: boolean, submit: () => Promise<void> | void) {
    if (!bookId) return;
    const target = requestKey(bookId, id);
    const current = requests.get(target);
    if (current && !current.error && current.round === round) return;
    let active: ReviewRequest = { round, saved };
    publish(target, active);
    const stop = () => {
      clearTimeout(timeout);
      window.removeEventListener(WRITING_PROGRESS_EVENT, handle);
      listeners.delete(check);
    };
    const check = () => { if (requests.get(target) !== active) stop(); };
    const fail = (error: string) => {
      if (requests.get(target) === active) publish(target, { ...active, error });
    };
    const handle = (event: Event) => {
      const data = (event as CustomEvent<WritingProgressDetail>).detail;
      if (data?.bookId !== bookId || data.practice?.practiceSessionId !== id) return;
      if (data.practice.error) {
        fail(data.practice.error);
      } else if (data.practice.action === "practice_draft") {
        active = { ...active, saved: true };
        publish(target, active);
      }
      // 看稿工具成功也等详情确认稿次，避免误把第一稿的旧点评当成复评。
    };
    const timeout = setTimeout(() => fail("暂未收到本稿的点评，请先核对叙述者对话，确认任务已停止后再重试。"), 180_000);
    listeners.add(check);
    window.addEventListener(WRITING_PROGRESS_EVENT, handle);
    try { await submit(); }
    catch (cause) { fail(cause instanceof Error ? cause.message : String(cause)); }
  }

  return { send, pending, error: finished ? undefined : request?.error, saved: !finished && request?.saved === true };
}
