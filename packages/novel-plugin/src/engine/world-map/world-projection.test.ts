/**
 * 三源合流投影（world-projection.ts）测试：
 * 经纬改名实时映射、叙事记忆位置流+作者手标覆盖、故事日瞬移与「与此同时」分身检测、
 * 角色势力归属免误报、势力动态外交时间切片、地点包含树跨层寻路与在场继承。
 */

import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createBookRepository } from "../jingwei/repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../jingwei/repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../jingwei/repositories/section-repo.js";
import { rebuildNarrativeEntityIndex } from "../narrative-entity/entity-index.js";
import { ensureNarrativeMemorySchema } from "../narrative-memory/storage.js";
import {
  buildSpatialBriefForChapter,
  findShortestPath,
  getLocationAncestors,
  getLocationDescendants,
  greatCircleDistanceKm,
  isLocationInside,
} from "./spatial-query.js";
import { resolveWorldProjection } from "./world-projection.js";
import { createEmptyWorldMap, type WorldMapDocument, type WorldRouteEdge } from "./types.js";

let storage: StorageDatabase;
let tempDir: string;
const now = new Date("2026-09-01T00:00:00.000Z");
const isoMs = now.getTime();

beforeEach(async () => {
  tempDir = join(tmpdir(), `novelfork-world-projection-${crypto.randomUUID()}`);
  await mkdir(tempDir, { recursive: true });
  storage = createStorageDatabase({ databasePath: join(tempDir, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  await createBookRepository(storage).create({
    id: "book-1", name: "投影测试", jingweiMode: "dynamic", currentChapter: 1, createdAt: now, updatedAt: now,
  });
  let order = 0;
  for (const key of ["locations", "factions", "characters"]) {
    await createStoryJingweiSectionRepository(storage).create({
      id: `sec-${key}`, bookId: "book-1", key, name: key, description: "", icon: null, order: order++, enabled: true,
      showInSidebar: true, participatesInAi: true, defaultVisibility: "tracked", fieldsJson: [], builtinKind: null,
      sourceTemplate: null, createdAt: now, updatedAt: now,
    });
  }
});

afterEach(async () => {
  storage.close();
  await rm(tempDir, { recursive: true, force: true });
});

async function seedEntry(input: { id: string; title: string; category: string; aliases?: string[]; summaryMd?: string }) {
  return createStoryJingweiEntryRepository(storage).create({
    id: input.id, bookId: "book-1", sectionId: `sec-${input.category}`, title: input.title, contentMd: "",
    category: input.category, fields: {}, customFields: {}, tags: [], aliases: input.aliases ?? [],
    relatedChapterNumbers: [], relatedEntryIds: [],
    visibilityRule: { type: "tracked" }, participatesInAi: true, tokenBudget: null, layer: "canon",
    status: "confirmed", summaryMd: input.summaryMd ?? null, createdAt: now, updatedAt: now,
  });
}

function insertEntity(input: { id?: string; name: string; type: string; entryId?: string }): string {
  const id = input.id ?? `ent:book-1:${input.entryId ?? input.name}`;
  storage.sqlite.prepare(`
    INSERT INTO narrative_entity (id, book_id, canonical_name, entity_type, aliases_json, attrs_json, entry_id,
      first_chapter, last_chapter, lifecycle, source, confidence, created_at, updated_at)
    VALUES (?, 'book-1', ?, ?, '[]', '{}', ?, 1, 9, 'active', 'settlement', 1.0, ?, ?)
  `).run(id, input.name, input.type, input.entryId ?? null, isoMs, isoMs);
  return id;
}

function insertStateChange(input: { entityId: string; fluent: string; newValue: string; chapter: number; evidence?: string }) {
  storage.sqlite.prepare(`
    INSERT INTO narrative_state_change (id, book_id, entity_id, fluent, new_value, chapter_number, evidence_text, confidence, recorded_at)
    VALUES (?, 'book-1', ?, ?, ?, ?, ?, 1.0, ?)
  `).run(`st-${crypto.randomUUID()}`, input.entityId, input.fluent, input.newValue, input.chapter, input.evidence ?? null, isoMs);
}

function insertRelation(input: {
  subjectId: string; objectId: string; predicate: string; kind?: string; sentiment?: string;
  validFrom?: number | null; validTo?: number | null; evidence?: string;
}) {
  storage.sqlite.prepare(`
    INSERT INTO narrative_relation (id, book_id, subject_id, predicate, object_id, relation_kind, sentiment,
      valid_from, valid_to, source_event_id, evidence_text, confidence, recorded_at)
    VALUES (?, 'book-1', ?, ?, ?, ?, ?, ?, ?, NULL, ?, 1.0, ?)
  `).run(
    `rel-${crypto.randomUUID()}`, input.subjectId, input.predicate, input.objectId,
    input.kind ?? "relationship", input.sentiment ?? null,
    input.validFrom ?? null, input.validTo ?? null, input.evidence ?? null, isoMs,
  );
}

function insertTimeAnchor(input: { chapter: number; kind: string; expression: string; offsetDays?: number; calendarJson?: unknown }) {
  const anchorJson: Record<string, unknown> = {
    ...(input.offsetDays !== undefined ? { offsetDays: input.offsetDays } : {}),
    ...(input.calendarJson ? { calendar: input.calendarJson } : {}),
  };
  storage.sqlite.prepare(`
    INSERT INTO narrative_story_time_anchor (id, book_id, chapter_number, ordinal, kind, expression, evidence_text, anchor_json, confidence, created_at)
    VALUES (?, 'book-1', ?, 0, ?, ?, ?, ?, 0.9, ?)
  `).run(
    `anchor-${crypto.randomUUID()}`, input.chapter, input.kind, input.expression, input.expression,
    JSON.stringify(anchorJson), isoMs,
  );
}

function makeEdge(overrides: Partial<WorldRouteEdge> & Pick<WorldRouteEdge, "id" | "fromLocationId" | "toLocationId">): WorldRouteEdge {
  return { bidirectional: true, distance: 100, terrain: "road", ...overrides };
}

/**
 * 基准地图：A 青云城 —100km— C 苍澜港；D 天剑宗（敌对 fac-f2）。
 * fac-f1 青云宗控制 A/C，与 fac-f2 静态交战。
 */
function makeBaseMap(entries: { entryA?: string; entryC?: string; entryF1?: string; entryF2?: string } = {}): WorldMapDocument {
  const map = createEmptyWorldMap();
  map.locations.push(
    { id: "A", name: "青云城", kind: "city", x: 0, y: 0, ...(entries.entryA ? { jingweiEntryId: entries.entryA } : {}) },
    { id: "C", name: "苍澜港", kind: "port", x: 200, y: 0, ...(entries.entryC ? { jingweiEntryId: entries.entryC } : {}) },
    { id: "D", name: "天剑宗", kind: "sect", x: 100, y: 100, factionId: "fac-f2" },
  );
  map.edges.push(
    makeEdge({ id: "e-ac", fromLocationId: "A", toLocationId: "C", distance: 100 }),
    makeEdge({ id: "e-bd-portal", fromLocationId: "C", toLocationId: "D", distance: 1, terrain: "portal" }),
  );
  map.factions.push(
    {
      id: "fac-f1", name: "青云宗", color: "#2ecc71", controlledLocationIds: ["A", "C"],
      ...(entries.entryF1 ? { jingweiEntryId: entries.entryF1 } : {}),
      relations: [{ targetFactionId: "fac-f2", stance: "war" }],
    },
    {
      id: "fac-f2", name: "天剑宗", color: "#2980b9", controlledLocationIds: ["D"],
      ...(entries.entryF2 ? { jingweiEntryId: entries.entryF2 } : {}),
      relations: [{ targetFactionId: "fac-f1", stance: "war" }],
    },
  );
  return map;
}

describe("经纬权威名投影", () => {
  it("经纬改名实时映射到投影地图展示名，磁盘地图不被污染", async () => {
    await seedEntry({ id: "entry-c", title: "新澜港", category: "locations", aliases: ["苍澜港"], summaryMd: "东海大港" });
    const map = makeBaseMap({ entryC: "entry-c" });
    const projection = await resolveWorldProjection({ storage, bookId: "book-1", map });
    const projected = projection.map.locations.find((loc) => loc.id === "C")!;
    expect(projected.name).toBe("新澜港");
    expect(projected.summary).toBe("东海大港");
    // 只读投影：入参磁盘地图原样未动
    expect(map.locations.find((loc) => loc.id === "C")!.name).toBe("苍澜港");
    expect(projection.sourcesUsed.jingwei).toBe(true);
  });

  it("经纬别名辅助叙事文本解析：state_change 引用别名也能命中地点", async () => {
    await seedEntry({ id: "entry-c", title: "新澜港", category: "locations", aliases: ["沧澜港"] });
    const map = makeBaseMap({ entryC: "entry-c" });
    const linzhou = insertEntity({ name: "林舟", type: "character" });
    insertStateChange({ entityId: linzhou, fluent: "位置", newValue: "沧澜港", chapter: 2 });
    const projection = await resolveWorldProjection({ storage, bookId: "book-1", map });
    expect(projection.characterPositions.find((p) => p.characterName === "林舟")?.locationId).toBe("C");
  });
});

describe("角色位置投影（消除双写）", () => {
  it("narrative_state_change 位置流投影为 narrative-memory 锚点，章内取最后一条", async () => {
    const map = makeBaseMap();
    const linzhou = insertEntity({ name: "林舟", type: "character" });
    insertStateChange({ entityId: linzhou, fluent: "位置", newValue: "苍澜港", chapter: 2, evidence: "林舟到了苍澜港" });
    // 第 3 章先到天剑宗又回到苍澜港：最后一条为准
    insertStateChange({ entityId: linzhou, fluent: "位置", newValue: "天剑宗", chapter: 3 });
    insertStateChange({ entityId: linzhou, fluent: "位置", newValue: "苍澜港", chapter: 3 });
    // 非位置类 fluent 不参与
    insertStateChange({ entityId: linzhou, fluent: "境界", newValue: "筑基", chapter: 3 });

    const projection = await resolveWorldProjection({ storage, bookId: "book-1", map });
    expect(projection.sourcesUsed.narrativeState).toBe(true);
    const track = projection.characterTracks["林舟"]!;
    expect(track).toHaveLength(2);
    expect(track[0]).toMatchObject({ chapterNumber: 2, locationId: "C", source: "narrative-memory" });
    expect(track[0]!.evidenceText).toBe("林舟到了苍澜港");
    expect(track[1]).toMatchObject({ chapterNumber: 3, locationId: "C" });
    expect(projection.characterPositions[0]!.locationId).toBe("C");
    // 投影地图 pins 同步合流
    expect(projection.map.characterPins.filter((p) => p.characterName === "林舟")).toHaveLength(2);
  });

  it("作者手标始终最高优先级：同章 author pin 覆盖叙事记忆推导", async () => {
    const map = makeBaseMap();
    const linzhou = insertEntity({ name: "林舟", type: "character" });
    insertStateChange({ entityId: linzhou, fluent: "位置", newValue: "苍澜港", chapter: 2 });
    // 作者手标第 2 章在青云城
    map.characterPins.push({ id: "pin-author", characterName: "林舟", locationId: "A", chapterNumber: 2, source: "author" });
    const projection = await resolveWorldProjection({ storage, bookId: "book-1", map });
    const pos = projection.characterPositions.find((p) => p.characterName === "林舟")!;
    expect(pos.locationId).toBe("A");
    expect(pos.source).toBe("author");
  });

  it("无叙事数据时退回 derived pin 兜底（旧书完全兼容）", async () => {
    const map = makeBaseMap();
    map.characterPins.push({ id: "pin-d", characterName: "苏晚晴", locationId: "C", chapterNumber: 4, source: "derived" });
    const projection = await resolveWorldProjection({ storage, bookId: "book-1", map });
    const pos = projection.characterPositions.find((p) => p.characterName === "苏晚晴")!;
    expect(pos).toMatchObject({ locationId: "C", source: "derived-pin" });
    expect(projection.sourcesUsed.narrativeState).toBe(false);
  });

  it("仅有第 9 章作者手标时，第 1 章没有当前位置与轨迹，但保留全书章轴", async () => {
    const map = makeBaseMap();
    map.characterPins.push({ id: "pin-9", characterName: "林舟", locationId: "D", chapterNumber: 9, source: "author" });
    const projection = await resolveWorldProjection({ storage, bookId: "book-1", map, asOfChapter: 1 });
    expect(projection.characterPositions).toEqual([]);
    expect(projection.characterTracks).toEqual({});
    expect(projection.map.characterPins).toEqual([]);
    expect(projection.timelineTicks).toEqual([]);
    expect(projection.maxChapter).toBe(9);
    expect(map.characterPins).toHaveLength(1);
  });

  it("第 1 章写前截止为 0，不读取将来的时间、位置、披露、关系、航程或体检", async () => {
    const map = makeBaseMap();
    const hero = insertEntity({ name: "林舟", type: "character" });
    const faction = insertEntity({ name: "青云宗", type: "faction" });
    insertEntity({ name: "青云城", type: "location" });
    insertRelation({ subjectId: hero, objectId: faction, predicate: "弟子" });
    insertStateChange({ entityId: hero, fluent: "所在", newValue: "青云城", chapter: 1 });
    insertTimeAnchor({ chapter: 11, kind: "relative", expression: "三天后", offsetDays: 3 });
    map.characterPins.push({ id: "pin-1", characterName: "林舟", locationId: "C", chapterNumber: 1, source: "author" });
    map.voyages.push({ id: "v1", fromLocationId: "A", toLocationId: "C", departChapter: 1, legs: [], passengers: ["林舟"] });
    const projection = await resolveWorldProjection({ storage, bookId: "book-1", map, asOfChapter: 0, povCharacter: "林舟", staleChapters: [1] });
    expect(projection).toMatchObject({
      asOfChapter: 0, maxChapter: 11, characterPositions: [], characterTracks: {}, timelineTicks: [], activeVoyages: [],
      map: { characterPins: [], voyages: [] }, continuity: { issues: [] },
      continuityContext: { characterFactions: {}, chapterStoryDays: {}, simultaneousChapterPairs: [] },
      sourcesUsed: { narrativeState: false, narrativeRelations: false, storyTime: false },
    });
    expect(projection.staleChapters).toBeUndefined();
    expect(projection.currentStoryDay).toBeUndefined();
    expect(projection.disclosure.reader.A?.state).toBe("hidden");
    expect(projection.disclosure.pov?.byLocation.C?.state).toBe("hidden");
  });

  it("改旧章只保留上次可靠位置，后续有效移动可解除待复核；重结算后重新可见", async () => {
    const map = makeBaseMap();
    const hero = insertEntity({ name: "林舟", type: "character" });
    insertStateChange({ entityId: hero, fluent: "位置", newValue: "青云城", chapter: 1 });
    insertStateChange({ entityId: hero, fluent: "位置", newValue: "苍澜港", chapter: 3 });
    insertStateChange({ entityId: hero, fluent: "位置", newValue: "天剑宗", chapter: 6 });
    map.characterPins.push(
      { id: "old-3", characterName: "林舟", locationId: "C", chapterNumber: 3, source: "derived" },
      { id: "future-7", characterName: "林舟", locationId: "D", chapterNumber: 7, source: "derived" },
    );
    const input = { storage, bookId: "book-1", map, povCharacter: "林舟", staleChapters: [9, 4, 3, 3, 0] };
    const old = await resolveWorldProjection({ ...input, asOfChapter: 4 });
    expect(old.staleChapters).toEqual([3, 4]);
    expect(old.maxChapter).toBe(7);
    expect(old.map.characterPins.map((pin) => pin.chapterNumber)).toEqual([1]);
    expect(old.characterPositions).toMatchObject([{ entityId: hero, chapterNumber: 1, locationId: "A", staleSinceChapter: 3 }]);
    expect(old.timelineTicks.map((tick) => tick.chapterNumber)).toEqual([1]);
    expect(old.disclosure.pov?.byLocation.C?.state).toBe("hidden");
    expect(old.disclosure.reader.C?.state).toBe("hidden");
    const later = await resolveWorldProjection({ ...input, asOfChapter: 6 });
    expect(later.characterTracks["林舟"]?.map((pin) => pin.chapterNumber)).toEqual([1, 6]);
    expect(later.characterPositions[0]?.staleSinceChapter).toBeUndefined();
    const fresh = await resolveWorldProjection({ ...input, asOfChapter: 4, staleChapters: [] });
    expect(fresh.characterPositions).toMatchObject([{ chapterNumber: 3, locationId: "C", source: "narrative-memory" }]);
    expect(fresh.characterPositions[0]?.staleSinceChapter).toBeUndefined();
    expect(fresh.staleChapters).toBeUndefined();
  });

  it("过期章作者手标保留且待复核，不作为体检或地点到访的证据", async () => {
    const map = makeBaseMap();
    map.characterPins.push(
      { id: "first", characterName: "林舟", locationId: "A", chapterNumber: 1, source: "author", storyTimeHours: 1 },
      { id: "review", characterName: "林舟", locationId: "D", chapterNumber: 3, source: "author", storyTimeHours: 1 },
    );
    const input = { bookId: "book-1", map, asOfChapter: 3, povCharacter: "林舟" };
    const fresh = await resolveWorldProjection(input);
    expect(fresh.continuity.issues.length).toBeGreaterThan(0);
    const projection = await resolveWorldProjection({ ...input, staleChapters: [3] });
    expect(projection.characterPositions).toMatchObject([{ locationId: "D", source: "author", chapterNumber: 3, staleSinceChapter: 3 }]);
    expect(projection.map.characterPins).toEqual(map.characterPins);
    expect(projection.characterTracks["林舟"]?.[1]?.staleSinceChapter).toBe(3);
    expect(projection.disclosure.reader.D?.state).toBe("hidden");
    expect(projection.disclosure.pov?.byLocation.D?.state).toBe("hidden");
    expect(projection.continuity.issues).toEqual([]);
    expect(map.characterPins[1]).not.toHaveProperty("staleSinceChapter");
  });

  it("asOfChapter 切片：未来章节的移动不进入投影", async () => {
    const map = makeBaseMap();
    const linzhou = insertEntity({ name: "林舟", type: "character" });
    insertStateChange({ entityId: linzhou, fluent: "位置", newValue: "苍澜港", chapter: 2 });
    insertStateChange({ entityId: linzhou, fluent: "位置", newValue: "天剑宗", chapter: 5 });
    const projection = await resolveWorldProjection({ storage, bookId: "book-1", map, asOfChapter: 3 });
    expect(projection.characterPositions.find((p) => p.characterName === "林舟")!.locationId).toBe("C");
    expect(projection.characterTracks["林舟"]!).toHaveLength(1);
  });
});

describe("过期证据的回放范围", () => {
  it("先剔除过期锚再推算相对日期，过期相邻章不形成同时章对", async () => {
    insertTimeAnchor({ chapter: 1, kind: "absolute", expression: "天元三年春", calendarJson: { era: "天元", year: 3, season: "春" } });
    insertTimeAnchor({ chapter: 2, kind: "relative", expression: "三个月后", offsetDays: 90 });
    insertTimeAnchor({ chapter: 3, kind: "simultaneous", expression: "与此同时" });
    insertTimeAnchor({ chapter: 4, kind: "relative", expression: "一天后", offsetDays: 1 });
    insertTimeAnchor({ chapter: 6, kind: "relative", expression: "两个月后", offsetDays: 60 });
    const projection = await resolveWorldProjection({ storage, bookId: "book-1", map: makeBaseMap(), asOfChapter: 4, staleChapters: [2] });
    expect(projection.currentStoryDay).toBe(1);
    expect(projection.maxChapter).toBe(6);
    expect(projection.continuityContext.simultaneousChapterPairs).toEqual([]);
    expect(projection.continuityContext.chapterStoryDays).toEqual({ 1: 0, 3: 0, 4: 1 });
    expect(projection.timelineTicks.map((tick) => tick.chapterNumber)).toEqual([1, 3, 4]);
  });

  it("不把未来航程、过期出发或到达当成在航，保留历史航程供体检", async () => {
    const map = makeBaseMap();
    const voyage = { fromLocationId: "A", toLocationId: "C", legs: [], passengers: ["林舟"] };
    map.voyages.push(
      { ...voyage, id: "past", departChapter: 1, arriveChapter: 2 },
      { ...voyage, id: "ongoing", departChapter: 2, arriveChapter: 6 },
      { ...voyage, id: "stale-departure", departChapter: 3 },
      { ...voyage, id: "stale-arrival", departChapter: 1, arriveChapter: 3 },
      { ...voyage, id: "future", departChapter: 8 },
    );
    const projection = await resolveWorldProjection({ bookId: "book-1", map, asOfChapter: 4, staleChapters: [3, 6] });
    expect(projection.map.voyages.map((item) => item.id)).toEqual(["past", "ongoing"]);
    expect(projection.activeVoyages.map((item) => item.voyageId)).toEqual(["ongoing"]);
    expect(projection.activeVoyages[0]?.arriveChapter).toBeUndefined();
    expect(projection.maxChapter).toBe(8);
    expect(map.voyages[1]?.arriveChapter).toBe(6);
  });

  it("撤去过期章的外交与隶属变更，保留更早的有效关系和后来的独立证据", async () => {
    const map = makeBaseMap();
    const hero = insertEntity({ name: "林舟", type: "character" });
    const faction = insertEntity({ name: "青云宗", type: "faction" });
    const other = insertEntity({ name: "天剑宗", type: "faction" });
    insertRelation({ subjectId: hero, objectId: faction, predicate: "弟子", validFrom: 1, validTo: 3 });
    insertRelation({ subjectId: hero, objectId: other, predicate: "加入", validFrom: 3 });
    insertRelation({ subjectId: faction, objectId: other, predicate: "结盟", validFrom: 3 });
    insertRelation({ subjectId: hero, objectId: other, predicate: "效力", validFrom: 5 });
    const input = { storage, bookId: "book-1", map, staleChapters: [3] };
    const early = await resolveWorldProjection({ ...input, asOfChapter: 4 });
    expect(early.continuityContext.characterFactions).toEqual({ 林舟: "fac-f1" });
    expect(early.factionRelations.every((relation) => relation.source === "map-baseline")).toBe(true);
    expect(early.map.factions[0]?.relations?.[0]?.stance).toBe("war");
    const late = await resolveWorldProjection({ ...input, asOfChapter: 5 });
    expect(late.continuityContext.characterFactions).toEqual({ 林舟: "fac-f2" });
  });

  it("同名或别名冲突不猜地点，子串不算命中；唯一的磁盘旧名和 ID 仍能定位", async () => {
    await seedEntry({ id: "entry-a", title: "南港", category: "locations", aliases: ["南码头"] });
    await seedEntry({ id: "entry-c", title: "南港", category: "locations", aliases: ["南码头"] });
    const map = makeBaseMap({ entryA: "entry-a", entryC: "entry-c" });
    const hero = insertEntity({ name: "林舟", type: "character" });
    for (const [index, value] of ["南港", "南码头", "新天剑宗", "青云城", "entry-c"].entries()) {
      insertStateChange({ entityId: hero, fluent: "位置", newValue: value, chapter: index + 1 });
    }
    const early = await resolveWorldProjection({ storage, bookId: "book-1", map, asOfChapter: 3 });
    expect(early.characterPositions).toEqual([]);
    const late = await resolveWorldProjection({ storage, bookId: "book-1", map });
    expect(late.characterTracks["林舟"]?.map((pin) => pin.locationId)).toEqual(["A", "C"]);
  });
});

describe("故事时间驱动的空间体检", () => {
  it("故事日换算剧情时间差：同日移动按 12h 宽松窗口，超出行程仍报瞬移", async () => {
    const map = makeBaseMap();
    const linzhou = insertEntity({ name: "林舟", type: "character" });
    insertStateChange({ entityId: linzhou, fluent: "位置", newValue: "青云城", chapter: 1 });
    insertStateChange({ entityId: linzhou, fluent: "位置", newValue: "苍澜港", chapter: 1 });
    insertTimeAnchor({ chapter: 1, kind: "absolute", expression: "天元三年春", calendarJson: { era: "天元", year: 3, season: "春" } });
    const projection = await resolveWorldProjection({ storage, bookId: "book-1", map });
    // 同章移动不检查（同章相邻锚同地跳过？不——不同地点，同章也对两枚相邻锚检查）
    // 注意：同章两枚不同地锚是真实的分身场景，deltaHours=12（同日宽松窗口），
    // 100km 飞行 0.83h 其实来得及，故不报瞬移——这里是「时间充足」对照。
    expect(projection.continuity.issues.filter((i) => i.kind === "impossible-travel-speed")).toHaveLength(0);
    expect(projection.sourcesUsed.storyTime).toBe(true);
  });

  it("跨章故事日差驱动瞬移检测：三天后时间充足不报，瞬间到达则报", async () => {
    const map = makeBaseMap();
    const linzhou = insertEntity({ name: "林舟", type: "character" });
    insertStateChange({ entityId: linzhou, fluent: "位置", newValue: "青云城", chapter: 1 });
    insertStateChange({ entityId: linzhou, fluent: "位置", newValue: "苍澜港", chapter: 3 });
    insertTimeAnchor({ chapter: 1, kind: "absolute", expression: "天元三年春", calendarJson: { era: "天元", year: 3, season: "春" } });
    insertTimeAnchor({ chapter: 3, kind: "relative", expression: "三个月后", offsetDays: 90 });
    const projection = await resolveWorldProjection({ storage, bookId: "book-1", map });
    // 90 天 × 24h = 2160h，100km 怎么走都够，不报瞬移
    expect(projection.continuity.issues.filter((i) => i.kind === "impossible-travel-speed")).toHaveLength(0);
    // 时间轴刻度：两章都有故事日，章 1 / 章 3 各 1 次移动
    const ticks = projection.timelineTicks;
    expect(ticks.find((t) => t.chapterNumber === 1)).toMatchObject({ movementCount: 1 });
    expect(ticks.find((t) => t.chapterNumber === 3)).toMatchObject({ movementCount: 1 });
    expect(ticks.find((t) => t.chapterNumber === 1)!.storyDay).toBe(0);
    expect(ticks.find((t) => t.chapterNumber === 3)!.storyDay).toBe(90);
    expect(projection.currentStoryDay).toBe(90);
  });

  it("「与此同时」章对：同刻分身必报 impossible-travel-speed；位置不变不报", async () => {
    const map = makeBaseMap();
    const linzhou = insertEntity({ name: "林舟", type: "character" });
    insertStateChange({ entityId: linzhou, fluent: "位置", newValue: "青云城", chapter: 1 });
    insertStateChange({ entityId: linzhou, fluent: "位置", newValue: "苍澜港", chapter: 2 });
    insertTimeAnchor({ chapter: 1, kind: "absolute", expression: "天元三年春", calendarJson: { era: "天元", year: 3, season: "春" } });
    insertTimeAnchor({ chapter: 2, kind: "simultaneous", expression: "与此同时" });
    const projection = await resolveWorldProjection({ storage, bookId: "book-1", map });
    const teleport = projection.continuity.issues.find((i) => i.kind === "impossible-travel-speed");
    expect(teleport).toBeTruthy();
    expect(teleport!.storyDeltaHours).toBe(0);
    expect(projection.continuityContext.simultaneousChapterPairs).toContain("1:2");
  });
});

describe("角色势力归属与动态外交", () => {
  async function seedFactions() {
    await seedEntry({ id: "entry-f1", title: "青云宗", category: "factions" });
    await seedEntry({ id: "entry-f2", title: "天剑宗", category: "factions" });
    return { entryF1: "entry-f1", entryF2: "entry-f2" };
  }

  it("角色回自己势力领地绝不误报 hostile-territory-entry；敌对进入仍报", async () => {
    const entries = await seedFactions();
    const map = makeBaseMap(entries);
    const linzhouEntity = insertEntity({ name: "林舟", type: "character" });
    const f1Entity = insertEntity({ name: "青云宗", type: "faction", entryId: "entry-f1" });
    const f2Entity = insertEntity({ name: "天剑宗", type: "faction", entryId: "entry-f2" });
    insertRelation({ subjectId: linzhouEntity, objectId: f1Entity, predicate: "隶属", kind: "subordinate", validFrom: 1 });
    insertStateChange({ entityId: linzhouEntity, fluent: "位置", newValue: "苍澜港", chapter: 1 });
    insertStateChange({ entityId: linzhouEntity, fluent: "位置", newValue: "天剑宗", chapter: 2 });
    insertStateChange({ entityId: linzhouEntity, fluent: "位置", newValue: "青云城", chapter: 4 });
    void f2Entity;

    const projection = await resolveWorldProjection({ storage, bookId: "book-1", map });
    // 归属投影到角色落点
    const track = projection.characterTracks["林舟"]!;
    expect(track[track.length - 1]).toMatchObject({ factionId: "fac-f1", factionName: "青云宗" });
    const hostile = projection.continuity.issues.filter((i) => i.kind === "hostile-territory-entry");
    // 第 4 章回青云城（fac-f1 控制区）：回家绝不误报
    expect(hostile.filter((i) => i.toChapter === 4)).toHaveLength(0);
    // 第 2 章闯入敌对天剑宗：fac-f1 与 fac-f2 交战，必须报
    const entry2 = hostile.find((i) => i.toChapter === 2);
    expect(entry2).toBeTruthy();
    expect(entry2!.detail).toContain("青云宗");
    expect(entry2!.detail).toContain("天剑宗");
  });

  it("势力动态外交时间切片：叙事关系覆盖静态基线，过期的同盟失效", async () => {
    const entries = await seedFactions();
    const map = makeBaseMap(entries);
    const f1Entity = insertEntity({ name: "青云宗", type: "faction", entryId: "entry-f1" });
    const f2Entity = insertEntity({ name: "天剑宗", type: "faction", entryId: "entry-f2" });
    // 第 5 章起两宗转为同盟（覆盖静态 war 基线）
    insertRelation({
      subjectId: f1Entity, objectId: f2Entity, predicate: "结盟", kind: "ally", validFrom: 5, evidence: "两宗止战结盟",
    });

    const early = await resolveWorldProjection({ storage, bookId: "book-1", map, asOfChapter: 3 });
    // 第 3 章：结盟还没生效，仍是静态 war
    const earlyWar = early.factionRelations.find((r) => r.fromFactionId === "fac-f1" && r.toFactionId === "fac-f2");
    expect(earlyWar).toMatchObject({ stance: "war", source: "map-baseline" });

    const late = await resolveWorldProjection({ storage, bookId: "book-1", map, asOfChapter: 6 });
    // 第 6 章：叙事同盟覆盖基线
    const lateAlly = late.factionRelations.find((r) => r.fromFactionId === "fac-f1" && r.toFactionId === "fac-f2");
    expect(lateAlly).toMatchObject({ stance: "ally", source: "narrative-relation" });
    // 同向同目标只出现一次（覆盖而非堆叠）
    expect(late.factionRelations.filter((r) => r.fromFactionId === "fac-f1" && r.toFactionId === "fac-f2")).toHaveLength(1);
    // 投影地图势力 relations 同步覆盖
    const fac1 = late.map.factions.find((f) => f.id === "fac-f1")!;
    expect(fac1.relations!.find((r) => r.targetFactionId === "fac-f2")!.stance).toBe("ally");
    // 归属变化后敌对进入判定：同盟期闯入不再报
    const linzhouEntity = insertEntity({ name: "林舟", type: "character" });
    insertRelation({ subjectId: linzhouEntity, objectId: f1Entity, predicate: "弟子", kind: "subordinate" });
    insertStateChange({ entityId: linzhouEntity, fluent: "位置", newValue: "青云城", chapter: 6 });
    insertStateChange({ entityId: linzhouEntity, fluent: "位置", newValue: "天剑宗", chapter: 7 });
    const allied = await resolveWorldProjection({ storage, bookId: "book-1", map, asOfChapter: 8 });
    expect(allied.continuity.issues.filter((i) => i.kind === "hostile-territory-entry")).toHaveLength(0);
  });

  it("敌对宿仇映射为 war 并带来敌对领地提醒", async () => {
    const entries = await seedFactions();
    const map = makeBaseMap(entries);
    // 清掉静态交战基线，验证叙事敌对完全独立生效
    map.factions = map.factions.map((f) => ({ ...f, relations: [] }));
    const f1Entity = insertEntity({ name: "青云宗", type: "faction", entryId: "entry-f1" });
    const f2Entity = insertEntity({ name: "天剑宗", type: "faction", entryId: "entry-f2" });
    const linzhouEntity = insertEntity({ name: "林舟", type: "character" });
    insertRelation({ subjectId: f1Entity, objectId: f2Entity, predicate: "宿仇", kind: "enemy", validFrom: 1 });
    insertRelation({ subjectId: linzhouEntity, objectId: f1Entity, predicate: "长老", validFrom: 1 });
    insertStateChange({ entityId: linzhouEntity, fluent: "位置", newValue: "青云城", chapter: 1 });
    insertStateChange({ entityId: linzhouEntity, fluent: "位置", newValue: "天剑宗", chapter: 2 });

    const projection = await resolveWorldProjection({ storage, bookId: "book-1", map });
    expect(projection.factionRelations.some((r) =>
      r.fromFactionId === "fac-f1" && r.toFactionId === "fac-f2" && r.stance === "war" && r.source === "narrative-relation",
    )).toBe(true);
    expect(projection.continuity.issues.some((i) => i.kind === "hostile-territory-entry")).toBe(true);
  });
});

describe("地点包含树", () => {
  function makeTreeMap(): WorldMapDocument {
    const map = createEmptyWorldMap();
    map.locations.push(
      { id: "sect", name: "青云宗", kind: "sect", x: 0, y: 0 },
      { id: "hall", name: "炼丹房", kind: "landmark", x: 10, y: 10, parentLocationId: "sect" },
      { id: "city", name: "黑风城", kind: "city", x: 300, y: 0 },
    );
    map.edges.push(
      makeEdge({ id: "e-sect-city", fromLocationId: "sect", toLocationId: "city", distance: 200 }),
    );
    return map;
  }

  it("getLocationAncestors / getLocationDescendants / isLocationInside", async () => {
    const map = makeTreeMap();
    expect(getLocationAncestors(map, "hall").map((l) => l.id)).toEqual(["sect"]);
    expect(getLocationAncestors(map, "sect")).toEqual([]);
    expect(getLocationDescendants(map, "sect").map((l) => l.id)).toEqual(["hall"]);
    expect(isLocationInside(map, "hall", "sect")).toBe(true);
    expect(isLocationInside(map, "hall", "hall")).toBe(true);
    expect(isLocationInside(map, "sect", "hall")).toBe(false);
    // 投影不破坏树工具
    const projection = await resolveWorldProjection({ storage, bookId: "book-1", map });
    expect(getLocationDescendants(projection.map, "sect")).toHaveLength(1);
  });

  it("跨层寻路：炼丹房无直连路线，经包含树沿 炼丹房→青云宗→黑风城 自动寻路", () => {
    const map = makeTreeMap();
    const result = findShortestPath(map, { fromLocationId: "hall", toLocationId: "city", mode: "walk" });
    expect(result.reachable).toBe(true);
    expect(result.path.map((p) => p.locationId)).toEqual(["hall", "sect", "city"]);
    // 层级边 0.05h + 200km/4km/h = 50h
    expect(result.totalHours).toBeCloseTo(50.05, 3);
    const hierarchyLeg = result.legs.find((leg) => leg.edgeId.startsWith("__hierarchy__"));
    expect(hierarchyLeg).toMatchObject({ edgeId: "__hierarchy__:sect:hall", distance: 0.01, hours: 0.05 });
  });

  it("在场继承：人在炼丹房，青云宗在场角色命中；黑风城不命中", () => {
    const map = makeTreeMap();
    map.characterPins.push({ id: "p1", characterName: "林舟", locationId: "hall", chapterNumber: 3, source: "author" });
    const md = buildSpatialBriefForChapter(map, { locationIds: ["sect"], characterNames: ["林舟"], asOfChapter: 5 });
    expect(md).toContain("在场角色：林舟");
    const cityMd = buildSpatialBriefForChapter(map, { locationIds: ["city"], characterNames: ["林舟"], asOfChapter: 5 });
    expect(cityMd).not.toContain("在场角色");
  });

  it("无 parentLocationId 的旧地图行为零变化", () => {
    const map = createEmptyWorldMap();
    map.locations.push(
      { id: "X", name: "甲", kind: "city", x: 0, y: 0 },
      { id: "Y", name: "乙", kind: "city", x: 1, y: 0 },
    );
    // 无边 → 不可达（若层级边泄漏进来会误可达）
    expect(findShortestPath(map, { fromLocationId: "X", toLocationId: "Y" }).reachable).toBe(false);
  });
});

describe("greatCircleDistanceKm（星球同图直线估算用的球面距离）", () => {
  it("北京→上海约 1067km（地球半径 6371 km）；同点为 0", () => {
    const beijing = { lat: 39.9042, lon: 116.4074 };
    const shanghai = { lat: 31.2304, lon: 121.4737 };
    const distance = greatCircleDistanceKm(beijing, shanghai, 6371);
    expect(distance).toBeGreaterThan(1000);
    expect(distance).toBeLessThan(1150);
    expect(greatCircleDistanceKm(beijing, beijing, 6371)).toBe(0);
  });
});

describe("容错降级", () => {
  it("无 storage 时投影退化为纯磁盘地图，不抛出", async () => {
    const map = makeBaseMap();
    const projection = await resolveWorldProjection({ bookId: "book-1", map });
    expect(projection.sourcesUsed).toEqual({ jingwei: false, narrativeState: false, narrativeRelations: false, storyTime: false });
    expect(projection.map.locations.find((l) => l.id === "C")!.name).toBe("苍澜港");
    expect(projection.characterPositions).toEqual([]);
    expect(projection.continuity.issues).toEqual([]);
  });

  it("空库（无叙事数据）安全降级且结果确定", async () => {
    const map = makeBaseMap();
    const first = await resolveWorldProjection({ storage, bookId: "book-1", map });
    const second = await resolveWorldProjection({ storage, bookId: "book-1", map });
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });
});

describe("战争迷雾披露三态投影 (Slice 1C)", () => {
  it("读者揭示不替角色解锁，角色按实体 ID 查自己的到访，正名撞别名不合并", async () => {
    const map = makeBaseMap();
    map.locations[0]!.disclosure = { revealedFromChapter: 1 };
    const hero = insertEntity({ name: "林舟", type: "character", entryId: "hero" });
    const peer = insertEntity({ name: "林峰", type: "character", entryId: "peer" });
    storage.sqlite.prepare("INSERT INTO narrative_entity_alias (book_id, alias, entity_id) VALUES ('book-1', '林舟', ?)").run(peer);
    insertStateChange({ entityId: hero, fluent: "位置", newValue: "苍澜港", chapter: 2 });
    insertStateChange({ entityId: peer, fluent: "位置", newValue: "天剑宗", chapter: 2 });
    const input = { storage, bookId: "book-1", map, asOfChapter: 2 };
    const ambiguous = await resolveWorldProjection({ ...input, povCharacter: "林舟" });
    expect(ambiguous.disclosure.reader.A?.state).toBe("revealed");
    expect(Object.values(ambiguous.disclosure.pov!.byLocation).every((item) => item.state === "hidden")).toBe(true);
    const byId = await resolveWorldProjection({ ...input, povCharacter: hero });
    expect(byId.disclosure.pov?.byLocation).toMatchObject({ A: { state: "hidden" }, C: { state: "revealed" }, D: { state: "hidden" } });
  });

  it("地点首现排除过期、未来、异类和同名歧义，强绑定优先", async () => {
    const map = makeBaseMap({ entryA: "entry-a", entryC: "entry-c" });
    map.locations[0]!.name = map.locations[1]!.name = "南港";
    insertEntity({ name: "南港", type: "location" });
    insertEntity({ name: "天剑宗", type: "faction" });
    insertEntity({ name: "旧青云城", type: "location", entryId: "entry-a" });
    const late = insertEntity({ name: "旧苍澜港", type: "location", entryId: "entry-c" });
    storage.sqlite.prepare("UPDATE narrative_entity SET first_chapter = 4 WHERE id = ?").run(late);
    const input = { storage, bookId: "book-1", map, asOfChapter: 2 };
    const fresh = await resolveWorldProjection(input);
    expect(fresh.disclosure.reader).toMatchObject({ A: { state: "rumored" }, C: { state: "hidden" }, D: { state: "hidden" } });
    const old = await resolveWorldProjection({ ...input, staleChapters: [1] });
    expect(Object.values(old.disclosure.reader).every((item) => item.state === "hidden")).toBe(true);
  });

  it("首现章失效时回放后续独立提及，不偷看未来章；旧实体别名可关联改名后的地点", async () => {
    ensureNarrativeMemorySchema(storage);
    const map = makeBaseMap({ entryA: "entry-a" });
    const location = insertEntity({ name: "青云府", type: "location", entryId: "entry-a" });
    storage.sqlite.prepare("UPDATE narrative_entity SET aliases_json = ? WHERE id = ?").run('["旧云城"]', location);
    storage.sqlite.prepare(`
      INSERT INTO narrative_chapter_mention (book_id, chapter_number, position, entity_name, entry_id)
      VALUES ('book-1', 3, 0, '旧云城', 'entry-a'), ('book-1', 4, 0, '青云府', 'entry-a')
    `).run();
    const hero = insertEntity({ name: "林舟", type: "character" });
    insertStateChange({ entityId: hero, fluent: "位置", newValue: "旧云城", chapter: 5 });
    const input = { storage, bookId: "book-1", map, staleChapters: [1, 3] };
    const before = await resolveWorldProjection({ ...input, asOfChapter: 3 });
    expect(before.disclosure.reader.A?.state).toBe("hidden");
    const after = await resolveWorldProjection({ ...input, asOfChapter: 4 });
    expect(after.disclosure.reader.A).toMatchObject({ state: "rumored", rumoredChapter: 4 });
    const visited = await resolveWorldProjection({ ...input, asOfChapter: 5 });
    expect(visited.characterPositions[0]?.locationId).toBe("A");
  });

  it("实体索引真实派生行按来源事件状态和过期章裁剪，改名后按地点 ID 披露", async () => {
    ensureNarrativeMemorySchema(storage);
    await seedEntry({ id: "hero", title: "林舟", category: "characters" });
    await seedEntry({ id: "entry-c", title: "新南港", category: "locations" });
    const map = makeBaseMap({ entryC: "entry-c" });
    const event = storage.sqlite.prepare(`
      INSERT INTO narrative_event (id, book_id, chapter_number, event_type, subject, predicate, object, evidence_text,
        confidence, source, status, risk_level, created_at)
      VALUES (?, 'book-1', ?, 'location_changed', '林舟', '位置', '旧港', '原文', 1.0, 'settle', ?, 'low', ?)
    `);
    const fact = storage.sqlite.prepare(`
      INSERT INTO narrative_fact (id, book_id, subject, predicate, object, category, layer, confidence, source_type, source_id,
        source_chapter, valid_from_chapter, subject_entry_id, object_entry_id, created_at, updated_at)
      VALUES (?, 'book-1', '林舟', ?, '旧港', 'location', 'dynamic', 1, 'event', ?, ?, ?, 'hero', 'entry-c', ?, ?)
    `);
    for (const [chapter, status, predicate] of [[2, "applied", "听闻"], [3, "rejected", "位置"], [4, "applied", "位置"]] as const) {
      const id = `e-${chapter}`;
      event.run(id, chapter, status, now.toISOString());
      fact.run(`fact:${id}:${"长".repeat(245)}`, predicate, id, chapter, chapter, now.toISOString(), now.toISOString());
    }
    rebuildNarrativeEntityIndex(storage, "book-1");
    // 来源事件已拒绝，即使旧地图仍有派生位置也不能回退到这个位置。
    map.characterPins.push({ id: "legacy", chapterNumber: 3, characterName: "林舟", locationId: "C", source: "derived" });
    const input = { storage, bookId: "book-1", map, povCharacter: "林舟" };
    const early = await resolveWorldProjection({ ...input, asOfChapter: 3 });
    expect(early.characterPositions).toEqual([]);
    expect(early.disclosure.pov?.byLocation.C?.state).toBe("rumored");
    const stale = await resolveWorldProjection({ ...input, staleChapters: [2, 4], asOfChapter: 4 });
    expect(stale.disclosure.pov?.byLocation.C?.state).toBe("hidden");
    expect(stale.characterPositions).toEqual([]);
    const late = await resolveWorldProjection({ ...input, asOfChapter: 4 });
    expect(late.characterPositions).toMatchObject([{ locationId: "C", chapterNumber: 4 }]);
    expect(late.disclosure.pov?.byLocation.C?.state).toBe("revealed");
  });

  it("按章号与主角视角正确推导 hidden / rumored / revealed 三态", async () => {
    const map = createEmptyWorldMap();
    map.locations.push(
      { id: "loc-a", name: "青云城", kind: "city", x: 100, y: 100 },
      { id: "loc-b", name: "玄冥殿", kind: "sect", x: 300, y: 200, disclosure: { rumoredFromChapter: 5, revealedFromChapter: 10 } },
    );
    // 青云城第 1 章首现，第 3 章林舟抵达
    storage.sqlite.prepare(`
      INSERT INTO narrative_entity (id, book_id, canonical_name, entity_type, aliases_json, attrs_json, entry_id,
        first_chapter, last_chapter, lifecycle, source, confidence, created_at, updated_at)
      VALUES ('ent-loc-a', 'book-1', '青云城', 'location', '[]', '{}', NULL, 1, 3, 'active', 'settle', 1, ?, ?)
    `).run(isoMs, isoMs);
    const heroId = insertEntity({ name: "林舟", type: "character" });
    insertStateChange({ entityId: heroId, fluent: "所在", newValue: "青云城", chapter: 3 });

    const ch2 = await resolveWorldProjection({ storage, bookId: "book-1", map, asOfChapter: 2, povCharacter: "林舟" });
    expect(ch2.disclosure.reader["loc-a"]?.state).toBe("rumored");
    expect(ch2.disclosure.reader["loc-b"]?.state).toBe("hidden");
    expect(ch2.disclosure.pov?.byLocation["loc-a"]?.state).toBe("hidden");

    const ch3 = await resolveWorldProjection({ storage, bookId: "book-1", map, asOfChapter: 3, povCharacter: "林舟" });
    expect(ch3.disclosure.reader["loc-a"]?.state).toBe("revealed");
    expect(ch3.disclosure.pov?.byLocation["loc-a"]?.state).toBe("revealed");
    expect(ch3.disclosure.reader["loc-b"]?.state).toBe("hidden");

    const ch6 = await resolveWorldProjection({ storage, bookId: "book-1", map, asOfChapter: 6 });
    expect(ch6.disclosure.reader["loc-b"]?.state).toBe("rumored");
  });
});
