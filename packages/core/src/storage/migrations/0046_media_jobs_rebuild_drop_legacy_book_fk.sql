-- 0046 修复早期 0044 遗留的 media_jobs 坏外键（数据无损重建）。
--
-- 背景：0044 最初版本给 media_jobs.book_id 建了 FOREIGN KEY REFERENCES "book"("id") ON DELETE CASCADE，
-- 随后在同名文件内去掉了这个外键（认领接入的旧书不一定有 book 行，外键会让这些书的媒体任务写入失败）。
-- 但 SQLite 的 CREATE TABLE IF NOT EXISTS 不会改建已存在的表：凡是在最初版本下迁移过 0044 的库，
-- media_jobs 至今仍带着坏外键，无 book 行的书写不进媒体任务。
-- SQLite 无法删改既有外键（ALTER TABLE 不支持 DROP CONSTRAINT），纯 SQL 也没有条件分支，
-- 因此本迁移统一做无损表重建：新表 → 复制 → 删旧表 → 改名。对已是无外键新表的库重建一次同样安全，
-- 受迁移事务保护且触发迁移前快照备份，幂等（账本保证每库只执行一次）。

CREATE TABLE IF NOT EXISTS "media_jobs" (
  "id"              TEXT PRIMARY KEY NOT NULL,
  "book_id"         TEXT NOT NULL,
  "asset_id"        TEXT NOT NULL,
  "provider_id"     TEXT NOT NULL,
  "protocol"        TEXT NOT NULL,
  "capability"      TEXT NOT NULL,
  "status"          TEXT NOT NULL DEFAULT 'queued',
  "progress_pct"    INTEGER NOT NULL DEFAULT 0,
  "stage_label"     TEXT,
  "external_job_id" TEXT,
  "fingerprint"     TEXT NOT NULL,
  "request_json"    TEXT NOT NULL DEFAULT '{}',
  "error_json"      TEXT,
  "source_kind"     TEXT NOT NULL DEFAULT 'ui-action',
  "source_run_id"   TEXT,
  "source_step_id"  TEXT,
  "actor_user_id"   TEXT,
  "attempt"         INTEGER NOT NULL DEFAULT 1,
  "created_at"      INTEGER NOT NULL,
  "updated_at"      INTEGER NOT NULL,
  "finished_at"     INTEGER
);
-- 上面 IF NOT EXISTS 只是兜底防御（0044 必然先建表）；真正的重建从下面开始。

CREATE TABLE "media_jobs_rebuild_0046" (
  "id"              TEXT PRIMARY KEY NOT NULL,
  "book_id"         TEXT NOT NULL,
  "asset_id"        TEXT NOT NULL,
  "provider_id"     TEXT NOT NULL,
  "protocol"        TEXT NOT NULL,
  "capability"      TEXT NOT NULL,
  "status"          TEXT NOT NULL DEFAULT 'queued',
  "progress_pct"    INTEGER NOT NULL DEFAULT 0,
  "stage_label"     TEXT,
  "external_job_id" TEXT,
  "fingerprint"     TEXT NOT NULL,
  "request_json"    TEXT NOT NULL DEFAULT '{}',
  "error_json"      TEXT,
  "source_kind"     TEXT NOT NULL DEFAULT 'ui-action',
  "source_run_id"   TEXT,
  "source_step_id"  TEXT,
  "actor_user_id"   TEXT,
  "attempt"         INTEGER NOT NULL DEFAULT 1,
  "created_at"      INTEGER NOT NULL,
  "updated_at"      INTEGER NOT NULL,
  "finished_at"     INTEGER
);
-- 不重建外键：与 0044 现行版本及运行时兜底建表同口径，
-- 删书时由产品层按 book_id 统一清理本表（purgeBookScopedStorage）。

-- 显式列清单复制，一行不丢（含旧库中因坏外键而无法新增、但历史上已存在的全部任务行）。
INSERT INTO "media_jobs_rebuild_0046" (
  "id", "book_id", "asset_id", "provider_id", "protocol", "capability",
  "status", "progress_pct", "stage_label", "external_job_id", "fingerprint",
  "request_json", "error_json", "source_kind", "source_run_id", "source_step_id",
  "actor_user_id", "attempt", "created_at", "updated_at", "finished_at"
)
SELECT
  "id", "book_id", "asset_id", "provider_id", "protocol", "capability",
  "status", "progress_pct", "stage_label", "external_job_id", "fingerprint",
  "request_json", "error_json", "source_kind", "source_run_id", "source_step_id",
  "actor_user_id", "attempt", "created_at", "updated_at", "finished_at"
FROM "media_jobs";

DROP TABLE "media_jobs";
ALTER TABLE "media_jobs_rebuild_0046" RENAME TO "media_jobs";

-- DROP 会带走旧索引，按 0044 现行定义重建。
CREATE INDEX IF NOT EXISTS "idx_media_jobs_book_created"
  ON "media_jobs"("book_id", "created_at" DESC);

CREATE INDEX IF NOT EXISTS "idx_media_jobs_source_step"
  ON "media_jobs"("source_run_id", "source_step_id");

CREATE INDEX IF NOT EXISTS "idx_media_jobs_status_updated"
  ON "media_jobs"("status", "updated_at");
