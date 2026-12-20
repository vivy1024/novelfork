import { describe, expect, it } from "vitest";

import { escapeXml, plane2DExportCanvasSize, renderWorldMapSvg, safeSvgColor } from "./map-svg-export";
import { createEmptyWorldAtlas, type MapNode, type WorldAtlasDocument, type WorldMapAnnotation } from "./types";

function parse(svg: string): Document {
  const xml = new DOMParser().parseFromString(svg, "image/svg+xml");
  expect(xml.getElementsByTagName("parsererror")).toHaveLength(0);
  return xml;
}

function makeDoc(): WorldAtlasDocument {
  const doc = createEmptyWorldAtlas();
  const planet: MapNode = {
    id: "map-planet", name: "苍穹星", scaleTier: "planet", kind: "planet-3d",
    frame: { kind: "planet", radiusKm: 6000, textureKind: "procedural" }, versions: [],
  };
  return {
    ...doc,
    maps: [{ ...doc.maps[0]!, name: "中州<全图>", frame: { kind: "2d", aspect: 2, northUp: true, extentKm: { w: 800, h: 400 } } }, planet],
    locations: [
      { id: "a", name: "白帝城 & <script>alert(\"x\")</script>", kind: "capital", factionId: "f1", placement: { mapId: "map-root", pos: { u: 0.25, v: 0.5 } } },
      { id: "b", name: "渡口'口", kind: "port", placement: { mapId: "map-root", pos: { u: 0.75, v: 0.5 } } },
      { id: "c", name: "托盘地点", kind: "city" },
      { id: "d", name: "星港", kind: "port", placement: { mapId: "map-planet", pos: { lat: 10, lon: 20 } } },
    ],
    edges: [
      { id: "e1", fromLocationId: "a", toLocationId: "b", bidirectional: false, distance: 10, terrain: "sea", label: "水路" },
      { id: "e-late", fromLocationId: "a", toLocationId: "b", bidirectional: true, distance: 10, terrain: "road", validFromChapter: 10 },
    ],
    factions: [{ id: "f1", name: "白帝 \"王\" 朝", color: "var(--chart-1)", controlledLocationIds: [], capitalLocationId: "a" }],
    zones: [{ id: "z1", factionId: "f1", mapId: "map-root", points: [{ u: 0.1, v: 0.1 }, { u: 0.4, v: 0.1 }, { u: 0.4, v: 0.9 }] }],
    annotations: {
      "map-root": [
        { id: "s1", kind: "stroke", points: [[10, 10], [50, 60, 0.5]], color: "#123456", size: 6, opacity: 0.9, tool: "pen" },
        { id: "sh", kind: "shape", shapeType: "arrow", x: 100, y: 100, width: 80, height: 20, color: "red", strokeWidth: 2, opacity: 0.9, roughness: 1, seed: 1 },
        { id: "st", kind: "stamp", stampKind: "dragon", x: 300, y: 300, scale: 1, rotation: 15, label: "龙巢<1>", opacity: 1 },
        { id: "tx", kind: "text", x: 500, y: 200, text: "东海 & 西海", fontSize: 24, color: "url(javascript:alert(1))", style: "banner", italic: false, letterSpacing: 3, opacity: 0.9 },
        { id: "bad", kind: "lasso" } as unknown as WorldMapAnnotation,
      ],
    },
  };
}

describe("renderWorldMapSvg", () => {
  it("画幅与前端 getPlane2DCanvasSize 同口径", () => {
    expect(plane2DExportCanvasSize({ kind: "2d", aspect: 2, northUp: true })).toEqual({ width: 1600, height: 800 });
    expect(plane2DExportCanvasSize({ kind: "2d", aspect: 10, northUp: true })).toEqual({ width: 1600, height: 400 });
    expect(plane2DExportCanvasSize({ kind: "2d", aspect: 0.1, northUp: true })).toEqual({ width: 1600, height: 4000 });
  });

  it("输出合法独立 SVG，所有文本都经过 XML 转义", () => {
    const result = renderWorldMapSvg(makeDoc(), "map-root");
    if (!result.ok) throw new Error(result.error);
    expect(result.svg.startsWith("<?xml")).toBe(true);
    expect(result.svg).not.toContain("<script>");
    const xml = parse(result.svg);
    const root = xml.documentElement;
    expect(root.getAttribute("xmlns")).toBe("http://www.w3.org/2000/svg");
    expect(root.getAttribute("viewBox")).toBe(`0 0 1600 ${result.height}`);
    expect(xml.querySelector("title")?.textContent).toBe("中州<全图>");
    const labels = [...xml.querySelectorAll("#nf-locations text")].map((el) => el.textContent);
    expect(labels).toContain("白帝城 & <script>alert(\"x\")</script>");
    expect(labels).toContain("渡口'口");
    expect(xml.querySelector("#nf-legend")?.textContent).toContain("白帝 \"王\" 朝");
  });

  it("只画本图已落位地点；路线按章节有效区间过滤，单向路线带箭头", () => {
    const early = renderWorldMapSvg(makeDoc(), "map-root", { asOfChapter: 3 });
    if (!early.ok) throw new Error(early.error);
    expect(early.stats).toMatchObject({ locations: 2, routes: 1, zones: 1 });
    const xml = parse(early.svg);
    expect(xml.querySelectorAll("[data-location-id]")).toHaveLength(2);
    const route = xml.querySelector('[data-route-id="e1"]')!;
    expect(route.getAttribute("marker-end")).toBe("url(#nf-arrow-sea)");
    expect(route.getAttribute("stroke-dasharray")).toBe("7 5");
    expect(xml.getElementById("nf-arrow-sea")).not.toBeNull();
    expect(xml.querySelector("desc")?.textContent).toContain("截至第 3 章");

    const late = renderWorldMapSvg(makeDoc(), "map-root", { asOfChapter: 12 });
    expect(late.ok && late.stats.routes).toBe(2);
  });

  it("可见集过滤地点，并连带过滤端点不可见的路线", () => {
    const result = renderWorldMapSvg(makeDoc(), "map-root", { visibleLocationIds: ["a"] });
    expect(result.ok && result.stats).toMatchObject({ locations: 1, routes: 0 });
  });

  it("标注四类尽量覆盖：缺图章几何时占位并计入 approximated，未知类型跳过并计数", () => {
    const bare = renderWorldMapSvg(makeDoc(), "map-root");
    if (!bare.ok) throw new Error(bare.error);
    expect(bare.stats.annotations).toEqual({ rendered: 4, approximated: 1, skipped: 1 });

    const withGlyph = renderWorldMapSvg(makeDoc(), "map-root", {
      stampGlyphs: { dragon: { strokes: ["M4 4 L20 20"], fills: ["M4 4 L20 4 L20 20 Z"], defaultColor: "#7f1d1d" } },
    });
    if (!withGlyph.ok) throw new Error(withGlyph.error);
    expect(withGlyph.stats.annotations).toEqual({ rendered: 4, approximated: 0, skipped: 1 });
    const xml = parse(withGlyph.svg);
    expect(xml.querySelector("#nf-annotations")?.textContent).toContain("龙巢<1>");
    expect(withGlyph.svg).toContain('stroke="#7f1d1d"');
  });

  it("主题令牌与可疑颜色回退为固定配色", () => {
    expect(safeSvgColor("var(--chart-1)", "#000")).toBe("#000");
    expect(safeSvgColor("url(javascript:alert(1))", "#000")).toBe("#000");
    expect(safeSvgColor("hsl(120 58% 42%)", "#000")).toBe("hsl(120 58% 42%)");
    const result = renderWorldMapSvg(makeDoc(), "map-root");
    expect(result.ok && result.svg).not.toContain("var(--");
    expect(result.ok && result.svg).not.toContain("javascript:");
  });

  it("3D 图种明确拒绝并带三段式说明；不存在的图同样拒绝", () => {
    const planet = renderWorldMapSvg(makeDoc(), "map-planet");
    expect(planet).toMatchObject({ ok: false, reason: "unsupported-map-kind" });
    if (planet.ok) throw new Error("应当拒绝");
    expect(planet.explanation.whatHappened).toContain("星球（3D）");
    expect(planet.explanation.whyItMatters).toBeTruthy();
    expect(planet.explanation.suggestedAction).toBeTruthy();
    expect(renderWorldMapSvg(makeDoc(), "nope")).toMatchObject({ ok: false, reason: "map-not-found" });
  });

  it("空图输出带空态提示的合法 SVG，无图例", () => {
    const result = renderWorldMapSvg(createEmptyWorldAtlas(), "map-root");
    if (!result.ok) throw new Error(result.error);
    expect(result.stats).toEqual({ locations: 0, routes: 0, zones: 0, annotations: { rendered: 0, approximated: 0, skipped: 0 } });
    const xml = parse(result.svg);
    expect(xml.documentElement.textContent).toContain("本图暂无已落位的地点");
    expect(xml.querySelector("#nf-legend")).toBeNull();
    expect(result.height).toBe(76 + 800);
  });

  it("escapeXml 转义五个保留字符并剔除非法控制字符", () => {
    expect(escapeXml(`a&b<c>d"e'f\u0001g`)).toBe("a&amp;b&lt;c&gt;d&quot;e&apos;fg");
  });
});
