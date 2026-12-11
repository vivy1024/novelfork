// 自动生成，请勿手改：bun scripts/generate-embedded-migrations.ts
// 编译产物没有 migrations 目录时，运行器改用这里的 SQL；内容与迁移文件逐字一致（LF）。
// legacyHashes 是历史上出现过的旧写法（手工内嵌副本、迁移文件旧版本）的校验和，
// 按旧写法迁移过的库照常视为已应用。

export interface EmbeddedMigration {
  readonly name: string;
  readonly sql: string;
  readonly legacyHashes: readonly string[];
}

export const embeddedMigrations: ReadonlyArray<EmbeddedMigration> = [
  {
    name: "0001_initial.sql",
    legacyHashes: [],
    sql: `CREATE TABLE IF NOT EXISTS "session" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "message_count" INTEGER NOT NULL DEFAULT 0,
  "config_json" TEXT NOT NULL DEFAULT '{}',
  "metadata_json" TEXT NOT NULL DEFAULT '{}',
  "deleted_at" INTEGER
);

CREATE TABLE IF NOT EXISTS "session_message" (
  "session_id" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "id" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "content" TEXT NOT NULL,
  "timestamp" INTEGER NOT NULL,
  "metadata_json" TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY ("session_id", "seq"),
  FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "session_message_session_id_id_idx"
  ON "session_message" ("session_id", "id");

CREATE INDEX IF NOT EXISTS "session_message_session_id_seq_desc_idx"
  ON "session_message" ("session_id", "seq");

CREATE TABLE IF NOT EXISTS "session_message_cursor" (
  "session_id" TEXT PRIMARY KEY NOT NULL,
  "last_seq" INTEGER NOT NULL DEFAULT 0,
  "available_from_seq" INTEGER NOT NULL DEFAULT 0,
  "updated_at" INTEGER NOT NULL,
  FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS "kv_store" (
  "key" TEXT PRIMARY KEY NOT NULL,
  "value" TEXT NOT NULL,
  "updated_at" INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS "drizzle_migrations" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "hash" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL UNIQUE,
  "created_at" INTEGER NOT NULL
);
`,
  },
  {
    name: "0002_bible_v1.sql",
    legacyHashes: [],
    sql: `CREATE TABLE IF NOT EXISTS "book" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "name" TEXT NOT NULL,
  "bible_mode" TEXT NOT NULL DEFAULT 'static',
  "current_chapter" INTEGER NOT NULL DEFAULT 0,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS "bible_character" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "book_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "aliases_json" TEXT NOT NULL DEFAULT '[]',
  "role_type" TEXT NOT NULL DEFAULT 'minor',
  "summary" TEXT NOT NULL DEFAULT '',
  "traits_json" TEXT NOT NULL DEFAULT '{}',
  "visibility_rule_json" TEXT NOT NULL DEFAULT '{"type":"global"}',
  "first_chapter" INTEGER,
  "last_chapter" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "deleted_at" INTEGER,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "bible_character_book_id_idx"
  ON "bible_character" ("book_id");

CREATE TABLE IF NOT EXISTS "bible_event" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "book_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "event_type" TEXT NOT NULL,
  "chapter_start" INTEGER,
  "chapter_end" INTEGER,
  "summary" TEXT NOT NULL DEFAULT '',
  "related_character_ids_json" TEXT NOT NULL DEFAULT '[]',
  "visibility_rule_json" TEXT NOT NULL DEFAULT '{"type":"tracked"}',
  "foreshadow_state" TEXT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "deleted_at" INTEGER,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "bible_event_book_id_idx"
  ON "bible_event" ("book_id");

CREATE TABLE IF NOT EXISTS "bible_setting" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "book_id" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "content" TEXT NOT NULL DEFAULT '',
  "visibility_rule_json" TEXT NOT NULL DEFAULT '{"type":"global"}',
  "nested_refs_json" TEXT NOT NULL DEFAULT '[]',
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "deleted_at" INTEGER,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "bible_setting_book_id_idx"
  ON "bible_setting" ("book_id");

CREATE TABLE IF NOT EXISTS "bible_chapter_summary" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "book_id" TEXT NOT NULL,
  "chapter_number" INTEGER NOT NULL,
  "title" TEXT NOT NULL DEFAULT '',
  "summary" TEXT NOT NULL DEFAULT '',
  "word_count" INTEGER NOT NULL DEFAULT 0,
  "key_events_json" TEXT NOT NULL DEFAULT '[]',
  "appearing_character_ids_json" TEXT NOT NULL DEFAULT '[]',
  "pov" TEXT NOT NULL DEFAULT '',
  "metadata_json" TEXT NOT NULL DEFAULT '{}',
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "deleted_at" INTEGER,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "bible_chapter_summary_book_chapter_idx"
  ON "bible_chapter_summary" ("book_id", "chapter_number");

CREATE INDEX IF NOT EXISTS "bible_chapter_summary_book_id_idx"
  ON "bible_chapter_summary" ("book_id");
`,
  },
  {
    name: "0003_bible_phaseB.sql",
    legacyHashes: [],
    sql: `CREATE TABLE IF NOT EXISTS "bible_conflict" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "book_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "scope" TEXT NOT NULL DEFAULT 'arc',
  "priority" INTEGER NOT NULL DEFAULT 3,
  "protagonist_side_json" TEXT NOT NULL DEFAULT '[]',
  "antagonist_side_json" TEXT NOT NULL DEFAULT '[]',
  "stakes" TEXT NOT NULL DEFAULT '',
  "root_cause_json" TEXT NOT NULL DEFAULT '{}',
  "evolution_path_json" TEXT NOT NULL DEFAULT '[]',
  "resolution_state" TEXT NOT NULL DEFAULT 'unborn',
  "resolution_chapter" INTEGER,
  "related_conflict_ids_json" TEXT NOT NULL DEFAULT '[]',
  "visibility_rule_json" TEXT NOT NULL DEFAULT '{"type":"tracked"}',
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "deleted_at" INTEGER,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "bible_conflict_book_status_idx"
  ON "bible_conflict" ("book_id", "resolution_state");

CREATE INDEX IF NOT EXISTS "bible_conflict_book_priority_idx"
  ON "bible_conflict" ("book_id", "priority");

CREATE TABLE IF NOT EXISTS "bible_world_model" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "book_id" TEXT NOT NULL UNIQUE,
  "economy_json" TEXT NOT NULL DEFAULT '{}',
  "society_json" TEXT NOT NULL DEFAULT '{}',
  "geography_json" TEXT NOT NULL DEFAULT '{}',
  "power_system_json" TEXT NOT NULL DEFAULT '{}',
  "culture_json" TEXT NOT NULL DEFAULT '{}',
  "timeline_json" TEXT NOT NULL DEFAULT '{}',
  "updated_at" INTEGER NOT NULL,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "bible_world_model_book_id_idx"
  ON "bible_world_model" ("book_id");

CREATE TABLE IF NOT EXISTS "bible_premise" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "book_id" TEXT NOT NULL UNIQUE,
  "logline" TEXT NOT NULL DEFAULT '',
  "theme_json" TEXT NOT NULL DEFAULT '[]',
  "tone" TEXT NOT NULL DEFAULT '',
  "target_readers" TEXT NOT NULL DEFAULT '',
  "unique_hook" TEXT NOT NULL DEFAULT '',
  "genre_tags_json" TEXT NOT NULL DEFAULT '[]',
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "bible_premise_book_id_idx"
  ON "bible_premise" ("book_id");

CREATE TABLE IF NOT EXISTS "bible_character_arc" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "book_id" TEXT NOT NULL,
  "character_id" TEXT NOT NULL,
  "arc_type" TEXT NOT NULL,
  "starting_state" TEXT NOT NULL DEFAULT '',
  "ending_state" TEXT NOT NULL DEFAULT '',
  "key_turning_points_json" TEXT NOT NULL DEFAULT '[]',
  "current_position" TEXT NOT NULL DEFAULT '',
  "visibility_rule_json" TEXT NOT NULL DEFAULT '{"type":"global"}',
  "deleted_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE,
  FOREIGN KEY ("character_id") REFERENCES "bible_character"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "bible_character_arc_book_character_idx"
  ON "bible_character_arc" ("book_id", "character_id");
`,
  },
  {
    name: "0004_bible_phaseC.sql",
    legacyHashes: [],
    sql: `CREATE TABLE IF NOT EXISTS "questionnaire_template" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "version" TEXT NOT NULL,
  "genre_tags_json" TEXT NOT NULL DEFAULT '[]',
  "tier" INTEGER NOT NULL,
  "target_object" TEXT NOT NULL,
  "questions_json" TEXT NOT NULL,
  "is_builtin" INTEGER NOT NULL DEFAULT 1,
  "created_at" INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "questionnaire_template_id_version_idx"
  ON "questionnaire_template" ("id", "version");

CREATE INDEX IF NOT EXISTS "questionnaire_template_tier_idx"
  ON "questionnaire_template" ("tier");

CREATE TABLE IF NOT EXISTS "questionnaire_response" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "book_id" TEXT NOT NULL,
  "template_id" TEXT NOT NULL,
  "target_object_type" TEXT NOT NULL,
  "target_object_id" TEXT,
  "answers_json" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'draft',
  "answered_via" TEXT NOT NULL DEFAULT 'author',
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE,
  FOREIGN KEY ("template_id") REFERENCES "questionnaire_template"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "questionnaire_response_book_template_idx"
  ON "questionnaire_response" ("book_id", "template_id");

CREATE INDEX IF NOT EXISTS "questionnaire_response_book_status_idx"
  ON "questionnaire_response" ("book_id", "status");

CREATE TABLE IF NOT EXISTS "core_shift" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "book_id" TEXT NOT NULL,
  "target_type" TEXT NOT NULL,
  "target_id" TEXT NOT NULL,
  "from_snapshot_json" TEXT NOT NULL,
  "to_snapshot_json" TEXT NOT NULL,
  "triggered_by" TEXT NOT NULL,
  "chapter_at" INTEGER NOT NULL,
  "affected_chapters_json" TEXT NOT NULL DEFAULT '[]',
  "impact_analysis_json" TEXT NOT NULL DEFAULT '{}',
  "status" TEXT NOT NULL DEFAULT 'proposed',
  "created_at" INTEGER NOT NULL,
  "applied_at" INTEGER,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "core_shift_book_status_idx"
  ON "core_shift" ("book_id", "status");
`,
  },
  {
    name: "0005_filter_v1.sql",
    legacyHashes: [],
    sql: `CREATE TABLE IF NOT EXISTS "filter_report" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "book_id" TEXT NOT NULL,
  "chapter_number" INTEGER NOT NULL,
  "ai_taste_score" INTEGER NOT NULL,
  "level" TEXT NOT NULL,
  "hit_counts_json" TEXT NOT NULL,
  "zhuque_score" INTEGER,
  "zhuque_status" TEXT,
  "details" TEXT NOT NULL,
  "engine_version" TEXT NOT NULL,
  "scanned_at" INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS "filter_report_by_chapter_idx"
  ON "filter_report" ("book_id", "chapter_number", "scanned_at");
`,
  },
  {
    name: "0006_story_jingwei.sql",
    legacyHashes: [],
    sql: `CREATE TABLE IF NOT EXISTS "story_jingwei_section" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "book_id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "icon" TEXT,
  "order" INTEGER NOT NULL DEFAULT 0,
  "enabled" INTEGER NOT NULL DEFAULT 1,
  "show_in_sidebar" INTEGER NOT NULL DEFAULT 1,
  "participates_in_ai" INTEGER NOT NULL DEFAULT 1,
  "default_visibility" TEXT NOT NULL DEFAULT 'tracked',
  "fields_json" TEXT NOT NULL DEFAULT '[]',
  "builtin_kind" TEXT,
  "source_template" TEXT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "deleted_at" INTEGER,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "story_jingwei_section_book_order_idx"
  ON "story_jingwei_section" ("book_id", "order");

CREATE INDEX IF NOT EXISTS "story_jingwei_section_book_enabled_ai_idx"
  ON "story_jingwei_section" ("book_id", "enabled", "participates_in_ai");

CREATE TABLE IF NOT EXISTS "story_jingwei_entry" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "book_id" TEXT NOT NULL,
  "section_id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "content_md" TEXT NOT NULL DEFAULT '',
  "tags_json" TEXT NOT NULL DEFAULT '[]',
  "aliases_json" TEXT NOT NULL DEFAULT '[]',
  "custom_fields_json" TEXT NOT NULL DEFAULT '{}',
  "related_chapter_numbers_json" TEXT NOT NULL DEFAULT '[]',
  "related_entry_ids_json" TEXT NOT NULL DEFAULT '[]',
  "visibility_rule_json" TEXT NOT NULL DEFAULT '{"type":"tracked"}',
  "participates_in_ai" INTEGER NOT NULL DEFAULT 1,
  "token_budget" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "deleted_at" INTEGER,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE,
  FOREIGN KEY ("section_id") REFERENCES "story_jingwei_section"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "story_jingwei_entry_book_section_updated_idx"
  ON "story_jingwei_entry" ("book_id", "section_id", "updated_at");

CREATE INDEX IF NOT EXISTS "story_jingwei_entry_book_ai_idx"
  ON "story_jingwei_entry" ("book_id", "participates_in_ai");
`,
  },
  {
    name: "0007_session_recovery.sql",
    legacyHashes: [],
    sql: `ALTER TABLE "session_message_cursor" ADD COLUMN "acked_seq" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "session_message_cursor" ADD COLUMN "recovery_json" TEXT NOT NULL DEFAULT '{}';

UPDATE "session_message_cursor"
SET "acked_seq" = CASE
  WHEN "acked_seq" > "last_seq" THEN "last_seq"
  WHEN "acked_seq" < 0 THEN 0
  ELSE "acked_seq"
END,
"recovery_json" = COALESCE(NULLIF("recovery_json", ''), '{}');
`,
  },
  {
    name: "0008_writing_log.sql",
    legacyHashes: [],
    sql: `CREATE TABLE IF NOT EXISTS "writing_log" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "book_id" TEXT NOT NULL REFERENCES "book"("id") ON DELETE CASCADE,
  "chapter_number" INTEGER NOT NULL,
  "word_count" INTEGER NOT NULL,
  "completed_at" TEXT NOT NULL,
  "date" TEXT NOT NULL
);

CREATE INDEX "writing_log_book_date_idx" ON "writing_log" ("book_id", "date");
CREATE INDEX "writing_log_date_idx" ON "writing_log" ("date");
`,
  },
  {
    name: "0009_chapter_audit_log.sql",
    legacyHashes: [],
    sql: `CREATE TABLE IF NOT EXISTS "chapter_audit_log" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "book_id" TEXT NOT NULL REFERENCES "book"("id") ON DELETE CASCADE,
  "chapter_number" INTEGER NOT NULL,
  "audited_at" TEXT NOT NULL,
  "continuity_passed" INTEGER NOT NULL DEFAULT 1,
  "continuity_issue_count" INTEGER NOT NULL DEFAULT 0,
  "ai_taste_score" REAL NOT NULL DEFAULT 0,
  "hook_health_issues" INTEGER NOT NULL DEFAULT 0,
  "long_span_fatigue_issues" INTEGER NOT NULL DEFAULT 0,
  "sensitive_word_count" INTEGER NOT NULL DEFAULT 0,
  "rhythm_diversity_score" REAL NOT NULL DEFAULT 0,
  "summary" TEXT NOT NULL DEFAULT ''
);

CREATE INDEX "chapter_audit_log_book_chapter_idx" ON "chapter_audit_log" ("book_id", "chapter_number");
CREATE INDEX "chapter_audit_log_book_audited_idx" ON "chapter_audit_log" ("book_id", "audited_at");
`,
  },
  {
    name: "0011_session_fork.sql",
    legacyHashes: [],
    sql: `-- Add fork tracking columns to session table
ALTER TABLE "session" ADD COLUMN "parent_session_id" TEXT;
ALTER TABLE "session" ADD COLUMN "fork_mode" TEXT;
`,
  },
  {
    name: "0012_jingwei_overhaul.sql",
    legacyHashes: ["68962f23dcd7914c9d4d6aa233e8d2c8d42ac61c8086d7d6ffb18fce1eb56e22","b9d28e03a4b84b073410d6bd1e919730f60991a1edb5888ae10970ed10105c0c"],
    sql: `-- Extend story_jingwei_entry with structured fields for jingwei overhaul
ALTER TABLE "story_jingwei_entry" ADD COLUMN "parent_id" TEXT;
ALTER TABLE "story_jingwei_entry" ADD COLUMN "category" TEXT NOT NULL DEFAULT 'setting';
ALTER TABLE "story_jingwei_entry" ADD COLUMN "fields_json" TEXT NOT NULL DEFAULT '{}';
ALTER TABLE "story_jingwei_entry" ADD COLUMN "sort_order" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "story_jingwei_entry" ADD COLUMN "lifecycle" TEXT NOT NULL DEFAULT 'active';

-- Relations table
CREATE TABLE IF NOT EXISTS "jingwei_relations" (
  "id" TEXT PRIMARY KEY,
  "book_id" TEXT NOT NULL,
  "source_entry_id" TEXT NOT NULL,
  "target_entry_id" TEXT NOT NULL,
  "relation_type" TEXT NOT NULL,
  "label" TEXT,
  "metadata_json" TEXT DEFAULT '{}',
  "created_at" INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_jingwei_relations_source" ON "jingwei_relations"("source_entry_id");
CREATE INDEX IF NOT EXISTS "idx_jingwei_relations_target" ON "jingwei_relations"("target_entry_id");
CREATE INDEX IF NOT EXISTS "idx_jingwei_relations_book" ON "jingwei_relations"("book_id");

-- Progressions table
CREATE TABLE IF NOT EXISTS "jingwei_progressions" (
  "id" TEXT PRIMARY KEY,
  "book_id" TEXT NOT NULL,
  "entry_id" TEXT NOT NULL,
  "field_key" TEXT NOT NULL,
  "old_value" TEXT,
  "new_value" TEXT NOT NULL,
  "chapter_number" INTEGER,
  "description" TEXT,
  "created_at" INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_jingwei_progressions_entry" ON "jingwei_progressions"("entry_id");

-- Causal chains table
CREATE TABLE IF NOT EXISTS "jingwei_causal_chains" (
  "id" TEXT PRIMARY KEY,
  "book_id" TEXT NOT NULL,
  "trigger_chapter" INTEGER NOT NULL,
  "trigger_event" TEXT NOT NULL,
  "expected_resolution" TEXT,
  "status" TEXT NOT NULL DEFAULT 'open',
  "last_progress_chapter" INTEGER,
  "urgency" TEXT DEFAULT 'low',
  "created_at" INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_jingwei_causal_chains_book" ON "jingwei_causal_chains"("book_id");

-- Volume/Arc summaries
CREATE TABLE IF NOT EXISTS "jingwei_volume_summaries" (
  "id" TEXT PRIMARY KEY,
  "book_id" TEXT NOT NULL,
  "volume_number" INTEGER NOT NULL,
  "summary" TEXT NOT NULL,
  "token_count" INTEGER NOT NULL DEFAULT 0,
  "created_at" INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_jingwei_volume_summaries_book" ON "jingwei_volume_summaries"("book_id");
`,
  },
  {
    name: "0013_jingwei_cooccurrence.sql",
    legacyHashes: [],
    sql: `CREATE TABLE IF NOT EXISTS jingwei_cooccurrence (
  book_id TEXT NOT NULL,
  tag_a TEXT NOT NULL,
  tag_b TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  last_chapter INTEGER,
  PRIMARY KEY (book_id, tag_a, tag_b)
);
CREATE INDEX IF NOT EXISTS idx_jingwei_cooccurrence_a ON jingwei_cooccurrence(book_id, tag_a);
CREATE INDEX IF NOT EXISTS idx_jingwei_cooccurrence_b ON jingwei_cooccurrence(book_id, tag_b);
`,
  },
  {
    name: "0014_bible_to_jingwei_migration.sql",
    legacyHashes: ["23855dcf708522b6529eac8aac53c2eb798df62124ca7d0d8880956acc92fc3f","3d570cc5cdf5f3ec6604ed54d9cace536eefe861015a8a7468ab59958ad6135e"],
    sql: `-- Migration: Bible v1 → Jingwei unified table
-- Creates a placeholder section per book for migrated entries, then copies data.
-- Idempotent: uses INSERT OR IGNORE throughout.
-- Safe for fresh installs: each SELECT guards against missing bible tables via sqlite_master check.

-- Step 1: Create a migration-placeholder section for each book that has bible data
INSERT OR IGNORE INTO story_jingwei_section (id, book_id, key, name, description, icon, "order", enabled, show_in_sidebar, participates_in_ai, default_visibility, fields_json, builtin_kind, source_template, created_at, updated_at, deleted_at)
SELECT DISTINCT
  'migrated-section-' || book_id,
  book_id,
  '__bible_migrated__',
  '圣经迁移数据',
  '从 novel-bible-v1 自动迁移的条目',
  'book',
  999,
  1,
  1,
  1,
  'tracked',
  '[]',
  NULL,
  NULL,
  strftime('%s', 'now') * 1000,
  strftime('%s', 'now') * 1000,
  NULL
FROM bible_character WHERE EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='bible_character')
AND deleted_at IS NULL
UNION
SELECT DISTINCT
  'migrated-section-' || book_id,
  book_id,
  '__bible_migrated__',
  '圣经迁移数据',
  '从 novel-bible-v1 自动迁移的条目',
  'book',
  999,
  1,
  1,
  1,
  'tracked',
  '[]',
  NULL,
  NULL,
  strftime('%s', 'now') * 1000,
  strftime('%s', 'now') * 1000,
  NULL
FROM bible_event WHERE EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='bible_event')
AND deleted_at IS NULL
UNION
SELECT DISTINCT
  'migrated-section-' || book_id,
  book_id,
  '__bible_migrated__',
  '圣经迁移数据',
  '从 novel-bible-v1 自动迁移的条目',
  'book',
  999,
  1,
  1,
  1,
  'tracked',
  '[]',
  NULL,
  NULL,
  strftime('%s', 'now') * 1000,
  strftime('%s', 'now') * 1000,
  NULL
FROM bible_setting WHERE EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='bible_setting')
AND deleted_at IS NULL
UNION
SELECT DISTINCT
  'migrated-section-' || book_id,
  book_id,
  '__bible_migrated__',
  '圣经迁移数据',
  '从 novel-bible-v1 自动迁移的条目',
  'book',
  999,
  1,
  1,
  1,
  'tracked',
  '[]',
  NULL,
  NULL,
  strftime('%s', 'now') * 1000,
  strftime('%s', 'now') * 1000,
  NULL
FROM bible_chapter_summary WHERE EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='bible_chapter_summary')
AND deleted_at IS NULL;

-- Step 2: Migrate bible_character → story_jingwei_entry (category='character')
INSERT OR IGNORE INTO story_jingwei_entry (
  id, book_id, section_id, title, content_md, tags_json, aliases_json,
  custom_fields_json, related_chapter_numbers_json, related_entry_ids_json,
  visibility_rule_json, participates_in_ai, token_budget,
  parent_id, category, fields_json, sort_order, lifecycle,
  created_at, updated_at, deleted_at
)
SELECT
  'migrated-char-' || id,
  book_id,
  'migrated-section-' || book_id,
  name,
  summary,
  '[]',
  COALESCE(aliases_json, '[]'),
  '{}',
  '[]',
  '[]',
  COALESCE(visibility_rule_json, '{"type":"tracked"}'),
  1,
  NULL,
  NULL,
  'character',
  json_object(
    'name', name,
    'roleType', role_type,
    'aliases', json(aliases_json),
    'traits', json(traits_json)
  ),
  0,
  'active',
  created_at,
  updated_at,
  NULL
FROM bible_character WHERE EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='bible_character')
AND deleted_at IS NULL;

-- Step 3: Migrate bible_event → story_jingwei_entry (category='event')
INSERT OR IGNORE INTO story_jingwei_entry (
  id, book_id, section_id, title, content_md, tags_json, aliases_json,
  custom_fields_json, related_chapter_numbers_json, related_entry_ids_json,
  visibility_rule_json, participates_in_ai, token_budget,
  parent_id, category, fields_json, sort_order, lifecycle,
  created_at, updated_at, deleted_at
)
SELECT
  'migrated-evt-' || id,
  book_id,
  'migrated-section-' || book_id,
  name,
  summary,
  '[]',
  '[]',
  '{}',
  '[]',
  COALESCE(related_character_ids_json, '[]'),
  COALESCE(visibility_rule_json, '{"type":"tracked"}'),
  1,
  NULL,
  NULL,
  'event',
  json_object(
    'eventType', event_type,
    'chapterStart', chapter_start,
    'chapterEnd', chapter_end,
    'foreshadowState', foreshadow_state,
    'relatedCharacters', json(COALESCE(related_character_ids_json, '[]'))
  ),
  0,
  'active',
  created_at,
  updated_at,
  NULL
FROM bible_event WHERE EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='bible_event')
AND deleted_at IS NULL;

-- Step 4: Migrate bible_setting → story_jingwei_entry (category mapped from setting category)
INSERT OR IGNORE INTO story_jingwei_entry (
  id, book_id, section_id, title, content_md, tags_json, aliases_json,
  custom_fields_json, related_chapter_numbers_json, related_entry_ids_json,
  visibility_rule_json, participates_in_ai, token_budget,
  parent_id, category, fields_json, sort_order, lifecycle,
  created_at, updated_at, deleted_at
)
SELECT
  'migrated-set-' || id,
  book_id,
  'migrated-section-' || book_id,
  name,
  content,
  '[]',
  '[]',
  '{}',
  '[]',
  COALESCE(nested_refs_json, '[]'),
  COALESCE(visibility_rule_json, '{"type":"global"}'),
  1,
  NULL,
  NULL,
  CASE category
    WHEN 'worldview' THEN 'worldview'
    WHEN 'power-system' THEN 'power-system'
    WHEN 'map' THEN 'geography'
    WHEN 'faction' THEN 'faction'
    WHEN 'golden-finger' THEN 'special'
    WHEN 'background' THEN 'worldview'
    ELSE 'special'
  END,
  json_object(
    'name', name,
    'description', content,
    'nestedRefs', json(COALESCE(nested_refs_json, '[]'))
  ),
  0,
  'active',
  created_at,
  updated_at,
  NULL
FROM bible_setting WHERE EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='bible_setting')
AND deleted_at IS NULL;

-- Step 5: Migrate bible_chapter_summary → story_jingwei_entry (category='chapter-summary')
INSERT OR IGNORE INTO story_jingwei_entry (
  id, book_id, section_id, title, content_md, tags_json, aliases_json,
  custom_fields_json, related_chapter_numbers_json, related_entry_ids_json,
  visibility_rule_json, participates_in_ai, token_budget,
  parent_id, category, fields_json, sort_order, lifecycle,
  created_at, updated_at, deleted_at
)
SELECT
  'migrated-cs-' || id,
  book_id,
  'migrated-section-' || book_id,
  COALESCE(NULLIF(title, ''), '第' || chapter_number || '章'),
  summary,
  '[]',
  '[]',
  '{}',
  json_array(chapter_number),
  '[]',
  '{"type":"global"}',
  1,
  NULL,
  NULL,
  'chapter-summary',
  json_object(
    'chapterNumber', chapter_number,
    'wordCount', word_count,
    'pov', pov,
    'keyEvents', json(COALESCE(key_events_json, '[]'))
  ),
  chapter_number,
  'active',
  created_at,
  updated_at,
  NULL
FROM bible_chapter_summary WHERE EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='bible_chapter_summary')
AND deleted_at IS NULL;
`,
  },
  {
    name: "0015_request_log.sql",
    legacyHashes: [],
    sql: `-- Migration: Request log persistence
-- Stores all AI/API request logs in SQLite for cross-restart persistence.

CREATE TABLE IF NOT EXISTS "request_log" (
  "id" TEXT PRIMARY KEY,
  "timestamp" TEXT NOT NULL,
  "method" TEXT NOT NULL DEFAULT 'POST',
  "endpoint" TEXT NOT NULL DEFAULT '',
  "status" INTEGER NOT NULL DEFAULT 200,
  "duration" INTEGER NOT NULL DEFAULT 0,
  "user_id" TEXT NOT NULL DEFAULT '',
  "request_kind" TEXT,
  "narrator" TEXT,
  "provider" TEXT,
  "model" TEXT,
  "input_tokens" INTEGER,
  "output_tokens" INTEGER,
  "total_tokens" INTEGER,
  "tokens_estimated" INTEGER DEFAULT 0,
  "tokens_source" TEXT,
  "ttft_ms" INTEGER,
  "cost_usd" REAL,
  "cache_status" TEXT,
  "cache_scope" TEXT,
  "cache_age_ms" INTEGER,
  "details" TEXT,
  "run_id" TEXT,
  "request_domain" TEXT,
  "source" TEXT,
  "ai_status" TEXT,
  "error_summary" TEXT,
  "book_id" TEXT,
  "session_id" TEXT,
  "chapter_number" INTEGER
);

CREATE INDEX IF NOT EXISTS "idx_request_log_timestamp" ON "request_log" ("timestamp" DESC);
CREATE INDEX IF NOT EXISTS "idx_request_log_provider_model" ON "request_log" ("provider", "model");
CREATE INDEX IF NOT EXISTS "idx_request_log_status" ON "request_log" ("status");
`,
  },
  {
    name: "0016_writing_resource.sql",
    legacyHashes: [],
    sql: `-- Migration: Unified writing resource table
-- Replaces file-based chapters/candidates/drafts with a single SQLite table.

CREATE TABLE IF NOT EXISTS "writing_resource" (
  "id" TEXT PRIMARY KEY,
  "book_id" TEXT NOT NULL,
  "type" TEXT NOT NULL CHECK ("type" IN ('chapter', 'candidate', 'draft')),
  "status" TEXT NOT NULL CHECK ("status" IN ('draft', 'candidate', 'accepted', 'rejected', 'archived')),
  "title" TEXT NOT NULL,
  "content" TEXT NOT NULL DEFAULT '',
  "chapter_number" INTEGER,
  "word_count" INTEGER NOT NULL DEFAULT 0,
  "parent_id" TEXT REFERENCES "writing_resource"("id"),
  "version" INTEGER NOT NULL DEFAULT 1,
  "source" TEXT,
  "metadata_json" TEXT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "accepted_at" INTEGER,
  "deleted_at" INTEGER
);

CREATE INDEX IF NOT EXISTS "idx_wr_book_type" ON "writing_resource" ("book_id", "type", "deleted_at");
CREATE INDEX IF NOT EXISTS "idx_wr_book_chapter" ON "writing_resource" ("book_id", "chapter_number")
  WHERE "type" = 'chapter' AND "status" = 'accepted' AND "deleted_at" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_wr_parent" ON "writing_resource" ("parent_id") WHERE "parent_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_wr_status" ON "writing_resource" ("book_id", "status", "deleted_at");
`,
  },
  {
    name: "0017_jingwei_priority_tier.sql",
    legacyHashes: [],
    sql: `-- Migration: Add priority_tier to story_jingwei_entry for context layering
ALTER TABLE "story_jingwei_entry" ADD COLUMN "priority_tier" TEXT DEFAULT 'auto';
`,
  },
  {
    name: "0018_agent_runtime_hardening.sql",
    legacyHashes: [],
    sql: `-- Migration: Agent runtime hardening
-- Adds turn checkpoint table for interrupt recovery and collapsed flag for segment compaction.

CREATE TABLE IF NOT EXISTS "turn_checkpoints" (
  "id" TEXT PRIMARY KEY,
  "session_id" TEXT NOT NULL,
  "turn_id" TEXT NOT NULL,
  "step" INTEGER NOT NULL DEFAULT 0,
  "completed_tool_results_json" TEXT NOT NULL DEFAULT '[]',
  "last_assistant_content" TEXT,
  "created_at" INTEGER NOT NULL,
  UNIQUE("session_id", "turn_id")
);

CREATE INDEX IF NOT EXISTS "idx_turn_checkpoints_session" ON "turn_checkpoints"("session_id");

ALTER TABLE "session_message" ADD COLUMN "collapsed" INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    name: "0019_jingwei_summary_md.sql",
    legacyHashes: [],
    sql: `-- Migration: Add summary_md to story_jingwei_entry for indexed Jingwei reading
ALTER TABLE "story_jingwei_entry" ADD COLUMN "summary_md" TEXT;
`,
  },
  {
    name: "0020_jingwei_layer.sql",
    legacyHashes: [],
    sql: `-- Migration: Add layer field to story_jingwei_entry for Canon/Dynamic/Reference separation
ALTER TABLE "story_jingwei_entry" ADD COLUMN "layer" TEXT NOT NULL DEFAULT 'dynamic';
`,
  },
  {
    name: "0021_jingwei_importance_l0.sql",
    legacyHashes: [],
    sql: `-- Migration: Add importance score + L0 one-line summary to story_jingwei_entry
-- importance: 0-100 数值评分，用于分级注入排序与逐条降级（默认 40，对应 auto 层）
-- summary_l0: 一句话摘要（L0），用于上下文预算紧张时的最简降级
ALTER TABLE "story_jingwei_entry" ADD COLUMN "importance" INTEGER NOT NULL DEFAULT 40;
ALTER TABLE "story_jingwei_entry" ADD COLUMN "summary_l0" TEXT;
`,
  },
  {
    name: "0022_jingwei_collaborative_fields.sql",
    legacyHashes: [],
    sql: `-- Migration: Add collaborative maintenance fields to story_jingwei_entry
-- source: who last modified (user/agent-write/auto-settle/system-init/ai-enrich)
-- revision_history: JSON array of recent revisions [{timestamp, source, changedFields, previousSnapshot?}]
-- conflict_status: none/pending/resolved — marks when agent and user edits disagree
-- conflict_detail: human-readable description of the conflict
ALTER TABLE "story_jingwei_entry" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'user';
ALTER TABLE "story_jingwei_entry" ADD COLUMN "revision_history" TEXT NOT NULL DEFAULT '[]';
ALTER TABLE "story_jingwei_entry" ADD COLUMN "conflict_status" TEXT NOT NULL DEFAULT 'none';
ALTER TABLE "story_jingwei_entry" ADD COLUMN "conflict_detail" TEXT;
`,
  },
  {
    name: "0023_normalize_jingwei_categories.sql",
    legacyHashes: [],
    sql: `-- Normalize legacy category values to unified category enum
UPDATE "story_jingwei_entry" SET "category" = 'world-model' WHERE "category" IN ('setting', 'worldview', 'special') AND "deleted_at" IS NULL;
UPDATE "story_jingwei_entry" SET "category" = 'characters' WHERE "category" = 'character' AND "deleted_at" IS NULL;
UPDATE "story_jingwei_entry" SET "category" = 'locations' WHERE "category" = 'geography' AND "deleted_at" IS NULL;
UPDATE "story_jingwei_entry" SET "category" = 'conflicts' WHERE "category" IN ('event', 'plot') AND "deleted_at" IS NULL;
UPDATE "story_jingwei_entry" SET "category" = 'factions' WHERE "category" = 'faction' AND "deleted_at" IS NULL;
UPDATE "story_jingwei_entry" SET "category" = 'props' WHERE "category" IN ('item', 'skill', 'currency') AND "deleted_at" IS NULL;
UPDATE "story_jingwei_entry" SET "category" = 'relationships' WHERE "category" = 'relationship' AND "deleted_at" IS NULL;
UPDATE "story_jingwei_entry" SET "category" = 'chapter-summaries' WHERE "category" = 'chapter-summary' AND "deleted_at" IS NULL;
`,
  },
  {
    name: "0024_jingwei_v2.sql",
    legacyHashes: [],
    sql: `-- Jingwei v2: simplify data model + add revision history + dependencies + custom categories

-- 1. Entry table: add status, version columns
ALTER TABLE story_jingwei_entry ADD COLUMN status TEXT DEFAULT 'confirmed';
ALTER TABLE story_jingwei_entry ADD COLUMN version INTEGER DEFAULT 1;

-- 2. Revision history table
CREATE TABLE IF NOT EXISTS jingwei_revision (
  id TEXT PRIMARY KEY,
  entry_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  content_md TEXT NOT NULL,
  category TEXT,
  layer TEXT,
  reason TEXT,
  changed_by TEXT DEFAULT 'user',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jingwei_revision_entry ON jingwei_revision(entry_id);

-- 3. Dependency table
CREATE TABLE IF NOT EXISTS jingwei_dependency (
  id TEXT PRIMARY KEY,
  source_entry_id TEXT NOT NULL,
  target_entry_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  relation_type TEXT DEFAULT 'references',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jingwei_dep_source ON jingwei_dependency(source_entry_id);
CREATE INDEX IF NOT EXISTS idx_jingwei_dep_target ON jingwei_dependency(target_entry_id);

-- 4. Custom category table
CREATE TABLE IF NOT EXISTS jingwei_custom_category (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  icon TEXT DEFAULT '📁',
  sort_order INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jingwei_custom_cat_book ON jingwei_custom_category(book_id);
`,
  },
  {
    name: "0025_rename_bible_to_jingwei.sql",
    legacyHashes: [],
    sql: `-- Rename legacy bible_* tables to jingwei_*
ALTER TABLE "bible_character" RENAME TO "jingwei_character";
ALTER TABLE "bible_event" RENAME TO "jingwei_event";
ALTER TABLE "bible_setting" RENAME TO "jingwei_setting";
ALTER TABLE "bible_chapter_summary" RENAME TO "jingwei_chapter_summary";
ALTER TABLE "bible_conflict" RENAME TO "jingwei_conflict";
ALTER TABLE "bible_world_model" RENAME TO "jingwei_world_model";
ALTER TABLE "bible_premise" RENAME TO "jingwei_premise";
ALTER TABLE "bible_character_arc" RENAME TO "jingwei_character_arc";

-- Rename bible_mode column in book table
ALTER TABLE "book" RENAME COLUMN "bible_mode" TO "jingwei_mode";
`,
  },
  {
    name: "0026_drop_legacy_jingwei_volume_summaries.sql",
    legacyHashes: [],
    sql: `-- Retire the abandoned recursive volume-summary table.
DROP TABLE IF EXISTS "jingwei_volume_summaries";
`,
  },
  {
    name: "0027_jingwei_authority_consolidation.sql",
    legacyHashes: [],
    sql: `-- Consolidate legacy Jingwei custom fields into the authoritative fields_json.
-- Only valid JSON objects are eligible, and existing authoritative values win.
UPDATE "story_jingwei_entry"
SET "fields_json" = "custom_fields_json"
WHERE ("fields_json" IS NULL OR "fields_json" = '' OR "fields_json" = '{}')
  AND "custom_fields_json" IS NOT NULL
  AND "custom_fields_json" <> ''
  AND "custom_fields_json" <> '{}'
  AND json_valid("custom_fields_json") = 1
  AND json_type("custom_fields_json") = 'object';

ALTER TABLE "jingwei_revision" ADD COLUMN "snapshot_json" TEXT;
`,
  },
  {
    name: "0028_jingwei_search_index.sql",
    legacyHashes: [],
    sql: `-- 0028: Jingwei bigram FTS5 search index.
--
-- 背景：FTS5 默认 unicode61 tokenizer 将整段中文视为单个 token，
-- 「韩立」「太清门」等查询 0 命中；trigram 有 3 字符下限，漏掉 2 字人名。
-- 本迁移建立持久 bigram 索引（内容按字滑窗切分为 bigram 后写入 FTS5），
-- 查询侧同样切分并以 phrase 匹配。索引内容由应用层 JS 维护
-- （engine/jingwei/search/fts-index.ts），本迁移只建表结构，不回填数据；
-- 首次检索时由 ensureBookFtsFresh 自愈重建。
--
-- jingwei_fts_doc：稳定 doc_id 映射（不依赖 story_jingwei_entry 的隐式
-- rowid，避免 VACUUM 重排），并记录 entry 的 updated_at 供一致性比对。

CREATE TABLE IF NOT EXISTS "jingwei_fts_doc" (
  "doc_id"          INTEGER PRIMARY KEY AUTOINCREMENT,
  "entry_id"        TEXT NOT NULL UNIQUE,
  "book_id"         TEXT NOT NULL,
  "indexed_at"      INTEGER NOT NULL,
  "entry_updated_at" INTEGER NOT NULL,
  "entry_status"    TEXT NOT NULL DEFAULT 'confirmed'
);

CREATE INDEX IF NOT EXISTS "jingwei_fts_doc_book_idx"
  ON "jingwei_fts_doc" ("book_id");

-- contentless FTS5：只保留倒排索引，不重复存储 gram 原文。
-- contentless_delete=1 允许按 rowid 单条删除（SQLite >= 3.47，Bun 内置 3.51+ 可用）。
CREATE VIRTUAL TABLE IF NOT EXISTS "jingwei_entry_fts" USING fts5(
  "title_g", "alias_g", "tag_g", "keyword_g", "summary_g", "content_g",
  content='',
  contentless_delete=1
);
`,
  },
  {
    name: "0029_chapter_audit_issue_lifecycle.sql",
    legacyHashes: [],
    sql: `-- T4b: 审计 issue 生命周期——明细/指纹/stale 三列。
--
-- 背景：chapter_audit_log 此前只存各类计数，审计 issue 明细（含
-- issue_id/evidence/severity/suggestion）随写章结果返回后即丢弃，
-- 作者无法回答「这条问题后来修了没」。本迁移补三列：
--   issues_json         完整 issue 明细（每条带稳定 issue_id）
--   content_fingerprint 审计时的正文指纹，用于改章 stale 判定
--   stale               正文变更后旧审计是否已过期（0/1）

ALTER TABLE "chapter_audit_log" ADD COLUMN "issues_json" TEXT;
ALTER TABLE "chapter_audit_log" ADD COLUMN "content_fingerprint" TEXT;
ALTER TABLE "chapter_audit_log" ADD COLUMN "stale" INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    name: "0030_jingwei_entry_identity.sql",
    legacyHashes: [],
    sql: `-- P0.5: entry_key + source_refs_json —— 经纬条目确定性身份与来源引用。
--
-- entry_key:       同一 book 内的人类可读稳定标识（category/normalized-title 格式）。
--                  不加唯一约束——允许重复，由上层业务按需去重。
-- source_refs_json: 结构化来源引用 [{chapterNumber, excerpt}]，只从已有可信数据复制，不伪造。

-- Step 1: 新增两列
ALTER TABLE "story_jingwei_entry" ADD COLUMN "entry_key" TEXT NOT NULL DEFAULT '';
ALTER TABLE "story_jingwei_entry" ADD COLUMN "source_refs_json" TEXT NOT NULL DEFAULT '[]';

-- Step 2: 普通索引（非唯一）
CREATE INDEX IF NOT EXISTS "story_jingwei_entry_book_entry_key_idx"
  ON "story_jingwei_entry" ("book_id", "entry_key");

-- Step 3: 确定性回填 entry_key
--
-- 优先级：
--   A) chapter-summary 类条目 → chapter-summaries/ch<N>
--   B) 普通条目 → category/normalized-title（lower+trim, 空格→-）
--   C) 兜底 → legacy:<id>

-- A: chapter-summary 条目 —— 从 fields_json 提取 chapterNumber
UPDATE "story_jingwei_entry"
SET "entry_key" = 'chapter-summaries/ch' || CAST(
  json_extract("fields_json", '$.chapterNumber') AS INTEGER
)
WHERE "entry_key" = ''
  AND "category" IN ('chapter-summary', 'chapter-summaries')
  AND json_valid("fields_json") = 1
  AND json_extract("fields_json", '$.chapterNumber') IS NOT NULL;

-- B: 普通条目 —— category/normalized-title
UPDATE "story_jingwei_entry"
SET "entry_key" = LOWER(REPLACE(TRIM("category"), ' ', '-'))
  || '/'
  || LOWER(REPLACE(REPLACE(REPLACE(TRIM("title"), ' ', '-'), '　', '-'), '/', '_'))
WHERE "entry_key" = ''
  AND TRIM("title") <> '';

-- C: 兜底 —— legacy:<id>
UPDATE "story_jingwei_entry"
SET "entry_key" = 'legacy:' || "id"
WHERE "entry_key" = '';

-- Step 4: 合并 aliases
--   将 fields_json.aliases 中的条目合并到 aliases_json，去重。
--   仅处理 fields_json 有效 JSON 且含 aliases 数组、aliases_json 也有效的行。
--   SQLite 没有原生数组去重，使用 CTE + json_each 展开后 DISTINCT 再聚合。
UPDATE "story_jingwei_entry"
SET "aliases_json" = (
  SELECT '[' || GROUP_CONCAT(DISTINCT val_item) || ']'
  FROM (
    SELECT json_quote(value) AS val_item
    FROM json_each("story_jingwei_entry"."aliases_json")
    WHERE json_valid("story_jingwei_entry"."aliases_json") = 1
      AND json_type("story_jingwei_entry"."aliases_json") = 'array'
    UNION
    SELECT json_quote(value) AS val_item
    FROM json_each(json_extract("story_jingwei_entry"."fields_json", '$.aliases'))
    WHERE json_valid("story_jingwei_entry"."fields_json") = 1
      AND json_type(json_extract("story_jingwei_entry"."fields_json", '$.aliases')) = 'array'
  )
)
WHERE json_valid("fields_json") = 1
  AND json_type(json_extract("fields_json", '$.aliases')) = 'array'
  AND json_array_length(json_extract("fields_json", '$.aliases')) > 0;

-- Step 5: 复制可信 source_refs
--   仅从 fields_json 中已有的 sourceRefs / source_refs 字段复制，不伪造。
--   只处理有效 JSON 数组、且至少有一个元素的行。

-- 5a: fields_json.sourceRefs (camelCase，book-dissect 写入的格式)
UPDATE "story_jingwei_entry"
SET "source_refs_json" = json_extract("fields_json", '$.sourceRefs')
WHERE "source_refs_json" = '[]'
  AND json_valid("fields_json") = 1
  AND json_type(json_extract("fields_json", '$.sourceRefs')) = 'array'
  AND json_array_length(json_extract("fields_json", '$.sourceRefs')) > 0;

-- 5b: fields_json.source_refs (snake_case 变体)
UPDATE "story_jingwei_entry"
SET "source_refs_json" = json_extract("fields_json", '$.source_refs')
WHERE "source_refs_json" = '[]'
  AND json_valid("fields_json") = 1
  AND json_type(json_extract("fields_json", '$.source_refs')) = 'array'
  AND json_array_length(json_extract("fields_json", '$.source_refs')) > 0;
`,
  },
  {
    name: "0031_chapter_state_delta.sql",
    legacyHashes: ["4c3d786c75aeace6f119a4027085640111ba9573a7ea64cea7a77c2dc39d702b","c66c3460cb9856dbf5fc13cc4125fe83c5c2fcec57c7c19dd73a87da76bf0804"],
    sql: `-- 0031_chapter_state_delta.sql
-- 书级 state_revision 与单次状态提交 ChapterStateDelta 记录表

ALTER TABLE "book" ADD COLUMN "state_revision" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS "chapter_state_delta" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "book_id" TEXT NOT NULL,
  "chapter_number" INTEGER NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "base_revision" INTEGER NOT NULL,
  "resulting_revision" INTEGER NOT NULL,
  "delta_json" TEXT NOT NULL,
  "created_at" INTEGER NOT NULL,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "idx_chapter_state_delta_book_chapter"
  ON "chapter_state_delta"("book_id", "chapter_number");

CREATE UNIQUE INDEX IF NOT EXISTS "idx_chapter_state_delta_book_fingerprint"
  ON "chapter_state_delta"("book_id", "fingerprint");
`,
  },
  {
    name: "0032_narrative_entity_model.sql",
    legacyHashes: ["00420ec6cdb2cbce24f5545208c2da4397a35dd5206054ced99d577f47d6d4e6","cef779db4b713d42cd19db5624de4d4b1774f444fabb4284e9a65d6e46b83311"],
    sql: `-- 0032 叙事实体模型：给关系图一个可靠的骨架
--
-- 病灶（2026-09-01 实测「这个世界修仙讲科学-e664adad」）：
--   narrative_fact 326 条里只有 36 条有 subject_entry_id（11%），
--   narrative_event 340 条里只有 39 条（11%）。
--   → 89% 的关系边只能靠字符串名匹配，于是「薛行之与方工」被当成一个实体，
--     jingwei_relations 0 条、story_jingwei_entry.parent_id 全空，图永远建不起来。
--
-- 学术依据：
--   · 事件中心知识图谱（Rospocher et al. 2016, J. Web Semantics）——事件是一等公民，
--     关系边从事件派生而非独立维护。
--   · Event Calculus（Kowalski & Sergot 1986）——用 fluent + initiates 流水回放世界状态，
--     而不是给每章存全量快照。
--   · bi-temporal（Zep/Graphiti, arXiv 2501.13956）——区分故事内有效期与系统记录期，
--     旧事实用失效标记而非删除。
--   · Foreshadow-Trigger-Payoff 三态（CFPG, arXiv 2601.07033）——两态 planted/paid_off
--     无法表达「触发条件已满足但没兑现」，也就抓不到没击发的契诃夫之枪。
--
-- 本迁移只建表，不动既有表；数据由迁移脚本回填，失败不影响老链路。

-- ─── 实体主表：一切引用的锚点 ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "narrative_entity" (
  "id"               TEXT PRIMARY KEY NOT NULL,
  "book_id"          TEXT NOT NULL,
  "canonical_name"   TEXT NOT NULL,
  -- character/location/faction/item/concept/power/organization/other
  "entity_type"      TEXT NOT NULL DEFAULT 'other',
  -- 别名数组：共指消解的依据（「薛行之」「薛道友」「他」都归一到同一 id）
  "aliases_json"     TEXT NOT NULL DEFAULT '[]',
  "attrs_json"       TEXT NOT NULL DEFAULT '{}',
  -- 关联的经纬条目（如果这个实体已有设定条目）
  "entry_id"         TEXT,
  "first_chapter"    INTEGER,
  "last_chapter"     INTEGER,
  -- active/dead/sealed/departed/unknown
  "lifecycle"        TEXT NOT NULL DEFAULT 'active',
  -- 归并来源：dissect/settlement/manual/inferred，便于回溯错误归并
  "source"           TEXT NOT NULL DEFAULT 'inferred',
  "confidence"       REAL NOT NULL DEFAULT 1.0,
  "created_at"       INTEGER NOT NULL,
  "updated_at"       INTEGER NOT NULL,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "idx_narrative_entity_book_name"
  ON "narrative_entity"("book_id", "canonical_name");
CREATE INDEX IF NOT EXISTS "idx_narrative_entity_book_type"
  ON "narrative_entity"("book_id", "entity_type");
CREATE INDEX IF NOT EXISTS "idx_narrative_entity_entry"
  ON "narrative_entity"("book_id", "entry_id");

-- 别名索引表：把 aliases_json 摊平，供 O(1) 名字 → entity_id 查找。
-- 有了它，抽取阶段才能可靠地把文本提及归到已有实体，而不是新建一个重复实体。
CREATE TABLE IF NOT EXISTS "narrative_entity_alias" (
  "book_id"    TEXT NOT NULL,
  "alias"      TEXT NOT NULL,
  "entity_id"  TEXT NOT NULL,
  "confidence" REAL NOT NULL DEFAULT 1.0,
  PRIMARY KEY ("book_id", "alias"),
  FOREIGN KEY ("entity_id") REFERENCES "narrative_entity"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "idx_narrative_entity_alias_entity"
  ON "narrative_entity_alias"("entity_id");

-- ─── 关系边：五元组（s, p, o, valid_from, valid_to），外键而非名字 ─────────
CREATE TABLE IF NOT EXISTS "narrative_relation" (
  "id"              TEXT PRIMARY KEY NOT NULL,
  "book_id"         TEXT NOT NULL,
  "subject_id"      TEXT NOT NULL,
  "predicate"       TEXT NOT NULL,
  "object_id"       TEXT NOT NULL,
  -- 语义分类：ally/enemy/kin/mentor/subordinate/located_in/owns/is_a/knows...
  "relation_kind"   TEXT NOT NULL DEFAULT 'related',
  "sentiment"       TEXT,
  -- valid time：故事内有效区间。valid_to NULL = 至今仍成立
  "valid_from"      INTEGER,
  "valid_to"        INTEGER,
  -- 这条边由哪个事件建立，可溯源
  "source_event_id" TEXT,
  "evidence_text"   TEXT,
  "confidence"      REAL NOT NULL DEFAULT 1.0,
  -- transaction time：系统记录/失效时刻（bi-temporal 的第二轴）
  "recorded_at"     INTEGER NOT NULL,
  "invalidated_at"  INTEGER,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE,
  FOREIGN KEY ("subject_id") REFERENCES "narrative_entity"("id") ON DELETE CASCADE,
  FOREIGN KEY ("object_id") REFERENCES "narrative_entity"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "idx_narrative_relation_subject"
  ON "narrative_relation"("book_id", "subject_id");
CREATE INDEX IF NOT EXISTS "idx_narrative_relation_object"
  ON "narrative_relation"("book_id", "object_id");
-- 时间旅行查询主索引：WHERE valid_from <= N AND (valid_to IS NULL OR valid_to > N)
CREATE INDEX IF NOT EXISTS "idx_narrative_relation_valid"
  ON "narrative_relation"("book_id", "valid_from", "valid_to");
CREATE UNIQUE INDEX IF NOT EXISTS "idx_narrative_relation_triple"
  ON "narrative_relation"("book_id", "subject_id", "predicate", "object_id", "valid_from");

-- ─── 事件参与者：事件 ↔ 实体多对多，取代复合主体字符串 ───────────────────
-- 「薛行之与方工联手」不该是一个实体，而是一个事件挂两个 participant。
CREATE TABLE IF NOT EXISTS "narrative_event_participant" (
  "book_id"   TEXT NOT NULL,
  "event_id"  TEXT NOT NULL,
  "entity_id" TEXT NOT NULL,
  -- agent/patient/instrument/witness/beneficiary
  "role"      TEXT NOT NULL DEFAULT 'agent',
  PRIMARY KEY ("event_id", "entity_id", "role"),
  FOREIGN KEY ("entity_id") REFERENCES "narrative_entity"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "idx_event_participant_entity"
  ON "narrative_event_participant"("book_id", "entity_id");
CREATE INDEX IF NOT EXISTS "idx_event_participant_event"
  ON "narrative_event_participant"("event_id");

-- ─── 状态变更流水：Event Calculus 的 initiates ───────────────────────────
-- 不存每章全量快照。第 N 章的世界 = 对每个 (entity, fluent) 取 chapter <= N 的最后一条。
CREATE TABLE IF NOT EXISTS "narrative_state_change" (
  "id"             TEXT PRIMARY KEY NOT NULL,
  "book_id"        TEXT NOT NULL,
  "entity_id"      TEXT NOT NULL,
  -- fluent：随时间变化的属性名（境界/存活/位置/持有物/身份/伤势）
  "fluent"         TEXT NOT NULL,
  "old_value"      TEXT,
  "new_value"      TEXT NOT NULL,
  "chapter_number" INTEGER NOT NULL,
  "event_id"       TEXT,
  "evidence_text"  TEXT,
  "confidence"     REAL NOT NULL DEFAULT 1.0,
  "recorded_at"    INTEGER NOT NULL,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE,
  FOREIGN KEY ("entity_id") REFERENCES "narrative_entity"("id") ON DELETE CASCADE
);

-- 回放查询主索引
CREATE INDEX IF NOT EXISTS "idx_state_change_replay"
  ON "narrative_state_change"("book_id", "entity_id", "fluent", "chapter_number");
CREATE INDEX IF NOT EXISTS "idx_state_change_chapter"
  ON "narrative_state_change"("book_id", "chapter_number");

-- ─── 知识断言：谁在第几章知道什么（知识边界） ────────────────────────────
-- 世界真相与「角色是否知情」必须分开存，否则写作时会让角色用上他还不知道的信息。
CREATE TABLE IF NOT EXISTS "narrative_knowledge" (
  "id"           TEXT PRIMARY KEY NOT NULL,
  "book_id"      TEXT NOT NULL,
  "knower_id"    TEXT NOT NULL,
  -- 指向 narrative_event.id / narrative_relation.id / narrative_state_change.id
  "fact_kind"    TEXT NOT NULL DEFAULT 'event',
  "fact_ref"     TEXT NOT NULL,
  "knows_from"   INTEGER NOT NULL,
  "knows_until"  INTEGER,
  -- knows/suspects/believes_falsely/unaware
  "certainty"    TEXT NOT NULL DEFAULT 'knows',
  "evidence_text" TEXT,
  "recorded_at"  INTEGER NOT NULL,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE,
  FOREIGN KEY ("knower_id") REFERENCES "narrative_entity"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "idx_narrative_knowledge_knower"
  ON "narrative_knowledge"("book_id", "knower_id", "knows_from");
CREATE INDEX IF NOT EXISTS "idx_narrative_knowledge_fact"
  ON "narrative_knowledge"("book_id", "fact_ref");

-- ─── 伏笔三态机：Foreshadow → Trigger → Payoff ──────────────────────────
-- 旧模型把状态写在 fields_json.status 里，实测出现整句话当状态值的脏数据，
-- 且 52 条里 16 条完全没有状态。这里用 CHECK 约束把状态收敛成枚举。
CREATE TABLE IF NOT EXISTS "narrative_foreshadow" (
  "id"               TEXT PRIMARY KEY NOT NULL,
  "book_id"          TEXT NOT NULL,
  "label"            TEXT NOT NULL,
  "entry_id"         TEXT,
  "setup_chapter"    INTEGER,
  "setup_event_id"   TEXT,
  -- trigger：触发条件已满足（枪已上膛且该响了），CFPG 的关键中间态
  "trigger_chapter"  INTEGER,
  "trigger_condition" TEXT,
  "payoff_chapter"   INTEGER,
  "payoff_event_id"  TEXT,
  "status"           TEXT NOT NULL DEFAULT 'planted',
  -- 期望兑现章：超过仍未 paid_off 则告警
  "deadline_chapter" INTEGER,
  "importance"       INTEGER NOT NULL DEFAULT 50,
  "evidence_text"    TEXT,
  "recorded_at"      INTEGER NOT NULL,
  "updated_at"       INTEGER NOT NULL,
  CHECK ("status" IN ('planted','reinforced','triggered','paying_off','paid_off','abandoned','contradicted')),
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "idx_narrative_foreshadow_status"
  ON "narrative_foreshadow"("book_id", "status", "setup_chapter");
CREATE INDEX IF NOT EXISTS "idx_narrative_foreshadow_deadline"
  ON "narrative_foreshadow"("book_id", "deadline_chapter");

-- ─── 叙事结构特征：StoryScope 304 特征的打分结果 ─────────────────────────
-- 依据 StoryScope（arXiv 2604.03136）：只用结构特征即可 93.2% 区分人写/AI 写，
-- 且对文风改写鲁棒（LAMP 去陈词后仅掉 1.6 分）。词频式 AI 味检测抓的是表层，
-- 被润色即失效；这张表存的是结构层指标。
CREATE TABLE IF NOT EXISTS "narrative_structure_score" (
  "id"             TEXT PRIMARY KEY NOT NULL,
  "book_id"        TEXT NOT NULL,
  -- 章节级为章号；全书级为 NULL
  "chapter_number" INTEGER,
  -- StoryScope 特征 id，如 EVT_CAU_002 / PLT_MOR_002
  "feature_id"     TEXT NOT NULL,
  "dimension"      TEXT NOT NULL,
  "value"          TEXT NOT NULL,
  -- 归一化到 0-1 便于聚合与画曲线
  "numeric_value"  REAL,
  -- 与网文理想区间的偏差（正=偏 AI 侧）。注意网文口味与「越像人类越好」不同向
  "deviation"      REAL,
  "model"          TEXT,
  "recorded_at"    INTEGER NOT NULL,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "idx_structure_score_unique"
  ON "narrative_structure_score"("book_id", "chapter_number", "feature_id");
CREATE INDEX IF NOT EXISTS "idx_structure_score_dimension"
  ON "narrative_structure_score"("book_id", "dimension");
`,
  },
  {
    name: "0033_chapter_mention.sql",
    legacyHashes: ["913e47fc60775156719246cc95ae0896d463404ef265eb77131e2d5b92f0799a","c8d23627333f8a7e004c17388becce4ef5f35cd1296141c2f056386a95ac1f94"],
    sql: `-- 0033 本章提及清单：共现图要「谁在这一章出现过」，与增量事件分列。
--
-- 增量抽取（settlement）只记状态变化，所以每章事件实体偏少。
-- 这张表存全量出场，供有向共现当标签序列；表空时回落到事件 subject/object。

CREATE TABLE IF NOT EXISTS "narrative_chapter_mention" (
  "book_id"         TEXT NOT NULL,
  "chapter_number"  INTEGER NOT NULL,
  "position"        INTEGER NOT NULL,
  "entity_name"     TEXT NOT NULL,
  "entry_id"        TEXT,
  -- dictionary / event / llm
  "source"          TEXT NOT NULL DEFAULT 'dictionary',
  PRIMARY KEY ("book_id", "chapter_number", "entity_name"),
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "idx_chapter_mention_book_chapter"
  ON "narrative_chapter_mention"("book_id", "chapter_number", "position");
CREATE INDEX IF NOT EXISTS "idx_chapter_mention_entry"
  ON "narrative_chapter_mention"("book_id", "entry_id");
`,
  },
  {
    name: "0034_event_caused_by.sql",
    legacyHashes: ["376120773e8bda26ba29444ac111f6aa8ea4083a61bfc9fe042f615252a1a5a8","7c3d7c748ce7ecf5f0b777c8c0cae7f353a342c21e338d7df0c6bc04fcbe8f47"],
    sql: `-- 0034 事件显式因果：前驱写在 narrative_event.caused_by_json。
--
-- narrative_event 由 ensureNarrativeMemorySchema 维护，不在编号迁移里建表。
-- 本文件只登记版本号；实际加列走 ensureNarrativeMemorySchema 的 ALTER，
-- 避免新库在建表前执行 ALTER 失败。

SELECT 1;
`,
  },
  {
    name: "0035_narrative_scene_storyline.sql",
    legacyHashes: ["7c4ffbe7e1d00a7dba5ffae7e9b90d025c0407d8a397c631832ca63cee13932d","df7619da2d9a660d400d3754c86ed15bf90a776b5dad8a613236b0f60ed2b0cb"],
    sql: `-- 0035 场景与剧情线：让叙事结构长出第二棵树。
--
-- 在此之前，本产品最小的「有身份」叙事单元是章（writing_resource 的一行，
-- 按 chapter_number 平铺）。章以下没有任何东西有 id，于是：
--   · 剧情线横跨二十章时选不中、看不了完整弧；
--   · 调整叙事顺序在数据层没有表示，只能改正文；
--   · 伏笔只能记章号，挂不到具体场景；
--   · 节拍预算只能做到章粒度——而产品自己的写作方法论
--     （writing-skills 的 playwright 细纲模板）是按场景列 Beat Sheet 的。
--     方法论要求场景是一等公民，数据结构里却没有对应物。
--
-- 两棵正交树的关键不是「有两棵树」，而是同一个场景同时挂在两棵树上：
--   承载树  卷 → 章 → 场景     （在哪讲）
--   因果树  剧情线 → 场景       （为什么发生）
-- 这要求场景本身有身份，因此这里给它建表。
--
-- 卷刻意不建表：VolumeEntry 已有 id 与 chapterRange，权威源是经纬 outline 条目的
-- fields_json.volumes；章节归属可由区间推导，按「能派生的状态不存储」不再落一列
-- volume_id，也不另立第二个权威源。
--
-- 建表同时也写进 ensureNarrativeMemorySchema：未跑编号迁移的库（测试夹具走
-- createStorageDatabase 直建）同样需要这些表。

CREATE TABLE IF NOT EXISTS "narrative_storyline" (
  "id"          TEXT PRIMARY KEY NOT NULL,
  "book_id"     TEXT NOT NULL,
  "name"        TEXT NOT NULL,
  -- main/sub/romance/faction/mystery/character-arc/other
  "kind"        TEXT NOT NULL DEFAULT 'other',
  -- 剧情线自身的生命周期，与审核门 status 正交：
  -- planned/active/paused/resolved/abandoned
  "lifecycle"   TEXT NOT NULL DEFAULT 'active',
  "goal"        TEXT NOT NULL DEFAULT '',
  -- 关联的经纬条目（作者若已建 plot 分类条目，设定正文仍以经纬为权威）
  "entry_id"    TEXT,
  -- canon/dynamic：机器抽取一律 dynamic，作者确认后才可升 canon
  "layer"       TEXT NOT NULL DEFAULT 'dynamic',
  -- 审核门：needs-review/confirmed/rejected
  "status"      TEXT NOT NULL DEFAULT 'needs-review',
  -- dissect/settlement/workflow/manual/inferred
  "source"      TEXT NOT NULL DEFAULT 'inferred',
  "confidence"  REAL NOT NULL DEFAULT 1.0,
  "created_at"  INTEGER NOT NULL,
  "updated_at"  INTEGER NOT NULL,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "idx_narrative_storyline_book"
  ON "narrative_storyline" ("book_id", "lifecycle");

CREATE TABLE IF NOT EXISTS "narrative_scene" (
  "id"                  TEXT PRIMARY KEY NOT NULL,
  "book_id"             TEXT NOT NULL,
  -- 承载树的父：章。章在 writing_resource 里以 chapter_number 为键，
  -- 这里同样按章号引用，避免绑定到某一版正文行（改写会换 id）。
  "chapter_number"      INTEGER NOT NULL,
  -- 章内次序，从 1 起。调整叙事顺序就是改这一列，不必动正文。
  "ordinal"             INTEGER NOT NULL,
  "title"               TEXT NOT NULL DEFAULT '',
  "summary"             TEXT NOT NULL DEFAULT '',
  -- 场景在故事推进中承担什么：
  -- advance/reveal/plant/payoff/relationship/transition/setup/climax/other
  "function"            TEXT NOT NULL DEFAULT 'advance',
  -- 视角人物与发生地，指向 narrative_entity（可空：尚未归并出实体时留空）
  "pov_entity_id"       TEXT,
  "location_entity_id"  TEXT,
  "word_count"          INTEGER NOT NULL DEFAULT 0,
  "layer"               TEXT NOT NULL DEFAULT 'dynamic',
  "status"              TEXT NOT NULL DEFAULT 'needs-review',
  "source"              TEXT NOT NULL DEFAULT 'inferred',
  "confidence"          REAL NOT NULL DEFAULT 1.0,
  "created_at"          INTEGER NOT NULL,
  "updated_at"          INTEGER NOT NULL,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

-- 承载树的主查询：按书取某章的场景，按章内次序排。
CREATE INDEX IF NOT EXISTS "idx_narrative_scene_chapter"
  ON "narrative_scene" ("book_id", "chapter_number", "ordinal");
CREATE INDEX IF NOT EXISTS "idx_narrative_scene_pov"
  ON "narrative_scene" ("pov_entity_id");

-- 正交挂载。刻意做成多对多而不是在 scene 上放一列 storyline_id：
-- 一个场景同时推进主线和感情线是常态，强行一对一会立刻失真。
-- role=primary 决定它在因果树里默认挂在哪条线下，supporting 是次要服务。
CREATE TABLE IF NOT EXISTS "narrative_scene_storyline" (
  "scene_id"      TEXT NOT NULL,
  "storyline_id"  TEXT NOT NULL,
  -- primary/supporting
  "role"          TEXT NOT NULL DEFAULT 'primary',
  "created_at"    INTEGER NOT NULL,
  PRIMARY KEY ("scene_id", "storyline_id"),
  FOREIGN KEY ("scene_id") REFERENCES "narrative_scene"("id") ON DELETE CASCADE,
  FOREIGN KEY ("storyline_id") REFERENCES "narrative_storyline"("id") ON DELETE CASCADE
);

-- 因果树的主查询：按剧情线取场景。
CREATE INDEX IF NOT EXISTS "idx_narrative_scene_storyline_line"
  ON "narrative_scene_storyline" ("storyline_id", "role");
`,
  },
  {
    name: "0036_narrative_scene_spec_alignment.sql",
    legacyHashes: ["13f4d8c0ad73a0fea24f0b240c125b2496629b035795209727568251cffd75c3","8699ebeda90313d1bd6a3ecabfa222b90ee7fa77378f778a5def83e463182ed8"],
    sql: `-- 0036 对齐 SceneSpec 与 narrative_scene：为场景补齐写前蓝图的六项字段与节拍预算。
--
-- 写前蓝图（SceneSpec）产出角色、冲突、氛围、结局、伏笔进出等核心指标，
-- 此前在持久层无处安放。本迁移为 narrative_scene 补齐对应列，
-- 让写前规划成果能够无损沉淀为持久化场景。

ALTER TABLE "narrative_scene" ADD COLUMN "conflict" TEXT NOT NULL DEFAULT '';
ALTER TABLE "narrative_scene" ADD COLUMN "mood" TEXT NOT NULL DEFAULT '';
ALTER TABLE "narrative_scene" ADD COLUMN "outcome" TEXT NOT NULL DEFAULT '';
ALTER TABLE "narrative_scene" ADD COLUMN "characters_json" TEXT NOT NULL DEFAULT '[]';
ALTER TABLE "narrative_scene" ADD COLUMN "hooks_used_json" TEXT NOT NULL DEFAULT '[]';
ALTER TABLE "narrative_scene" ADD COLUMN "hooks_planted_json" TEXT NOT NULL DEFAULT '[]';
ALTER TABLE "narrative_scene" ADD COLUMN "beat_budget_json" TEXT;
`,
  },
  {
    name: "0037_workflow_runs.sql",
    legacyHashes: [],
    sql: `-- 0037 创作工作流运行：产品持有的工序状态机。
--
-- 叙述者仍是唯一执行者；它在每道工序能用什么工具、必须交什么产物、何时被拦，
-- 由这里的运行状态决定。状态迁移只在后端发生，模型只能提交候选、报告阻塞。
--
-- 一个叙述者同时只允许一个进行中的运行（部分唯一索引）。
-- revision 做乐观并发：前端审批与模型提交会并发打同一个运行，错配即拒绝。

CREATE TABLE IF NOT EXISTS "workflow_runs" (
  "id"                   TEXT PRIMARY KEY NOT NULL,
  "book_id"              TEXT NOT NULL,
  "chapter_number"       INTEGER NOT NULL,
  "recipe_id"            TEXT NOT NULL,
  -- 启动时冻结整份配方，之后作者改配方不影响进行中的运行
  "recipe_snapshot_json" TEXT NOT NULL,
  "narrator_id"          TEXT NOT NULL,
  -- running | awaiting_approval | blocked | done | cancelled
  "status"               TEXT NOT NULL,
  "current_step_id"      TEXT,
  "revision"             INTEGER NOT NULL DEFAULT 0,
  "created_at"           INTEGER NOT NULL,
  "updated_at"           INTEGER NOT NULL,
  "finished_at"          INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS "idx_workflow_runs_active_narrator"
  ON "workflow_runs" ("narrator_id")
  WHERE "status" IN ('running', 'awaiting_approval', 'blocked');

CREATE INDEX IF NOT EXISTS "idx_workflow_runs_book"
  ON "workflow_runs" ("book_id", "created_at");

CREATE TABLE IF NOT EXISTS "workflow_run_steps" (
  "id"                TEXT PRIMARY KEY NOT NULL,
  "run_id"            TEXT NOT NULL,
  "step_id"           TEXT NOT NULL,
  "ordinal"           INTEGER NOT NULL,
  -- pending | running | awaiting_approval | done | skipped | failed
  "status"            TEXT NOT NULL,
  "attempt"           INTEGER NOT NULL DEFAULT 0,
  "max_attempts"      INTEGER NOT NULL,
  -- narrator | subagent | domain-tool | manual-gate
  "executor_kind"     TEXT NOT NULL,
  "agent_id"          TEXT,
  "subagent_ids_json" TEXT NOT NULL DEFAULT '[]',
  "started_at"        INTEGER,
  "finished_at"       INTEGER,
  "failure_reason"    TEXT,
  -- 最近一次打回意见或阻塞说明（三段式 explanation），进入下一次工序简报
  "explanation_json"  TEXT,
  FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "idx_workflow_run_steps_run_step"
  ON "workflow_run_steps" ("run_id", "step_id");

-- 模型产物先落这里，永不直写权威源；批准后才按 kind 提交进既有权威源。
CREATE TABLE IF NOT EXISTS "workflow_run_candidates" (
  "id"                      TEXT PRIMARY KEY NOT NULL,
  "run_id"                  TEXT NOT NULL,
  "step_id"                 TEXT NOT NULL,
  -- scene-spec | prose | audit | other
  "kind"                    TEXT NOT NULL,
  "payload_json"            TEXT NOT NULL,
  "submitted_at"            INTEGER NOT NULL,
  "validation_json"         TEXT,
  -- pending | approved | rejected
  "decision"                TEXT NOT NULL DEFAULT 'pending',
  "decided_at"              INTEGER,
  "reviewer_note"           TEXT,
  "reviewer_selection_json" TEXT,
  "committed_ref"           TEXT,
  FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "idx_workflow_run_candidates_step"
  ON "workflow_run_candidates" ("run_id", "step_id", "submitted_at");

-- 只追加；前端增量拉取与断线恢复依据。
CREATE TABLE IF NOT EXISTS "workflow_run_events" (
  "id"           TEXT PRIMARY KEY NOT NULL,
  "run_id"       TEXT NOT NULL,
  "seq"          INTEGER NOT NULL,
  "at"           INTEGER NOT NULL,
  "type"         TEXT NOT NULL,
  "payload_json" TEXT NOT NULL,
  FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "idx_workflow_run_events_seq"
  ON "workflow_run_events" ("run_id", "seq");
`,
  },
  {
    name: "0038_workflow_run_step_outcome.sql",
    legacyHashes: [],
    sql: `-- 0038 工作流按图推进：记录每道工序提交时给出的结果。
--
-- 工序可声明提交结果（如审查的「通过 / 不通过」），出线按结果分支；
-- 分支、汇合与运行级状态都由各工序的状态与结果派生，因此结果必须随工序落库。
-- 工序状态新增 bypassed：所在分支没被选中、不会执行（与执行路径上被跳过的 skipped 区分）。

ALTER TABLE "workflow_run_steps" ADD COLUMN "outcome" TEXT;
`,
  },
  {
    name: "0039_drop_narrative_foreshadow.sql",
    legacyHashes: ["45ff7612765e140edc8e214ed6ce0375a0e84f04194957b77c5ed918194c06b8","69645a76f8c769db284a0577b2793b5b151dc6d3d1f2551717d487998cfdbaab"],
    sql: `-- 0039 伏笔回到单一权威源：删掉 0032 建的 narrative_foreshadow。
--
-- 伏笔的唯一权威源是经纬 foreshadowing 条目（状态存 fields_json）。这张表是按事件主语
-- 另存的第二份伏笔状态：行全部由章后结算从 narrative_event 的 hook_* 事件投影而来
-- （含未经作者审核的事件），或由回填脚本从经纬条目复制，没有任何只存在于这里的作者数据。
-- 现在伏笔阶段在读取时由「经纬条目 + 关联的已应用 hook 事件」派生（foreshadow-states），
-- 不再存储。
DROP INDEX IF EXISTS "idx_narrative_foreshadow_status";
DROP INDEX IF EXISTS "idx_narrative_foreshadow_deadline";
DROP TABLE IF EXISTS "narrative_foreshadow";
`,
  },
  {
    name: "0040_narrative_scene_gaps.sql",
    legacyHashes: [],
    sql: `-- 0040 场景留白落盘：narrative_scene 增加 gaps_json。
--
-- 规划留白（动机 / 细节 / 节奏缺口 + 作者或导演的真实答案）此前只活在 scene.spec 的一次性结果里，
-- 作者无处修改，叙述者下次也读不到。本迁移给场景补一列 JSON 数组，旧行默认空数组。

ALTER TABLE "narrative_scene" ADD COLUMN "gaps_json" TEXT NOT NULL DEFAULT '[]';
`,
  },
  {
    name: "0041_narrative_consistency_ignore.sql",
    legacyHashes: [],
    sql: `-- 0041 叙事体检「忽略此条」持久化：只记作者的裁决，不存检测结果。
--
-- 检测结果每次现算、不落盘（诊断结果不持久化）；作者把某条标为忽略后，
-- 刷新与重新结算都不该再冒出来，撤销忽略后恢复。裁决键 = 检测类型 + 实体 id + 章号 + 记忆事实 id，
-- 缺项写空串 / 0，保证主键可比较。

CREATE TABLE IF NOT EXISTS "narrative_consistency_ignore" (
  "book_id"        TEXT NOT NULL,
  "kind"           TEXT NOT NULL,
  "entity_id"      TEXT NOT NULL DEFAULT '',
  "chapter_number" INTEGER NOT NULL DEFAULT 0,
  "fact_id"        TEXT NOT NULL DEFAULT '',
  "created_at"     INTEGER NOT NULL,
  PRIMARY KEY ("book_id", "kind", "entity_id", "chapter_number", "fact_id"),
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);
`,
  },
  {
    name: "0042_narrative_arc_summary.sql",
    legacyHashes: [],
    sql: `-- 0042 层级前情落盘：卷摘要与全书梗概（模型据章摘要归纳的派生记录）。
--
-- 此前卷摘要 / 全书梗概在召回时由章摘要首句机械拼接，不落库；长篇里早期各卷只剩标题。
-- 本表存模型生成的版本，供召回优先使用；缺失或过期时召回退回机械派生。
-- 每行记来源章号与输入指纹（来源章摘要的哈希），章摘要变了就能判定过期，过期判定在读取时现算。
-- 机器产物默认 needs-review，作者确认后为 confirmed；召回可用待确认的版本，但要标注。

CREATE TABLE IF NOT EXISTS "narrative_arc_summary" (
  "id"                   TEXT PRIMARY KEY NOT NULL,
  "book_id"              TEXT NOT NULL,
  "kind"                 TEXT NOT NULL,
  "segment_id"           TEXT NOT NULL,
  "segment_title"        TEXT NOT NULL DEFAULT '',
  "chapter_from"         INTEGER NOT NULL,
  "chapter_to"           INTEGER NOT NULL,
  "source_chapters_json" TEXT NOT NULL DEFAULT '[]',
  "input_fingerprint"    TEXT NOT NULL,
  "content_json"         TEXT NOT NULL DEFAULT '{}',
  "status"               TEXT NOT NULL DEFAULT 'needs-review',
  "model"                TEXT,
  "generated_at"         INTEGER NOT NULL,
  "confirmed_at"         INTEGER,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "idx_narrative_arc_summary_segment"
  ON "narrative_arc_summary"("book_id", "kind", "segment_id");
`,
  },
  {
    name: "0043_narrative_story_time_anchor.sql",
    legacyHashes: [],
    sql: `-- 0043 故事时间锚：结算从正文抽出的故事内时间说法（第几日 / 季节 / 年份 / 「三天后」/「三日后决战」/ 年龄）。
--
-- 只存抽取原件（说法、原文证据、归一后的偏移或日历、置信度），不存推算结果：
-- 故事时间轴按章累积现算（相对锚按上一锚推算，推算链随结果返回），改写前面的章后自动跟着变。
-- 时间矛盾（倒流、同一人同日两地、年龄对不上）同样现算，只作待确认告警，不自动改。
-- 按章整批替换：同一章重新结算时先删后写。

CREATE TABLE IF NOT EXISTS "narrative_story_time_anchor" (
  "id"             TEXT PRIMARY KEY NOT NULL,
  "book_id"        TEXT NOT NULL,
  "chapter_number" INTEGER NOT NULL,
  "ordinal"        INTEGER NOT NULL,
  "kind"           TEXT NOT NULL,
  "expression"     TEXT NOT NULL,
  "evidence_text"  TEXT NOT NULL,
  "anchor_json"    TEXT NOT NULL DEFAULT '{}',
  "confidence"     REAL NOT NULL DEFAULT 0.7,
  "created_at"     INTEGER NOT NULL,
  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "idx_narrative_story_time_anchor_chapter"
  ON "narrative_story_time_anchor"("book_id", "chapter_number", "ordinal");
`,
  },
  {
    name: "0044_media_jobs_and_workflow_claims.sql",
    legacyHashes: ["05d3e04319255c7911cc2720033e2efdbd04aa4589092cbd4c2e8cb08e204c92","3fdd646c1b3398f5ab2d4c76ec51b05557bf819510e448051e65056a0f18d6bb"],
    sql: `-- 0044 统一媒体生成任务与工作流 Runner 并发认领表（Slice 2A / 2B）。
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
`,
  },
  {
    name: "0045_narrative_event_tier_and_author_rejection.sql",
    legacyHashes: ["5e659b89a3b0b3080e9fd9d1d2ad6ecfb6a6d93623c6a3eac7fcbd27236835e5","bddc3e24257bf4c41699f62e892a3d2a767bfc9ef7421248a01088ddbe1500fc"],
    sql: `-- 0045 事件分档与作者否决记忆。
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
`,
  },
  {
    name: "0046_media_jobs_rebuild_drop_legacy_book_fk.sql",
    legacyHashes: [],
    sql: `-- 0046 修复早期 0044 遗留的 media_jobs 坏外键（数据无损重建）。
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
`,
  },
];
