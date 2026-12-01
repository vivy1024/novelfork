-- 0045 事件分档与作者否决记忆。
--
-- 1. narrative_event / narrative_event_trash 新增 tier（plot / state / transient）与 story_decision
--    （turning-point / death / identity-reveal / allegiance-flip）两列。这两张表由 ensureNarrativeMemorySchema 维护，
--    不在编号迁移里建表（同 0034），实际加列走 ensureNarrativeMemorySchema 的 ALTER。
-- 2. narrative_author_rejection：作者否决过的 AI 建议（伏笔建议 / 故事走向确认 / 写作建议）。
--    只记作者裁决，键 = 种类 + 规范化标题（或实体+谓词）；AI 下次给建议前按键过滤，命中不再提。
--    叙事体检的「忽略此条」（0041）键是实体 id + 章号 + 事实 id，装不下建议原文，所以另建表。

CREATE TABLE IF NOT EXISTS "narrative_author_rejection" (
  "id"             TEXT PRIMARY KEY NOT NULL,
  "book_id"        TEXT NOT NULL,
  "kind"           TEXT NOT NULL,
  "rejection_key"  TEXT NOT NULL,
  "text"           TEXT NOT NULL DEFAULT '',
  "chapter_number" INTEGER,
  "created_at"     TEXT NOT NULL
);
-- 不对 book 表建外键：认领接入的旧书不一定有 book 行，外键会让作者否决写不进去；
-- 删书时由产品层按 book_id 统一清理本表（purgeBookScopedStorage）。运行时兜底建表同口径。

CREATE UNIQUE INDEX IF NOT EXISTS "idx_narrative_author_rejection_key"
  ON "narrative_author_rejection"("book_id", "kind", "rejection_key");
