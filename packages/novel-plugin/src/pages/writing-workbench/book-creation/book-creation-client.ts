/**
 * 立书五步状态与对齐提醒的前端读写通道。
 *
 * 与 continuity-check-client 同一套取数样式：后端契约见 src/routes/continuity.ts
 * 与 src/engine/book-creation/state.ts，这里只声明 UI 用到的字段子集。
 * 面板不自己拼路径、不重复实现第二份请求封装；宿主传了 runtimeFetch 时优先走它
 *（Runtime 权限链），否则回退到直连 fetchJson。
 *
 * 纪律提醒：这些接口只做「标脏 / 确认 / 一键对齐」的温和记录，
 * 绝不替作者改稿——下游稿件永远是作者手稿。
 */

import { fetchJson } from "@/hooks/use-api";

/** 立书五步的步骤名（与后端 BOOK_CREATION_STEP_ORDER 一致，前端只引用不重组）。 */
export type BookCreationStepId = "story-core" | "protagonist" | "relationship-web" | "volume-beats" | "chapter-scenes";

export interface BookCreationReminderLite {
  readonly step: BookCreationStepId;
  readonly stepLabel: string;
  readonly summary: string;
  readonly upstreamSteps: readonly BookCreationStepId[];
  readonly markedAt: number;
}

export interface BookCreationStateResponse {
  readonly reminders: readonly BookCreationReminderLite[];
  readonly stepOrder: readonly BookCreationStepId[];
  readonly stepLabels: Readonly<Record<string, string>>;
}

/** 宿主的鉴权 fetch（runtimeFetch 签名：返回已解析 JSON）。 */
export type BookCreationFetchImpl = (input: string, init?: RequestInit) => Promise<unknown>;

export interface BookCreationRequestOptions {
  readonly fetchImpl?: BookCreationFetchImpl;
}

/** 五步状态变化事件：写完编辑或对齐后派发，提醒条监听后自动重拉。 */
export const BOOK_CREATION_CHANGED_EVENT = "novelfork:book-creation-changed";

export function notifyBookCreationChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(BOOK_CREATION_CHANGED_EVENT));
}

function base(bookId: string): string {
  return `/api/books/${encodeURIComponent(bookId)}/book-creation`;
}

async function request<T>(
  path: string,
  init: RequestInit | undefined,
  options: BookCreationRequestOptions,
): Promise<T> {
  if (options.fetchImpl) {
    return (await options.fetchImpl(path, init)) as T;
  }
  return fetchJson<T>(path, init);
}

/** 读五步状态与对齐提醒单。 */
export async function fetchBookCreationState(
  bookId: string,
  options: BookCreationRequestOptions = {},
): Promise<BookCreationStateResponse> {
  return request<BookCreationStateResponse>(base(bookId), undefined, options);
}

/** 记录某步的一次实质修改；后端自动把下游步骤标为待核对。note 是作者向的人话摘要。 */
export async function recordBookCreationEdit(
  bookId: string,
  step: BookCreationStepId,
  input: { readonly note?: string } = {},
  options: BookCreationRequestOptions = {},
): Promise<BookCreationStateResponse> {
  const result = await request<BookCreationStateResponse>(`${base(bookId)}/steps/${step}/edits`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input.note ? { note: input.note } : {}),
  }, options);
  notifyBookCreationChanged();
  return result;
}

/** 一键「标记已对齐」：作者已核对本步与上游的一致性。 */
export async function markBookCreationStepAligned(
  bookId: string,
  step: BookCreationStepId,
  options: BookCreationRequestOptions = {},
): Promise<BookCreationStateResponse> {
  const result = await request<BookCreationStateResponse>(`${base(bookId)}/steps/${step}/mark-aligned`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  }, options);
  notifyBookCreationChanged();
  return result;
}
