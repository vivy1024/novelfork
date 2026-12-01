/**
 * 编辑器 Tab 续写（幽灵补全）的请求体。
 *
 * 字段与 routes/writing-modes.ts 的 POST /api/books/:bookId/inline-write 读取的字段一一对应：
 * beforeText（光标前文）、chapterNumber（当前章号，进上下文标题）、maxTokens（补全只要一两句）。
 * 以前这里发的是 `context`，后端不认，前文被丢掉、章号默认成第 1 章。
 */

/** 光标前取多少字作为前文。 */
export const TAB_COMPLETE_CONTEXT_CHARS = 500;
/** Tab 补全只要一两句，限制生成长度。 */
export const TAB_COMPLETE_MAX_TOKENS = 80;

export interface TabCompleteRequestBody {
  readonly mode: "continuation";
  readonly beforeText: string;
  readonly chapterNumber?: number;
  readonly maxTokens: number;
}

export function buildTabCompleteRequestBody(
  content: string,
  cursorPosition: number,
  chapterNumber: number | undefined,
): TabCompleteRequestBody {
  const cursor = Math.max(0, Math.min(content.length, Math.trunc(cursorPosition)));
  return {
    mode: "continuation",
    beforeText: content.slice(Math.max(0, cursor - TAB_COMPLETE_CONTEXT_CHARS), cursor),
    ...(typeof chapterNumber === "number" && Number.isSafeInteger(chapterNumber) && chapterNumber > 0 ? { chapterNumber } : {}),
    maxTokens: TAB_COMPLETE_MAX_TOKENS,
  };
}
