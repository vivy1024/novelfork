/**
 * 写作进度与领域同步事件：章节保存 / 管线写章 / 章后结算 / 27+ 叙述者写类工具完成后派发。
 * 侧栏、地图、大纲、伏笔、角色卡、拆书与写作视图监听后按需防抖重拉数据，不卸载工作台。
 */
export const WRITING_PROGRESS_EVENT = "novelfork:writing-progress";

export type WritingProgressScope =
  | "all"
  | "chapter"
  | "jingwei"
  | "world-map"
  | "outline"
  | "hooks"
  | "memory"
  | "style"
  | "dissect"
  | "practice"
  | "mechanism"
  | "prep"
  | "workflow"
  | "media"
  | "settings";

export interface WritingProgressDetail {
  readonly reason: string;
  readonly bookId?: string;
  /** 变动的业务域集合；缺省或含 "all" 时唤醒本书全部监听面板。 */
  readonly scopes?: readonly WritingProgressScope[];
  /** 触发刷新的叙述者工具名（规范名或线上名，可选）。 */
  readonly toolName?: string;
  /** 仅转发定位交稿所需的信息，稿件与看稿正文由受控详情路由读取。 */
  readonly practice?: {
    readonly action: "practice_draft" | "practice_review";
    readonly practiceSessionId: string;
    readonly error?: string;
  };
}

export function dispatchWritingProgress(detail: WritingProgressDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(WRITING_PROGRESS_EVENT, { detail }));
}

export function writingProgressBookId(event: Event): string | undefined {
  const detail = (event as CustomEvent<WritingProgressDetail>).detail;
  const bookId = detail?.bookId;
  return typeof bookId === "string" && bookId.trim() ? bookId.trim() : undefined;
}

export function writingProgressMatchesScope(
  event: Event,
  acceptedScopes?: readonly WritingProgressScope[],
): boolean {
  if (!acceptedScopes || acceptedScopes.length === 0 || acceptedScopes.includes("all")) {
    return true;
  }
  const detail = (event as CustomEvent<WritingProgressDetail>).detail;
  const scopes = detail?.scopes;
  if (!scopes || scopes.length === 0 || scopes.includes("all")) {
    return true;
  }
  return scopes.some((scope) => acceptedScopes.includes(scope));
}
