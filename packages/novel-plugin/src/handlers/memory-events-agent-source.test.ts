/**
 * T-29 叙述者 agent 抽取：agent 来源草案的风险分流。
 *
 * 产品决策（2026-12）：AI 写的东西直接生效，不再用待审状态拦住；拿不准时由 AI 在对话里
 * 用 AskUserQuestion 问作者。分流规则复用 classifyNarrativeEventRisk：
 * - agent 草案（含 canon/世界规则/关系变化等高风险）直接生效：与章后结算同一条路——归约器写 fact
 *   并把事件落 applied，而不是只把 status 写成 applied 却留下没有 fact 的悬空事件；
 *   riskLevel 仍如实标 high，供面板回看与撤销。
 * - 只有置信度过低（< 0.6）的草案留在待确认。
 * - manual 来源的既有语义不变：作者手动创建的一律 pending，不因本次改动被自动应用。
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { closeStorageDatabase, initializeStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureNarrativeMemorySchema, queryNarrativeFacts } from "../engine/narrative-memory/storage.js";
import { handleMemoryEvents } from "./lore-memory-boundary-handlers.js";

let root: string;
let storage: StorageDatabase;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "novelfork-t29-agent-drafts-"));
  await mkdir(root, { recursive: true });
  storage = initializeStorageDatabase({ databasePath: join(root, "novelfork.db") });
  storage.sqlite.exec(`CREATE TABLE IF NOT EXISTS book (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`);
  storage.sqlite.prepare(`INSERT INTO book (id, name, created_at, updated_at) VALUES ('book-1', '测试书籍', 0, 0)`).run();
  ensureNarrativeMemorySchema(storage);
});

afterEach(async () => {
  // 共享存储必须显式关闭，否则 Windows 上 sqlite 仍持有句柄，rm 会报 EBUSY。
  closeStorageDatabase();
  await rm(root, { recursive: true, force: true });
});

describe("T-29 agent 来源草案的风险分流", () => {
  it("低风险 agent 草案自动生效：事件落 applied，并真的写进了 narrative_fact", async () => {
    const result = await handleMemoryEvents({
      bookId: "book-1",
      action: "create",
      source: "agent",
      chapterNumber: 1,
      eventType: "location_changed",
      subject: "林舟",
      predicate: "抵达",
      object: "山门",
      evidenceText: "林舟抵达山门。",
      confidence: 0.9,
    }, storage);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const event = result.data.event as { id: string; status: string; source: string };
    expect(event.source).toBe("agent");
    expect(event.status).toBe("applied");

    // 关键：不能只是 status=applied 而 facts 里没有对应记录（悬空事件）。
    const facts = queryNarrativeFacts(storage, { bookId: "book-1", limit: 0 });
    expect(facts.some((fact) => fact.sourceId === event.id)).toBe(true);
  });

  it("高风险 agent 草案直接生效：事件落 applied、风险如实标 high，并写入 fact", async () => {
    const result = await handleMemoryEvents({
      bookId: "book-1",
      action: "create",
      source: "agent",
      chapterNumber: 1,
      eventType: "world_fact_introduced",
      subject: "山门",
      predicate: "规则",
      object: "外人入山者死",
      evidenceText: "守门人说外人入山者死。",
      confidence: 0.9,
    }, storage);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const event = result.data.event as { id: string; status: string; riskLevel: string };
    expect(event.status).toBe("applied");
    expect(event.riskLevel).toBe("high");
    const facts = queryNarrativeFacts(storage, { bookId: "book-1", limit: 0 });
    expect(facts.some((fact) => fact.sourceId === event.id)).toBe(true);
  });

  it("置信度过低的 agent 草案仍留待确认：只入库 pending，不写 fact", async () => {
    const result = await handleMemoryEvents({
      bookId: "book-1",
      action: "create",
      source: "agent",
      chapterNumber: 1,
      eventType: "world_fact_introduced",
      subject: "山门",
      predicate: "规则",
      object: "外人入山者死",
      evidenceText: "似乎听人说过外人入山者死。",
      confidence: 0.4,
    }, storage);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const event = result.data.event as { status: string };
    expect(event.status).toBe("pending");
    expect(queryNarrativeFacts(storage, { bookId: "book-1", limit: 0 })).toHaveLength(0);
  });

  it("agent 草案里未登记的新埋伏笔与伏笔回收交作者决定：不入库，作为伏笔建议返回并提示 AskUserQuestion", async () => {
    const result = await handleMemoryEvents({
      bookId: "book-1",
      action: "create",
      source: "agent",
      events: [
        { chapterNumber: 3, eventType: "hook_planted", subject: "古井异响", predicate: "埋设", object: "井底有光", evidenceText: "井底传来异响。", confidence: 0.9 },
        { chapterNumber: 3, eventType: "location_changed", subject: "林舟", predicate: "抵达", object: "古井", evidenceText: "林舟抵达古井。", confidence: 0.9 },
      ],
    }, storage);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.summary).toContain("AskUserQuestion");
    expect(result.data.suggestedForeshadows).toEqual([expect.objectContaining({ kind: "plant", name: "古井异响", chapterNumber: 3 })]);
    const hooks = storage.sqlite.prepare("SELECT COUNT(*) AS n FROM narrative_event WHERE event_type = 'hook_planted'").get() as { n: number };
    expect(hooks.n).toBe(0);
    const moved = storage.sqlite.prepare("SELECT status FROM narrative_event WHERE event_type = 'location_changed'").get() as { status: string };
    expect(moved.status).toBe("applied");
  });

  it("manual 来源语义不变：作者手建的仍是 pending，不会被自动应用", async () => {
    const result = await handleMemoryEvents({
      bookId: "book-1",
      action: "create",
      chapterNumber: 1,
      eventType: "location_changed",
      subject: "林舟",
      predicate: "抵达",
      object: "山门",
      evidenceText: "林舟抵达山门。",
      confidence: 0.9,
    }, storage);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const event = result.data.event as { status: string; source: string };
    expect(event.source).toBe("manual");
    expect(event.status).toBe("pending");
    expect(queryNarrativeFacts(storage, { bookId: "book-1", limit: 0 })).toHaveLength(0);
  });

  it("同一事件重复提交（改写后重新抽取）不抛数据库异常：复用已有记录，作者的裁决不被翻回", async () => {
    // 直接生效的事件：重复提交复用原记录，保持 applied，不重复归约出第二条 fact。
    const appliedDraft = {
      bookId: "book-1",
      action: "create" as const,
      source: "agent" as const,
      chapterNumber: 1,
      eventType: "world_fact_introduced" as const,
      subject: "山门",
      predicate: "规则",
      object: "外人入山者死",
      evidenceText: "守门人说外人入山者死。",
      confidence: 0.9,
    };
    const first = await handleMemoryEvents(appliedDraft, storage);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const appliedId = (first.data.event as { id: string; status: string }).id;
    expect((first.data.event as { status: string }).status).toBe("applied");
    const factsAfterFirst = queryNarrativeFacts(storage, { bookId: "book-1", limit: 0 }).length;
    const appliedAgain = await handleMemoryEvents(appliedDraft, storage);
    expect(appliedAgain.ok).toBe(true);
    if (!appliedAgain.ok) return;
    expect((appliedAgain.data.event as { status: string }).status).toBe("applied");
    expect(queryNarrativeFacts(storage, { bookId: "book-1", limit: 0 })).toHaveLength(factsAfterFirst);
    const appliedRows = storage.sqlite.prepare("SELECT COUNT(*) AS n FROM narrative_event WHERE id = ?").get(appliedId) as { n: number };
    expect(appliedRows.n).toBe(1);

    // 留在待确认的低置信草案被作者驳回后，重新提交不能把驳回翻回 pending。
    const lowConfidenceDraft = {
      ...appliedDraft,
      object: "外人入山需持令牌",
      evidenceText: "好像有人提过入山要令牌。",
      confidence: 0.4,
    };
    const pending = await handleMemoryEvents(lowConfidenceDraft, storage);
    expect(pending.ok).toBe(true);
    if (!pending.ok) return;
    const eventId = (pending.data.event as { id: string }).id;
    const rejected = await handleMemoryEvents({ bookId: "book-1", action: "reject", eventId }, storage);
    expect(rejected.ok).toBe(true);

    const again = await handleMemoryEvents(lowConfidenceDraft, storage);
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect((again.data.event as { id: string; status: string }).status).toBe("rejected");
    const rows = storage.sqlite.prepare("SELECT COUNT(*) AS n FROM narrative_event WHERE id = ?").get(eventId) as { n: number };
    expect(rows.n).toBe(1);

    // 同一批里重复两次也一样：只落一条。
    const batch = await handleMemoryEvents({
      bookId: "book-1",
      action: "create",
      source: "agent",
      events: [
        { chapterNumber: 2, eventType: "location_changed", subject: "林舟", predicate: "抵达", object: "后山", evidenceText: "林舟抵达后山。", confidence: 0.9 },
        { chapterNumber: 2, eventType: "location_changed", subject: "林舟", predicate: "抵达", object: "后山", evidenceText: "林舟抵达后山。", confidence: 0.9 },
      ],
    }, storage);
    expect(batch.ok).toBe(true);
    const chapter2 = storage.sqlite.prepare("SELECT COUNT(*) AS n FROM narrative_event WHERE book_id = 'book-1' AND chapter_number = 2").get() as { n: number };
    expect(chapter2.n).toBe(1);
  });
});
