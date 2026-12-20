import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createBookRepository } from "../jingwei/repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../jingwei/repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../jingwei/repositories/section-repo.js";
import { ensureNarrativeMemorySchema } from "../narrative-memory/storage.js";
import { loadWorldMap, saveWorldMap } from "./store.js";
import { createEmptyWorldMap, type WorldMapDocument } from "./types.js";
import { buildPreflightSpatialSummary } from "./spatial-memory-sync.js";
import {
  buildLocationMemoryProjection,
  syncUnplacedLocationsToTray,
} from "./location-memory-projection.js";

let tempDir: string;
let bookRoot: string;
let storage: StorageDatabase;

beforeEach(async () => {
  tempDir = join(tmpdir(), `novelfork-loc-memory-${crypto.randomUUID()}`);
  bookRoot = join(tempDir, "book-1");
  await mkdir(join(bookRoot, "story"), { recursive: true });
  await writeFile(join(bookRoot, "book.json"), JSON.stringify({ id: "book-1", title: "地图记忆测试" }), "utf8");
  storage = createStorageDatabase({ databasePath: join(tempDir, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  ensureNarrativeMemorySchema(storage);
});

afterEach(async () => {
  storage.close();
  await rm(tempDir, { recursive: true, force: true });
});

function addEvent(id: string, chapter: number, object: string, status = "applied", entryId?: string) {
  storage.sqlite.prepare(`
    INSERT INTO narrative_event (id, book_id, chapter_number, event_type, subject, predicate, object,
      source, status, confidence, risk_level, evidence_text, created_at, object_entry_id)
    VALUES (?, 'book-1', ?, 'location_changed', '沈砚', '抵达', ?, 'llm', ?, 1, 'low', '原句', ?, ?)
  `).run(id, chapter, object, status, id, entryId ?? null);
}

function addFact(id: string, chapter: number, subject: string, options: {
  entryId?: string; from?: number; until?: number; eventId?: string;
} = {}) {
  storage.sqlite.prepare(`
    INSERT INTO narrative_fact (id, book_id, subject, predicate, object, category, layer, confidence,
      source_type, source_chapter, source_id, evidence_text, valid_from_chapter, valid_until_chapter,
      subject_entry_id, created_at, updated_at)
    VALUES (?, 'book-1', ?, '水位', '上涨', 'location', 'dynamic', 1, 'event', ?, ?, '水漫堤岸', ?, ?, ?, ?, ?)
  `).run(id, subject, chapter, options.eventId ?? null, options.from ?? chapter, options.until ?? null,
    options.entryId ?? null, id, id);
}

const ports = (): WorldMapDocument => ({
  ...createEmptyWorldMap(),
  locations: [
    { id: "south", name: "南港", kind: "port" },
    { id: "new", name: "新南港", kind: "port" },
  ],
});

function query(map: WorldMapDocument, options: {
  locationId?: string; asOfChapter?: number; staleChapters?: readonly number[];
} = {}) {
  return buildLocationMemoryProjection({ storage, bookId: "book-1", map, ...options });
}

function ids(...args: Parameters<typeof query>) {
  return query(...args).map((memory) => [memory.locationId,
    memory.chapters.flatMap((chapter) => chapter.items.map((item) => item.id))]);
}

describe("地点记忆按身份和章节裁剪", () => {
  it("南港不命中新南港、复合文本或他书；地点 ID 可直接关联", () => {
    const map = ports();
    addEvent("new-event", 1, "新南港");
    addEvent("sentence", 1, "从新南港返回南港");
    addEvent("stable", 2, "south");
    addEvent("other-book", 2, "南港");
    storage.sqlite.prepare("UPDATE narrative_event SET book_id = 'book-2' WHERE id = 'other-book'").run();
    addFact("new-fact", 2, "新南港");
    expect(ids(map)).toEqual([["south", ["stable"]], ["new", ["new-event", "new-fact"]]]);
    expect(ids(map, { locationId: "south" })).toEqual([["south", ["stable"]]]);
  });

  it("跨区同名查单点也不猜；稳定条目 ID 压过旧名，未知绑定不串到另一区", () => {
    const map = createEmptyWorldMap();
    map.locations.push(
      { id: "east", name: "南港", kind: "port", regionId: "east-region", jingweiEntryId: "east-entry" },
      { id: "west", name: "南港", kind: "port", regionId: "west-region", jingweiEntryId: "west-entry" },
      { id: "bay", name: "西湾", kind: "port", jingweiEntryId: "bay-entry" },
    );
    addEvent("ambiguous", 1, "南港");
    addFact("ambiguous-fact", 2, "南港");
    addEvent("id-only", 2, "西湾", "applied", "east-entry");
    addEvent("other-entry", 2, "西湾", "applied", "another-entry");
    addFact("west-fact", 3, "西湾", { entryId: "west-entry" });
    expect(ids(map, { locationId: "east" })).toEqual([["east", ["id-only"]]]);
    expect(ids(map)).toEqual([["east", ["id-only"]], ["west", ["west-fact"]]]);
  });

  it("经纬改名保留旧地图名与唯一别名，别名冲突不回填，事件参与者按实体 ID 关联", async () => {
    const now = new Date();
    await createBookRepository(storage).create({
      id: "book-1", name: "地点记忆", jingweiMode: "dynamic", currentChapter: 3, createdAt: now, updatedAt: now,
    });
    await createStoryJingweiSectionRepository(storage).create({
      id: "sec", bookId: "book-1", key: "locations", name: "地点", description: "", icon: null, order: 1,
      enabled: true, showInSidebar: true, participatesInAi: true, defaultVisibility: "tracked", fieldsJson: [],
      builtinKind: null, sourceTemplate: null, createdAt: now, updatedAt: now,
    });
    await createStoryJingweiEntryRepository(storage).create({
      id: "entry-south", bookId: "book-1", sectionId: "sec", title: "安澜港", category: "locations",
      contentMd: "", fields: {}, customFields: {}, tags: [], aliases: ["旧码头", "新南港"],
      relatedChapterNumbers: [], relatedEntryIds: [], visibilityRule: { type: "tracked" }, participatesInAi: true,
      tokenBudget: null, layer: "canon", status: "confirmed", summaryMd: null, createdAt: now, updatedAt: now,
    });
    const map = ports();
    map.locations[0] = { ...map.locations[0]!, jingweiEntryId: "entry-south" };
    addEvent("alias", 1, "旧码头");
    addEvent("old", 1, "南港");
    addEvent("colliding", 2, "新南港");
    addFact("renamed", 2, "安澜港");
    addEvent("participant", 3, "旧地");
    storage.sqlite.prepare(`
      INSERT INTO narrative_entity (id, book_id, canonical_name, entity_type, aliases_json, entry_id, created_at, updated_at)
      VALUES ('entity-south', 'book-1', '安澜港', 'location', '["外港"]', 'entry-south', 1, 1)
    `).run();
    storage.sqlite.prepare(`
      INSERT INTO narrative_event_participant (book_id, event_id, entity_id, role)
      VALUES ('book-1', 'participant', 'entity-south', 'patient')
    `).run();
    addFact("entity-alias", 4, "外港");
    addEvent("entity-id", 5, "entity-south");
    const target = { locationId: "south" };
    expect(query(map, target)[0]?.locationName).toBe("安澜港");
    const expected = [["south", ["alias", "old", "renamed", "participant", "entity-alias", "entity-id"]]];
    expect(ids(map, target)).toEqual(expected);
    expect(ids(map)).toEqual(expected);
    expect(map.locations[0]?.name).toBe("南港");
  });

  it("截止章含零；失效事件、事实、派生锚点不参与回放，手标保留并提示，解除失效后只读恢复", () => {
    const map = ports();
    addEvent("first", 1, "南港");
    addEvent("old", 3, "新南港");
    addEvent("pending", 3, "新南港", "pending");
    addFact("old-fact", 3, "新南港");
    addFact("later-fact", 4, "南港");
    map.characterPins.push(
      { id: "derived", locationId: "new", chapterNumber: 3, characterName: "沈砚", source: "derived" },
      { id: "author", locationId: "south", chapterNumber: 3, characterName: "萧平", source: "author" },
      { id: "future", locationId: "new", chapterNumber: 9, characterName: "沈砚", source: "author" },
    );
    storage.sqlite.exec("PRAGMA query_only = ON");
    expect(query(map, { asOfChapter: 0 })).toEqual([]);
    expect(query(map, { locationId: "south", asOfChapter: 0 })[0]).toMatchObject({
      lastSeenChapter: null, latestStateSummary: null, openChanges: [], chapters: [],
    });
    const stale = { asOfChapter: 3, staleChapters: [3] };
    expect(ids(map, stale)).toEqual([["south", ["first", "author"]]]);
    expect(query(map, stale)[0]?.openChanges[0]).toContain("手标");
    expect(ids(map, { asOfChapter: 3, staleChapters: [] })).toEqual([
      ["south", ["first", "author"]], ["new", ["old", "pending", "old-fact", "derived"]],
    ]);
    expect(ids(map, { asOfChapter: 9, staleChapters: [3] })).toEqual([
      ["south", ["first", "author", "later-fact"]], ["new", ["future"]],
    ]);
  });

  it("失效章关闭的旧事实恢复为上次确认，作者独立记录不随结算失效", () => {
    const map = ports();
    addFact("before", 1, "南港", { until: 3 });
    addFact("after", 3, "新南港");
    addFact("manual", 3, "南港");
    storage.sqlite.prepare("UPDATE narrative_fact SET source_type = 'manual' WHERE id = 'manual'").run();
    expect(ids(map, { asOfChapter: 4, staleChapters: [3] })).toEqual([["south", ["before", "manual"]]]);
    expect(ids(map, { asOfChapter: 4 })).toEqual([["south", ["manual"]], ["new", ["after"]]]);
  });

  it("观察者专用事件即使命中稳定 ID，也不能通过普通事实、证据或待确认项带入地点记忆", () => {
    const map = ports();
    addEvent("ordinary", 1, "南港");
    addEvent("belief", 2, "旧地", "applied", "south");
    addEvent("pending-belief", 2, "新南港", "pending");
    addFact("belief-fact", 2, "南港");
    addFact("derived-fact", 2, "新南港", { eventId: "belief" });
    storage.sqlite.exec(`
      UPDATE narrative_event SET predicate = 'world-belief:v1', evidence_text = '专用证据' WHERE chapter_number = 2;
      UPDATE narrative_fact SET predicate = 'world-belief:v1' WHERE id = 'belief-fact';
    `);
    expect(ids(map)).toEqual([["south", ["ordinary"]]]);
    expect(query(map, { locationId: "new" })[0]).toMatchObject({
      lastSeenChapter: null, lastConfirmedChapter: null, latestStateSummary: null, openChanges: [], chapters: [],
    });
  });

  it("同一角色同章以手标为准，单查被覆盖地点也不回退到派生锚点", () => {
    const map = ports();
    map.characterPins.push(
      { id: "auto", locationId: "new", chapterNumber: 2, characterName: "沈砚", source: "derived" },
      { id: "hand", locationId: "south", chapterNumber: 2, characterName: "沈砚", source: "author" },
    );
    expect(ids(map)).toEqual([["south", ["hand"]]]);
    expect(ids(map, { locationId: "new" })).toEqual([["new", []]]);
    expect(query(map, { staleChapters: [2] })[0]).toMatchObject({
      lastSeenChapter: 2, lastConfirmedChapter: null, latestStateSummary: null,
    });
  });

  it("只读旧库没有条目列和实体表时仍按唯一名称回放，不补表或列", () => {
    const legacy = createStorageDatabase({ databasePath: join(tempDir, "legacy.db") });
    try {
      legacy.sqlite.exec(`
        CREATE TABLE narrative_event (id TEXT, book_id TEXT, chapter_number INTEGER, subject TEXT, predicate TEXT,
          object TEXT, status TEXT, evidence_text TEXT, created_at TEXT);
        INSERT INTO narrative_event VALUES ('saved', 'book-1', 1, '沈砚', '抵达', '南港', 'applied', '原句', '1');
        PRAGMA query_only = ON;
      `);
      const projection = buildLocationMemoryProjection({ storage: legacy, bookId: "book-1", map: ports() });
      expect(projection[0]?.chapters[0]?.items[0]?.id).toBe("saved");
    } finally {
      legacy.close();
    }
  });

  it("已生效摘要与最后出场、待确认分开；排除已拒绝事件及未生效、过期或依赖待确认事件的事实", () => {
    const map = ports();
    addEvent("pending", 3, "南港", "pending");
    addEvent("rejected", 4, "南港", "rejected");
    addFact("source-pending", 3, "南港", { eventId: "pending" });
    addFact("expired", 1, "南港", { until: 3 });
    addFact("future", 1, "南港", { from: 5 });
    const at3 = { asOfChapter: 3 };
    expect(ids(map, { asOfChapter: 2 })).toEqual([["south", ["expired"]]]);
    expect(ids(map, at3)).toEqual([["south", ["pending"]]]);
    expect(query(map, at3)[0]).toMatchObject({
      lastSeenChapter: 3, latestStateSummary: null, openChanges: ["第3章待确认：沈砚抵达南港"],
    });
    addEvent("known", 1, "南港");
    expect(query(map, { asOfChapter: 4 })[0]).toMatchObject({
      lastSeenChapter: 3, lastConfirmedChapter: 1, latestStateSummary: "第1章：沈砚抵达南港",
    });
  });
});

describe("location-memory-projection（章后地点入托盘 + 按章回看 + 写前复用同一投影）", () => {
  it("章后结算出现未落图新地点时自动写入待放置托盘（带来源章节与原文引句），幂等不重复", async () => {
    const baseDoc = createEmptyWorldMap();
    const rootMapId = baseDoc.maps[0]!.id;
    await saveWorldMap(bookRoot, {
      map: {
        ...baseDoc,
        locations: [
          {
            id: "loc-gate",
            name: "北门",
            kind: "city",
            placement: { mapId: rootMapId, pos: { u: 0.3, v: 0.4 } },
          },
        ],
      },
    });

    const first = await syncUnplacedLocationsToTray(bookRoot, {
      chapterNumber: 3,
      events: [
        {
          id: "ev-1",
          eventType: "location_change",
          subject: "沈砚",
          predicate: "潜入",
          object: "暗河鬼市",
          chapterNumber: 3,
          status: "applied",
          evidenceText: "沈砚掀开石板，顺着台阶潜入地底的暗河鬼市。",
        },
      ],
    });

    expect(first.updated).toBe(true);
    expect(first.addedTrayLocations).toHaveLength(1);
    expect(first.addedTrayLocations[0]?.name).toBe("暗河鬼市");

    const loaded = await loadWorldMap(bookRoot);
    const trayLoc = loaded.map.locations.find((loc) => loc.name === "暗河鬼市");
    expect(trayLoc).toBeDefined();
    expect(trayLoc?.placement).toBeUndefined();
    expect(trayLoc?.tags).toContain("第3章出场");
    expect(trayLoc?.summary).toContain("顺着台阶潜入地底的暗河鬼市");

    // 同一章重复同步完全幂等，不会塞第二条同名托盘地点
    const second = await syncUnplacedLocationsToTray(bookRoot, {
      chapterNumber: 3,
      events: [
        {
          id: "ev-1",
          eventType: "location_change",
          subject: "沈砚",
          predicate: "潜入",
          object: "暗河鬼市",
          chapterNumber: 3,
          status: "applied",
          evidenceText: "沈砚掀开石板，顺着台阶潜入地底的暗河鬼市。",
        },
      ],
    });
    expect(second.updated).toBe(false);
    expect((await loadWorldMap(bookRoot)).map.locations.filter((l) => l.name === "暗河鬼市")).toHaveLength(1);
  });

  it("按章回看与写前预检复用同一 buildLocationMemoryProjection：返回原句证据、上次出场状态与未闭合变化", async () => {
    const baseDoc = createEmptyWorldMap();
    const rootMapId = baseDoc.maps[0]!.id;
    await saveWorldMap(bookRoot, {
      map: {
        ...baseDoc,
        locations: [
          {
            id: "loc-bridge",
            name: "断魂桥",
            kind: "landmark",
            placement: { mapId: rootMapId, pos: { u: 0.5, v: 0.5 } },
          },
        ],
        characterPins: [
          {
            id: "pin-1",
            characterName: "沈砚",
            locationId: "loc-bridge",
            chapterNumber: 5,
            source: "author",
          },
        ],
      },
    });

    storage.sqlite.prepare(`
      INSERT INTO narrative_event (id, book_id, chapter_number, event_type, subject, predicate, object, source, status, confidence, risk_level, evidence_text, created_at)
      VALUES
        ('ev-2', 'book-1', 2, 'world_change', '断魂桥', '遭遇', '山洪冲毁东侧铁索', 'llm', 'applied', 0.92, 'medium', '暴雨倾盆，断魂桥东侧铁索在雷鸣中崩断。', '2026-09-28T00:00:00.000Z'),
        ('ev-5', 'book-1', 5, 'faction_event', '黑水帮', '封锁', '断魂桥', 'llm', 'pending', 0.65, 'high', '黑水帮在断魂桥头立起鹿角木栅盘查行人。', '2026-09-29T00:00:00.000Z')
    `).run();

    const loaded = await loadWorldMap(bookRoot);
    const singleProjection = buildLocationMemoryProjection({
      storage,
      bookId: "book-1",
      map: loaded.map,
      locationId: "loc-bridge",
      asOfChapter: 6,
    });

    expect(singleProjection).toHaveLength(1);
    const bridgeMem = singleProjection[0]!;
    expect(bridgeMem.locationName).toBe("断魂桥");
    expect(bridgeMem.lastSeenChapter).toBe(5);
    expect(bridgeMem.chapters.map((c) => c.chapterNumber)).toEqual([2, 5]);
    expect(bridgeMem.chapters[0]?.items[0]?.evidenceText).toContain("断魂桥东侧铁索在雷鸣中崩断");
    expect(bridgeMem.openChanges).toHaveLength(1);
    expect(bridgeMem.openChanges[0]).toContain("黑水帮");

    // preflight 空间简报直接复用同一投影，自动带上断魂桥的上次状态与未决变化
    const preflightSpatial = await buildPreflightSpatialSummary(bookRoot, {
      chapterNumber: 6,
      storage,
      bookId: "book-1",
    });
    expect(preflightSpatial).not.toBeNull();
    expect(preflightSpatial?.locationMemories).toHaveLength(1);
    expect(preflightSpatial?.locationMemories?.[0]?.lastSeenChapter).toBe(5);
    expect(preflightSpatial?.briefingText).toContain("断魂桥");
    expect(preflightSpatial?.briefingText).toContain("山洪冲毁东侧铁索");
  });
});
