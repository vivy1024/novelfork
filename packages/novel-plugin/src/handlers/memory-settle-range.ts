/**
 * memory.settle 的范围补结算实现（传 fromChapter+toChapter）：对历史章节批量/补结算 Narrative Memory。
 * 包装 settleConfirmedChapter，不重写抽取逻辑。
 */

import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { getStorageDatabase } from "@vivy1024/novelfork-core";

import type { ChapterSettlementResult } from "../engine/narrative-memory/settlement-risk-gate.js";
import type { ChapterEventExtractorInput } from "../engine/narrative-memory/chapter-event-extractor.js";
import { readChapterForSettlement } from "./memory-settle-chapter.js";
import { settleConfirmedChapter } from "./chapter-settlement-service.js";
import { purgeTransientNoise, type PurgeTransientResult } from "../engine/narrative-memory/purge-transient.js";
import { refreshNarrativeEntityIndex } from "../engine/narrative-entity/entity-index.js";

export interface MemorySettleRangeInput {
  readonly bookId: string;
  readonly fromChapter: number;
  readonly toChapter: number;
  /** 正文来源：accepted-resources 优先正式资源，否则回落 chapters/*.md */
  readonly source?: "accepted-resources" | "chapter-files";
  readonly dryRun?: boolean;
  /**
   * 结算前清掉范围内旧结算留下的瞬时噪声事件（tier=transient，或无分档且谓词属于情绪/表情/一次性动作）与派生事实。
   * 默认 false；dryRun 时只报告数量。正文未变的章仍会被幂等跳过，清理本身不依赖重新抽取。
   */
  readonly purgeTransient?: boolean;
  readonly bookRoot?: string;
  readonly storage?: StorageDatabase;
  readonly llmExtractor?: ChapterEventExtractorInput["llmExtractor"];
  readonly now?: () => Date;
}

export interface MemorySettleRangeChapterResult {
  readonly chapterNumber: number;
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly reason?: string;
  readonly settlement?: ChapterSettlementResult;
}

export interface MemorySettleRangeResult {
  readonly ok: boolean;
  readonly bookId: string;
  readonly fromChapter: number;
  readonly toChapter: number;
  readonly dryRun: boolean;
  readonly chaptersAttempted: number;
  readonly chaptersSettled: number;
  readonly chaptersSkipped: number;
  readonly chaptersFailed: number;
  readonly totalExtracted: number;
  readonly totalAutoApplied: number;
  readonly totalPending: number;
  readonly results: readonly MemorySettleRangeChapterResult[];
  /** purgeTransient=true 时的清理结果。 */
  readonly purgedTransient?: Pick<PurgeTransientResult, "dryRun" | "events" | "facts">;
  readonly summary: string;
  readonly error?: string;
}

function fail(error: string, summary: string, partial?: Partial<MemorySettleRangeResult>): MemorySettleRangeResult {
  return {
    ok: false,
    bookId: partial?.bookId ?? "",
    fromChapter: partial?.fromChapter ?? 0,
    toChapter: partial?.toChapter ?? 0,
    dryRun: partial?.dryRun ?? false,
    chaptersAttempted: partial?.chaptersAttempted ?? 0,
    chaptersSettled: partial?.chaptersSettled ?? 0,
    chaptersSkipped: partial?.chaptersSkipped ?? 0,
    chaptersFailed: partial?.chaptersFailed ?? 0,
    totalExtracted: partial?.totalExtracted ?? 0,
    totalAutoApplied: partial?.totalAutoApplied ?? 0,
    totalPending: partial?.totalPending ?? 0,
    results: partial?.results ?? [],
    summary,
    error,
  };
}

export async function handleMemorySettleRange(input: MemorySettleRangeInput): Promise<MemorySettleRangeResult> {
  const bookId = input.bookId?.trim();
  if (!bookId) return fail("missing-book-id", "缺少 bookId。");
  if (!input.bookRoot?.trim()) return fail("missing-book-root", "缺少可信 bookRoot，无法读取章节正文。", { bookId });

  const fromChapter = Math.trunc(input.fromChapter);
  const toChapter = Math.trunc(input.toChapter);
  if (!Number.isFinite(fromChapter) || !Number.isFinite(toChapter) || fromChapter < 1 || toChapter < fromChapter) {
    return fail("invalid-range", "fromChapter/toChapter 无效：需满足 1 ≤ from ≤ to。", { bookId, fromChapter, toChapter });
  }
  if (toChapter - fromChapter > 200) {
    return fail("range-too-large", "单次范围补结算最多 200 章，请缩小范围。", { bookId, fromChapter, toChapter });
  }

  const dryRun = Boolean(input.dryRun);
  const storage = input.storage ?? getStorageDatabase();
  const results: MemorySettleRangeChapterResult[] = [];
  let chaptersSettled = 0;
  let chaptersSkipped = 0;
  let chaptersFailed = 0;
  let totalExtracted = 0;
  let totalAutoApplied = 0;
  let totalPending = 0;

  let purged: PurgeTransientResult | undefined;
  if (input.purgeTransient) {
    purged = purgeTransientNoise(storage, { bookId, fromChapter, toChapter, dryRun, ...(input.now ? { now: input.now } : {}) });
    if (!dryRun && purged.events > 0) {
      // 派生事实变了，实体索引（状态流水、关系边）跟着重算；失败不影响清理结果。
      try {
        refreshNarrativeEntityIndex(storage, bookId, { incremental: false });
      } catch {
        // 下一次结算会再刷新。
      }
    }
  }
  const purgeNote = purged
    ? purged.dryRun
      ? `将清理旧瞬时噪声 ${purged.events} 条事件、${purged.facts} 条事实。`
      : `已清理旧瞬时噪声 ${purged.events} 条事件（进回收站可撤销）、${purged.facts} 条事实。`
    : "";

  for (let chapterNumber = fromChapter; chapterNumber <= toChapter; chapterNumber++) {
    const { read, attempt } = await readChapterForSettlement(storage, bookId, input.bookRoot, chapterNumber, dryRun ? null : undefined);

    if (!read.ok || !read.data?.content?.trim()) {
      // 范围中无正文的章只是跳过，不标记为抽取失败。
      attempt?.clear();
      chaptersSkipped += 1;
      results.push({
        chapterNumber,
        ok: false,
        skipped: true,
        reason: read.summary || "章节正文不存在或为空。",
      });
      continue;
    }

    if (dryRun) {
      chaptersSkipped += 1;
      results.push({
        chapterNumber,
        ok: true,
        skipped: true,
        reason: `dryRun：将结算第 ${chapterNumber} 章（${read.data.wordCount} 字）。`,
      });
      continue;
    }

    const settlement = await settleConfirmedChapter(
      {
        bookId,
        chapterId: `settle-range:${bookId}:${chapterNumber}`,
        chapterNumber,
        title: `第${chapterNumber}章`,
        content: read.data.content,
        confirmedAt: (input.now?.() ?? new Date()).toISOString(),
      },
      {
        storage,
        attempt,
        bookRoot: input.bookRoot,
        llmExtractor: input.llmExtractor,
        now: input.now,
      },
    );

    if (settlement.status === "skipped") {
      chaptersSkipped += 1;
      results.push({
        chapterNumber,
        ok: true,
        skipped: true,
        reason: settlement.warnings[0] ?? "跳过结算",
        settlement,
      });
      continue;
    }

    // 单章抽取失败不阻断其余章节：失败章保持未结算，agent 重试同一范围时
    // 幂等门会跳过已结算章，只补失败的那几章。
    if (settlement.status === "failed") {
      chaptersFailed += 1;
      results.push({
        chapterNumber,
        ok: false,
        reason: settlement.explanation?.whatHappened ?? settlement.error ?? "结算失败",
        settlement,
      });
      continue;
    }

    chaptersSettled += 1;
    totalExtracted += settlement.extracted;
    totalAutoApplied += settlement.autoApplied;
    totalPending += settlement.pending;
    results.push({
      chapterNumber,
      ok: true,
      settlement,
    });
  }

  const chaptersAttempted = toChapter - fromChapter + 1;
  return {
    ok: true,
    bookId,
    fromChapter,
    toChapter,
    dryRun,
    chaptersAttempted,
    chaptersSettled,
    chaptersSkipped,
    chaptersFailed,
    totalExtracted,
    totalAutoApplied,
    totalPending,
    results,
    ...(purged ? { purgedTransient: { dryRun: purged.dryRun, events: purged.events, facts: purged.facts } } : {}),
    summary: purgeNote + (dryRun
      ? `dryRun：范围内 ${chaptersAttempted} 章，可结算 ${results.filter((item) => item.reason?.startsWith("dryRun")).length} 章，缺正文 ${results.filter((item) => item.skipped && !item.reason?.startsWith("dryRun")).length} 章。`
      : [
          `已结算 ${chaptersSettled}/${chaptersAttempted} 章：抽取 ${totalExtracted}，直接生效 ${totalAutoApplied}，${totalPending > 0 ? `置信度过低暂未生效 ${totalPending}，` : ""}跳过 ${chaptersSkipped}。`,
          chaptersFailed > 0 ? `失败 ${chaptersFailed} 章（未写入记忆、未登记结算）；重新调用本工具重试，已结算章会被幂等跳过，只补失败章。` : "",
        ].join(" ")),
  };
}
