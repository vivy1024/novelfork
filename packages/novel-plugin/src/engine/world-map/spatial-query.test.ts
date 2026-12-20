/**
 * 确定性空间查询引擎测试：Dijkstra 寻路、封路、传送阵、章号可见性、
 * 区域势力上下文、瞬移矛盾检测、章节空间简报。
 */

import { describe, expect, it } from "vitest";

import {
  buildSpatialBriefForChapter,
  detectSpatialContinuityIssues,
  findShortestPath,
  formatTravelDuration,
  queryRegionAndFactionContext,
  travelHoursForEdge,
} from "./spatial-query.js";
import { createDefaultRootMapNode, createEmptyWorldMap, type WorldMapDocument, type WorldRouteEdge } from "./types.js";

function makeEdge(overrides: Partial<WorldRouteEdge> & Pick<WorldRouteEdge, "id" | "fromLocationId" | "toLocationId">): WorldRouteEdge {
  return {
    bidirectional: true,
    distance: 100,
    terrain: "road",
    ...overrides,
  };
}

/**
 * 测试地图：
 *   青云城(A) —100km 官道— 白帝城(B) —100km 官道— 苍澜港(C)
 *   A —300km 山路— C（绕行）
 *   B —传送阵— 天剑宗(D)
 *   C —封锁— 黑水沼泽(E)（blocked，原因是魔兽潮）
 *   A —海路 200km— C（validFromChapter=10）
 */
function makeTestMap(): WorldMapDocument {
  const map = createEmptyWorldMap();
  map.regions.push(
    { id: "region-east", name: "东玄域" },
    { id: "region-central", name: "中州", parentRegionId: "region-east" },
  );
  map.locations.push(
    { id: "A", name: "青云城", kind: "city", x: 0, y: 0, regionId: "region-central", summary: "主角出生地" },
    { id: "B", name: "白帝城", kind: "capital", x: 100, y: 0, regionId: "region-central", factionId: "fac-1" },
    { id: "C", name: "苍澜港", kind: "port", x: 200, y: 0 },
    { id: "D", name: "天剑宗", kind: "sect", x: 100, y: 100, factionId: "fac-2" },
    { id: "E", name: "黑水沼泽", kind: "wilderness", x: 300, y: 0 },
  );
  map.edges.push(
    makeEdge({ id: "e-ab", fromLocationId: "A", toLocationId: "B", distance: 100 }),
    makeEdge({ id: "e-bc", fromLocationId: "B", toLocationId: "C", distance: 100 }),
    makeEdge({ id: "e-ac-mountain", fromLocationId: "A", toLocationId: "C", distance: 300, terrain: "mountain" }),
    makeEdge({ id: "e-bd-portal", fromLocationId: "B", toLocationId: "D", distance: 1, terrain: "portal" }),
    makeEdge({ id: "e-ce-blocked", fromLocationId: "C", toLocationId: "E", distance: 50, terrain: "blocked", blockedReason: "魔兽潮封路" }),
    makeEdge({ id: "e-ac-sea", fromLocationId: "A", toLocationId: "C", distance: 200, terrain: "sea", validFromChapter: 10 }),
  );
  map.factions.push(
    {
      id: "fac-1",
      name: "大炎王朝",
      color: "#c0392b",
      capitalLocationId: "B",
      controlledLocationIds: ["B", "A"],
      relations: [{ targetFactionId: "fac-2", stance: "war", note: "边界冲突不断" }],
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

describe("findShortestPath（Dijkstra）", () => {
  it("官道直达：A→C 走 B 中转比山路绕行更快", () => {
    const map = makeTestMap();
    const result = findShortestPath(map, { fromLocationId: "A", toLocationId: "C", mode: "walk" });
    expect(result.reachable).toBe(true);
    // A→B 100/4=25h, B→C 100/4=25h 共 50h；山路 300/(4×0.55)≈136h 更慢
    expect(result.path.map((p) => p.locationId)).toEqual(["A", "B", "C"]);
    expect(result.totalHours).toBeCloseTo(50, 5);
    expect(result.totalDistance).toBeCloseTo(200, 5);
    expect(result.formattedDuration).toBe("2 天 2 小时");
    expect(result.legs).toHaveLength(2);
  });

  it("海路默认章节不可见：validFromChapter=10 在第 5 章不参与寻路，可见后被择优采用", () => {
    const map = makeTestMap();
    const early = findShortestPath(map, { fromLocationId: "A", toLocationId: "C", mode: "walk", asOfChapter: 5 });
    // 第 5 章海路不存在：只能走官道（A→B→C）或山路
    expect(early.legs.every((leg) => leg.edgeId !== "e-ac-sea")).toBe(true);
    expect(early.path.map((p) => p.locationId)).toEqual(["A", "B", "C"]);

    // 构造海路显著更快的场景：把海路距离改短。第 10 章后直达海路应被选中。
    map.edges = map.edges.map((e) => e.id === "e-ac-sea" ? { ...e, distance: 10 } : e);
    const late = findShortestPath(map, { fromLocationId: "A", toLocationId: "C", mode: "walk", asOfChapter: 12 });
    expect(late.legs.map((leg) => leg.edgeId)).toEqual(["e-ac-sea"]);
    // 10/(4×0.8)=3.125h
    expect(late.totalHours).toBeCloseTo(3.125, 3);
  });

  it("章号可见性：validFromChapter 之外的边等于不存在", () => {
    const map = makeTestMap();
    // 删掉官道与山路，只留海路：第 5 章不可达，第 10 章可达
    map.edges = map.edges.filter((e) => e.id === "e-ac-sea");
    expect(findShortestPath(map, { fromLocationId: "A", toLocationId: "C", asOfChapter: 5 }).reachable).toBe(false);
    expect(findShortestPath(map, { fromLocationId: "A", toLocationId: "C", asOfChapter: 12 }).reachable).toBe(true);
    // validUntilChapter 同理
    map.edges = [{ ...map.edges[0]!, validFromChapter: undefined, validUntilChapter: 20 }];
    expect(findShortestPath(map, { fromLocationId: "A", toLocationId: "C", asOfChapter: 21 }).reachable).toBe(false);
  });

  it("传送阵耗时极短：B→D 走 portal 为固定 0.1h", () => {
    const map = makeTestMap();
    const result = findShortestPath(map, { fromLocationId: "B", toLocationId: "D", mode: "walk" });
    expect(result.reachable).toBe(true);
    expect(result.totalHours).toBeCloseTo(0.1, 5);
    expect(result.legs[0]!.terrain).toBe("portal");
  });

  it("封锁路线默认不可通行并在 blockedNotes 说明；allowBlocked 后可通行但带备注", () => {
    const map = makeTestMap();
    // E 只连 C 的封锁路
    const blocked = findShortestPath(map, { fromLocationId: "A", toLocationId: "E" });
    expect(blocked.reachable).toBe(false);
    expect(blocked.blockedNotes.join("")).toContain("魔兽潮封路");

    const forced = findShortestPath(map, { fromLocationId: "A", toLocationId: "E", allowBlocked: true });
    expect(forced.reachable).toBe(true);
    expect(forced.blockedNotes.join("")).toContain("魔兽潮封路");
  });

  it("显式 travelHoursByMode 优先于距离折算；li 单位换算正确", () => {
    const map = makeTestMap();
    map.edges = [
      makeEdge({
        id: "e-ab",
        fromLocationId: "A",
        toLocationId: "B",
        distance: 200, // 200 li = 100 km
        distanceUnit: "li",
        travelHoursByMode: { flight: 0.5 },
      }),
    ];
    // flight 显式 0.5h
    expect(travelHoursForEdge(map, map.edges[0]!, "flight")).toBeCloseTo(0.5, 5);
    // walk 按 li→km 折算：100/4=25h
    expect(travelHoursForEdge(map, map.edges[0]!, "walk")).toBeCloseTo(25, 5);
  });

  it("H1-li：scale.unit 为 li 时原生 li 距离直通，km 距离按 1km=2li 换算", () => {
    const map = makeTestMap();
    map.scale = { ...map.scale, unit: "li" };
    // 原生单位（未标注 distanceUnit）：200 li 步行 2li/h×1.0 → 200/(2×1)=100h
    // scale.travelSpeeds.walk=4 在此单位下意为 4 li/h：200/4=50h
    const nativeEdge = makeEdge({ id: "e-native", fromLocationId: "A", toLocationId: "B", distance: 200 });
    expect(travelHoursForEdge(map, nativeEdge, "walk")).toBeCloseTo(200 / 4, 5);
    // 显式 li：100 li → 直通 100/4=25h（绝不能误当 100km=200li 再翻倍成 50h）
    const liEdge = makeEdge({ id: "e-li", fromLocationId: "A", toLocationId: "B", distance: 100, distanceUnit: "li" });
    expect(travelHoursForEdge(map, liEdge, "walk")).toBeCloseTo(25, 5);
    // 显式 km：100km = 200li → 200/4 = 50h
    const kmEdge = makeEdge({ id: "e-km", fromLocationId: "A", toLocationId: "B", distance: 100, distanceUnit: "km" });
    expect(travelHoursForEdge(map, kmEdge, "walk")).toBeCloseTo(50, 5);
  });

  it("H1-day_walk：day_walk 比例尺下 km/li 按标准步行 40km=80li 折算，量纲自洽", () => {
    const map = makeTestMap();
    // scale.unit=day_walk 时速度单位是 day_walk/小时：步行 1/8 day_walk/h（一天走 8 小时走 1 个 day_walk）
    map.scale = {
      unit: "day_walk",
      pixelsPerUnit: 1,
      travelSpeeds: { walk: 1 / 8, ride: 15 / 40 / 8, flight: 120 / 40 / 8, boat: 8 / 40 / 8 },
    };
    // 80 km = 2 day_walk；步行 (1/8)/h → 16h
    const kmEdge = makeEdge({ id: "e-km", fromLocationId: "A", toLocationId: "B", distance: 80, distanceUnit: "km" });
    expect(travelHoursForEdge(map, kmEdge, "walk")).toBeCloseTo(16, 5);
    // 80 li = 40 km = 1 day_walk → 8h
    const liEdge = makeEdge({ id: "e-li", fromLocationId: "A", toLocationId: "B", distance: 80, distanceUnit: "li" });
    expect(travelHoursForEdge(map, liEdge, "walk")).toBeCloseTo(8, 5);
    // 原生 day_walk：2 day_walk 直通 → 16h
    const nativeEdge = makeEdge({ id: "e-native", fromLocationId: "A", toLocationId: "B", distance: 2 });
    expect(travelHoursForEdge(map, nativeEdge, "walk")).toBeCloseTo(16, 5);
  });

  it("H1-day_walk-inverse：scale.unit 为 km 时 day_walk 语义边按本书步行速度 × 8 折算", () => {
    const map = makeTestMap();
    // 默认 scale.unit=km、walk=4km/h：1 day_walk = 4×8 = 32km
    const edge = makeEdge({ id: "e-dw", fromLocationId: "A", toLocationId: "B", distance: 2 });
    // 原生单位是 km：2km/4 = 0.5h，不与 day_walk 混淆
    expect(travelHoursForEdge(map, edge, "walk")).toBeCloseTo(0.5, 5);
  });

  it("H2：allowBlocked=true 时封锁边按惩罚速度折算有限耗时，真正寻出路径", () => {
    const map = makeTestMap();
    const edge = map.edges.find((e) => e.id === "e-ce-blocked")!;
    // 默认（不放行）：不可通行，引擎内部为 Infinity
    expect(travelHoursForEdge(map, edge, "walk")).toBe(Number.POSITIVE_INFINITY);
    // 放行：50km / (4 × 0.25) = 50h，有限值
    expect(travelHoursForEdge(map, edge, "walk", { allowBlocked: true })).toBeCloseTo(50, 5);

    // 寻路端到端：A→E 只能走 A→B→C→E；E 段为封锁边
    const forced = findShortestPath(map, { fromLocationId: "A", toLocationId: "E", allowBlocked: true });
    expect(forced.reachable).toBe(true);
    // 25 + 25 + 50 = 100h，全部有限
    expect(forced.totalHours).toBeCloseTo(100, 5);
    expect(Number.isFinite(forced.totalHours!)).toBe(true);
    expect(forced.blockedNotes.join("")).toContain("魔兽潮封路");
    expect(forced.legs.at(-1)!.terrain).toBe("blocked");
    // 结果可 JSON 序列化且不损失信息
    expect(JSON.stringify(forced)).not.toContain("null,\"formattedDuration\":\"无法通行\"");
    expect((JSON.parse(JSON.stringify(forced)) as typeof forced).totalHours).toBeCloseTo(100, 5);
  });

  it("H3：不可达时 totalHours 为 null 而非 Infinity，JSON 序列化不破坏", () => {
    const map = makeTestMap();
    const blocked = findShortestPath(map, { fromLocationId: "A", toLocationId: "E" });
    expect(blocked.reachable).toBe(false);
    expect(blocked.totalHours).toBeNull();
    expect(blocked.formattedDuration).toBe("无法通行");
    // JSON 序列化后 totalHours 仍为 null（若输出 Infinity 会被序列化成 null 之外的失真或抛错风险）
    expect(JSON.parse(JSON.stringify(blocked)).totalHours).toBeNull();
    expect(formatTravelDuration(null)).toBe("无法通行");
  });

  it("M4：不可达归因只列实际阻断通路的封锁边，不罗列全图无关封锁边", () => {
    const map = makeTestMap();
    // F 是完全孤立的飞地（无任何边相连）：A→F 连封锁绕行都不存在
    map.locations.push({ id: "F", name: "孤悬岛", kind: "port", x: 500, y: 500 });
    const isolated = findShortestPath(map, { fromLocationId: "A", toLocationId: "F" });
    expect(isolated.reachable).toBe(false);
    // 全图存在封锁边 e-ce-blocked，但它与 A→F 毫无关系，绝不出现在归因里
    expect(isolated.blockedNotes.join("")).not.toContain("魔兽潮");
    expect(isolated.blockedNotes.join("")).toContain("没有通路");

    // 对照：C→E 唯一通路被封锁时，归因确实包含该封锁边
    const blockedOnly = findShortestPath(map, { fromLocationId: "C", toLocationId: "E" });
    expect(blockedOnly.reachable).toBe(false);
    expect(blockedOnly.blockedNotes.join("")).toContain("魔兽潮封路");
  });

  it("不存在的起终点与同点直达", () => {
    const map = makeTestMap();
    expect(findShortestPath(map, { fromLocationId: "X", toLocationId: "A" }).reachable).toBe(false);
    const same = findShortestPath(map, { fromLocationId: "A", toLocationId: "A" });
    expect(same.reachable).toBe(true);
    expect(same.totalHours).toBe(0);
  });

  it("单向边 bidirectional=false 时反向不可行", () => {
    const map = createEmptyWorldMap();
    map.locations.push(
      { id: "A", name: "甲", kind: "city", x: 0, y: 0 },
      { id: "B", name: "乙", kind: "city", x: 1, y: 0 },
    );
    map.edges.push(makeEdge({ id: "e1", fromLocationId: "A", toLocationId: "B", bidirectional: false }));
    expect(findShortestPath(map, { fromLocationId: "A", toLocationId: "B" }).reachable).toBe(true);
    expect(findShortestPath(map, { fromLocationId: "B", toLocationId: "A" }).reachable).toBe(false);
  });

  it("确定性：同一输入多次调用结果逐字节一致", () => {
    const map = makeTestMap();
    const first = JSON.stringify(findShortestPath(map, { fromLocationId: "A", toLocationId: "C" }));
    const second = JSON.stringify(findShortestPath(map, { fromLocationId: "A", toLocationId: "C" }));
    expect(first).toBe(second);
  });
});

describe("formatTravelDuration", () => {
  it("分钟/小时/天分级格式化", () => {
    expect(formatTravelDuration(0.1)).toBe("6 分钟");
    expect(formatTravelDuration(3)).toBe("3 小时");
    expect(formatTravelDuration(25)).toBe("1 天 1 小时");
    expect(formatTravelDuration(48)).toBe("2 天");
  });
});

describe("queryRegionAndFactionContext", () => {
  it("第 5 章才开放的路在第 2 章既不邻接也不可达，与寻路一致", () => {
    const map = makeTestMap();
    map.edges = [makeEdge({ id: "bridge", fromLocationId: "A", toLocationId: "B", validFromChapter: 5 })];
    const options = { asOfChapter: 2 };
    const path = findShortestPath(map, { fromLocationId: "A", toLocationId: "B", ...options });
    const context = queryRegionAndFactionContext(map, "A", options)!;
    expect(path.reachable).toBe(false);
    expect(context.reachability.oneHop.some((r) => r.locationId === "B")).toBe(path.reachable);
    expect(context.adjacentLocations).toEqual([]);
  });

  it.each([[4, false], [5, true], [6, true], [7, false]] as const)("第 %i 章：双跳路线包含生效首末章，交通方式与单行方向逐段生效", (asOfChapter, open) => {
    const map = makeTestMap();
    map.edges = [
      makeEdge({ id: "road", fromLocationId: "A", toLocationId: "B", travelHoursByMode: { ride: 3 } }),
      makeEdge({
        id: "ferry", fromLocationId: "B", toLocationId: "C", bidirectional: false, terrain: "sea",
        validFromChapter: 5, validUntilChapter: 6, travelHoursByMode: { ride: 2 },
      }),
    ];
    const options = { asOfChapter, mode: "ride" } as const;
    const path = findShortestPath(map, { fromLocationId: "A", toLocationId: "C", ...options });
    const context = queryRegionAndFactionContext(map, "A", options)!;
    expect(context.reachability.oneHop).toMatchObject([{ locationId: "B", hours: 3 }]);
    expect(context.reachability.twoHop).toMatchObject(open ? [{ locationId: "C", hours: 5 }] : []);
    expect(path.totalHours).toBe(open ? 5 : null);
    expect(queryRegionAndFactionContext(map, "B", options)!.adjacentLocations.some((a) => a.locationId === "C")).toBe(open);
    expect(queryRegionAndFactionContext(map, "C", options)!.adjacentLocations).toEqual([]);
    expect(findShortestPath(map, { fromLocationId: "C", toLocationId: "A", ...options }).reachable).toBe(false);
  });

  it("封锁优先于显式耗时，不能作为中转；过期后连封锁原因也不暴露", () => {
    const map = makeTestMap();
    const blocked = makeEdge({
      id: "lock", fromLocationId: "B", toLocationId: "C", terrain: "blocked", blockedReason: "涨水",
      validUntilChapter: 2, travelHoursByMode: { walk: 1 },
    });
    map.edges = [map.edges[0]!, blocked];
    expect(travelHoursForEdge(map, blocked, "walk")).toBe(Infinity);
    expect(queryRegionAndFactionContext(map, "B", { asOfChapter: 2 })!.adjacentLocations).toContainEqual(
      expect.objectContaining({ locationId: "C", blocked: true, hours: null }),
    );
    expect(queryRegionAndFactionContext(map, "A", { asOfChapter: 2 })!.reachability.twoHop).toEqual([]);
    const trip = { fromLocationId: "B", toLocationId: "C", asOfChapter: 2 };
    expect(findShortestPath(map, trip).reachable).toBe(false);
    expect(findShortestPath(map, { ...trip, allowBlocked: true }).totalHours).toBe(1);
    expect(findShortestPath(map, { ...trip, asOfChapter: 3 }).blockedNotes.join("")).not.toContain("涨水");
    expect(buildSpatialBriefForChapter(map, { locationIds: ["B"], asOfChapter: 3 })).not.toContain("封锁");
  });

  it("交通方式不可用时，跃迁和未设航速的航线不能以无限耗时参与寻路、邻接或简报", () => {
    const map = makeTestMap();
    map.edges = [
      makeEdge({ id: "jump", fromLocationId: "A", toLocationId: "B", terrain: "jump", travelHoursByMode: { ship: 2 } }),
      makeEdge({ id: "space", fromLocationId: "A", toLocationId: "C", terrain: "route-space" }),
    ];
    expect(queryRegionAndFactionContext(map, "A")!.adjacentLocations).toEqual([]);
    expect(findShortestPath(map, { fromLocationId: "A", toLocationId: "B" })).toMatchObject({ reachable: false, totalHours: null });
    expect(findShortestPath(map, { fromLocationId: "A", toLocationId: "C", mode: "ship" }).reachable).toBe(false);
    expect(buildSpatialBriefForChapter(map, { locationIds: ["A"] })).not.toContain("周边可达");
    expect(queryRegionAndFactionContext(map, "A", { mode: "ship" })!.reachability.oneHop).toMatchObject([{ locationId: "B", hours: 2 }]);
    expect(findShortestPath(map, { fromLocationId: "A", toLocationId: "B", mode: "ship" }).totalHours).toBe(2);
  });

  it("包含树进出与寻路共用层级边，已登记的单向通道不能被虚拟双向边覆盖", () => {
    const map = makeTestMap();
    map.locations[0]!.parentLocationId = "B";
    map.edges = [map.edges[1]!];
    const context = queryRegionAndFactionContext(map, "A")!;
    expect(context.reachability.oneHop).toMatchObject([{ locationId: "B", hours: 0.05 }]);
    expect(context.reachability.twoHop).toMatchObject([{ locationId: "C", hours: 25.05 }]);
    map.edges.push(makeEdge({ id: "gate", fromLocationId: "B", toLocationId: "A", bidirectional: false }));
    expect(queryRegionAndFactionContext(map, "A")!.adjacentLocations).toEqual([]);
    expect(findShortestPath(map, { fromLocationId: "A", toLocationId: "B" }).reachable).toBe(false);
  });

  it("叠层默认允许穿行，登记通道后遵守通道时点和方向，封层不能从父地点绕入", () => {
    const map = makeTestMap();
    map.edges = [];
    for (const [order, id] of ["surface", "cave"].entries()) {
      map.maps.push(createDefaultRootMapNode({
        id, parentMapId: map.rootMapId, representsLocationId: "C",
        stack: { order, label: id, layerKind: order === 0 ? "surface" : "secret-realm" },
      }));
      map.locations[order]!.parentLocationId = "C";
      map.locations[order]!.placement = { mapId: id, pos: { u: 0.5, v: 0.5 } };
    }
    const trip = { fromLocationId: "A", toLocationId: "B", asOfChapter: 2 };
    expect(queryRegionAndFactionContext(map, "A", trip)!.reachability.oneHop).toContainEqual(
      expect.objectContaining({ locationId: "B", hours: 0.1 }),
    );
    map.maps[2]!.stack!.sealed = true;
    expect(findShortestPath(map, trip).reachable).toBe(false);
    expect(queryRegionAndFactionContext(map, "B", trip)!.adjacentLocations).toEqual([]);
    map.maps[2]!.stack!.sealed = false;
    map.edges.push(makeEdge({
      id: "gate", fromLocationId: "A", toLocationId: "B", terrain: "passage", bidirectional: false,
      validFromChapter: 5, travelHoursByMode: { walk: 4 },
    }));
    expect(findShortestPath(map, trip).reachable).toBe(false);
    expect(findShortestPath(map, { ...trip, asOfChapter: 5 }).totalHours).toBe(4);
    expect(queryRegionAndFactionContext(map, "B", { asOfChapter: 5 })!.adjacentLocations).toEqual([]);
  });

  it("返回区域层级、控制势力、邻接与外交态势", () => {
    const map = makeTestMap();
    const context = queryRegionAndFactionContext(map, "B")!;
    expect(context.region).toEqual({ id: "region-central", name: "中州" });
    expect(context.parentRegion).toEqual({ id: "region-east", name: "东玄域" });
    expect(context.controllingFaction).toMatchObject({ id: "fac-1", name: "大炎王朝", isCapital: true });
    expect(context.factionRelations).toEqual([
      expect.objectContaining({ targetFactionName: "天剑宗", stance: "war", stanceLabel: "交战" }),
    ]);
    const adjacentNames = context.adjacentLocations.map((a) => a.name);
    expect(adjacentNames).toContain("青云城");
    expect(adjacentNames).toContain("苍澜港");
    expect(adjacentNames).toContain("天剑宗");
  });

  it("无显式 factionId 时按 controlledLocationIds 归属；1 跳/2 跳可达圈正确", () => {
    const map = makeTestMap();
    const context = queryRegionAndFactionContext(map, "A")!;
    // A 无 factionId 字段但在 fac-1 controlledLocationIds 里
    expect(context.controllingFaction?.id).toBe("fac-1");
    const oneHop = context.reachability.oneHop.map((r) => r.locationId);
    expect(oneHop).toContain("B");
    expect(oneHop).not.toContain("E"); // 封锁
    // 2 跳：D（经 B 传送阵）
    const twoHop = context.reachability.twoHop.map((r) => r.locationId);
    expect(twoHop).toContain("D");
    expect(twoHop).not.toContain("B"); // 已在 1 跳
  });

  it("邻接封锁路线被标注 blocked", () => {
    const map = makeTestMap();
    const context = queryRegionAndFactionContext(map, "C")!;
    const swamp = context.adjacentLocations.find((a) => a.locationId === "E")!;
    expect(swamp.blocked).toBe(true);
  });

  it("未知地点返回 null", () => {
    expect(queryRegionAndFactionContext(makeTestMap(), "missing")).toBeNull();
  });
});

describe("detectSpatialContinuityIssues", () => {
  it("体检按截止章筛锚点、按到达章判定路线，不把今天开放的路算进过去或反过来", () => {
    const map = makeTestMap();
    map.edges = [
      makeEdge({ id: "late", fromLocationId: "A", toLocationId: "B", validFromChapter: 5 }),
      makeEdge({ id: "old", fromLocationId: "B", toLocationId: "C", validUntilChapter: 3 }),
    ];
    map.characterPins = [
      { id: "p1", characterName: "林舟", chapterNumber: 1, locationId: "A", source: "author" },
      { id: "p2", characterName: "林舟", chapterNumber: 2, locationId: "B", source: "author" },
      { id: "p3", characterName: "林舟", chapterNumber: 3, locationId: "C", source: "author" },
      { id: "p4", characterName: "林舟", chapterNumber: 9, locationId: "E", source: "author" },
    ];
    expect(detectSpatialContinuityIssues(map, { asOfChapter: 0 }).checkedCharacters).toEqual([]);
    const report = detectSpatialContinuityIssues(map, { asOfChapter: 5 });
    expect(report.checkedPairs).toBe(2);
    expect(report.issues).toMatchObject([{ kind: "unreachable-travel", fromChapter: 1, toChapter: 2 }]);
  });

  it("有实测图幅时，直线估算不能替代封锁路线或当前方式不能走的通路", () => {
    const map = makeTestMap();
    map.maps[0]!.frame = { kind: "2d", northUp: true, aspect: 1, extentKm: { w: 10, h: 10 } };
    map.locations[0]!.placement = { mapId: map.rootMapId, pos: { u: 0, v: 0 } };
    map.locations[1]!.placement = { mapId: map.rootMapId, pos: { u: 0.1, v: 0 } };
    map.characterPins = [
      { id: "p1", characterName: "林舟", chapterNumber: 1, locationId: "A", source: "author", storyTimeHours: 1 },
      { id: "p2", characterName: "林舟", chapterNumber: 2, locationId: "B", source: "author", storyTimeHours: 20 },
    ];
    const edge = makeEdge({ id: "bridge", fromLocationId: "A", toLocationId: "B", terrain: "blocked" });
    map.edges = [edge];
    expect(detectSpatialContinuityIssues(map).issues).toMatchObject([{ kind: "unreachable-travel" }]);
    map.edges = [{ ...edge, terrain: "jump", travelHoursByMode: { ship: 2 } }];
    expect(detectSpatialContinuityIssues(map, { mode: "walk" }).issues).toMatchObject([{ kind: "unreachable-travel" }]);
    expect(detectSpatialContinuityIssues(map, { mode: "ship" }).issues).toEqual([]);
    map.edges = [];
    expect(detectSpatialContinuityIssues(map, { mode: "walk" }).issues).toEqual([]);
  });

  it("瞬移矛盾：剧情时间远小于最快出行耗时 → impossible-travel-speed", () => {
    const map = makeTestMap();
    map.characterPins.push(
      { id: "p1", characterName: "林舟", locationId: "A", chapterNumber: 1, storyTimeHours: 100, source: "author" },
      { id: "p2", characterName: "林舟", locationId: "C", chapterNumber: 2, storyTimeHours: 101, source: "author" },
    );
    const report = detectSpatialContinuityIssues(map);
    const speed = report.issues.find((i) => i.kind === "impossible-travel-speed");
    expect(speed).toBeTruthy();
    expect(speed!.characterName).toBe("林舟");
    expect(speed!.storyDeltaHours).toBe(1);
    // 御剑（flight，120km/h）走 A→B→C 官道两程：200/120≈1.67h，剧情只过了 1h × 1.5 容差 = 1.5h < 1.67h
    expect(speed!.shortestPathHours!).toBeCloseTo(200 / 120, 2);
    expect(speed!.shortestPathHours!).toBeGreaterThan(1.5);
    expect(report.checkedCharacters).toEqual(["林舟"]);
  });

  it("时间充足则不报瞬移", () => {
    const map = makeTestMap();
    map.characterPins.push(
      { id: "p1", characterName: "林舟", locationId: "A", chapterNumber: 1, storyTimeHours: 0, source: "author" },
      { id: "p2", characterName: "林舟", locationId: "C", chapterNumber: 5, storyTimeHours: 500, source: "author" },
    );
    const report = detectSpatialContinuityIssues(map);
    expect(report.issues.filter((i) => i.kind === "impossible-travel-speed")).toHaveLength(0);
  });

  it("不可达：两地之间唯一通路被封锁 → unreachable-travel", () => {
    const map = makeTestMap();
    map.characterPins.push(
      { id: "p1", characterName: "林舟", locationId: "C", chapterNumber: 1, source: "author" },
      { id: "p2", characterName: "林舟", locationId: "E", chapterNumber: 2, source: "author" },
    );
    const report = detectSpatialContinuityIssues(map);
    const unreachable = report.issues.find((i) => i.kind === "unreachable-travel");
    expect(unreachable).toBeTruthy();
    expect(unreachable!.detail).toContain("黑水沼泽");
  });

  it("敌对势力进入：从交战势力腹地进入对方控制区 → hostile-territory-entry 软提醒", () => {
    const map = makeTestMap();
    map.characterPins.push(
      { id: "p1", characterName: "林舟", locationId: "B", chapterNumber: 1, storyTimeHours: 0, source: "author" },
      { id: "p2", characterName: "林舟", locationId: "D", chapterNumber: 2, storyTimeHours: 100, source: "author" },
    );
    const report = detectSpatialContinuityIssues(map);
    const hostile = report.issues.find((i) => i.kind === "hostile-territory-entry");
    expect(hostile).toBeTruthy();
    expect(hostile!.detail).toContain("天剑宗");
    // B→D 是传送阵 0.1h，100 小时绰绰有余，不应有瞬移告警
    expect(report.issues.filter((i) => i.kind === "impossible-travel-speed")).toHaveLength(0);
  });

  it("按角色过滤、同地点连续锚点不检查、排序确定", () => {
    const map = makeTestMap();
    map.characterPins.push(
      { id: "p1", characterName: "林舟", locationId: "A", chapterNumber: 1, source: "author" },
      { id: "p2", characterName: "林舟", locationId: "A", chapterNumber: 2, source: "author" }, // 同地，跳过
      { id: "p3", characterName: "苏晚晴", locationId: "C", chapterNumber: 1, source: "derived" },
      { id: "p4", characterName: "苏晚晴", locationId: "E", chapterNumber: 3, source: "derived" },
    );
    const filtered = detectSpatialContinuityIssues(map, { characterName: "林舟" });
    expect(filtered.checkedCharacters).toEqual(["林舟"]);
    expect(filtered.checkedPairs).toBe(0); // 唯一一对同地点被跳过

    const full = detectSpatialContinuityIssues(map);
    expect(full.checkedCharacters).toEqual(["林舟", "苏晚晴"]);
    expect(full.issues.some((i) => i.characterName === "苏晚晴" && i.kind === "unreachable-travel")).toBe(true);
  });

  it("缺失 storyTimeHours 时只查可达性不查瞬移", () => {
    const map = makeTestMap();
    map.characterPins.push(
      { id: "p1", characterName: "林舟", locationId: "A", chapterNumber: 1, source: "author" },
      { id: "p2", characterName: "林舟", locationId: "C", chapterNumber: 2, source: "author" },
    );
    const report = detectSpatialContinuityIssues(map);
    expect(report.issues).toHaveLength(0); // 可达且无时间信息 → 无告警
  });

  it("M6：出发地无势力归属（荒野/中立地）时不再误报敌对领地进入", () => {
    const map = makeTestMap();
    map.characterPins.push(
      // C 苍澜港不属于任何势力：从这里去天剑宗是中立者入山，不是「敌对势力成员闯入」
      { id: "p1", characterName: "游商", locationId: "C", chapterNumber: 1, source: "author" },
      { id: "p2", characterName: "游商", locationId: "D", chapterNumber: 2, source: "author" },
    );
    const report = detectSpatialContinuityIssues(map);
    expect(report.issues.filter((i) => i.kind === "hostile-territory-entry")).toHaveLength(0);
  });

  it("M6：出发地势力与对方无交战关系时同样不报；双边交战时报且措辞准确", () => {
    const map = makeTestMap();
    // 新增中立势力控制 E，与任何势力无交战关系
    map.factions.push({
      id: "fac-3",
      name: "沼泽部落",
      color: "#16a085",
      controlledLocationIds: ["E"],
      relations: [],
    });
    map.characterPins.push(
      { id: "p1", characterName: "猎手", locationId: "E", chapterNumber: 1, source: "author" },
      { id: "p2", characterName: "猎手", locationId: "D", chapterNumber: 2, source: "author" },
    );
    const neutral = detectSpatialContinuityIssues(map);
    expect(neutral.issues.filter((i) => i.kind === "hostile-territory-entry")).toHaveLength(0);

    // 对照：从交战中的大炎腹地 B 进入天剑宗 D —— 仍然报告，且措辞不再把出发地势力断言成角色所属势力
    map.characterPins.push(
      { id: "p3", characterName: "林舟", locationId: "B", chapterNumber: 1, storyTimeHours: 0, source: "author" },
      { id: "p4", characterName: "林舟", locationId: "D", chapterNumber: 2, storyTimeHours: 100, source: "author" },
    );
    const hostile = detectSpatialContinuityIssues(map);
    const issue = hostile.issues.find((i) => i.kind === "hostile-territory-entry" && i.characterName === "林舟");
    expect(issue).toBeTruthy();
    expect(issue!.detail).toContain("天剑宗");
    expect(issue!.detail).toContain("大炎王朝");
    expect(issue!.detail).toContain("若角色与该势力并无归属");
    expect(issue!.detail).not.toContain("该势力正处于交战/敌对状态；若无剧情交代请留意");
  });

  it("M7：同地密集锚点不占用检查配额，跨地移动对数达到 maxPairs 才截断", () => {
    const map = makeTestMap();
    // 前 10 枚锚点全部同地（不产生跨地检查对），第 11 枚起跨地移动。
    // 若用数组下标截断（i <= maxPairs=3），第 4 枚起就被丢弃，永远查不到跨地矛盾；
    // 用 checkedPairs 计数则同地对不占配额，跨地对能被检查到。
    for (let i = 1; i <= 10; i += 1) {
      map.characterPins.push({ id: `same-${i}`, characterName: "林舟", locationId: "A", chapterNumber: i, source: "author" });
    }
    map.characterPins.push(
      { id: "move-1", characterName: "林舟", locationId: "C", chapterNumber: 11, source: "author" },
      { id: "move-2", characterName: "林舟", locationId: "E", chapterNumber: 12, source: "author" }, // C→E 唯一通路封锁 → 不可达
    );
    const report = detectSpatialContinuityIssues(map, { maxPairsPerCharacter: 3 });
    expect(report.issues.some((i) => i.kind === "unreachable-travel" && i.characterName === "林舟")).toBe(true);

    // 配额语义验证：构造 5 段跨地移动，maxPairs=2 只检查前 2 段
    const quotaMap = makeTestMap();
    for (let i = 0; i < 6; i += 1) {
      const locationId = i % 2 === 0 ? "A" : "B";
      quotaMap.characterPins.push({ id: `q-${i}`, characterName: "行者", locationId, chapterNumber: i + 1, source: "author" });
    }
    const limited = detectSpatialContinuityIssues(quotaMap, { maxPairsPerCharacter: 2 });
    expect(limited.checkedPairs).toBe(2);
    const unlimited = detectSpatialContinuityIssues(quotaMap);
    expect(unlimited.checkedPairs).toBe(5);
  });
});

describe("buildSpatialBriefForChapter", () => {
  it("平行路线逐边裁剪，邻接和行程按同一交通方式与方向展示", () => {
    const map = makeTestMap();
    map.edges = [
      makeEdge({ id: "future", fromLocationId: "A", toLocationId: "B", terrain: "portal", validFromChapter: 5 }),
      makeEdge({ id: "open", fromLocationId: "A", toLocationId: "B", terrain: "sea", bidirectional: false, travelHoursByMode: { boat: 3 } }),
    ];
    const input = { locationIds: ["A", "B"], asOfChapter: 2, mode: "boat" } as const;
    for (const edges of [map.edges, [...map.edges].reverse()]) {
      const md = buildSpatialBriefForChapter({ ...map, edges }, input);
      expect(md).toContain("周边可达：白帝城（海路，3 小时）");
      expect(md).toContain("青云城 → 白帝城：3 小时");
      expect(md).not.toContain("传送阵");
      expect(md).not.toContain("周边可达：青云城");
    }
  });

  it("未来锚点不回退，手标覆盖同章派生锚点，空切片不声称有人在场", () => {
    const map = makeTestMap();
    map.characterPins = [
      { id: "a", characterName: "林舟", chapterNumber: 2, locationId: "A", source: "author" },
      { id: "z", characterName: "林舟", chapterNumber: 2, locationId: "B", source: "derived" },
      { id: "p9", characterName: "林舟", chapterNumber: 9, locationId: "B", source: "author" },
    ];
    const input = { locationIds: ["A"], characterNames: ["林舟"], asOfChapter: 2 };
    expect(buildSpatialBriefForChapter(map, { ...input, asOfChapter: 0 })).not.toContain("在场角色");
    expect(buildSpatialBriefForChapter(map, input)).toContain("在场角色：林舟");
    expect(buildSpatialBriefForChapter({ ...map, characterPins: [] }, input)).not.toContain("在场角色");
    expect(detectSpatialContinuityIssues(map, { asOfChapter: 2 }).checkedPairs).toBe(0);
  });

  it("输出含区域、势力态势、周边可达与地点间行程的 Markdown", () => {
    const map = makeTestMap();
    const md = buildSpatialBriefForChapter(map, {
      locationIds: ["A", "B"],
      asOfChapter: 5,
    });
    expect(md).toContain("## 空间上下文");
    expect(md).toContain("### 青云城");
    expect(md).toContain("所在区域：东玄域 › 中州");
    expect(md).toContain("控制势力：大炎王朝");
    expect(md).toContain("交战「天剑宗」");
    expect(md).toContain("周边可达：");
    expect(md).toContain("白帝城");
    expect(md).toContain("### 地点间行程");
    // 封锁方向提示出现在苍澜港段落才合理；A/B 不含
    expect(md).not.toContain("顷刻");
  });

  it("在场角色锚点按最近章号去重展示", () => {
    const map = makeTestMap();
    map.characterPins.push(
      { id: "p1", characterName: "林舟", locationId: "A", chapterNumber: 3, source: "author" },
      { id: "p2", characterName: "林舟", locationId: "A", chapterNumber: 6, source: "author" },
    );
    const md = buildSpatialBriefForChapter(map, {
      locationIds: ["A"],
      characterNames: ["林舟"],
      asOfChapter: 6,
    });
    expect(md).toContain("在场角色：林舟");
    // 「在场角色」行只出现一次，且只列一个名字（两枚锚点已按最近章去重）
    expect(md.match(/在场角色：/gu)!.length).toBe(1);
    expect(md.match(/在场角色：林舟(?:\n|$)/u)).toBeTruthy();
  });

  it("M5：角色后来离开本地去了别处，旧锚点不再误报「在场」", () => {
    const map = makeTestMap();
    map.characterPins.push(
      { id: "p1", characterName: "林舟", locationId: "A", chapterNumber: 3, source: "author" },
      // 第 8 章林舟去了天剑宗：写第 10 章时他在 D 不在 A
      { id: "p2", characterName: "林舟", locationId: "D", chapterNumber: 8, source: "author" },
      { id: "p3", characterName: "苏晚晴", locationId: "A", chapterNumber: 5, source: "author" },
    );
    const md = buildSpatialBriefForChapter(map, {
      locationIds: ["A"],
      characterNames: ["林舟", "苏晚晴"],
      asOfChapter: 10,
    });
    // 苏晚晴的最新锚点在 A → 在场；林舟最新锚点在 D → 不在场
    expect(md).toContain("在场角色：苏晚晴");
    expect(md).not.toMatch(/在场角色：[^\n]*林舟/u);
    // 而在第 6 章时（早于离开），林舟确实还在 A
    const early = buildSpatialBriefForChapter(map, {
      locationIds: ["A"],
      characterNames: ["林舟", "苏晚晴"],
      asOfChapter: 6,
    });
    expect(early).toContain("林舟");
  });

  it("无有效地点时返回空串；海路在第 5 章不出现在邻接列表", () => {
    const map = makeTestMap();
    expect(buildSpatialBriefForChapter(map, { locationIds: ["missing"] })).toBe("");
    const md = buildSpatialBriefForChapter(map, { locationIds: ["A"], asOfChapter: 5 });
    // 海路 validFromChapter=10，第 5 章不可见；A 的邻接只剩 B（官道）与 C（山路）
    expect(md).toContain("白帝城");
    const chapter10 = buildSpatialBriefForChapter(map, { locationIds: ["A"], asOfChapter: 12 });
    expect(chapter10).toContain("苍澜港");
  });
});
