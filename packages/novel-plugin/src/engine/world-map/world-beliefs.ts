import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { z } from "zod";

import { WORLD_BELIEF_PREDICATE } from "../narrative-memory/event-scope.js";
import { createNarrativeEvent } from "../narrative-memory/events.js";
import type { NarrativeEvent } from "../narrative-memory/types.js";

export { WORLD_BELIEF_PREDICATE };
const CHARACTER_PREFIX = "observer:character:";
const entityId = z.string().trim().min(1).max(512);
const targetId = z.string().trim().min(1).max(120);
const chapter = z.number().int().positive();
const recordedObserver = z.union([
  z.literal("objective"), z.literal("reader"), z.object({ characterId: entityId }).strict(),
]);
export const WorldBeliefObserverSchema = z.union([z.literal("author"), recordedObserver]);
export type WorldBeliefObserver = z.infer<typeof WorldBeliefObserverSchema>;

/** state 是明确给该观察者的地点状态短语，不是证据原句或作者说明。 */
export const WorldClaimSchema = z.union([
  z.object({ routeId: targetId, passable: z.boolean() }).strict(),
  z.object({ locationId: targetId, state: z.string().trim().min(1).max(120).regex(/^[^\r\n]+$/u) }).strict(),
]);
export type WorldClaim = z.infer<typeof WorldClaimSchema>;

export const WorldBeliefInputSchema = z.object({
  observer: recordedObserver,
  claim: WorldClaimSchema,
  /** 获悉或披露章，始终用这章裁剪；倒叙所指的旧章不能让人提前知道。 */
  chapterNumber: chapter,
  occurredChapter: chapter.optional(),
  source: z.enum(["witness", "letter", "hearsay", "narration", "inference"]),
  sourceCharacterId: entityId.optional(),
  evidenceText: z.string().trim().min(1).max(4000),
  action: z.enum(["learn", "relay", "misbelief", "doubt", "correct", "retract"]),
  replacesEventId: z.string().trim().min(1).max(1024).optional(),
}).strict().refine((e) => !e.occurredChapter || e.occurredChapter <= e.chapterNumber, {
  path: ["occurredChapter"], message: "发生章不能晚于获悉章，请核对时间。",
}).refine((e) => e.action !== "retract" || e.replacesEventId, {
  path: ["replacesEventId"], message: "撤回需指定原事件，避免误删其他独立依据。",
}).refine((e) => e.observer !== "objective" || ["learn", "correct", "retract"].includes(e.action), {
  path: ["action"], message: "转述、误信和质疑不能作为客观状态，请指定读者或角色。",
});
export type WorldBeliefInput = z.infer<typeof WorldBeliefInputSchema>;

/** 仅受信写入口附带结算版本，不允许从工具输入指定正文指纹。 */
const recordedBelief = WorldBeliefInputSchema.safeExtend({
  contentFingerprint: z.string().trim().min(1).max(128).refine((value) => !value.startsWith("stale:")).optional(),
});

function subjectOf(observer: WorldBeliefInput["observer"]): string {
  return typeof observer === "string" ? `observer:${observer}` : CHARACTER_PREFIX + observer.characterId;
}

/** 交给 persistNarrativeEvents 追加即可；不能再将角色的判断归约成客观 narrative_fact。 */
export function createWorldBeliefEvent(
  { bookId, id, now, ...input }: WorldBeliefInput & { bookId: string; id?: string; now?: Date; contentFingerprint?: string },
): NarrativeEvent {
  const { observer, chapterNumber, evidenceText, ...payload } = recordedBelief.parse(input);
  return createNarrativeEvent({
    // 同章、同人、同说法也可能有两份独立证据，不能按三元组去重。
    id: id ?? `world-belief:${crypto.randomUUID()}`,
    bookId, now, chapterNumber, evidenceText,
    eventType: "world_fact_introduced", predicate: WORLD_BELIEF_PREDICATE,
    subject: subjectOf(observer), object: JSON.stringify(payload), source: "manual", confidence: 1,
  });
}

export type WorldBeliefView = Readonly<Omit<WorldBeliefInput, "evidenceText"> & {
  summary: string;
  /** 只为作者补充说法归属，受限响应不携带其他角色的姓名。 */
  observerName?: string;
  eventId?: string;
  evidenceText?: string;
}>;

export interface WorldBeliefSnapshot {
  readonly current: readonly WorldBeliefView[];
  readonly history: readonly WorldBeliefView[];
}

interface BeliefRow {
  id: string;
  subject: string;
  object: string;
  chapterNumber: number;
  evidenceText: string;
  contentFingerprint: string | null;
}

type Evidence = WorldBeliefInput & { eventId: string };

function decode(row: BeliefRow): Evidence | undefined {
  const observer = row.subject.startsWith(CHARACTER_PREFIX) ? { characterId: row.subject.slice(CHARACTER_PREFIX.length) }
    : row.subject === "observer:reader" ? "reader" : row.subject === "observer:objective" ? "objective" : undefined;
  if (!observer) return;
  let payload: unknown;
  try {
    payload = JSON.parse(row.object);
  } catch {
    return;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)
    || "observer" in payload || "chapterNumber" in payload || "evidenceText" in payload) return;
  const parsed = recordedBelief.safeParse({
    ...payload, observer, chapterNumber: row.chapterNumber, evidenceText: row.evidenceText,
  });
  if (!parsed.success || subjectOf(parsed.data.observer) !== row.subject) return;
  const { contentFingerprint, ...event } = parsed.data;
  // 正文改写并重结算后，staleChapters 已清空，仍须排除绑定旧稿或丢失台账的依据。
  if (contentFingerprint && contentFingerprint !== row.contentFingerprint) return;
  return { ...event, eventId: row.id };
}

const sourceLabels: Record<WorldBeliefInput["source"], string> = {
  witness: "亲眼所见", letter: "来信", hearsay: "听闻", narration: "叙述", inference: "推断",
};
const actionLabels: Record<WorldBeliefInput["action"], string> = {
  learn: "", relay: "转述", misbelief: "误信", doubt: "存疑", correct: "纠正为", retract: "撤回",
};

function project(event: Evidence, privileged: boolean): WorldBeliefView {
  const { observer, chapterNumber, source, claim, eventId, replacesEventId } = event;
  const action = !privileged && (event.action === "misbelief" || event.action === "correct") ? "learn" : event.action;
  const statement = "routeId" in claim ? (claim.passable ? "可通行" : "不可通行") : claim.state;
  const summary = `第${chapterNumber}章${sourceLabels[source]}：${actionLabels[action]}「${statement}」`;
  // 白名单构造，不从原文摘句；事件 ID、替代链、消息发生时间也可能暴露谜底。
  const visible = { observer, chapterNumber, source, claim, action, summary };
  if (!privileged) return visible;
  return {
    ...visible, eventId, evidenceText: event.evidenceText,
    ...(replacesEventId ? { replacesEventId } : {}),
    ...(event.sourceCharacterId ? { sourceCharacterId: event.sourceCharacterId } : {}),
    ...(event.occurredChapter ? { occurredChapter: event.occurredChapter } : {}),
  };
}

/** 只读回放。作者看各人各自的判断，objective 仅看客观记录，角色和读者必须明确截止章。 */
export function readWorldBeliefs(input: {
  readonly storage: StorageDatabase;
  readonly bookId: string;
  readonly observer: WorldBeliefObserver;
  readonly asOfChapter?: number;
  readonly staleChapters?: readonly number[];
}): WorldBeliefSnapshot {
  const { sqlite } = input.storage;
  const empty = { current: [], history: [] };
  const observer = WorldBeliefObserverSchema.safeParse(input.observer);
  if (!observer.success) return empty;
  const privileged = observer.data === "author" || observer.data === "objective";
  const cutoff = input.asOfChapter === undefined && privileged ? Number.MAX_SAFE_INTEGER : input.asOfChapter;
  if (!cutoff || !Number.isSafeInteger(cutoff) || cutoff < 1) return empty;
  const tables = new Set(sqlite.prepare<{ name: string }>(`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('narrative_event', 'narrative_chapter_settlement', 'narrative_entity')
  `).all().map((row) => row.name));
  if (!tables.has("narrative_event")) return empty;
  const ledger = tables.has("narrative_chapter_settlement");
  const subject = observer.data === "author" ? null : subjectOf(observer.data);
  const rows = sqlite.prepare<BeliefRow>(`
    SELECT e.id, e.subject, e.object, e.chapter_number AS chapterNumber, e.evidence_text AS evidenceText,
           ${ledger ? "s.content_fingerprint" : "NULL"} AS contentFingerprint
    FROM narrative_event e
    ${ledger ? "LEFT JOIN narrative_chapter_settlement s ON s.book_id = e.book_id AND s.chapter_number = e.chapter_number" : ""}
    WHERE e.book_id = ? AND e.chapter_number BETWEEN 1 AND ? AND e.status = 'applied' AND e.source = 'manual'
      AND e.event_type = 'world_fact_introduced' AND e.predicate = ? AND (? IS NULL OR e.subject = ?)
      AND e.chapter_number NOT IN (SELECT value FROM json_each(?))
    ORDER BY e.chapter_number, e.created_at, e.rowid
  `).all(input.bookId, cutoff, WORLD_BELIEF_PREDICATE, subject, subject, JSON.stringify(input.staleChapters ?? []));

  const entries = rows.map(decode).filter((entry) => entry !== undefined);
  const { current, history } = replay(entries, cutoff);
  // 同一路线可能有数种判断。作者按实体 ID 批取归属，不能因同名合并，也不能给角色补上旁人身份。
  const names = new Map<string, string>();
  if (observer.data === "author" && tables.has("narrative_entity")) {
    const ids = new Set(history.flatMap((entry) => typeof entry.observer === "object" ? [entry.observer.characterId] : []));
    if (ids.size) {
      const authors = sqlite.prepare<{ id: string; name: string }>(`
        SELECT id, canonical_name AS name FROM narrative_entity WHERE book_id = ? AND entity_type = 'character'
        AND id IN (SELECT value FROM json_each(?))
      `).all(input.bookId, JSON.stringify([...ids]));
      for (const { id, name } of authors) names.set(id, name);
    }
  }
  const visible = (event: Evidence) => {
    const record = project(event, privileged);
    if (observer.data !== "author") return record;
    const who = event.observer;
    const observerName = who === "objective" ? "客观记录" : who === "reader" ? "读者" : names.get(who.characterId) ?? who.characterId;
    return { ...record, observerName };
  };
  return { current: current.map(visible), history: history.map(visible) };
}

/** 对作者或客观视角的有序历史重放，不重查数据库。受限历史不含事件 ID，不可用于推算。 */
export function currentWorldBeliefsAt(history: readonly WorldBeliefView[], chapter: number): readonly WorldBeliefView[] {
  return replay(history, chapter).current;
}

function claimValue(claim: WorldClaim): boolean | string {
  return "routeId" in claim ? claim.passable : claim.state;
}

function replay<T extends Omit<WorldBeliefView, "summary">>(entries: readonly T[], cutoff: number) {
  const history: T[] = [];
  const active = new Map<string, { key: string; view: T }>();
  if (!Number.isSafeInteger(cutoff) || cutoff < 1) return { current: [], history };
  for (const event of entries) {
    const { eventId, claim, replacesEventId } = event;
    if (!eventId || event.chapterNumber > cutoff) continue;
    const key = JSON.stringify([subjectOf(event.observer),
      "routeId" in claim ? ["route", claim.routeId] : ["location", claim.locationId]]);
    // 只能取代同一人、同一对象的既有说法。旧章失效不连坐后来的独立见闻；撤回本身不是新依据。
    const prior = replacesEventId ? active.get(replacesEventId) : undefined;
    const target = prior?.key === key ? replacesEventId : undefined;
    if (event.action === "retract" && (!target || !prior || claimValue(prior.view.claim) !== claimValue(claim))) continue;
    if (target) active.delete(target);
    const view = replacesEventId && !target ? { ...event, replacesEventId: undefined } : event;
    history.push(view);
    if (event.action !== "retract") active.set(eventId, { key, view });
  }

  const current = new Map<string, T>();
  for (const { key, view } of active.values()) {
    // 客观历史按发生章，读者和角色的判断按获悉章。后披露的旧事不能覆盖较新的客观变化。
    const prior = current.get(key);
    if (view.observer === "objective" && prior
      && (prior.occurredChapter ?? prior.chapterNumber) > (view.occurredChapter ?? view.chapterNumber)) continue;
    current.set(key, view);
  }
  return { current: [...current.values()], history };
}
