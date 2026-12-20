/**
 * 知情边界路由：按实体 id / 经纬条目 id 回答「第 N 章时他知道什么、还不知道什么」。
 */

import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../engine/jingwei/repositories/section-repo.js";
import { rebuildNarrativeEntityIndex } from "../engine/narrative-entity/entity-index.js";
import { chapterContentFingerprint, ensureSettlementLedgerSchema } from "../engine/narrative-memory/settlement-idempotency.js";
import { ensureNarrativeMemorySchema } from "../engine/narrative-memory/storage.js";
import { chapterRelativePath, writeChapterIndex } from "../engine/writing-resource/chapter-layout.js";
import { createKnowledgeRouter } from "./knowledge.js";

let storage: StorageDatabase;
let tempDir: string;
const now = new Date("2026-09-01T00:00:00.000Z");
const iso = now.toISOString();
const base = "/api/books/book-1/narrative-memory/knowledge";

beforeEach(async () => {
  tempDir = join(tmpdir(), `novelfork-knowledge-route-${crypto.randomUUID()}`);
  await mkdir(tempDir, { recursive: true });
  storage = createStorageDatabase({ databasePath: join(tempDir, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  ensureNarrativeMemorySchema(storage);
  await seedBook("book-1");
});

async function seedBook(bookId: string) {
  await createBookRepository(storage).create({ id: bookId, name: "知情路由", jingweiMode: "dynamic", currentChapter: 1, createdAt: now, updatedAt: now });
  await createStoryJingweiSectionRepository(storage).create({
    id: `sec-${bookId}`, bookId, key: "characters", name: "角色", description: "", icon: null, order: 0, enabled: true,
    showInSidebar: true, participatesInAi: true, defaultVisibility: "tracked", fieldsJson: [], builtinKind: "characters",
    sourceTemplate: null, createdAt: now, updatedAt: now,
  });
}

afterEach(async () => {
  storage.close();
  await rm(tempDir, { recursive: true, force: true });
});

async function character(title: string, aliases: string[] = [], bookId = "book-1"): Promise<string> {
  const created = await createStoryJingweiEntryRepository(storage).create({
    id: crypto.randomUUID(), bookId, sectionId: `sec-${bookId}`, title, contentMd: "", category: "characters",
    fields: {}, customFields: {}, tags: [], aliases, relatedChapterNumbers: [], relatedEntryIds: [],
    visibilityRule: { type: "tracked" }, participatesInAi: true, tokenBudget: null, layer: "dynamic",
    status: "confirmed", createdAt: now, updatedAt: now,
  });
  return created.id;
}

function event(id: string, chapter: number, subject: string, object: string, status = "applied") {
  storage.sqlite.prepare(`
    INSERT INTO narrative_event (id, book_id, chapter_number, event_type, subject, predicate, object, evidence_text,
      confidence, source, status, risk_level, subject_entry_id, object_entry_id, created_at)
    VALUES (?, 'book-1', ?, 'character_state_changed', ?, '变化', ?, '证据', 0.9, 'settle', ?, 'low', NULL, NULL, ?)
  `).run(id, chapter, subject, object, status, iso);
}

function fact(id: string, subject: string, predicate: string, object: string, category: string, chapter: number, sourceId: string | null = null) {
  storage.sqlite.prepare(`
    INSERT INTO narrative_fact (id, book_id, subject, predicate, object, category, layer, confidence, source_type,
      source_id, source_chapter, evidence_text, valid_from_chapter, valid_until_chapter, created_at, updated_at)
    VALUES (?, 'book-1', ?, ?, ?, ?, 'dynamic', 0.85, ?, ?, ?, ?, ?, NULL, ?, ?)
  `).run(id, subject, predicate, object, category, sourceId ? "event" : "manual", sourceId, chapter, `证据-${id}`, chapter, iso, iso);
}

async function get(path: string) {
  const res = await createKnowledgeRouter({ storage, resolveBookRoot: () => join(tempDir, "book-1") }).request(`${base}${path}`);
  return { status: res.status, body: await res.json() as any };
}

async function writeSource(number: number, content: string) {
  const root = join(tempDir, "book-1");
  const fileName = chapterRelativePath("卷01", number, "雨夜");
  await mkdir(join(root, "chapters", "卷01"), { recursive: true });
  const path = join(root, "chapters", fileName);
  await writeFile(path, content, "utf8");
  await writeChapterIndex(root, [{ number, title: "雨夜", fileName, updatedAt: iso, wordCount: content.length }]);
  ensureSettlementLedgerSchema(storage);
  storage.sqlite.prepare(`
    INSERT INTO narrative_chapter_settlement (book_id, chapter_number, content_fingerprint, settled_at, settlement_count, event_ids_json)
    VALUES ('book-1', ?, ?, ?, 1, '[]')
  `).run(number, chapterContentFingerprint(content), iso);
  return path;
}

describe("知情边界路由", () => {
  it("参数校验：缺实体参数 400、非法章号 400", async () => {
    expect((await get("")).status).toBe(400);
    expect((await get("?entityId=ent:book-1:x&chapter=0")).status).toBe(400);
    expect((await get("?entityId=ent:book-1:x&chapter=abc")).status).toBe(400);
  });

  it("角色视角拒绝缺失、歧义、越界及其他投影的参数；失败响应也不可缓存", async () => {
    const app = createKnowledgeRouter({ storage });
    const query = "perspective=pov&entryId=x";
    for (const params of [
      query, ...["", "latest", "0", "-1", "2.2", "0x2", "2e2", "9007199254740992"].map((value) => `${query}&chapter=${value}`),
      "perspective=pov&chapter=2", "perspective=pov&chapter=2&entryId=%20", "perspective=reader&entryId=x",
      "perspective=&entryId=x", "perspective=author&perspective=pov&entryId=x&chapter=2",
      `${query}&chapter=2&entityId=ent`, `${query}&chapter=2&entryId=y`, `${query}&chapter=2&chapter=3`,
      "entryId=x&observer=reader", "entryId=x&pov=y", "entryId=x&asOfChapter=2",
      `${query}&chapter=2&includeHistory=1`, `${query}&chapter=2&includeHistory=0`,
      "entryId=x&includeHistory=true", "entryId=x&includeHistory=1&includeHistory=1", "entryId=x&entityId=y&includeHistory=1",
      ...["", "%20", "2e2", "0x2"].map((value) => `entryId=x&includeHistory=1&chapter=${value}`),
    ]) {
      const response = await app.request(`${base}?${params}`);
      expect(response.status, params).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toMatchObject({ error: "invalid-input", explanation: { suggestedAction: expect.any(String) } });
    }
  });

  it("角色按知情章回看；作者按真实来源章定位，未核验、歧义或失效证据不给原句", async () => {
    const entryId = await character("顾川", ["暮年别名"]);
    await character("许穗");
    const text = "顾川去了南港。此时许穗已背叛他。起雾了。起雾了。";
    const path = await writeSource(2, text);
    event("visit", 2, "顾川", "南港");
    fact("port", "顾川", "所在", "南港", "location", 2, "visit");
    fact("secret", "许穗", "背叛", "顾川", "world_fact", 2);
    fact("fog", "顾川", "看见", "大雾", "world_fact", 2);
    fact("later", "顾川", "所在", "北港", "location", 8);
    storage.sqlite.prepare("UPDATE narrative_fact SET evidence_text = ?, object_entry_id = 'port-binding' WHERE id = 'port'").run("顾川去了南港。此时许穗已背叛他。");
    storage.sqlite.prepare("UPDATE narrative_fact SET evidence_text = '起雾了。' WHERE id = 'fog'").run();
    storage.sqlite.prepare("UPDATE narrative_fact SET evidence_text = '此时许穗已背叛他。' WHERE id = 'secret'").run();
    rebuildNarrativeEntityIndex(storage, "book-1");
    storage.sqlite.prepare("UPDATE narrative_knowledge SET knows_from = 4 WHERE fact_ref = 'port'").run();
    storage.sqlite.prepare("UPDATE narrative_fact SET slot_key = NULL").run();
    storage.sqlite.exec("PRAGMA query_only = ON");

    const query = `?entryId=${entryId}&perspective=pov`;
    expect((await get(`${query}&chapter=3`)).body.knows.map((row: { factId: string }) => row.factId)).toEqual(["fog"]);
    const expected = {
      ok: true, status: "ok", perspective: "pov", chapter: 4, knows: [
        { factId: "fog", subject: "顾川", predicate: "看见", object: "大雾", category: "world_fact", chapter: 2, sourceChapter: 2, chapterAvailable: true },
        { factId: "port", subject: "顾川", predicate: "所在", object: "南港", category: "location", chapter: 4, sourceChapter: 2, chapterAvailable: true },
      ],
    };
    expect((await get(`${query}&chapter=4`)).body).toEqual(expected);
    const byEntity = await createKnowledgeRouter({ storage, resolveBookRoot: () => join(tempDir, "book-1") })
      .request(`${base}?entityId=ent:book-1:${entryId}&chapter=4&perspective=pov`);
    expect(byEntity.headers.get("cache-control")).toBe("no-store");
    expect(await byEntity.json()).toEqual(expected);
    const unbound = await createKnowledgeRouter({ storage }).request(`${base}${query}&chapter=4`);
    expect(await unbound.json()).toMatchObject({ knows: [{ factId: "fog", chapterAvailable: false }] });
    const author = (await get(`?entryId=${entryId}&chapter=4&perspective=author`)).body;
    expect(author.knows[0]).not.toHaveProperty("quote");
    expect(author.knows[1]).toMatchObject({ chapter: 4, sourceChapter: 2, chapterAvailable: true, quote: "顾川去了南港。此时许穗已背叛他。" });
    expect(author.unaware[0]).toMatchObject({ factId: "secret", sourceChapter: 2, chapterAvailable: true, quote: "此时许穗已背叛他。" });
    expect((await get(`${query}&chapter=8`)).body.knows[1]).toMatchObject({ factId: "later", chapterAvailable: false });
    expect((await get(`${query}&chapter=4`)).body).toEqual(expected);

    await writeFile(path, `${text}后文修改。`, "utf8");
    const stale = (await get(`${query}&chapter=4`)).body;
    expect(stale.knows.map((row: { factId: string }) => row.factId)).toEqual(["fog"]);
    const staleAuthor = (await get(`?entryId=${entryId}&chapter=4`)).body;
    expect(staleAuthor.unaware[0]).not.toHaveProperty("quote");
    expect(staleAuthor.state).toEqual([]);
  });

  it("只有作者显式请求可见真实历史；核验来源不以知情章替代，过期证据不可重用", async () => {
    const entryId = await character("顾川");
    const path = await writeSource(2, "顾川去了南港。");
    event("visit", 2, "顾川", "南港");
    fact("old", "顾川", "所在", "南港", "location", 2, "visit");
    fact("new", "顾川", "所在", "北港", "location", 6);
    storage.sqlite.exec("UPDATE narrative_fact SET evidence_text = '顾川去了南港。', valid_until_chapter = 6 WHERE id = 'old'");
    rebuildNarrativeEntityIndex(storage, "book-1");
    storage.sqlite.exec("UPDATE narrative_knowledge SET knows_from = 4 WHERE fact_ref = 'old'; PRAGMA query_only = ON");
    const query = `?entryId=${entryId}&includeHistory=1`;
    expect((await get(`?entryId=${entryId}`)).body).not.toHaveProperty("history");
    expect((await get(`${query}&chapter=3`)).body.history).toEqual([]);
    const at4 = (await get(`${query}&perspective=author&chapter=4`)).body;
    expect(at4.history).toEqual([{ ...at4.knows[0], current: true }]);
    expect(at4.history[0]).toMatchObject({ factId: "old", chapter: 4, sourceChapter: 2, chapterAvailable: true, quote: "顾川去了南港。" });
    const latest = (await get(query)).body;
    expect(latest.history).toEqual([
      { ...at4.history[0], current: false, validUntilChapter: 6 }, { ...latest.knows[0], current: true },
    ]);
    const restricted = await get(`${query}&perspective=pov&chapter=6`);
    expect(restricted.status).toBe(400);
    expect(restricted.body).not.toHaveProperty("history");
    const unbound = await createKnowledgeRouter({ storage }).request(`${base}${query}&chapter=4`);
    expect(await unbound.json()).toMatchObject({ history: [] });
    await writeFile(path, "南港之行被取消了。", "utf8");
    expect((await get(query)).body.history).toEqual([{ ...latest.knows[0], current: true }]);
  });

  it("跨书同名、名字代 ID、未来首次出场、非角色及歧义绑定均不回退作者数据", async () => {
    const lin = await character("林舟", ["阿舟"]);
    const other = await character("林海");
    await seedBook("book-2");
    const foreign = await character("林舟", [], "book-2");
    fact("home", "林舟", "目击", "雨夜", "world_fact", 1);
    fact("foreign", "林舟", "位置", "别书密室", "location", 1);
    storage.sqlite.prepare("UPDATE narrative_fact SET book_id = 'book-2' WHERE id = 'foreign'").run();
    rebuildNarrativeEntityIndex(storage, "book-1");
    rebuildNarrativeEntityIndex(storage, "book-2");
    // 旧索引纵使残留跨书 fact_ref，也不能把另一本书的同名角色事实上屏。
    storage.sqlite.prepare(`
      INSERT INTO narrative_knowledge (id, book_id, knower_id, fact_kind, fact_ref, knows_from, certainty, recorded_at)
      VALUES ('broken', 'book-1', ?, 'fact', 'foreign', 1, 'knows', 1)
    `).run(`ent:book-1:${lin}`);
    const query = "?chapter=2&perspective=pov&";
    const empty = { ok: true, perspective: "pov", chapter: 2, status: "empty", reason: "no-knowledge", explanation: expect.any(Object), knows: [] };
    for (const selector of [`entryId=${foreign}`, `entityId=ent:book-2:${foreign}`, "entryId=林舟", "entityId=阿舟", `entityId=${lin}`, `entryId=${other}`]) {
      expect((await get(query + selector)).body).toEqual(empty);
    }
    const own = `${query}entryId=${lin}`;
    expect((await get(own)).body.knows.map((row: { factId: string }) => row.factId)).toEqual(["home"]);
    const author = `?chapter=2&entryId=${lin}&includeHistory=1`;
    expect((await get(author)).body.history.map((row: { factId: string }) => row.factId)).toEqual(["home"]);
    storage.sqlite.prepare("UPDATE narrative_entity SET first_chapter = 3 WHERE entry_id = ?").run(lin);
    expect((await get(own)).body).toEqual(empty);
    const future = (await get(author)).body;
    expect(future).toMatchObject({ status: "empty", reason: "entity-not-found" });
    expect(future).not.toHaveProperty("history");
    storage.sqlite.prepare("UPDATE narrative_entity SET first_chapter = 1, entity_type = 'location' WHERE entry_id = ?").run(lin);
    expect((await get(own)).body).toEqual(empty);
    storage.sqlite.prepare("UPDATE narrative_entity SET entity_type = 'character' WHERE entry_id = ?").run(lin);
    storage.sqlite.prepare("UPDATE narrative_entity SET entry_id = ? WHERE entry_id = ?").run(lin, other);
    expect((await get(own)).body).toEqual(empty);
    expect((await get(author)).body).toMatchObject({ status: "empty", reason: "entity-not-found" });
  });

  it("知情和事实截止章均排除；失效来源事件、猜测、结构信息与后来的证据不越界", async () => {
    const entry = await character("林舟");
    event("deferred", 7, "林舟", "未来事件");
    event("withdrawn", 1, "林舟", "已撤销");
    fact("deferred", "林舟", "事件", "未来事件", "world_fact", 1, "deferred");
    fact("withdrawn", "林舟", "事件二", "已撤销", "world_fact", 1, "withdrawn");
    for (const id of ["expired", "forgotten", "future", "late-source", "suspect", "reference", "undated", "no-source"]) {
      fact(id, "林舟", id, id, "world_fact", 1);
    }
    fact("hook", "林舟", "埋设", "未来伏笔", "hook", 1);
    fact("timeline", "林舟", "推进", "故事规划", "timeline", 1);
    fact("relationship", "林舟", "认识", "陈白", "relationship", 1);
    rebuildNarrativeEntityIndex(storage, "book-1");
    storage.sqlite.exec(`
      UPDATE narrative_event SET status = 'rejected' WHERE id = 'withdrawn';
      UPDATE narrative_fact SET valid_until_chapter = 3 WHERE id = 'expired';
      UPDATE narrative_fact SET valid_from_chapter = 7 WHERE id = 'future';
      UPDATE narrative_fact SET source_chapter = 2 WHERE id = 'late-source';
      UPDATE narrative_fact SET source_chapter = NULL WHERE id IN ('undated', 'no-source');
      UPDATE narrative_fact SET valid_from_chapter = NULL WHERE id = 'undated';
      UPDATE narrative_fact SET layer = 'reference' WHERE id = 'reference';
      UPDATE narrative_knowledge SET knows_until = 3 WHERE fact_ref = 'forgotten';
      UPDATE narrative_knowledge SET certainty = 'suspects' WHERE fact_ref = 'suspect';
    `);
    const query = `?perspective=pov&entryId=${entry}&chapter=`;
    const before = (await get(`${query}2`)).body;
    expect(before.knows.map((row: { factId: string }) => row.factId)).toEqual(["expired", "forgotten", "no-source", "relationship"]);
    const after = (await get(`${query}3`)).body;
    expect(after.knows.map((row: { factId: string }) => row.factId)).toEqual(["no-source", "relationship"]);
    expect(after.knows[0]).not.toHaveProperty("sourceChapter");
    const { history } = (await get(`?entryId=${entry}&chapter=3&includeHistory=1`)).body;
    expect(history.map((row: { factId: string }) => row.factId)).toEqual(["expired", "forgotten", "no-source", "relationship"]);
    expect(history[0]).toMatchObject({ current: false, validUntilChapter: 3 });
    expect(history[1]).toMatchObject({ current: false, knowsUntil: 3 });
  });

  it("缺表与失败均不泄露作者数据，纯读请求不补建表", async () => {
    const bare = createStorageDatabase({ databasePath: ":memory:" });
    const url = `${base}?perspective=pov&entryId=x&chapter=1`;
    try {
      bare.sqlite.exec("PRAGMA query_only = ON");
      const missing = await createKnowledgeRouter({ storage: bare }).request(url);
      expect(await missing.json()).toEqual({
        ok: true, perspective: "pov", chapter: 1, status: "empty", reason: "schema-missing", explanation: expect.any(Object), knows: [],
      });
    } finally {
      bare.close();
    }
    const failure = await createKnowledgeRouter({ storage, resolveBookRoot() { throw new Error("秘密书根"); } }).request(url);
    expect(failure.status).toBe(500);
    expect(await failure.text()).not.toContain("秘密书根");
  });

  it("索引为空与实体不存在时给带 explanation 的空状态", async () => {
    const empty = await get("?entityId=ent:book-1:x");
    expect(empty.body).toMatchObject({ ok: true, status: "empty", reason: "index-empty" });
    expect(empty.body.explanation.suggestedAction).toContain("结算");

    await character("薛行之");
    const fang = await character("方工");
    rebuildNarrativeEntityIndex(storage, "book-1");
    const notFound = await get("?entityId=ent:book-1:ghost");
    expect(notFound.body).toMatchObject({ status: "empty", reason: "entity-not-found" });

    const xue = await get(`?entryId=${fang}`);
    expect(xue.body.status).toBe("ok");
    expect(xue.body.notice.whatHappened).toContain("方工");
    expect(xue.body.knows).toEqual([]);
  });

  it("按实体与经纬条目 id 出「知道 / 不知道 / 现状」，按章截断", async () => {
    const xue = await character("薛行之", ["薛小爷"]);
    const fang = await character("方工");
    event("ev-1", 3, "薛行之", "筑基");
    event("ev-2", 6, "方工", "金丹", "pending");
    fact("f-state", "薛行之", "境界", "筑基", "character_state", 3, "ev-1");
    fact("f-secret", "方工", "身份", "内鬼", "world_fact", 5);
    fact("f-pending", "方工", "境界", "金丹", "character_state", 6, "ev-2");
    rebuildNarrativeEntityIndex(storage, "book-1");

    const at4 = await get(`?entityId=${encodeURIComponent(`ent:book-1:${xue}`)}&chapter=4`);
    expect(at4.body).toMatchObject({ ok: true, status: "ok", chapter: 4 });
    expect(at4.body.entity.id).toBe(`ent:book-1:${xue}`);
    expect(at4.body.knows.map((row: any) => row.factId)).toEqual(["f-state"]);
    expect(at4.body.state).toEqual([{ fluent: "境界", value: "筑基", chapter: 3 }]);
    expect(at4.body.unaware).toEqual([]);

    const at7 = await get(`?entityId=${encodeURIComponent(`ent:book-1:${xue}`)}&chapter=7`);
    // 薛行之不知道「方工是内鬼」；pending 事件不是已确认事实，既不算他知道、也不算禁忌候选
    expect(at7.body.unaware.map((row: any) => row.factId)).toEqual(["f-secret"]);

    const byEntry = await get(`?entryId=${fang}&chapter=7`);
    // 方工本人知道自己是内鬼（manual 事实在场）；「薛行之筑基」他不在场；pending 事实两列都不出现
    expect(byEntry.body.knows.map((row: any) => row.factId)).toEqual(["f-secret"]);
    expect(byEntry.body.unaware.map((row: any) => row.factId)).toEqual(["f-state"]);
  });

  it("按章回放保留当时的境界，至今只返回同一状态的最新事实", async () => {
    const xue = await character("薛行之");
    event("ev-1", 3, "薛行之", "筑基");
    fact("f-state", "薛行之", "境界", "筑基", "character_state", 3, "ev-1");
    fact("f-later", "薛行之", "境界", "金丹", "character_state", 12);
    rebuildNarrativeEntityIndex(storage, "book-1");

    const query = `?entityId=${encodeURIComponent(`ent:book-1:${xue}`)}`;
    const latest = await get(query);
    expect(latest.body.chapter).toBeNull();
    expect(latest.body.knows.map((row: { factId: string }) => row.factId)).toEqual(["f-later"]);
    expect(latest.body.state).toEqual([{ fluent: "境界", value: "金丹", chapter: 12 }]);

    // 先查「至今」不能删改历史；第 12 章才生效的新状态不得提前泄露。
    const before = await get(`${query}&chapter=11`);
    expect(before.body.knows.map((row: { factId: string }) => row.factId)).toEqual(["f-state"]);
    expect(before.body.state).toEqual([{ fluent: "境界", value: "筑基", chapter: 3 }]);
    const transition = await get(`${query}&chapter=12`);
    expect(transition.body.knows).toEqual(latest.body.knows);
    expect(transition.body.state).toEqual(latest.body.state);
  });
});
