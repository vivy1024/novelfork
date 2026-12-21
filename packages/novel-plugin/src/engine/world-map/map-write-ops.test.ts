import { describe, expect, it } from "vitest";

import { applyMapWriteOps } from "./map-write-ops.js";
import {
  createEmptyWorldMap,
  DEFAULT_ROOT_MAP_ID,
  type WorldLocationNode,
  type WorldMapDocument,
} from "./types.js";

function loc(input: Partial<WorldLocationNode> & Pick<WorldLocationNode, "id" | "name" | "kind">): WorldLocationNode {
  return input as WorldLocationNode;
}

function mapWithLocations(): WorldMapDocument {
  const base = createEmptyWorldMap();
  const capital = loc({
    id: "loc_author",
    name: "长安",
    kind: "capital",
    placement: { mapId: DEFAULT_ROOT_MAP_ID, pos: { u: 0.7, v: 0.3 } },
    // 无 provenance 视为作者已确认
  });
  const ridge = loc({
    id: "loc_ai",
    name: "黑风岭",
    kind: "wilderness",
    placement: { mapId: DEFAULT_ROOT_MAP_ID, pos: { u: 0.6, v: 0.4 } },
    provenance: { source: "ai", status: "needs-review", reason: "初建" },
  });
  const jingwei = loc({
    id: "loc_jingwei",
    name: "青云宗",
    kind: "sect",
    jingweiEntryId: "entry-qy",
    provenance: { source: "ai", status: "needs-review" },
  });
  const childA = loc({
    id: "loc_sub_1",
    name: "青云城东",
    kind: "custom",
    parentLocationId: "loc_jingwei",
  });
  const childB = loc({
    id: "loc_sub_2",
    name: "青云城西",
    kind: "custom",
    parentLocationId: "loc_jingwei",
  });
  // 代表青云宗的子图：青云宗的子地点只能落在这里。
  return {
    ...base,
    maps: [
      ...base.maps,
      {
        id: "map-qingyun",
        name: "青云宗内景",
        parentMapId: DEFAULT_ROOT_MAP_ID,
        representsLocationId: "loc_jingwei",
        scaleTier: "site" as const,
        kind: "picture-2d" as const,
        frame: { kind: "2d" as const, aspect: 1.5, northUp: true },
        versions: [],
        createdAt: 1,
      },
    ],
    locations: [capital, ridge, jingwei, childA, childB],
  };
}

describe("upsert_location（v2：坐标与改名保护、托盘语义）", () => {
  it("新建地点一律进待放置托盘（无 placement），绝不编造坐标", () => {
    const doc = mapWithLocations();
    const res = applyMapWriteOps(
      doc,
      [{ kind: "upsert_location", location: { name: "新西安" } }],
      { reason: "登记新城" },
    );
    expect(res.applied).toHaveLength(1);
    const created = res.map.locations.find((l) => l.name === "新西安")!;
    expect(created.placement).toBeUndefined();
    expect(created.x).toBeUndefined();
    expect(created.y).toBeUndefined();
    expect(created.provenance).toMatchObject({ source: "ai", status: "needs-review" });
  });

  it("upsert_location 不再携带坐标：写作者锁定节点的元数据合法且不产生落点", () => {
    const doc = mapWithLocations();
    const res = applyMapWriteOps(
      doc,
      [{ kind: "upsert_location", location: { name: "长安", summary: "大唐帝都", tags: ["都城"] } }],
      { reason: "补充简介" },
    );
    expect(res.applied).toHaveLength(1);
    expect(res.rejected).toHaveLength(0);
    const changan = res.map.locations.find((l) => l.id === "loc_author");
    expect(changan?.summary).toBe("大唐帝都");
    // 原有作者落点原样保留（upsert_location 绝不碰坐标）。
    expect(changan?.placement).toMatchObject({ mapId: DEFAULT_ROOT_MAP_ID });
  });

  it("禁止通过 id 对已绑定经纬条目的地点改名", () => {
    const doc = mapWithLocations();
    const res = applyMapWriteOps(
      doc,
      [{ kind: "upsert_location", location: { id: "loc_jingwei", name: "玄云宗" } }],
      { reason: "改名测试" },
    );
    expect(res.applied).toHaveLength(0);
    expect(res.rejected[0]?.code).toBe("jingwei-owned-name");
  });

  it("模糊匹配多个地点时以 ambiguous-name 拒绝写入", () => {
    const doc = mapWithLocations();
    const res = applyMapWriteOps(
      doc,
      [{ kind: "upsert_location", location: { name: "青云城" } }],
      { reason: "歧义测试" },
    );
    expect(res.applied).toHaveLength(0);
    expect(res.rejected[0]?.code).toBe("ambiguous-name");
  });
});

describe("place_location（v2 落位入口校验）", () => {
  it("落位到与父级一致的图成功；与父级不一致时以 placement-parent-mismatch 拒绝", () => {
    const doc = mapWithLocations();
    // loc_sub_1 的父级是 loc_jingwei，子图 map-qingyun 正好代表它 → 合法。
    const ok = applyMapWriteOps(
      doc,
      [{ kind: "place_location", place: { location: "青云城东", mapId: "map-qingyun", pos: { u: 0.3, v: 0.4 } } }],
      { reason: "落位子图" },
    );
    expect(ok.applied).toHaveLength(1);
    expect(ok.map.locations.find((l) => l.id === "loc_sub_1")?.placement).toMatchObject({
      mapId: "map-qingyun",
      pos: { u: 0.3, v: 0.4 },
    });

    // 但把子地点落到根图（根图不代表 loc_jingwei）→ 拒绝。
    const bad = applyMapWriteOps(
      doc,
      [{ kind: "place_location", place: { location: "青云城东", mapId: DEFAULT_ROOT_MAP_ID, pos: { u: 0.3, v: 0.4 } } }],
      { reason: "错误落位" },
    );
    expect(bad.applied).toHaveLength(0);
    expect(bad.rejected[0]?.code).toBe("placement-parent-mismatch");
    expect(bad.rejected[0]?.explanation.whatHappened).toContain("青云城东");
  });

  it("坐标形状与图种不符以 invalid-pos 拒绝；toTray 显式回托盘", () => {
    const doc = mapWithLocations();
    const badShape = applyMapWriteOps(
      doc,
      [{ kind: "place_location", place: { location: "长安", mapId: DEFAULT_ROOT_MAP_ID, pos: { lat: 10, lon: 20 } } }],
      { reason: "形状不符" },
    );
    expect(badShape.applied).toHaveLength(0);
    expect(badShape.rejected[0]?.code).toBe("invalid-pos");

    const tray = applyMapWriteOps(
      doc,
      [{ kind: "place_location", place: { location: "长安", toTray: true } }],
      { reason: "收回托盘" },
    );
    expect(tray.applied).toHaveLength(1);
    expect(tray.map.locations.find((l) => l.id === "loc_author")?.placement).toBeUndefined();
  });

  it("已配准底图投影经纬度、标注推断并拒绝伪造作者来源", () => {
    const doc = mapWithLocations();
    doc.maps[0].geoRegistration = { west: 100, east: 120, north: 50, south: 10, source: "test@1", crs: "WGS84", projection: "web-mercator" };
    const place = { location: "长安", mapId: DEFAULT_ROOT_MAP_ID, pos: { lat: 34, lon: 110 } };
    const result = applyMapWriteOps(doc, [{ kind: "place_location", place }], { reason: "试标" });
    expect(result.map.locations[0].placement).toMatchObject({ source: "inferred", pos: { u: 0.5 } });
    const reference = "https://example.org/历史资料";
    const web = applyMapWriteOps(doc, [{ kind: "place_location", place: { ...place, source: "web", reference } }], { reason: "核实" });
    expect(web.map.locations[0].placement).toMatchObject({ source: "web", reference });
    for (const bad of [{ source: "author" }, { source: "web" }, { pos: { lat: 0, lon: 0 } }]) {
      expect(applyMapWriteOps(doc, [{ kind: "place_location", place: { ...place, ...bad } as typeof place }], { reason: "检查" }).rejected[0]?.code).toBe("invalid-pos");
    }
  });

  it("set_parent 换父后原落点失配自动回托盘", () => {
    // 先把青云城东落到子图，再把它的父级改到长安：原落点失效回托盘。
    const doc = mapWithLocations();
    const placed = applyMapWriteOps(
      doc,
      [{ kind: "place_location", place: { location: "青云城东", mapId: "map-qingyun", pos: { u: 0.3, v: 0.4 } } }],
      { reason: "落位" },
    );
    const reparented = applyMapWriteOps(
      placed.map,
      [{ kind: "set_parent", child: "青云城东", parent: "长安" }],
      { reason: "换父" },
    );
    const target = reparented.map.locations.find((l) => l.id === "loc_sub_1")!;
    expect(target.parentLocationId).toBe("loc_author");
    expect(target.placement).toBeUndefined();
  });

  it("set_parent 拒绝父子成环", () => {
    const doc = mapWithLocations();
    const step1 = applyMapWriteOps(doc, [{ kind: "set_parent", child: "黑风岭", parent: "长安" }], { reason: "挂父节点" });
    expect(step1.applied).toHaveLength(1);
    const step2 = applyMapWriteOps(step1.map, [{ kind: "set_parent", child: "长安", parent: "黑风岭" }], { reason: "尝试成环" });
    expect(step2.applied).toHaveLength(0);
    expect(step2.rejected[0]?.code).toBe("parent-cycle");
  });
});

describe("upsert_route（含 v2 跃迁显式耗时校验）", () => {
  it("创建待审路线并拒绝未知端点", () => {
    const doc = mapWithLocations();
    const okRes = applyMapWriteOps(
      doc,
      [{ kind: "upsert_route", route: { from: "长安", to: "黑风岭", distance: 120, terrain: "mountain" } }],
      { reason: "补齐官道" },
    );
    expect(okRes.applied).toHaveLength(1);
    expect(okRes.map.edges).toHaveLength(1);
    expect(okRes.map.edges[0]?.provenance).toMatchObject({ source: "ai", status: "needs-review" });

    const badRes = applyMapWriteOps(
      doc,
      [{ kind: "upsert_route", route: { from: "长安", to: "不存在的城", distance: 50 } }],
      { reason: "未知端点" },
    );
    expect(badRes.applied).toHaveLength(0);
    expect(badRes.rejected[0]?.code).toBe("unknown-location");
  });

  it("跃迁航线必须登记显式耗时，否则拒绝", () => {
    const doc = mapWithLocations();
    const noHours = applyMapWriteOps(
      doc,
      [{ kind: "upsert_route", route: { from: "长安", to: "黑风岭", distance: 4, distanceUnit: "ly", terrain: "jump" } }],
      { reason: "跃迁无耗时" },
    );
    expect(noHours.applied).toHaveLength(0);
    expect(noHours.rejected[0]?.code).toBe("invalid-input");
    expect(noHours.rejected[0]?.explanation.whyItMatters).toContain("默认速度");

    const withHours = applyMapWriteOps(
      doc,
      [{ kind: "upsert_route", route: { from: "长安", to: "黑风岭", distance: 4, distanceUnit: "ly", terrain: "jump", travelHoursByMode: { ship: 2 } } }],
      { reason: "跃迁有耗时" },
    );
    expect(withHours.applied).toHaveLength(1);
    expect(withHours.map.edges[0]?.travelHoursByMode).toMatchObject({ ship: 2 });
  });
});

describe("create_map / wrap_root_map（尺度图种绑定）", () => {
  it("按尺度建图成功；越界图种以 kind-not-allowed 拒绝", () => {
    const doc = mapWithLocations();
    const ok = applyMapWriteOps(
      doc,
      [{ kind: "create_map", map: { name: "樊川区", scaleTier: "city", kind: "picture-2d", representsLocationId: "loc_author" } }],
      { reason: "城区细化" },
    );
    expect(ok.applied).toHaveLength(1);
    expect(ok.touchedMapIds).toHaveLength(1);
    const created = ok.map.maps.find((m) => m.name === "樊川区")!;
    expect(created.scaleTier).toBe("city");
    expect(created.parentMapId).toBe(DEFAULT_ROOT_MAP_ID);

    const bad = applyMapWriteOps(
      doc,
      [{ kind: "create_map", map: { name: "地球", scaleTier: "planet", kind: "terrain-2d" } }],
      { reason: "越界图种" },
    );
    expect(bad.applied).toHaveLength(0);
    expect(bad.rejected[0]?.code).toBe("kind-not-allowed");
  });

  it("wrap_root_map 在原根上方补一层，原落点全部保留", () => {
    const doc = mapWithLocations();
    // 先补一个地球地点承载原根图。
    const withEarth = applyMapWriteOps(
      doc,
      [{ kind: "upsert_location", location: { name: "地球", id: "loc-earth" } }],
      { reason: "登记地球" },
    );
    const res = applyMapWriteOps(
      withEarth.map,
      [{
        kind: "wrap_root_map",
        wrap: { name: "太阳系", scaleTier: "star-system", kind: "star-map-3d", oldRootRepresentsLocationId: "loc-earth" },
      }],
      { reason: "扩展到恒星系" },
    );
    expect(res.applied).toHaveLength(1);
    expect(res.map.rootMapId).not.toBe(DEFAULT_ROOT_MAP_ID);
    const oldRoot = res.map.maps.find((m) => m.id === DEFAULT_ROOT_MAP_ID)!;
    expect(oldRoot.parentMapId).toBe(res.map.rootMapId);
    expect(oldRoot.representsLocationId).toBe("loc-earth");
    // 长安的落点仍指向原根图，原样不动。
    expect(res.map.locations.find((l) => l.id === "loc_author")?.placement?.mapId).toBe(DEFAULT_ROOT_MAP_ID);
  });
});

describe("upsert_voyage / upsert_stage / rebuild_layer", () => {
  it("登记航程并引用真实端点；悬空端点拒绝", () => {
    const doc = mapWithLocations();
    const ok = applyMapWriteOps(
      doc,
      [{
        kind: "upsert_voyage",
        voyage: {
          name: "启明号首航",
          vesselLocationId: "loc_author",
          passengers: ["林青竹"],
          fromLocationId: "loc_author",
          toLocationId: "loc_ai",
          departChapter: 10,
          durationHours: 1080,
        },
      }],
      { reason: "登记航程" },
    );
    expect(ok.applied).toHaveLength(1);
    expect(ok.map.voyages).toHaveLength(1);

    const bad = applyMapWriteOps(
      doc,
      [{ kind: "upsert_voyage", voyage: { fromLocationId: "loc_author", toLocationId: "loc_missing", departChapter: 3 } }],
      { reason: "悬空端点" },
    );
    expect(bad.applied).toHaveLength(0);
    expect(bad.rejected[0]?.code).toBe("unknown-location");
  });

  it("舞台卡默认 confirmed（AI 写入直接生效）；显式 candidate 时保持 candidate", () => {
    const doc = mapWithLocations();
    const direct = applyMapWriteOps(
      doc,
      [{ kind: "upsert_stage", stage: { name: "青云卷", chapterRange: { from: 1, to: 80 }, mapIds: [DEFAULT_ROOT_MAP_ID] } }],
      { reason: "拆书导入舞台" },
    );
    expect(direct.map.stages[0]?.status).toBe("confirmed");

    const cand = applyMapWriteOps(
      doc,
      [{ kind: "upsert_stage", stage: { name: "樊川卷", status: "candidate", chapterRange: { from: 1 }, mapIds: [DEFAULT_ROOT_MAP_ID] } }],
      { reason: "显式候选舞台" },
    );
    expect(cand.map.stages[0]?.status).toBe("candidate");
  });

  it("rebuild_layer：2D↔星球换算落点，星图方向全部进托盘，旧图进归档", () => {
    const doc = mapWithLocations();
    // 把根图（sketch-2d）重建为星球图：长安 u/v 应被等距圆柱换算到 lat/lon。
    const res = applyMapWriteOps(
      doc,
      [{ kind: "rebuild_layer", rebuild: { mapId: DEFAULT_ROOT_MAP_ID, kind: "planet-3d", scaleTier: "planet", name: "母星" } }],
      { reason: "平面升球" },
    );
    expect(res.applied).toHaveLength(1);
    expect(res.map.archivedMaps.length).toBeGreaterThan(0);
    const changan = res.map.locations.find((l) => l.id === "loc_author")!;
    expect(changan.placement).toBeDefined();
    expect("lat" in changan.placement!.pos).toBe(true);
  });
});
