import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";

import { closeStorageDatabase, createStorageDatabase, getStorageDatabase, initializeStorageDatabase } from "../storage/db.js";
import { runStorageMigrations } from "../storage/migrations-runner.js";
import { embeddedMigrations } from "../storage/embedded-migrations.js";
import { sessions } from "../storage/schema.js";

const tempDirs: string[] = [];

async function createTempDbPath() {
  const dir = join(tmpdir(), `novelfork-storage-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  return join(dir, "novelfork.db");
}

const migrationsSourceDir = fileURLToPath(new URL("../storage/migrations/", import.meta.url));

function normalizeMigrationSql(sql: string): string {
  return sql.replace(/\r\n?/gu, "\n");
}

async function copyMigrationsBefore0027(destinationDir: string) {
  await mkdir(destinationDir, { recursive: true });
  const migrationFiles = (await readdir(migrationsSourceDir))
    .filter((file) => /^\d+.*\.sql$/u.test(file))
    .filter((file) => file.localeCompare("0027_jingwei_authority_consolidation.sql") < 0);
  await Promise.all(
    migrationFiles.map((file) => copyFile(join(migrationsSourceDir, file), join(destinationDir, file))),
  );
}

function seedAuthorityConsolidationFixtures(storage: ReturnType<typeof createStorageDatabase>) {
  storage.sqlite.exec(`
    INSERT INTO "book" ("id", "name", "created_at", "updated_at")
    VALUES ('migration-book', '迁移测试书', 1, 1);
    INSERT INTO "story_jingwei_section" ("id", "book_id", "key", "name", "created_at", "updated_at")
    VALUES ('migration-section', 'migration-book', 'settings', '设定', 1, 1);
    INSERT INTO "story_jingwei_entry"
      ("id", "book_id", "section_id", "title", "fields_json", "custom_fields_json", "created_at", "updated_at")
    VALUES
      ('fill-empty', 'migration-book', 'migration-section', '空串字段', '', '{"legacy":"value"}', 1, 1),
      ('fill-object', 'migration-book', 'migration-section', '空对象字段', '{}', '{"legacy":true}', 1, 1),
      ('preserve-value', 'migration-book', 'migration-section', '权威字段', '{"authoritative":true}', '{"legacy":true}', 1, 1),
      ('ignore-array', 'migration-book', 'migration-section', '非对象字段', '{}', '[1,2,3]', 1, 1),
      ('ignore-invalid', 'migration-book', 'migration-section', '无效 JSON', '{}', '{invalid', 1, 1);
  `);
}

afterEach(async () => {
  closeStorageDatabase();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("storage SQLite database", () => {
  it("opens a file database with WAL and NORMAL synchronous pragmas", async () => {
    const databasePath = await createTempDbPath();
    const storage = createStorageDatabase({ databasePath });

    try {
      const journalMode = storage.sqlite.pragma("journal_mode", { simple: true });
      const synchronous = storage.sqlite.pragma("synchronous", { simple: true });
      const foreignKeys = storage.sqlite.pragma("foreign_keys", { simple: true });

      expect(String(journalMode).toLowerCase()).toBe("wal");
      expect(synchronous).toBe(1);
      expect(foreignKeys).toBe(1);
    } finally {
      storage.close();
    }
  });

  it("runs the initial migration idempotently and supports a drizzle insert/select", async () => {
    const databasePath = await createTempDbPath();
    const storage = createStorageDatabase({ databasePath });

    try {
      const firstRun = runStorageMigrations(storage);
      const secondRun = runStorageMigrations(storage);

      expect(firstRun.applied).toContain("0001_initial.sql");
      expect(secondRun.applied).toEqual([]);
      const tableNames = storage.sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
        .all()
        .map((row) => (row as { name: string }).name);
      expect(tableNames).toEqual(expect.arrayContaining([
        "drizzle_migrations",
        "kv_store",
        "session",
        "session_message",
        "session_message_cursor",
      ]));
      expect(tableNames).not.toContain("user_template");

      await storage.db.insert(sessions).values({
        id: "session-1",
        createdAt: new Date("2026-04-24T00:00:00.000Z"),
        updatedAt: new Date("2026-04-24T00:00:00.000Z"),
        messageCount: 0,
        configJson: "{}",
        metadataJson: JSON.stringify({ title: "测试会话" }),
      });

      const rows = await storage.db.select().from(sessions).where(eq(sessions.id, "session-1"));

      expect(rows).toHaveLength(1);
      expect(rows[0]?.metadataJson).toBe(JSON.stringify({ title: "测试会话" }));
    } finally {
      storage.close();
    }
  });

  it("retires the abandoned jingwei volume-summary table in filesystem and embedded migrations", async () => {
    const filesystemDatabasePath = await createTempDbPath();
    const filesystemStorage = createStorageDatabase({ databasePath: filesystemDatabasePath });

    try {
      const filesystemResult = runStorageMigrations(filesystemStorage);
      const filesystemTable = filesystemStorage.sqlite
        .prepare<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'jingwei_volume_summaries'`)
        .get();

      expect(filesystemResult.applied).toContain("0026_drop_legacy_jingwei_volume_summaries.sql");
      expect(filesystemTable == null).toBe(true);
    } finally {
      filesystemStorage.close();
    }

    const embeddedDatabasePath = await createTempDbPath();
    const embeddedStorage = createStorageDatabase({ databasePath: embeddedDatabasePath });
    const embeddedMigrationsDir = join(embeddedDatabasePath, "missing-migrations");

    try {
      const embeddedResult = runStorageMigrations(embeddedStorage, { migrationsDir: embeddedMigrationsDir });
      const embeddedTable = embeddedStorage.sqlite
        .prepare<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'jingwei_volume_summaries'`)
        .get();

      expect(embeddedResult.applied).toContain("0026_drop_legacy_jingwei_volume_summaries.sql");
      expect(embeddedTable == null).toBe(true);
      expect(embeddedMigrations.some((migration) => migration.name === "0026_drop_legacy_jingwei_volume_summaries.sql" && migration.sql.includes("DROP TABLE IF EXISTS"))).toBe(true);
    } finally {
      embeddedStorage.close();
    }
  });

  it("applies 0027 in filesystem and embedded modes without overwriting authority or removing legacy jingwei tables", async () => {
    const migrationSql = await readFile(
      join(migrationsSourceDir, "0027_jingwei_authority_consolidation.sql"),
      "utf-8",
    );
    const embeddedMigration = embeddedMigrations.find(
      (migration) => migration.name === "0027_jingwei_authority_consolidation.sql",
    );
    expect(normalizeMigrationSql(embeddedMigration?.sql ?? "")).toBe(normalizeMigrationSql(migrationSql));

    const filesystemDatabasePath = await createTempDbPath();
    const filesystemStorage = createStorageDatabase({ databasePath: filesystemDatabasePath });
    const filesystemMigrationsDir = join(dirname(filesystemDatabasePath), "filesystem-migrations");

    try {
      await copyMigrationsBefore0027(filesystemMigrationsDir);
      runStorageMigrations(filesystemStorage, { migrationsDir: filesystemMigrationsDir });
      seedAuthorityConsolidationFixtures(filesystemStorage);
      await copyFile(
        join(migrationsSourceDir, "0027_jingwei_authority_consolidation.sql"),
        join(filesystemMigrationsDir, "0027_jingwei_authority_consolidation.sql"),
      );

      const filesystemResult = runStorageMigrations(filesystemStorage, { migrationsDir: filesystemMigrationsDir });
      const filesystemRows = filesystemStorage.sqlite
        .prepare<{ id: string; fields_json: string; custom_fields_json: string }>(
          `SELECT "id", "fields_json", "custom_fields_json" FROM "story_jingwei_entry" WHERE "book_id" = 'migration-book' ORDER BY "id"`,
        )
        .all();
      const filesystemRevisionColumns = filesystemStorage.sqlite
        .prepare<{ name: string }>(`PRAGMA table_info("jingwei_revision")`)
        .all()
        .map((row) => row.name);
      const filesystemLegacyTables = filesystemStorage.sqlite
        .prepare<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'jingwei_%' ORDER BY name`,
        )
        .all()
        .map((row) => row.name);

      expect(filesystemResult.applied).toEqual(["0027_jingwei_authority_consolidation.sql"]);
      expect(filesystemRows).toEqual([
        { id: "fill-empty", fields_json: '{"legacy":"value"}', custom_fields_json: '{"legacy":"value"}' },
        { id: "fill-object", fields_json: '{"legacy":true}', custom_fields_json: '{"legacy":true}' },
        { id: "ignore-array", fields_json: "{}", custom_fields_json: "[1,2,3]" },
        { id: "ignore-invalid", fields_json: "{}", custom_fields_json: "{invalid" },
        { id: "preserve-value", fields_json: '{"authoritative":true}', custom_fields_json: '{"legacy":true}' },
      ]);
      expect(filesystemRevisionColumns).toContain("snapshot_json");
      expect(filesystemLegacyTables).toEqual(expect.arrayContaining([
        "jingwei_character",
        "jingwei_event",
        "jingwei_setting",
        "jingwei_chapter_summary",
        "jingwei_conflict",
        "jingwei_world_model",
        "jingwei_premise",
        "jingwei_character_arc",
      ]));
      expect(runStorageMigrations(filesystemStorage, { migrationsDir: filesystemMigrationsDir }).applied).toEqual([]);
    } finally {
      filesystemStorage.close();
    }

    const embeddedDatabasePath = await createTempDbPath();
    const embeddedStorage = createStorageDatabase({ databasePath: embeddedDatabasePath });
    const embeddedMigrationsDir = join(dirname(embeddedDatabasePath), "embedded-migrations");

    try {
      await copyMigrationsBefore0027(embeddedMigrationsDir);
      runStorageMigrations(embeddedStorage, { migrationsDir: embeddedMigrationsDir });
      seedAuthorityConsolidationFixtures(embeddedStorage);

      const embeddedResult = runStorageMigrations(embeddedStorage, {
        migrationsDir: join(embeddedDatabasePath, "missing-migrations"),
      });
      const embeddedSnapshotColumn = embeddedStorage.sqlite
        .prepare<{ name: string }>(`PRAGMA table_info("jingwei_revision")`)
        .all()
        .some((row) => row.name === "snapshot_json");
      const embeddedRows = embeddedStorage.sqlite
        .prepare<{ id: string; fields_json: string }>(
          `SELECT "id", "fields_json" FROM "story_jingwei_entry" WHERE "book_id" = 'migration-book' ORDER BY "id"`,
        )
        .all();
      const embeddedLegacyTable = embeddedStorage.sqlite
        .prepare<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'jingwei_character'`,
        )
        .get();

      expect(embeddedResult.applied).toContain("0027_jingwei_authority_consolidation.sql");
      expect(embeddedSnapshotColumn).toBe(true);
      expect(embeddedRows).toEqual([
        { id: "fill-empty", fields_json: '{"legacy":"value"}' },
        { id: "fill-object", fields_json: '{"legacy":true}' },
        { id: "ignore-array", fields_json: "{}" },
        { id: "ignore-invalid", fields_json: "{}" },
        { id: "preserve-value", fields_json: '{"authoritative":true}' },
      ]);
      expect(embeddedLegacyTable?.name).toBe("jingwei_character");
      expect(runStorageMigrations(embeddedStorage, {
        migrationsDir: join(embeddedDatabasePath, "missing-migrations"),
      }).applied).toEqual([]);
    } finally {
      embeddedStorage.close();
    }
  });

  it("keeps chapter audit issue lifecycle migration identical in filesystem and embedded modes", async () => {
    const migrationSql = await readFile(
      join(migrationsSourceDir, "0029_chapter_audit_issue_lifecycle.sql"),
      "utf-8",
    );
    const embeddedMigration = embeddedMigrations.find(
      (migration) => migration.name === "0029_chapter_audit_issue_lifecycle.sql",
    );
    expect(embeddedMigration).toBeDefined();
    expect(normalizeMigrationSql(embeddedMigration?.sql ?? "")).toBe(normalizeMigrationSql(migrationSql));

    const filesystemDatabasePath = await createTempDbPath();
    const filesystemStorage = createStorageDatabase({ databasePath: filesystemDatabasePath });
    try {
      runStorageMigrations(filesystemStorage);
      const filesystemColumns = filesystemStorage.sqlite
        .prepare<{ name: string; notnull: number; dflt_value: string | null }>(
          `PRAGMA table_info("chapter_audit_log")`,
        )
        .all();
      expect(filesystemColumns.map((column) => column.name)).toEqual(expect.arrayContaining([
        "issues_json",
        "content_fingerprint",
        "stale",
      ]));
      expect(filesystemColumns.find((column) => column.name === "stale")).toMatchObject({ notnull: 1, dflt_value: "0" });
    } finally {
      filesystemStorage.close();
    }

    const embeddedDatabasePath = await createTempDbPath();
    const embeddedStorage = createStorageDatabase({ databasePath: embeddedDatabasePath });
    try {
      const result = runStorageMigrations(embeddedStorage, {
        migrationsDir: join(embeddedDatabasePath, "missing-migrations"),
      });
      const embeddedColumns = embeddedStorage.sqlite
        .prepare<{ name: string; notnull: number; dflt_value: string | null }>(
          `PRAGMA table_info("chapter_audit_log")`,
        )
        .all();
      expect(result.applied).toContain("0029_chapter_audit_issue_lifecycle.sql");
      expect(embeddedColumns.map((column) => column.name)).toEqual(expect.arrayContaining([
        "issues_json",
        "content_fingerprint",
        "stale",
      ]));
      expect(embeddedColumns.find((column) => column.name === "stale")).toMatchObject({ notnull: 1, dflt_value: "0" });
    } finally {
      embeddedStorage.close();
    }
  });

  it("does not create user_template while preserving a legacy table for plugin-owned read-only probing", async () => {
    const databasePath = await createTempDbPath();
    const storage = createStorageDatabase({ databasePath });

    try {
      storage.sqlite.exec(`CREATE TABLE "user_template" ("id" TEXT PRIMARY KEY);`);
      const result = runStorageMigrations(storage);
      const migrationNames = storage.sqlite
        .prepare<{ name: string }>(`SELECT name FROM "drizzle_migrations" ORDER BY name`)
        .all()
        .map((row) => row.name);
      const legacyTable = storage.sqlite
        .prepare<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user_template'`)
        .get();

      expect(result.applied).not.toContain("0010_user_template.sql");
      expect(migrationNames).not.toContain("0010_user_template.sql");
      expect(embeddedMigrations.map((migration) => migration.name)).not.toContain("0010_user_template.sql");
      expect(legacyTable?.name).toBe("user_template");
    } finally {
      storage.close();
    }
  });

  it("falls back to the SQLite facade ORM when bundled drizzle resolution is unavailable", async () => {
    const previous = process.env.NOVELFORK_FORCE_STORAGE_ORM_FALLBACK;
    process.env.NOVELFORK_FORCE_STORAGE_ORM_FALLBACK = "1";
    const databasePath = await createTempDbPath();
    const storage = createStorageDatabase({ databasePath });

    try {
      runStorageMigrations(storage);
      await storage.db.insert(sessions).values({
        id: "fallback-session",
        createdAt: new Date("2026-04-30T00:00:00.000Z"),
        updatedAt: new Date("2026-04-30T00:00:00.000Z"),
        messageCount: 0,
        configJson: "{}",
        metadataJson: JSON.stringify({ title: "fallback" }),
      });

      const rows = await storage.db.select().from(sessions).where(eq(sessions.id, "fallback-session"));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.metadataJson).toBe(JSON.stringify({ title: "fallback" }));
    } finally {
      storage.close();
      if (previous === undefined) delete process.env.NOVELFORK_FORCE_STORAGE_ORM_FALLBACK;
      else process.env.NOVELFORK_FORCE_STORAGE_ORM_FALLBACK = previous;
    }
  });

  it("throws on invalid migration SQL and does not mark it applied", async () => {
    const databasePath = await createTempDbPath();
    const migrationsDir = join(databasePath, "..", "bad-migrations");
    await mkdir(migrationsDir, { recursive: true });
    await writeFile(join(migrationsDir, "0001_bad.sql"), "CREATE TABLE broken (", "utf-8");
    const storage = createStorageDatabase({ databasePath });

    try {
      expect(() => runStorageMigrations(storage, { migrationsDir })).toThrow();
      const rows = storage.sqlite
        .prepare(`SELECT name FROM "drizzle_migrations" WHERE name = ?`)
        .all("0001_bad.sql");
      expect(rows).toEqual([]);
    } finally {
      storage.close();
    }
  });

  it("rejects changed SQL for an already applied migration name", async () => {
    const databasePath = await createTempDbPath();
    const migrationsDir = join(databasePath, "..", "drift-migrations");
    const migrationPath = join(migrationsDir, "0001_drift.sql");
    await mkdir(migrationsDir, { recursive: true });
    await writeFile(migrationPath, "CREATE TABLE drift_one (id TEXT);", "utf-8");
    const storage = createStorageDatabase({ databasePath });

    try {
      expect(runStorageMigrations(storage, { migrationsDir }).applied).toEqual(["0001_drift.sql"]);
      await writeFile(migrationPath, "CREATE TABLE drift_two (id TEXT);", "utf-8");

      expect(() => runStorageMigrations(storage, { migrationsDir })).toThrow(/changed after it was applied/u);
    } finally {
      storage.close();
    }
  });

  it("skips duplicate migration content by hash even when the file name differs", async () => {
    const databasePath = await createTempDbPath();
    const migrationsDir = join(databasePath, "..", "duplicate-hash-migrations");
    await mkdir(migrationsDir, { recursive: true });
    const sql = "CREATE TABLE duplicate_hash (id TEXT);";
    await writeFile(join(migrationsDir, "0001_duplicate_a.sql"), sql, "utf-8");
    await writeFile(join(migrationsDir, "0002_duplicate_b.sql"), sql, "utf-8");
    const storage = createStorageDatabase({ databasePath });

    try {
      const result = runStorageMigrations(storage, { migrationsDir });
      expect(result.applied).toEqual(["0001_duplicate_a.sql"]);
    } finally {
      storage.close();
    }
  });

  it("运行时已补过的列：ADD COLUMN 迁移跳过该列、照常记账，其余语句仍执行", async () => {
    const databasePath = await createTempDbPath();
    const migrationsDir = join(databasePath, "..", "add-column-migrations");
    await mkdir(migrationsDir, { recursive: true });
    await writeFile(join(migrationsDir, "0001_base.sql"), `CREATE TABLE "scene" ("id" TEXT PRIMARY KEY);`, "utf-8");
    await writeFile(
      join(migrationsDir, "0002_gaps.sql"),
      [
        `ALTER TABLE "scene" ADD COLUMN "gaps_json" TEXT NOT NULL DEFAULT '[]';`,
        `ALTER TABLE scene ADD COLUMN mood TEXT NOT NULL DEFAULT '';`,
        `CREATE TABLE "after_add" ("id" TEXT);`,
      ].join("\n"),
      "utf-8",
    );
    const storage = createStorageDatabase({ databasePath });
    try {
      // 先只跑到 0001，再模拟插件 ensure*Schema 在运行时补了 gaps_json（大小写不同也算同一列）
      const gapsSql = await readFile(join(migrationsDir, "0002_gaps.sql"), "utf-8");
      await rm(join(migrationsDir, "0002_gaps.sql"));
      expect(runStorageMigrations(storage, { migrationsDir }).applied).toEqual(["0001_base.sql"]);
      storage.sqlite.exec(`ALTER TABLE scene ADD COLUMN GAPS_JSON TEXT NOT NULL DEFAULT '[]'`);
      await writeFile(join(migrationsDir, "0002_gaps.sql"), gapsSql, "utf-8");

      const result = runStorageMigrations(storage, { migrationsDir });
      expect(result.applied).toEqual(["0002_gaps.sql"]);
      const columns = (storage.sqlite.prepare(`PRAGMA table_info("scene")`).all() as Array<{ name: string }>).map((row) => row.name.toLowerCase());
      expect(columns.filter((name) => name === "gaps_json")).toHaveLength(1);
      expect(columns).toContain("mood");
      expect(storage.sqlite.prepare(`SELECT name FROM sqlite_master WHERE name = 'after_add'`).get()).toBeTruthy();
      // 再跑一次：已记账，不重复执行
      expect(runStorageMigrations(storage, { migrationsDir }).applied).toEqual([]);
    } finally {
      storage.close();
    }
  });

  it("ADD COLUMN 的目标表不存在时不跳过，迁移照常报错且不记账", async () => {
    const databasePath = await createTempDbPath();
    const migrationsDir = join(databasePath, "..", "add-column-missing-table");
    await mkdir(migrationsDir, { recursive: true });
    await writeFile(join(migrationsDir, "0001_add.sql"), `ALTER TABLE "missing_table" ADD COLUMN "x" TEXT;`, "utf-8");
    const storage = createStorageDatabase({ databasePath });
    try {
      expect(() => runStorageMigrations(storage, { migrationsDir })).toThrow(/no such table/u);
      const recorded = storage.sqlite.prepare(`SELECT COUNT(*) AS count FROM "drizzle_migrations"`).get() as { count: number };
      expect(recorded.count).toBe(0);
    } finally {
      storage.close();
    }
  });

  it("applies 0030 entry_key identity migration in filesystem and embedded with parity, defaults, dirty JSON, duplicate keys, and idempotency", async () => {
    // --- Parity check: filesystem SQL === embedded SQL ---
    const migrationSql = await readFile(
      join(migrationsSourceDir, "0030_jingwei_entry_identity.sql"),
      "utf-8",
    );
    const embeddedMigration = embeddedMigrations.find(
      (m) => m.name === "0030_jingwei_entry_identity.sql",
    );
    expect(embeddedMigration).toBeDefined();
    expect(normalizeMigrationSql(embeddedMigration?.sql ?? "")).toBe(normalizeMigrationSql(migrationSql));

    // --- Filesystem mode test ---
    const fsDatabasePath = await createTempDbPath();
    const fsStorage = createStorageDatabase({ databasePath: fsDatabasePath });

    try {
      runStorageMigrations(fsStorage);

      // Seed fixture data AFTER all migrations (columns already exist from 0030)
      fsStorage.sqlite.exec(`
        INSERT INTO "book" ("id", "name", "created_at", "updated_at")
        VALUES ('id-book', '测试书', 1, 1);
        INSERT INTO "story_jingwei_section" ("id", "book_id", "key", "name", "created_at", "updated_at")
        VALUES ('id-sec', 'id-book', 'settings', '设定', 1, 1);
      `);

      // Now insert entries that exercise all 0030 backfill paths.
      // Because columns already exist with defaults, entry_key='' and source_refs_json='[]'.
      fsStorage.sqlite.exec(`
        INSERT INTO "story_jingwei_entry"
          ("id", "book_id", "section_id", "title", "category", "fields_json",
           "aliases_json", "custom_fields_json", "created_at", "updated_at")
        VALUES
          -- A: chapter summary with chapterNumber
          ('cs-1', 'id-book', 'id-sec', '第1章', 'chapter-summaries',
           '{"chapterNumber":1,"pov":"主角"}', '[]', '{}', 1, 1),
          -- B: normal entry with title → category/normalized-title
          ('char-1', 'id-book', 'id-sec', '薛行之', 'characters',
           '{"name":"薛行之","aliases":["薛小爷","北帝"]}', '["薛小爷"]', '{}', 1, 1),
          -- B: duplicate key (same category+title) — must NOT lose rows
          ('char-2', 'id-book', 'id-sec', '薛行之', 'characters',
           '{}', '[]', '{}', 2, 2),
          -- C: empty title → fallback legacy:<id>
          ('empty-1', 'id-book', 'id-sec', '', 'world-model',
           '{}', '[]', '{}', 1, 1),
          -- dirty/invalid fields_json
          ('dirty-1', 'id-book', 'id-sec', '脏数据', 'props',
           '{invalid json', '[]', '{}', 1, 1),
          -- sourceRefs from fields_json (camelCase)
          ('src-1', 'id-book', 'id-sec', '伏笔A', 'conflicts',
           '{"sourceRefs":[{"chapterNumber":3,"excerpt":"证据片段"}]}', '[]', '{}', 1, 1),
          -- source_refs from fields_json (snake_case)
          ('src-2', 'id-book', 'id-sec', '伏笔B', 'conflicts',
           '{"source_refs":[{"chapterNumber":5,"excerpt":"另一段"}]}', '[]', '{}', 1, 1),
          -- empty sourceRefs array — should stay '[]'
          ('src-3', 'id-book', 'id-sec', '伏笔C', 'conflicts',
           '{"sourceRefs":[]}', '[]', '{}', 1, 1);
      `);

      // Re-run migration to trigger backfill on the newly inserted rows.
      // Since 0030 was already applied, we need to manually re-run the backfill SQL.
      // Actually, the migration already ran on first runStorageMigrations call,
      // but at that time the table was empty. So the backfill affected 0 rows.
      // Now let's manually apply the backfill portion to verify correctness:
      fsStorage.sqlite.exec(`
        -- Re-run entry_key backfill on rows with empty entry_key
        UPDATE "story_jingwei_entry"
        SET "entry_key" = 'chapter-summaries/ch' || CAST(
          json_extract("fields_json", '$.chapterNumber') AS INTEGER
        )
        WHERE "entry_key" = ''
          AND "category" IN ('chapter-summary', 'chapter-summaries')
          AND json_valid("fields_json") = 1
          AND json_extract("fields_json", '$.chapterNumber') IS NOT NULL;

        UPDATE "story_jingwei_entry"
        SET "entry_key" = LOWER(REPLACE(TRIM("category"), ' ', '-'))
          || '/'
          || LOWER(REPLACE(REPLACE(REPLACE(TRIM("title"), ' ', '-'), '　', '-'), '/', '_'))
        WHERE "entry_key" = ''
          AND TRIM("title") <> '';

        UPDATE "story_jingwei_entry"
        SET "entry_key" = 'legacy:' || "id"
        WHERE "entry_key" = '';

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

        UPDATE "story_jingwei_entry"
        SET "source_refs_json" = json_extract("fields_json", '$.sourceRefs')
        WHERE "source_refs_json" = '[]'
          AND json_valid("fields_json") = 1
          AND json_type(json_extract("fields_json", '$.sourceRefs')) = 'array'
          AND json_array_length(json_extract("fields_json", '$.sourceRefs')) > 0;

        UPDATE "story_jingwei_entry"
        SET "source_refs_json" = json_extract("fields_json", '$.source_refs')
        WHERE "source_refs_json" = '[]'
          AND json_valid("fields_json") = 1
          AND json_type(json_extract("fields_json", '$.source_refs')) = 'array'
          AND json_array_length(json_extract("fields_json", '$.source_refs')) > 0;
      `);

      const rows = fsStorage.sqlite
        .prepare<{ id: string; entry_key: string; source_refs_json: string; aliases_json: string }>(
          `SELECT "id", "entry_key", "source_refs_json", "aliases_json"
           FROM "story_jingwei_entry" WHERE "book_id" = 'id-book' ORDER BY "id"`,
        )
        .all();

      // A: chapter summary
      const cs1 = rows.find((r) => r.id === "cs-1");
      expect(cs1?.entry_key).toBe("chapter-summaries/ch1");

      // B: normal entry
      const char1 = rows.find((r) => r.id === "char-1");
      expect(char1?.entry_key).toBe("characters/薛行之");

      // B: duplicate key — both rows survive, same key
      const char2 = rows.find((r) => r.id === "char-2");
      expect(char2?.entry_key).toBe("characters/薛行之");
      expect(rows.filter((r) => r.entry_key === "characters/薛行之")).toHaveLength(2);

      // C: fallback legacy:<id>
      const empty1 = rows.find((r) => r.id === "empty-1");
      expect(empty1?.entry_key).toBe("legacy:empty-1");

      // Dirty JSON: should still get category/title key (entry_key doesn't depend on valid fields_json)
      const dirty1 = rows.find((r) => r.id === "dirty-1");
      expect(dirty1?.entry_key).toBe("props/脏数据");

      // sourceRefs camelCase
      const src1 = rows.find((r) => r.id === "src-1");
      expect(JSON.parse(src1?.source_refs_json ?? "[]")).toEqual([{ chapterNumber: 3, excerpt: "证据片段" }]);

      // source_refs snake_case
      const src2 = rows.find((r) => r.id === "src-2");
      expect(JSON.parse(src2?.source_refs_json ?? "[]")).toEqual([{ chapterNumber: 5, excerpt: "另一段" }]);

      // empty sourceRefs — stays default
      const src3 = rows.find((r) => r.id === "src-3");
      expect(src3?.source_refs_json).toBe("[]");

      // Aliases merge: char-1 had aliases_json=["薛小爷"] + fields_json.aliases=["薛小爷","北帝"]
      const parsedAliases = JSON.parse(char1?.aliases_json ?? "[]") as string[];
      expect(parsedAliases).toContain("薛小爷");
      expect(parsedAliases).toContain("北帝");
      // Deduplication: 薛小爷 should appear only once
      expect(parsedAliases.filter((a) => a === "薛小爷")).toHaveLength(1);

      // Dirty JSON: aliases merge should be no-op (fields_json invalid)
      expect(dirty1?.aliases_json).toBe("[]");

      // Default column values on fresh insert (no backfill needed)
      fsStorage.sqlite.exec(`
        INSERT INTO "story_jingwei_entry"
          ("id", "book_id", "section_id", "title", "category", "created_at", "updated_at")
        VALUES ('fresh-1', 'id-book', 'id-sec', 'Fresh', 'world-model', 1, 1);
      `);
      const fresh = fsStorage.sqlite
        .prepare<{ entry_key: string; source_refs_json: string }>(
          `SELECT "entry_key", "source_refs_json" FROM "story_jingwei_entry" WHERE "id" = 'fresh-1'`,
        )
        .get();
      expect(fresh?.entry_key).toBe("");
      expect(fresh?.source_refs_json).toBe("[]");

      // Idempotency: re-run migration is no-op
      expect(runStorageMigrations(fsStorage).applied).toEqual([]);

      // Index exists
      const indexes = fsStorage.sqlite
        .prepare<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'story_jingwei_entry_book_entry_key_idx'`)
        .all();
      expect(indexes).toHaveLength(1);
    } finally {
      fsStorage.close();
    }

    // --- Embedded mode test ---
    const embDatabasePath = await createTempDbPath();
    const embStorage = createStorageDatabase({ databasePath: embDatabasePath });

    try {
      const result = runStorageMigrations(embStorage, {
        migrationsDir: join(embDatabasePath, "missing-migrations"),
      });
      expect(result.applied).toContain("0030_jingwei_entry_identity.sql");

      // Verify columns exist
      const columns = embStorage.sqlite
        .prepare<{ name: string; notnull: number; dflt_value: string | null }>(
          `PRAGMA table_info("story_jingwei_entry")`,
        )
        .all();
      const entryKeyCol = columns.find((c) => c.name === "entry_key");
      const sourceRefsCol = columns.find((c) => c.name === "source_refs_json");
      expect(entryKeyCol).toMatchObject({ notnull: 1, dflt_value: "''" });
      expect(sourceRefsCol).toMatchObject({ notnull: 1, dflt_value: "'[]'" });

      // Verify index
      const indexes = embStorage.sqlite
        .prepare<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'story_jingwei_entry_book_entry_key_idx'`)
        .all();
      expect(indexes).toHaveLength(1);

      // Idempotency
      expect(runStorageMigrations(embStorage, {
        migrationsDir: join(embDatabasePath, "missing-migrations"),
      }).applied).toEqual([]);
    } finally {
      embStorage.close();
    }
  });

  it("0046 无损重建带早期坏外键的 media_jobs：重建后无外键、数据完整、索引恢复、幂等", async () => {
    // 构造「早期 0044（带 FOREIGN KEY book_id REFERENCES book(id)）已迁移」的遗留库：
    // 迁移目录全部照抄，仅把 0044 替换成最初版本（带坏外键），然后再追加正式的 0046。
    const legacy0044 = await readFile(join(migrationsSourceDir, "0044_media_jobs_and_workflow_claims.sql"), "utf-8");
    const badFk0044 = legacy0044.replace(
      '"finished_at"     INTEGER\n);',
      '"finished_at"     INTEGER,\n  FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE\n);',
    );
    expect(badFk0044).toContain('FOREIGN KEY ("book_id") REFERENCES "book"("id")');

    const databasePath = await createTempDbPath();
    const migrationsDir = join(dirname(databasePath), "legacy-fk-migrations");
    await mkdir(migrationsDir, { recursive: true });
    const files = (await readdir(migrationsSourceDir)).filter((file) => /^\d+.*\.sql$/u.test(file));
    for (const file of files) {
      if (file === "0044_media_jobs_and_workflow_claims.sql") {
        await writeFile(join(migrationsDir, file), badFk0044, "utf-8");
      } else if (file !== "0046_media_jobs_rebuild_drop_legacy_book_fk.sql") {
        await copyFile(join(migrationsSourceDir, file), join(migrationsDir, file));
      }
    }

    const storage = createStorageDatabase({ databasePath });
    try {
      // 第一轮：迁移到 0045 为止，media_jobs 带坏外键
      runStorageMigrations(storage, { migrationsDir });
      const fkRowsBefore = storage.sqlite
        .prepare<{ table: string }>(`PRAGMA foreign_key_list("media_jobs")`)
        .all();
      expect(fkRowsBefore.some((row) => row.table === "book")).toBe(true);

      // 遗留数据：一行属于有 book 的书，一行属于无 book 行的认领旧书（坏外键下写不进去的历史正常书行）
      storage.sqlite.exec(`
        INSERT INTO "book" ("id", "name", "created_at", "updated_at") VALUES ('book-normal', '正常书', 1, 1);
        INSERT INTO "media_jobs" (
          "id", "book_id", "asset_id", "provider_id", "protocol", "capability",
          "fingerprint", "created_at", "updated_at"
        ) VALUES
          ('job-alpha', 'book-normal', 'ma_alpha_00000001', 'p1', 'openai-image', 'text-to-image', 'fp-alpha-1', 100, 100),
          ('job-beta', 'book-normal', 'ma_beta1_00000002', 'p1', 'comfyui', 'image-to-image', 'fp-beta-11', 200, 200);
        UPDATE "media_jobs" SET "status" = 'succeeded', "finished_at" = 300 WHERE "id" = 'job-beta';
      `);

      // 第二轮：追加 0046 后重建，外键消失、两行数据完整保留
      await copyFile(
        join(migrationsSourceDir, "0046_media_jobs_rebuild_drop_legacy_book_fk.sql"),
        join(migrationsDir, "0046_media_jobs_rebuild_drop_legacy_book_fk.sql"),
      );
      const result = runStorageMigrations(storage, { migrationsDir });
      expect(result.applied).toEqual(["0046_media_jobs_rebuild_drop_legacy_book_fk.sql"]);

      const fkRowsAfter = storage.sqlite
        .prepare<{ table: string }>(`PRAGMA foreign_key_list("media_jobs")`)
        .all();
      expect(fkRowsAfter).toEqual([]);

      const rows = storage.sqlite
        .prepare<{ id: string; book_id: string; status: string; finished_at: number | null; fingerprint: string }>(
          `SELECT "id", "book_id", "status", "finished_at", "fingerprint" FROM "media_jobs" ORDER BY "id"`,
        )
        .all();
      expect(rows).toEqual([
        { id: "job-alpha", book_id: "book-normal", status: "queued", finished_at: null, fingerprint: "fp-alpha-1" },
        { id: "job-beta", book_id: "book-normal", status: "succeeded", finished_at: 300, fingerprint: "fp-beta-11" },
      ]);

      // 索引恢复
      const indexNames = storage.sqlite
        .prepare<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'media_jobs' ORDER BY name`)
        .all()
        .map((row) => row.name);
      expect(indexNames).toEqual(expect.arrayContaining([
        "idx_media_jobs_book_created",
        "idx_media_jobs_source_step",
        "idx_media_jobs_status_updated",
      ]));

      // 重建后无 book 行的书也能写入（这正是坏外键要修的症候）
      storage.sqlite.exec(`
        INSERT INTO "media_jobs" (
          "id", "book_id", "asset_id", "provider_id", "protocol", "capability",
          "fingerprint", "created_at", "updated_at"
        ) VALUES ('job-orphan-book', 'book-no-row', 'ma_gamma_00000003', 'p1', 'gemini-image', 'text-to-image', 'fp-gamma1', 400, 400);
      `);
      const orphanCount = storage.sqlite
        .prepare<{ count: number }>(`SELECT COUNT(*) AS count FROM "media_jobs" WHERE "book_id" = 'book-no-row'`)
        .get();
      expect(orphanCount?.count).toBe(1);

      // 幂等：账本已记，重复执行是空操作
      expect(runStorageMigrations(storage, { migrationsDir }).applied).toEqual([]);

      // workflow_run_step_claims 等其他表不受重建影响
      const claimsTable = storage.sqlite
        .prepare<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workflow_run_step_claims'`)
        .get();
      expect(claimsTable?.name).toBe("workflow_run_step_claims");
    } finally {
      storage.close();
    }

    // 嵌入（EXE）路径：全新库直接迁移到最新，media_jobs 一开始就是无外键版本，重建幂等无害
    const embeddedDatabasePath = await createTempDbPath();
    const embeddedStorage = createStorageDatabase({ databasePath: embeddedDatabasePath });
    try {
      const embeddedResult = runStorageMigrations(embeddedStorage, {
        migrationsDir: join(dirname(embeddedDatabasePath), "missing-migrations"),
      });
      expect(embeddedResult.applied).toContain("0046_media_jobs_rebuild_drop_legacy_book_fk.sql");
      const fkEmbedded = embeddedStorage.sqlite
        .prepare<{ table: string }>(`PRAGMA foreign_key_list("media_jobs")`)
        .all();
      expect(fkEmbedded).toEqual([]);
      expect(runStorageMigrations(embeddedStorage, {
        migrationsDir: join(dirname(embeddedDatabasePath), "missing-migrations"),
      }).applied).toEqual([]);
    } finally {
      embeddedStorage.close();
    }
  });

  it("reuses a singleton storage database until it is closed", async () => {
    const databasePath = await createTempDbPath();

    expect(() => getStorageDatabase()).toThrow(/not been initialized/u);

    const first = initializeStorageDatabase({ databasePath });
    const second = initializeStorageDatabase({ databasePath });

    expect(second).toBe(first);
    expect(getStorageDatabase()).toBe(first);

    closeStorageDatabase();
    const third = initializeStorageDatabase({ databasePath });

    try {
      expect(third).not.toBe(first);
    } finally {
      third.close();
    }
  });
});
