import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureNarrativeMemorySchema } from "../narrative-memory/storage.js";
import { loadWorldMap, saveWorldMap } from "./store.js";
import { createEmptyWorldMap } from "./types.js";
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
