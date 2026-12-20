/**
 * 服务端唯一写章状态机（chapter-writing-state）。
 *
 * 设计纪律：
 * - 不新增落盘状态表；每次读取都从已有权威数据源现算：
 *   1. 磁盘章节文件（chapters/**\/*.md）与实际正文字数
 *   2. 章节索引（chapters/index.json）
 *   3. 写章记录里的蓝图（有会话时只看本会话；无会话的 Studio 视图看任一会话，仅显示不放行）
 *   4. 章后结算台账（narrative_chapter_settlement）+ 进程内瞬态运行/失败状态
 *   5. 章节审计时间（chapter_audit_log）
 *   6. 书籍配置（book.json 的 chapterWordCount / countingMode / interactionMode）与高风险待确认事件
 * - 正文页、筹备页、目录侧栏、章后事实页与叙述者统一消费同一套推导结果，杜绝两套口径分裂。
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { getStorageDatabase, resolveLengthCountingMode, type LengthCountingMode } from "@vivy1024/novelfork-core";

import { readChapterFileSummaries } from "../engine/narrative-memory/settlement-freshness.js";
import { countHighRiskPendingNarrativeEvents } from "../engine/narrative-memory/storage.js";
import {
  readChapterSettlementTransient,
  readSettlementVersions,
  type SettlementVersion,
} from "../engine/narrative-memory/settlement-idempotency.js";
import {
  isDiskRegistrationOnly,
  listChapterFiles,
  readChapterIndex,
  type ChapterFileEntry,
  type ChapterIndexRecord,
} from "../engine/writing-resource/chapter-layout.js";
import { checkAuditFreshness } from "./audit-freshness.js";
import type { DiagnosticExplanation } from "./diagnostic-explanation.js";
import { hasBlueprintInAnySession, readWritingSessionRecord } from "./writing-session-record.js";
import {
  renderNarratorDispatchMessage,
  type BookWritingStateSummary,
  type ChapterWritingCommitMode,
  type ChapterWritingIntent,
  type ChapterWritingStage,
  type ChapterWritingState,
  type ChapterWritingStateSummaryItem,
  type NarratorDispatchExtras,
} from "./writing-state-shared.js";

export {
  extractWritingStateFromPreflight,
  renderNarratorDispatchMessage,
  type BookWritingStateSummary,
  type ChapterSettlementErrorInfo,
  type ChapterSettlementViewStatus,
  type ChapterWritingCommitMode,
  type ChapterWritingIntent,
  type ChapterWritingStage,
  type ChapterWritingState,
  type ChapterWritingStateSummaryItem,
  type NarratorDispatchExtras,
} from "./writing-state-shared.js";

export interface ResolveChapterWritingStateInput extends NarratorDispatchExtras {
  readonly bookId: string;
  readonly bookRoot: string;
  readonly chapterNumber: number;
  readonly targetWordCount?: number;
  readonly blueprintApproved?: boolean;
  /** 调用方已选定本次蓝图（如 chapter.commit 读到本会话记录里的蓝图）；未指定则查写章记录。 */
  readonly hasBlueprint?: boolean;
  /**
   * 叙述者会话 id：给了只看本会话写章记录里的蓝图；不给（Studio 状态接口）时看任一会话，
   * 结果只用于显示「某会话已有待提交蓝图」，不据此放行提交。
   */
  readonly sessionId?: string;
  /** 可选覆盖新章建议相对路径（如按卷目录算出的 chapters/卷01/0012_第12章.md）。 */
  readonly suggestedPathOverride?: string;
  readonly storage?: StorageDatabase;
}

// ─── 书籍配置与辅助读取 ───────────────────────────────────────────────────────

interface BookWritingMeta {
  readonly targetWordCount: number;
  readonly countingMode: LengthCountingMode;
  readonly alwaysRequireConfirmation: boolean;
}

async function readBookWritingMeta(bookRoot: string, overrideTarget?: number): Promise<BookWritingMeta> {
  let targetWordCount = typeof overrideTarget === "number" && overrideTarget > 0 ? overrideTarget : 3000;
  let countingMode: LengthCountingMode = "zh_chars";
  let alwaysRequireConfirmation = false;

  try {
    const raw = await readFile(join(bookRoot, "book.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!overrideTarget || overrideTarget <= 0) {
      const configuredWords = Number(parsed.chapterWordCount ?? parsed.wordCountPerChapter ?? 0);
      if (Number.isFinite(configuredWords) && configuredWords >= 300) {
        targetWordCount = Math.round(configuredWords);
      }
    }
    countingMode = parsed.countingMode === "zh_chars" || parsed.countingMode === "en_words"
      ? parsed.countingMode : resolveLengthCountingMode(parsed.language === "en" ? "en" : "zh");
    if (parsed.interactionMode === "strict" || parsed.requireBlueprintConfirmation === true) {
      alwaysRequireConfirmation = true;
    }
  } catch {
    // book.json 缺失或损坏时走稳妥默认值，不抛异常阻塞状态读取
  }

  return { targetWordCount, countingMode, alwaysRequireConfirmation };
}

async function safeListDiskChapters(bookRoot: string): Promise<ChapterFileEntry[]> {
  try {
    return await listChapterFiles(bookRoot);
  } catch {
    return [];
  }
}

async function safeReadChapterIndex(bookRoot: string): Promise<ChapterIndexRecord[]> {
  try {
    return await readChapterIndex(bookRoot);
  } catch {
    return [];
  }
}

function resolveContinueWordThreshold(targetWordCount: number): number {
  return Math.max(300, Math.round(targetWordCount * 0.45));
}

function resolveSettlementState(
  storage: StorageDatabase | undefined,
  bookId: string,
  chapterNumber: number,
  contentFingerprint: string | null,
  record: SettlementVersion | undefined,
): Pick<ChapterWritingState, "settlementStatus" | "settledAt" | "settlementError"> {
  const transient = storage && readChapterSettlementTransient(storage, bookId, chapterNumber, contentFingerprint, record);
  const persisted = !record ? "never-settled" : contentFingerprint === record.contentFingerprint ? "settled" : "stale";
  return {
    settlementStatus: transient ? (transient.error ? "settle-failed" : "settling") : persisted,
    settledAt: record?.settledAt ?? null,
    settlementError: transient?.error ?? null,
  };
}

function isFormallyIndexed(entry: ChapterIndexRecord | null | undefined, settledAt: string | null): boolean {
  // 直接结算过的磁盘手稿也算已有成稿，不因索引来源而开放新章覆盖。
  return settledAt !== null || (entry != null && !isDiskRegistrationOnly(entry));
}

function resolveCommitMode(isIndexed: boolean, wordCount: number, hasBlueprint: boolean): ChapterWritingCommitMode {
  // 仅登记的正文按磁盘草稿处理。没有合法蓝图的已有手稿应走改稿，不要求补造蓝图。
  return isIndexed || (wordCount > 0 && !hasBlueprint) ? "revision" : "new";
}

interface LatestAuditRow {
  readonly auditedAt: string | null;
  readonly contentFingerprint: string | null;
  readonly stale: number | null;
}

function readLatestAuditRecord(storage: StorageDatabase | undefined, bookId: string, chapterNumber: number): LatestAuditRow | null {
  if (!storage) return null;
  try {
    const row = storage.sqlite.prepare(`
      SELECT
        audited_at AS auditedAt,
        content_fingerprint AS contentFingerprint,
        stale
      FROM chapter_audit_log
      WHERE book_id = ? AND chapter_number = ?
      ORDER BY audited_at DESC, id DESC
      LIMIT 1
    `).get(bookId, chapterNumber) as LatestAuditRow | undefined;
    return row ?? null;
  } catch {
    try {
      const fallback = storage.sqlite.prepare(`
        SELECT MAX(audited_at) AS auditedAt
        FROM chapter_audit_log
        WHERE book_id = ? AND chapter_number = ?
      `).get(bookId, chapterNumber) as { auditedAt: string | null } | undefined;
      return fallback?.auditedAt ? { auditedAt: fallback.auditedAt, contentFingerprint: null, stale: null } : null;
    } catch {
      return null;
    }
  }
}

type BookWritingStateInput = Pick<ResolveChapterWritingStateInput, "bookId" | "bookRoot" | "storage" | "targetWordCount">;

/** 同一次 GET 的摘要和详情共用一轮文件读取与只读台账查询，避免两份结果不同步。 */
async function readWritingSnapshot(input: BookWritingStateInput, singleChapter?: number) {
  const storage = input.storage ?? (() => {
    try { return getStorageDatabase(); } catch { return undefined; }
  })();
  const [meta, diskFiles, indexEntries] = await Promise.all([
    readBookWritingMeta(input.bookRoot, input.targetWordCount),
    safeListDiskChapters(input.bookRoot),
    safeReadChapterIndex(input.bookRoot),
  ]);
  const selected = singleChapter === undefined ? diskFiles : diskFiles.filter((file) => file.number === singleChapter).slice(0, 1);
  const summaries = await readChapterFileSummaries(input.bookRoot, selected, {
    countingMode: meta.countingMode,
    // 单章写前校验仍从正文读取，不靠缓存决定能否提交。
    forceReadNumbers: singleChapter === undefined ? undefined : new Set([singleChapter]),
  });
  const records = storage && readSettlementVersions(storage, input.bookId, singleChapter);
  const indexMap = new Map(indexEntries.map((entry) => [entry.number, entry]));
  return { storage, meta, diskFiles, indexMap, summaries, records };
}

export async function resolveChapterWritingState(input: ResolveChapterWritingStateInput): Promise<ChapterWritingState> {
  const chapterNumber = Math.max(1, Math.trunc(input.chapterNumber));
  return chapterWritingState({ ...input, chapterNumber }, await readWritingSnapshot(input, chapterNumber));
}

function chapterWritingState(
  input: ResolveChapterWritingStateInput, snapshot: Awaited<ReturnType<typeof readWritingSnapshot>>,
): ChapterWritingState {
  const { chapterNumber } = input;
  const { storage, meta, diskFiles, indexMap, summaries, records } = snapshot;
  const diskEntry = diskFiles.find((file) => file.number === chapterNumber);
  const indexEntry = indexMap.get(chapterNumber);
  const summary = diskEntry && summaries.get(diskEntry.relativePath);
  const existingWordCount = summary?.wordCount ?? (diskEntry ? indexEntry?.wordCount ?? 0 : 0);
  const resolvedTitle = summary?.title ?? indexEntry?.title ?? diskEntry?.title ?? null;
  const chapterUpdatedAt = indexEntry?.updatedAt ?? summary?.modifiedAt ?? null;

  const chapterPath = diskEntry?.relativePath ?? (indexEntry ? `chapters/${indexEntry.fileName}` : null);
  const padded = String(chapterNumber).padStart(4, "0");
  const suggestedChapterPath = chapterPath ?? input.suggestedPathOverride ?? `chapters/${padded}_第${chapterNumber}章.md`;

  const blueprintSource = resolveBlueprintSource(input, chapterNumber);
  const hasBlueprint = blueprintSource !== null;
  const continueThreshold = resolveContinueWordThreshold(meta.targetWordCount);
  const contentFingerprint = summary?.settlementFingerprint ?? null;
  const settlement = resolveSettlementState(storage, input.bookId, chapterNumber, contentFingerprint, records?.get(chapterNumber));
  const isIndexed = isFormallyIndexed(indexEntry, settlement.settledAt);
  const commitMode = resolveCommitMode(isIndexed, existingWordCount, hasBlueprint);
  const intent: ChapterWritingIntent = existingWordCount <= 0
    ? (isIndexed ? "revise" : "new")
    : (existingWordCount < continueThreshold ? "continue" : "revise");

  // 确认门禁推导：黄金三章（第 1–3 章）且为新写、书级开启严格确认、或存在高风险待确认事实变化
  const confirmationReasons: string[] = [];
  if (meta.alwaysRequireConfirmation) {
    confirmationReasons.push("本书开启了写前人工确认模式");
  }
  if (chapterNumber <= 3 && intent === "new") {
    confirmationReasons.push(`第 ${chapterNumber} 章属于黄金三章关键开篇`);
  }
  if (storage && countHighRiskPendingNarrativeEvents(storage, input.bookId) > 0) {
    confirmationReasons.push("存在未裁决的高风险设定/事实变更");
  }
  const requiresConfirmation = confirmationReasons.length > 0;

  const { settlementStatus } = settlement;
  let stage: ChapterWritingStage;
  if (settlementStatus === "settling") {
    stage = "settling";
  } else if (settlementStatus === "settle-failed") {
    stage = "settle-failed";
  } else if (settlementStatus === "settled") {
    stage = "settled";
  } else if (isIndexed) {
    stage = "committed";
  } else if (existingWordCount > 0) {
    stage = "draft-saved";
  } else if (hasBlueprint) {
    stage = input.blueprintApproved ? "blueprint-approved" : "blueprint-pending";
  } else {
    stage = "prep";
  }

  const latestAudit = readLatestAuditRecord(storage, input.bookId, chapterNumber);
  const auditStale = latestAudit?.auditedAt
    ? Boolean(
      latestAudit.stale === 1
      || (latestAudit.contentFingerprint && contentFingerprint && latestAudit.contentFingerprint !== contentFingerprint)
      || (chapterUpdatedAt && checkAuditFreshness({ chapterUpdatedAt, auditedAt: latestAudit.auditedAt }).freshness === "stale"),
    )
    : false;

  const partialState = {
    chapterNumber,
    chapterPath,
    suggestedChapterPath,
    intent,
    commitMode,
    requiresConfirmation,
    confirmationReasons,
    existingWordCount,
    targetWordCount: meta.targetWordCount,
  };

  const readyPrompt = renderNarratorDispatchMessage(partialState, input);

  return {
    ...partialState,
    title: resolvedTitle,
    isIndexed,
    stage,
    ...settlement,
    auditStale,
    readyPrompt,
    ...(blueprintSource ? { blueprintSource } : {}),
  };
}

function resolveBlueprintSource(
  input: ResolveChapterWritingStateInput,
  chapterNumber: number,
): "this-session" | "some-session" | null {
  if (input.hasBlueprint !== undefined) return input.hasBlueprint ? "this-session" : null;
  if (input.sessionId?.trim()) {
    const verdict = readWritingSessionRecord({ sessionId: input.sessionId, bookId: input.bookId, chapterNumber, bookRoot: input.bookRoot });
    return verdict.ok && verdict.record.sceneSpec && verdict.record.blueprintVersion > 0 ? "this-session" : null;
  }
  return hasBlueprintInAnySession({ bookId: input.bookId, chapterNumber, bookRoot: input.bookRoot }) ? "some-session" : null;
}

/**
 * 推导整本书的已写章节状态摘要（供左栏目录与章后事实页统一消费，防止 index.json 未同步时误报「已写 0 章」）。
 */
export async function resolveBookWritingStateSummary(input: BookWritingStateInput): Promise<BookWritingStateSummary> {
  return (await resolveBookWritingState(input)).summary;
}

export async function resolveBookWritingState(input: BookWritingStateInput, chapterNumber?: number): Promise<{
  summary: BookWritingStateSummary;
  writingState?: ChapterWritingState;
}> {
  const snapshot = await readWritingSnapshot(input);
  const { storage, meta, diskFiles, indexMap, summaries, records } = snapshot;
  const continueThreshold = resolveContinueWordThreshold(meta.targetWordCount);
  const chapters: ChapterWritingStateSummaryItem[] = [];
  for (const file of diskFiles) {
    const body = summaries.get(file.relativePath);
    const words = body?.wordCount ?? indexMap.get(file.number)?.wordCount ?? 0;
    const title = body?.title ?? file.title;
    if (words <= 0 && !indexMap.has(file.number)) continue;

    const settlement = resolveSettlementState(storage, input.bookId, file.number, body?.settlementFingerprint ?? null, records?.get(file.number));
    const isIndexed = isFormallyIndexed(indexMap.get(file.number), settlement.settledAt);
    const intent: ChapterWritingIntent = words < continueThreshold ? "continue" : "revise";
    // 目录视图没有会话：任一会话持有待提交蓝图只影响显示，不放行提交。
    const hasBlueprint = hasBlueprintInAnySession({ bookId: input.bookId, chapterNumber: file.number, bookRoot: input.bookRoot });
    const commitMode = resolveCommitMode(isIndexed, words, hasBlueprint);

    let stage: ChapterWritingStage;
    if (settlement.settlementStatus === "settling") stage = "settling";
    else if (settlement.settlementStatus === "settle-failed") stage = "settle-failed";
    else if (settlement.settlementStatus === "settled") stage = "settled";
    else if (isIndexed) stage = "committed";
    else stage = "draft-saved";

    chapters.push({
      chapterNumber: file.number,
      title,
      chapterPath: file.relativePath,
      wordCount: words,
      isIndexed,
      intent,
      commitMode,
      stage,
      ...settlement,
    });
  }

  chapters.sort((a, b) => a.chapterNumber - b.chapterNumber);
  const maxChapter = chapters.reduce((max, item) => Math.max(max, item.chapterNumber), 0);

  return {
    summary: {
      bookId: input.bookId,
      writtenChapterCount: chapters.filter((item) => item.wordCount > 0).length,
      nextChapterNumber: maxChapter + 1,
      targetWordCount: meta.targetWordCount,
      chapters,
    },
    ...(chapterNumber === undefined ? {} : { writingState: chapterWritingState({ ...input, chapterNumber }, snapshot) }),
  };
}

/**
 * 校验 chapter.commit 请求的 mode 是否与服务端推导的 writingState 一致。
 */
export function validateCommitModeAgainstWritingState(
  requestedMode: "new" | "revision",
  state: Pick<ChapterWritingState, "chapterNumber" | "commitMode" | "existingWordCount" | "isIndexed" | "chapterPath">,
):
  | { readonly ok: true }
  | {
    readonly ok: false;
    readonly error: "commit-mode-mismatch" | "chapter-not-found";
    readonly summary: string;
    readonly explanation: DiagnosticExplanation;
  } {
  if (requestedMode === state.commitMode) {
    return { ok: true };
  }

  if (requestedMode === "new" && state.commitMode === "revision") {
    const explanation: DiagnosticExplanation = {
      whatHappened: `第 ${state.chapterNumber} 章在磁盘上已有正文（${state.existingWordCount} 字${state.isIndexed ? "，且已入库" : ""}），不能再用 mode="new" 当作空白新章覆盖入库。`,
      whyItMatters: "对已有章节使用 mode=\"new\" 会把修订误当成首次新写，既可能覆盖已有章节历史，也会错误触发新章蓝图硬门禁。",
      suggestedAction: `请改用 mode="revision" 调用 chapter.commit（chapterNumber=${state.chapterNumber}${state.chapterPath ? `, filePath="${state.chapterPath}"` : ""}）提交修订并重新结算本章。`,
    };
    return {
      ok: false,
      error: "commit-mode-mismatch",
      summary: `${explanation.whatHappened} ${explanation.suggestedAction}`,
      explanation,
    };
  }

  // 若磁盘已有非空残稿/草稿（即便缓存里有蓝图导致默认 commitMode="new"），显式传 mode="revision" 仍允许走改稿落盘
  if (requestedMode === "revision" && (state.existingWordCount > 0 || state.isIndexed)) {
    return { ok: true };
  }

  const explanation: DiagnosticExplanation = {
    whatHappened: `第 ${state.chapterNumber} 章目前还没有已入库正文（当前字数 ${state.existingWordCount} 字），不能用 mode="revision" 走修稿通道。`,
    whyItMatters: "空白或首次起草的新章若走 mode=\"revision\"，会跳过新章蓝图与召回校验，或在磁盘找不到原章节文件而失败。",
    suggestedAction: `请先完成新章起草，再用 mode="new" 调用 chapter.commit（chapterNumber=${state.chapterNumber}）入库第 ${state.chapterNumber} 章。`,
  };
  return {
    ok: false,
    error: "chapter-not-found",
    summary: `${explanation.whatHappened} ${explanation.suggestedAction}`,
    explanation,
  };
}
