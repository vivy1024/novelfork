/**
 * 人物知情边界索引（T4.3 知情部分）—— narrative_knowledge 由已确认的叙事记忆事实整本派生。
 *
 * 权威关系与推导规则（不依赖模型新抽取，与实体索引同一来源、同一趟重建）：
 * - 知情来源只取「已确认 / 已应用」的事实：
 *     · source_type = 'event' 的事实，要求其来源事件在 narrative_event 里是 applied；
 *       待审（pending）与驳回（rejected）的事件不产生事实，也不会让人物「知道」；
 *     · manual / import 等作者权威来源的事实直接算已确认。
 * - 凡事实的 subject 归并到实体（含复合主体拆分），该实体从事实所在章起「知道」这条事实；
 *   object 一侧只在对象确为实体类别的类别（relationship / location）归并——关系事实双方都知道。
 * - 参与者缺失的事实不算「他知道」：subject / object 归并不到经纬实体的事实不产生知情行。
 * - 章号缺失（source_chapter 与 valid_from_chapter 皆空）的事实无法定界知情起点，跳过并计数。
 *
 * 表结构（迁移 0032）：knower_id 指向 narrative_entity.id，fact_kind 固定 'fact'，
 * fact_ref 指向 narrative_fact.id，knows_from 为知情起始章，certainty 固定 'knows'。
 *
 * 写入时机：由 entity-index 的整本重建事务统一刷新（结算后、手动重建、书籍导入共用一条路径）。
 * 本模块还承载「第 N 章时某角色知道什么 / 还不知道什么」的查询，供路由与写作注入复用。
 */

import { createHash } from "node:crypto";

import type { StorageDatabase } from "@vivy1024/novelfork-core";

import { buildEntityDictionary } from "../narrative-memory/entity-dictionary.js";
import { ORDINARY_MEMORY_SQL } from "../narrative-memory/event-scope.js";
import { narrativeFactSlotKey } from "../narrative-memory/slot-key.js";
import { factReplayFilter } from "../narrative-memory/storage.js";

/** object 一侧是实体的记忆类别；其余类别的 object 是状态值，不当知情人。 */
export const OBJECT_IS_ENTITY_FACT_CATEGORIES: ReadonlySet<string> = new Set(["relationship", "location"]);

/**
 * 「他还不知道」反推时关心的记忆类别：与剧情有关、且典型地存在「秘密」的事。
 * 伏笔 / 时间线属于作者视角的结构信息，不是人物的 知识，不参与。
 */
export const UNAWARE_FACT_CATEGORIES: readonly string[] = ["relationship", "character_state", "location", "world_fact"];

/** 「他还不知道」列表默认条数上限（注入与接口共用，超出按章号降序截断）。 */
export const DEFAULT_UNAWARE_LIMIT = 8;

export interface KnowledgeRow {
  readonly id: string;
  readonly entityId: string;
  readonly factRef: string;
  readonly knowsFrom: number;
  readonly evidence: string | null;
}

export interface KnowledgeFactRef {
  readonly factId: string;
  readonly sourceType: string;
  readonly sourceId: string | null;
  /** source_chapter 优先，其次 valid_from_chapter。 */
  readonly chapter: number | null;
  readonly evidence: string | null;
  readonly confidence: number;
}

function toChapter(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  return value !== null && value !== undefined && Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/** 派生行 id 的长度上限（与历史上的截断长度一致，短 id 保持原样不变）。 */
export const DERIVED_ROW_ID_MAX_LENGTH = 240;

/**
 * 派生行 id：超长时保留可读前缀并接上整串的 sha256 摘要。
 * 不能直接截断：事实 id 本身常超过 240 字符（event-fact:<书>:<章>:<类型>:<主体>:<谓词>:<对象>），
 * 截断后同一事实的不同实体会落到同一个 id 上——知情行撞主键让整本重建失败，边与状态被 ON CONFLICT 静默吞掉。
 */
export function derivedRowId(raw: string): string {
  if (raw.length <= DERIVED_ROW_ID_MAX_LENGTH) return raw;
  const digest = createHash("sha256").update(raw, "utf8").digest("hex");
  return `${raw.slice(0, DERIVED_ROW_ID_MAX_LENGTH - digest.length - 1)}#${digest}`;
}

/**
 * 事实是否属于「已确认 / 已应用」的知情来源。
 * event 来源必须来源事件已应用（待审不算）；作者权威来源（manual / import / jingwei / runtime-state）直接算。
 */
export function isKnowledgeConfirmed(
  sourceType: string,
  sourceId: string | null,
  appliedEventIds: ReadonlySet<string>,
): boolean {
  if (sourceType === "event") return sourceId !== null && appliedEventIds.has(sourceId);
  return true;
}

/**
 * 由一条已确认事实与归并出的知情人集合生成知情行（纯函数，不写库）。
 * chapter 为空或知情人集合为空时返回空数组——参与者缺失、章号缺失都不算「他知道」。
 */
export function knowledgeRowsForFact(fact: KnowledgeFactRef, knowerEntityIds: readonly string[]): KnowledgeRow[] {
  if (fact.chapter === null) return [];
  const evidence = fact.evidence?.slice(0, 400) || null;
  const rows: KnowledgeRow[] = [];
  const seen = new Set<string>();
  for (const entityId of knowerEntityIds) {
    if (seen.has(entityId)) continue;
    seen.add(entityId);
    rows.push({
      id: derivedRowId(`know:${fact.factId}:${entityId}`),
      entityId,
      factRef: fact.factId,
      knowsFrom: fact.chapter,
      evidence,
    });
  }
  return rows;
}

// ─── 查询 ────────────────────────────────────────────────────────────────

export interface KnowledgeEntity {
  readonly id: string;
  readonly entryId: string | null;
  readonly name: string;
  readonly type: string;
  readonly firstChapter: number | null;
  readonly lastChapter: number | null;
}

/** 仅来源章可以回查原文，不能以知情章或生效章代替。 */
interface KnowledgeSource {
  readonly sourceChapter?: number;
}

function knowledgeSource(chapter: number | null): KnowledgeSource {
  return chapter !== null && chapter > 0 && Number.isSafeInteger(chapter) ? { sourceChapter: chapter } : {};
}

export interface KnowledgeKnownFact extends KnowledgeSource {
  readonly factId: string;
  readonly objectEntryId?: string;
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
  readonly category: string;
  /** knows_from：他从第几章起知道。 */
  readonly chapter: number;
  readonly evidence: string | null;
  readonly confidence: number;
}

/** 作者回看的知情账；两种截止章均不含当章，且只显示截至查询章已发生的明确截止。 */
export interface KnowledgeHistoryFact extends KnowledgeKnownFact {
  /** 是否仍在当前 knows 中；退出当前集合不等于角色遗忘或改口。 */
  readonly current: boolean;
  readonly knowsUntil?: number;
  readonly validUntilChapter?: number;
}

export interface KnowledgeUnawareFact extends KnowledgeSource {
  readonly factId: string;
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
  readonly category: string;
  /** 事实发生 / 记录章。 */
  readonly chapter: number;
  readonly evidence: string | null;
  readonly confidence: number;
}

export interface KnowledgeStateValue {
  readonly fluent: string;
  readonly value: string;
  readonly chapter: number;
  /** 后续变更已过期时，chapter 仅表示上次确认。 */
  readonly staleSinceChapter?: number;
}

export interface EntityKnowledgeAnswer {
  readonly ok: true;
  readonly schemaMissing: boolean;
  readonly entity: KnowledgeEntity | null;
  /** 查询基准章；null 表示「至今」。 */
  readonly chapter: number | null;
  /** 截至该章他知道（且仍有效）的事实，按知情章升序。 */
  readonly knows: readonly KnowledgeKnownFact[];
  /** 仅作者显式请求时返回；按知情章升序，不推断记录之间的因果。 */
  readonly history?: readonly KnowledgeHistoryFact[];
  /** 截至该章已发生、仍有效、但他不在场的关键事实（他不该知道），按章号降序限量。 */
  readonly unaware: readonly KnowledgeUnawareFact[];
  /** 现状：每个方面（fluent）取该章之前最后一条状态流水值。 */
  readonly state: readonly KnowledgeStateValue[];
  readonly stats: {
    readonly entities: number;
    readonly knowledgeRows: number;
    readonly stateChanges: number;
  };
}

export type KnowledgeEmptyReason = "schema-missing" | "index-empty" | "entity-not-found" | "no-knowledge";

export interface KnowledgeExplanation {
  readonly whatHappened: string;
  readonly whyItMatters: string;
  readonly suggestedAction: string;
}

function tableExists(storage: StorageDatabase, name: string): boolean {
  return Boolean(storage.sqlite
    .prepare<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name));
}

export function explainKnowledgeEmpty(reason: KnowledgeEmptyReason, context: { chapter?: number; name?: string } = {}): KnowledgeExplanation {
  switch (reason) {
    case "schema-missing":
      return {
        whatHappened: "这个数据库还没有实体索引相关的表（迁移 0032 未执行）。",
        whyItMatters: "知情边界只按实体 ID 记账，没有索引表就无法确认谁在场、谁知道；正文、事实与事件不受影响。",
        suggestedAction: "重启 NovelFork 让数据库迁移执行完成后再查询。",
      };
    case "index-empty":
      return {
        whatHappened: "这本书的知情索引还是空的。",
        whyItMatters: "知情记录由已确认的记忆事实按实体派生：还没有结算出事实，或实体索引还没有重建过。",
        suggestedAction: "先结算已写章节（结算后会自动重建实体与知情索引）；已有结算记录的话，点「重建索引」立即重建。",
      };
    case "entity-not-found":
      return {
        whatHappened: `实体索引里找不到${context.name ? `「${context.name}」` : "这个实体"}。`,
        whyItMatters: "只有设定与地图里的角色 / 地点 / 势力 / 道具条目会进入实体索引；条目刚建立或刚改名时，要重建后才有身份。",
        suggestedAction: "确认它在设定与地图里是角色 / 地点 / 势力 / 道具条目，且没有与另一条目同名，然后点「重建索引」。",
      };
    case "no-knowledge":
      return {
        whatHappened: `${context.name ? `「${context.name}」` : "这个实体"}${context.chapter ? `截至第 ${context.chapter} 章` : "目前"}还没有知情记录。`,
        whyItMatters: "知情记录来自已确认记忆事实里能归并到实体的 subject / object；没在事实里出现过的角色自然没有「他知道」的账。",
        suggestedAction: "结算他出场、涉事的章节；事实里的人名要能在设定与地图里找到对应条目，归并不到实体的事实不会算他知道。",
      };
  }
}

function loadStats(storage: StorageDatabase, bookId: string): EntityKnowledgeAnswer["stats"] {
  const count = (table: string) => storage.sqlite
    .prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE book_id = ?`)
    .get(bookId)?.n ?? 0;
  return {
    entities: count("narrative_entity"),
    knowledgeRows: count("narrative_knowledge"),
    stateChanges: count("narrative_state_change"),
  };
}

function emptyAnswer(bookId: string, chapter: number | null, schemaMissing: boolean, stats?: EntityKnowledgeAnswer["stats"]): EntityKnowledgeAnswer {
  return {
    ok: true,
    schemaMissing,
    entity: null,
    chapter,
    knows: [],
    unaware: [],
    state: [],
    stats: stats ?? { entities: 0, knowledgeRows: 0, stateChanges: 0 },
  };
}

export function findKnowledgeEntity(
  storage: StorageDatabase,
  bookId: string,
  lookup: { entityId?: string; entryId?: string },
): KnowledgeEntity | null {
  if (!lookup.entityId && !lookup.entryId) return null;
  const rows = storage.sqlite.prepare<{
    id: string; entry_id: string | null; canonical_name: string; entity_type: string; first_chapter: number | null; last_chapter: number | null;
  }>(`
    SELECT id, entry_id, canonical_name, entity_type, first_chapter, last_chapter FROM narrative_entity
    WHERE book_id = ? AND ${lookup.entityId ? "id" : "entry_id"} = ? LIMIT 2
  `).all(bookId, lookup.entityId || lookup.entryId);
  const row = rows[0];
  if (rows.length !== 1 || !row) return null;
  return {
    id: row.id,
    entryId: row.entry_id,
    name: row.canonical_name,
    type: row.entity_type,
    firstChapter: toChapter(row.first_chapter),
    lastChapter: toChapter(row.last_chapter),
  };
}

/** 同名对应多个 ID 时保留歧义标记，不能让后续同名记录覆盖。 */
function mergeIdentity(index: Map<string, string | null>, key: string, id: string): void {
  const previous = index.get(key);
  index.set(key, previous === undefined || previous === id ? id : null);
}

/** 出场名单优先按实体 ID、经纬条目 ID 解析，再看无歧义的正名和别名；按输入顺序去重。 */
export function resolveKnowledgeEntitiesByNames(storage: StorageDatabase, bookId: string, names: readonly string[]): KnowledgeEntity[] {
  const wanted = [...new Set(names.map((name) => name.trim()).filter(Boolean))];
  if (!wanted.length || !tableExists(storage, "narrative_entity")) return [];
  const placeholders = wanted.map(() => "?").join(", ");
  const ids = new Set<string>();
  const byEntry = new Map<string, string | null>();
  const byName = new Map<string, string | null>();
  for (const row of storage.sqlite.prepare<{ id: string; entry_id: string | null; canonical_name: string }>(`
    SELECT id, entry_id, canonical_name FROM narrative_entity
    WHERE book_id = ? AND (id IN (${placeholders}) OR entry_id IN (${placeholders}) OR canonical_name IN (${placeholders}))
  `).all(bookId, ...wanted, ...wanted, ...wanted)) {
    ids.add(row.id);
    if (row.entry_id) mergeIdentity(byEntry, row.entry_id, row.id);
    mergeIdentity(byName, row.canonical_name, row.id);
  }
  if (tableExists(storage, "narrative_entity_alias")) {
    for (const row of storage.sqlite.prepare<{ alias: string; entity_id: string }>(`
      SELECT alias, entity_id FROM narrative_entity_alias WHERE book_id = ? AND alias IN (${placeholders})
    `).all(bookId, ...wanted)) {
      mergeIdentity(byName, row.alias, row.entity_id);
    }
  }
  // 两张索引都按书内名称唯一化，重建时可能只留下重名者之一。字典仅作冲突核验，不补造无索引实体。
  const owners = new Map<string, string | null>();
  if (wanted.some((name) => !ids.has(name) && !byEntry.has(name) && byName.get(name))) {
    for (const entry of buildEntityDictionary(storage, bookId).entries) {
      if (entry.category === "foreshadowing") continue;
      for (const key of entry.lookupKeys) {
        if (byName.has(key)) mergeIdentity(owners, key, entry.entryId);
      }
    }
  }
  const seen = new Set<string>();
  const result: KnowledgeEntity[] = [];
  for (const name of wanted) {
    const explicit = ids.has(name) || byEntry.has(name);
    const entityId = ids.has(name) ? name : byEntry.has(name) ? byEntry.get(name) : byName.get(name);
    if (!entityId || seen.has(entityId)) continue;
    const entity = findKnowledgeEntity(storage, bookId, { entityId });
    if (!entity) continue;
    const owner = owners.get(name);
    if (!explicit && (owner === null || (owner !== undefined && owner !== entity.entryId))) continue;
    seen.add(entityId);
    result.push(entity);
  }
  return result;
}

export interface QueryEntityKnowledgeOptions {
  readonly entityId?: string;
  readonly entryId?: string;
  /** 基准章；0 表示没有前情，缺省表示「至今」。 */
  readonly chapter?: number;
  /** 已失效的结算章，查询时过滤，不改写派生索引。 */
  readonly staleChapters?: readonly number[];
  readonly unawareLimit?: number;
  readonly stateLimit?: number;
  /** 只在作者查询中生效。 */
  readonly includeHistory?: boolean;
}

const KNOWLEDGE_TABLES = ["narrative_entity", "narrative_knowledge", "narrative_fact", "narrative_event"];

// 按 reducer 的事件归约类别授权：hook、timeline 是作者结构信息，未知自定义类别不默认开放。
const POV_FACT_CATEGORIES = ["character_state", "relationship", "location", "world_fact"];

/** 与 queryNarrativeFactSlotHeads 排序一致；该通用入口会补表并写回旧槽位，GET 只在内存归并。 */
function readKnowledgeFacts(
  storage: StorageDatabase, bookId: string, entityId: string, chapter: number | null,
  stale: ReadonlySet<number>, perspective: "author" | "pov", includeHistory = false,
) {
  const chapterCap = chapter ?? Number.MAX_SAFE_INTEGER;
  const replay = factReplayFilter(chapter ?? undefined, [...stale], {
    exclusiveEnd: true, includeStaleClosures: perspective === "author",
  });
  const excludeTrash = tableExists(storage, "narrative_event_trash")
    ? "AND NOT EXISTS (SELECT 1 FROM narrative_event_trash t WHERE t.book_id = f.book_id AND t.id = e.id)" : "";
  const confirmedEvent = `(f.source_type != 'event' OR (e.status = 'applied' AND e.${ORDINARY_MEMORY_SQL}
    AND e.chapter_number BETWEEN 1 AND ? ${excludeTrash}))`;
  const rows = storage.sqlite.prepare<{
    id: string; subject: string; predicate: string; object: string; category: string;
    event_chapter: number | null;
  }>(`
    SELECT f.id, f.subject, f.predicate, f.object, f.category, e.chapter_number AS event_chapter
    FROM narrative_fact f
    LEFT JOIN narrative_event e ON e.id = f.source_id AND e.book_id = f.book_id AND f.source_type = 'event'
    WHERE f.book_id = ? AND ${replay.sql} AND ${confirmedEvent}
    ORDER BY COALESCE(f.valid_from_chapter, f.source_chapter, -1) DESC,
             CASE WHEN f.valid_until_chapter IS NULL THEN 0 ELSE 1 END ASC,
             f.confidence DESC, f.updated_at DESC, f.id ASC
  `).all(bookId, ...replay.params, chapterCap);
  const slots = new Set<string>();
  const activeHeadIds = new Set<string>();
  for (const row of rows) {
    if (row.event_chapter !== null && stale.has(row.event_chapter)) continue;
    const slot = narrativeFactSlotKey({ ...row, bookId });
    if (slots.has(slot)) continue;
    slots.add(slot);
    activeHeadIds.add(row.id);
  }
  // 现状必须命中上述槽首。回看另取已截止、已被覆盖的真实知情行，不能拿当前槽首倒推历史。
  const characterFact = `f.category IN (${POV_FACT_CATEGORIES.map(() => "?").join(", ")})
    AND f.layer IN ('canon', 'dynamic') AND f.source_type IN ('manual', 'import', 'event')
    AND (f.source_type != 'event' OR f.source_chapter IS NULL OR f.source_chapter = e.chapter_number)
    AND COALESCE(f.source_chapter, e.chapter_number, f.valid_from_chapter, 0) BETWEEN 1 AND k.knows_from`;
  const withHistory = includeHistory && perspective === "author";
  const scope = withHistory
    ? {
      sql: `f.${ORDINARY_MEMORY_SQL} AND ${confirmedEvent}
        AND (f.source_chapter IS NULL OR f.source_chapter <= ?) AND (f.valid_from_chapter IS NULL OR f.valid_from_chapter <= ?)`,
      params: [chapterCap, chapterCap, chapterCap],
    }
    : {
      sql: `(k.knows_until IS NULL OR k.knows_until > ?) AND ${replay.sql}`,
      params: [chapterCap, ...replay.params],
    };
  const knownRows = storage.sqlite.prepare<{
    fact_ref: string; knows_from: number; subject: string; predicate: string; object: string; category: string; evidence: string | null; confidence: number | null;
    source_type: string; object_entry_id: string | null; source_chapter: number | null;
    knows_until: number | null; valid_until_chapter: number | null; character_fact: number;
  }>(`
    SELECT k.fact_ref, k.knows_from, f.subject, f.predicate, f.object, f.category, k.evidence_text AS evidence, f.confidence,
           f.source_type, f.object_entry_id, COALESCE(e.chapter_number, f.source_chapter) AS source_chapter,
           k.knows_until, f.valid_until_chapter, (${withHistory ? characterFact : "0"}) AS character_fact
    FROM narrative_knowledge k
    JOIN narrative_fact f ON f.id = k.fact_ref AND f.book_id = k.book_id
    LEFT JOIN narrative_event e ON e.id = f.source_id AND e.book_id = f.book_id AND f.source_type = 'event'
    WHERE k.book_id = ? AND k.knower_id = ? AND k.fact_kind = 'fact' AND k.certainty = 'knows'
      AND k.knows_from BETWEEN 1 AND ? AND ${scope.sql}
      ${perspective === "pov" ? `AND ${characterFact}` : ""}
    ORDER BY k.knows_from ASC, k.fact_ref ASC, k.id ASC
  `).all(...(withHistory ? POV_FACT_CATEGORIES : []), bookId, entityId, chapterCap, ...scope.params,
    ...(perspective === "pov" ? POV_FACT_CATEGORIES : []))
    .filter((row) => row.source_type === "manual" || row.source_type === "import"
      || (!stale.has(row.knows_from) && !stale.has(row.source_chapter ?? 0)));
  const knownFact = (row: typeof knownRows[number]): KnowledgeKnownFact => ({
    factId: row.fact_ref,
    ...knowledgeSource(row.source_chapter),
    ...(row.object_entry_id ? { objectEntryId: row.object_entry_id } : {}),
    subject: row.subject,
    predicate: row.predicate,
    object: row.object,
    category: row.category,
    chapter: row.knows_from,
    evidence: row.evidence,
    confidence: typeof row.confidence === "number" ? row.confidence : 1,
  });
  const current = (row: typeof knownRows[number]) => activeHeadIds.has(row.fact_ref)
    && (row.knows_until === null || row.knows_until > chapterCap);
  const knows = knownRows.filter(current).map(knownFact);
  if (!withHistory) return { knows, activeHeadIds };

  const history = knownRows.filter((row) => row.character_fact
    && (row.knows_until === null || row.knows_until > row.knows_from)
    && (row.valid_until_chapter === null || row.valid_until_chapter > row.knows_from))
    .map((row): KnowledgeHistoryFact => ({
      ...knownFact(row), current: current(row),
      ...(row.knows_until !== null && row.knows_until <= chapterCap && !stale.has(row.knows_until)
        ? { knowsUntil: row.knows_until } : {}),
      ...(row.valid_until_chapter !== null && row.valid_until_chapter <= chapterCap && !stale.has(row.valid_until_chapter)
        ? { validUntilChapter: row.valid_until_chapter } : {}),
    }));
  return { knows, activeHeadIds, history };
}

export type PovKnownFact = Pick<KnowledgeKnownFact, "factId" | "subject" | "predicate" | "object" | "category" | "chapter" | "sourceChapter">;

/** 不读取角色当前资料、全书统计、禁忌与独立状态流水。null 表示缺表；身份不唯一、无可见事实均为空。 */
export function queryPovKnowledge(
  storage: StorageDatabase, bookId: string, options: QueryEntityKnowledgeOptions & { chapter: number },
): PovKnownFact[] | null {
  const { chapter, entityId, entryId } = options;
  if (!Number.isSafeInteger(chapter) || chapter < 1 || Boolean(entityId) === Boolean(entryId)) return [];
  if (!KNOWLEDGE_TABLES.every((table) => tableExists(storage, table))) return null;
  const matches = storage.sqlite.prepare<{ id: string; entity_type: string; first_chapter: number | null }>(`
    SELECT id, entity_type, first_chapter FROM narrative_entity WHERE book_id = ? AND ${entityId ? "id" : "entry_id"} = ? LIMIT 2
  `).all(bookId, entityId ?? entryId);
  const entity = matches[0];
  if (matches.length !== 1 || entity?.entity_type !== "character" || (entity.first_chapter ?? 0) > chapter) return [];
  const stale = new Set(options.staleChapters?.filter((n) => n > 0 && n <= chapter));
  const { knows } = readKnowledgeFacts(storage, bookId, entity.id, chapter, stale, "pov");
  // 知情账只授权事实，未授权旁白、作者备注或前往其他条目的绑定。显式列出可返回字段。
  return knows.map(({ factId, subject, predicate, object, category, chapter, sourceChapter }) => ({
    factId, subject, predicate, object, category, chapter, ...(sourceChapter ? { sourceChapter } : {}),
  }));
}

/** 作者回看：已知、未参与的关键事实、截至基准章的状态流水。 */
export function queryEntityKnowledge(storage: StorageDatabase, bookId: string, options: QueryEntityKnowledgeOptions): EntityKnowledgeAnswer {
  const chapter = options.chapter === undefined ? null : toChapter(options.chapter) ?? 0;
  const chapterCap = chapter ?? Number.MAX_SAFE_INTEGER;
  const unawareLimit = Math.max(1, Math.min(options.unawareLimit ?? DEFAULT_UNAWARE_LIMIT, 50));
  const stateLimit = Math.max(1, Math.min(options.stateLimit ?? 12, 50));

  if (![...KNOWLEDGE_TABLES, "narrative_state_change"].every((table) => tableExists(storage, table))) {
    return emptyAnswer(bookId, chapter, true);
  }
  const stats = loadStats(storage, bookId);
  const entity = findKnowledgeEntity(storage, bookId, { entityId: options.entityId, entryId: options.entryId });
  if (!entity || (options.includeHistory && (entity.firstChapter ?? 0) > chapterCap)) {
    return emptyAnswer(bookId, chapter, false, stats);
  }

  if (chapter === 0) return { ...emptyAnswer(bookId, chapter, false, stats), entity, ...(options.includeHistory ? { history: [] } : {}) };
  const stale = new Set(options.staleChapters?.filter((n) => n > 0 && n <= chapterCap));
  const { knows, activeHeadIds, history } = readKnowledgeFacts(storage, bookId, entity.id, chapter, stale, "author", options.includeHistory);
  const categoryPlaceholders = UNAWARE_FACT_CATEGORIES.map(() => "?").join(", ");
  const taboo = factReplayFilter(chapter ?? undefined, [...stale], { exclusiveEnd: true, includeStaleClosures: false });
  const unaware = storage.sqlite.prepare<{
    id: string; subject: string; predicate: string; object: string; category: string; chapter: number; source_chapter: number | null; evidence_text: string | null; confidence: number | null;
  }>(`
    SELECT f.id, f.subject, f.predicate, f.object, f.category,
           COALESCE(f.source_chapter, f.valid_from_chapter) AS chapter,
           COALESCE(e.chapter_number, f.source_chapter) AS source_chapter, f.evidence_text, f.confidence
    FROM narrative_fact f
    LEFT JOIN narrative_event e ON e.id = f.source_id AND e.book_id = f.book_id AND f.source_type = 'event'
    WHERE f.book_id = ?
      AND f.category IN (${categoryPlaceholders})
      AND COALESCE(f.source_chapter, f.valid_from_chapter) IS NOT NULL
      AND ${taboo.sql}
      AND (f.source_type != 'event' OR (e.status = 'applied' AND e.${ORDINARY_MEMORY_SQL}))
      AND f.id NOT IN (
        SELECT fact_ref FROM narrative_knowledge
        WHERE book_id = ? AND knower_id = ? AND fact_kind = 'fact'
        AND knows_from <= ?
      )
    ORDER BY chapter DESC, f.confidence DESC, f.id ASC
  `).all(bookId, ...UNAWARE_FACT_CATEGORIES, ...taboo.params, bookId, entity.id, chapterCap)
    .filter((row) => activeHeadIds.has(row.id))
    .slice(0, unawareLimit)
    .map((row): KnowledgeUnawareFact => ({
      factId: row.id,
      ...knowledgeSource(row.source_chapter),
      subject: row.subject,
      predicate: row.predicate,
      object: row.object,
      category: row.category,
      chapter: row.chapter,
      evidence: row.evidence_text,
      confidence: typeof row.confidence === "number" ? row.confidence : 1,
    }));

  // 流水没有 fact_ref；按建索引时的同一规则重建行 ID（含长 ID 摘要），不靠地点名或证据文本猜来源。
  const confirmedStateIds = new Set(knows
    .filter((row) => row.category === "character_state" || row.category === "location")
    .map((row) => derivedRowId(`st:${row.factId}:${entity.entryId}`)));
  const stateRows = storage.sqlite.prepare<{ id: string; fluent: string; new_value: string; chapter_number: number }>(`
    SELECT id, fluent, new_value, chapter_number
    FROM narrative_state_change
    WHERE book_id = ? AND entity_id = ? AND chapter_number <= ?
    ORDER BY chapter_number ASC, id ASC
  `).all(bookId, entity.id, chapterCap);
  const latestByFluent = new Map<string, KnowledgeStateValue>();
  for (const row of stateRows) {
    // 旧版独立流水没有派生 ID，仍按流水来源章裁剪；机器流水必须有可用的事实依据。
    if (row.id.startsWith("st:") ? !confirmedStateIds.has(row.id) : stale.has(row.chapter_number)) {
      const previous = latestByFluent.get(row.fluent);
      if (previous && previous.chapter < row.chapter_number && !previous.staleSinceChapter && stale.has(row.chapter_number)) {
        latestByFluent.set(row.fluent, { ...previous, staleSinceChapter: row.chapter_number });
      }
      continue;
    }
    const value = String(row.new_value ?? "");
    if (!value.trim()) continue;
    latestByFluent.set(row.fluent, { fluent: row.fluent, value, chapter: row.chapter_number });
  }
  const state = [...latestByFluent.values()]
    .sort((a, b) => b.chapter - a.chapter || a.fluent.localeCompare(b.fluent, "zh"))
    .slice(0, stateLimit);

  return {
    ok: true,
    schemaMissing: false,
    entity,
    chapter,
    knows,
    ...(history ? { history } : {}),
    unaware,
    state,
    stats,
  };
}
