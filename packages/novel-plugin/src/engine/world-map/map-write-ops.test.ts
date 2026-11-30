import { describe, expect, it } from "vitest";

import { geoToCanvas } from "./earth-data.js";
import { applyMapWriteOps } from "./map-write-ops.js";
import { createEmptyWorldMap, type WorldMapDocument } from "./types.js";

function mapWithLocations(): WorldMapDocument {
  const base = createEmptyWorldMap();
  return {
    ...base,
    locations: [
      {
        id: "loc_author",
        name: "长安",
        kind: "capital",
        x: 1580,
        y: 310,
        // 无 provenance 视为作者已确认
      },
      {
        id: "loc_ai",
        name: "黑风岭",
        kind: "mountain",
        x: 1200,
        y: 400,
        provenance: { source: "ai", status: "needs-review", reason: "初建" },
      },
      {
        id: "loc_jingwei",
        name: "青云宗",
        kind: "sect",
        x: 1350,
        y: 360,
        jingweiEntryId: "entry-qy",
        provenance: { source: "ai", status: "needs-review" },
      },
      {
        id: "loc_sub_1",
        name: "青云城东",
        kind: "town",
        x: 1400,
        y: 380,
      },
      {
        id: "loc_sub_2",
        name: "青云城西",
        kind: "town",
        x: 1420,
        y: 380,
      },
    ],
  };
}

describe("applyMapWriteOps (Slice 1B-1)", () => {
  it("拒绝移动作者已锁定/历史节点的坐标，返回完整三段 explanation", () => {
    const doc = mapWithLocations();
    const res = applyMapWriteOps(
      doc,
      [{ kind: "upsert_location", location: { name: "长安", rel: { x: 0.2, y: 0.2 } } }],
      { reason: "调整位置" },
    );
    expect(res.applied).toHaveLength(0);
    expect(res.rejected).toHaveLength(1);
    expect(res.rejected[0]?.code).toBe("author-locked-position");
    expect(res.rejected[0]?.explanation.whatHappened).toContain("长安");
    expect(res.rejected[0]?.explanation.whyItMatters.length).toBeGreaterThan(8);
    expect(res.rejected[0]?.explanation.suggestedAction.length).toBeGreaterThan(8);
    expect(res.map.locations.find((l) => l.id === "loc_author")?.x).toBe(1580);
  });

  it("允许为作者节点补充 summary/tags 而不移动坐标", () => {
    const doc = mapWithLocations();
    const res = applyMapWriteOps(
      doc,
      [{ kind: "upsert_location", location: { name: "长安", summary: "大唐帝都", tags: ["都城"] } }],
      { reason: "补充简介" },
    );
    expect(res.applied).toHaveLength(1);
    expect(res.rejected).toHaveLength(0);
    const changan = res.map.locations.find((l) => l.id === "loc_author");
    expect(changan?.x).toBe(1580);
    expect(changan?.summary).toBe("大唐帝都");
  });

  it("允许移动 AI 待审节点，并精确按 rel 和 geo 换算坐标", () => {
    const doc = mapWithLocations();
    const resRel = applyMapWriteOps(
      doc,
      [{ kind: "upsert_location", location: { name: "黑风岭", rel: { x: 0.4, y: 0.3 } } }],
      { reason: "相对坐标落点" },
    );
    const moved = resRel.map.locations.find((l) => l.id === "loc_ai")!;
    expect(Math.abs(moved.x - 2000 * 0.4)).toBeLessThan(1e-6);
    expect(Math.abs(moved.y - 1000 * 0.3)).toBeLessThan(1e-6);

    const geo = { lat: 34.3416, lng: 108.9398 };
    const expected = geoToCanvas(geo, 2000, 1000);
    const resGeo = applyMapWriteOps(
      doc,
      [{ kind: "upsert_location", location: { name: "新西安", geo } }],
      { reason: "地球经纬度落点" },
    );
    const created = resGeo.map.locations.find((l) => l.name === "新西安")!;
    expect(Math.abs(created.x - expected.x)).toBeLessThan(1e-6);
    expect(Math.abs(created.y - expected.y)).toBeLessThan(1e-6);
    expect(created.provenance).toMatchObject({ source: "ai", status: "needs-review" });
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

  it("set_parent 拒绝父子成环", () => {
    const doc = mapWithLocations();
    const step1 = applyMapWriteOps(doc, [{ kind: "set_parent", child: "黑风岭", parent: "长安" }], { reason: "挂父节点" });
    expect(step1.applied).toHaveLength(1);
    const step2 = applyMapWriteOps(step1.map, [{ kind: "set_parent", child: "长安", parent: "黑风岭" }], { reason: "尝试成环" });
    expect(step2.applied).toHaveLength(0);
    expect(step2.rejected[0]?.code).toBe("parent-cycle");
  });

  it("upsert_route 创建待审路线并拒绝未知端点", () => {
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
});
