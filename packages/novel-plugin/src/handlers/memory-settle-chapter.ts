/**
 * memory.settle 的单章结算实现：chapter.commit 落盘后自动派发的正常结算路径，也用于重试与改稿重结。
 *
 * 与范围补结算（memory.settle 传 fromChapter+toChapter，实现见 memory-settle-range.ts）的分工：
 * - 单章：一章一次，正文来源必须是**已落盘**的正式章节；是写章闭环的正常步骤。
 * - 范围：补救用，回填历史空洞。
 *
 * 为什么坚持从已落盘正文读取，而不接受调用方传入的正文字符串：
 * 「先保存正文，再更新记忆」的顺序由此变成**数据依赖**而不是代码书写顺序的约定。
 * 章节没落盘 → 这里读不到 → 结算必然失败，不可能出现「记忆里有、正文没有」的错位。
 * 这同时给 P5 结算幂等留出清晰边界：结算的输入只有 (bookId, chapterNumber) 与已落盘正文。
 */

import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { getStorageDatabase } from "@vivy1024/novelfork-core";

import type { ChapterEventExtractorInput } from "../engine/narrative-memory/chapter-event-extractor.js";
import type { ChapterSettlementResult } from "../engine/narrative-memory/settlement-risk-gate.js";
import { handleChapterRead } from "./chapter-read.js";
import { settleConfirmedChapter } from "./chapter-settlement-service.js";
import { chapterContentFingerprint, startChapterSettlementAttempt, type ChapterSettlementAttempt } from "../engine/narrative-memory/settlement-idempotency.js";
import { formatAuthorExplanation } from "./diagnostic-explanation.js";
import { formatForeshadowSuggestionPrompt, formatStoryDecisionNoticePrompt } from "./foreshadow-suggestions.js";

/** 工具名与 renderer 的单一来源；tool-registry 的声明必须与之一致（见 memory-settle-chapter.test.ts）。 */
export const SETTLE_CHAPTER_TOOL_NAME = "memory.settle";
/** 结算结果卡的 renderer（Studio tool-results/registry.tsx 注册为 MemorySettleCard，单章与范围补结算共用）。 */
export const SETTLE_CHAPTER_TOOL_RENDERER = "narrative-memory.settle";

export interface MemorySettleChapterInput {
  readonly bookId: string;
  /** 可信书籍根目录，由宿主绑定注入；不接受模型提供。 */
  readonly bookRoot: string;
  readonly chapterNumber: number;
  readonly title?: string;
  /**
   * 正文未变时强制重新结算。默认 false，即同章同内容会被幂等跳过。
   * 只在上一次抽取确实漏抽/抽错时使用。
   */
  readonly force?: boolean;
  readonly storage?: StorageDatabase;
  /** 网页端先检查模型，整次请求沿用同一个尝试。 */
  readonly attempt?: ChapterSettlementAttempt;
  readonly llmExtractor?: ChapterEventExtractorInput["llmExtractor"];
  /** 角色内核重算用的文本生成能力；缺省时内核重算静默跳过。 */
  readonly kernelGenerateText?: (request: {
    messages: ReadonlyArray<{ role: "system" | "user" | "assistant"; content: string }>;
    temperature?: number;
    maxTokens?: number;
  }) => Promise<{ text: string }>;
  readonly now?: () => Date;
}

export interface MemorySettleChapterResult {
  readonly ok: boolean;
  readonly summary: string;
  readonly error?: string;
  readonly chapterNumber: number;
  readonly settlement?: ChapterSettlementResult;
  /**
   * 重复结算被幂等跳过时为 true。
   * 注意 ok 仍然是 true：这是可预期的正常结果，不是工具调用失败 ——
   * 报成失败会让 agent 无限重试，报成普通成功又会让作者以为记忆被更新过。
   */
  readonly alreadySettled?: boolean;
}

/** 幂等跳过时把 explanation 三段式展开成 summary，面板与叙述者不必按 code 自造文案。 */
function summarizeSettlement(chapterNumber: number, settlement: ChapterSettlementResult): string {
  if (settlement.status === "skipped") {
    if (settlement.skipReason === "already-settled" && settlement.explanation) {
      return formatAuthorExplanation(settlement.explanation);
    }
    return `第${chapterNumber}章未结算：${settlement.warnings[0] ?? "结算被跳过"}。`;
  }
  const resettled = settlement.idempotency?.outcome === "resettled";
  return [
    resettled
      ? `第${chapterNumber}章正文已改写，重新结算完成（第 ${settlement.idempotency?.settlementCount ?? 2} 次）：抽取 ${settlement.extracted} 条事件，`
      : `第${chapterNumber}章章后结算完成：抽取 ${settlement.extracted} 条事件，`,
    `直接应用 ${settlement.autoApplied} 条`,
    settlement.pending > 0 ? `，${settlement.pending} 条置信度过低暂未生效` : "",
    "。",
    resettled && (settlement.idempotency?.authorDecidedPreserved ?? 0) > 0
      ? `已保留你此前裁决过的 ${settlement.idempotency?.authorDecidedPreserved} 条事件。`
      : "",
    formatForeshadowSuggestionPrompt(settlement.suggestedForeshadows, { convergence: settlement.convergencePhase }),
    formatStoryDecisionNoticePrompt(settlement.storyDecisionNotices),
  ].join("");
}

/** 单章、范围共用同一尝试；先登记再异步读盘，迟到的读取异常也只能结束自己的尝试。 */
export async function readChapterForSettlement(
  storage: StorageDatabase, bookId: string, bookRoot: string, chapterNumber: number,
  attempt: ChapterSettlementAttempt | null = startChapterSettlementAttempt(storage, bookId, chapterNumber),
) {
  try {
    const read = await handleChapterRead({ bookId, chapterNumber }, undefined, { bookRoot, storage });
    if (!read.ok || !read.data?.content?.trim()) {
      attempt?.bindContent(read.data ? chapterContentFingerprint(read.data.content) : null);
      attempt?.fail({
        step: "读取已保存正文",
        code: "chapter-not-persisted",
        message: `第${chapterNumber}章没有可读的已保存正文，章后结算无法进行。`,
      });
    }
    return { read, attempt: attempt ?? undefined };
  } catch (error) {
    attempt?.fail({ step: "读取已保存正文", code: "read-failed", message: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

export async function handleMemorySettleChapter(input: MemorySettleChapterInput): Promise<MemorySettleChapterResult> {
  const bookId = input.bookId?.trim();
  const chapterNumber = Math.trunc(input.chapterNumber);

  if (!bookId) {
    return { ok: false, error: "missing-book-id", summary: "缺少 bookId。", chapterNumber };
  }
  if (!input.bookRoot?.trim()) {
    return { ok: false, error: "missing-book-root", summary: "缺少可信 bookRoot，无法读取已落盘正文。", chapterNumber };
  }
  if (!Number.isFinite(chapterNumber) || chapterNumber < 1) {
    return { ok: false, error: "invalid-chapter", summary: "chapterNumber 必须是 ≥1 的整数。", chapterNumber };
  }

  const storage = input.storage ?? getStorageDatabase();

  // 只结算已落盘正文：这一步同时充当「保存先于结算」的硬校验。
  const { read, attempt } = await readChapterForSettlement(storage, bookId, input.bookRoot, chapterNumber, input.attempt);
  if (!read.ok || !read.data?.content?.trim()) {
    return {
      ok: false,
      error: "chapter-not-persisted",
      summary: formatAuthorExplanation({
        whatHappened: `第${chapterNumber}章没有可读的已保存正文，章后结算没法进行。`,
        whyItMatters: "结算只能根据正式章节正文来记；否则记忆会记下正文里并不存在的事实。",
        suggestedAction: `先确认第${chapterNumber}章正文已经保存成功，再让叙述者结算这一章。`,
      }),
      chapterNumber,
    };
  }

  const settlement = await settleConfirmedChapter(
    {
      bookId,
      chapterId: `chapter:${chapterNumber}`,
      chapterNumber,
      title: input.title?.trim() || `第${chapterNumber}章`,
      content: read.data.content,
      confirmedAt: (input.now?.() ?? new Date()).toISOString(),
      ...(input.force ? { force: true } : {}),
    },
    {
      storage,
      attempt,
      bookRoot: input.bookRoot,
      ...(input.llmExtractor ? { llmExtractor: input.llmExtractor } : {}),
      ...(input.kernelGenerateText ? { kernelGenerateText: input.kernelGenerateText } : {}),
      ...(input.now ? { now: input.now } : {}),
    },
  );

  // 抽取失败必须表达成工具失败：agent 看到 ok=false 会二次调用本工具重试。
  // 若报成成功，管线会把「正文已保存但结算没做」藏进提醒里，漏抽更晚才暴露。
  if (settlement.status === "failed") {
    const failSummary = settlement.explanation
      ? formatAuthorExplanation(settlement.explanation)
      : (settlement.warnings[0] ?? "结算失败，请重试。");
    return {
      ok: false,
      error: settlement.error ?? "settlement-failed",
      summary: failSummary,
      chapterNumber,
      settlement,
    };
  }

  const alreadySettled = settlement.status === "skipped" && settlement.skipReason === "already-settled";
  return {
    ok: true,
    summary: summarizeSettlement(chapterNumber, settlement),
    chapterNumber,
    settlement,
    ...(alreadySettled ? { alreadySettled: true } : {}),
  };
}
