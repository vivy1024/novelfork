/**
 * 「待确认」聚合查询（只读）。
 *
 * 有待作者确认才生效的产物散在不同入口，作者不知道去哪确认。
 * 类别集合见 PENDING_REVIEW_KINDS（面板与路由同一份契约）。
 * 本路由把它们一次聚齐：计数 + 每类前 N 条摘要。
 * 数据全部从现有权威源派生（经纬条目、narrative_event、narrative_storyline、
 * style_preset.json、style-vault 目录），不新建表、不落盘；审批动作仍走各自的原有入口。
 *
 * 口径：
 * - 角色声线：经纬角色条目已生成过 fields.voice，且还有「待审」或「待补充」字段；
 * - 文风规则：style_preset.json 来源包里 status=needs-review 的规则；
 * - 人物草稿：经纬角色分类 status=needs-review 的条目（旧稿导入从正文统计起草）；
 * - 伏笔草稿：经纬伏笔分类 status=needs-review 的条目（章后结算新埋）；
 * - 叙事事件（本章提议）：待审 narrative_event 里章号最新的一批——与写作视图
 *   「收尾」步的「本章提议」同一语义；
 * - 事实/关系草案：其余待审 narrative_event（更早章的遗留）;
 * - 改稿段：style-vault 里作者改过、但尚未「采纳为范文」的 AI 原稿对照段；
 * - 剧情线草稿：narrative_storyline 里 status=needs-review 的线（storyline.propose 归纳）。
 */

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Hono } from "hono";
import { getStorageDatabase, isSafeBookId, type StorageDatabase } from "@vivy1024/novelfork-core";

import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import { normalizeCategory } from "../engine/jingwei/unified-categories.js";
import type { StoryJingweiEntryRecord } from "../engine/jingwei/types.js";
import {
  CharacterVoiceError,
  parseCharacterVoice,
  summarizeCharacterVoice,
} from "../engine/writing-layers/character-voice.js";
import { loadStylePreset, StylePresetError } from "../engine/writing-layers/style-preset-store.js";
import {
  AUTHOR_REVISION_SOURCE_ID,
  extractRevisionPairs,
  readChapterAiDraft,
  revisionSampleId,
  STYLE_VAULT_RELATIVE_DIR,
} from "../engine/writing-layers/style-vault.js";
import { CHAPTERS_DIRECTORY, readChapterIndex } from "../engine/writing-resource/chapter-layout.js";
import { resolveChapterFile } from "../engine/writing-resource/chapter-path-guard.js";
import { listPendingNarrativeEvents } from "../engine/narrative-memory/storage.js";
import { listLedgerConflicts } from "../engine/jingwei/ledger-conflict-store.js";
import { listStorylines } from "../engine/narrative-memory/scene-store.js";
import type { NarrativeEvent } from "../engine/narrative-memory/types.js";

import {
  PENDING_REVIEW_KINDS,
  PENDING_REVIEW_LABELS,
  type PendingReviewGroup,
  type PendingReviewItem,
  type PendingReviewKind,
  type PendingReviewSummary,
  type PendingReviewTarget,
  type PendingReviewWarning,
  type RecentAppliedChange,
} from "./pending-review-contract.js";

export {
  PENDING_REVIEW_KINDS,
  PENDING_REVIEW_LABELS,
  type PendingReviewGroup,
  type PendingReviewItem,
  type PendingReviewKind,
  type PendingReviewSummary,
  type PendingReviewTarget,
  type PendingReviewWarning,
  type RecentAppliedChange,
} from "./pending-review-contract.js";

export interface CollectPendingReviewOptions {
  readonly storage: StorageDatabase;
  readonly resolveBookRoot?: (bookId: string) => string;
  /** 每类摘要条数上限（对外默认 5，内部最多 20）。 */
  readonly limit?: number;
}

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const PENDING_EVENT_SCAN_LIMIT = 200;

function clip(text: string, max = 90): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
}

function eventSentence(event: NarrativeEvent): string {
  return clip([event.subject, event.predicate, event.object].filter(Boolean).join(" · "));
}

// ---------------------------------------------------------------------------
// 六类采集
// ---------------------------------------------------------------------------

function collectVoiceItems(
  entries: readonly StoryJingweiEntryRecord[],
  warnings: PendingReviewWarning[],
): PendingReviewItem[] {
  const items: PendingReviewItem[] = [];
  for (const entry of entries) {
    if (normalizeCategory(entry.category).category !== "characters") continue;
    if (entry.fields.voice === undefined || entry.fields.voice === null) continue;
    let needsReview: number;
    let missing: number;
    try {
      const summary = summarizeCharacterVoice(parseCharacterVoice(entry.fields.voice));
      needsReview = summary.needsReview;
      missing = summary.missing;
    } catch (error) {
      warnings.push({
        code: error instanceof CharacterVoiceError ? error.code : "CHARACTER_VOICE_UNREADABLE",
        message: `角色「${entry.title}」的声线数据损坏，已从聚合里跳过；请到角色卡从历史版本恢复。`,
      });
      continue;
    }
    if (needsReview === 0 && missing === 0) continue;
    const parts = [needsReview > 0 ? `${needsReview} 项待确认` : "", missing > 0 ? `${missing} 项待补充` : ""].filter(Boolean);
    items.push({
      id: `voice:${entry.id}`,
      kind: "voice",
      typeLabel: PENDING_REVIEW_LABELS.voice,
      location: `角色「${entry.title}」`,
      summary: `声线${parts.join("、")}，确认后才写进对白约束。`,
      resolveAt: "角色卡 › 声线",
      target: { kind: "jingwei-entry", entryId: entry.id },
    });
  }
  return items;
}

interface StyleRuleDraft {
  readonly sourceId: string;
  readonly sourceTitle: string;
  readonly ruleIndex: number;
  readonly text: string;
}

async function loadStylePresetSources(bookRoot: string, warnings: PendingReviewWarning[]) {
  try {
    const loaded = await loadStylePreset(bookRoot);
    return { preset: loaded.preset, corrupted: false };
  } catch (error) {
    if (error instanceof StylePresetError) {
      warnings.push({ code: error.code, message: error.message });
      return { preset: null, corrupted: true };
    }
    throw error;
  }
}

function collectStyleRuleItems(
  preset: Awaited<ReturnType<typeof loadStylePreset>>["preset"],
): PendingReviewItem[] {
  if (!preset) return [];
  const drafts: StyleRuleDraft[] = [];
  for (const source of preset.sources) {
    source.rules.forEach((rule, ruleIndex) => {
      if (rule.status !== "needs-review") return;
      drafts.push({ sourceId: source.id, sourceTitle: source.title, ruleIndex, text: rule.text });
    });
  }
  return drafts.map((draft) => ({
    id: `styleRule:${draft.sourceId}:${draft.ruleIndex}`,
    kind: "styleRule" as const,
    typeLabel: PENDING_REVIEW_LABELS.styleRule,
    location: `来源包「${draft.sourceTitle}」`,
    summary: clip(draft.text),
    resolveAt: "文风自动蒸馏 › 审阅，或「技能文风 › 文风」规则列表",
    target: { kind: "style-panel" as const },
  }));
}

function collectForeshadowItems(entries: readonly StoryJingweiEntryRecord[]): PendingReviewItem[] {
  const items: PendingReviewItem[] = [];
  for (const entry of entries) {
    if (normalizeCategory(entry.category).category !== "foreshadowing") continue;
    if (entry.status !== "needs-review") continue;
    const plantedChapter = typeof entry.fields.plantedChapter === "number" ? entry.fields.plantedChapter : null;
    items.push({
      id: `foreshadow:${entry.id}`,
      kind: "foreshadow",
      typeLabel: PENDING_REVIEW_LABELS.foreshadow,
      location: plantedChapter !== null ? `第 ${plantedChapter} 章埋下` : "经纬 › 伏笔",
      summary: clip(entry.title),
      resolveAt: "伏笔条目（角色与设定 › 推进 › 伏笔）",
      target: { kind: "jingwei-entry", entryId: entry.id },
    });
  }
  return items;
}

/** 人物草稿：经纬人物条目 status=needs-review（旧稿导入从正文统计起草）。确认前不进实体图谱。 */
function collectCharacterItems(entries: readonly StoryJingweiEntryRecord[]): PendingReviewItem[] {
  const items: PendingReviewItem[] = [];
  for (const entry of entries) {
    if (normalizeCategory(entry.category).category !== "characters") continue;
    if (entry.status !== "needs-review") continue;
    const firstChapter = typeof entry.fields.firstChapter === "number" ? entry.fields.firstChapter : null;
    const occurrences = typeof entry.fields.occurrences === "number" ? entry.fields.occurrences : null;
    items.push({
      id: `character:${entry.id}`,
      kind: "character",
      typeLabel: PENDING_REVIEW_LABELS.character,
      location: firstChapter !== null ? `第 ${firstChapter} 章首次出现` : "经纬 › 角色",
      summary: clip(occurrences !== null ? `${entry.title}（正文出现 ${occurrences} 次），确认后才进实体图谱与场景校验。` : `${entry.title}，确认后才进实体图谱与场景校验。`),
      resolveAt: "人物条目（角色与设定 › 角色），把状态改为已确认，或删掉",
      target: { kind: "jingwei-entry", entryId: entry.id },
    });
  }
  return items;
}

function eventTargetFor(): PendingReviewTarget {
  return { kind: "events" };
}

function collectNarrativeEventItems(storage: StorageDatabase, bookId: string): {
  readonly current: readonly PendingReviewItem[];
  readonly earlier: readonly PendingReviewItem[];
} {
  const events = listPendingNarrativeEvents(storage, { bookId, limit: PENDING_EVENT_SCAN_LIMIT });
  if (events.length === 0) return { current: [], earlier: [] };
  // 「本章提议」与写作视图收尾步同义：待审事件里章号最新的一批；更早章的遗留归入事实/关系草案。
  const latestChapter = Math.max(...events.map((event) => event.chapterNumber));
  const toItem = (event: NarrativeEvent, kind: "event" | "fact", subKind: string): PendingReviewItem => ({
    id: `${kind}:${event.id}`,
    kind,
    typeLabel: PENDING_REVIEW_LABELS[kind],
    location: `第 ${event.chapterNumber} 章`,
    summary: `${subKind}：${eventSentence(event)}`,
    resolveAt: kind === "event" ? "写作视图「收尾」步，或「章后事实 › 待确认队列」" : "「章后事实 › 待确认队列」",
    target: eventTargetFor(),
  });
  const current: PendingReviewItem[] = [];
  const earlier: PendingReviewItem[] = [];
  for (const event of events) {
    const subKind = event.eventType === "relationship_changed" ? "关系草案" : event.eventType === "hook_planted" ? "伏笔动向" : "事实";
    if (event.chapterNumber === latestChapter) current.push(toItem(event, "event", subKind));
    else earlier.push(toItem(event, "fact", subKind));
  }
  return { current, earlier };
}

/** 没有 AI 原稿也保留 chapters 空；草稿损坏如实告警，不当作「没有可讨论的改稿」。 */
async function collectRevisionItems(
  bookRoot: string,
  preset: Awaited<ReturnType<typeof loadStylePreset>>["preset"],
  warnings: PendingReviewWarning[],
): Promise<PendingReviewItem[]> {
  const adoptedIds = new Set(
    preset?.sources.find((source) => source.id === AUTHOR_REVISION_SOURCE_ID)?.samples.map((sample) => sample.id) ?? [],
  );
  const vaultDir = join(bookRoot, STYLE_VAULT_RELATIVE_DIR);
  const names = await readdir(vaultDir).catch(() => [] as string[]);
  const draftChapters: number[] = [];
  for (const name of names) {
    const match = /^chapter-(\d{4,})\.json$/u.exec(name);
    if (match) draftChapters.push(Number(match[1]));
  }
  if (draftChapters.length === 0) return [];
  const index = new Map((await readChapterIndex(bookRoot)).map((entry) => [entry.number, entry] as const));
  const items: PendingReviewItem[] = [];
  for (const chapterNumber of draftChapters.sort((a, b) => a - b)) {
    const indexEntry = index.get(chapterNumber);
    if (!indexEntry) continue;
    let draft;
    try {
      draft = await readChapterAiDraft(bookRoot, chapterNumber);
    } catch (error) {
      warnings.push({
        code: "STYLE_VAULT_DRAFT_CORRUPTED",
        message: error instanceof Error ? error.message : `第 ${chapterNumber} 章的 AI 原稿无法读取。`,
      });
      continue;
    }
    if (!draft) continue;
    const currentPath = resolveChapterFile(join(bookRoot, CHAPTERS_DIRECTORY), indexEntry.fileName);
    const current = currentPath ? await readFile(currentPath, "utf8").catch(() => "") : "";
    if (!current) continue;
    for (const pair of extractRevisionPairs(draft.text, current)) {
      const id = revisionSampleId(chapterNumber, pair.authorText);
      if (adoptedIds.has(id)) continue;
      items.push({
        id: `revision:${id}`,
        kind: "revision",
        typeLabel: PENDING_REVIEW_LABELS.revision,
        location: "第 " + chapterNumber + " 章",
        summary: `作者改稿：${clip(pair.authorText)}`,
        resolveAt: "文风金库 › 采纳为范文",
        target: { kind: "vault", chapterNumber },
      });
    }
  }
  return items;
}

/** 剧情线草稿：storyline.propose 归纳出的待审线；确认/驳回就地在面板走 review 接口。 */
function collectStorylineItems(storage: StorageDatabase, bookId: string): PendingReviewItem[] {
  return listStorylines(storage, bookId)
    .filter((line) => line.status === "needs-review")
    // 后提的草稿排前面——叙述者一次归纳提一批，先看最新的主张。
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((line) => ({
      id: `storyline:${line.id}`,
      kind: "storyline" as const,
      typeLabel: PENDING_REVIEW_LABELS.storyline,
      location: line.kind === "main" ? "主线" : line.kind === "other" ? "未分类" : `类别 ${line.kind}`,
      summary: `剧情线草稿「${line.name}」${line.goal ? `：${clip(line.goal, 60)}` : ""}，确认后进入故事推进。`,
      resolveAt: "本面板就地确认或驳回",
      target: { kind: "storyline" as const, storylineId: line.id },
    }));
}

/**
 * 机器写入冲突（T-24）：后台结算/抽取带着读到的版本写条目，作者在它读取之后改过，
 * 机器这一版就没落库，记在这里等作者核对。作者内容与机器一版都在经纬条目的历史里。
 */
function collectLedgerConflictItems(storage: StorageDatabase, bookId: string): PendingReviewItem[] {
  return listLedgerConflicts(storage, bookId).map((conflict) => ({
    id: `conflict:${conflict.id}`,
    kind: "conflict" as const,
    typeLabel: PENDING_REVIEW_LABELS.conflict,
    location: `条目「${conflict.title || conflict.entryId}」`,
    summary: `机器（${conflict.changedBy}）想写入 ${conflict.changedFields.join("、")}，但作者在它读取之后改过这一条；机器这一版没有落盘，请核对保留哪一版。`,
    resolveAt: "本面板就地核对，或去经纬条目页看历史版本",
    target: { kind: "ledger-conflict" as const, entryId: conflict.entryId },
  }));
}

// ---------------------------------------------------------------------------
// 聚合
// ---------------------------------------------------------------------------

/** SQLite 的「表不存在」错误：旧库尚未迁移到时按空集降级，其余异常不得静默吞掉。 */
function isMissingTableError(error: unknown, table: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("no such table") && message.includes(table);
}

/** 最近 AI 已自动生效的改动：最新生效事实（可一键 undo_fact）与经纬修订（可一键 revert）。 */
function collectRecentAppliedChanges(
  storage: StorageDatabase,
  bookId: string,
  limit: number,
  warnings: PendingReviewWarning[],
): RecentAppliedChange[] {
  const items: RecentAppliedChange[] = [];
  try {
    const facts = storage.sqlite.prepare<{
      id: string;
      subject: string;
      predicate: string;
      object: string;
      sourceChapter: number | null;
      updatedAt: string;
    }>(`
      SELECT id, subject, predicate, object, source_chapter AS sourceChapter, updated_at AS updatedAt
      FROM narrative_fact
      WHERE book_id = ? AND source_type = 'event' AND valid_until_chapter IS NULL
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(bookId, Math.max(limit, 8));
    for (const f of facts) {
      items.push({
        id: `applied-fact:${f.id}`,
        kind: "fact",
        title: `${f.subject} · ${f.predicate}`,
        detail: clip(f.object, 80),
        ...(typeof f.sourceChapter === "number" ? { chapterNumber: f.sourceChapter } : {}),
        updatedAt: f.updatedAt,
        factId: f.id,
      });
    }
  } catch (error) {
    // 旧库可能还没有 narrative_fact 表：按空降级；其余异常（库损坏、权限等）如实告警。
    if (!isMissingTableError(error, "narrative_fact")) {
      warnings.push({
        code: "PENDING_REVIEW_FACTS_UNREADABLE",
        message: `最近生效事实统计失败：${error instanceof Error ? error.message : String(error)}。`,
      });
    }
  }
  try {
    const revs = storage.sqlite.prepare<{
      id: string;
      entryId: string;
      title: string;
      reason: string | null;
      changedBy: string | null;
      createdAt: number;
    }>(`
      SELECT r.id AS id, r.entry_id AS entryId, e.title AS title, r.reason AS reason, r.changed_by AS changedBy, r.created_at AS createdAt
      FROM jingwei_revision r
      JOIN story_jingwei_entry e ON e.id = r.entry_id AND e.book_id = r.book_id
      WHERE r.book_id = ? AND e.deleted_at IS NULL AND COALESCE(r.changed_by, '') IN ('agent', 'chapter-settlement', 'lore.relate', 'agent-write')
      ORDER BY r.created_at DESC
      LIMIT ?
    `).all(bookId, Math.max(limit, 8));
    for (const r of revs) {
      items.push({
        id: `applied-jingwei:${r.id}`,
        kind: "jingwei",
        title: `经纬「${r.title}」`,
        detail: clip(r.reason || `${r.changedBy ?? "AI"} 已更新并留存上一版快照`, 80),
        updatedAt: new Date(r.createdAt).toISOString(),
        entryId: r.entryId,
        revisionId: r.id,
      });
    }
  } catch (error) {
    // 修订表不存在（未迁移的旧库）时按空降级；其余异常如实告警，不再静默吞掉。
    if (!isMissingTableError(error, "jingwei_revision")) {
      warnings.push({
        code: "PENDING_REVIEW_REVISIONS_UNREADABLE",
        message: `经纬修订统计失败：${error instanceof Error ? error.message : String(error)}。`,
      });
    }
  }
  return items
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, Math.max(limit, 10));
}

export async function collectPendingReview(
  options: CollectPendingReviewOptions & { readonly bookId: string },
): Promise<PendingReviewSummary> {
  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_LIMIT, MAX_LIMIT));
  const warnings: PendingReviewWarning[] = [];
  const entries = options.storage
    ? await createStoryJingweiEntryRepository(options.storage).listByBook(options.bookId)
    : [];
  const bookRoot = options.resolveBookRoot?.(options.bookId);

  const voiceItems = collectVoiceItems(entries, warnings);
  const { preset } = bookRoot
    ? await loadStylePresetSources(bookRoot, warnings)
    : { preset: null };
  const styleRuleItems = collectStyleRuleItems(preset);
  const characterItems = collectCharacterItems(entries);
  const foreshadowItems = collectForeshadowItems(entries);
  const { current: eventItems, earlier: factItems } = collectNarrativeEventItems(options.storage, options.bookId);
  const revisionItems = bookRoot ? await collectRevisionItems(bookRoot, preset, warnings) : [];
  const storylineItems = options.storage ? collectStorylineItems(options.storage, options.bookId) : [];
  const conflictItems = options.storage ? collectLedgerConflictItems(options.storage, options.bookId) : [];
  const recentApplied = options.storage ? collectRecentAppliedChanges(options.storage, options.bookId, limit, warnings) : [];

  const groups: PendingReviewGroup[] = (
    [
      ["conflict", conflictItems],
      ["voice", voiceItems],
      ["styleRule", styleRuleItems],
      ["character", characterItems],
      ["foreshadow", foreshadowItems],
      ["event", eventItems],
      ["fact", factItems],
      ["revision", revisionItems],
      ["storyline", storylineItems],
    ] as Array<[PendingReviewKind, PendingReviewItem[]]>
  ).map(([kind, items]) => ({
    kind,
    label: PENDING_REVIEW_LABELS[kind],
    count: items.length,
    items: items.slice(0, limit),
  }));
  const total = groups.reduce((sum, group) => sum + group.count, 0);
  const conflictCount = conflictItems.length;

  const kindCount = PENDING_REVIEW_KINDS.length;
  const kindList = PENDING_REVIEW_KINDS.map((kind) => PENDING_REVIEW_LABELS[kind]).join("、");
  const explanation = total > 0
    ? [
        "AI 常规写入已默认直接生效并保留历史快照，随时可一键撤销；",
        "这里仅汇总撞到作者手改保护的冲突项或待选草案，不阻断继续写作。",
        `各分类只列出前 ${limit} 条，标题上的合计是真实总数。`,
      ].join("")
    : [
        `${kindCount} 类待确认来源都查过了，当前没有待处理项。`,
        `来源包括：${kindList}；入口分别是角色卡、文风蒸馏、旧稿导入、章后结算、写作视图收尾、文风金库与 storyline.propose。`,
        "常规改动已默认直接生效，可在下方「最近 AI 已生效改动」随时核对或一键撤销。",
      ].join("");

  return { bookId: options.bookId, total, conflictCount, groups, recentApplied, explanation, warnings };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export interface CreatePendingReviewRouterOptions {
  readonly storage?: StorageDatabase;
  /** 书籍根目录（文风预设与金库是文件权威源）；不给时这两类返回空并在 warning 里说明。 */
  readonly resolveBookRoot?: (bookId: string) => string;
}

export function createPendingReviewRouter(options: CreatePendingReviewRouterOptions = {}): Hono {
  const app = new Hono();

  app.get("/api/books/:bookId/pending-review", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) {
      return c.json({
        error: `书籍 ID 不合法：${bookId}`,
        code: "INVALID_BOOK_ID",
        explanation: {
          whatHappened: "请求里的书籍 ID 含非法字符。",
          whyItMatters: "非法 ID 可能指向书籍目录之外。",
          suggestedAction: "从作品列表重新打开这本书。",
        },
      }, 400);
    }
    const rawLimit = Number(c.req.query("limit") ?? "");
    const limit = Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, MAX_LIMIT) : DEFAULT_LIMIT;
    const storage = options.storage ?? getStorageDatabase();
    const summary = await collectPendingReview({
      storage,
      bookId,
      ...(options.resolveBookRoot ? { resolveBookRoot: options.resolveBookRoot } : {}),
      limit,
    });
    const routeWarnings = options.resolveBookRoot
      ? summary.warnings
      : [
          ...summary.warnings,
          { code: "BOOK_ROOT_UNAVAILABLE", message: "这个入口没有接到书籍目录，文风规则与改稿段未统计。" } satisfies PendingReviewWarning,
        ];
    return c.json({ ...summary, warnings: routeWarnings });
  });

  return app;
}
