-- 0044 统一媒体生成任务与工作流 Runner 并发认领表（Slice 2A / 2B）。
--
-- media_jobs：持久化追踪所有异步生图 / 图生图 / 生视频 / ComfyUI / Webhook 任务，
--   支持进度上报、AbortController 中断取消、失败重试递增 revision 与服务重启恢复。
-- workflow_run_step_claims：数据库级原子认领租约，防止并行分支合流或重复 /drive
--   触发同一个多模态 runner 节点重复提交计费。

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
-- 不对 book 表建外键：认领接入的旧书不一定有 book 行，外键会让这些书的媒体任务写入失败；
-- 删书时由产品层按 book_id 统一清理本表（purgeBookScopedStorage）。运行时兜底建表同口径。

CREATE INDEX IF NOT EXISTS "idx_media_jobs_book_created"
  ON "media_jobs"("book_id", "created_at" DESC);

CREATE INDEX IF NOT EXISTS "idx_media_jobs_source_step"
  ON "media_jobs"("source_run_id", "source_step_id");

CREATE INDEX IF NOT EXISTS "idx_media_jobs_status_updated"
  ON "media_jobs"("status", "updated_at");

CREATE TABLE IF NOT EXISTS "workflow_run_step_claims" (
  "run_id"      TEXT NOT NULL,
  "step_id"     TEXT NOT NULL,
  "attempt"     INTEGER NOT NULL,
  "claim_token" TEXT NOT NULL,
  "owner_id"    TEXT NOT NULL,
  "job_id"      TEXT,
  "claimed_at"  INTEGER NOT NULL,
  "lease_until" INTEGER NOT NULL,
  PRIMARY KEY ("run_id", "step_id", "attempt")
);

CREATE INDEX IF NOT EXISTS "idx_workflow_run_step_claims_job"
  ON "workflow_run_step_claims"("job_id");
