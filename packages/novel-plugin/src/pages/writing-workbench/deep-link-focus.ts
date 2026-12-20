/**
 * 深链定位焦点（T2.3）：结果卡跳转到目标页面后，把「定位细节」送达目标面板。
 *
 * 与事件一次性广播不同，这里额外缓住最近一次焦点：
 * 目标面板常常是懒挂载（页签切换后才创建），挂载时领取与自己匹配的待办焦点，
 * 就不会出现「事件先飞、面板后到」导致的定位丢失。
 */

export interface DeepLinkFocusDetail {
  readonly type: "outline-volume" | "foreshadow" | "memory-chapter" | "style-preset" | "mechanism" | "workflow-proposal";
  readonly bookId?: string;
  readonly volumeIndex?: number;
  readonly entryId?: string;
  readonly chapterNumber?: number;
  readonly presetId?: string;
  readonly mechanismId?: string;
  /** workflow-proposal：要打开差异审阅的方案。 */
  readonly recipeId?: string;
}

export const DEEP_LINK_FOCUS_EVENT = "novelfork:deep-link-focus";

let pendingFocus: DeepLinkFocusDetail | null = null;

/** 发送一条定位焦点（结果卡深链点击时由工作台发出）。 */
export function emitDeepLinkFocus(detail: DeepLinkFocusDetail): void {
  pendingFocus = detail;
  window.dispatchEvent(new CustomEvent<DeepLinkFocusDetail>(DEEP_LINK_FOCUS_EVENT, { detail }));
}

/** 面板挂载时领取待办焦点：只取类型匹配的，领取后清除，避免重复定位。 */
export function takePendingDeepLinkFocus(type: DeepLinkFocusDetail["type"]): DeepLinkFocusDetail | null {
  if (!pendingFocus || pendingFocus.type !== type) return null;
  const detail = pendingFocus;
  pendingFocus = null;
  return detail;
}

/** 滚动到目标元素并短暂高亮（requestAnimationFrame 等一帧让懒渲染落位）。 */
export function scrollAndFlash(element: Element | null | undefined): void {
  if (!element) return;
  element.scrollIntoView({ block: "center", behavior: "smooth" });
  const el = element as HTMLElement;
  const previous = el.style.boxShadow;
  el.style.transition = "box-shadow 0.4s ease";
  el.style.boxShadow = "0 0 0 2px var(--primary, #6366f1)";
  window.setTimeout(() => {
    el.style.boxShadow = previous;
  }, 1800);
}

/** 在容器内按 testid 后缀定位行（entryId 里可能有冒号等特殊字符，不用选择器转义）。 */
export function findRowByTestId(root: ParentNode, testId: string): Element | null {
  return root.querySelector(`[data-testid="${testId}"]`);
}
