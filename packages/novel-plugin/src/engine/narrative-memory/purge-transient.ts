/**
 * 历史噪声清理：删掉旧结算留下的瞬时反应事件（及其派生事实）。
 *
 * 背景：分档（tier）上线前的结算把「某某 | 情绪 | 震骇僵住」这类一次性反应当成状态记进了台账（作者 11-24 反馈第 1 章 34 条）。
 * 范围重结算对正文未变的章会被幂等跳过，旧噪声不会自己消失，所以由 memory.settle 的 purgeTransient 选项显式清理。
 *
 * 只删两类：
 * 1. tier = transient 的事件；
 * 2. 没有分档（旧数据）且谓词属于噪声类别（情绪 / 表情 / 神色 / 语气 / 一次性动作等，与抽取提示词「严禁抽取的低价值噪音」同口径）
 *    的人物状态事件。
 * 已被作者否决（rejected）的事件本来就不派生事实，不动。事件搬进回收站（可撤销）；
 * 派生事实在删除前逐列快照进回收站行的 derived_facts_json，恢复事件时无损写回（见 storage.ts 的 restore），
 * 「清理 → 撤销」完全可逆；回收站行过期物理清除时快照随之销毁。
 */
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { EVENT_COLUMN_LIST, ensureNarrativeMemorySchema, pruneNarrativeEventTrash, snapshotEventDerivedFactsJson } from "./storage.js";

/** 噪声谓词（与抽取提示词列的噪声同口径）：瞬间情绪、微表情、语气、一次性动作。 */
export const TRANSIENT_NOISE_PREDICATES: readonly string[] = [
  "情绪",
  "心情",
  "情感",
  "表情",
  "微表情",
  "神情",
  "神色",
  "脸色",
  "眼神",
  "语气",
  "反应",
  "动作",
  "举动",
];

export interface PurgeTransientInput {
  readonly bookId: string;
  readonly fromChapter: number;
  readonly toChapter: number;
  readonly dryRun?: boolean;
  readonly now?: () => Date;
}

export interface PurgeTransientResult {
  readonly dryRun: boolean;
  /** 命中（dryRun 时为将删除）的事件数。 */
  readonly events: number;
  /** 命中（dryRun 时为将删除）的派生事实数。 */
  readonly facts: number;
  readonly eventIds: readonly string[];
}

export const PURGE_TRANSIENT_TRASH_REASON = "purge-transient：历史瞬时噪声清理";

function selectNoiseEventIds(storage: StorageDatabase, input: PurgeTransientInput): string[] {
  const placeholders = TRANSIENT_NOISE_PREDICATES.map(() => "?").join(", ");
  return storage.sqlite.prepare<{ id: string }>(`
    SELECT id FROM narrative_event
    WHERE book_id = ?
      AND chapter_number >= ? AND chapter_number <= ?
      AND status <> 'rejected'
      AND story_decision IS NULL
      AND (
        tier = 'transient'
        OR (
          (tier IS NULL OR tier = '')
          AND event_type = 'character_state_changed'
          AND TRIM(predicate) IN (${placeholders})
        )
      )
    ORDER BY chapter_number, id
  `).all(input.bookId, input.fromChapter, input.toChapter, ...TRANSIENT_NOISE_PREDICATES).map((row) => row.id);
}

export function purgeTransientNoise(storage: StorageDatabase, input: PurgeTransientInput): PurgeTransientResult {
  ensureNarrativeMemorySchema(storage);
  const dryRun = Boolean(input.dryRun);
  const eventIds = selectNoiseEventIds(storage, input);
  if (eventIds.length === 0) return { dryRun, events: 0, facts: 0, eventIds: [] };

  const countFacts = storage.sqlite.prepare<{ count: number }>(`
    SELECT COUNT(*) AS count FROM narrative_fact WHERE book_id = ? AND source_type = 'event' AND source_id = ?
  `);
  if (dryRun) {
    const facts = eventIds.reduce((sum, id) => sum + (countFacts.get(input.bookId, id)?.count ?? 0), 0);
    return { dryRun, events: eventIds.length, facts, eventIds };
  }

  const deletedAt = (input.now?.() ?? new Date()).toISOString();
  const deleteFacts = storage.sqlite.prepare(`DELETE FROM narrative_fact WHERE book_id = ? AND source_type = 'event' AND source_id = ?`);
  // 搬表前先把该事件的派生事实逐列快照进回收站行：
  // facts 的物理删除与快照写回在同一个事务里，恢复事件时按快照无损写回（对称可逆）。
  const toTrash = storage.sqlite.prepare(`
    INSERT OR REPLACE INTO narrative_event_trash (${EVENT_COLUMN_LIST}, deleted_at, deleted_reason, derived_facts_json)
    SELECT ${EVENT_COLUMN_LIST}, ?, ?, ? FROM narrative_event WHERE book_id = ? AND id = ?
  `);
  const deleteEvent = storage.sqlite.prepare(`DELETE FROM narrative_event WHERE book_id = ? AND id = ?`);
  let facts = 0;
  let events = 0;
  storage.sqlite.transaction(() => {
    // 回收站写入路径统一顺手清理过期行（快照随过期行一起物理销毁），与 trashPendingNarrativeEvents 一致。
    pruneNarrativeEventTrash(storage, deletedAt);
    for (const id of eventIds) {
      const snapshot = snapshotEventDerivedFactsJson(storage, input.bookId, id);
      facts += Number(deleteFacts.run(input.bookId, id).changes);
      toTrash.run(deletedAt, PURGE_TRANSIENT_TRASH_REASON, snapshot, input.bookId, id);
      events += Number(deleteEvent.run(input.bookId, id).changes);
    }
  })();
  return { dryRun, events, facts, eventIds };
}
