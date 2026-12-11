/**
 * 工作流正文预览的纯辅助函数（无 UI 依赖）。
 * 运行结束后正文候选只留首尾摘录（全文以章节为准）。
 */

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** 运行结束后正文候选只留首尾摘录（全文以章节为准）。 */
export function compactedProsePreview(payload: Record<string, unknown>): string {
  const compacted = record(payload.compacted);
  if (typeof compacted.head !== "string") return "";
  const tail = typeof compacted.tail === "string" && compacted.tail ? `\n……\n${compacted.tail}` : "";
  return `${compacted.head}${tail}\n\n（运行已结束，这一版只保留了开头与结尾，完整正文请看章节）`;
}
