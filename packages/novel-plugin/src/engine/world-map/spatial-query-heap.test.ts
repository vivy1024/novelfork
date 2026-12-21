/**
 * 二叉堆寻路等价性与路由图缓存的单测。
 *
 * - 等价性：用「逐轮整体 sort + shift」的旧实现作为参照，
 *   在随机图上逐对比较新实现的全部输出（含同代价平局时的路径选择）；
 * - 缓存：相同输入命中（构图条目不增长）、文档修改即失效、参数隔离、LRU 上限。
 */

import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { createBookRepository } from "../jingwei/repositories/book-repo.js";
import { createStoryJingweiSectionRepository } from "../jingwei/repositories/section-repo.js";
import {
  clearRouteGraphCache,
  edgeVisibleAt,
  findShortestPath,
  inspectRouteGraphCacheSize,
  travelHoursForEdge,
  type ShortestPathResult,
} from "./spatial-query.js";
import { clearProjectionCache, inspectProjectionCache, resolveWorldProjection } from "./world-projection.js";
import { ensureNarrativeMemorySchema } from "../narrative-memory/storage.js";
import {
  ensureNarrativeRevisionInfrastructure,
  readNarrativeRevision,
} from "../narrative-memory/projection-revision.js";
import { createEmptyWorldMap, type TravelMode, type WorldMapDocument, type WorldRouteEdge } from "./types.js";

// ---------------------------------------------------------------------------
// 参照实现：旧的「逐轮 sort + shift」Dijkstra（仅登记边，不含层级/叠层虚拟边）
// ---------------------------------------------------------------------------

function referenceShortestPath(
  map: WorldMapDocument,
  input: { fromLocationId: string; toLocationId: string; mode: TravelMode; asOfChapter?: number },
): { reachable: boolean; totalHours: number | null; nodeIds: string[] } {
  const locationIds = new Set(map.locations.map((loc) => loc.id));
  const adjacency = new Map<string, Array<{ edge: WorldRouteEdge; neighborId: string; hours: number }>>();
  for (const edge of map.edges) {
    if (!edgeVisibleAt(edge, input.asOfChapter)) continue;
    if (!locationIds.has(edge.fromLocationId) || !locationIds.has(edge.toLocationId)) continue;
    const hours = travelHoursForEdge(map, edge, input.mode, {});
    if (!Number.isFinite(hours)) continue;
    const push = (from: string, to: string) => {
      const list = adjacency.get(from) ?? [];
      list.push({ edge, neighborId: to, hours });
      adjacency.set(from, list);
    };
    push(edge.fromLocationId, edge.toLocationId);
    if (edge.bidirectional) push(edge.toLocationId, edge.fromLocationId);
  }
  for (const list of adjacency.values()) {
    list.sort((a, b) => a.edge.id.localeCompare(b.edge.id) || a.neighborId.localeCompare(b.neighborId));
  }
  const dist = new Map<string, number>([[input.fromLocationId, 0]]);
  const prev = new Map<string, string>();
  const queue: Array<{ nodeId: string; cost: number }> = [{ nodeId: input.fromLocationId, cost: 0 }];
  const settled = new Set<string>();
  while (queue.length > 0) {
    queue.sort((a, b) => a.cost - b.cost || a.nodeId.localeCompare(b.nodeId));
    const current = queue.shift()!;
    if (settled.has(current.nodeId)) continue;
    settled.add(current.nodeId);
    if (current.nodeId === input.toLocationId) break;
    for (const arc of adjacency.get(current.nodeId) ?? []) {
      if (settled.has(arc.neighborId)) continue;
      const nextCost = current.cost + arc.hours;
      if (!Number.isFinite(nextCost)) continue;
      const known = dist.get(arc.neighborId);
      if (known === undefined || nextCost < known - 1e-12) {
        dist.set(arc.neighborId, nextCost);
        prev.set(arc.neighborId, current.nodeId);
        queue.push({ nodeId: arc.neighborId, cost: nextCost });
      }
    }
  }
  const totalHours = dist.get(input.toLocationId);
  if (totalHours === undefined) return { reachable: false, totalHours: null, nodeIds: [] };
  const nodeIds: string[] = [];
  let cursor = input.toLocationId;
  let guard = map.locations.length + 1;
  while (cursor !== input.fromLocationId && guard > 0) {
    guard -= 1;
    nodeIds.unshift(cursor);
    const parent = prev.get(cursor);
    if (parent === undefined) return { reachable: false, totalHours: null, nodeIds: [] };
    cursor = parent;
  }
  nodeIds.unshift(input.fromLocationId);
  return { reachable: true, totalHours, nodeIds };
}

function createRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeEdge(overrides: Partial<WorldRouteEdge> & Pick<WorldRouteEdge, "id" | "fromLocationId" | "toLocationId">): WorldRouteEdge {
  return { bidirectional: true, distance: 100, terrain: "road", ...overrides };
}

describe("二叉堆寻路与参照实现的严格等价", () => {
  it("钻石图同代价平局：路径选择确定且与 nodeId 字典序一致", () => {
    const map = createEmptyWorldMap();
    for (const id of ["A", "B", "C", "D"]) map.locations.push({ id, name: id, kind: "city", x: 0, y: 0 });
    // A→B、A→C 等距，B→D、C→D 等距：两条路径完全同价，必须按参照实现的弹出顺序选 B。
    map.edges.push(
      makeEdge({ id: "e-ab", fromLocationId: "A", toLocationId: "B", distance: 10 }),
      makeEdge({ id: "e-ac", fromLocationId: "A", toLocationId: "C", distance: 10 }),
      makeEdge({ id: "e-bd", fromLocationId: "B", toLocationId: "D", distance: 10 }),
      makeEdge({ id: "e-cd", fromLocationId: "C", toLocationId: "D", distance: 10 }),
    );
    const first = findShortestPath(map, { fromLocationId: "A", toLocationId: "D", mode: "walk" });
    expect(first.reachable).toBe(true);
    expect(first.path.map((p) => p.locationId)).toEqual(["A", "B", "D"]);
    // 重复调用结果稳定（含缓存命中路径）。
    const second = findShortestPath(map, { fromLocationId: "A", toLocationId: "D", mode: "walk" });
    expect(second.path.map((p) => p.locationId)).toEqual(["A", "B", "D"]);
    expect(second.totalHours).toBe(first.totalHours);
  });

  it("20 张随机稀疏图 × 15 对随机查询：与逐轮排序参照实现逐字段一致", () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const random = createRandom(seed * 7919);
      const map = createEmptyWorldMap();
      const count = 24;
      for (let i = 0; i < count; i += 1) {
        map.locations.push({ id: `L${String(i).padStart(2, "0")}`, name: `地${i}`, kind: "city", x: i, y: i });
      }
      const edgeCount = 30 + Math.floor(random() * 20);
      for (let i = 0; i < edgeCount; i += 1) {
        const a = Math.floor(random() * count);
        const b = Math.floor(random() * count);
        if (a === b) continue;
        map.edges.push(makeEdge({
          id: `e-${i}`,
          fromLocationId: `L${String(a).padStart(2, "0")}`,
          toLocationId: `L${String(b).padStart(2, "0")}`,
          bidirectional: random() < 0.8,
          distance: 1 + random() * 50,
          terrain: random() < 0.15 ? "mountain" : random() < 0.1 ? "portal" : "road",
        }));
      }
      for (let q = 0; q < 15; q += 1) {
        const fromLocationId = `L${String(Math.floor(random() * count)).padStart(2, "0")}`;
        const toLocationId = `L${String(Math.floor(random() * count)).padStart(2, "0")}`;
        const input = { fromLocationId, toLocationId, mode: "walk" as const };
        const actual = findShortestPath(map, input);
        const expected = referenceShortestPath(map, input);
        expect(actual.reachable, `seed=${seed} q=${q} reachable`).toBe(expected.reachable);
        if (expected.reachable) {
          expect(actual.totalHours, `seed=${seed} q=${q} totalHours`).toBeCloseTo(expected.totalHours!, 9);
          // 层级虚拟边不影响这些图（无 parentLocationId），路径节点必须逐一相同（平局序等价）。
          expect(actual.path.map((p) => p.locationId), `seed=${seed} q=${q} path`).toEqual(expected.nodeIds);
        }
      }
    }
  });
});

describe("路由图缓存（构图 LRU）", () => {
  function makeLinearMap(): WorldMapDocument {
    const map = createEmptyWorldMap();
    for (const id of ["A", "B", "C"]) map.locations.push({ id, name: id, kind: "city", x: 0, y: 0 });
    map.edges.push(
      makeEdge({ id: "e-ab", fromLocationId: "A", toLocationId: "B", distance: 10 }),
      makeEdge({ id: "e-bc", fromLocationId: "B", toLocationId: "C", distance: 10 }),
    );
    return map;
  }

  it("相同输入命中缓存：构图条目数不增长；不同章/方式/视角参数各自独立", () => {
    clearRouteGraphCache();
    const map = makeLinearMap();
    const before = inspectRouteGraphCacheSize();
    findShortestPath(map, { fromLocationId: "A", toLocationId: "C", asOfChapter: 5 });
    const afterFirst = inspectRouteGraphCacheSize();
    expect(afterFirst).toBe(before + 1);
    findShortestPath(map, { fromLocationId: "A", toLocationId: "C", asOfChapter: 5 });
    findShortestPath(map, { fromLocationId: "C", toLocationId: "A", asOfChapter: 5 });
    expect(inspectRouteGraphCacheSize(), "同参数查询不得新增构图").toBe(afterFirst);
    // 参数面（章/方式/explicitRoutesOnly）不同 → 各自的图。
    findShortestPath(map, { fromLocationId: "A", toLocationId: "C", asOfChapter: 6 });
    findShortestPath(map, { fromLocationId: "A", toLocationId: "C", asOfChapter: 5, mode: "ride" });
    expect(inspectRouteGraphCacheSize()).toBe(afterFirst + 2);
  });

  it("文档修改即失效：原地加边后结果反映新文档，且生成新缓存条目", () => {
    clearRouteGraphCache();
    const map = makeLinearMap();
    expect(findShortestPath(map, { fromLocationId: "A", toLocationId: "C" }).totalHours).toBeCloseTo(5, 5);
    const sizeBefore = inspectRouteGraphCacheSize();
    // 原地加一条更近的直达边（写路径不允许这样改，但测试与旧代码都允许，缓存必须正确失效）。
    map.edges.push(makeEdge({ id: "e-ac", fromLocationId: "A", toLocationId: "C", distance: 5 }));
    const result = findShortestPath(map, { fromLocationId: "A", toLocationId: "C" });
    expect(result.totalHours).toBeCloseTo(1.25, 5);
    expect(result.path.map((p) => p.locationId)).toEqual(["A", "C"]);
    expect(inspectRouteGraphCacheSize(), "文档变化必须产生新条目而不是复用旧图").toBe(sizeBefore + 1);
  });

  it("LRU 容量封顶：大量参数组合下缓存不无限增长", () => {
    clearRouteGraphCache();
    const map = makeLinearMap();
    for (let chapter = 1; chapter <= 40; chapter += 1) {
      findShortestPath(map, { fromLocationId: "A", toLocationId: "C", asOfChapter: chapter });
    }
    expect(inspectRouteGraphCacheSize()).toBeLessThanOrEqual(32);
  });
});

// ---------------------------------------------------------------------------
// 投影缓存
// ---------------------------------------------------------------------------

describe("投影缓存（world-projection LRU）", () => {
  let storage: StorageDatabase;
  let tempDir: string;
  const now = new Date("2026-09-01T00:00:00.000Z");
  const isoMs = now.getTime();

  beforeEach(async () => {
    tempDir = join(tmpdir(), `novelfork-projection-cache-${crypto.randomUUID()}`);
    await mkdir(tempDir, { recursive: true });
    storage = createStorageDatabase({ databasePath: join(tempDir, "novelfork.db") });
    runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
    ensureNarrativeRevisionInfrastructure(storage);
    await createBookRepository(storage).create({
      id: "book-1", name: "缓存测试", jingweiMode: "dynamic", currentChapter: 1, createdAt: now, updatedAt: now,
    });
    await createStoryJingweiSectionRepository(storage).create({
      id: "sec-characters", bookId: "book-1", key: "characters", name: "characters", description: "", icon: null,
      order: 0, enabled: true, showInSidebar: true, participatesInAi: true, defaultVisibility: "tracked",
      fieldsJson: [], builtinKind: null, sourceTemplate: null, createdAt: now, updatedAt: now,
    });
    clearProjectionCache();
  });

  afterEach(async () => {
    storage.close();
    await rm(tempDir, { recursive: true, force: true });
    clearProjectionCache();
  });

  function makeMap(): WorldMapDocument {
    const map = createEmptyWorldMap();
    map.locations.push(
      { id: "A", name: "青云城", kind: "city", x: 0, y: 0 },
      { id: "C", name: "苍澜港", kind: "port", x: 200, y: 0 },
    );
    map.edges.push(makeEdge({ id: "e-ac", fromLocationId: "A", toLocationId: "C", distance: 100 }));
    return map;
  }

  function insertCharacterMovement(name: string, locationName: string, chapter: number) {
    storage.sqlite.prepare(`
      INSERT INTO narrative_entity (id, book_id, canonical_name, entity_type, aliases_json, attrs_json, entry_id,
        first_chapter, last_chapter, lifecycle, source, confidence, created_at, updated_at)
      VALUES (?, 'book-1', ?, 'character', '[]', '{}', NULL, 1, ?, 'active', 'settlement', 1.0, ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(`ent-${name}`, name, chapter, isoMs, isoMs);
    storage.sqlite.prepare(`
      INSERT INTO narrative_state_change (id, book_id, entity_id, fluent, new_value, chapter_number, evidence_text, confidence, recorded_at)
      VALUES (?, 'book-1', ?, '位置', ?, ?, NULL, 1.0, ?)
    `).run(`st-${name}-${chapter}-${crypto.randomUUID()}`, `ent-${name}`, locationName, chapter, isoMs);
  }

  it("相同输入命中缓存：返回同一冻结对象，重复调用不重新计算", async () => {
    const map = makeMap();
    insertCharacterMovement("林舟", "苍澜港", 2);
    const input = { storage, bookId: "book-1", map };
    const statsBefore = inspectProjectionCache();
    const first = await resolveWorldProjection(input);
    expect(inspectProjectionCache().misses).toBe(statsBefore.misses + 1);
    const hitsBefore = inspectProjectionCache().hits;
    const second = await resolveWorldProjection(input);
    expect(inspectProjectionCache().hits).toBe(hitsBefore + 1);
    expect(second).toBe(first);
    // 深冻结：调用方无法修改共享结果。
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.map)).toBe(true);
    expect(Object.isFrozen(first.map.characterPins)).toBe(true);
    expect(() => {
      (first.map as { locations: unknown[] }).locations = [];
    }).toThrow();
  });

  it("数据库写入后缓存失效：新增移动流水即重新计算", async () => {
    const map = makeMap();
    insertCharacterMovement("林舟", "苍澜港", 2);
    const input = { storage, bookId: "book-1", map };
    const first = await resolveWorldProjection(input);
    expect(first.characterPositions).toHaveLength(1);
    insertCharacterMovement("林舟", "青云城", 3);
    const missesBefore = inspectProjectionCache().misses;
    const second = await resolveWorldProjection(input);
    expect(inspectProjectionCache().misses, "DB 变化必须重新计算").toBe(missesBefore + 1);
    expect(second).not.toBe(first);
    expect(second.characterTracks["林舟"]).toHaveLength(2);
  });

  it("文档修改即失效：磁盘地图内容变化即重新计算", async () => {
    const map = makeMap();
    const input = { storage, bookId: "book-1", map };
    await resolveWorldProjection(input);
    const missesBefore = inspectProjectionCache().misses;
    map.locations.push({ id: "D", name: "天剑宗", kind: "sect", x: 100, y: 100 });
    const second = await resolveWorldProjection(input);
    expect(inspectProjectionCache().misses).toBe(missesBefore + 1);
    expect(second.map.locations.some((loc) => loc.id === "D")).toBe(true);
  });

  it("不同视角不串结果：pov 角色与普通投影各自缓存", async () => {
    const map = makeMap();
    insertCharacterMovement("林舟", "苍澜港", 2);
    const base = await resolveWorldProjection({ storage, bookId: "book-1", map });
    const pov = await resolveWorldProjection({ storage, bookId: "book-1", map, povCharacter: "林舟" });
    expect(pov).not.toBe(base);
    expect(pov.disclosure.pov?.character).toBe("林舟");
    expect(base.disclosure.pov).toBeUndefined();
    // 各自重复调用命中各自的缓存项。
    const hitsBefore = inspectProjectionCache().hits;
    await resolveWorldProjection({ storage, bookId: "book-1", map });
    await resolveWorldProjection({ storage, bookId: "book-1", map, povCharacter: "林舟" });
    expect(inspectProjectionCache().hits).toBe(hitsBefore + 2);
  });

  it("不同章节切片不串结果；失效章集合参与键", async () => {
    const map = makeMap();
    insertCharacterMovement("林舟", "苍澜港", 2);
    const ch1 = await resolveWorldProjection({ storage, bookId: "book-1", map, asOfChapter: 1 });
    const ch3 = await resolveWorldProjection({ storage, bookId: "book-1", map, asOfChapter: 3 });
    expect(ch1.characterPositions).toEqual([]);
    expect(ch3.characterPositions).toHaveLength(1);
    const fresh = await resolveWorldProjection({ storage, bookId: "book-1", map, asOfChapter: 3 });
    // 失效章集合不同 → 不同缓存键：第 2 章移动失效后轨迹为空，不能与无失效章的结果串用。
    const stale = await resolveWorldProjection({ storage, bookId: "book-1", map, asOfChapter: 3, staleChapters: [2] });
    expect(stale).not.toBe(fresh);
    expect(stale.map.characterPins).toEqual([]);
    expect(fresh.map.characterPins).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 写入侧版本戳（narrative_revision + 触发器）
// ---------------------------------------------------------------------------

describe("投影缓存数据库版本戳（narrative_revision 触发器）", () => {
  let storage: StorageDatabase;
  let tempDir: string;
  let dbPath: string;
  const now = new Date("2026-09-01T00:00:00.000Z");
  const isoMs = now.getTime();

  beforeEach(async () => {
    tempDir = join(tmpdir(), `novelfork-revision-${crypto.randomUUID()}`);
    await mkdir(tempDir, { recursive: true });
    dbPath = join(tempDir, "novelfork.db");
    storage = createStorageDatabase({ databasePath: dbPath });
    runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
    // 叙事记忆侧的表由 novel-plugin 的 schema 保障器创建（core 迁移只覆盖其中一部分），
    // 触发器必须对两个来源的表都生效。
    ensureNarrativeMemorySchema(storage);
    await createBookRepository(storage).create({
      id: "book-1", name: "版本戳测试", jingweiMode: "dynamic", currentChapter: 1, createdAt: now, updatedAt: now,
    });
    await createStoryJingweiSectionRepository(storage).create({
      id: "sec-characters", bookId: "book-1", key: "characters", name: "characters", description: "", icon: null,
      order: 0, enabled: true, showInSidebar: true, participatesInAi: true, defaultVisibility: "tracked",
      fieldsJson: [], builtinKind: null, sourceTemplate: null, createdAt: now, updatedAt: now,
    });
    clearProjectionCache();
  });

  afterEach(async () => {
    storage.close();
    await rm(tempDir, { recursive: true, force: true });
    clearProjectionCache();
  });

  it("叙事 schema 初始化即建齐触发器：INSERT/UPDATE/DELETE 均推进计数器", () => {
    expect(readNarrativeRevision(storage, "book-1")).toBe(0);
    ensureNarrativeRevisionInfrastructure(storage);
    const triggerCount = storage.sqlite
      .prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'narrative_revision_trg_%'`)
      .get()?.n ?? 0;
    // 12 张被跟踪表 × 3 个触发器（INSERT/UPDATE/DELETE）。
    expect(triggerCount).toBe(36);

    storage.sqlite.prepare(`
      INSERT INTO narrative_entity (id, book_id, canonical_name, entity_type, aliases_json, attrs_json, entry_id,
        first_chapter, last_chapter, lifecycle, source, confidence, created_at, updated_at)
      VALUES ('ent-x', 'book-1', '林舟', 'character', '[]', '{}', NULL, 1, 1, 'active', 'settlement', 1.0, ?, ?)
    `).run(isoMs, isoMs);
    expect(readNarrativeRevision(storage, "book-1")).toBe(1);

    // 原地 UPDATE（不改行数、不改 updated_at 语义无关——触发器不看列）也推进。
    storage.sqlite.prepare(`UPDATE narrative_entity SET canonical_name = '林小舟' WHERE id = 'ent-x'`).run();
    expect(readNarrativeRevision(storage, "book-1")).toBe(2);

    storage.sqlite.prepare(`DELETE FROM narrative_entity WHERE id = 'ent-x'`).run();
    expect(readNarrativeRevision(storage, "book-1")).toBe(3);

    // 幂等：重复补建不产生重复触发器、不重置计数器。
    ensureNarrativeRevisionInfrastructure(storage);
    expect(readNarrativeRevision(storage, "book-1")).toBe(3);
    const triggerCountAfter = storage.sqlite
      .prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'narrative_revision_trg_%'`)
      .get()?.n ?? 0;
    expect(triggerCountAfter).toBe(36);
  });

  it("旧库只读时旁路缓存；重新打开并初始化后补齐缺失的触发器", async () => {
    const legacyPath = join(tempDir, "legacy.db");
    const legacy = createStorageDatabase({ databasePath: legacyPath });
    try {
      runStorageMigrations(legacy, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
      legacy.sqlite.exec("PRAGMA query_only = ON");
      const input = { storage: legacy, bookId: "book-1", map: createEmptyWorldMap() };
      const first = await resolveWorldProjection(input);
      expect(await resolveWorldProjection(input)).not.toBe(first);
      expect(inspectProjectionCache().size).toBe(0);
    } finally {
      legacy.close();
    }
    const reopened = createStorageDatabase({ databasePath: legacyPath });
    try {
      ensureNarrativeRevisionInfrastructure(reopened);
      ensureNarrativeMemorySchema(reopened);
      reopened.sqlite.exec("DROP TRIGGER narrative_revision_trg_narrative_fact_update");
      ensureNarrativeMemorySchema(reopened);
      const triggers = reopened.sqlite.prepare<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'narrative_revision_trg_*'",
      ).all();
      expect(triggers).toHaveLength(36);
      const input = { storage, bookId: "book-1", map: createEmptyWorldMap() };
      const original = await resolveWorldProjection(input);
      const other = await resolveWorldProjection({ ...input, storage: reopened });
      expect(other).not.toBe(original);
      expect(await resolveWorldProjection(input)).toBe(original);
    } finally {
      reopened.close();
    }
  });

  it("经纬条目的原地修改随事务回滚；提交和删除均使缓存失效", async () => {
    const input = { storage, bookId: "book-1", map: createEmptyWorldMap() };
    storage.sqlite.exec(`INSERT INTO story_jingwei_entry
      (id, book_id, section_id, title, content_md, created_at, updated_at)
      VALUES ('entry-x', 'book-1', 'sec-characters', '林舟', '甲', 1, 1)`);
    const first = await resolveWorldProjection(input);
    const update = "UPDATE story_jingwei_entry SET content_md = '乙' WHERE id = 'entry-x'";
    storage.sqlite.exec(`BEGIN; ${update}; ROLLBACK;`);
    expect(await resolveWorldProjection(input)).toBe(first);
    storage.sqlite.exec(update);
    const next = await resolveWorldProjection(input);
    expect(next).not.toBe(first);
    storage.sqlite.exec("DELETE FROM story_jingwei_entry WHERE id = 'entry-x'");
    expect(await resolveWorldProjection(input)).not.toBe(next);
  });

  it("跨连接失效：另一连接写入后本连接缓存失效", async () => {
    const map = createEmptyWorldMap();
    map.locations.push({ id: "A", name: "青云城", kind: "city", x: 0, y: 0 });
    const input = { storage, bookId: "book-1", map };
    await resolveWorldProjection(input);
    const hitsBefore = inspectProjectionCache().hits;
    await resolveWorldProjection(input);
    expect(inspectProjectionCache().hits).toBe(hitsBefore + 1);

    // 用第二个独立连接写同一库文件——模拟另一进程/另一连接的写入。
    const secondConnection = createStorageDatabase({ databasePath: dbPath });
    try {
      secondConnection.sqlite.prepare(`
        INSERT INTO narrative_entity (id, book_id, canonical_name, entity_type, aliases_json, attrs_json, entry_id,
          first_chapter, last_chapter, lifecycle, source, confidence, created_at, updated_at)
        VALUES ('ent-x', 'book-1', '林舟', 'character', '[]', '{}', NULL, 1, 1, 'active', 'settlement', 1.0, ?, ?)
      `).run(isoMs, isoMs);
      secondConnection.sqlite.prepare(`
        INSERT INTO narrative_state_change (id, book_id, entity_id, fluent, new_value, chapter_number, evidence_text, confidence, recorded_at)
        VALUES ('st-cross', 'book-1', 'ent-x', '位置', '青云城', 2, NULL, 1.0, ?)
      `).run(isoMs);
    } finally {
      secondConnection.close();
    }

    // 即使第一连接只读，仍能看到第二连接提交的版本和实际位置。
    storage.sqlite.exec("PRAGMA query_only = ON");
    const missesBefore = inspectProjectionCache().misses;
    const updated = await resolveWorldProjection(input);
    expect(updated.characterPositions[0]?.locationId).toBe("A");
    expect(inspectProjectionCache().misses, "跨连接写入必须使缓存失效").toBe(missesBefore + 1);
  });

  it("写其他书不影响本书缓存键（按书计数）", async () => {
    await createBookRepository(storage).create({
      id: "book-2", name: "另一本书", jingweiMode: "dynamic", currentChapter: 1, createdAt: now, updatedAt: now,
    });
    const map = createEmptyWorldMap();
    map.locations.push({ id: "A", name: "青云城", kind: "city", x: 0, y: 0 });
    const input = { storage, bookId: "book-1", map };
    await resolveWorldProjection(input);

    storage.sqlite.prepare(`
      INSERT INTO narrative_entity (id, book_id, canonical_name, entity_type, aliases_json, attrs_json, entry_id,
        first_chapter, last_chapter, lifecycle, source, confidence, created_at, updated_at)
      VALUES ('ent-other', 'book-2', '路人', 'character', '[]', '{}', NULL, 1, 1, 'active', 'settlement', 1.0, ?, ?)
    `).run(isoMs, isoMs);
    expect(readNarrativeRevision(storage, "book-2")).toBe(1);
    expect(readNarrativeRevision(storage, "book-1")).toBe(0);

    const hitsBefore = inspectProjectionCache().hits;
    await resolveWorldProjection(input);
    expect(inspectProjectionCache().hits, "他书写入不应使本书缓存失效").toBe(hitsBefore + 1);
  });
});
