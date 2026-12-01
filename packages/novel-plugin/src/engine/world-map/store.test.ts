/**
 * 世界地图持久化层测试：原子写、历史快照滚动、恢复、乐观并发、经纬同步不覆盖手工摆放。
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  collectJingweiSyncCandidates,
  listWorldMapHistory,
  loadWorldMap,
  restoreWorldMapFromHistory,
  saveWorldMap,
  syncLocationsAndFactionsFromJingwei,
  WorldMapError,
  WORLD_MAP_RELATIVE_PATH,
} from "./store.js";
import { createEmptyWorldMap, type WorldMapDocument } from "./types.js";

let tempDir: string;
let bookRoot: string;

beforeEach(async () => {
  tempDir = join(tmpdir(), `novelfork-worldmap-store-${crypto.randomUUID()}`);
  bookRoot = join(tempDir, "book-1");
  await mkdir(bookRoot, { recursive: true });
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function makeMap(overrides: Partial<WorldMapDocument> = {}): WorldMapDocument {
  return {
    ...createEmptyWorldMap(),
    locations: [
      { id: "loc-a", name: "青云城", kind: "city", x: 100, y: 100 },
      { id: "loc-b", name: "白帝城", kind: "capital", x: 300, y: 200 },
    ],
    ...overrides,
  };
}

describe("世界地图持久化", () => {
  it("无文件时返回带默认比例尺的空地图", async () => {
    const loaded = await loadWorldMap(bookRoot);
    expect(loaded.revision).toBeNull();
    expect(loaded.map.schemaVersion).toBe(1);
    expect(loaded.map.scale.unit).toBe("km");
    expect(loaded.map.scale.travelSpeeds.walk).toBeGreaterThan(0);
    expect(loaded.map.locations).toEqual([]);
  });

  it("保存后可读回，内容一致且 revision 非空", async () => {
    const map = makeMap();
    const saved = await saveWorldMap(bookRoot, { map });
    expect(saved.revision).toMatch(/^[a-f0-9]{64}$/u);

    const loaded = await loadWorldMap(bookRoot);
    expect(loaded.revision).toBe(saved.revision);
    expect(loaded.map.locations.map((l) => l.name)).toEqual(["青云城", "白帝城"]);

    // 原子写的是格式化 JSON
    const raw = await readFile(join(bookRoot, WORLD_MAP_RELATIVE_PATH), "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(JSON.parse(raw).schemaVersion).toBe(1);
  });

  it("earth 模式下带 geo 的地点保存时由 geo 幂等派生 x/y，重复保存 revision 稳定 (Slice 1D)", async () => {
    const map = createEmptyWorldMap();
    // 阶段 0 后新建默认底图已是 free；本用例是旧 earth 文档的兼容回归，必须显式声明 earth
    map.basemap = { ...map.basemap!, mode: "earth" };
    map.locations.push({
      id: "loc-bj",
      name: "北京",
      kind: "capital",
      x: 1, // 故意写错的像素坐标
      y: 1,
      geo: { lat: 39.9042, lng: 116.4074 },
    });
    const first = await saveWorldMap(bookRoot, { map });
    const bj = first.map.locations[0]!;
    expect(bj.x).toBeGreaterThan(1500);
    expect(bj.y).toBeGreaterThan(200);
    const second = await saveWorldMap(bookRoot, { map: first.map });
    expect(second.revision).toBe(first.revision);
  });

  it("覆盖写入前旧版本进入历史快照，滚动保留最近 10 份", async () => {
    await saveWorldMap(bookRoot, { map: makeMap() });
    for (let i = 0; i < 12; i += 1) {
      await saveWorldMap(bookRoot, {
        map: makeMap({ locations: [{ id: "loc-a", name: `第${i}版`, kind: "city", x: i, y: i }] }),
      });
    }
    const history = await listWorldMapHistory(bookRoot);
    expect(history.length).toBe(10);
    // 最近的最靠前，且带计数信息
    expect(history[0]!.locationCount).toBe(1);
    expect(history[0]!.savedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
  });

  it("从历史快照恢复后内容回滚，且恢复动作本身也生成新快照", async () => {
    const v1 = await saveWorldMap(bookRoot, {
      map: makeMap({ locations: [{ id: "loc-a", name: "旧版地名", kind: "city", x: 1, y: 1 }] }),
    });
    await saveWorldMap(bookRoot, {
      map: makeMap({ locations: [{ id: "loc-a", name: "新版地名", kind: "city", x: 1, y: 1 }] }),
    });
    const history = await listWorldMapHistory(bookRoot);
    expect(history.length).toBe(1);

    const restored = await restoreWorldMapFromHistory(bookRoot, history[0]!.id);
    expect(restored.map.locations[0]!.name).toBe("旧版地名");
    // 恢复也是一次写入：当前（新版）被快照进历史，可再撤回恢复
    const afterHistory = await listWorldMapHistory(bookRoot);
    expect(afterHistory.length).toBe(2);
    // 恢复后的内容与 v1 逐字节相同（v1 写入时同样经 JSON 规范化），revision 相同
    expect(restored.revision).toBe(v1.revision);
  });

  it("恢复到不存在或非法的快照报对应错误", async () => {
    await expect(restoreWorldMapFromHistory(bookRoot, "../../etc/passwd")).rejects.toMatchObject({
      code: "WORLD_MAP_INVALID_INPUT",
    });
    await expect(restoreWorldMapFromHistory(bookRoot, "nonexistent")).rejects.toMatchObject({
      code: "WORLD_MAP_NOT_FOUND",
    });
  });

  it("expectedRevision 乐观并发：版本匹配放行，不匹配抛 409 对应错误", async () => {
    const saved = await saveWorldMap(bookRoot, { map: makeMap() });

    await expect(saveWorldMap(bookRoot, {
      map: makeMap(),
      expectedRevision: saved.revision,
      enforceRevision: true,
    })).resolves.toBeTruthy();

    await expect(saveWorldMap(bookRoot, {
      map: makeMap(),
      expectedRevision: "stale-revision",
      enforceRevision: true,
    })).rejects.toMatchObject({ code: "WORLD_MAP_REVISION_CONFLICT" });

    // 文件已存在但调用方认为还是空图（expectedRevision null）也冲突
    await expect(saveWorldMap(bookRoot, {
      map: makeMap(),
      expectedRevision: null,
      enforceRevision: true,
    })).rejects.toMatchObject({ code: "WORLD_MAP_REVISION_CONFLICT" });
  });

  it("结构不合法的地图被拒绝且不写盘", async () => {
    await expect(saveWorldMap(bookRoot, {
      map: { schemaVersion: 2, locations: [] },
    })).rejects.toMatchObject({ code: "WORLD_MAP_INVALID_INPUT" });
    const loaded = await loadWorldMap(bookRoot);
    expect(loaded.revision).toBeNull();
  });

  it("损坏文件报 WORLD_MAP_CORRUPTED 并带三段式解释", async () => {
    await mkdir(join(bookRoot, "story"), { recursive: true });
    await writeFile(join(bookRoot, WORLD_MAP_RELATIVE_PATH), "{not json", "utf8");
    const error = await loadWorldMap(bookRoot).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WorldMapError);
    expect((error as WorldMapError).code).toBe("WORLD_MAP_CORRUPTED");
    expect((error as WorldMapError).explanation).toMatchObject({
      what: expect.any(String),
      why: expect.any(String),
      next: expect.any(String),
    });
  });

  it("H5：重复 id 的地图被拒绝且不写盘", async () => {
    const dup = makeMap();
    dup.locations.push({ id: "loc-a", name: "同名ID的另一座城", kind: "city", x: 0, y: 0 });
    await expect(saveWorldMap(bookRoot, { map: dup })).rejects.toMatchObject({ code: "WORLD_MAP_INVALID_INPUT" });
    const loaded = await loadWorldMap(bookRoot);
    expect(loaded.revision).toBeNull();
  });

  it("H5：悬空端点的路线、悬空势力/区域引用与时间窗颠倒都被拒绝", async () => {
    // 悬空路线端点
    const danglingEdge = makeMap();
    danglingEdge.edges.push({
      id: "e-ghost", fromLocationId: "loc-a", toLocationId: "loc-nowhere",
      bidirectional: true, distance: 10, terrain: "road",
    });
    await expect(saveWorldMap(bookRoot, { map: danglingEdge })).rejects.toMatchObject({ code: "WORLD_MAP_INVALID_INPUT" });

    // 悬空 factionId
    const danglingFaction = makeMap();
    danglingFaction.locations[0] = { ...danglingFaction.locations[0]!, factionId: "fac-ghost" };
    await expect(saveWorldMap(bookRoot, { map: danglingFaction })).rejects.toMatchObject({ code: "WORLD_MAP_INVALID_INPUT" });

    // 悬空 regionId
    const danglingRegion = makeMap();
    danglingRegion.locations[0] = { ...danglingRegion.locations[0]!, regionId: "region-ghost" };
    await expect(saveWorldMap(bookRoot, { map: danglingRegion })).rejects.toMatchObject({ code: "WORLD_MAP_INVALID_INPUT" });

    // 章节可见窗口颠倒
    const invertedWindow = makeMap();
    invertedWindow.edges.push({
      id: "e-ab", fromLocationId: "loc-a", toLocationId: "loc-b",
      bidirectional: true, distance: 10, terrain: "road",
      validFromChapter: 20, validUntilChapter: 5,
    });
    await expect(saveWorldMap(bookRoot, { map: invertedWindow })).rejects.toMatchObject({ code: "WORLD_MAP_INVALID_INPUT" });

    // 悬空角色锚点
    const danglingPin = makeMap();
    danglingPin.characterPins.push({
      id: "pin-1", characterName: "林舟", locationId: "loc-nowhere", chapterNumber: 1, source: "author",
    });
    await expect(saveWorldMap(bookRoot, { map: danglingPin })).rejects.toMatchObject({ code: "WORLD_MAP_INVALID_INPUT" });

    // 对照：引用完整的地图照常保存
    const valid = makeMap();
    valid.regions.push({ id: "region-1", name: "东域" });
    valid.locations[0] = { ...valid.locations[0]!, regionId: "region-1" };
    valid.edges.push({
      id: "e-ab", fromLocationId: "loc-a", toLocationId: "loc-b",
      bidirectional: true, distance: 10, terrain: "road",
    });
    valid.characterPins.push({
      id: "pin-1", characterName: "林舟", locationId: "loc-a", chapterNumber: 1, source: "author",
    });
    await expect(saveWorldMap(bookRoot, { map: valid })).resolves.toBeTruthy();
  });
});

describe("经纬同步", () => {
  const jingweiEntries = [
    { id: "entry-1", title: "落霞宗", category: "locations", fields: { kind: "sect" }, summaryMd: "主角师门", contentMd: "" },
    { id: "entry-2", title: "黑水沼泽", category: "locations", fields: {}, summaryMd: null, contentMd: "危险禁地" },
    { id: "entry-3", title: "玄天宗", category: "factions", fields: {}, summaryMd: "正道魁首", contentMd: "" },
    { id: "entry-4", title: "血刀门", category: "factions", fields: {}, summaryMd: null, contentMd: "" },
    { id: "entry-5", title: "林舟", category: "characters", fields: {}, summaryMd: null, contentMd: "" },
  ];

  it("经纬地点/势力入图，角色分类不入图", () => {
    const result = syncLocationsAndFactionsFromJingwei(createEmptyWorldMap(), jingweiEntries);
    expect(result.addedLocations).toEqual(["落霞宗", "黑水沼泽"]);
    expect(result.addedFactions).toEqual(["玄天宗", "血刀门"]);
    expect(result.map.locations).toHaveLength(2);
    expect(result.map.factions).toHaveLength(2);

    const sect = result.map.locations.find((l) => l.name === "落霞宗")!;
    expect(sect.kind).toBe("sect");
    expect(sect.jingweiEntryId).toBe("entry-1");
    expect(sect.summary).toBe("主角师门");
    // 网格防重叠坐标：两个节点坐标不同
    const swamp = result.map.locations.find((l) => l.name === "黑水沼泽")!;
    expect(sect.x !== swamp.x || sect.y !== swamp.y).toBe(true);
  });

  it("绝不覆盖作者已手工摆放的坐标与已有节点；同步可重复执行幂等", () => {
    const manual = createEmptyWorldMap();
    manual.locations.push({
      id: "loc-manual",
      name: "落霞宗",
      kind: "city", // 作者手工改成城市
      x: 777,
      y: 888,
      jingweiEntryId: "entry-1",
    });
    manual.factions.push({
      id: "fac-manual",
      name: "玄天宗",
      color: "#123456",
      jingweiEntryId: "entry-3",
      controlledLocationIds: ["loc-manual"],
    });

    const result = syncLocationsAndFactionsFromJingwei(manual, jingweiEntries);
    // 已入图的不重复添加
    expect(result.addedLocations).toEqual(["黑水沼泽"]);
    expect(result.addedFactions).toEqual(["血刀门"]);
    const sect = result.map.locations.find((l) => l.name === "落霞宗")!;
    expect(sect.x).toBe(777);
    expect(sect.y).toBe(888);
    expect(sect.kind).toBe("city");
    const faction = result.map.factions.find((f) => f.name === "玄天宗")!;
    expect(faction.color).toBe("#123456");
    expect(faction.controlledLocationIds).toEqual(["loc-manual"]);

    // 再同步一次：全部幂等，无新增
    const second = syncLocationsAndFactionsFromJingwei(result.map, jingweiEntries);
    expect(second.addedLocations).toEqual([]);
    expect(second.addedFactions).toEqual([]);
  });

  it("同名不同经纬条目不重复入图；经纬 fields 显式 x/y 被尊重", () => {
    const result = syncLocationsAndFactionsFromJingwei(createEmptyWorldMap(), [
      { id: "e1", title: "云州城", category: "locations", fields: { x: 500, y: 600 }, summaryMd: null, contentMd: "" },
      { id: "e2", title: "云州城", category: "locations", fields: {}, summaryMd: null, contentMd: "" },
    ]);
    expect(result.addedLocations).toEqual(["云州城"]);
    expect(result.map.locations).toHaveLength(1);
    expect(result.map.locations[0]).toMatchObject({ x: 500, y: 600 });
  });

  it("collectJingweiSyncCandidates 预演只报未入图候选，不修改地图", () => {
    const map = createEmptyWorldMap();
    map.locations.push({ id: "loc-1", name: "落霞宗", kind: "sect", x: 0, y: 0, jingweiEntryId: "entry-1" });
    const candidates = collectJingweiSyncCandidates(map, jingweiEntries);
    expect(candidates.locations.map((e) => e.title)).toEqual(["黑水沼泽"]);
    expect(candidates.factions.map((e) => e.title)).toEqual(["玄天宗", "血刀门"]);
    expect(map.locations).toHaveLength(1);
  });

  it("H4：已入图实体补空缺 summary 计入 updatedSummaries，幂等后为 0", () => {
    const map = createEmptyWorldMap();
    // 落霞宗已入图但没写简介；经纬条目 entry-1 有 summaryMd
    map.locations.push({
      id: "loc-luoxia", name: "落霞宗", kind: "sect", x: 10, y: 10, jingweiEntryId: "entry-1",
    });
    map.factions.push({
      id: "fac-xuan", name: "玄天宗", color: "#123456", jingweiEntryId: "entry-3", controlledLocationIds: ["loc-luoxia"],
    });
    const result = syncLocationsAndFactionsFromJingwei(map, jingweiEntries);
    // 没有新增同名实体：落霞宗/玄天宗都已入图，新增的只有黑水沼泽与血刀门
    expect(result.addedLocations).toEqual(["黑水沼泽"]);
    expect(result.addedFactions).toEqual(["血刀门"]);
    // 落霞宗与玄天宗各补一条 summary
    expect(result.updatedSummaries).toBe(2);
    expect(result.map.locations.find((l) => l.name === "落霞宗")!.summary).toBe("主角师门");
    expect(result.map.factions.find((f) => f.name === "玄天宗")!.summary).toBe("正道魁首");

    // 幂等：补完之后再同步，updatedSummaries 归零
    const second = syncLocationsAndFactionsFromJingwei(result.map, jingweiEntries);
    expect(second.updatedSummaries).toBe(0);
  });
});
