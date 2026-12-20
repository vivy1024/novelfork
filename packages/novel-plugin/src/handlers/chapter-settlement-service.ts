import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import {
  RevisionConflictError,
  commitChapterStateDelta,
  getStorageDatabase,
  type ChapterStateDelta,
} from "@vivy1024/novelfork-core";

import { ChapterExtractionParseError, extractNarrativeEventsFromChapter, type ChapterEventExtractorInput, type ChapterEventExtractionResult } from "../engine/narrative-memory/chapter-event-extractor.js";
import {
  DEFAULT_NARRATIVE_MEMORY_CONFIG,
  loadNarrativeMemoryConfig,
  type NarrativeMemoryConfig,
} from "../engine/narrative-memory/config.js";
import { applyNarrativeEvents } from "../engine/narrative-memory/reducer.js";
import { collectChapterRelevantEntities, selectExtractorLedgerContext } from "../engine/narrative-memory/extractor-context.js";
import { backfillHookCausalLinks } from "../engine/narrative-memory/causal-backfill.js";
import { inferHookCausalLinks, parseCausedBy, resolveCausedByRefs } from "../engine/narrative-memory/causal-resolve.js";
import { refreshBookEntityEmbeddings } from "../engine/narrative-memory/embedding-provider.js";
import { scoreAndPersistNarrativeStructure } from "../engine/narrative-memory/structure-score.js";
import { ensureNarrativeMemorySchema, eventTierFieldsFromRow, insertNarrativeEvent, pruneSettlementArtifacts, replaceChapterMentions, updateNarrativeEventStatus } from "../engine/narrative-memory/storage.js";
import { buildEntityDictionary } from "../engine/narrative-memory/entity-dictionary.js";
import { loadOpenForeshadowSnapshots } from "../engine/narrative-taxonomy/foreshadow-states.js";
import { splitForeshadowSuggestions } from "./foreshadow-suggestions.js";
import { refreshNarrativeEntityIndex } from "../engine/narrative-entity/entity-index.js";
import { runChapterSceneCheck, type ChapterSceneCheckResult } from "../engine/narrative-memory/consistency-detect.js";
import { reconcileCharacterKernel, pickRelatedRecords } from "../engine/narrative-memory/kernel-reconciler.js";
import { NarrativeEventSchema, type NarrativeEvent } from "../engine/narrative-memory/types.js";
import { foreshadowPhase } from "../engine/narrative-memory/foreshadow-phase.js";
import { scoreChapterTension, TENSION_UNEVALUATED, type TensionDimensions } from "./chapter-tension-scoring.js";
import {
  chapterContentFingerprint,
  decideChapterSettlementIdempotency,
  isTerminalSettlementStatus,
  startChapterSettlementAttempt,
  type ChapterSettlementAttempt,
  readChapterSettlementRecord,
  recordChapterSettlement,
  withChapterSettlementAttempt,
  type ChapterSettlementIdempotencyDecision,
} from "../engine/narrative-memory/settlement-idempotency.js";
import {
  decideSettlementRisk,
  type ChapterSettlementIdempotency,
  type ChapterSettlementInput,
  type ChapterSettlementResult,
  type ChapterSettlementSkipReason,
  type ForeshadowSuggestion,
  type NarrativeEventDraft,
  type SettlementRiskDecision,
  type StoryDecisionNotice,
} from "../engine/narrative-memory/settlement-risk-gate.js";
import { capSettlementDrafts, effectiveTier } from "../engine/narrative-memory/event-tier.js";
import { loadRejectedKeys, normalizeRejectionKey, storyDecisionRejectionKey } from "../engine/narrative-memory/author-rejections.js";
import { loadPacingProfile, pacingValue } from "../engine/pacing-profile/resolve.js";
import type { PacingProfile } from "../engine/pacing-profile/types.js";
import { chapterSummaryKey } from "../engine/jingwei/entry-identity.js";
import { markArcSummariesStaleForChapter } from "../engine/narrative-memory/arc-summary-store.js";
import { replaceChapterStoryTimeAnchors } from "../engine/narrative-memory/story-time.js";
import { scheduleArcSummaryRefresh, type ArcSummaryScheduler } from "../engine/narrative-memory/arc-summary-service.js";
import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { getJingweiCategoryAliases, sqlInPlaceholders } from "../engine/jingwei/category-compat.js";
import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import type { DiagnosticExplanation } from "./diagnostic-explanation.js";
import { syncCharacterPinsFromEvents } from "../engine/world-map/spatial-memory-sync.js";
import { syncUnplacedLocationsToTray } from "../engine/world-map/location-memory-projection.js";
import { explainSpatialIssue } from "../engine/narrative-memory/consistency-detect.js";
import { withChapterIndexLock } from "../engine/writing-resource/chapter-index-lock.js";

export type ChapterSettlementOptions = Readonly<{
  storage?: StorageDatabase;
  /** 读正文/检查模型时已登记的尝试；直接调用服务时自行登记。 */
  attempt?: ChapterSettlementAttempt;
  llmExtractor?: ChapterEventExtractorInput["llmExtractor"];
  now?: () => Date;
  /** Trusted absolute book root for loading book.json narrativeMemory config. */
  bookRoot?: string;
  /** Preloaded config; when omitted and bookRoot is set, loaded from book.json. */
  config?: NarrativeMemoryConfig;
  /**
   * 角色内核重算用的文本生成能力；与 llmExtractor 同源（Runtime host 的
   * generateText）。缺省时内核重算静默跳过（warn），不阻断结算。
   */
  kernelGenerateText?: (request: {
    messages: ReadonlyArray<{ role: "system" | "user" | "assistant"; content: string }>;
    temperature?: number;
    maxTokens?: number;
  }) => Promise<{ text: string }>;
  /**
   * 收敛沙漏分母（全书目标章数）。缺省时取本书节奏档案的 targetChapters（book.json）；
   * 两处都没有时沙漏守卫按 development 跳过（诚实不猜）。
   */
  targetChapters?: number;
  /** 结算后场景校验的实现；缺省为 runChapterSceneCheck（测试可注入以模拟失败）。 */
  sceneCheck?: typeof runChapterSceneCheck;
  /** 章摘要写入后排队刷新卷摘要 / 全书梗概；缺省为后台队列 scheduleArcSummaryRefresh（测试可注入）。 */
  arcSummaryScheduler?: ArcSummaryScheduler;
  /** 每章最多入库事件数；缺省按本书节奏档案 settlementEventsPerChapterMax（默认 8）。 */
  eventsPerChapterMax?: number;
}>;

function idPart(value: string): string {
  return value.trim().replace(/\s+/gu, "-").replace(/[^\p{L}\p{N}_:-]+/gu, "").slice(0, 48) || "value";
}

function parseSummaryFields(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function ensureChapterSummarySection(storage: StorageDatabase, bookId: string, now: Date): string {
  const existing = storage.sqlite.prepare<{ id: string }>(`
    SELECT "id"
    FROM "story_jingwei_section"
    WHERE "book_id" = ? AND "key" = 'chapter-summaries' AND "deleted_at" IS NULL
    LIMIT 1
  `).get(bookId);
  if (existing?.id) return existing.id;

  const sectionId = `chapter-summaries:${idPart(bookId)}`;
  try {
    storage.sqlite.prepare(`
      INSERT INTO "story_jingwei_section" (
        "id", "book_id", "key", "name", "description", "order", "enabled", "show_in_sidebar",
        "participates_in_ai", "default_visibility", "fields_json", "builtin_kind", "source_template",
        "created_at", "updated_at", "deleted_at"
      ) VALUES (?, ?, 'chapter-summaries', '章节摘要', '章后自动生成的剧情摘要与张力评分', 90, 1, 0, 1, 'nested', '[]', 'chapter-summaries', NULL, ?, ?, NULL)
    `).run(sectionId, bookId, now.getTime(), now.getTime());
  } catch {
    // 并发结算可能同时创建 section；只要最终能读到即可继续。
    const concurrent = storage.sqlite.prepare<{ id: string }>(`
      SELECT "id"
      FROM "story_jingwei_section"
      WHERE "book_id" = ? AND "key" = 'chapter-summaries' AND "deleted_at" IS NULL
      LIMIT 1
    `).get(bookId);
    if (concurrent?.id) return concurrent.id;
    throw new Error("无法创建 chapter-summaries 分区。");
  }
  return sectionId;
}

/**
 * 章摘要条目标题是否属于指定章节。
 *
 * 两种历史形态都要命中，否则同一章会出现两条摘要（双轨制根因）：
 * - 旧版 agent-write：「第12章摘要：通道授权」
 * - 新版 auto-settle：「第12章」
 */
export function matchesChapterSummaryTitle(title: string, chapterNumber: number): boolean {
  return new RegExp(`^第\\s*${chapterNumber}\\s*章(?:摘要)?(?:$|[：:《])`, "u").test(title);
}

const SUMMARY_EXCERPT_HEAD = 1600;
const SUMMARY_EXCERPT_MID = 800;
const SUMMARY_EXCERPT_TAIL = 1500;
const SUMMARY_MID_OMIT = "\n……（中段略）……\n";
const SUMMARY_TAIL_OMIT = "\n……（后段略）……\n";

/**
 * 章摘要提示的正文取样：短章全文直给；长章取「开头 + 中段 + 结尾」三段，避免 slice(0, N)
 * 只喂开头导致摘要不知道本章结尾发生了什么（章末钩子、反转、伤亡全在后段）。
 * 头/中/尾按 1600:800:1500 的比例随 maxChars 缩放，结尾占比最大——摘要最需要收束信息。
 */
export function buildChapterSummaryExcerpt(content: string, maxChars = 4000): string {
  if (content.length <= maxChars) return content;
  const scale = maxChars / 4000;
  const head = Math.floor(SUMMARY_EXCERPT_HEAD * scale);
  const mid = Math.floor(SUMMARY_EXCERPT_MID * scale);
  const tail = Math.floor(SUMMARY_EXCERPT_TAIL * scale);
  const headText = content.slice(0, head);
  const midStart = Math.floor((content.length - mid) / 2);
  const midText = content.slice(midStart, midStart + mid);
  const tailText = content.slice(content.length - tail);
  return `${headText}${SUMMARY_MID_OMIT}${midText}${SUMMARY_TAIL_OMIT}${tailText}`;
}

function findChapterSummaryEntryId(storage: StorageDatabase, bookId: string, chapterNumber: number): string | undefined {
  const categories = getJingweiCategoryAliases("chapter-summaries");
  const stableId = `summary:${idPart(bookId)}:${chapterNumber}`;
  const stableKey = chapterSummaryKey(chapterNumber);
  const rows = storage.sqlite.prepare<{ id: string; title: string; fields_json: string | null; entry_key: string | null }>(`
    SELECT "id", "title", "fields_json", "entry_key"
    FROM "story_jingwei_entry"
    WHERE "book_id" = ?
      AND "category" IN (${sqlInPlaceholders(categories)})
      AND "deleted_at" IS NULL
  `).all(bookId, ...categories) as Array<{ id: string; title: string; fields_json: string | null; entry_key: string | null }>;

  const stable = rows.find((row) => row.id === stableId || row.entry_key === stableKey);
  if (stable) return stable.id;
  const byChapter = rows.find((row) => {
    const fields = parseSummaryFields(row.fields_json);
    const value = fields.chapterNumber ?? fields.chapter_number;
    if (typeof value === "number") return value === chapterNumber;
    if (typeof value === "string") return Number(value) === chapterNumber;
    return matchesChapterSummaryTitle(row.title, chapterNumber);
  });
  return byChapter?.id;
}

/** 同章其余重复摘要条目（双轨自愈：upsert 时软删，保证每章只留一条权威摘要）。 */
function findDuplicateChapterSummaryIds(storage: StorageDatabase, bookId: string, chapterNumber: number, keepId: string): string[] {
  const categories = getJingweiCategoryAliases("chapter-summaries");
  const stableKey = chapterSummaryKey(chapterNumber);
  const rows = storage.sqlite.prepare<{ id: string; title: string; fields_json: string | null; entry_key: string | null }>(`
    SELECT "id", "title", "fields_json", "entry_key"
    FROM "story_jingwei_entry"
    WHERE "book_id" = ?
      AND "category" IN (${sqlInPlaceholders(categories)})
      AND "deleted_at" IS NULL
      AND "id" != ?
  `).all(bookId, ...categories, keepId) as Array<{ id: string; title: string; fields_json: string | null; entry_key: string | null }>;

  return rows.filter((row) => {
    if (row.entry_key === stableKey) return true;
    const fields = parseSummaryFields(row.fields_json);
    const value = fields.chapterNumber ?? fields.chapter_number;
    if (typeof value === "number") return value === chapterNumber;
    if (typeof value === "string") return Number(value) === chapterNumber;
    return matchesChapterSummaryTitle(row.title, chapterNumber);
  }).map((row) => row.id);
}

async function upsertChapterSummaryEntry(input: {
  storage: StorageDatabase;
  bookId: string;
  chapterNumber: number;
  title?: string;
  summary: string;
  /** 0-10 综合分；-1 = 已尝试评分但失败（未评估哨兵），缺省 = 从未评过。 */
  tensionScore?: number;
  tensionDims?: TensionDimensions;
  now: Date;
}): Promise<void> {
  const sectionId = ensureChapterSummarySection(input.storage, input.bookId, input.now);
  const entryRepo = createStoryJingweiEntryRepository(input.storage);
  const stableId = `summary:${idPart(input.bookId)}:${input.chapterNumber}`;
  const stableKey = chapterSummaryKey(input.chapterNumber);
  const fields = {
    chapterNumber: input.chapterNumber,
    title: input.title ?? "",
    summary: input.summary,
    ...(input.tensionScore !== undefined ? { tension_score: input.tensionScore } : {}),
    ...(input.tensionDims ? { tension_dims: input.tensionDims } : {}),
  };
  const entryId = findChapterSummaryEntryId(input.storage, input.bookId, input.chapterNumber);
  const common = {
    sectionId,
    title: `第${input.chapterNumber}章`,
    contentMd: input.summary,
    summaryMd: input.summary,
    category: "chapter-summaries",
    fields,
    customFields: fields,
    relatedChapterNumbers: [input.chapterNumber],
    visibilityRule: { type: "nested" as const },
    participatesInAi: true,
    priorityTier: "relevant" as const,
    layer: "dynamic" as const,
    importance: 70,
    summaryL0: input.summary.slice(0, 180),
    lifecycle: "active" as const,
    status: "confirmed" as const,
    source: "auto-settle" as const,
    changedBy: "auto-settle",
    revisionReason: "auto-chapter-summary",
    updatedAt: input.now,
    entryKey: stableKey,
    sourceRefs: input.summary.trim() ? [{ chapterNumber: input.chapterNumber, excerpt: input.summary }] : [],
  };

  if (entryId) {
    const updated = await entryRepo.update(input.bookId, entryId, common);
    if (!updated) throw new Error(`章节摘要条目 ${entryId} 更新后无法读取。`);
  } else {
    await entryRepo.create({
      id: stableId,
      bookId: input.bookId,
      ...common,
      tags: ["chapter-summary", "auto-settle"],
      aliases: [],
      relatedEntryIds: [],
      tokenBudget: null,
      parentId: null,
      sortOrder: input.chapterNumber,
      version: 1,
      createdAt: input.now,
    });
  }

  // 双轨自愈：同章若残留旧版「第N章摘要：…」等重复条目，软删除，保证每章只留一条权威摘要。
  const survivorId = entryId ?? stableId;
  for (const duplicateId of findDuplicateChapterSummaryIds(input.storage, input.bookId, input.chapterNumber, survivorId)) {
    await entryRepo.softDelete(input.bookId, duplicateId, input.now);
  }
}

function eventId(input: ChapterSettlementInput, draft: NarrativeEventDraft): string {
  return [
    "chapter-settle",
    input.bookId,
    String(input.chapterNumber),
    draft.eventType,
    idPart(draft.subject),
    idPart(draft.predicate),
    idPart(draft.object),
  ].join(":");
}

/**
 * 因果链「原始抽取序号」对齐（P1 修复）。
 *
 * LLM 的 causedBy 序号指向它自己输出 events 数组的下标，而抽取器在校验（证据必须是正文原文）、
 * 去重时还会丢弃一些条目：只有 `extraction.drafts`（已存活的草案）能到结算主体，其中第 k 条
 * 对应的原始数组下标必须先对齐出来，否则一旦前面有丢弃项，后面所有序号引用都会错位。
 *
 * 对齐按存活草案的先后顺序在原始数组上向前推进（两侧都保序），用不因归一化改写的字段
 * （eventType 恒等、evidenceText 只 trim）做主匹配键，subject/predicate/object 做候选评分；
 * 个别对不上的草案再按「未占用的原始下标」顺序兜底。全部失败时该草案无 rawIndex，
 * 它的序号类 causedBy 只会落空（宁可漏不可错），不会绑错。
 */
function alignRawExtractionIndices(
  rawEvents: readonly unknown[],
  drafts: readonly NarrativeEventDraft[],
): Map<NarrativeEventDraft, number> {
  const rawRecords = rawEvents.map((raw): Record<string, unknown> | null =>
    typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : null);
  const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
  const claimed = new Set<number>();
  const aligned = new Map<NarrativeEventDraft, number>();

  const passes: Array<(draft: NarrativeEventDraft, raw: Record<string, unknown>) => boolean> = [
    (draft, raw) => draft.evidenceText.trim() !== "" && text(raw.evidenceText) === draft.evidenceText.trim(),
    (draft, raw) => text(raw.subject) === draft.subject.trim() && text(raw.predicate) === draft.predicate.trim(),
    (draft, raw) => text(raw.subject) === draft.subject.trim() && text(raw.object) === draft.object.trim(),
    (draft, raw) => text(raw.predicate) === draft.predicate.trim() && text(raw.object) === draft.object.trim(),
  ];

  let cursor = 0;
  for (const pass of passes) {
    cursor = 0;
    for (const draft of drafts) {
      if (aligned.has(draft)) continue;
      for (let index = cursor; index < rawRecords.length; index += 1) {
        if (claimed.has(index)) continue;
        const raw = rawRecords[index];
        if (!raw) continue;
        if (text(raw.eventType) !== draft.eventType) continue;
        if (!pass(draft, raw)) continue;
        aligned.set(draft, index);
        claimed.add(index);
        cursor = index + 1;
        break;
      }
    }
  }

  // 对不上的草案不强行认领下标：宁可它的序号引用落空，也不能错位绑到别的事件。
  return aligned;
}

/** 从 llmExtractor 的返回值里取出原始 events 数组（数组形态或 { events } 对象形态），不改其内容。 */
function readRawExtractorEvents(payload: unknown): readonly unknown[] {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === "object") {
    const events = (payload as Record<string, unknown>).events;
    if (Array.isArray(events)) return events;
  }
  return [];
}

function materializeEvent(input: ChapterSettlementInput, draft: NarrativeEventDraft, decision: SettlementRiskDecision, now: Date): NarrativeEvent {
  const status = decision.decision === "auto_apply" ? "applied" : "pending";
  const createdAt = (input.confirmedAt ? new Date(input.confirmedAt) : now).toISOString();
  return NarrativeEventSchema.parse({
    id: eventId(input, draft),
    bookId: input.bookId,
    chapterNumber: input.chapterNumber,
    eventType: draft.eventType,
    subject: draft.subject,
    predicate: draft.predicate,
    object: draft.object,
    evidenceText: draft.evidenceText,
    confidence: draft.confidence,
    source: "settle",
    status,
    riskLevel: decision.riskLevel,
    ...(draft.subjectEntryId ? { subjectEntryId: draft.subjectEntryId } : {}),
    ...(draft.objectEntryId ? { objectEntryId: draft.objectEntryId } : {}),
    ...(draft.tier ? { tier: draft.tier } : {}),
    ...(draft.storyDecision ? { storyDecision: draft.storyDecision } : {}),
    createdAt,
    appliedAt: status === "applied" ? createdAt : undefined,
  });
}

function isUnappliedHighRisk(event: NarrativeEvent): boolean {
  return event.riskLevel === "high" && event.status !== "applied";
}

function readExistingEvent(storage: StorageDatabase, id: string): NarrativeEvent | undefined {
  const row = storage.sqlite.prepare<Record<string, unknown>>(`
    SELECT
      id,
      book_id AS bookId,
      chapter_number AS chapterNumber,
      event_type AS eventType,
      subject,
      predicate,
      object,
      evidence_text AS evidenceText,
      confidence,
      source,
      status,
      risk_level AS riskLevel,
      subject_entry_id AS subjectEntryId,
      object_entry_id AS objectEntryId,
      caused_by_json AS causedByJson,
      tier,
      story_decision AS storyDecision,
      created_at AS createdAt,
      applied_at AS appliedAt
    FROM narrative_event
    WHERE id = ?
  `).get(id);
  if (!row) return undefined;
  const causedBy = parseCausedBy(row.causedByJson);
  const { tier: _tier, storyDecision: _storyDecision, ...rest } = row;
  return NarrativeEventSchema.parse({
    ...rest,
    subjectEntryId: row.subjectEntryId ?? undefined,
    objectEntryId: row.objectEntryId ?? undefined,
    ...(causedBy.length > 0 ? { causedBy } : {}),
    ...eventTierFieldsFromRow(row),
    appliedAt: row.appliedAt ?? undefined,
  });
}

type PersistedSettlementEvents = Readonly<{
  /** 需要走归约的事件（新插入的，或复用但尚未被作者裁决的）。 */
  reducible: readonly NarrativeEvent[];
  /** 本次涉及的全部事件（含被作者裁决保护、未再归约的）。 */
  all: readonly NarrativeEvent[];
  /** 因作者已裁决（applied/rejected）而未再归约的事件数。 */
  authorDecidedPreserved: number;
}>;

/**
 * 事件落库。事件 id 由 (bookId, chapterNumber, tuple) 决定，所以插入冲突意味着
 * 「这条事件之前结算过」。此时不重复写，改为复用既有行；若既有行已是 applied/rejected
 * （作者裁决过），进一步把它排除在归约之外——作者的裁决是终态，不能被重结算翻回去。
 */
function persistSettlementEvents(storage: StorageDatabase, events: readonly NarrativeEvent[], warnings: string[]): PersistedSettlementEvents {
  const reducible: NarrativeEvent[] = [];
  const all: NarrativeEvent[] = [];
  let authorDecidedPreserved = 0;

  for (const event of events) {
    try {
      const inserted = insertNarrativeEvent(storage, event);
      reducible.push(inserted);
      all.push(inserted);
      continue;
    } catch (error) {
      const existing = readExistingEvent(storage, event.id);
      if (!existing) {
        warnings.push(`事件 ${event.id} 写入失败：${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      all.push(existing);
      if (isTerminalSettlementStatus(existing.status)) {
        authorDecidedPreserved += 1;
        warnings.push(`事件 ${event.id} 已由作者裁决为 ${existing.status}，本次重结算保留原裁决，不重新处理。`);
      } else {
        reducible.push(existing);
        warnings.push(`事件 ${event.id} 已存在（${existing.status}），复用既有待审记录，不重复入队。`);
      }
    }
  }

  return { reducible, all, authorDecidedPreserved };
}

/**
 * 「作者裁决过」与「机器自动应用」的区分（T-14①）。
 *
 * narrative_event 没有记录是谁裁决的字段：机器自动应用与作者批准都写成 status='applied'，
 * applied_at 也会在归约时被刷新，不能拿来区分。驳回只可能来自作者，但被驳回的事件本来就没有事实。
 * 所以由结算自己把「本次（及沿用的）机器自动应用的事件 id」记进证据链 artifact，
 * 改写重结算时只作废这份名单里的旧事件派生的事实；名单里没有的（作者批准的）一律不动。
 * 旧版本留下的证据链没有这份名单 → 来源无法确认，按作者裁决保护，并如实告警。
 */
function readMachineAppliedEventIds(
  storage: StorageDatabase,
  bookId: string,
  chapterNumber: number,
  contentFingerprint: string,
): ReadonlySet<string> | undefined {
  const row = storage.sqlite.prepare<{ artifactJson: string }>(`
    SELECT artifact_json AS artifactJson
    FROM narrative_settlement_artifact
    WHERE book_id = ? AND chapter_number = ? AND content_fingerprint = ?
  `).get(bookId, chapterNumber, contentFingerprint);
  if (!row) return undefined;
  try {
    const parsed = JSON.parse(row.artifactJson) as { machineAppliedEventIds?: unknown };
    if (!Array.isArray(parsed.machineAppliedEventIds)) return undefined;
    return new Set(parsed.machineAppliedEventIds.filter((id): id is string => typeof id === "string"));
  } catch {
    return undefined;
  }
}

type StaleFactRetirement = Readonly<{
  /** 作废的机器派生旧事实条数。 */
  retired: number;
  /** 因作废而重新打开的前驱事实条数（被作废事实关闭的旧值）。 */
  reopened: number;
  /** 来源无法确认、按作者裁决保护而未作废的旧事实条数。 */
  unknownProvenance: number;
}>;

/**
 * 改写重结算：作废本次不再产出的旧事件所派生、且确认由机器自动应用的 open 事实（T-14①），
 * 再把被它们关闭的前驱值重新打开（T-14③），避免槽位出现空洞。
 *
 * 作废值取 chapterNumber - 1：写作上下文以 visibleChapter = currentChapter - 1 过滤，
 * valid_until >= visibleChapter 才可见；写第 chapterNumber 章时必须看不见旧派生。
 *
 * 重新打开前驱只在证据确凿时做：
 * - 同槽位（slot_key）、valid_until 恰为被作废事实的 valid_from（reducer 关闭旧值时写的就是新值的起始章）；
 * - 作废后该槽位已没有 open 值（有就说明已被别的值顶上，例如作者手动值或本次新抽到的值）；
 * - 前驱不是「作废态」（valid_until < valid_from），也不是本次同样过期的旧事件派生；
 * - 前驱没有被作者纠正过（纠正会留下 source_id = manual-correction:<前驱 id> 的替代链）。
 * 作者手动作废写的 valid_until 是当时全书最大章，与被作废事实的起始章对不上，不会被误开。
 */
function retireStaleMachineFacts(
  storage: StorageDatabase,
  input: Readonly<{
    bookId: string;
    chapterNumber: number;
    staleEventIds: readonly string[];
    machineAppliedEventIds: ReadonlySet<string> | undefined;
    updatedAt: string;
  }>,
): StaleFactRetirement {
  if (input.staleEventIds.length === 0) return { retired: 0, reopened: 0, unknownProvenance: 0 };

  const openEventFactsSql = (ids: readonly string[]) => `
    SELECT f.id AS id, f.slot_key AS slotKey, f.valid_from_chapter AS validFrom
    FROM narrative_fact f
    WHERE f.book_id = ?
      AND f.source_type = 'event'
      AND f.valid_until_chapter IS NULL
      AND f.source_id IN (${ids.map(() => "?").join(", ")})
      AND EXISTS (
        SELECT 1 FROM narrative_event e
        WHERE e.book_id = f.book_id AND e.id = f.source_id AND e.status = 'applied'
      )
  `;

  if (!input.machineAppliedEventIds) {
    const unknown = storage.sqlite
      .prepare<{ id: string }>(openEventFactsSql(input.staleEventIds))
      .all(input.bookId, ...input.staleEventIds);
    return { retired: 0, reopened: 0, unknownProvenance: unknown.length };
  }

  const retirableIds = input.staleEventIds.filter((id) => input.machineAppliedEventIds!.has(id));
  if (retirableIds.length === 0) return { retired: 0, reopened: 0, unknownProvenance: 0 };

  const stale = storage.sqlite
    .prepare<{ id: string; slotKey: string | null; validFrom: number | null }>(openEventFactsSql(retirableIds))
    .all(input.bookId, ...retirableIds);
  const retire = storage.sqlite.prepare(`
    UPDATE narrative_fact SET valid_until_chapter = ?, updated_at = ? WHERE id = ?
  `);
  const closeAt = Math.max(0, input.chapterNumber - 1);
  for (const fact of stale) retire.run(closeAt, input.updatedAt, fact.id);

  const staleIdPlaceholders = input.staleEventIds.map(() => "?").join(", ");
  const slotOccupied = storage.sqlite.prepare<{ count: number }>(`
    SELECT COUNT(*) AS count FROM narrative_fact
    WHERE book_id = ? AND slot_key = ? AND valid_until_chapter IS NULL
  `);
  const reopen = storage.sqlite.prepare(`
    UPDATE narrative_fact
    SET valid_until_chapter = NULL, updated_at = ?
    WHERE book_id = ?
      AND slot_key = ?
      AND id != ?
      AND valid_until_chapter = ?
      AND valid_until_chapter >= COALESCE(valid_from_chapter, source_chapter, 0)
      AND NOT (source_type = 'event' AND source_id IN (${staleIdPlaceholders}))
      AND NOT EXISTS (
        SELECT 1 FROM narrative_fact correction
        WHERE correction.book_id = narrative_fact.book_id
          AND correction.source_id = 'manual-correction:' || narrative_fact.id
      )
  `);
  let reopened = 0;
  for (const fact of stale) {
    if (!fact.slotKey || fact.validFrom === null) continue;
    if ((slotOccupied.get(input.bookId, fact.slotKey)?.count ?? 0) > 0) continue;
    reopened += reopen.run(
      input.updatedAt,
      input.bookId,
      fact.slotKey,
      fact.id,
      fact.validFrom,
      ...input.staleEventIds,
    ).changes;
  }

  return { retired: stale.length, reopened, unknownProvenance: 0 };
}

type CausalHistoryRow = Readonly<{
  id: string;
  chapterNumber: number;
  eventType: string;
  subject: string;
  predicate: string;
  object: string;
}>;

const HOOK_EVENT_TYPES = ["hook_planted", "hook_progressed", "hook_triggered", "hook_resolved"] as const;

/** 与 JS 正则 \s 等价的空白字符集合（GLOB 字符类用）。 */
const WHITESPACE_GLOB = `*[${" \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"}]*`;

function normalizeRefText(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

/**
 * 因果前驱解析需要的历史事件。
 *
 * 只有两处用到它，结果都只取决于其中一部分：
 * - inferHookCausalLinks 只看伏笔类事件（hook_*），且自带完整排序（章号、阶段、id）；
 * - resolveCausedByRefs 按「事件 id」「主体」「主体|谓词」三种写法匹配，序号写法只指本批草案；
 *   多条命中时用 earlierThan（章号、阶段、id 的全序）取最近一条。
 * 两处都与历史行的先后无关，所以只读这两类行：全部伏笔事件，加上 id 或主体能与本批 causedBy 对上的事件
 * （主体含空白的行先取出、再按同一折叠规则在这里筛）。输出与读整本历史完全相同，
 * 而每章结算不再把全书全部事件读进内存。
 *
 * 状态约束（P1 修复）：只允许 status='applied' 的已生效事件参与跨章因果回查。
 * rejected（作者已否决）事件进因果链等于把不存在的事实当成前驱；pending 是未经确认的
 * 机器猜测，作者仍可能驳回；已丢弃的事件物理上已搬进 narrative_event_trash 不在主表。
 * 本批刚结算的 provisional 事件走 batch 通道，不受此约束影响。
 */
function loadCausalHistory(
  storage: StorageDatabase,
  bookId: string,
  chapterNumber: number,
  drafts: readonly NarrativeEventDraft[],
): CausalHistoryRow[] {
  const refTexts = new Set<string>();
  for (const draft of drafts) {
    for (const ref of draft.causedBy ?? []) {
      const text = normalizeRefText(ref);
      if (!text) continue;
      refTexts.add(text);
      if (text.includes("|")) {
        const subject = normalizeRefText(text.split("|", 2)[0] ?? "");
        if (subject) refTexts.add(subject);
      }
    }
  }
  const refs = [...refTexts];
  const hookPlaceholders = HOOK_EVENT_TYPES.map(() => "?").join(", ");
  const refClause = refs.length > 0
    ? ` OR id IN (${refs.map(() => "?").join(", ")}) OR subject IN (${refs.map(() => "?").join(", ")}) OR subject GLOB ?`
    : "";
  const rows = storage.sqlite.prepare<CausalHistoryRow>(`
    SELECT id, chapter_number AS chapterNumber, event_type AS eventType, subject, predicate, object
    FROM narrative_event
    WHERE book_id = ? AND chapter_number <= ? AND status = 'applied'
      AND (event_type IN (${hookPlaceholders})${refClause})
    ORDER BY chapter_number ASC, created_at ASC, id ASC
  `).all(bookId, chapterNumber, ...HOOK_EVENT_TYPES, ...(refs.length > 0 ? [...refs, ...refs, WHITESPACE_GLOB] : []));
  if (refs.length === 0) return rows;
  const hookTypes = new Set<string>(HOOK_EVENT_TYPES);
  return rows.filter((row) => hookTypes.has(row.eventType) || refTexts.has(row.id) || refTexts.has(normalizeRefText(row.subject)));
}

function skipped(
  input: ChapterSettlementInput,
  warning: string,
  extras: Readonly<{
    skipReason: ChapterSettlementSkipReason;
    explanation?: DiagnosticExplanation;
    idempotency?: ChapterSettlementIdempotency;
  }>,
): ChapterSettlementResult {
  return {
    status: "skipped",
    bookId: input.bookId,
    chapterId: input.chapterId,
    chapterNumber: input.chapterNumber,
    extracted: 0,
    autoApplied: 0,
    pending: 0,
    highRiskPending: 0,
    warnings: [warning],
    events: [],
    skipReason: extras.skipReason,
    ...(extras.explanation ? { explanation: extras.explanation } : {}),
    ...(extras.idempotency ? { idempotency: extras.idempotency } : {}),
  };
}

/**
 * 抽取失败：不写任何事件、不登记结算台账。
 *
 * 关键：绝不能走到 recordChapterSettlement —— 一旦把「没抽成」登记成「已结算」，
 * 幂等门会把同章后续调用全部跳过，漏抽的章节就再也补不回来。失败必须保持可重试。
 */
function failed(
  input: ChapterSettlementInput,
  error: string,
  explanation: DiagnosticExplanation,
): ChapterSettlementResult {
  return {
    status: "failed",
    bookId: input.bookId,
    chapterId: input.chapterId,
    chapterNumber: input.chapterNumber,
    extracted: 0,
    autoApplied: 0,
    pending: 0,
    highRiskPending: 0,
    warnings: [explanation.whatHappened],
    events: [],
    error,
    explanation,
  };
}

/** 幂等跳过的人话解释：明确「已结算过、本次跳过」，既不假装成功也不报成错误。 */
function explainAlreadySettled(
  input: ChapterSettlementInput,
  decision: ChapterSettlementIdempotencyDecision,
): DiagnosticExplanation {
  const counts = decision.existingEventCounts;
  const settledAt = decision.record?.settledAt ?? "此前";
  const breakdown = counts
    ? `已沉淀 ${counts.applied} 条、待审 ${counts.pending} 条、已驳回 ${counts.rejected} 条`
    : "既有结算结果保持不变";
  return {
    whatHappened: `第${input.chapterNumber}章的正文与上一次结算（${settledAt}）时完全一致，本次没有重新抽取，也没有写入任何叙事记忆。${breakdown}。`,
    whyItMatters: "重复结算同一份正文只会反复写入同样的事实、反复往待审队列塞同样的条目。跳过是为了让台账与待审队列保持干净，这不是失败。",
    suggestedAction: "不用处理，这一章的记忆已经是最新。若正文确实改过，先保存再结算；若上次漏记了，在写作视图「收尾」一步点「强制重新结算」，或让叙述者带 force 重新结算；待审条目去叙事记忆面板处理。",
  };
}

/** 改写后重结算的人话解释：告诉作者为什么这次没有被幂等挡住。 */
function explainResettled(
  input: ChapterSettlementInput,
  decision: ChapterSettlementIdempotencyDecision,
  authorDecidedPreserved: number,
): DiagnosticExplanation {
  const preserved = authorDecidedPreserved > 0
    ? `你此前批准/驳回过的 ${authorDecidedPreserved} 条事件保留原裁决，未被本次结算改动。`
    : "你手工纠正过的事实不会被本次结算覆盖。";
  return {
    whatHappened: decision.forced
      ? `第${input.chapterNumber}章正文没变，但这次按你的要求强制重新结算。`
      : decision.reason === "ledger-orphaned"
        ? `第${input.chapterNumber}章上次结算记下的叙事事件已经被删掉了，旧的结算记录不再成立，因此本次重新抽取了叙事事件。`
        : `第${input.chapterNumber}章正文自上次结算后已被改写，因此本次重新抽取了叙事事件。`,
    whyItMatters: "内容变了，旧的结算结论就不再对应当前正文；这种重结算是正常的，不属于重复结算。",
    suggestedAction: `${preserved}检查新增的待审条目后批准或驳回即可。`,
  };
}

/** 同一章在本次抽取期间已被另一次结算提交（台账变了）。 */
class ChapterSettlementRaceError extends Error {
  constructor(bookId: string, chapterNumber: number) {
    super(`Chapter settlement race for book "${bookId}" chapter ${chapterNumber}: ledger changed during extraction.`);
    this.name = "ChapterSettlementRaceError";
  }
}

function assertSettlementLedgerUnchanged(
  storage: StorageDatabase,
  bookId: string,
  chapterNumber: number,
  expected: ChapterSettlementIdempotencyDecision["record"],
): void {
  const latest = readChapterSettlementRecord(storage, { bookId, chapterNumber });
  // stale 台账在幂等判定里被规范化过 contentFingerprint，只比对每次登记都会变的次数与时间。
  const unchanged = !latest && !expected
    ? true
    : Boolean(latest && expected
      && latest.settlementCount === expected.settlementCount
      && latest.settledAt === expected.settledAt);
  if (!unchanged) throw new ChapterSettlementRaceError(bookId, chapterNumber);
}

export async function settleConfirmedChapter(input: ChapterSettlementInput, options: ChapterSettlementOptions = {}): Promise<ChapterSettlementResult> {
  const storage = options.storage ?? getStorageDatabase();
  const attempt = options.attempt ?? startChapterSettlementAttempt(storage, input.bookId, input.chapterNumber);
  attempt.bindContent(chapterContentFingerprint(input.content));
  return withChapterSettlementAttempt(storage, input.bookId, input.chapterNumber, async (signal) => {
    try {
      const result = await settleChapter(input, options, storage, signal);
      if (!signal.aborted) {
        if (result.status === "failed") {
          attempt.fail({
            step: result.error?.startsWith("settlement-extract") ? "模型抽取章后事实" : "执行章后结算",
            code: result.error ?? "settlement-failed",
            message: result.explanation?.whatHappened ?? result.warnings[0] ?? "章后事实抽取未完成。",
          });
        } else {
          attempt.clear();
        }
        return result;
      }
    } catch (error) {
      if (!signal.aborted) {
        attempt.fail({ step: "执行章后结算", code: "settlement-exception", message: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    }
    return failed(input, "chapter-replaced-during-settlement", {
      whatHappened: `第${input.chapterNumber}章在结算期间被回收或恢复，本次结算已中止。`,
      whyItMatters: "即使恢复稿与原稿文字相同，也不能沿用正在执行的旧结算。",
      suggestedAction: "确认当前章节正文后，再结算一次。",
    });
  });
}

async function settleChapter(
  input: ChapterSettlementInput, options: ChapterSettlementOptions, storage: StorageDatabase, signal: AbortSignal,
): Promise<ChapterSettlementResult> {
  const bookRoot = options.bookRoot?.trim() ? options.bookRoot : undefined;
  // 不在索引锁内等待模型；只将校验和短时的持久化一起串行化。
  function publishCurrent<T>(publish: () => T | Promise<T>): Promise<T> {
    const run = async () => { signal.throwIfAborted(); return publish(); };
    return bookRoot ? withChapterIndexLock(bookRoot, run) : run();
  }
  ensureNarrativeMemorySchema(storage);

  // 记忆系统零参数化：结算永远开启、永远用模型抽取——没有可用模型就如实报错（下方
  // settlement-extractor-unavailable），不用规则兜底冒充。按书读取角色内核与旧书的高风险待确认选择。
  let config = options.config ?? DEFAULT_NARRATIVE_MEMORY_CONFIG;
  if (!options.config && options.bookRoot?.trim()) {
    try {
      config = await loadNarrativeMemoryConfig(input.bookId, options.bookRoot);
    } catch {
      config = DEFAULT_NARRATIVE_MEMORY_CONFIG;
    }
  }

  if (!input.content.trim()) {
    return skipped(input, "章节正文是空的，跳过了本章记忆结算。", { skipReason: "empty-content" });
  }

  // P5 幂等门：必须在任何抽取之前判定。
  // 抽取走 LLM，同一正文两次输出未必一致；若先抽再去重，第二次会产出对不上去重键的
  // 「新」事件，重复写入照旧发生。所以这里是前置门，不是事后清理。
  const idempotency = decideChapterSettlementIdempotency(storage, {
    bookId: input.bookId,
    chapterNumber: input.chapterNumber,
    content: input.content,
    ...(input.force ? { force: true } : {}),
  });

  if (idempotency.decision === "skip") {
    return skipped(
      input,
      `第${input.chapterNumber}章正文未变化，已结算过（第 ${idempotency.record?.settlementCount ?? 1} 次），本次跳过，未重复写入。`,
      {
        skipReason: "already-settled",
        explanation: explainAlreadySettled(input, idempotency),
        idempotency: {
          outcome: "skipped-duplicate",
          contentFingerprint: idempotency.fingerprint,
          settlementCount: idempotency.record?.settlementCount ?? 1,
          ...(idempotency.record?.settledAt ? { previouslySettledAt: idempotency.record.settledAt } : {}),
        },
      },
    );
  }

  if (!options.llmExtractor) {
    return failed(
      input,
      "settlement-extractor-unavailable",
      {
        whatHappened: `第${input.chapterNumber}章的记忆没写上：当前会话没法从正文里读出人物位置、伏笔这些事。`,
        whyItMatters: "没有抽出来就没法记下本章发生了什么；这次没有写入任何记忆，也没有当成已经结算。",
        suggestedAction: "确认模型可用后，让叙述者再结算这一章。正文已经保存，不会丢稿。",
      },
    );
  }

  let extraction: ChapterEventExtractionResult;
  /** LLM 原始输出 events 数组（未校验/未去重/未归一化）：causedBy 序号语义以它的下标为准。 */
  let rawExtractorEvents: readonly unknown[] = [];
  const entityDictionary = buildEntityDictionary(storage, input.bookId);
  // 抽取前取出当前台账 open fact 快照，注入 LLM prompt 让其只抽增量、沿用已有槽位。
  // 按本章出场实体挑选（不是只取最近更新的若干条），长书里久未出场的老角色回归时也能看到他的已有状态。
  const relevantEntities = collectChapterRelevantEntities(storage, {
    bookId: input.bookId,
    chapterNumber: input.chapterNumber,
    content: input.content,
    entityDictionary,
  });
  const currentLedger = selectExtractorLedgerContext(storage, {
    bookId: input.bookId,
    chapterNumber: input.chapterNumber,
    content: input.content,
    entityDictionary,
  });
  // 伏笔台账：把本章之前仍未回收的伏笔（经纬条目 + 已应用事件派生的阶段）交给抽取器，
  // 让推进/触发/回收事件沿用伏笔名作 key，并挂回同一条目。本章提到的伏笔优先，不被上限挤掉。
  const openForeshadows = loadOpenForeshadowSnapshots(storage, input.bookId, input.chapterNumber, {
    chapterContent: input.content,
    relevantNames: relevantEntities.names,
  });
  try {
    // 实体身份链：结算前从经纬构建实体字典，注入抽取 prompt 并在写入端归一化。
    // 字典为空（书还没有实体条目/表未建）时 extractNarrativeEventsFromChapter 内部按无字典降级。
    // llmExtractor 之外包一层只读捕获：LLM 原始 events 数组（校验/去重前的完整列表），
    // causedBy 的序号语义以它的下标为准；抓取失败只损失序号对齐精度，不影响抽取主体。
    const baseExtractor = options.llmExtractor;
    extraction = await extractNarrativeEventsFromChapter({
      bookId: input.bookId,
      chapterNumber: input.chapterNumber,
      title: input.title,
      content: input.content,
      currentLedger,
      entityDictionary,
      openForeshadows,
      llmExtractor: baseExtractor
        ? async (extractorInput) => {
          const payload = await baseExtractor(extractorInput);
          try {
            rawExtractorEvents = readRawExtractorEvents(payload);
          } catch {
            rawExtractorEvents = [];
          }
          return payload;
        }
        : options.llmExtractor,
    });
  } catch (error) {
    // 模型输出解析失败（截断、没有 JSON、JSON 无效）要说清原因：作者据此决定重试还是换模型。
    const parseError = error instanceof ChapterExtractionParseError ? error : undefined;
    return failed(
      input,
      "settlement-extraction-failed",
      {
        whatHappened: parseError
          ? `第${input.chapterNumber}章的记忆没抽出来：${parseError.message}`
          : `第${input.chapterNumber}章的记忆没抽出来：从正文里读人物位置、伏笔这些事时中断了。`,
        whyItMatters: "抽失败时如果继续结算，只能记空账或记错。这次没有写入任何记忆，也没有当成已经结算。",
        suggestedAction: parseError
          ? `${parseError.advice}正文已经保存，不会丢稿。`
          : "让叙述者再结算这一章即可。正文已经保存，不会丢稿。",
      },
    );
  }
  const warnings = [...extraction.warnings];
  let draftPool = extraction.drafts;
  // 因果链精确映射（P1 修复）：把存活草案对齐回 LLM 原始输出数组的下标。
  // 之后无论哪些草案被分流（转伏笔建议 / transient 过滤 / 超上限截断 / 风控丢弃），
  // causedBy 序号都映射回它本来指向的那一条：持久化了的绑真实 eventId，
  // 未持久化的（如 transient）安全置空，绝不错位绑到邻居。
  const rawIndexByDraft = alignRawExtractionIndices(rawExtractorEvents, extraction.drafts);
  /** T4 证据链：逐草案决策记录（含沙漏拦截），结算成功后随指纹落盘。 */
  const evidenceDrafts: Array<{
    eventType: string;
    subject: string;
    predicate: string;
    object: string;
    confidence?: number;
    riskLevel?: string;
    outcome: string;
    reason?: string;
    eventId?: string;
  }> = [];

  // 伏笔的埋设与回收由作者决定（作者原话：「伏笔得让作者埋，agent 可以给出建议，询问」）：
  // 未登记的新埋伏笔与伏笔回收不入库、不丢弃，转成伏笔建议随本次结果返回，由叙述者 AskUserQuestion 问作者。
  let suggestedForeshadows: ForeshadowSuggestion[] = [];
  // extracted 统计本次从正文抽出的全部草案（含转成伏笔建议的），与此前口径一致。
  const extractedCount = draftPool.length;
  try {
    const split = splitForeshadowSuggestions(storage, input.bookId, input.chapterNumber, draftPool, entityDictionary);
    draftPool = split.kept;
    suggestedForeshadows = split.suggestions;
    for (const suggestion of split.suggestions) {
      evidenceDrafts.push({
        eventType: suggestion.kind === "plant" ? "hook_planted" : "hook_resolved",
        subject: suggestion.name,
        predicate: suggestion.kind === "plant" ? "埋设" : "回收",
        object: suggestion.description ?? suggestion.name,
        outcome: "suggested-to-author",
        reason: "伏笔的埋设与回收由作者决定，已作为建议返回",
      });
    }
    for (const draft of split.skippedDeleted) {
      evidenceDrafts.push({
        eventType: draft.eventType,
        subject: draft.subject,
        predicate: draft.predicate,
        object: draft.object,
        ...(draft.confidence !== undefined ? { confidence: draft.confidence } : {}),
        outcome: "rejected",
        reason: "作者删掉过同名伏笔，不再建议",
      });
    }
  } catch (error) {
    warnings.push(`伏笔建议分流失败（不影响结算主体）：${error instanceof Error ? error.message : String(error)}`);
    // 分流失败时宁可不记，也不让新埋/回收绕过作者直接生效。
    draftPool = draftPool.filter((draft) => draft.eventType !== "hook_planted" && draft.eventType !== "hook_resolved");
  }

  // 收敛沙漏：阶段由 foreshadow-phase 按本书节奏档案判定——距全书终章不足 finaleWords（换算章数）为终局，
  // 过了当前卷 / 全书的 convergenceRatio 为收敛。收敛期不拦新坑（新坑本来就只作建议交作者决定），只给建议加一句提醒；
  // 终局列出全部未回收伏笔，提示作者集中安排回收（只提示不代收）。
  // 分母优先用调用方透传的 targetChapters，否则取本书节奏档案的 targetChapters（book.json）；都没有时跳过守卫。
  let convergencePhase = false;
  try {
    const phaseProfile = await loadSettlementPacingProfile(input, options, storage);
    const targetChapters = options.targetChapters !== undefined && options.targetChapters > 0
      ? options.targetChapters
      : phaseProfile?.targetChapters;
    if (targetChapters !== undefined && targetChapters > 0) {
      const phase = foreshadowPhase(input.chapterNumber, targetChapters, phaseProfile);
      if (phase !== "development") {
        convergencePhase = true;
        const plantSuggestions = suggestedForeshadows.filter((item) => item.kind === "plant").length;
        if (plantSuggestions > 0) {
          const pct = Math.round((input.chapterNumber / Math.max(1, targetChapters)) * 100);
          warnings.push(
            `收敛期提醒：叙事已进入${phase === "finale" ? "终局" : "收敛"}期（进度 ${pct}%），本章疑似新埋 ${plantSuggestions} 条伏笔，已作为建议交作者决定；若不打算本书回收，可不登记或在伏笔中心标记。`,
          );
        }
        if (phase === "finale") {
          const openStatuses = ["已埋设", "部分揭示", "唤醒中"];
          const categories = getJingweiCategoryAliases("foreshadowing");
          const openRows = storage.sqlite.prepare<{ title: string; fields_json: string | null }>(`
            SELECT title, fields_json FROM story_jingwei_entry
            WHERE book_id = ? AND category IN (${sqlInPlaceholders(categories)}) AND deleted_at IS NULL
          `).all(input.bookId, ...categories) as Array<{ title: string; fields_json: string | null }>;
          const openTitles = openRows
            .filter((row) => {
              try {
                const fields = JSON.parse(row.fields_json ?? "{}") as { status?: unknown };
                return !fields.status || openStatuses.includes(String(fields.status));
              } catch {
                return true;
              }
            })
            .map((row) => row.title);
          if (openTitles.length > 0) {
            warnings.push(`终局回收提醒：仍有 ${openTitles.length} 个未回收伏笔——${openTitles.slice(0, 8).join("、")}${openTitles.length > 8 ? " 等" : ""}。`);
          }
        }
      }
    }
  } catch (error) {
    warnings.push(`收敛沙漏检查失败（不影响结算主体）：${error instanceof Error ? error.message : String(error)}`);
  }

  // P1-5 噪声收敛（作者 11-24：「任何一件无关紧要的事件都记录」）：transient 不进事件与事实台账，只留证据；
  // 再按节奏档案的每章上限截断（plot > state > transient，再按置信度）。作者否决过的伏笔建议不再提。
  const rejectedForeshadows = loadRejectedKeys(storage, input.bookId, "foreshadow-suggestion");
  if (rejectedForeshadows.size > 0) {
    suggestedForeshadows = suggestedForeshadows.filter((item) => !rejectedForeshadows.has(normalizeRejectionKey(item.name)));
  }
  {
    const transient = draftPool.filter((draft) => effectiveTier(draft) === "transient");
    for (const draft of transient) {
      evidenceDrafts.push({
        eventType: draft.eventType,
        subject: draft.subject,
        predicate: draft.predicate,
        object: draft.object,
        confidence: draft.confidence,
        outcome: "transient-evidence-only",
        reason: "瞬时反应（transient），只留证据，不记入长期记忆",
      });
    }
    const capped = capSettlementDrafts(
      draftPool.filter((draft) => effectiveTier(draft) !== "transient"),
      await resolveEventsPerChapterMax(input, options, storage),
    );
    for (const draft of capped.dropped) {
      evidenceDrafts.push({
        eventType: draft.eventType,
        subject: draft.subject,
        predicate: draft.predicate,
        object: draft.object,
        confidence: draft.confidence,
        outcome: "dropped-over-limit",
        reason: "超出每章事件上限，按重要程度舍弃",
      });
    }
    if (capped.dropped.length > 0) {
      warnings.push(`本章抽出的事件超过每章上限（${capped.kept.length} 条），按重要程度舍弃了 ${capped.dropped.length} 条：${capped.dropped.slice(0, 5).map((draft) => `${draft.subject}/${draft.predicate}`).join("、")}${capped.dropped.length > 5 ? " 等" : ""}。`);
    }
    draftPool = capped.kept;
  }

  const events: NarrativeEvent[] = [];
  const historyEvents = loadCausalHistory(storage, input.bookId, input.chapterNumber, draftPool);
  const pendingDrafts: NarrativeEventDraft[] = [];
  const pendingDecisions: SettlementRiskDecision[] = [];

  for (const draft of draftPool) {
    const decision = decideSettlementRisk(draft, config.settlement);
    if (decision.decision === "reject") {
      warnings.push(`丢弃事件草案：${decision.reason}`);
      evidenceDrafts.push({
        eventType: draft.eventType,
        subject: draft.subject,
        predicate: draft.predicate,
        object: draft.object,
        ...(draft.confidence !== undefined ? { confidence: draft.confidence } : {}),
        outcome: "rejected",
        reason: decision.reason,
      });
      continue;
    }
    pendingDrafts.push(draft);
    pendingDecisions.push(decision);
  }

  const now = options.now?.() ?? new Date();
  const provisional = pendingDrafts.map((draft, index) => materializeEvent(input, draft, pendingDecisions[index]!, now));

  // 因果链精确映射（P1 修复）：原始抽取序号 → 持久化 eventId。
  // 走到这里仍未入库的草案（转伏笔建议 / transient 只留证据 / 超上限截断 / 风控丢弃）
  // 不在映射里：序号指向它们时因果边置空，绝不 reinterpret 成邻居的下标。
  const rawIndexToEventId = new Map<number, string>();
  for (const [index, draft] of pendingDrafts.entries()) {
    const rawIndex = rawIndexByDraft.get(draft);
    if (rawIndex !== undefined && !rawIndexToEventId.has(rawIndex)) {
      rawIndexToEventId.set(rawIndex, provisional[index]!.id);
    }
  }
  // 描述类引用（subject / subject|predicate）的防错位护栏：
  // 引用在本批只命中「未持久化」草案（最典型：transient）时，禁向历史下落——
  // 否则会绑到此前章节同主体的无关事件上。本批同时存在持久化命中时不压制，
  // 由 resolveCausedByRefs 按既有「最近前驱」语义选择。
  const persistedDraftSet = new Set<NarrativeEventDraft>(pendingDrafts);
  const unpersistedSubjectKeys = new Set<string>();
  const unpersistedPairKeys = new Set<string>();
  for (const draft of extraction.drafts) {
    if (persistedDraftSet.has(draft)) continue;
    const subject = normalizeRefText(draft.subject);
    const predicate = normalizeRefText(draft.predicate);
    if (subject) {
      unpersistedSubjectKeys.add(subject);
      if (predicate) unpersistedPairKeys.add(`${subject}|${predicate}`);
    }
  }

  const hookLinks = inferHookCausalLinks([...historyEvents, ...provisional]);
  for (const [index, draft] of pendingDrafts.entries()) {
    const event = provisional[index]!;
    const refs = draft.causedBy ?? [];
    const preResolved: string[] = [];
    const resolverRefs: string[] = [];
    for (const ref of refs) {
      const text = normalizeRefText(ref);
      if (/^\d+$/u.test(text)) {
        // 序号引用：0 起始、以 LLM 原始输出数组下标为准（抽取提示词的明确约定）。
        // 先按纯数字事件 id 直接命中（极少数自定义 id 全数字时与原语义一致），再按下标映射；
        // 在范围内但未持久化（如 transient）→ 丢弃该边，绝不 reinterpret 成邻居；
        // 只有越界的数字才按 1 起始写法兜底（越界不存在 0 起始所指，不会错绑）。
        const asId = resolveCausedByRefs({ refs: [text], current: event, batch: [], history: historyEvents });
        if (asId.length > 0) {
          preResolved.push(...asId);
          continue;
        }
        const rawIndex = Number(text);
        const inRange = rawIndex >= 0 && rawIndex < rawExtractorEvents.length;
        const candidates: number[] = inRange
          ? [rawIndex]
          : rawIndex >= 1 && rawIndex - 1 < rawExtractorEvents.length
            ? [rawIndex - 1]
            : [];
        for (const candidate of candidates) {
          const targetId = rawIndexToEventId.get(candidate);
          if (targetId && targetId !== event.id) {
            preResolved.push(targetId);
            break;
          }
        }
        continue;
      }
      if (!text) continue;
      if (text.includes("|")) {
        const [subjectPart, predicatePart] = text.split("|", 2);
        const pairKey = `${normalizeRefText(subjectPart ?? "")}|${normalizeRefText(predicatePart ?? "")}`;
        if (unpersistedPairKeys.has(pairKey)) continue;
      } else if (unpersistedSubjectKeys.has(text)) {
        continue;
      }
      resolverRefs.push(ref);
    }
    const resolved = [
      ...preResolved,
      ...resolveCausedByRefs({
        refs: resolverRefs,
        current: event,
        batch: provisional,
        history: historyEvents,
      }),
    ];
    const causedBy = [...new Set([...(hookLinks.get(event.id) ?? []), ...resolved])];
    const withCauses = causedBy.length > 0 ? { ...event, causedBy } : { ...event };
    const decision = pendingDecisions[index]!;
    evidenceDrafts.push({
      eventType: draft.eventType,
      subject: draft.subject,
      predicate: draft.predicate,
      object: draft.object,
      ...(draft.confidence !== undefined ? { confidence: draft.confidence } : {}),
      riskLevel: decision.riskLevel,
      outcome: decision.decision === "auto_apply" ? "auto-apply" : "pending-review",
      ...(isUnappliedHighRisk(withCauses) ? { reason: decision.reason } : {}),
      eventId: withCauses.id,
    });
    events.push(withCauses);
  }

  // 结构打分在同步提交事务里跑，本书节奏档案（悬空伏笔线）要在事务前读好；读不到按规则默认。
  const structurePacingProfile = await loadSettlementPacingProfile(input, options, storage);
  // 高风险待确认只留事件和证据，不写入生效状态。重结算沿用既有裁决（包括仍待确认的事件）。
  const stateEvents = events.filter((event) => !isUnappliedHighRisk(
    idempotency.decision === "resettle" ? readExistingEvent(storage, event.id) ?? event : event,
  ));
  const settledAt = (input.confirmedAt ? new Date(input.confirmedAt) : (options.now?.() ?? new Date())).toISOString();
  const chapterStateDelta: ChapterStateDelta = {
    chapterNumber: input.chapterNumber,
    origin: `settle:${idempotency.fingerprint}:${idempotency.record ? idempotency.record.settlementCount + 1 : 1}`,
    ...(input.title ? { title: input.title } : {}),
    characters: stateEvents
      .filter((event) => event.eventType === "character_state_changed")
      .map((event) => ({
        characterId: event.subject,
        currentState: event.object,
        knowledge: [],
      })),
    relationships: stateEvents
      .filter((event) => event.eventType === "relationship_changed")
      .map((event) => ({
        source: event.subject,
        target: event.object,
        relationType: event.predicate,
        sentiment: "neutral" as const,
        status: "evolving" as const,
        description: event.evidenceText,
      })),
    hooks: stateEvents.flatMap((event) => {
      if (
        event.eventType !== "hook_planted"
        && event.eventType !== "hook_progressed"
        && event.eventType !== "hook_triggered"
        && event.eventType !== "hook_resolved"
      ) {
        return [];
      }
      return [{
        hookId: event.subject,
        action: event.eventType === "hook_planted" ? "upsert" as const : event.eventType === "hook_resolved" ? "resolve" as const : "mention" as const,
        type: event.predicate,
        status: event.eventType === "hook_resolved"
          ? "resolved" as const
          : event.eventType === "hook_planted"
            ? "open" as const
            : "progressing" as const,
        expectedPayoff: event.object,
        notes: event.evidenceText || event.object,
      }];
    }),
    ...(stateEvents.find((event) => event.eventType === "timeline_advanced")
      ? {
        timeline: {
          chapter: input.chapterNumber,
          storyTime: stateEvents.find((event) => event.eventType === "timeline_advanced")!.object,
          label: stateEvents.find((event) => event.eventType === "timeline_advanced")!.predicate,
          durationFromPrev: "",
        },
      }
      : {}),
    commitments: [],
    resources: [],
    knowledge: [],
    notes: warnings.slice(0, 8),
  };
  let commit: {
    readonly persisted: PersistedSettlementEvents;
    readonly applied: ReturnType<typeof applyNarrativeEvents>;
    readonly eventResults: NarrativeEvent[];
    readonly downgradedPendingIds: string[];
    readonly record: ReturnType<typeof recordChapterSettlement>;
    readonly stateRevision: number;
    readonly stateFingerprint: string;
  };
  try {
    const committed = await publishCurrent(() => commitChapterStateDelta(storage, {
      bookId: input.bookId,
      delta: chapterStateDelta,
      ...(typeof input.expectedStateRevision === "number" ? { expectedStateRevision: input.expectedStateRevision } : {}),
      now: () => Date.parse(settledAt) || Date.now(),
      project: () => {
        // 章级乐观校验：幂等判定在抽取（LLM，耗时）之前做，期间若同一章已被另一次结算提交过，
        // 本次依据的旧台账（作废旧事实、previousRecord）已过期。在提交事务里重读台账，变了就整体回滚，
        // 按版本冲突让调用方重试。不同章并发结算互不影响：delta 按章归约、同章只留最新一条。
        assertSettlementLedgerUnchanged(storage, input.bookId, input.chapterNumber, idempotency.record);
        const persisted = persistSettlementEvents(storage, events, warnings);
        const eventResults = [...persisted.all];

        // 台账固定行为：被新状态取代的旧状态永远关闭，没有本书开关。
        const applied = applyNarrativeEvents(storage, input.bookId, persisted.reducible);
        if (applied.failedEvents.length > 0) {
          const details = applied.failedEvents
            .map((failed) => `${failed.id}: ${failed.error}`)
            .join("；");
          // reducer 已捕获底层写入异常，但章后结算不能把“事实未写成”的结果
          // 当成 pending 后登记为已结算；抛出后由外层 SQLite 事务整体回滚，保留可重试性。
          throw new Error(`narrative-reducer-failed: ${details}`);
        }
        const downgradedPendingIds: string[] = [];

        // T-14①：上一次结算里由机器自动应用的事件 id。必须在本次 artifact 覆盖（同指纹强制重结算）之前读取。
        const previousMachineApplied = idempotency.record
          ? readMachineAppliedEventIds(storage, input.bookId, input.chapterNumber, idempotency.record.contentFingerprint)
          : undefined;
        // 本次机器自动应用的事件：归约器直接应用的，加上「事实已存在而跳过」的（两者都是机器写成 applied，作者没经手）；
        // 沿用的既有事件若上次就是机器应用、且仍是 applied，继续记为机器应用，名单随重结算延续下去。
        const machineAppliedEventIds = new Set<string>([...applied.appliedEventIds, ...applied.skippedEventIds]);
        for (const event of eventResults) {
          if (event.status === "applied" && previousMachineApplied?.has(event.id)) machineAppliedEventIds.add(event.id);
        }

        // T-14①③：改写后本次不再产出的旧事件所派生的事实，只作废机器自动应用、作者没裁决过的那部分，
        // 并把被它们关闭的前驱值重新打开。旧台账的 eventIds 必须在 recordChapterSettlement 覆盖前读取。
        if (idempotency.record) {
          const producedIds = new Set(eventResults.map((event) => event.id));
          const retirement = retireStaleMachineFacts(storage, {
            bookId: input.bookId,
            chapterNumber: input.chapterNumber,
            staleEventIds: idempotency.record.eventIds.filter((id) => !producedIds.has(id)),
            machineAppliedEventIds: previousMachineApplied,
            updatedAt: new Date(settledAt).toISOString(),
          });
          if (retirement.retired > 0) {
            warnings.push(
              `第${input.chapterNumber}章改写后，旧正文里机器自动记下的 ${retirement.retired} 条事实已不再成立，已作废`
              + (retirement.reopened > 0 ? `；被它们替换掉的 ${retirement.reopened} 条旧值已恢复。` : "。")
              + "作者批准过的事实保持不动。",
            );
          }
          if (retirement.unknownProvenance > 0) {
            warnings.push(
              `第${input.chapterNumber}章改写前的 ${retirement.unknownProvenance} 条旧事实无法确认是机器自动记下的还是作者批准过的`
              + "（上一次结算来自旧版本，没有留下这项记录），已保留不动。若它们已不符合新正文，请在叙事记忆面板里逐条作废。",
            );
          }
        }

        // 结算真正跑完才登记台账：登记的是「这份正文已被结算」，下一次同内容调用据此跳过。
        const record = recordChapterSettlement(storage, {
          bookId: input.bookId,
          chapterNumber: input.chapterNumber,
          contentFingerprint: idempotency.fingerprint,
          eventIds: eventResults.map((event) => event.id),
          settledAt,
          ...(idempotency.record ? { previousRecord: idempotency.record } : {}),
        });

        // T4 证据链与事件、事实、结算台账同事务提交，避免留下半套记忆。
        const appliedById = new Map(eventResults.map((event) => [event.id, event.status] as const));
        const artifact = {
          chapterNumber: input.chapterNumber,
          chapterTitle: input.title ?? null,
          settledAt,
          /** 机器自动应用（作者没经手）的事件 id；下次改写重结算据此区分可作废的机器派生与作者裁决（T-14①）。 */
          machineAppliedEventIds: [...machineAppliedEventIds],
          /** 交作者决定的伏笔建议（未入库），仅留档给面板回看。 */
          ...(suggestedForeshadows.length > 0 ? { suggestedForeshadows } : {}),
          drafts: evidenceDrafts.map((entry) => {
            const eventStatus = entry.eventId ? appliedById.get(entry.eventId) : undefined;
            return {
              ...entry,
              ...(eventStatus ? { eventStatus } : {}),
              ...(eventStatus === "pending" && entry.riskLevel === "high" && entry.outcome === "auto-apply"
                ? { outcome: "pending-review", reason: "此高风险事件仍待核对，尚未写入事实。" }
                : {}),
            };
          }),
        };
        storage.sqlite.prepare(`
          INSERT OR REPLACE INTO narrative_settlement_artifact
            (book_id, chapter_number, content_fingerprint, artifact_json, created_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(
          input.bookId,
          input.chapterNumber,
          idempotency.fingerprint,
          JSON.stringify(artifact),
          settledAt,
        );
        pruneSettlementArtifacts(storage, input.bookId, input.chapterNumber);
        replaceChapterMentions(storage, input.bookId, input.chapterNumber, extraction.mentionedEntities);
        // 故事时间锚：与出场名单一样按章整批替换（时间轴与矛盾读取时现算）。
        replaceChapterStoryTimeAnchors(storage, input.bookId, input.chapterNumber, extraction.timeAnchors ?? [], Date.parse(settledAt) || Date.now());
        backfillHookCausalLinks(storage, input.bookId);
        scoreAndPersistNarrativeStructure(storage, input.bookId, input.chapterNumber, Date.parse(settledAt) || Date.now(), structurePacingProfile);

        return { persisted, applied, eventResults, downgradedPendingIds, record };
      },
    }));
    if (committed.idempotent || !committed.projection) {
      throw new Error("chapter-state-delta-replayed-without-projection");
    }
    commit = {
      ...committed.projection,
      stateRevision: committed.resultingRevision,
      stateFingerprint: committed.fingerprint,
    };
  } catch (error) {
    if (error instanceof RevisionConflictError || error instanceof ChapterSettlementRaceError) {
      return failed(
        input,
        "state-revision-conflict",
        {
          whatHappened: `第${input.chapterNumber}章的记忆没写上：这本书的故事状态刚被另一次结算或手工修订改过。`,
          whyItMatters: "强行覆盖会丢掉刚才那次改动，人物位置、伏笔或修为可能对不上。正文已经保存，不会丢稿。",
          suggestedAction: "直接再结算一次这一章即可，系统会按最新状态接着写；不要手工填版本号。",
        },
      );
    }
    return failed(
      input,
      "settlement-commit-failed",
      {
        whatHappened: `第${input.chapterNumber}章的记忆没写上，已经整体回滚，没有留下半成品。`,
        whyItMatters: "人物位置、伏笔和结算记录必须一次写完；只写一半会对不上。正文已经保存，不会丢稿。",
        suggestedAction: "让叙述者再结算这一章即可。这次没有记成已结算，可以安全重试。",
      },
    );
  }

  signal.throwIfAborted();
  const { persisted, applied, eventResults, downgradedPendingIds, record, stateRevision, stateFingerprint } = commit;
  const derivedEvents = eventResults.filter((event) => !isUnappliedHighRisk(event));

  // 实体索引（参与者 / 关系边 / 状态流水）由经纬 + 记忆派生；失败不影响已提交的结算。
  // 结果与整本重建逐行一致，只把变化的行写回：结算之外的写入（审批、手工改事实、回收站恢复）也在这里一并追上。
  // 首次结算按本章增量推导；改写重结算（同章换了正文）牵动旧事件作废与前驱重开，保守地整本推导。
  try {
    const entityIndex = refreshNarrativeEntityIndex(storage, input.bookId, { incremental: idempotency.decision !== "resettle" });
    if (entityIndex.ok && entityIndex.duplicateEntryIds.length > 0) {
      warnings.push(`设定与地图里有 ${entityIndex.duplicateEntryIds.length} 个条目与其他条目同名（去掉括号注释后），没有进入实体索引，关系图里不会出现。建议合并重复条目或改成可区分的名字。`);
    }
  } catch (error) {
    warnings.push(`实体索引未更新（不影响结算）：${error instanceof Error ? error.message : String(error)}`);
  }

  // 场景校验 S1：读刷新后的实体索引，用本章新状态对照截至上一章的状态。只提示、不拦、不改正文；
  // 失败只记日志，结算照常完成。
  let sceneCheck: ChapterSceneCheckResult | undefined;
  try {
    sceneCheck = await (options.sceneCheck ?? runChapterSceneCheck)(storage, {
      bookId: input.bookId,
      chapterNumber: input.chapterNumber,
      content: input.content,
      ...(options.bookRoot?.trim() ? { bookRoot: options.bookRoot } : {}),
    });
    if (sceneCheck.found > 0) warnings.push(sceneCheck.summary);
  } catch (error) {
    console.warn(`[chapter-settlement] 第${input.chapterNumber}章场景校验失败（不影响结算）：${error instanceof Error ? error.message : String(error)}`);
    // 也要让作者看到：只写日志的话，「校验没跑」和「校验通过、没有矛盾」在界面上一模一样。
    warnings.push("本章场景校验没有执行（不影响结算）：人物生死、去向、所在的前后矛盾这次没查。可以在「叙事体检」里手动再查一次。");
  }

  try {
    await refreshBookEntityEmbeddings({ storage, bookId: input.bookId, dictionary: entityDictionary });
  } catch (error) {
    warnings.push(`实体语义向量未更新（不影响结算）：${error instanceof Error ? error.message : String(error)}`);
  }

  // 角色内核重算（CharacterKernelConfig.enabled 时才生效）。
  // 失败只 warn 不阻断：内核是增强信息，结算主体（facts/events）已成功落库。
  signal.throwIfAborted();
  if (config.characterKernel.enabled) {
    if (!options.kernelGenerateText) {
      warnings.push("角色内核已启用，但当前会话没法重算角色状态，本章先跳过。");
    } else {
      const generateText = options.kernelGenerateText;
      const chapterCharacters = new Set<string>();
      for (const event of derivedEvents) {
        chapterCharacters.add(event.subject);
        chapterCharacters.add(event.object);
      }
      for (const character of chapterCharacters) {
        if (!character.trim()) continue;
        try {
          const result = await reconcileCharacterKernel({
            storage,
            bookId: input.bookId,
            chapterNumber: input.chapterNumber,
            characterId: character,
            config: config.characterKernel,
            chapterExcerpt: input.content,
            relatedRecords: pickRelatedRecords(derivedEvents, character),
            generateText: async (request) => {
              signal.throwIfAborted();
              const response = await generateText(request);
              signal.throwIfAborted();
              return response;
            },
            ...(options.now ? { now: options.now } : {}),
          });
          if (!result.ok && result.reason === "llm-failed") {
            warnings.push(`角色「${character}」的状态没能重算出来，本章先跳过。`);
          } else if (!result.ok && result.reason === "parse-failed") {
            warnings.push(`角色「${character}」内核重算输出无法解析：${result.error ?? "unknown"}`);
          } else if (result.ok) {
            // 第一版仅重算并保存角色内核，暂不做启发式 OOC 告警，避免假检查误导。
          }
        } catch (error) {
          warnings.push(`角色「${character}」内核重算异常：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }

  // 章级摘要自生产（闭环灵魂）：结算完成后用轻量 LLM 调用生成 50-100 字剧情摘要，
  // 写入经纬 chapter-summaries 类目。下一章写前的 recent-summary 通道会自动召回——
  // 形成「写→结算→摘要→喂下章」的自进化环。
  // T1 张力评分与摘要解耦为第二个独立调用（墨枢方案）：模型经常在混合契约里丢掉
  // tensionScore 导致断流；独立小调用 + 容错解析 + -1 未评估哨兵根治该问题。
  // 失败只 warn 不阻断：摘要是增强信息，结算主体（facts/events）已成功落库。
  // 记忆系统零参数化：章摘要永远自动生成（没有开关）；没有可用模型时如实告知跳过。
  signal.throwIfAborted();
  if (!options.kernelGenerateText) {
    warnings.push("当前会话没有可用模型，本章自动摘要先跳过。");
  } else {
    try {
      const summaryResponse = await options.kernelGenerateText({
        messages: [
          {
            role: "system",
            content: [
              "你是网文章节摘要器。阅读章节正文，输出严格 JSON（不要解释、不要代码块围栏）：",
              '{"summary":"50-100字的剧情要点总结，涵盖关键人物/事件/结果"}',
              "summary 必须是独立可读的一段话。不要输出张力评分——评分由独立的评估器负责。",
            ].join("\n"),
          },
          { role: "user", content: `第${input.chapterNumber}章${input.title ? `《${input.title}》` : ""}正文：\n${buildChapterSummaryExcerpt(input.content)}` },
        ],
        temperature: 0.2,
        maxTokens: 300,
      });
      signal.throwIfAborted();
      let summaryText = "";
      try {
        const fenced = summaryResponse.text.match(/```(?:json)?\s*([\s\S]*?)```/iu)?.[1]?.trim();
        const text = fenced ?? summaryResponse.text.trim();
        const start = text.indexOf("{");
        const end = text.lastIndexOf("}");
        const raw = start >= 0 && end > start ? text.slice(start, end + 1) : text;
        const parsed = JSON.parse(raw) as { summary?: unknown };
        if (typeof parsed.summary === "string" && parsed.summary.trim()) summaryText = parsed.summary.trim();
      } catch {
        // JSON 解析失败：只把原始文本当摘要使用。
        if (summaryResponse.text.trim()) summaryText = summaryResponse.text.trim().slice(0, 200);
      }
      if (!summaryText) {
        warnings.push("本章自动摘要生成结果为空，已跳过写入（张力评分随之跳过）。");
      } else {
        // T1 独立张力评分：前章基线取上一章权威摘要的 tension_score（负值哨兵不算基线）。
        const previousEntryId = findChapterSummaryEntryId(storage, input.bookId, input.chapterNumber - 1);
        let previousScore100: number | undefined;
        if (previousEntryId) {
          const row = storage.sqlite.prepare<{ fields_json: string | null }>(
            "SELECT fields_json FROM story_jingwei_entry WHERE id = ? AND deleted_at IS NULL AND COALESCE(lifecycle, 'active') <> 'archived'",
          ).get(previousEntryId);
          const prevScore = parseSummaryFields(row?.fields_json).tension_score;
          if (typeof prevScore === "number" && prevScore >= 0) previousScore100 = Math.round(prevScore * 10);
        }

        const scored = await scoreChapterTension(
          {
            chapterNumber: input.chapterNumber,
            ...(input.title ? { title: input.title } : {}),
            content: input.content,
            ...(previousScore100 !== undefined ? { previousScore100 } : {}),
          },
          options.kernelGenerateText,
        );

        await publishCurrent(() => upsertChapterSummaryEntry({
          storage,
          bookId: input.bookId,
          chapterNumber: input.chapterNumber,
          title: input.title,
          summary: summaryText,
          // -1 哨兵区分「低分」与「评分失败」，不伪造中性分。
          ...(scored.status === "evaluated" ? { tensionScore: scored.composite, tensionDims: scored.dims }
            : { tensionScore: TENSION_UNEVALUATED }),
          now: options.now?.() ?? new Date(),
        }));
        if (scored.status !== "evaluated") {
          warnings.push(`本章张力评分失败，已标记未评估（${TENSION_UNEVALUATED}）：${scored.reason}`);
        }
        // 层级前情：本章章摘要变了 → 覆盖本章的卷摘要 / 全书梗概标过期；再把刷新排进后台队列
        // （卷写完或当前卷每满一段时生成卷摘要，必要时生成全书梗概）。排队即返回，不等模型，失败只记日志、下次重试。
        try {
          const arcPacingProfile = await loadSettlementPacingProfile(input, options, storage);
          signal.throwIfAborted();
          markArcSummariesStaleForChapter(storage, input.bookId, input.chapterNumber);
          (options.arcSummaryScheduler ?? scheduleArcSummaryRefresh)({
            storage,
            bookId: input.bookId,
            generateText: options.kernelGenerateText,
            ...(options.now ? { now: options.now } : {}),
            ...(arcPacingProfile ? { pacingProfile: arcPacingProfile } : {}),
          });
        } catch (error) {
          console.warn(`[chapter-settlement] 第${input.chapterNumber}章后层级前情刷新未能排队（不影响结算）：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } catch (error) {
      warnings.push(`本章自动摘要生成失败（不影响结算主体）：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 世界地图空间校验（Slice 1B-2 收口双写）：实体索引已刷新完成，直接基于 narrative_state_change + 作者锚点
  // 做三源投影体检，不再新写 derived 锚点；带三段式 explanation，任何失败只记 warning，绝不阻断或回滚结算。
  let spatialCheck: { readonly found: number; readonly summary: string } | undefined;
  signal.throwIfAborted();
  if (bookRoot) {
    try {
      const spatial = await syncCharacterPinsFromEvents(bookRoot, {
        chapterNumber: input.chapterNumber,
        events: eventResults,
        skipDerivedPinWrite: true,
        storage,
        bookId: input.bookId,
      });
      const freshIssues = spatial.issues.filter((issue) => issue.toChapter === input.chapterNumber);
      for (const issue of freshIssues.slice(0, 5)) {
        const exp = explainSpatialIssue(issue);
        warnings.push(
          `[空间连续性] 发生了什么：${exp.whatHappened}｜为什么要看：${exp.whyItMatters}｜建议怎么做：${exp.suggestedAction}`,
        );
      }
      const traySync = await publishCurrent(() => syncUnplacedLocationsToTray(bookRoot, {
        chapterNumber: input.chapterNumber,
        events: derivedEvents,
      }));
      const trayAddedNames = new Set(traySync.addedTrayLocations.map((item) => item.name));
      for (const missing of spatial.unresolvedLocations.slice(0, 5)) {
        if (trayAddedNames.has(missing.name)) {
          warnings.push(
            `[地图待放置托盘] 第 ${missing.chapter} 章新出场地点「${missing.name}」已自动放入世界地图「待放置托盘」，可在地图页拖上画布或忽略。`,
          );
          continue;
        }
        warnings.push(
          `[空间未登记地点] 发生了什么：第 ${missing.chapter} 章事件提到「${missing.characterName}」前往/位于「${missing.name}」，但该地点尚未登记在世界地图中。｜为什么要看：未落图的地点无法参与路程耗时与连续性校验。｜建议怎么做：调用 jingwei.write(action="map", mapAction="upsert_location", location={ name: "${missing.name}" }) 补登该地点（待审），或在世界地图中手动添加。`,
        );
      }
      spatialCheck = {
        found: freshIssues.length,
        summary: freshIssues.length > 0
          ? `空间连续性：发现 ${freshIssues.length} 处异常${spatial.unresolvedLocations.length > 0 ? `，另有 ${spatial.unresolvedLocations.length} 个未落图地点` : ""}。`
          : spatial.unresolvedLocations.length > 0
            ? `空间连续性：无路线冲突，另有 ${spatial.unresolvedLocations.length} 个未落图地点待补登。`
            : "空间连续性：未发现路线或行程异常。",
      };
    } catch (error) {
      warnings.push(`世界地图空间连续性校验失败（不影响结算）：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const storyDecisionNotices = collectStoryDecisionNotices(storage, input.bookId, eventResults);

  const resettled = idempotency.decision === "resettle";
  const idempotencyInfo: ChapterSettlementIdempotency = {
    outcome: resettled ? "resettled" : "first",
    contentFingerprint: idempotency.fingerprint,
    settlementCount: record.settlementCount,
    ...(idempotency.record?.settledAt ? { previouslySettledAt: idempotency.record.settledAt } : {}),
    ...(resettled && idempotency.previousFingerprint ? { previousContentFingerprint: idempotency.previousFingerprint } : {}),
    ...(idempotency.forced ? { forced: true } : {}),
    ...(resettled && idempotency.reason ? { reason: idempotency.reason } : {}),
    ...(resettled ? { authorDecidedPreserved: persisted.authorDecidedPreserved } : {}),
  };

  return {
    status: "completed",
    bookId: input.bookId,
    chapterId: input.chapterId,
    chapterNumber: input.chapterNumber,
    extracted: extractedCount,
    autoApplied: applied.appliedEventIds.length,
    pending: applied.pendingEventIds.length + downgradedPendingIds.length,
    highRiskPending: eventResults.filter((event) => event.status === "pending" && event.riskLevel === "high").length,
    warnings,
    events: eventResults,
    idempotency: idempotencyInfo,
    stateRevision,
    stateFingerprint,
    ...(sceneCheck ? { sceneCheck: { found: sceneCheck.found, ignored: sceneCheck.ignored, summary: sceneCheck.summary } } : {}),
    ...(spatialCheck ? { spatialCheck } : {}),
    ...(resettled ? { explanation: explainResettled(input, idempotency, persisted.authorDecidedPreserved) } : {}),
    ...(suggestedForeshadows.length > 0 ? { suggestedForeshadows } : {}),
    ...(convergencePhase ? { convergencePhase: true } : {}),
    ...(storyDecisionNotices.length > 0 ? { storyDecisionNotices } : {}),
  };
}

/** 本书节奏档案（收敛沙漏的终局 / 收敛阈值）；没有书根或读失败时返回 undefined，下游用规则默认。 */
async function loadSettlementPacingProfile(
  input: ChapterSettlementInput,
  options: ChapterSettlementOptions,
  storage: StorageDatabase,
): Promise<PacingProfile | undefined> {
  if (!options.bookRoot?.trim()) return undefined;
  return loadPacingProfile({ bookId: input.bookId, bookRoot: options.bookRoot, currentChapter: input.chapterNumber, storage }).catch(() => undefined);
}

/** 每章事件上限：显式选项 > 本书节奏档案 > 规则默认。 */
async function resolveEventsPerChapterMax(
  input: ChapterSettlementInput,
  options: ChapterSettlementOptions,
  storage: StorageDatabase,
): Promise<number> {
  if (typeof options.eventsPerChapterMax === "number") return options.eventsPerChapterMax;
  if (!options.bookRoot?.trim()) return pacingValue(undefined, "settlementEventsPerChapterMax");
  try {
    const profile = await loadPacingProfile({ bookId: input.bookId, bookRoot: options.bookRoot, currentChapter: input.chapterNumber, storage });
    return pacingValue(profile, "settlementEventsPerChapterMax");
  } catch {
    return pacingValue(undefined, "settlementEventsPerChapterMax");
  }
}

/**
 * 故事走向提示：本章已生效事件里带 storyDecision 标记的（死亡、身份揭晓、主线转折、阵营反转）。
 * 事实照记，不阻断；作者否决过的同主体同种决策不再提。
 */
export function collectStoryDecisionNotices(
  storage: StorageDatabase,
  bookId: string,
  events: readonly NarrativeEvent[],
): StoryDecisionNotice[] {
  const flagged = events.filter((event) => event.storyDecision && event.status !== "rejected" && !isUnappliedHighRisk(event));
  if (flagged.length === 0) return [];
  const rejected = loadRejectedKeys(storage, bookId, "story-decision");
  const seen = new Set<string>();
  const notices: StoryDecisionNotice[] = [];
  for (const event of flagged) {
    const key = storyDecisionRejectionKey(event.subject, event.storyDecision!);
    if (rejected.has(key) || rejected.has(storyDecisionRejectionKey(event.subject, "*")) || seen.has(key)) continue;
    seen.add(key);
    notices.push({
      kind: event.storyDecision!,
      subject: event.subject,
      summary: `${event.subject}${event.predicate}${event.object}`.slice(0, 120),
      evidenceText: event.evidenceText.slice(0, 200),
      chapterNumber: event.chapterNumber,
    });
  }
  return notices;
}
