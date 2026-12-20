/**
 * 知情边界通道：出场角色的「现状 + 写作禁忌」注入写作上下文。
 *
 * 本组测试盯住：
 * 1. 内容：现状取状态流水最新值，禁忌取「他不在场」的已确认事实；注入带派生来源标注；
 * 2. 可见章：写第 N 章只能看到第 N-1 章及之前；
 * 3. 归并：别名 → 同一实体；非 character 实体不出卡；归并不到实体不出卡；
 * 4. 预算：实体数 / 每实体现状 / 每实体禁忌三档通道内自裁，超通道打包预算时被全局裁剪。
 */

import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { createBookRepository } from "../../jingwei/repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../../jingwei/repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../../jingwei/repositories/section-repo.js";
import { rebuildNarrativeEntityIndex } from "../../narrative-entity/entity-index.js";
import { createWorldBeliefEvent } from "../../world-map/world-beliefs.js";
import { persistNarrativeEvents } from "../events.js";
import { packNarrativeContext } from "../budget.js";
import { buildNarrativeContext } from "../build-narrative-context.js";
import { ensureNarrativeMemorySchema } from "../storage.js";
import type { NarrativeContextCard } from "../types.js";
import { createKnowledgeChannel } from "./knowledge-channel.js";

let storage: StorageDatabase;
let tempDir: string;
const now = new Date("2026-09-01T00:00:00.000Z");
const iso = now.toISOString();

beforeEach(async () => {
  tempDir = join(tmpdir(), `novelfork-knowledge-channel-${crypto.randomUUID()}`);
  await mkdir(tempDir, { recursive: true });
  storage = createStorageDatabase({ databasePath: join(tempDir, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  ensureNarrativeMemorySchema(storage);
  await createBookRepository(storage).create({ id: "book-1", name: "知情通道", jingweiMode: "dynamic", currentChapter: 1, createdAt: now, updatedAt: now });
  await createStoryJingweiSectionRepository(storage).create({
    id: "sec-characters", bookId: "book-1", key: "characters", name: "角色", description: "", icon: null, order: 0, enabled: true,
    showInSidebar: true, participatesInAi: true, defaultVisibility: "tracked", fieldsJson: [], builtinKind: "characters",
    sourceTemplate: null, createdAt: now, updatedAt: now,
  });
  await createStoryJingweiSectionRepository(storage).create({
    id: "sec-locations", bookId: "book-1", key: "locations", name: "地点", description: "", icon: null, order: 1, enabled: true,
    showInSidebar: true, participatesInAi: true, defaultVisibility: "tracked", fieldsJson: [], builtinKind: "locations",
    sourceTemplate: null, createdAt: now, updatedAt: now,
  });
});

afterEach(async () => {
  storage.close();
  await rm(tempDir, { recursive: true, force: true });
});

async function entry(title: string, category: string, aliases: string[] = []): Promise<string> {
  const created = await createStoryJingweiEntryRepository(storage).create({
    id: crypto.randomUUID(), bookId: "book-1", sectionId: `sec-${category}`, title, contentMd: "", category,
    fields: {}, customFields: {}, tags: [], aliases, relatedChapterNumbers: [], relatedEntryIds: [],
    visibilityRule: { type: "tracked" }, participatesInAi: true, tokenBudget: null, layer: "dynamic",
    status: "confirmed", createdAt: now, updatedAt: now,
  });
  return created.id;
}

function event(id: string, chapter: number, subject: string, object: string) {
  storage.sqlite.prepare(`
    INSERT INTO narrative_event (id, book_id, chapter_number, event_type, subject, predicate, object, evidence_text,
      confidence, source, status, risk_level, subject_entry_id, object_entry_id, created_at)
    VALUES (?, 'book-1', ?, 'character_state_changed', ?, '变化', ?, '证据', 0.9, 'settle', 'applied', 'low', NULL, NULL, ?)
  `).run(id, chapter, subject, object, iso);
}

function fact(id: string, subject: string, predicate: string, object: string, category: string, chapter: number, sourceId: string | null = null) {
  storage.sqlite.prepare(`
    INSERT INTO narrative_fact (id, book_id, subject, predicate, object, category, layer, confidence, source_type,
      source_id, source_chapter, evidence_text, valid_from_chapter, valid_until_chapter, created_at, updated_at)
    VALUES (?, 'book-1', ?, ?, ?, ?, 'dynamic', 0.85, ?, ?, ?, ?, ?, NULL, ?, ?)
  `).run(id, subject, predicate, object, category, sourceId ? "event" : "manual", sourceId, chapter, `证据-${id}`, chapter, iso, iso);
}

async function seed(): Promise<void> {
  await entry("薛行之", "characters", ["薛小爷"]);
  await entry("方工", "characters");
  await entry("沈遥", "characters");
  await entry("青云山", "locations");
  event("ev-1", 3, "薛行之", "筑基");
  fact("f-state-1", "薛行之", "境界", "筑基", "character_state", 3, "ev-1");
  fact("f-state-2", "薛行之", "位置", "青云山", "location", 4);
  fact("f-secret-1", "方工", "身份", "内鬼", "world_fact", 5);
  fact("f-rel-1", "沈遥与方工", "决裂", "两人翻脸", "relationship", 6);
  fact("f-later", "沈遥", "境界", "金丹", "character_state", 20);
  rebuildNarrativeEntityIndex(storage, "book-1");
}

async function runChannel(input: Parameters<ReturnType<typeof createKnowledgeChannel>["run"]>[0]) {
  return createKnowledgeChannel().run(input);
}

it("多人同场按人保留各自判断，写第16章不提前纠正，也不混入原句秘密", async () => {
  await seed();
  // 公用样书中沈遥的第一条独立事实在第20章；本例补上目击章并重建身份索引。
  event("witness", 12, "沈遥", "在场");
  fact("first-seen", "沈遥", "位置", "桥头", "location", 12, "witness");
  rebuildNarrativeEntityIndex(storage, "book-1");
  const id = (name: string) => storage.sqlite.prepare<{ id: string }>("SELECT id FROM narrative_entity WHERE book_id = 'book-1' AND canonical_name = ?").get(name)!.id;
  const xu = { characterId: id("薛行之") };
  const shen = { characterId: id("沈遥") };
  const base = { bookId: "book-1", claim: { routeId: "bridge", passable: false }, evidenceText: "桥下的秘密", source: "witness" as const, action: "learn" as const };
  persistNarrativeEvents(storage, [
    createWorldBeliefEvent({ ...base, observer: shen, chapterNumber: 12 }),
    createWorldBeliefEvent({ ...base, observer: xu, chapterNumber: 13, id: "letter", source: "letter", action: "misbelief", claim: { routeId: "bridge", passable: true } }),
    createWorldBeliefEvent({ ...base, observer: xu, chapterNumber: 16, action: "correct", replacesEventId: "letter" }),
  ]);
  const read = async (currentChapter: number, staleChapters: number[] = []) => (await runChannel({ storage, bookId: "book-1", currentChapter, staleChapters, entities: ["薛小爷", "沈遥"] }))
    .cards.filter((card) => card.tags.includes("character-belief"));
  const before = await read(16);
  expect(before).toHaveLength(2);
  expect(before[0]?.content).toContain("可通行");
  expect(before[0]?.content).not.toMatch(/桥下|误信|沈遥|不可通行|内鬼/);
  expect(before[1]?.content).toContain("不可通行");
  expect(before[1]?.content).not.toMatch(/来信|薛行之|桥下/);
  const pack = await buildNarrativeContext({ storage, bookId: "book-1", purpose: "write_chapter", chapterNumber: 16,
    entities: ["薛小爷", "沈遥"], persistRetrievalLog: false });
  const beliefs = pack.cards.filter((card) => card.tags.includes("character-belief"));
  expect(beliefs.map((card) => card.title)).toEqual(expect.arrayContaining(["个人所信：薛行之", "个人所信：沈遥"]));
  expect(JSON.stringify(beliefs)).not.toMatch(/桥下|误信|misbelief|world-belief:v1/);
  expect((await read(17))[0]?.content).toContain("不可通行");
  expect((await read(17, [16]))[0]?.content).not.toContain("不可通行");
});
describe("knowledge channel 内容", () => {
  it("注入现状与禁忌；标注派生来源；别名归并为同一张卡", async () => {
    await seed();
    const result = await runChannel({ storage, bookId: "book-1", currentChapter: 10, entities: ["薛小爷", "薛行之"] });

    expect(result.status).not.toBe("skipped");
    expect(result.cards).toHaveLength(1);
    const card = result.cards[0]!;
    expect(card.channel).toBe("knowledge");
    expect(card.title).toBe("知情边界：薛行之");
    expect(card.content).toContain("境界：筑基");
    expect(card.content).toContain("所在：青云山");
    expect(card.content).toContain("写作禁忌");
    expect(card.content).toContain("方工 · 身份 → 内鬼");
    expect(card.content).toContain("沈遥与方工 · 决裂");
    expect(card.reason).toContain("narrative_knowledge");
    expect(card.reason).toContain("不是作者手填设定");
    expect(card.tags).toContain("derived");
    // 第 20 章的事实对第 10 章写作不可见
    expect(card.content).not.toContain("金丹");
  });

  it("旧稿位置只报上次确认，过期秘密不进禁忌，重结算后恢复", async () => {
    await entry("许穗", "characters");
    event("move", 3, "许穗", "新南港");
    event("secret", 3, "沈掌柜", "桥断");
    fact("old", "许穗", "位置", "南港", "location", 1);
    fact("new", "许穗", "位置", "新南港", "location", 3, "move");
    fact("secret", "沈掌柜", "目睹", "桥断", "world_fact", 3, "secret");
    fact("future", "许穗", "位置", "北港", "location", 4);
    rebuildNarrativeEntityIndex(storage, "book-1");
    const input = { storage, bookId: "book-1", currentChapter: 4, entities: ["许穗"] };
    const stale = await runChannel({ ...input, staleChapters: [3] });
    expect(stale.cards[0]?.content).toContain("上次确认");
    expect(stale.cards[0]?.content).toContain("南港");
    expect(stale.cards[0]?.content).not.toMatch(/新南港|桥断|北港|写作禁忌/u);
    const fresh = await runChannel({ ...input, staleChapters: [] });
    expect(fresh.cards[0]?.content).toContain("新南港");
    expect(fresh.cards[0]?.content).toContain("桥断");
    expect(fresh.cards[0]?.content).not.toContain("北港");
    const pack = await buildNarrativeContext({
      storage, bookId: "book-1", purpose: "write_chapter", chapterNumber: 4, entities: ["许穗"],
      staleSettlementChapters: [3], persistRetrievalLog: false,
    });
    expect(pack.cards.find((card) => card.channel === "knowledge")?.content).toContain("上次确认");
    expect(JSON.stringify(pack)).not.toMatch(/新南港|桥断|北港/u);
  });

  it("可见章与 state 通道同规则：写第 N 章只看到第 N-1 章", async () => {
    await seed();
    const at4 = await runChannel({ storage, bookId: "book-1", currentChapter: 4, entities: ["薛行之"] });
    // 能看见第 3 章的境界，看不见第 4 章的位置
    expect(at4.cards[0]!.content).toContain("境界：筑基");
    expect(at4.cards[0]!.content).not.toContain("青云山");

    const latest = await runChannel({ storage, bookId: "book-1", entities: ["薛行之"] });
    expect(latest.cards[0]!.content).toContain("所在：青云山");
  });

  it("写第 1 章没有前情：第 1 章旧稿结算出的现状与事实都不注入", async () => {
    await entry("薛行之", "characters", ["薛小爷"]);
    await entry("方工", "characters");
    // 第 1 章旧稿结算出来的状态与秘密
    event("ev-ch1", 1, "薛行之", "炼气");
    fact("f-ch1-state", "薛行之", "境界", "炼气", "character_state", 1, "ev-ch1");
    fact("f-ch1-secret", "方工", "身份", "内鬼", "world_fact", 1);
    rebuildNarrativeEntityIndex(storage, "book-1");

    const at1 = await runChannel({ storage, bookId: "book-1", currentChapter: 1, entities: ["薛行之"] });
    expect(at1.status).toBe("skipped");
    expect(at1.cards).toEqual([]);

    // 写第 2 章时第 1 章的内容是合法前情
    const at2 = await runChannel({ storage, bookId: "book-1", currentChapter: 2, entities: ["薛行之"] });
    expect(at2.cards[0]!.content).toContain("炼气");
  });

  it("非 character 实体与归并不到的名字不出卡", async () => {
    await seed();
    const result = await runChannel({ storage, bookId: "book-1", currentChapter: 10, entities: ["青云山", "不存在的人"] });
    expect(result.status).toBe("skipped");
    expect(result.cards).toHaveLength(0);
  });

  it("没有流水的实体靠「他不在场」反推也有禁忌卡", async () => {
    await seed();
    // 沈遥第 4 章没有自己的状态流水，但第 3 章「薛行之筑基」他不在场——他知道不了这件事
    const result = await runChannel({ storage, bookId: "book-1", currentChapter: 4, entities: ["沈遥"] });
    expect(result.status ?? "ok").toBe("ok");
    expect(result.cards).toHaveLength(1);
    expect(result.cards[0]!.title).toBe("知情边界：沈遥");
    expect(result.cards[0]!.content).toContain("薛行之 · 境界 → 筑基");
    expect(result.cards[0]!.content).not.toContain("现状");
  });
});

describe("knowledge channel 预算与裁剪", () => {
  it("实体上限：超出名单按顺序截断并告警", async () => {
    await seed();
    const result = await runChannel({ storage, bookId: "book-1", currentChapter: 21, entities: ["薛行之", "方工", "沈遥"], maxEntities: 2 });
    expect(result.cards.length).toBeLessThanOrEqual(2);
    const names = result.cards.map((card) => card.title.replace("知情边界：", ""));
    expect(names).not.toContain("沈遥");
    expect(result.warnings?.some((warning) => warning.includes("沈遥"))).toBe(true);
    expect(result.diagnostics?.droppedForEntityCap).toEqual(["沈遥"]);
  });

  it("每实体现状与禁忌限条数", async () => {
    await entry("多窍", "characters");
    for (let i = 1; i <= 6; i += 1) {
      fact(`f-duoqia-${i}`, "多窍", `方面${i}`, `值${i}`, "character_state", i);
    }
    for (let i = 1; i <= 5; i += 1) {
      fact(`f-secret-${i}`, "方工", `秘事${i}`, `第${i}桩`, "world_fact", i);
    }
    rebuildNarrativeEntityIndex(storage, "book-1");

    const result = await runChannel({ storage, bookId: "book-1", currentChapter: 21, entities: ["多窍"], statePerEntity: 2, unawarePerEntity: 1 });
    const card = result.cards[0]!;
    const stateLines = card.content.split("\n").filter((line) => /^- 方面/u.test(line));
    expect(stateLines).toHaveLength(2);
    // 状态流水按章取最新：第 6、5 章的在前
    expect(stateLines[0]).toContain("方面6");
    expect(stateLines[1]).toContain("方面5");
    const unawareLines = card.content.split("\n").filter((line) => /秘事/u.test(line));
    expect(unawareLines).toHaveLength(1);
    expect(unawareLines[0]).toContain("秘事5");
    expect(result.diagnostics?.caps).toEqual({ maxEntities: 6, statePerEntity: 2, unawarePerEntity: 1 });
  });

  it("全局打包：knowledge 卡片算入 knowledge 通道预算，超通道预算时被裁剪", async () => {
    const fat = (id: string, tokens: number): NarrativeContextCard => ({
      id,
      bookId: "book-1",
      sourceType: "fact",
      sourceId: id,
      channel: "knowledge",
      title: id,
      content: "密".repeat(tokens * 4),
      brief: id,
      tags: ["knowledge-boundary"],
      entities: [],
      priority: 60,
      importance: 65,
      accessCount: 0,
      reason: "test",
      estimatedTokens: tokens,
    });
    // 两档注入新口径：knowledge 属必带档，在 maxTokens=3000 下自动降档装入且不静默丢弃。
    const budget = packNarrativeContext([fat("k1", 1200), fat("k2", 1200), fat("k3", 1200)], { maxTokens: 3000 });
    expect(budget.injectedTokensByChannel.knowledge).toBeLessThanOrEqual(3000);
    expect(budget.degradedCards.length).toBeGreaterThanOrEqual(1);
    expect(budget.droppedCards).toHaveLength(0);
  });
});
