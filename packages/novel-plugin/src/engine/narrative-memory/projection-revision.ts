import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

/** core 迁移和叙事记忆初始化分别建表；投影依赖两边的数据。 */
export const NARRATIVE_PROJECTION_TRACKED_TABLES = [
  "narrative_fact",
  "narrative_event",
  "narrative_event_trash",
  "narrative_chapter_mention",
  "narrative_entity",
  "narrative_entity_alias",
  "narrative_relation",
  "narrative_state_change",
  "narrative_knowledge",
  "narrative_event_participant",
  "narrative_story_time_anchor",
  "story_jingwei_entry",
] as const;

// 连接只隔离进程内的 LRU 键，不缓存计数值。即使两个库的书号、计数器完全相同，
// 或同一路径关闭后换了库，也不能复用上一个连接的投影。
const connections = new WeakMap<StorageDatabase, { id: number; schemaVersion?: number }>();
let nextConnectionId = 0;

function connectionState(storage: StorageDatabase) {
  let state = connections.get(storage);
  if (!state) {
    state = { id: ++nextConnectionId };
    connections.set(storage, state);
  }
  return state;
}

/**
 * 在产品库迁移和叙事记忆建表后补齐持久触发器。表稍后创建、被重建或触发器被删除时，
 * SQLite 的 schema_version 会变化，下一次初始化重新检查；普通读写不重复执行 DDL。
 * 触发器与业务写入同事务提交或回滚，其他连接、进程无需加载本模块也会推进版本。
 */
export function ensureNarrativeRevisionInfrastructure(storage: StorageDatabase): void {
  const state = connectionState(storage);
  const version = storage.sqlite.pragma("schema_version", { simple: true });
  if (typeof version === "number" && state.schemaVersion === version) return;

  const tables = new Set(storage.sqlite.prepare<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  ).all().map(({ name }) => name));
  const statements = [`CREATE TABLE IF NOT EXISTS narrative_revision (
    book_id TEXT PRIMARY KEY NOT NULL,
    revision INTEGER NOT NULL
  );`];
  for (const table of NARRATIVE_PROJECTION_TRACKED_TABLES) {
    if (!tables.has(table)) continue;
    for (const operation of ["insert", "update", "delete"] as const) {
      const book = operation === "delete" ? "OLD.book_id" : "NEW.book_id";
      // 改挂到另一书时，移出、移入两侧都要失效。普通 UPDATE 只递增一次。
      const moved = operation === "update" ? `
        INSERT INTO narrative_revision (book_id, revision)
        SELECT OLD.book_id, 1 WHERE OLD.book_id IS NOT NEW.book_id
        ON CONFLICT(book_id) DO UPDATE SET revision = revision + 1;` : "";
      statements.push(`CREATE TRIGGER IF NOT EXISTS narrative_revision_trg_${table}_${operation}
        AFTER ${operation.toUpperCase()} ON ${table}
        BEGIN
          INSERT INTO narrative_revision (book_id, revision) VALUES (${book}, 1)
          ON CONFLICT(book_id) DO UPDATE SET revision = revision + 1;
          ${moved}
        END;`);
    }
  }
  storage.sqlite.exec(statements.join("\n"));
  const installed = storage.sqlite.pragma("schema_version", { simple: true });
  if (typeof installed === "number") state.schemaVersion = installed;
}

/** 按书主键点查，不读取叙事正文，也不在只读试演中初始化数据库。 */
export function readNarrativeRevision(storage: StorageDatabase, bookId: string): number {
  return storage.sqlite.prepare<{ revision: number }>(
    "SELECT revision FROM narrative_revision WHERE book_id = ?",
  ).get(bookId)?.revision ?? 0;
}

export function readNarrativeRevisionKey(storage: StorageDatabase, bookId: string): string | null {
  try {
    return `${connectionState(storage).id}:${readNarrativeRevision(storage, bookId)}`;
  } catch {
    // 未经初始化的旧库或读取失败：旁路缓存，不能把未知版本当作版本 0。
    return null;
  }
}
