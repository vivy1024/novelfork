/**
 * 世界地图性能基准（perf）。
 *
 * 合成数据：5000 地点 / 4000 路线 / 30 章。
 * 不改行为，只计时——基准数字从输出读取（perf now=…），用于对比
 * 二叉堆化与投影缓存前后的耗时。断言只验证结果正确性与宽松的上限，
 * 不卡绝对数字，避免机器性能差异导致假失败。
 */

import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { createBookRepository } from "../jingwei/repositories/book-repo.js";
import { createStoryJingweiSectionRepository } from "../jingwei/repositories/section-repo.js";
import {
  buildSpatialBriefForChapter,
  clearRouteGraphCache,
  detectSpatialContinuityIssues,
  findShortestPath,
} from "./spatial-query.js";
import { ensureNarrativeMemorySchema } from "../narrative-memory/storage.js";
import { clearProjectionCache, inspectProjectionCache, resolveWorldProjection } from "./world-projection.js";
import * as revisionStore from "../narrative-memory/projection-revision.js";
import { createEmptyWorldMap, type WorldMapDocument, type WorldRouteEdge } from "./types.js";

const LOCATION_COUNT = 5000;
const ROUTE_COUNT = 4000;
const CHAPTER_COUNT = 30;
const CHARACTER_COUNT = 15;

/** 确定性伪随机（mulberry32），保证基准可复现。 */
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

function locationId(index: number): string {
  return `loc-${String(index).padStart(5, "0")}`;
}

function buildPerfMap(): { map: WorldMapDocument; queryPairs: Array<{ from: string; to: string }> } {
  const random = createRandom(20261201);
  const map = createEmptyWorldMap();
  // 分层包含树：每 20 个叶地点挂一个父县，每 5 个县挂一个州。
  for (let i = 0; i < LOCATION_COUNT; i += 1) {
    const county = Math.floor(i / 20);
    const province = Math.floor(county / 5);
    const isLeaf = i % 20 !== 0;
    map.locations.push({
      id: locationId(i),
      name: `地点${i}`,
      kind: isLeaf ? "city" : "capital",
      x: (i % 71) * 13,
      y: (i % 53) * 17,
      ...(i % 20 === 0 && i >= 20 ? { parentLocationId: locationId(Math.floor(i / 100) * 100) } : {}),
      ...(province !== undefined && i % 100 === 0 && i >= 100 ? { parentLocationId: locationId(Math.floor(i / 500) * 500) } : {}),
    });
  }
  const edges: WorldRouteEdge[] = [];
  // 主干环：保证整体连通。
  for (let i = 0; i < LOCATION_COUNT && edges.length < ROUTE_COUNT; i += 1) {
    edges.push({
      id: `edge-ring-${i}`,
      fromLocationId: locationId(i),
      toLocationId: locationId((i + 1) % LOCATION_COUNT),
      bidirectional: true,
      distance: 3 + random() * 30,
      terrain: "road",
    });
  }
  // 随机稀疏边：一部分带生效窗（逼出按章重建），一小撮封锁。
  let index = 0;
  while (edges.length < ROUTE_COUNT) {
    index += 1;
    const a = Math.floor(random() * LOCATION_COUNT);
    const b = Math.floor(random() * LOCATION_COUNT);
    if (a === b) continue;
    const terrain = index % 23 === 0 ? "blocked" : (["road", "road", "mountain", "sea", "air"] as const)[index % 5]!;
    edges.push({
      id: `edge-rand-${index}`,
      fromLocationId: locationId(a),
      toLocationId: locationId(b),
      bidirectional: index % 7 !== 0,
      distance: 1 + random() * 60,
      terrain,
      // 1/3 的随机边带 10–20 章窗口（窗口绕不开缓存键，也放大按章变化的真实成本）。
      ...(index % 3 === 0
        ? { validFromChapter: 1 + Math.floor(random() * 10), validUntilChapter: 10 + Math.floor(random() * 10) }
        : {}),
    });
  }
  map.edges.push(...edges);

  // 15 个角色 × 30 章各一枚 author 锚点（真实长途移动）。
  for (let c = 0; c < CHARACTER_COUNT; c += 1) {
    let cursor = Math.floor(random() * LOCATION_COUNT);
    for (let chapter = 1; chapter <= CHAPTER_COUNT; chapter += 1) {
      cursor = (cursor + 97 + Math.floor(random() * 131)) % LOCATION_COUNT;
      map.characterPins.push({
        id: `pin-${c}-${chapter}`,
        characterName: `角色${c}`,
        locationId: locationId(cursor),
        chapterNumber: chapter,
        source: "author",
      });
    }
  }

  const queryPairs = Array.from({ length: 24 }, () => ({
    from: locationId(Math.floor(random() * LOCATION_COUNT)),
    to: locationId(Math.floor(random() * LOCATION_COUNT)),
  }));
  return { map, queryPairs };
}

function time<T>(fn: () => T): { result: T; ms: number } {
  const start = performance.now();
  const result = fn();
  return { result, ms: performance.now() - start };
}

async function timeAsync<T>(fn: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const start = performance.now();
  const result = await fn();
  return { result, ms: performance.now() - start };
}

describe("世界地图性能基准（5000 地点 / 4000 路线 / 30 章）", () => {
  let storage: StorageDatabase | undefined;
  let tempDir: string | undefined;
  const now = new Date("2026-09-01T00:00:00.000Z");
  const isoMs = now.getTime();

  beforeEach(async () => {
    tempDir = join(tmpdir(), `novelfork-map-perf-${crypto.randomUUID()}`);
    await mkdir(tempDir, { recursive: true });
    storage = createStorageDatabase({ databasePath: join(tempDir, "novelfork.db") });
    runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
    revisionStore.ensureNarrativeRevisionInfrastructure(storage);
    await createBookRepository(storage).create({
      id: "book-1", name: "性能基准", jingweiMode: "dynamic", currentChapter: 1, createdAt: now, updatedAt: now,
    });
    await createStoryJingweiSectionRepository(storage).create({
      id: "sec-characters", bookId: "book-1", key: "characters", name: "characters", description: "", icon: null,
      order: 0, enabled: true, showInSidebar: true, participatesInAi: true, defaultVisibility: "tracked",
      fieldsJson: [], builtinKind: null, sourceTemplate: null, createdAt: now, updatedAt: now,
    });
  });

  afterEach(async () => {
    storage?.close();
    storage = undefined;
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it("寻路：同章重复 24 对查询（固定图，可命中图缓存）", { timeout: 300000 }, () => {
    const { map, queryPairs } = buildPerfMap();
    const chapter = 15;
    const started = performance.now();
    let reachable = 0;
    for (const pair of queryPairs) {
      const result = findShortestPath(map, { fromLocationId: pair.from, toLocationId: pair.to, mode: "walk", asOfChapter: chapter });
      if (result.reachable) reachable += 1;
    }
    const totalMs = performance.now() - started;
    console.log(`[perf] shortestPath x${queryPairs.length} same-chapter total=${totalMs.toFixed(1)}ms avg=${(totalMs / queryPairs.length).toFixed(1)}ms reachable=${reachable}`);
    expect(reachable).toBeGreaterThan(0);
  });

  it("寻路：逐章递增 30 章 × 8 对（asOfChapter 变化，图参数漂移）", { timeout: 300000 }, () => {
    const { map, queryPairs } = buildPerfMap();
    const started = performance.now();
    let queries = 0;
    for (let chapter = 1; chapter <= CHAPTER_COUNT; chapter += 1) {
      for (const pair of queryPairs.slice(0, 8)) {
        findShortestPath(map, { fromLocationId: pair.from, toLocationId: pair.to, mode: "walk", asOfChapter: chapter });
        queries += 1;
      }
    }
    const totalMs = performance.now() - started;
    console.log(`[perf] shortestPath x${queries} sweeping-chapters total=${totalMs.toFixed(1)}ms avg=${(totalMs / queries).toFixed(1)}ms`);
    expect(queries).toBe(240);
  });

  it("空间体检：15 角色 × 30 章连续移动检测", { timeout: 600000 }, () => {
    const { map } = buildPerfMap();
    const { result, ms } = time(() => detectSpatialContinuityIssues(map, { asOfChapter: CHAPTER_COUNT }));
    console.log(`[perf] detectSpatialContinuityIssues pairs=${result.checkedPairs} total=${ms.toFixed(1)}ms issues=${result.issues.length}`);
    expect(result.checkedPairs).toBeGreaterThanOrEqual(200);
  });

  it("章节简报：8 个地点注入简报", { timeout: 300000 }, () => {
    const { map } = buildPerfMap();
    const locationIds = Array.from({ length: 8 }, (_, i) => locationId(i * 613));
    const { result, ms } = time(() => buildSpatialBriefForChapter(map, { locationIds, asOfChapter: CHAPTER_COUNT }));
    console.log(`[perf] buildSpatialBriefForChapter locations=${locationIds.length} total=${ms.toFixed(1)}ms bytes=${result.length}`);
    expect(result).toContain("空间上下文");
  });

  it("投影：resolveWorldProjection 首次 + 重复相同输入（缓存收益区）", { timeout: 600000 }, async () => {
    const { map } = buildPerfMap();
    const db = storage!;
    // 给投影制造叙事记忆负载：15 角色 × 30 章位置流水 + 实体索引。
    for (let c = 0; c < CHARACTER_COUNT; c += 1) {
      db.sqlite.prepare(`
        INSERT INTO narrative_entity (id, book_id, canonical_name, entity_type, aliases_json, attrs_json, entry_id,
          first_chapter, last_chapter, lifecycle, source, confidence, created_at, updated_at)
        VALUES (?, 'book-1', ?, 'character', '[]', '{}', NULL, 1, ?, 'active', 'settlement', 1.0, ?, ?)
      `).run(`ent-perf-${c}`, `角色${c}`, CHAPTER_COUNT, isoMs, isoMs);
      for (let chapter = 1; chapter <= CHAPTER_COUNT; chapter += 1) {
        const pin = map.characterPins.find((p) => p.characterName === `角色${c}` && p.chapterNumber === chapter);
        const locationName = map.locations.find((loc) => loc.id === pin?.locationId)?.name ?? "未知";
        db.sqlite.prepare(`
          INSERT INTO narrative_state_change (id, book_id, entity_id, fluent, new_value, chapter_number, evidence_text, confidence, recorded_at)
          VALUES (?, 'book-1', ?, '位置', ?, ?, NULL, 1.0, ?)
        `).run(`st-perf-${c}-${chapter}`, `ent-perf-${c}`, locationName, chapter, isoMs);
      }
    }

    const first = await timeAsync(() => resolveWorldProjection({ storage: db, bookId: "book-1", map, asOfChapter: CHAPTER_COUNT }));
    console.log(`[perf] resolveWorldProjection first total=${first.ms.toFixed(1)}ms pins=${first.result.map.characterPins.length}`);
    expect(first.result.characterPositions.length).toBeGreaterThan(0);

    const repeats: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const run = await timeAsync(() => resolveWorldProjection({ storage: db, bookId: "book-1", map, asOfChapter: CHAPTER_COUNT }));
      repeats.push(run.ms);
    }
    console.log(`[perf] resolveWorldProjection repeat x3 = ${repeats.map((ms) => ms.toFixed(1)).join(" / ")}ms`);
  });
});

// ---------------------------------------------------------------------------
// 大书基准：2000 地点 / 3000 章 / 5000 经纬条目
// 对比「内容哈希指纹键」（改前）与「写入侧版本戳键」（改后）的缓存键成本。
// 仅在测试中替换数据库键函数，生产投影、LRU、冻结和地图序列化完全相同。
// ---------------------------------------------------------------------------

/** 旧版完整行哈希（含经纬正文），仅作为基准对照。 */
function projectionDbFingerprint(storage: StorageDatabase, bookId: string): string {
  const hash = sha256.create();
  const encoder = new TextEncoder();
  const feed = (text: string) => hash.update(encoder.encode(text));
  for (const table of revisionStore.NARRATIVE_PROJECTION_TRACKED_TABLES) {
    const order = table === "story_jingwei_entry" ? "id" : "rowid";
    feed(table);
    const rows = storage.sqlite.prepare<Record<string, unknown>>(
      `SELECT * FROM ${table} WHERE book_id = ? ORDER BY ${order} ASC`,
    ).all(bookId);
    for (const row of rows) {
      feed("|row|");
      for (const key of Object.keys(row)) {
        const cell = `${key}=${row[key] ?? ""}`;
        feed(`${cell.length}:${cell}|`);
      }
    }
  }
  return Array.from(hash.digest(), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("大书基准（2000 地点 / 3000 章 / 5000 经纬条目）缓存键对比", () => {
  const BIG_LOCATIONS = 2000;
  const BIG_CHAPTERS = 3000;
  const BIG_ENTRIES = 5000;
  const BIG_CHARACTERS = 8;
  const SWEEP_CHAPTERS = 30;

  let storage: StorageDatabase;
  let tempDir: string;
  const now = new Date("2026-09-01T00:00:00.000Z");
  const isoMs = now.getTime();

  beforeEach(async () => {
    tempDir = join(tmpdir(), `novelfork-bigbook-perf-${crypto.randomUUID()}`);
    await mkdir(tempDir, { recursive: true });
    storage = createStorageDatabase({ databasePath: join(tempDir, "novelfork.db") });
    runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
    ensureNarrativeMemorySchema(storage);
    await createBookRepository(storage).create({
      id: "book-1", name: "大书基准", jingweiMode: "dynamic", currentChapter: BIG_CHAPTERS, createdAt: now, updatedAt: now,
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

  it("拖时间条连续切章 + 同章重复：内容哈希键 vs 版本戳键", { timeout: 600000 }, async () => {
    const random = createRandom(20261202);
    // ---- 合成 2000 地点 / 连通路线 ----
    const map = createEmptyWorldMap();
    for (let i = 0; i < BIG_LOCATIONS; i += 1) {
      map.locations.push({
        id: locationId(i),
        name: `大地点${i}`,
        kind: "city",
        x: (i % 45) * 21,
        y: Math.floor(i / 45) * 19,
      });
    }
    for (let i = 0; i < BIG_LOCATIONS; i += 1) {
      map.edges.push({
        id: `big-ring-${i}`,
        fromLocationId: locationId(i),
        toLocationId: locationId((i + 1) % BIG_LOCATIONS),
        bidirectional: true,
        distance: 2 + random() * 20,
        terrain: "road",
      });
    }

    // ---- 播种数据库（含触发器写入开销，一并计时披露）----
    const seedStarted = performance.now();
    // 每章一条独立时间锚，确保 3000 章确实进入数据库和按章投影。
    const anchor = storage.sqlite.prepare(`
      INSERT INTO narrative_story_time_anchor
        (id, book_id, chapter_number, ordinal, kind, expression, evidence_text, anchor_json, created_at)
      VALUES (?, 'book-1', ?, 0, 'relative', '次日', '次日', '{"offsetDays":1}', ?)
    `);
    storage.sqlite.transaction(() => {
      for (let chapter = 1; chapter <= BIG_CHAPTERS; chapter += 1) {
        anchor.run(`anchor-${chapter}`, chapter, isoMs);
      }
    })();
    // 8 角色，每 200 章一条位置流水（避免按章体检成本爆炸）。
    const entityStmt = storage.sqlite.prepare(`
      INSERT INTO narrative_entity (id, book_id, canonical_name, entity_type, aliases_json, attrs_json, entry_id,
        first_chapter, last_chapter, lifecycle, source, confidence, created_at, updated_at)
      VALUES (?, 'book-1', ?, 'character', '[]', '{}', NULL, 1, ?, 'active', 'settlement', 1.0, ?, ?)
    `);
    const stateStmt = storage.sqlite.prepare(`
      INSERT INTO narrative_state_change (id, book_id, entity_id, fluent, new_value, chapter_number, evidence_text, confidence, recorded_at)
      VALUES (?, 'book-1', ?, '位置', ?, ?, NULL, 1.0, ?)
    `);
    for (let c = 0; c < BIG_CHARACTERS; c += 1) {
      entityStmt.run(`big-ent-${c}`, `大角色${c}`, BIG_CHAPTERS, isoMs, isoMs);
      for (let chapter = 1; chapter <= BIG_CHAPTERS; chapter += 200) {
        const locIndex = Math.floor(random() * BIG_LOCATIONS);
        stateStmt.run(`big-st-${c}-${chapter}`, `big-ent-${c}`, `大地点${locIndex}`, chapter, isoMs);
      }
    }
    // 5000 条经纬条目，各带一段正文（真实大书的内容体量）。
    const entryStmt = storage.sqlite.prepare(`
      INSERT INTO story_jingwei_entry (
        id, book_id, section_id, title, content_md, summary_md, category, fields_json, custom_fields_json,
        parent_id, sort_order, lifecycle, status, version, tags_json, aliases_json,
        related_chapter_numbers_json, related_entry_ids_json, visibility_rule_json, participates_in_ai, token_budget,
        priority_tier, layer, importance, summary_l0, source, revision_history, conflict_status, conflict_detail,
        created_at, updated_at, deleted_at
      ) VALUES (?, 'book-1', 'sec-characters', ?, ?, NULL, 'character', '{}', '{}',
        NULL, 0, 'active', 'confirmed', 1, '[]', '[]',
        '[]', '[]', '{"type":"tracked"}', 1, NULL,
        'auto', 'dynamic', 40, NULL, 'user', '[]', 'none', NULL,
        ?, ?, NULL)
    `);
    const filler = "这是一段用于模拟大书经纬条目正文的文本，包含若干设定细节。".repeat(12);
    for (let i = 0; i < BIG_ENTRIES; i += 1) {
      entryStmt.run(`big-entry-${i}`, `词条${i}`, `【词条${i}】${filler}${i}`, isoMs, isoMs);
    }
    const seedMs = performance.now() - seedStarted;
    console.log(`[perf-big] seed rows: entries=${BIG_ENTRIES} state-changes=${BIG_CHARACTERS * Math.ceil(BIG_CHAPTERS / 200)} seed=${seedMs.toFixed(1)}ms`);

    const readRevision = revisionStore.readNarrativeRevisionKey;
    async function runWorkload(readKey: typeof readRevision) {
      clearProjectionCache();
      clearRouteGraphCache();
      let keyMs = 0;
      const spy = vi.spyOn(revisionStore, "readNarrativeRevisionKey").mockImplementation((db, bookId) => {
        const started = performance.now();
        const key = readKey(db, bookId);
        keyMs += performance.now() - started;
        return key;
      });
      const project = (asOfChapter: number) => resolveWorldProjection({ storage, bookId: "book-1", map, asOfChapter });
      try {
        const sweepStart = performance.now();
        for (let step = 1; step <= SWEEP_CHAPTERS; step += 1) {
          await project(BIG_CHAPTERS - SWEEP_CHAPTERS + step);
        }
        const sweepMs = performance.now() - sweepStart;
        const repeatStart = performance.now();
        for (let i = 0; i < 10; i += 1) await project(BIG_CHAPTERS);
        const repeatMs = performance.now() - repeatStart;
        expect(inspectProjectionCache()).toMatchObject({ hits: 10, misses: SWEEP_CHAPTERS });
        expect(spy).toHaveBeenCalledTimes(SWEEP_CHAPTERS + 10);
        return { sweepMs, repeatMs, keyMs };
      } finally {
        spy.mockRestore();
      }
    }

    const revision = await runWorkload(readRevision);
    const contentHash = await runWorkload(projectionDbFingerprint);

    console.log(`[perf-big] content-hash-key  sweep-30chapters=${contentHash.sweepMs.toFixed(1)}ms repeat-x10=${contentHash.repeatMs.toFixed(1)}ms key-total=${contentHash.keyMs.toFixed(1)}ms`);
    console.log(`[perf-big] revision-key      sweep-30chapters=${revision.sweepMs.toFixed(1)}ms repeat-x10=${revision.repeatMs.toFixed(1)}ms key-total=${revision.keyMs.toFixed(1)}ms`);
    console.log(`[perf-big] key-cost-per-call content-hash=${(contentHash.keyMs / (SWEEP_CHAPTERS + 10)).toFixed(2)}ms revision=${(revision.keyMs / (SWEEP_CHAPTERS + 10)).toFixed(2)}ms`);

    // 正确性约束：版本戳键的调用开销必须远低于内容哈希键。
    expect(revision.keyMs).toBeLessThan(contentHash.keyMs / 5);
  });
});
