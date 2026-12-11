/**
 * 服务端唯一写章状态机（chapter-writing-state）。
 *
 * 设计纪律：
 * - 不新增落盘状态表；每次读取都从已有权威数据源现算：
 *   1. 磁盘章节文件（chapters/**\/*.md）与实际正文字数
 *   2. 章节索引（chapters/index.json）
 *   3. 当前会话蓝图缓存（getCachedSceneSpec）
 *   4. 章后结算台账（narrative_chapter_settlement）+ 进程内瞬态运行/失败状态
 *   5. 章节审计时间（chapter_audit_log）
 *   6. 书籍配置（book.json 的 chapterWordCount / countingMode / interactionMode）与高风险待确认事件
 * - 正文页、筹备页、目录侧栏、章后事实页与叙述者统一消费同一套推导结果，杜绝两套口径分裂。
 */

import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { getStorageDatabase } from "@vivy1024/novelfork-core";

import {
  chapterContentFingerprint,
  readChapterSettlementRecord,
} from "../engine/narrative-memory/settlement-idempotency.js";
import {
  chapterTitleFromContent,
  chapterWordCount,
  isDiskRegistrationOnly,
  listChapterFiles,
  readChapterIndex,
  type ChapterFileEntry,
  type ChapterIndexRecord,
} from "../engine/writing-resource/chapter-layout.js";
import { checkAuditFreshness } from "./audit-freshness.js";

type LengthCountingMode = NonNullable<Parameters<typeof chapterWordCount>[1]>;
import type { DiagnosticExplanation } from "./diagnostic-explanation.js";
import { checkHighRiskPendingBeforeWrite } from "./high-risk-pending-gate.js";
import { getCachedSceneSpec } from "./scene-spec-handler.js";
import {
  renderNarratorDispatchMessage,
  type BookWritingStateSummary,
  type ChapterSettlementErrorInfo,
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
  /** 调用方已选定本次蓝图（如 chapter.commit 解析显式或缓存蓝图）；未指定则查询缓存。 */
  readonly hasBlueprint?: boolean;
  /** 可选覆盖新章建议相对路径（如按卷目录算出的 chapters/卷01/0012_第12章.md）。 */
  readonly suggestedPathOverride?: string;
  readonly storage?: StorageDatabase;
}

// ─── 进程内结算瞬态追踪（不落盘，仅表达「正在跑 / 刚卡在哪一步」） ───────────

interface SettlementTransientRecord {
  readonly state: "settling" | "settle-failed";
  readonly startedAt: string;
  readonly error?: ChapterSettlementErrorInfo;
}

const settlementTransientMap = new Map<string, SettlementTransientRecord>();

function transientKey(bookId: string, chapterNumber: number): string {
  return `${bookId}::${chapterNumber}`;
}

export function markChapterSettlementStarted(bookId: string, chapterNumber: number, now = new Date()): void {
  settlementTransientMap.set(transientKey(bookId, chapterNumber), {
    state: "settling",
    startedAt: now.toISOString(),
  });
}

export function markChapterSettlementFailed(
  bookId: string,
  chapterNumber: number,
  info: { readonly step: string; readonly code: string; readonly message: string },
  now = new Date(),
): void {
  const failedAt = now.toISOString();
  settlementTransientMap.set(transientKey(bookId, chapterNumber), {
    state: "settle-failed",
    startedAt: failedAt,
    error: {
      step: info.step,
      code: info.code,
      message: info.message,
      failedAt,
    },
  });
}

export function clearChapterSettlementTransient(bookId: string, chapterNumber?: number): void {
  if (typeof chapterNumber === "number") {
    settlementTransientMap.delete(transientKey(bookId, chapterNumber));
    return;
  }
  const prefix = `${bookId}::`;
  for (const key of [...settlementTransientMap.keys()]) {
    if (key.startsWith(prefix)) settlementTransientMap.delete(key);
  }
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
    if (parsed.countingMode === "zh_chars") {
      countingMode = parsed.countingMode;
    }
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
): Pick<ChapterWritingState, "settlementStatus" | "settledAt" | "settlementError"> {
  const transient = settlementTransientMap.get(transientKey(bookId, chapterNumber));
  const record = (() => {
    if (!storage || contentFingerprint === null) return null;
    try {
      return readChapterSettlementRecord(storage, { bookId, chapterNumber }) ?? null;
    } catch {
      return null;
    }
  })();
  return {
    settlementStatus: transient?.state ?? (record === null ? "never-settled"
      : contentFingerprint === record.contentFingerprint ? "settled" : "stale"),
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

/**
 * 推导单章权威写章状态（只读现算）。
 */
export async function resolveChapterWritingState(
  input: ResolveChapterWritingStateInput,
): Promise<ChapterWritingState> {
  const storage = input.storage ?? (() => {
    try { return getStorageDatabase(); } catch { return undefined; }
  })();
  const chapterNumber = Math.max(1, Math.trunc(input.chapterNumber));
  const meta = await readBookWritingMeta(input.bookRoot, input.targetWordCount);

  const [diskFiles, indexEntries] = await Promise.all([
    safeListDiskChapters(input.bookRoot),
    safeReadChapterIndex(input.bookRoot),
  ]);

  const diskEntry = diskFiles.find((file) => file.number === chapterNumber) ?? null;
  const indexEntry = indexEntries.find((item) => item.number === chapterNumber) ?? null;

  let diskContent = "";
  let existingWordCount = 0;
  let resolvedTitle: string | null = indexEntry?.title ?? diskEntry?.title ?? null;
  let chapterUpdatedAt: string | null = indexEntry?.updatedAt ?? null;

  if (diskEntry) {
    try {
      const absPath = join(input.bookRoot, diskEntry.relativePath);
      diskContent = await readFile(absPath, "utf8");
      existingWordCount = chapterWordCount(diskContent, meta.countingMode);
      resolvedTitle = chapterTitleFromContent(diskEntry, diskContent);
      if (!chapterUpdatedAt) {
        const st = await stat(absPath);
        chapterUpdatedAt = st.mtime.toISOString();
      }
    } catch {
      diskContent = "";
      existingWordCount = indexEntry?.wordCount ?? 0;
    }
  }

  const chapterPath = diskEntry?.relativePath ?? (indexEntry ? `chapters/${indexEntry.fileName}` : null);
  const padded = String(chapterNumber).padStart(4, "0");
  const suggestedChapterPath = chapterPath ?? input.suggestedPathOverride ?? `chapters/${padded}_第${chapterNumber}章.md`;

  const hasBlueprint = input.hasBlueprint ?? (getCachedSceneSpec(input.bookId, chapterNumber) !== null);
  const continueThreshold = resolveContinueWordThreshold(meta.targetWordCount);
  const contentFingerprint = existingWordCount > 0 ? chapterContentFingerprint(diskContent) : null;
  const settlement = resolveSettlementState(storage, input.bookId, chapterNumber, contentFingerprint);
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
  if (storage) {
    const highRisk = checkHighRiskPendingBeforeWrite(input.bookId, {
      storage,
      chapterNumber,
      action: "写章",
    });
    if (highRisk?.kind === "events-pending") {
      confirmationReasons.push("存在未裁决的高风险设定/事实变更");
    }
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
  };
}

/**
 * 推导整本书的已写章节状态摘要（供左栏目录与章后事实页统一消费，防止 index.json 未同步时误报「已写 0 章」）。
 */
export async function resolveBookWritingStateSummary(input: {
  readonly bookId: string;
  readonly bookRoot: string;
  readonly storage?: StorageDatabase;
}): Promise<BookWritingStateSummary> {
  const storage = input.storage ?? (() => {
    try { return getStorageDatabase(); } catch { return undefined; }
  })();
  const meta = await readBookWritingMeta(input.bookRoot);
  const [diskFiles, indexEntries] = await Promise.all([
    safeListDiskChapters(input.bookRoot),
    safeReadChapterIndex(input.bookRoot),
  ]);

  const indexMap = new Map<number, ChapterIndexRecord>();
  for (const entry of indexEntries) {
    indexMap.set(entry.number, entry);
  }

  const continueThreshold = resolveContinueWordThreshold(meta.targetWordCount);
  const chapters: ChapterWritingStateSummaryItem[] = [];

  for (const file of diskFiles) {
    let content = "";
    let words = 0;
    let title = file.title;
    try {
      content = await readFile(join(input.bookRoot, file.relativePath), "utf8");
      words = chapterWordCount(content, meta.countingMode);
      title = chapterTitleFromContent(file, content);
    } catch {
      words = indexMap.get(file.number)?.wordCount ?? 0;
    }
    if (words <= 0 && !indexMap.has(file.number)) continue;

    const settlement = resolveSettlementState(storage, input.bookId, file.number, words > 0 ? chapterContentFingerprint(content) : null);
    const isIndexed = isFormallyIndexed(indexMap.get(file.number), settlement.settledAt);
    const intent: ChapterWritingIntent = words < continueThreshold ? "continue" : "revise";
    const hasBlueprint = getCachedSceneSpec(input.bookId, file.number) !== null;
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
    bookId: input.bookId,
    writtenChapterCount: chapters.filter((item) => item.wordCount > 0).length,
    nextChapterNumber: maxChapter + 1,
    targetWordCount: meta.targetWordCount,
    chapters,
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
