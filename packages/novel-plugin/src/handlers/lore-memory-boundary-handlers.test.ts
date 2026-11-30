import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureNarrativeMemorySchema, insertNarrativeEvent, insertNarrativeFact, listPendingNarrativeEvents, queryNarrativeFacts } from "../engine/narrative-memory/storage.js";
import type { NarrativeEvent, NarrativeFact } from "../engine/narrative-memory/types.js";

let activeStorage: StorageDatabase | undefined;

// 本文件只依赖 getStorageDatabase。残缺 mock 可能污染同进程后续文件，
// 验证时请单独跑本文件，或与 pipeline 分进程执行。
const emptyProjection = {
  lastChapter: 0,
  stateRevision: 0,
  characters: [],
  relationships: [],
  hooks: [],
  timeline: [],
  commitments: [],
  summaries: [],
  resources: [],
  knowledge: [],
};

// 保留 core 的真实导出（writeFileAtomic 等）：整包替换会让保留件写盘静默失败，只落成一条 warning。
vi.mock("@vivy1024/novelfork-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@vivy1024/novelfork-core")>()),
  getStorageDatabase: () => {
    if (!activeStorage) throw new Error("test storage not initialized");
    return activeStorage;
  },
  emptyChapterStateProjection: (overrides: Record<string, unknown> = {}) => ({ ...emptyProjection, ...overrides }),
  loadChapterStateProjection: () => emptyProjection,
  parseBookRules: (raw: string) => ({ rules: { prohibitions: [] }, body: raw.trim() }),
}));

const tempDirs: string[] = [];

async function createStorage(): Promise<StorageDatabase> {
  const dir = join(tmpdir(), `novelfork-lore-memory-handlers-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  storage.sqlite.exec(`CREATE TABLE IF NOT EXISTS book (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`);
  storage.sqlite.prepare(`INSERT INTO book (id, name, created_at, updated_at) VALUES ('book-1', '测试书籍', 0, 0)`).run();
  storage.sqlite.prepare(`INSERT INTO book (id, name, created_at, updated_at) VALUES ('book-2', '另一本书', 0, 0)`).run();
  ensureNarrativeMemorySchema(storage);
  return storage;
}

/** hard 通道 / jingwei 仓储需要的表结构（按真实迁移建出的最终 schema 照抄）。 */
function initJingweiSchema(storage: StorageDatabase): void {
  storage.sqlite.exec(`
    CREATE TABLE IF NOT EXISTS "story_jingwei_section" (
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
      "parent_id" TEXT,
      "category" TEXT NOT NULL DEFAULT 'setting',
      "fields_json" TEXT NOT NULL DEFAULT '{}',
      "sort_order" INTEGER NOT NULL DEFAULT 0,
      "lifecycle" TEXT NOT NULL DEFAULT 'active',
      "priority_tier" TEXT DEFAULT 'auto',
      "summary_md" TEXT,
      "layer" TEXT NOT NULL DEFAULT 'dynamic',
      "importance" INTEGER NOT NULL DEFAULT 40,
      "summary_l0" TEXT,
      "source" TEXT NOT NULL DEFAULT 'user',
      "revision_history" TEXT NOT NULL DEFAULT '[]',
      "conflict_status" TEXT NOT NULL DEFAULT 'none',
      "conflict_detail" TEXT,
      "status" TEXT DEFAULT 'confirmed',
      "version" INTEGER DEFAULT 1,
      "entry_key" TEXT NOT NULL DEFAULT '',
      "source_refs_json" TEXT NOT NULL DEFAULT '[]',
      FOREIGN KEY ("book_id") REFERENCES "book"("id") ON DELETE CASCADE,
      FOREIGN KEY ("section_id") REFERENCES "story_jingwei_section"("id") ON DELETE CASCADE
    );
  `);
}

/** 本书规则的唯一来源是经纬「写作规则」分类：直接插一条已确认的巨型规则（本套件未建全文索引表，不走仓储）。 */
function insertHugeBookRule(storage: StorageDatabase): void {
  storage.sqlite.prepare(`
    INSERT INTO story_jingwei_section (id, book_id, key, name, builtin_kind, created_at, updated_at)
    VALUES ('sec-rules', 'book-1', 'rules', '写作规则', 'rules', 0, 0)
  `).run();
  storage.sqlite.prepare(`
    INSERT INTO story_jingwei_entry (id, book_id, section_id, title, content_md, category, status, layer, created_at, updated_at)
    VALUES ('rule-huge', 'book-1', 'sec-rules', '写作硬规则', ?, 'rules', 'confirmed', 'canon', 0, 0)
  `).run("这是一份写作硬规则。".repeat(120));
}

async function createBookRoot(narrativeMemory: Record<string, unknown>): Promise<string> {
  const dir = join(tmpdir(), `novelfork-lore-memory-book-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  await writeFile(join(dir, "book.json"), `${JSON.stringify({ id: "book-1", title: "测试书籍", narrativeMemory }, null, 2)}\n`, "utf8");
  return dir;
}

function event(input: Partial<NarrativeEvent> & Pick<NarrativeEvent, "id" | "subject" | "predicate" | "object">): NarrativeEvent {
  return {
    id: input.id,
    bookId: input.bookId ?? "book-1",
    chapterNumber: input.chapterNumber ?? 12,
    eventType: input.eventType ?? "character_state_changed",
    subject: input.subject,
    predicate: input.predicate,
    object: input.object,
    evidenceText: input.evidenceText ?? "韩立决定继续隐忍。",
    confidence: input.confidence ?? 0.88,
    source: input.source ?? "settle",
    status: input.status ?? "pending",
    riskLevel: input.riskLevel ?? "low",
    subjectEntryId: input.subjectEntryId,
    objectEntryId: input.objectEntryId,
    createdAt: input.createdAt ?? "2026-06-22T00:00:00.000Z",
    appliedAt: input.appliedAt,
  };
}

function fact(input: Partial<NarrativeFact> & Pick<NarrativeFact, "id" | "subject" | "predicate" | "object">): NarrativeFact {
  return {
    id: input.id,
    bookId: input.bookId ?? "book-1",
    subject: input.subject,
    predicate: input.predicate,
    object: input.object,
    category: input.category ?? "character_state",
    layer: input.layer ?? "dynamic",
    confidence: input.confidence ?? 0.9,
    sourceType: input.sourceType ?? "event",
    sourceId: input.sourceId,
    sourceChapter: input.sourceChapter,
    evidenceText: input.evidenceText,
    validFromChapter: input.validFromChapter,
    validUntilChapter: input.validUntilChapter,
    subjectEntryId: input.subjectEntryId,
    objectEntryId: input.objectEntryId,
    createdAt: input.createdAt ?? "2026-06-22T00:00:00.000Z",
    updatedAt: input.updatedAt ?? "2026-06-22T00:00:00.000Z",
  };
}

describe("lore-memory-boundary handlers", () => {
  beforeEach(async () => {
    activeStorage = await createStorage();
  });

  afterEach(async () => {
    activeStorage?.close();
    activeStorage = undefined;
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("approves pending memory events by writing dynamic facts and closing the superseded state", async () => {
    const { handleMemoryEvents } = await import("./lore-memory-boundary-handlers.js");
    insertNarrativeFact(activeStorage!, fact({
      id: "old-state",
      subject: "韩立",
      predicate: "状态",
      object: "犹豫",
      validFromChapter: 1,
    }));
    insertNarrativeEvent(activeStorage!, event({ id: "e-1", subject: "韩立", predicate: "状态", object: "更谨慎" }));

    const result = await handleMemoryEvents({ bookId: "book-1", action: "approve", eventId: "e-1", reason: "已确认正文发生" });

    expect(result.ok).toBe(true);
    expect(listPendingNarrativeEvents(activeStorage!, { bookId: "book-1" })).toEqual([]);
    const facts = queryNarrativeFacts(activeStorage!, { bookId: "book-1", entities: ["韩立"] });
    expect(facts).toHaveLength(2);
    expect(facts.find((item) => item.id === "old-state")).toMatchObject({ validUntilChapter: 12 });
    expect(facts.find((item) => item.sourceId === "e-1")).toMatchObject({ subject: "韩立", predicate: "状态", object: "更谨慎", layer: "dynamic", sourceId: "e-1" });
  });

  it("creates a batch of pending memory events in one call", async () => {
    const { handleMemoryEvents } = await import("./lore-memory-boundary-handlers.js");
    const result = await handleMemoryEvents({
      bookId: "book-1",
      action: "create",
      events: [
        { chapterNumber: 12, eventType: "character_state_changed", subject: "韩立", predicate: "状态", object: "更谨慎", evidenceText: "韩立决定继续隐忍。" },
        { chapterNumber: 12, eventType: "relationship_changed", subject: "韩立", predicate: "敌对", object: "墨大夫", evidenceText: "墨大夫已经起疑。" },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.data.events as unknown[]).length).toBe(2);
    expect(listPendingNarrativeEvents(activeStorage!, { bookId: "book-1" })).toHaveLength(2);
  });

  it("honors the book lifecycle setting when an author approves an event", async () => {
    const { handleMemoryEvents } = await import("./lore-memory-boundary-handlers.js");
    const bookRoot = await createBookRoot({ ledger: { closeSupersededFacts: false } });
    insertNarrativeFact(activeStorage!, fact({
      id: "retained-state",
      subject: "韩立",
      predicate: "状态",
      object: "犹豫",
      validFromChapter: 1,
    }));
    insertNarrativeEvent(activeStorage!, event({ id: "e-retained", subject: "韩立", predicate: "状态", object: "坚定" }));

    const result = await handleMemoryEvents({ bookId: "book-1", action: "approve", eventId: "e-retained", bookRoot });

    expect(result.ok).toBe(true);
    const retained = queryNarrativeFacts(activeStorage!, { bookId: "book-1", entities: ["韩立"] }).find((item) => item.id === "retained-state");
    expect(retained?.validUntilChapter).toBeUndefined();
  });

  it("persists edit-approve fields before writing the matching narrative fact", async () => {
    const { handleMemoryEvents } = await import("./lore-memory-boundary-handlers.js");
    insertNarrativeEvent(activeStorage!, event({ id: "e-edit", subject: "韩立", predicate: "状态", object: "谨慎", subjectEntryId: "entry-hanli", objectEntryId: "entry-cautious" }));

    const result = await handleMemoryEvents({
      bookId: "book-1",
      action: "approve",
      eventId: "e-edit",
      editSubject: "韩立（伪装）",
      editPredicate: "心理状态",
      editObject: "更加谨慎",
      editEvidenceText: "韩立收敛气息，决定继续隐忍。",
    });

    expect(result.ok).toBe(true);
    const persisted = activeStorage!.sqlite.prepare(`SELECT subject, predicate, object, evidence_text AS evidenceText, subject_entry_id AS subjectEntryId, object_entry_id AS objectEntryId, status FROM narrative_event WHERE id = 'e-edit'`).get() as Record<string, unknown>;
    expect(persisted).toMatchObject({ subject: "韩立（伪装）", predicate: "心理状态", object: "更加谨慎", evidenceText: "韩立收敛气息，决定继续隐忍。", subjectEntryId: "entry-hanli", objectEntryId: "entry-cautious", status: "applied" });
    const written = queryNarrativeFacts(activeStorage!, { bookId: "book-1", entities: ["韩立（伪装）"] }).find((item) => item.sourceId === "e-edit");
    expect(written).toMatchObject({ subject: "韩立（伪装）", predicate: "情绪", object: "更加谨慎", evidenceText: "韩立收敛气息，决定继续隐忍。", subjectEntryId: "entry-hanli", objectEntryId: "entry-cautious" });
  });

  it("applies trusted book retrieval settings in memory.read", async () => {
    const { handleMemoryRead } = await import("./lore-memory-boundary-handlers.js");
    const bookRoot = await createBookRoot({
      retrieval: {
        maxTokens: 500,
        channels: { state: false, timeline: false, hooks: false, facts: false, style: false, semantic: false },
      },
    });
    insertNarrativeFact(activeStorage!, fact({ id: "hidden-fact", subject: "韩立", predicate: "状态", object: "谨慎", validFromChapter: 1 }));

    const result = await handleMemoryRead({
      bookId: "book-1",
      purpose: "write",
      chapterNumber: 12,
      entities: ["韩立"],
      bookRoot,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const diagnostics = result.data.diagnostics as { channelStats: Array<{ channel: string; status: string }> };
    expect(diagnostics.channelStats).toEqual(expect.arrayContaining([
      expect.objectContaining({ channel: "state", status: "skipped" }),
      expect.objectContaining({ channel: "facts", status: "skipped" }),
    ]));
    expect((result.data.cards as Array<{ sourceId: string }>).some((card) => card.sourceId === "hidden-fact")).toBe(false);
  });

  it("filters memory.graph events by view, focus entity, and chapter range", async () => {
    const { handleMemoryGraph } = await import("./lore-memory-boundary-handlers.js");
    insertNarrativeFact(activeStorage!, fact({ id: "f-1", subject: "韩立", predicate: "状态", object: "谨慎", sourceChapter: 12 }));
    insertNarrativeFact(activeStorage!, fact({ id: "f-rel", subject: "韩立", predicate: "敌对", object: "墨大夫", category: "relationship", sourceChapter: 12 }));
    insertNarrativeFact(activeStorage!, fact({ id: "f-2", subject: "墨大夫", predicate: "状态", object: "怀疑", sourceChapter: 30 }));
    insertNarrativeEvent(activeStorage!, event({ id: "e-rel", eventType: "relationship_changed", subject: "韩立", predicate: "敌对", object: "墨大夫", chapterNumber: 12 }));
    insertNarrativeEvent(activeStorage!, event({ id: "e-hook", eventType: "hook_planted", subject: "小瓶", predicate: "埋设", object: "秘密", chapterNumber: 12 }));
    insertNarrativeEvent(activeStorage!, event({ id: "e-late", eventType: "relationship_changed", subject: "韩立", predicate: "结盟", object: "厉飞雨", chapterNumber: 30 }));

    const result = await handleMemoryGraph({ bookId: "book-1", view: "relationship", focusEntity: "韩立", chapterRange: [1, 20] });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.data.events as Array<{ id: string }>).map((item) => item.id)).toEqual(["e-rel"]);
    expect((result.data.facts as Array<{ id: string }>).map((item) => item.id)).toEqual(["f-rel"]);
    expect(result.data.cooccurrence).toBeDefined();
    expect((result.data.cooccurrence as { nodeCount: number }).nodeCount).toBeGreaterThan(0);
  });

  it("filters memory.graph by jingwei entry id instead of display names or aliases", async () => {
    const { handleMemoryGraph } = await import("./lore-memory-boundary-handlers.js");
    insertNarrativeFact(activeStorage!, fact({
      id: "f-named",
      subject: "韩立",
      predicate: "敌对",
      object: "墨大夫",
      category: "relationship",
      sourceChapter: 12,
    }));
    insertNarrativeFact(activeStorage!, fact({
      id: "f-id",
      subject: "韩老魔",
      predicate: "敌对",
      object: "墨大夫",
      category: "relationship",
      sourceChapter: 12,
      subjectEntryId: "entry-han",
    }));
    insertNarrativeEvent(activeStorage!, event({
      id: "e-named",
      eventType: "relationship_changed",
      subject: "韩立",
      predicate: "敌对",
      object: "墨大夫",
      chapterNumber: 12,
    }));
    insertNarrativeEvent(activeStorage!, event({
      id: "e-id",
      eventType: "relationship_changed",
      subject: "韩老魔",
      predicate: "敌对",
      object: "墨大夫",
      chapterNumber: 12,
      subjectEntryId: "entry-han",
    }));

    const byName = await handleMemoryGraph({ bookId: "book-1", view: "relationship", focusEntity: "韩立" });
    const byEntry = await handleMemoryGraph({ bookId: "book-1", view: "relationship", focusEntryId: "entry-han" });
    const byAliasWouldMiss = await handleMemoryGraph({ bookId: "book-1", view: "relationship", focusEntity: "韩老魔" });

    expect(byName.ok && byEntry.ok && byAliasWouldMiss.ok).toBe(true);
    if (!byName.ok || !byEntry.ok || !byAliasWouldMiss.ok) return;
    expect((byName.data.facts as Array<{ id: string }>).map((item) => item.id)).toEqual(["f-named"]);
    expect((byName.data.events as Array<{ id: string }>).map((item) => item.id)).toEqual(["e-named"]);
    expect((byEntry.data.facts as Array<{ id: string }>).map((item) => item.id)).toEqual(["f-id"]);
    expect((byEntry.data.events as Array<{ id: string }>).map((item) => item.id)).toEqual(["e-id"]);
    expect((byAliasWouldMiss.data.facts as Array<{ id: string }>).map((item) => item.id)).toEqual(["f-id"]);
  });

  it("filters the complete graph before applying the response page", async () => {
    const { handleMemoryGraph } = await import("./lore-memory-boundary-handlers.js");
    // 旧实现先取前 200 条事实/500 条事件，再按 view 过滤；这些目标记录故意排在旧上限之外。
    for (let index = 0; index < 210; index += 1) {
      insertNarrativeFact(activeStorage!, fact({
        id: `noise-fact-${index}`,
        subject: `角色-${index}`,
        predicate: "状态",
        object: "稳定",
        category: "character_state",
        confidence: 1,
      }));
    }
    insertNarrativeFact(activeStorage!, fact({
      id: "late-relationship-fact",
      subject: "韩立",
      predicate: "敌对",
      object: "墨大夫",
      category: "relationship",
      confidence: 0.01,
    }));
    for (let index = 0; index < 505; index += 1) {
      insertNarrativeEvent(activeStorage!, event({
        id: `noise-event-${index}`,
        eventType: "timeline_advanced",
        subject: "时间线",
        predicate: "推进",
        object: `第${index + 100}章`,
        chapterNumber: index + 100,
      }));
    }
    insertNarrativeEvent(activeStorage!, event({
      id: "late-relationship-event",
      eventType: "relationship_changed",
      subject: "韩立",
      predicate: "敌对",
      object: "墨大夫",
      chapterNumber: 1,
    }));

    const result = await handleMemoryGraph({ bookId: "book-1", view: "relationship", focusEntity: "韩立" });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.data.facts as Array<{ id: string }>).map((item) => item.id)).toEqual(["late-relationship-fact"]);
    expect((result.data.events as Array<{ id: string }>).map((item) => item.id)).toEqual(["late-relationship-event"]);
    expect(result.data.pagination).toEqual(expect.objectContaining({
      facts: expect.objectContaining({ total: 1, returned: 1, truncated: false }),
      events: expect.objectContaining({ total: 1, truncated: false }),
      cooccurrenceEdges: expect.objectContaining({ total: expect.any(Number) }),
      causal: expect.objectContaining({ total: expect.any(Number) }),
      foreshadows: expect.objectContaining({ total: expect.any(Number) }),
    }));
  });

  it("reports graph pagination and supports an explicit full scan", async () => {
    const { handleMemoryGraph } = await import("./lore-memory-boundary-handlers.js");
    for (let index = 0; index < 205; index += 1) {
      insertNarrativeFact(activeStorage!, fact({
        id: `paged-fact-${index}`,
        subject: "韩立",
        predicate: `关系-${index}`,
        object: "墨大夫",
        category: "relationship",
        confidence: 0.5,
      }));
      insertNarrativeEvent(activeStorage!, event({
        id: `paged-event-${index}`,
        eventType: "relationship_changed",
        subject: "韩立",
        predicate: `关系-${index}`,
        object: "墨大夫",
        chapterNumber: index + 1,
      }));
    }

    const paged = await handleMemoryGraph({ bookId: "book-1", view: "relationship", focusEntity: "韩立" });
    expect(paged.ok).toBe(true);
    if (!paged.ok) return;
    expect((paged.data.facts as unknown[]).length).toBe(200);
    expect((paged.data.events as unknown[]).length).toBe(200);
    expect((paged.data.causal as unknown[]).length).toBe(80);
    expect(paged.data.pagination).toEqual(expect.objectContaining({
      facts: expect.objectContaining({ total: 205, offset: 0, limit: 200, truncated: true, hasMore: true }),
      events: expect.objectContaining({ total: 205, offset: 0, limit: 200, truncated: true, hasMore: true }),
      causal: expect.objectContaining({ total: 205, offset: 0, limit: 80, truncated: true, hasMore: true }),
    }));

    const full = await handleMemoryGraph({ bookId: "book-1", view: "relationship", focusEntity: "韩立", limit: 0 });
    expect(full.ok).toBe(true);
    if (!full.ok) return;
    expect((full.data.facts as unknown[]).length).toBe(205);
    expect((full.data.events as unknown[]).length).toBe(205);
    expect((full.data.causal as unknown[]).length).toBe(205);
    expect(full.data.pagination).toEqual(expect.objectContaining({
      facts: expect.objectContaining({ total: 205, offset: 0, limit: null, truncated: false, hasMore: false }),
      events: expect.objectContaining({ total: 205, offset: 0, limit: null, truncated: false, hasMore: false }),
      causal: expect.objectContaining({ total: 205, offset: 0, limit: null, truncated: false, hasMore: false }),
    }));
  });

  it("memory.events list 返回真实 total 与 offset 分页", async () => {
    const { handleMemoryEvents } = await import("./lore-memory-boundary-handlers.js");
    for (let index = 0; index < 5; index += 1) {
      insertNarrativeEvent(activeStorage!, event({
        id: `pending-page-${index}`,
        subject: "韩立",
        predicate: "状态",
        object: `阶段-${index}`,
        chapterNumber: index + 1,
      }));
    }

    const page1 = await handleMemoryEvents({ bookId: "book-1", action: "list", limit: 2, offset: 0 });
    expect(page1.ok).toBe(true);
    if (!page1.ok) return;
    expect(page1.summary).toContain("共有 5 个");
    expect(page1.data.total).toBe(5);
    expect(page1.data.returned).toBe(2);
    expect(page1.data.hasMore).toBe(true);
    expect(page1.data.nextOffset).toBe(2);

    const page3 = await handleMemoryEvents({ bookId: "book-1", action: "list", limit: 2, offset: 4 });
    expect(page3.ok).toBe(true);
    if (!page3.ok) return;
    expect(page3.data.total).toBe(5);
    expect(page3.data.returned).toBe(1);
    expect(page3.data.hasMore).toBe(false);
    expect(page3.data.nextOffset).toBeNull();
  });

  it("does not reject pending events from another book", async () => {
    const { handleMemoryEvents } = await import("./lore-memory-boundary-handlers.js");
    insertNarrativeEvent(activeStorage!, event({ id: "e-book-2", bookId: "book-2", subject: "墨大夫", predicate: "状态", object: "怀疑" }));

    const result = await handleMemoryEvents({ bookId: "book-1", action: "reject", eventId: "e-book-2" });

    expect(result.ok).toBe(false);
    const stillPending = listPendingNarrativeEvents(activeStorage!, { bookId: "book-2" });
    expect(stillPending.map((item) => item.id)).toEqual(["e-book-2"]);
  });

  it("rejects dynamic narrative categories when writing Lore", async () => {
    const { handleLoreWrite } = await import("./lore-memory-boundary-handlers.js");

    const result = await handleLoreWrite({
      bookId: "book-1",
      action: "create",
      title: "第八章关系变化",
      contentMd: "韩立与墨大夫的敌对关系升级。",
      category: "relationships",
      layer: "dynamic",
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("dynamic-memory-boundary");
    expect(result.summary).toMatch(/Narrative Memory|memory\.events/);
  });

  it("rejects chapter-dynamic content even without dynamic category labels", async () => {
    const { handleLoreWrite } = await import("./lore-memory-boundary-handlers.js");

    const result = await handleLoreWrite({
      bookId: "book-1",
      action: "create",
      title: "第12章状态变化",
      contentMd: "本章结算：韩立决定继续隐忍。",
      category: "characters",
      layer: "dynamic",
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("dynamic-memory-boundary");
  });

  it("scene.spec 只校验 Agent 提交的蓝图，不做内部推断", async () => {
    const { handleSceneSpec } = await import("./scene-spec-handler.js");
    // 未提交蓝图：必须明确拒绝，而不是用 memoryContext 兜底生成。
    const missing = await handleSceneSpec({
      bookId: "book-1",
      chapterNumber: 9,
      userDirectives: "写韩立继续调查小瓶秘密",
      memoryContext: {
        sections: { facts: "韩立已经知道小瓶能催熟药草。" },
        diagnostics: { warnings: ["facts channel token budget tight"] },
      },
    });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error).toBe("scene-spec-required");

    // 提交的蓝图原样通过校验，工具不注入也不改写 constraints。
    const submitted = await handleSceneSpec({
      bookId: "book-1",
      chapterNumber: 9,
      userDirectives: "写韩立继续调查小瓶秘密",
      sceneSpec: {
        chapter: 9,
        title: "小瓶秘密",
        wordTarget: 3000,
        protagonistGoal: "韩立要查清小瓶的秘密",
        scenes: [{
          characters: ["韩立"],
          location: "密室",
          conflict: "调查小瓶秘密",
          mood: "专注",
          outcome: "发现新线索",
          hooks_used: [],
          hooks_planted: [],
        }],
        constraints: ["Narrative Memory/facts：韩立已经知道小瓶能催熟药草。"],
      },
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    expect(submitted.data.sceneSpec.constraints).toContain("Narrative Memory/facts：韩立已经知道小瓶能催熟药草。");
  }, 20000);

  it("creates pending memory events from explicit event payloads", async () => {
    const { handleMemoryEvents } = await import("./lore-memory-boundary-handlers.js");

    const result = await handleMemoryEvents({
      bookId: "book-1",
      action: "create",
      chapterNumber: 8,
      eventType: "hook_planted",
      subject: "小瓶",
      predicate: "埋设伏笔",
      object: "催熟药草",
      evidenceText: "小瓶第一次催熟药草。",
      confidence: 0.91,
    });

    expect(result.ok).toBe(true);
    const pending = listPendingNarrativeEvents(activeStorage!, { bookId: "book-1" });
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ eventType: "hook_planted", subject: "小瓶", status: "pending", source: "manual" });
  });

  it("写作向召回的保护预算溢出时显式报错而不是静默降级（T4.7）", async () => {
    const { handleMemoryRead } = await import("./lore-memory-boundary-handlers.js");
    // hard 通道要读 jingwei 表；本测试套件的存储只建了叙事表，补上与仓储一致的建表。
    initJingweiSchema(activeStorage!);
    // 硬规则卡走 hard 通道且不可整卡丢弃；一条巨型「写作规则」条目让
    // 它降到 brief 也塞不进缩小后的 hard 预算（maxTokens 500 下 hard 份额 ~88 token）。
    const bookRoot = await createBookRoot({ retrieval: { maxTokens: 500 } });
    insertHugeBookRule(activeStorage!);

    const result = await handleMemoryRead({
      bookId: "book-1",
      purpose: "write",
      chapterNumber: 12,
      entities: ["韩立"],
      bookRoot,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("memory-budget-overflow");
    expect(result.summary).toContain("写作资料超出保护预算");
    expect(result.summary).toContain("不许被静默裁掉");
    expect(result.summary).toContain("retrieval.maxTokens");
  });

  it("同样的溢出下，非写作用途保留 ok:true + warnings（研究类不被预算卡死）", async () => {
    const { handleMemoryRead } = await import("./lore-memory-boundary-handlers.js");
    initJingweiSchema(activeStorage!);
    const bookRoot = await createBookRoot({ retrieval: { maxTokens: 500 } });
    insertHugeBookRule(activeStorage!);

    const result = await handleMemoryRead({
      bookId: "book-1",
      purpose: "audit",
      chapterNumber: 12,
      entities: ["韩立"],
      bookRoot,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 不再重复塞整份 package，且直接返回人模共读 markdown 防止 JSON 膨胀截爆。
    expect(result.data.package).toBeUndefined();
    expect(typeof result.data.markdown).toBe("string");
    const warnings = result.data.warnings as string[];
    expect(warnings.some((warning) => warning.includes("hard channel exceeds budget"))).toBe(true);
  });

  describe("T-05c：写作注入保留件只由完整写作注入覆盖", () => {
    const ALL_CHANNELS = ["hard", "state", "relationship", "timeline", "hooks", "facts", "style", "semantic", "character-kernel", "recent-summary", "knowledge", "prose-evidence"];

    async function readPreserved(bookRoot: string): Promise<string | null> {
      const { readFile } = await import("node:fs/promises");
      return readFile(join(bookRoot, "story", "writing-injection-preserved.json"), "utf8").catch(() => null);
    }

    it("完整写作注入（不圈定通道或圈定全部通道）写保留件", async () => {
      const { handleMemoryRead } = await import("./lore-memory-boundary-handlers.js");
      const bookRoot = await createBookRoot({});
      insertNarrativeFact(activeStorage!, fact({ id: "f1", subject: "韩立", predicate: "状态", object: "谨慎", validFromChapter: 1 }));

      expect((await handleMemoryRead({ bookId: "book-1", purpose: "write", chapterNumber: 12, entities: ["韩立"], bookRoot })).ok).toBe(true);
      expect(await readPreserved(bookRoot)).not.toBeNull();

      const other = await createBookRoot({});
      expect((await handleMemoryRead({ bookId: "book-1", purpose: "revise", chapterNumber: 12, channels: ALL_CHANNELS, bookRoot: other })).ok).toBe(true);
      expect(await readPreserved(other)).not.toBeNull();
    });

    it("write/revise 但只圈定部分通道的重取不覆盖保留件，也不凭空新建", async () => {
      const { handleMemoryRead } = await import("./lore-memory-boundary-handlers.js");
      const bookRoot = await createBookRoot({});
      insertNarrativeFact(activeStorage!, fact({ id: "f1", subject: "韩立", predicate: "状态", object: "谨慎", validFromChapter: 1 }));

      // 没有保留件时，窄重取不新建
      expect((await handleMemoryRead({ bookId: "book-1", purpose: "write", chapterNumber: 12, channels: ["style"], bookRoot })).ok).toBe(true);
      expect(await readPreserved(bookRoot)).toBeNull();

      expect((await handleMemoryRead({ bookId: "book-1", purpose: "write", chapterNumber: 12, entities: ["韩立"], bookRoot })).ok).toBe(true);
      const full = await readPreserved(bookRoot);
      expect(full).not.toBeNull();

      for (const purpose of ["write", "revise"] as const) {
        const narrow = await handleMemoryRead({ bookId: "book-1", purpose, chapterNumber: 13, channels: ["style"], bookRoot });
        expect(narrow.ok).toBe(true);
        expect(await readPreserved(bookRoot)).toBe(full);
      }
    });

    it("资料索引卡推荐的重取写法（purpose=audit + channels）可用，且不碰保留件", async () => {
      const { handleMemoryRead } = await import("./lore-memory-boundary-handlers.js");
      const bookRoot = await createBookRoot({});
      const result = await handleMemoryRead({ bookId: "book-1", purpose: "audit", chapterNumber: 12, channels: ["hard", "facts"], bookRoot });
      expect(result.ok).toBe(true);
      expect(await readPreserved(bookRoot)).toBeNull();
    });
  });
});
