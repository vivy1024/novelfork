import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, type StorageDatabase, runStorageMigrations } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import { createNarrativeMemoryRouter } from "./narrative-memory.js";
import { insertNarrativeEvent, insertNarrativeFact, insertRetrievalLog, upsertCharacterKernel } from "../engine/narrative-memory/storage.js";
import { reconcileCharacterKernel } from "../engine/narrative-memory/kernel-reconciler.js";
import { recordChapterSettlement } from "../engine/narrative-memory/settlement-idempotency.js";
import type { NarrativeEvent, NarrativeFact, NarrativeRetrievalDiagnostics } from "../engine/narrative-memory/types.js";

const tempDirs: string[] = [];

async function createStorage(): Promise<StorageDatabase> {
  const dir = join(tmpdir(), `novelfork-narrative-memory-route-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  return createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
}

async function createBookRoot(bookId = "book-1"): Promise<string> {
  const dir = join(tmpdir(), `novelfork-narrative-memory-book-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  await writeFile(join(dir, "book.json"), `${JSON.stringify({ id: bookId, title: "测试书籍" }, null, 2)}\n`, "utf8");
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function event(input: Partial<NarrativeEvent> & Pick<NarrativeEvent, "id" | "subject" | "predicate" | "object">): NarrativeEvent {
  return {
    id: input.id,
    bookId: input.bookId ?? "book-1",
    chapterNumber: input.chapterNumber ?? 12,
    eventType: input.eventType ?? "world_fact_introduced",
    subject: input.subject,
    predicate: input.predicate,
    object: input.object,
    evidenceText: input.evidenceText ?? "证据文本",
    confidence: input.confidence ?? 0.8,
    source: input.source ?? "settle",
    status: input.status ?? "pending",
    riskLevel: input.riskLevel ?? "high",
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
    category: input.category ?? "relationship",
    layer: input.layer ?? "dynamic",
    confidence: input.confidence ?? 0.8,
    sourceType: input.sourceType ?? "event",
    sourceId: input.sourceId,
    sourceChapter: Object.hasOwn(input, "sourceChapter") ? input.sourceChapter : 12,
    evidenceText: input.evidenceText ?? "事实证据",
    validFromChapter: input.validFromChapter,
    validUntilChapter: input.validUntilChapter,
    subjectEntryId: input.subjectEntryId,
    objectEntryId: input.objectEntryId,
    createdAt: input.createdAt ?? "2026-06-22T00:00:00.000Z",
    updatedAt: input.updatedAt ?? "2026-06-22T00:00:00.000Z",
  };
}

describe("角色内核章末回看", () => {
  const path = "/api/books/book-1/narrative-memory/kernels";
  const base = {
    id: "one", bookId: "book-1", characterId: "白衣", fields: { motivation: "查案" }, entryStatus: "active",
    evidence: [], updatedChapter: 2, updatedAt: "2026-06-01", origin: "settle",
  } as const;

  it("只读返回截止章确实留存且有效的内核，不穿透已覆盖版本或错配角色", async () => {
    const storage = await createStorage();
    try {
      const bookRoot = await createBookRoot();
      const app = createNarrativeMemoryRouter({ storage, resolveBookRoot: () => bookRoot });
      const detail = `${path}/${encodeURIComponent(base.characterId)}`;
      const kernel = { ...base, evidence: [] };
      upsertCharacterKernel(storage, kernel);
      upsertCharacterKernel(storage, { ...kernel, id: "two", characterId: "未来人", updatedChapter: 4 });
      upsertCharacterKernel(storage, { ...kernel, id: "three", characterId: "无章", updatedChapter: 0 });
      upsertCharacterKernel(storage, { ...kernel, id: "four", characterId: "归档", entryStatus: "archived" });
      upsertCharacterKernel(storage, { ...kernel, id: "five", bookId: "book-2", fields: { motivation: "他书" } });
      expect(await (await app.request(detail)).json()).toEqual({ kernel });
      expect(await (await app.request(`${detail}?asOfChapter=2`)).json()).toEqual({ kernel, asOfChapter: 2, latestOnly: true });
      const response = await app.request(`${path}?asOfChapter=2`);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toMatchObject({ asOfChapter: 2, latestOnly: true, kernels: [{ characterId: "白衣" }], total: 1 });
      upsertCharacterKernel(storage, { ...kernel, updatedChapter: 5, fields: { motivation: "未来心理" } });
      storage.sqlite.exec("PRAGMA query_only = ON");
      expect(await (await app.request(`${path}?asOfChapter=2`)).json()).toEqual({ asOfChapter: 2, latestOnly: true, kernels: [], total: 0 });
      const missing = await app.request(`${detail}?asOfChapter=2`);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual(await (await app.request(`${path}/unknown?asOfChapter=2`)).json());
      for (const endpoint of [path, detail]) {
        for (const query of ["asOfChapter=", "asOfChapter=0", "asOfChapter=1e2", "asOfChapter=1&asOfChapter=2", "perspective=pov"]) {
          const invalid = await app.request(`${endpoint}?${query}`);
          expect(invalid.status).toBe(400);
          expect(await invalid.json()).toHaveProperty("explanation");
        }
      }
    } finally {
      storage.close();
    }
  });

  it("无内核表的旧书按章读取不建表；已有结算无法核实正文时不返回该章内核", async () => {
    const storage = await createStorage();
    try {
      const bookRoot = await createBookRoot();
      const app = createNarrativeMemoryRouter({ storage, resolveBookRoot: () => bookRoot });
      const byChapter = `${path}?asOfChapter=2`;
      storage.sqlite.exec("PRAGMA query_only = ON");
      expect(await (await app.request(byChapter)).json()).toMatchObject({ kernels: [], total: 0 });
      storage.sqlite.exec("PRAGMA query_only = OFF");
      upsertCharacterKernel(storage, { ...base, evidence: [] });
      recordChapterSettlement(storage, { bookId: base.bookId, chapterNumber: 2, contentFingerprint: "old",
        eventIds: [], settledAt: new Date().toISOString() });
      storage.sqlite.exec("PRAGMA query_only = ON");
      for (const router of [app, createNarrativeMemoryRouter({ storage })]) {
        expect(await (await router.request(byChapter)).json()).toMatchObject({ kernels: [], total: 0 });
      }
    } finally {
      storage.close();
    }
  });

  it("重算旧章不向模型泄露未来状态，也不让慢返回覆盖新章", async () => {
    const storage = await createStorage();
    try {
      const input = { storage, bookId: base.bookId, chapterNumber: 1, characterId: base.characterId,
        config: { enabled: true }, chapterExcerpt: "旧章", relatedRecords: [] };
      let calls = 0;
      const generateText = async () => {
        calls++;
        upsertCharacterKernel(storage, { ...base, evidence: [] });
        return { text: '{"fields":{"motivation":"旧章状态"}}' };
      };
      for (let i = 0; i < 2; i++) {
        expect(await reconcileCharacterKernel({ ...input, generateText })).toEqual({ ok: false, reason: "skipped-newer-kernel" });
      }
      expect(calls).toBe(1);
    } finally {
      storage.close();
    }
  });
});

describe("narrative memory observability router", () => {
  it("章节还没审过时 audit-issues 返回空结果（200），不当作失败", async () => {
    const storage = await createStorage();
    runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
    try {
      const app = createNarrativeMemoryRouter({ storage });
      const response = await app.request("http://localhost/api/books/book-1/narrative-memory/audit-issues?chapter=3");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, chapterNumber: 3, exists: false, issues: [], stale: false });
      const invalid = await app.request("http://localhost/api/books/book-1/narrative-memory/audit-issues?chapter=0");
      expect(invalid.status).toBe(400);

      storage.sqlite.prepare(
        "INSERT INTO book (id, name, jingwei_mode, current_chapter, created_at, updated_at) VALUES (?, ?, 'static', 0, ?, ?)",
      ).run("book-1", "测试书", Date.now(), Date.now());
      storage.sqlite.prepare(`
        INSERT INTO chapter_audit_log (book_id, chapter_number, audited_at, continuity_issue_count, stale, issues_json, content_fingerprint)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        "book-1",
        3,
        "2026-06-22T01:00:00.000Z",
        2,
        0,
        JSON.stringify([
          { issueId: "a1", category: "continuity", severity: "critical", description: "时间线矛盾" },
          { issueId: "a2", category: "style", severity: "warning", description: "重复词较多" },
        ]),
        "fp-3",
      );
      const summaryResponse = await app.request("http://localhost/api/books/book-1/narrative-memory/audit-issues/summary");
      expect(summaryResponse.status).toBe(200);
      expect(await summaryResponse.json()).toEqual({
        ok: true,
        chapters: [{ chapterNumber: 3, issueCount: 2, criticalCount: 1, stale: false }],
      });
    } finally {
      storage.close();
    }
  });

  it("returns latest retrieval diagnostics and pending events", async () => {
    const storage = await createStorage();
    try {
      const diagnostics: NarrativeRetrievalDiagnostics = {
        totalMs: 12,
        totalEstimatedTokens: 88,
        channelStats: [{ channel: "semantic", status: "ok", latencyMs: 3, candidateCount: 2, returnedCount: 1, estimatedTokens: 20, metadata: { hitCount: 1 } }],
        injectedTokensByChannel: { semantic: 20 },
        droppedCardIds: ["drop-1"],
        degradedCards: [{ id: "card-1", from: "full", to: "brief" }],
        warnings: ["semantic channel found no hits"],
        wave: { logicDepth: 0.5, entropy: 0.5, activatedTags: ["tag:a"], rerankAlpha: 0.25, fallbackLevel: "L0" },
      };
      insertRetrievalLog(storage, { id: "log-1", bookId: "book-1", chapterNumber: 12, purpose: "write_chapter", totalTokens: 88, diagnostics, createdAt: "2026-06-22T00:00:00.000Z" });
      insertNarrativeEvent(storage, event({ id: "event-1", subject: "韩立", predicate: "发现", object: "小瓶秘密" }));

      const app = createNarrativeMemoryRouter({ storage });
      const diagResponse = await app.request("http://localhost/api/books/book-1/narrative-memory/diagnostics/latest");
      expect(diagResponse.status).toBe(200);
      const diagPayload = await diagResponse.json() as any;
      expect(diagPayload.log.diagnostics.wave.activatedTags).toEqual(["tag:a"]);
      expect(diagPayload.summary.channels[0]).toEqual(expect.objectContaining({ channel: "semantic", status: "ok" }));
      expect(diagPayload.summary.droppedCount).toBe(1);

      const pendingResponse = await app.request("http://localhost/api/books/book-1/narrative-memory/events/pending");
      expect(pendingResponse.status).toBe(200);
      const pendingPayload = await pendingResponse.json() as any;
      expect(pendingPayload.events.map((item: any) => item.id)).toEqual(["event-1"]);
      expect(pendingPayload.events[0]).toEqual(expect.objectContaining({
        eventType: "world_fact_introduced",
        entity: "韩立",
        confidence: 0.8,
        risk: "high",
        evidence: "证据文本",
        chapterNumber: 12,
      }));
    } finally {
      storage.close();
    }
  });

  it("exposes graph and admin reads from the same book-scoped memory source", async () => {
    const storage = await createStorage();
    try {
      insertNarrativeFact(storage, fact({ id: "fact-rel", subject: "韩立", predicate: "敌对", object: "墨大夫" }));
      insertNarrativeFact(storage, fact({ id: "fact-other-book", bookId: "book-2", subject: "韩立", predicate: "状态", object: "隐忍" }));
      insertNarrativeEvent(storage, event({ id: "event-rel", eventType: "relationship_changed", subject: "韩立", predicate: "敌对", object: "墨大夫" }));

      const app = createNarrativeMemoryRouter({ storage });
      const graph = await app.request("http://localhost/api/books/book-1/narrative-memory/graph?view=relationship&focusEntity=%E9%9F%A9%E7%AB%8B&chapterFrom=1&chapterTo=20");
      expect(graph.status).toBe(200);
      expect(await graph.json()).toMatchObject({ facts: [expect.objectContaining({ id: "fact-rel" })], events: [expect.objectContaining({ id: "event-rel" })] });

      const stats = await app.request("http://localhost/api/books/book-1/narrative-memory/stats");
      expect(stats.status).toBe(200);
      expect(await stats.json()).toMatchObject({ stats: { byKind: { fact: 1, event: 1 }, pendingEvents: 1 } });

      const list = await app.request("http://localhost/api/books/book-1/narrative-memory/list?kind=fact&limit=10");
      expect(list.status).toBe(200);
      expect((await list.json()).entries).toEqual([expect.objectContaining({ kind: "fact", id: "fact-rel" })]);

      const search = await app.request("http://localhost/api/books/book-1/narrative-memory/search?q=%E9%9F%A9%E7%AB%8B&limit=10");
      expect(search.status).toBe(200);
      expect((await search.json()).entries).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "fact", id: "fact-rel" })]));

      const entry = await app.request("http://localhost/api/books/book-1/narrative-memory/entries/fact/fact-rel");
      expect(entry.status).toBe(200);
      expect(await entry.json()).toMatchObject({ entry: { kind: "fact", id: "fact-rel", subject: "韩立" } });

      const otherBook = await app.request("http://localhost/api/books/book-1/narrative-memory/search?q=%E9%9F%A9%E7%AB%8B&kind=fact&limit=10");
      expect((await otherBook.json()).entries).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: "fact-other-book" })]));
    } finally {
      storage.close();
    }
  });

  it("filters graph and facts/by-entity by jingwei entry id, not aliases", async () => {
    const storage = await createStorage();
    try {
      insertNarrativeFact(storage, fact({
        id: "fact-alias",
        subject: "韩老魔",
        predicate: "敌对",
        object: "墨大夫",
        subjectEntryId: "entry-han",
      }));
      insertNarrativeFact(storage, fact({
        id: "fact-name-only",
        subject: "韩立",
        predicate: "敌对",
        object: "墨大夫",
      }));
      insertNarrativeEvent(storage, event({
        id: "event-alias",
        eventType: "relationship_changed",
        subject: "韩老魔",
        predicate: "敌对",
        object: "墨大夫",
        subjectEntryId: "entry-han",
      }));

      const app = createNarrativeMemoryRouter({ storage });
      const graph = await app.request("http://localhost/api/books/book-1/narrative-memory/graph?view=relationship&focusEntryId=entry-han");
      expect(graph.status).toBe(200);
      expect(await graph.json()).toMatchObject({
        facts: [expect.objectContaining({ id: "fact-alias" })],
        events: [expect.objectContaining({ id: "event-alias" })],
      });

      const byEntry = await app.request("http://localhost/api/books/book-1/narrative-memory/facts/by-entity?entryId=entry-han");
      expect(byEntry.status).toBe(200);
      const byEntryPayload = await byEntry.json() as { groups: Array<{ facts: Array<{ id: string }> }> };
      expect(byEntryPayload.groups[0]?.facts.map((item) => item.id)).toEqual(["fact-alias"]);
    } finally {
      storage.close();
    }
  });

  it("event_chain view returns all event types with camelCase subjectEntryId/objectEntryId", async () => {
    const storage = await createStorage();
    try {
      insertNarrativeEvent(storage, event({ id: "event-arc", eventType: "character_state_changed", subject: "韩立", predicate: "状态", object: "觉醒", subjectEntryId: "entry-han", chapterNumber: 3 }));
      insertNarrativeEvent(storage, event({ id: "event-rel", eventType: "relationship_changed", subject: "韩立", predicate: "敌对", object: "墨大夫", objectEntryId: "entry-mo", chapterNumber: 4 }));
      insertNarrativeEvent(storage, event({ id: "event-timeline", eventType: "timeline_advanced", subject: "书", predicate: "推进", object: "主线", chapterNumber: 5 }));

      const app = createNarrativeMemoryRouter({ storage });
      const graph = await app.request("http://localhost/api/books/book-1/narrative-memory/graph?view=event_chain");
      expect(graph.status).toBe(200);
      const payload = await graph.json() as any;
      const byId = new Map(payload.events.map((item: any) => [item.id, item]));
      expect([...byId.keys()].sort()).toEqual(["event-arc", "event-rel", "event-timeline"]);
      // graph 事件 SELECT 必须把身份链列暴露为 camelCase，前端（如 G9 双螺旋）依赖该契约。
      expect(byId.get("event-arc").subjectEntryId).toBe("entry-han");
      expect(byId.get("event-rel").objectEntryId).toBe("entry-mo");
    } finally {
      storage.close();
    }
  });

  it("supports one-sided chapter bounds and keeps manual facts by validFromChapter", async () => {
    const storage = await createStorage();
    try {
      insertNarrativeFact(storage, fact({ id: "fact-early", subject: "韩立", predicate: "敌对", object: "墨大夫", sourceChapter: 5 }));
      insertNarrativeFact(storage, fact({
        id: "fact-manual",
        subject: "韩立",
        predicate: "结盟",
        object: "厉飞雨",
        sourceType: "manual",
        sourceChapter: undefined,
        validFromChapter: 12,
      }));
      insertNarrativeFact(storage, fact({ id: "fact-late", subject: "韩立", predicate: "警惕", object: "古长老", sourceChapter: 30 }));
      insertNarrativeEvent(storage, event({ id: "event-early", eventType: "relationship_changed", subject: "韩立", predicate: "敌对", object: "墨大夫", chapterNumber: 5 }));
      insertNarrativeEvent(storage, event({ id: "event-late", eventType: "relationship_changed", subject: "韩立", predicate: "警惕", object: "古长老", chapterNumber: 30 }));

      const app = createNarrativeMemoryRouter({ storage });
      const lowerBound = await app.request("http://localhost/api/books/book-1/narrative-memory/graph?view=relationship&chapterFrom=10");
      expect(lowerBound.status).toBe(200);
      const lowerPayload = await lowerBound.json() as any;
      expect(lowerPayload.facts.map((item: any) => item.id)).toEqual(expect.arrayContaining(["fact-manual", "fact-late"]));
      expect(lowerPayload.facts.map((item: any) => item.id)).not.toContain("fact-early");
      expect(lowerPayload.events.map((item: any) => item.id)).toEqual(["event-late"]);

      const upperBound = await app.request("http://localhost/api/books/book-1/narrative-memory/graph?view=relationship&chapterTo=20");
      expect(upperBound.status).toBe(200);
      const upperPayload = await upperBound.json() as any;
      expect(upperPayload.facts.map((item: any) => item.id)).toEqual(expect.arrayContaining(["fact-early", "fact-manual"]));
      expect(upperPayload.facts.map((item: any) => item.id)).not.toContain("fact-late");
      expect(upperPayload.events.map((item: any) => item.id)).toEqual(["event-early"]);
    } finally {
      storage.close();
    }
  });

  it("loads/saves book config and exposes the collapsed current ledger", async () => {
    const storage = await createStorage();
    const bookRoot = await createBookRoot();
    try {
      insertNarrativeFact(storage, fact({
        id: "state-old",
        subject: "韩立",
        predicate: "境界",
        object: "炼气期",
        category: "character_state",
        sourceChapter: 1,
        validFromChapter: 1,
        validUntilChapter: 9,
      }));
      insertNarrativeFact(storage, fact({
        id: "state-current",
        subject: "韩立",
        predicate: "境界",
        object: "筑基期",
        category: "character_state",
        sourceChapter: 9,
        validFromChapter: 9,
      }));
      const app = createNarrativeMemoryRouter({ storage, resolveBookRoot: () => bookRoot });

      const defaults = await app.request("http://localhost/api/books/book-1/narrative-memory/config");
      expect(defaults.status).toBe(200);
      // 零参数化：配置只剩两个功能开关（波动召回、角色内核），其余都是内置固定行为。
      const defaultsPayload = await defaults.json() as { config: Record<string, unknown> & { retrieval: Record<string, unknown> } };
      expect(defaultsPayload).toMatchObject({ config: { retrieval: { waveEnabled: false }, characterKernel: { enabled: false } } });
      expect(Object.keys(defaultsPayload.config).sort()).toEqual(["characterKernel", "retrieval"]);
      expect(Object.keys(defaultsPayload.config.retrieval)).toEqual(["waveEnabled"]);

      // 旧客户端传来的已删字段（台账、召回预算、通道）静默剥离，只落两个开关。
      const saved = await app.request("http://localhost/api/books/book-1/narrative-memory/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ config: { ledger: { closeSupersededFacts: false }, retrieval: { waveEnabled: true, maxTokens: 16000, channels: { facts: false } } } }),
      });
      expect(saved.status).toBe(200);
      const savedPayload = await saved.json() as { config: Record<string, unknown> & { retrieval: Record<string, unknown> } };
      expect(savedPayload).toMatchObject({ config: { retrieval: { waveEnabled: true }, characterKernel: { enabled: false } } });
      expect(savedPayload.config.ledger).toBeUndefined();
      expect(savedPayload.config.retrieval.maxTokens).toBeUndefined();
      expect(savedPayload.config.retrieval.channels).toBeUndefined();

      const current = await app.request("http://localhost/api/books/book-1/narrative-memory/current");
      expect(current.status).toBe(200);
      expect(await current.json()).toMatchObject({
        facts: [expect.objectContaining({ kind: "fact", id: "state-current", object: "筑基期" })],
        counts: { byCategory: { character_state: 1 } },
      });

      const facts = await app.request("http://localhost/api/books/book-1/narrative-memory/facts");
      expect(facts.status).toBe(200);
      expect(await facts.json()).toMatchObject({ facts: [expect.objectContaining({ id: "state-current", object: "筑基期" })] });

      const historical = await app.request("http://localhost/api/books/book-1/narrative-memory/current?asOfChapter=5");
      expect(historical.status).toBe(200);
      expect(await historical.json()).toMatchObject({ facts: [expect.objectContaining({ id: "state-old", object: "炼气期" })] });
    } finally {
      storage.close();
    }
  });

  it("stale-facts 阈值按本书节奏档案 factStaleWords 换算，作者覆写改变判定", async () => {
    const storage = await createStorage();
    const bookRoot = await createBookRoot();
    try {
      insertNarrativeFact(storage, fact({
        id: "conflict-mid",
        subject: "韩立",
        predicate: "冲突",
        object: "与墨大夫对峙",
        category: "conflicts",
        sourceChapter: 80,
        validFromChapter: 80,
      }));
      const app = createNarrativeMemoryRouter({ storage, resolveBookRoot: () => bookRoot });

      // 默认 9 万字 ÷ 3000 字/章 = 30 章：20 章未变动不算陈旧
      const base = await app.request("http://localhost/api/books/book-1/narrative-memory/stale-facts?currentChapter=100");
      expect(base.status).toBe(200);
      expect(await base.json()).toMatchObject({ thresholdChapters: 30, staleCount: 0, summary: "没有超过 30 章未变动的动态状态。" });

      // 作者把陈旧线调到 4.5 万字（15 章）
      await writeFile(join(bookRoot, "book.json"), `${JSON.stringify({ id: "book-1", title: "测试书籍", pacingOverrides: { factStaleWords: 45_000 } }, null, 2)}\n`, "utf8");
      const strict = await app.request("http://localhost/api/books/book-1/narrative-memory/stale-facts?currentChapter=100");
      expect(strict.status).toBe(200);
      const body = await strict.json() as { thresholdChapters: number; staleCount: number; summary: string; items: Array<{ id: string }> };
      expect(body.thresholdChapters).toBe(15);
      expect(body.staleCount).toBe(1);
      expect(body.items.map((item) => item.id)).toEqual(["conflict-mid"]);
      expect(body.summary).toContain("已超过 15 章未变动");
    } finally {
      storage.close();
    }
  });

  it("approves and rejects pending events through book-scoped routes", async () => {
    const storage = await createStorage();
    try {
      insertNarrativeEvent(storage, event({ id: "event-approve", eventType: "character_state_changed", subject: "韩立", predicate: "状态", object: "更谨慎" }));
      insertNarrativeEvent(storage, event({ id: "event-reject", eventType: "character_state_changed", subject: "墨大夫", predicate: "状态", object: "怀疑" }));
      const app = createNarrativeMemoryRouter({ storage });

      const approved = await app.request("http://localhost/api/books/book-1/narrative-memory/events/event-approve/approve", { method: "POST", body: JSON.stringify({ reason: "确认正文" }), headers: { "content-type": "application/json" } });
      expect(approved.status).toBe(200);
      expect(await approved.json()).toMatchObject({ event: { id: "event-approve", status: "applied" } });

      const rejected = await app.request("http://localhost/api/books/book-1/narrative-memory/events/pending/event-reject/reject", { method: "POST" });
      expect(rejected.status).toBe(200);
      expect(await rejected.json()).toMatchObject({ event: { id: "event-reject", status: "rejected" } });

      const pending = await app.request("http://localhost/api/books/book-1/narrative-memory/events/pending");
      expect((await pending.json()).events).toEqual([]);
      const facts = await app.request("http://localhost/api/books/book-1/narrative-memory/facts");
      expect((await facts.json()).facts).toEqual(expect.arrayContaining([expect.objectContaining({ sourceId: "event-approve" })]));
    } finally {
      storage.close();
    }
  });

  /**
   * 待审队列批量操作：作者选中多条一起批准/丢弃。
   * 批量批准与单条批准走同一归约路径（manual 保护、重复跳过语义一致）。
   */
  it("bulk-approves and bulk-deletes pending events through the queue endpoint", async () => {
    const storage = await createStorage();
    try {
      insertNarrativeEvent(storage, event({ id: "bulk-a", eventType: "location_changed", subject: "韩立", predicate: "抵达", object: "药园", riskLevel: "low" }));
      insertNarrativeEvent(storage, event({ id: "bulk-b", eventType: "location_changed", subject: "韩立", predicate: "离开", object: "药园", riskLevel: "low" }));
      insertNarrativeEvent(storage, event({ id: "bulk-c", eventType: "timeline_advanced", subject: "时间线", predicate: "三日后", object: "韩立完成试探", riskLevel: "low" }));
      const app = createNarrativeMemoryRouter({ storage });

      const approved = await app.request("http://localhost/api/books/book-1/narrative-memory/events/bulk", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "approve", eventIds: ["bulk-a", "bulk-b"], reason: "批量确认" }),
      });
      expect(approved.status).toBe(200);
      const approvedPayload = await approved.json() as any;
      expect(approvedPayload.approved).toEqual(["bulk-a", "bulk-b"]);
      expect(approvedPayload.failed).toEqual([]);
      // 批准后两条都写进事实。
      expect(storage.sqlite.prepare<{ count: number }>("SELECT COUNT(*) AS count FROM narrative_fact WHERE book_id = 'book-1'").get()?.count).toBe(2);

      const deleted = await app.request("http://localhost/api/books/book-1/narrative-memory/events/bulk", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "delete", eventIds: ["bulk-c"] }),
      });
      expect(deleted.status).toBe(200);
      const deletedPayload = await deleted.json() as any;
      expect(deletedPayload.deleted).toEqual(["bulk-c"]);
      expect(storage.sqlite.prepare<{ count: number }>("SELECT COUNT(*) AS count FROM narrative_event WHERE id = 'bulk-c'").get()?.count).toBe(0);

      // 已批准的事件不能被批量删除（裁决历史保护）。
      const protect = await app.request("http://localhost/api/books/book-1/narrative-memory/events/bulk", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "delete", eventIds: ["bulk-a"] }),
      });
      const protectPayload = await protect.json() as any;
      expect(protectPayload.deleted).toEqual([]);
      expect(protectPayload.skipped).toEqual(["bulk-a"]);
    } finally {
      storage.close();
    }
  });

  it("手工事实只绑定本书唯一称呼，纠正时重算改名侧且保留旧事实的身份链", async () => {
    const storage = await createStorage();
    try {
      runStorageMigrations(storage);
      storage.sqlite.exec(`
        INSERT INTO book (id, name, jingwei_mode, current_chapter, created_at, updated_at)
          VALUES ('book-1', '本书', 'dynamic', 1, 0, 0), ('book-2', '别书', 'dynamic', 1, 0, 0);
        INSERT INTO story_jingwei_section (id, book_id, key, name, created_at, updated_at)
          VALUES ('people', 'book-1', 'characters', '人物', 0, 0), ('places', 'book-1', 'locations', '地点', 0, 0),
                 ('other', 'book-2', 'characters', '人物', 0, 0);
        INSERT INTO story_jingwei_entry (id, book_id, section_id, category, title, aliases_json, status, created_at, updated_at)
          VALUES ('lin', 'book-1', 'people', 'characters', '林渊', '["渊哥","少侠"]', 'confirmed', 0, 0),
                 ('su', 'book-1', 'people', 'characters', '苏晴', '["少侠"]', 'confirmed', 0, 0),
                 ('draft', 'book-1', 'people', 'characters', '未确认', '[]', 'needs-review', 0, 0),
                 ('port', 'book-1', 'places', 'locations', '渡口（城南）', '[]', 'confirmed', 0, 0),
                 ('archived', 'book-1', 'people', 'characters', '旧角色', '[]', 'confirmed', 0, 0),
                 ('pending', 'book-1', 'places', 'locations', '待定地址', '[]', 'needs-review', 0, 0),
                 ('foreign', 'book-2', 'other', 'characters', '别书人物', '["渊哥"]', 'confirmed', 0, 0);
        UPDATE story_jingwei_entry SET lifecycle = 'archived' WHERE id = 'archived';
      `);
      const app = createNarrativeMemoryRouter({ storage });
      const url = "http://localhost/api/books/book-1/narrative-memory/facts";
      const write = async (body: Record<string, string>, factId?: string) => {
        const res = await app.request(factId ? `${url}/${factId}/correct` : url, {
          method: factId ? "PUT" : "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...body, bookId: "book-2", subjectEntryId: "foreign", objectEntryId: "foreign" }),
        });
        expect(res.status).toBe(200);
        return await res.json() as { fact: NarrativeFact };
      };
      const { fact: first } = await write({ subject: "渊哥", predicate: "位置", object: "渡口", category: "location" });
      expect(first).toMatchObject({ bookId: "book-1", subject: "渊哥", subjectEntryId: "lin", object: "渡口", objectEntryId: "port" });
      expect(await (await app.request(`${url}/by-entity?entryId=port`)).json()).toMatchObject({ total: 1 });

      const { fact: second } = await write({ subject: "苏晴", object: "别书人物" }, first.id);
      expect(second.subjectEntryId).toBe("su");
      expect(second.objectEntryId).toBeUndefined();
      expect(await (await app.request(`${url}/by-entity?entryId=lin`)).json()).toMatchObject({ total: 0 });
      const { fact: third } = await write({ subject: "少侠", object: "未确认" }, second.id);
      expect(third.subjectEntryId).toBeUndefined();
      expect(third.objectEntryId).toBeUndefined();
      const history = await app.request(`${url}/${third.id}/history`);
      const { items } = await history.json() as { items: NarrativeFact[] };
      expect(items.map((item) => [item.id, item.subjectEntryId, item.objectEntryId])).toEqual([
        [first.id, "lin", "port"], [second.id, "su", undefined], [third.id, undefined, undefined],
      ]);

      const { fact: unknown } = await write({ subject: "林渊（同名者）", predicate: "位置", object: "渡口附近", category: "location" });
      expect(unknown.subjectEntryId).toBeUndefined();
      expect(unknown.objectEntryId).toBeUndefined();

      const { fact: excluded } = await write({ subject: "旧角色", predicate: "位置", object: "待定地址", category: "location" });
      expect(excluded.subjectEntryId).toBeUndefined();
      expect(excluded.objectEntryId).toBeUndefined();

      // 既有身份链优先于现已歧义的称呼；只在新版本补挂另一侧，不回写历史。
      insertNarrativeFact(storage, fact({ id: "legacy", subject: "少侠", subjectEntryId: "lin", predicate: "师从", object: "苏晴" }));
      const { fact: amended } = await write({ predicate: "结识" }, "legacy");
      expect(amended).toMatchObject({ subjectEntryId: "lin", objectEntryId: "su" });
      const legacyHistory = await app.request(`${url}/${amended.id}/history`);
      expect((await legacyHistory.json()).items[0].objectEntryId).toBeUndefined();
    } finally {
      storage.close();
    }
  });

  it("creates, corrects, retires facts and exposes entity/history reads", async () => {
    const storage = await createStorage();
    try {
      const app = createNarrativeMemoryRouter({ storage });

      const created = await app.request("http://localhost/api/books/book-1/narrative-memory/facts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ subject: "林渊", predicate: "修为", object: "筑基期", category: "character_state", validFromChapter: 10 }),
      });
      expect(created.status).toBe(200);
      const createdPayload = await created.json() as any;
      expect(createdPayload.fact).toEqual(expect.objectContaining({ subject: "林渊", predicate: "修为", object: "筑基期", sourceType: "manual" }));

      const corrected = await app.request(`http://localhost/api/books/book-1/narrative-memory/facts/${createdPayload.fact.id}/correct`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ subject: "林渊（更正）", predicate: "境界", object: "结丹期" }),
      });
      expect(corrected.status).toBe(200);
      const correctedPayload = await corrected.json() as any;
      expect(correctedPayload.fact).toEqual(expect.objectContaining({ subject: "林渊（更正）", predicate: "境界", object: "结丹期" }));
      expect(correctedPayload.superseded.object).toBe("筑基期");

      const byEntity = await app.request("http://localhost/api/books/book-1/narrative-memory/facts/by-entity?entity=%E6%9E%97%E6%B8%8A%EF%BC%88%E6%9B%B4%E6%AD%A3%EF%BC%89");
      expect(byEntity.status).toBe(200);
      const byEntityPayload = await byEntity.json() as any;
      expect(byEntityPayload.groups).toEqual([expect.objectContaining({ entity: "林渊（更正）", facts: [expect.objectContaining({ object: "结丹期" })] })]);

      const history = await app.request(`http://localhost/api/books/book-1/narrative-memory/facts/${correctedPayload.fact.id}/history`);
      expect(history.status).toBe(200);
      const historyPayload = await history.json() as any;
      expect(historyPayload.items.map((item: any) => item.object)).toEqual(["筑基期", "结丹期"]);

      const retired = await app.request(`http://localhost/api/books/book-1/narrative-memory/facts/${correctedPayload.fact.id}`, { method: "DELETE", body: JSON.stringify({}), headers: { "content-type": "application/json" } });
      expect(retired.status).toBe(200);

      const current = await app.request("http://localhost/api/books/book-1/narrative-memory/facts");
      expect((await current.json()).facts).toEqual([]);
    } finally {
      storage.close();
    }
  });
});

describe("story-timeline 路由", () => {
  it("返回时间点、约定、矛盾与总述；throughChapter 截断", async () => {
    const storage = await createStorage();
    runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
    const { replaceChapterStoryTimeAnchors } = await import("../engine/narrative-memory/story-time.js");
    const { createBookRepository } = await import("../engine/jingwei/repositories/book-repo.js");
    const now = new Date("2026-06-22T00:00:00.000Z");
    await createBookRepository(storage).create({ id: "book-1", name: "测试书", jingweiMode: "dynamic", currentChapter: 2, createdAt: now, updatedAt: now });
    try {
      replaceChapterStoryTimeAnchors(storage, "book-1", 1, [{ kind: "absolute", expression: "天元五年", evidenceText: "天元五年", confidence: 0.9, calendar: { era: "天元", year: 5 } }]);
      replaceChapterStoryTimeAnchors(storage, "book-1", 2, [
        { kind: "absolute", expression: "天元三年", evidenceText: "天元三年", confidence: 0.9, calendar: { era: "天元", year: 3 } },
        { kind: "deadline", expression: "三日后决战", evidenceText: "三日后决战", confidence: 0.9, offsetDays: 3, event: "决战" },
      ]);
      const app = createNarrativeMemoryRouter({ storage });
      const response = await app.request("http://localhost/api/books/book-1/narrative-memory/story-timeline");
      expect(response.status).toBe(200);
      const payload = await response.json() as any;
      expect(payload.points).toHaveLength(2);
      expect(payload.promises.map((item: any) => item.event)).toEqual(["决战"]);
      expect(payload.conflicts.map((item: any) => item.kind)).toEqual(["time-reversal"]);
      expect(payload.summary).toContain("可能的矛盾 1 处");

      const early = await (await app.request("http://localhost/api/books/book-1/narrative-memory/story-timeline?throughChapter=1")).json() as any;
      expect(early.points).toHaveLength(1);
      expect(early.conflicts).toEqual([]);
    } finally {
      storage.close();
    }
  });
});

describe("narrative-memory/rejections 路由：作者否决记录查询与撤销", () => {
  it("GET 按 kind 过滤返回 { bookId, total, items }；非法 kind 返回 400", async () => {
    const storage = await createStorage();
    runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
    try {
      const { recordAuthorRejection } = await import("../engine/narrative-memory/author-rejections.js");
      recordAuthorRejection(storage, {
        bookId: "book-1", kind: "writing-suggestion", text: "不要加系统面板", chapterNumber: 3,
        now: () => new Date("2026-01-01T00:00:00.000Z"),
      });
      recordAuthorRejection(storage, {
        bookId: "book-1", kind: "story-decision", key: "林远|death", text: "林远在第 20 章死亡",
        now: () => new Date("2026-01-02T00:00:00.000Z"),
      });

      const app = createNarrativeMemoryRouter({ storage });
      const all = await app.request("http://localhost/api/books/book-1/narrative-memory/rejections");
      expect(all.status).toBe(200);
      const allBody = await all.json() as any;
      expect(allBody.bookId).toBe("book-1");
      expect(allBody.total).toBe(2);
      expect(allBody.items).toHaveLength(2);
      expect(allBody.items[0]).toEqual(expect.objectContaining({
        kind: "story-decision", key: "林远|death", text: "林远在第 20 章死亡", bookId: "book-1",
      }));
      expect(typeof allBody.items[0].id).toBe("string");
      expect(typeof allBody.items[0].createdAt).toBe("string");
      const writingItem = allBody.items.find((item: any) => item.kind === "writing-suggestion");
      expect(writingItem.chapterNumber).toBe(3);
      expect(allBody.items.find((item: any) => item.kind === "story-decision").chapterNumber).toBeUndefined();

      const filtered = await app.request("http://localhost/api/books/book-1/narrative-memory/rejections?kind=writing-suggestion");
      const filteredBody = await filtered.json() as any;
      expect(filteredBody.total).toBe(1);
      expect(filteredBody.items[0].text).toBe("不要加系统面板");

      const invalid = await app.request("http://localhost/api/books/book-1/narrative-memory/rejections?kind=nonsense");
      expect(invalid.status).toBe(400);
    } finally {
      storage.close();
    }
  });

  it("DELETE 撤销成功返回 200 固定文案；找不到返回 404 固定文案；id 需 decodeURIComponent", async () => {
    const storage = await createStorage();
    runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
    try {
      const { recordAuthorRejection } = await import("../engine/narrative-memory/author-rejections.js");
      const recorded = recordAuthorRejection(storage, {
        bookId: "book-1", kind: "writing-suggestion", text: "不要用倒叙开场",
      });
      expect(recorded.id).toContain(":");

      const app = createNarrativeMemoryRouter({ storage });
      const removed = await app.request(
        `http://localhost/api/books/book-1/narrative-memory/rejections/${encodeURIComponent(recorded.id)}`,
        { method: "DELETE" },
      );
      expect(removed.status).toBe(200);
      expect(await removed.json()).toEqual({
        ok: true,
        id: recorded.id,
        summary: "已撤销该条否决记录，后续需要时可再次提示。",
      });

      // 撤销后查询为空；再删一次 404。
      const after = await (await app.request("http://localhost/api/books/book-1/narrative-memory/rejections")).json() as any;
      expect(after.total).toBe(0);
      const again = await app.request(
        `http://localhost/api/books/book-1/narrative-memory/rejections/${encodeURIComponent(recorded.id)}`,
        { method: "DELETE" },
      );
      expect(again.status).toBe(404);
      expect(await again.json()).toEqual({ ok: false, error: "not-found", summary: "找不到这条否决记录。" });
    } finally {
      storage.close();
    }
  });

  it("DELETE 不跨书：用错 bookId 删同 id 返回 404，原记录仍在", async () => {
    const storage = await createStorage();
    runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
    try {
      const { recordAuthorRejection } = await import("../engine/narrative-memory/author-rejections.js");
      const recorded = recordAuthorRejection(storage, {
        bookId: "book-1", kind: "writing-suggestion", text: "不要写后宫线",
      });
      const app = createNarrativeMemoryRouter({ storage });
      const crossBook = await app.request(
        `http://localhost/api/books/book-2/narrative-memory/rejections/${encodeURIComponent(recorded.id)}`,
        { method: "DELETE" },
      );
      expect(crossBook.status).toBe(404);
      const stillThere = await (await app.request("http://localhost/api/books/book-1/narrative-memory/rejections")).json() as any;
      expect(stillThere.total).toBe(1);
    } finally {
      storage.close();
    }
  });
});
