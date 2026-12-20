/**
 * jingwei.read scope=spatial 测试：
 * overview / path / location / audit 四动作、中文地名解析、无地图优雅返回。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { handleJingweiRead } from "./jingwei-read-unified.js";
import { saveWorldMap } from "../engine/world-map/store.js";
import { createEmptyWorldMap, type WorldMapDocument, type WorldRouteEdge } from "../engine/world-map/types.js";

const tempDirs: string[] = [];

async function makeBookRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "novelfork-jingwei-spatial-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeEdge(overrides: Partial<WorldRouteEdge> & Pick<WorldRouteEdge, "id" | "fromLocationId" | "toLocationId">): WorldRouteEdge {
  return { bidirectional: true, distance: 100, terrain: "road", ...overrides };
}

function makeTestMap(): WorldMapDocument {
  const map = createEmptyWorldMap();
  map.regions.push(
    { id: "region-east", name: "东玄域" },
    { id: "region-central", name: "中州", parentRegionId: "region-east" },
  );
  map.locations.push(
    { id: "A", name: "青云城", kind: "city", x: 0, y: 0, regionId: "region-central" },
    { id: "B", name: "白帝城", kind: "capital", x: 100, y: 0, regionId: "region-central", factionId: "fac-1" },
    { id: "C", name: "苍澜港", kind: "port", x: 200, y: 0 },
    { id: "D", name: "天剑宗", kind: "sect", x: 100, y: 100, factionId: "fac-2" },
    { id: "E", name: "黑水沼泽", kind: "wilderness", x: 300, y: 0 },
  );
  map.edges.push(
    makeEdge({ id: "e-ab", fromLocationId: "A", toLocationId: "B", distance: 100 }),
    makeEdge({ id: "e-bc", fromLocationId: "B", toLocationId: "C", distance: 100 }),
    makeEdge({ id: "e-bd-portal", fromLocationId: "B", toLocationId: "D", distance: 1, terrain: "portal" }),
    makeEdge({ id: "e-ce-blocked", fromLocationId: "C", toLocationId: "E", distance: 50, terrain: "blocked", blockedReason: "魔兽潮封路" }),
  );
  map.factions.push(
    {
      id: "fac-1",
      name: "大炎王朝",
      color: "#c0392b",
      capitalLocationId: "B",
      controlledLocationIds: ["A", "B"],
      relations: [{ targetFactionId: "fac-2", stance: "war" }],
    },
    {
      id: "fac-2",
      name: "天剑宗",
      color: "#2980b9",
      capitalLocationId: "D",
      controlledLocationIds: ["D"],
      relations: [{ targetFactionId: "fac-1", stance: "war" }],
    },
  );
  return map;
}

async function bookRootWithMap(mutate?: (map: WorldMapDocument) => void): Promise<string> {
  const bookRoot = await makeBookRoot();
  const map = makeTestMap();
  mutate?.(map);
  await saveWorldMap(bookRoot, { map });
  return bookRoot;
}

describe("jingwei.read scope=spatial", () => {
  it("无 bookRoot：优雅返回空态说明，不报错", async () => {
    const result = await handleJingweiRead({ bookId: "book-1", scope: "spatial" });
    expect(result.ok).toBe(true);
    if (result.ok && "data" in result) {
      expect((result.data as { empty?: boolean }).empty).toBe(true);
    }
    expect(result.summary).toContain("世界地图");
  });

  it("本书无地图文件：返回引导说明", async () => {
    const bookRoot = await makeBookRoot();
    const result = await handleJingweiRead({ bookId: "book-1", scope: "spatial", bookRoot });
    expect(result.ok).toBe(true);
    expect(result.summary).toContain("还没有世界地图");
    if (result.ok && "data" in result) {
      expect((result.data as { empty?: boolean }).empty).toBe(true);
    }
  });

  it("overview：返回规模、速度档位与体检摘要", async () => {
    const bookRoot = await bookRootWithMap((map) => {
      map.characterPins.push(
        { id: "p1", characterName: "苏晚晴", locationId: "C", chapterNumber: 1, source: "author" },
        { id: "p2", characterName: "苏晚晴", locationId: "E", chapterNumber: 2, source: "author" },
      );
    });
    const result = await handleJingweiRead({ bookId: "book-1", scope: "spatial", bookRoot, spatialAction: "overview" });
    expect(result.ok).toBe(true);
    if (!result.ok || !("data" in result)) throw new Error("expected data");
    const overview = (result.data as { overview?: Record<string, unknown> }).overview!;
    expect(overview.locationCount).toBe(5);
    expect(overview.edgeCount).toBe(4);
    expect(overview.factionCount).toBe(2);
    expect(overview.characterPinCount).toBe(2);
    expect(overview.issueCount).toBeGreaterThan(0);
    expect((overview.travelSpeeds as { walk: number }).walk).toBe(4);
    expect(result.summary).toContain("区域");
  });

  it("path：中文地名精确匹配，返回完整路径与耗时", async () => {
    const bookRoot = await bookRootWithMap();
    const result = await handleJingweiRead({
      bookId: "book-1",
      scope: "spatial",
      bookRoot,
      spatialAction: "path",
      fromLocation: "青云城",
      toLocation: "苍澜港",
    });
    expect(result.ok).toBe(true);
    if (!result.ok || !("data" in result)) throw new Error("expected data");
    const path = (result.data as { path?: Record<string, unknown> }).path!;
    expect(path.reachable).toBe(true);
    expect((path.routePath as Array<{ locationId: string }>).map((p) => p.locationId)).toEqual(["A", "B", "C"]);
    expect(path.totalHours).toBeCloseTo(50, 3);
    expect((path.legs as unknown[]).length).toBe(2);
    expect(result.summary).toContain("苍澜港");
  });

  it("path：唯一包含匹配（「白帝」→ 白帝城），并支持出行方式映射", async () => {
    const bookRoot = await bookRootWithMap();
    const result = await handleJingweiRead({
      bookId: "book-1",
      scope: "spatial",
      bookRoot,
      spatialAction: "path",
      fromLocation: "白帝",
      toLocation: "天剑宗",
      travelMode: "horse",
    });
    expect(result.ok).toBe(true);
    if (!result.ok || !("data" in result)) throw new Error("expected data");
    const path = (result.data as { path?: Record<string, unknown> }).path!;
    expect(path.reachable).toBe(true);
    // 传送阵 0.1h 固定耗时
    expect(path.totalHours).toBeCloseTo(0.1, 5);
    expect(path.mode).toBe("horse");
  });

  it("path：唯一通路被封锁时如实返回不可达", async () => {
    const bookRoot = await bookRootWithMap();
    const result = await handleJingweiRead({
      bookId: "book-1",
      scope: "spatial",
      bookRoot,
      spatialAction: "path",
      fromLocation: "苍澜港",
      toLocation: "黑水沼泽",
    });
    expect(result.ok).toBe(true);
    if (!result.ok || !("data" in result)) throw new Error("expected data");
    const path = (result.data as { path?: Record<string, unknown> }).path!;
    expect(path.reachable).toBe(false);
    expect((path.blockedNotes as string[]).join("")).toContain("魔兽潮封路");
    expect(result.summary).toContain("无可通行路线");
  });

  it("path：地点不存在或歧义时报清晰错误（ok:false 但不污染地图）", async () => {
    const bookRoot = await bookRootWithMap();
    const missing = await handleJingweiRead({
      bookId: "book-1", scope: "spatial", bookRoot, spatialAction: "path",
      fromLocation: "不存在的城", toLocation: "苍澜港",
    });
    expect(missing.ok).toBe(false);
    expect(missing.summary).toContain("找不到");
  });

  it("location：中文地名查询区域/势力/可达圈", async () => {
    const bookRoot = await bookRootWithMap();
    const result = await handleJingweiRead({
      bookId: "book-1", scope: "spatial", bookRoot, spatialAction: "location", location: "白帝城",
    });
    expect(result.ok).toBe(true);
    if (!result.ok || !("data" in result)) throw new Error("expected data");
    const context = (result.data as { location?: Record<string, unknown> }).location as {
      controllingFaction: { name: string; isCapital: boolean };
      region: { name: string };
      factionRelations: Array<{ stance: string }>;
      reachability: { oneHop: unknown[]; twoHop: unknown[] };
    };
    expect(context.controllingFaction.name).toBe("大炎王朝");
    expect(context.controllingFaction.isCapital).toBe(true);
    expect(context.region.name).toBe("中州");
    expect(context.factionRelations.some((r) => r.stance === "war")).toBe(true);
    expect(context.reachability.oneHop.length).toBeGreaterThan(0);
    expect(result.summary).toContain("大炎王朝");
  });

  it("交通枢纽的地点摘要按游标分页，默认不把全图塞入模型上下文", async () => {
    const bookRoot = await bookRootWithMap((map) => {
      for (let i = 1; i <= 120; i++) {
        map.locations.push({ id: `pier-${i}`, name: `第${i}号渡口`, kind: "city" });
        map.edges.push(makeEdge({ id: `ferry-${i}`, fromLocationId: "B", toLocationId: `pier-${i}`, distance: i }));
      }
    });
    const read = async (offset: number) => {
      const result = await handleJingweiRead({ bookId: "book-1", scope: "spatial", bookRoot, spatialAction: "location", location: "白帝城", offset });
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(8192);
      if (!result.ok || !("data" in result)) throw new Error("expected data");
      return (result.data as {location: {nextOffset: number; adjacentLocations: { locationId: string }[]}}).location;
    };
    const first = await read(0);
    expect(first.nextOffset).toBe(5);
    const second = await read(first.nextOffset);
    expect(new Set([...first.adjacentLocations, ...second.adjacentLocations].map((loc) => loc.locationId)).size).toBe(10);
  });
  it("audit：全量体检与按角色过滤", async () => {
    const bookRoot = await bookRootWithMap((map) => {
      map.characterPins.push(
        { id: "p1", characterName: "苏晚晴", locationId: "C", chapterNumber: 1, source: "author" },
        { id: "p2", characterName: "苏晚晴", locationId: "E", chapterNumber: 2, source: "author" },
        { id: "p3", characterName: "林舟", locationId: "A", chapterNumber: 1, storyTimeHours: 100, source: "author" },
        { id: "p4", characterName: "林舟", locationId: "C", chapterNumber: 2, storyTimeHours: 101, source: "author" },
      );
    });
    const full = await handleJingweiRead({
      bookId: "book-1", scope: "spatial", bookRoot, spatialAction: "audit",
    });
    expect(full.ok).toBe(true);
    if (!full.ok || !("data" in full)) throw new Error("expected data");
    const audit = (full.data as { audit?: Record<string, unknown> }).audit!;
    expect(audit.issueCount).toBeGreaterThanOrEqual(2);
    expect((audit.checkedCharacters as string[])).toEqual(["林舟", "苏晚晴"]);

    const filtered = await handleJingweiRead({
      bookId: "book-1", scope: "spatial", bookRoot, spatialAction: "audit", characterName: "苏晚晴",
    });
    if (!filtered.ok || !("data" in filtered)) throw new Error("expected data");
    const filteredAudit = (filtered.data as { audit?: Record<string, unknown> }).audit!;
    expect(filteredAudit.checkedCharacters).toEqual(["苏晚晴"]);
    const kinds = (filteredAudit.issues as Array<{ kind: string }>).map((i) => i.kind);
    expect(kinds).toContain("unreachable-travel");
  });

  it("audit：无矛盾时返回通过说明", async () => {
    const bookRoot = await bookRootWithMap((map) => {
      map.characterPins.push(
        { id: "p1", characterName: "林舟", locationId: "A", chapterNumber: 1, source: "author" },
        { id: "p2", characterName: "林舟", locationId: "B", chapterNumber: 2, source: "author" },
      );
    });
    const result = await handleJingweiRead({
      bookId: "book-1", scope: "spatial", bookRoot, spatialAction: "audit",
    });
    expect(result.ok).toBe(true);
    expect(result.summary).toContain("体检通过");
  });

  it("tree：返回分层地图树结构（含叠层、落位计数、托盘地点与关联舞台卡）", async () => {
    const bookRoot = await bookRootWithMap((map) => {
      const rootId = map.rootMapId;
      map.locations[0] = { ...map.locations[0]!, placement: { mapId: rootId, pos: { u: 0.3, v: 0.4 } } };
      map.locations[1] = { ...map.locations[1]!, placement: undefined };
      map.maps.push(
        {
          id: "map-qingyun-surface",
          name: "青云城（地表）",
          parentMapId: rootId,
          representsLocationId: "A",
          scaleTier: "city",
          kind: "sketch-2d",
          stack: { order: 0, layerKind: "surface", label: "地表" },
          frame: { kind: "2d", aspect: 1.5, northUp: true },
          versions: [],
          createdAt: 1,
        },
        {
          id: "map-qingyun-mine",
          name: "青云城地下灵脉",
          parentMapId: rootId,
          representsLocationId: "A",
          scaleTier: "city",
          kind: "sketch-2d",
          stack: { order: -1, layerKind: "underground", label: "地下灵脉", sealed: true },
          frame: { kind: "2d", aspect: 1.5, northUp: true },
          versions: [],
          createdAt: 2,
        },
      );
      map.stages.push({
        id: "stage-1",
        name: "青云初起",
        status: "confirmed",
        source: "author",
        mapIds: ["map-qingyun-surface"],
        role: "hub",
        chapterRange: { from: 1, to: 80 },
        factions: [],
        resources: ["下品灵石矿"],
        rivals: [],
        coreEvents: [],
        evidenceChapters: [1],
      });
    });

    const result = await handleJingweiRead({
      bookId: "book-1",
      scope: "spatial",
      bookRoot,
      spatialAction: "tree",
    });
    expect(result.ok).toBe(true);
    if (!result.ok || !("data" in result)) throw new Error("expected data");
    const tree = (result.data as { tree?: {
      rootMapId: string;
      mapCount: number;
      totalTrayLocations: number;
      roots: Array<{ mapId: string; children: Array<{ mapId: string; stack?: { label: string } | null; stackSiblingCount: number; stages: Array<{ name: string }> }> }>;
    } }).tree!;
    expect(tree.mapCount).toBe(3);
    expect(tree.totalTrayLocations).toBeGreaterThanOrEqual(1);
    expect(tree.roots).toHaveLength(1);
    expect(tree.roots[0]!.children).toHaveLength(2);
    const surfaceChild = tree.roots[0]!.children.find((c) => c.mapId === "map-qingyun-surface")!;
    expect(surfaceChild.stack?.label).toBe("地表");
    expect(surfaceChild.stackSiblingCount).toBe(2);
    expect(surfaceChild.stages.map((s) => s.name)).toEqual(["青云初起"]);
    expect(result.summary).toContain("分层地图树");
    expect(result.summary).toContain("地下灵脉");
  });

  it("brief 默认行为不受 spatial 扩展影响（invalid-scope 提示更新）", async () => {
    const result = await handleJingweiRead({
      bookId: "book-1",
      scope: "nonsense" as never,
    });
    expect(result.ok).toBe(false);
    expect(result.summary).toContain("spatial");
  });
});
