import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { buildEntityDictionary, resolveUniqueEntityEntryId } from "./entity-dictionary.js";
import { closeSupersededNarrativeFacts, narrativeFactSlotKey, queryCurrentNarrativeLedger } from "./ledger.js";
import { ensureNarrativeMemorySchema, getNarrativeFactById, queryNarrativeFacts } from "./storage.js";
import { upsertNarrativeFact } from "./facts.js";
import type { NarrativeFact } from "./types.js";

export { getNarrativeFactById };

/**
 * 叙事事实的作者变更操作。
 *
 * 叙事记忆是带章节区间的时序数据，作者编辑一律走「关闭旧值 + 写入新值」的
 * 替代语义，绝不在原地改 object——这样 asOfChapter 历史查询始终可回溯。
 * 作者写入的 fact 固定 sourceType: "manual"，在结算管线中享有最高优先级
 * （见 reducer 的 manual 槽位保护）。
 */

export type NarrativeFactMutationResult = Readonly<{
  ok: boolean;
  summary: string;
  error?: string;
  fact?: NarrativeFact;
  /** correct 时被关闭的旧 fact。 */
  superseded?: NarrativeFact;
}>;

export type CreateManualFactInput = Readonly<{
  bookId: string;
  subject: string;
  predicate: string;
  object: string;
  category: string;
  confidence?: number;
  evidenceText?: string;
  /** 新值生效的起始章节；缺省为当前最新章节（即“从现在开始”）。 */
  validFromChapter?: number;
  /** 是否关闭同 slot 的旧 open fact；默认 true。 */
  closeSuperseded?: boolean;
}>;

export type CorrectFactInput = Readonly<{
  bookId: string;
  factId: string;
  /** 纠正后的新值；缺省字段沿用旧 fact。主体改名会关闭旧实体下的事实，再在新实体下写入 manual 新值。 */
  subject?: string;
  object?: string;
  predicate?: string;
  category?: string;
  confidence?: number;
  evidenceText?: string;
  reason?: string;
}>;

export type RetireFactInput = Readonly<{
  bookId: string;
  factId: string;
  reason?: string;
}>;

function nowIso(): string {
  return new Date().toISOString();
}

function manualFactId(bookId: string): string {
  return `manual-fact:${bookId}:${crypto.randomUUID()}`;
}

const MANUAL_CORRECTION_SOURCE_PREFIX = "manual-correction:";

function manualCorrectionSourceId(factId: string): string {
  return `${MANUAL_CORRECTION_SOURCE_PREFIX}${factId}`;
}

function correctionParentId(sourceId: string | undefined): string | undefined {
  if (!sourceId?.startsWith(MANUAL_CORRECTION_SOURCE_PREFIX)) return undefined;
  const parentId = sourceId.slice(MANUAL_CORRECTION_SOURCE_PREFIX.length).trim();
  return parentId || undefined;
}

function fail(error: string, summary: string): NarrativeFactMutationResult {
  return { ok: false, error, summary };
}

/** 当前最新章节（open fact 的最大 validFromChapter / sourceChapter），用于默认生效区间。 */
function latestChapter(storage: StorageDatabase, bookId: string): number {
  const row = storage.sqlite.prepare<{ latest: number | null }>(`
    SELECT MAX(COALESCE(valid_from_chapter, source_chapter, 0)) AS latest
    FROM narrative_fact WHERE book_id = ?
  `).get(bookId);
  return row?.latest ?? 0;
}

/** 作者手动新增一条 fact。 */
export function createManualNarrativeFact(storage: StorageDatabase, input: CreateManualFactInput): NarrativeFactMutationResult {
  ensureNarrativeMemorySchema(storage);
  if (!input.subject.trim() || !input.predicate.trim() || !input.object.trim()) {
    return fail("invalid-input", "subject / predicate / object 不能为空。");
  }
  if (!input.category.trim()) {
    return fail("invalid-input", "category 不能为空。");
  }
  const now = nowIso();
  const dictionary = buildEntityDictionary(storage, input.bookId, { confirmedOnly: true });
  const fact: NarrativeFact = {
    id: manualFactId(input.bookId),
    bookId: input.bookId,
    subject: input.subject.trim(),
    predicate: input.predicate.trim(),
    object: input.object.trim(),
    subjectEntryId: resolveUniqueEntityEntryId(dictionary, input.subject),
    objectEntryId: resolveUniqueEntityEntryId(dictionary, input.object),
    category: input.category.trim(),
    layer: "dynamic",
    confidence: input.confidence ?? 1,
    sourceType: "manual",
    evidenceText: input.evidenceText?.trim() || undefined,
    validFromChapter: input.validFromChapter ?? latestChapter(storage, input.bookId),
    createdAt: now,
    updatedAt: now,
  };
  if (input.closeSuperseded !== false) {
    closeSupersededNarrativeFacts(storage, fact, fact.validFromChapter ?? 0);
  }
  return { ok: true, summary: `已新增叙事事实：${fact.subject} / ${fact.predicate} / ${fact.object}`, fact: upsertNarrativeFact(storage, fact) };
}

/** 作者纠正一条 fact：关闭旧值，写入 manual 新值。 */
export function correctNarrativeFact(storage: StorageDatabase, input: CorrectFactInput): NarrativeFactMutationResult {
  ensureNarrativeMemorySchema(storage);
  const existing = getNarrativeFactById(storage, input.bookId, input.factId);
  if (!existing) return fail("not-found", `找不到叙事事实 ${input.factId}。`);
  if (existing.validUntilChapter !== undefined && existing.validUntilChapter !== null) {
    return fail("already-closed", "该事实已被关闭，不能纠正历史值；如需改历史请手动新增并指定生效章节。");
  }

  const nextSubject = input.subject?.trim() || existing.subject;
  const nextObject = input.object?.trim() || existing.object;
  const nextPredicate = input.predicate?.trim() || existing.predicate;
  const nextCategory = input.category?.trim() || existing.category;
  if (
    nextSubject === existing.subject
    && nextObject === existing.object
    && nextPredicate === existing.predicate
    && nextCategory === existing.category
  ) {
    return fail("no-change", "新值与当前值一致，无需纠正。");
  }

  const dictionary = buildEntityDictionary(storage, input.bookId, { confirmedOnly: true });
  const closeAt = latestChapter(storage, input.bookId);
  const now = nowIso();
  // 先关闭旧值，再写新值；新值继承旧值的生效起点语义，从当前章节起生效。
  const closed: NarrativeFact = { ...existing, validUntilChapter: closeAt, updatedAt: now };
  upsertNarrativeFact(storage, closed);

  const next: NarrativeFact = {
    ...existing,
    id: manualFactId(input.bookId),
    subject: nextSubject,
    predicate: nextPredicate,
    object: nextObject,
    // 未改称呼保留原绑定；改名或缺 ID 时只看本书唯一匹配，未命中也要覆盖旧 ID。
    subjectEntryId: nextSubject === existing.subject && existing.subjectEntryId
      ? existing.subjectEntryId : resolveUniqueEntityEntryId(dictionary, nextSubject),
    objectEntryId: nextObject === existing.object && existing.objectEntryId
      ? existing.objectEntryId : resolveUniqueEntityEntryId(dictionary, nextObject),
    category: nextCategory,
    confidence: input.confidence ?? 1,
    sourceType: "manual",
    // 保留替代链：subject/predicate/category 改动会改变 slot，不能只靠 slot key 追溯。
    sourceId: manualCorrectionSourceId(existing.id),
    evidenceText: input.evidenceText?.trim() || existing.evidenceText,
    validFromChapter: closeAt,
    validUntilChapter: undefined,
    createdAt: now,
    updatedAt: now,
  };
  const saved = upsertNarrativeFact(storage, next);
  return {
    ok: true,
    summary: `已纠正：${next.subject} / ${next.predicate}：${existing.object} → ${next.object}`,
    fact: saved,
    superseded: closed,
  };
}

/** 作者作废一条 open fact（关闭，不进当前视图，历史保留）。 */
export function retireNarrativeFact(storage: StorageDatabase, input: RetireFactInput): NarrativeFactMutationResult {
  ensureNarrativeMemorySchema(storage);
  const existing = getNarrativeFactById(storage, input.bookId, input.factId);
  if (!existing) return fail("not-found", `找不到叙事事实 ${input.factId}。`);
  if (existing.validUntilChapter !== undefined && existing.validUntilChapter !== null) {
    return fail("already-closed", "该事实已是关闭状态。");
  }
  const closed: NarrativeFact = {
    ...existing,
    validUntilChapter: latestChapter(storage, input.bookId),
    updatedAt: nowIso(),
  };
  return { ok: true, summary: `已作废：${existing.subject} / ${existing.predicate} / ${existing.object}`, fact: upsertNarrativeFact(storage, closed) };
}

/** 某条 fact 的完整变迁史（含已关闭值），按替代链与 slot 兼容规则追溯。 */
export function queryNarrativeFactHistory(storage: StorageDatabase, input: { bookId: string; factId: string }): NarrativeFact[] {
  ensureNarrativeMemorySchema(storage);
  const anchor = getNarrativeFactById(storage, input.bookId, input.factId);
  if (!anchor) return [];
  const candidates = queryNarrativeFacts(storage, { bookId: input.bookId, limit: 500 });
  const byId = new Map(candidates.map((fact) => [fact.id, fact]));
  const chain: NarrativeFact[] = [];
  const seen = new Set<string>();
  let current: NarrativeFact | undefined = anchor;
  while (current && !seen.has(current.id)) {
    chain.push(current);
    seen.add(current.id);
    const parentId = correctionParentId(current.sourceId);
    current = parentId ? byId.get(parentId) : undefined;
  }
  // 兼容旧数据：没有替代链 sourceId 时，仍按原 slot 返回历史。
  if (chain.length === 1 && !correctionParentId(anchor.sourceId)) {
    const slot = narrativeFactSlotKey(anchor);
    return candidates
      .filter((fact) => narrativeFactSlotKey(fact) === slot)
      .sort((a, b) => (a.validFromChapter ?? a.sourceChapter ?? 0) - (b.validFromChapter ?? b.sourceChapter ?? 0) || a.createdAt.localeCompare(b.createdAt));
  }
  return chain.reverse();
}

export type EntityFactsGroup = Readonly<{
  entity: string;
  facts: readonly NarrativeFact[];
}>;

function matchesFactEntryId(fact: NarrativeFact, entryId: string): boolean {
  return fact.subjectEntryId === entryId || fact.objectEntryId === entryId;
}

/** 按实体聚合当前 open fact。entryId 走经纬条目身份链；entity 只按显示名精确匹配，不扫别名。 */
export function queryFactsByEntity(storage: StorageDatabase, input: {
  bookId: string;
  asOfChapter?: number;
  categories?: readonly string[];
  limit?: number;
  entity?: string;
  /** 经纬条目 id。有值时只返回挂在该条目上的 fact，忽略 entity 名字。 */
  entryId?: string;
}): EntityFactsGroup[] {
  const entryId = input.entryId?.trim();
  const ledger = queryCurrentNarrativeLedger(storage, {
    bookId: input.bookId,
    asOfChapter: input.asOfChapter,
    categories: input.categories,
    limit: input.limit ?? 500,
    ...(entryId ? { entryIds: [entryId] } : {}),
  });
  if (entryId) {
    const facts = ledger.items
      .filter((fact) => matchesFactEntryId(fact, entryId))
      .sort((a, b) => a.predicate.localeCompare(b.predicate));
    return facts.length > 0 ? [{ entity: entryId, facts }] : [];
  }
  const target = input.entity?.trim();
  if (target) {
    const facts = ledger.items
      .filter((fact) => fact.subject === target || fact.object === target)
      .sort((a, b) => a.predicate.localeCompare(b.predicate));
    return facts.length > 0 ? [{ entity: target, facts }] : [];
  }
  const byEntity = new Map<string, NarrativeFact[]>();
  for (const fact of ledger.items) {
    const list = byEntity.get(fact.subject) ?? [];
    list.push(fact);
    byEntity.set(fact.subject, list);
  }
  return [...byEntity.entries()]
    .map(([entity, facts]) => ({
      entity,
      facts: facts.sort((a, b) => a.predicate.localeCompare(b.predicate)),
    }))
    .sort((a, b) => b.facts.length - a.facts.length || a.entity.localeCompare(b.entity));
}
