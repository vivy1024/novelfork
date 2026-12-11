/**
 * 全书级连续性体检（11 类零 AI 检查 + 单条知情豁免）的前端读写通道。
 *
 * 与 narrative-fact-edits / character-kernel-client 同一套取数样式：
 * 把后端路由与 UI 解耦，面板不自己拼路径、不重复实现第二份请求封装；
 * 读写都走既有的 fetchJson（带 Runtime 认证与后端 explanation 解释透传）。
 *
 * 类型复用引擎契约；前端不加载引擎实现。
 */

import { fetchJson } from "@/hooks/use-api";
import type { ChapterRipplePreview } from "../../engine/book-creation/chapter-ripple";
import type { ContinuityIssue } from "../../engine/continuity/types";

export type { ChapterRippleBlueprint, ChapterRipplePreview } from "../../engine/book-creation/chapter-ripple";
export type ContinuityIssueLite = ContinuityIssue;

export interface ContinuityCheckResultLite {
  readonly issues: readonly ContinuityIssueLite[];
  readonly exempted: readonly ContinuityIssueLite[];
  readonly summary: string;
  readonly stats: Readonly<Record<string, number>>;
  /** 全书是否已完结（server 按 book.json 或 ?completed 判定）。 */
  readonly completed?: boolean;
}

export interface ContinuityExemptionResult {
  readonly exemption?: {
    readonly fingerprint: string;
    readonly kind: string;
    readonly reason: string;
    readonly createdAt: number;
    readonly titleSnapshot?: string;
  };
  readonly summary?: string;
}

function continuityBase(bookId: string): string {
  return `/api/books/${encodeURIComponent(bookId)}/continuity`;
}

export async function fetchContinuityCheck(
  bookId: string,
  options: { readonly completed?: boolean } = {},
): Promise<ContinuityCheckResultLite> {
  const query = options.completed !== undefined ? `?completed=${options.completed ? "true" : "false"}` : "";
  return fetchJson<ContinuityCheckResultLite>(`${continuityBase(bookId)}/check${query}`);
}

export function fetchChapterRipplePreview(
  bookId: string,
  input: { readonly editedChapter: number; readonly previousText?: string; readonly updatedText: string },
): Promise<ChapterRipplePreview> {
  return fetchJson<ChapterRipplePreview>(`${continuityBase(bookId)}/ripple-preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

/** 豁免单条告警。reason 必填（后端同样强校验），没有理由的豁免等于关灯。 */
export async function exemptContinuityIssue(
  bookId: string,
  input: { readonly fingerprint: string; readonly kind: string; readonly reason: string; readonly titleSnapshot?: string },
): Promise<ContinuityExemptionResult> {
  return fetchJson<ContinuityExemptionResult>(`${continuityBase(bookId)}/exemptions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fingerprint: input.fingerprint,
      kind: input.kind,
      reason: input.reason,
      ...(input.titleSnapshot ? { titleSnapshot: input.titleSnapshot } : {}),
    }),
  });
}

/** 取消一条豁免，该条会重新出现在检查里。 */
export async function unexemptContinuityIssue(bookId: string, fingerprint: string): Promise<{ readonly removed?: boolean; readonly summary?: string }> {
  return fetchJson<{ readonly removed?: boolean; readonly summary?: string }>(`${continuityBase(bookId)}/exemptions/remove`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fingerprint }),
  });
}
