import { useEffect, useRef } from "react";

import {
  WRITING_PROGRESS_EVENT,
  writingProgressBookId,
  writingProgressMatchesScope,
  type WritingProgressScope,
} from "./writing-progress-event";

export interface UseWritingProgressRefreshOptions {
  /** 只响应命中的业务域（缺省响应本书所有写作/工具变更；未带 scopes 的广播始终全量响应）。 */
  readonly scopes?: readonly WritingProgressScope[];
  /** 合并高频连续工具完成帧的防抖毫秒数（默认 0 保持同步单测兼容，复杂面板可传 120）。 */
  readonly debounceMs?: number;
}

/** 写章/结算/叙述者领域工具变更后只重拉对应面板数据；bookId 不匹配时忽略（全局拆书面板可传 "*" 监听全书架）。 */
export function useWritingProgressRefresh(
  bookId: string | undefined,
  onProgress: () => void,
  options?: UseWritingProgressRefreshOptions,
): void {
  const callbackRef = useRef(onProgress);
  callbackRef.current = onProgress;
  const scopesKey = options?.scopes ? options.scopes.join("|") : "";
  const debounceMs = options?.debounceMs ?? 0;

  useEffect(() => {
    if (!bookId) return;
    const acceptedScopes = scopesKey
      ? (scopesKey.split("|") as WritingProgressScope[])
      : undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const handler = (event: Event) => {
      const eventBookId = writingProgressBookId(event);
      if (bookId !== "*" && eventBookId && eventBookId !== bookId) return;
      if (!writingProgressMatchesScope(event, acceptedScopes)) return;
      if (debounceMs > 0) {
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          callbackRef.current();
        }, debounceMs);
        return;
      }
      callbackRef.current();
    };
    window.addEventListener(WRITING_PROGRESS_EVENT, handler);
    return () => {
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener(WRITING_PROGRESS_EVENT, handler);
    };
  }, [bookId, debounceMs, scopesKey]);
}
