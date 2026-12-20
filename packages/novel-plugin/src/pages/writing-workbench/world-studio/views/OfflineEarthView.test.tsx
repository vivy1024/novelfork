import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { PMTiles } from "pmtiles";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEmptyWorldMap } from "../../../../engine/world-map/types";
import type { WorldProjectionResult } from "../world-map-client-types";
import OfflineEarthView from "./OfflineEarthView";
import { earthStyle, localArchiveSource, manifest, sampleRegistration } from "./offline-earth-map";
import { earthStory } from "./offline-earth-story";

const archive = readFileSync(resolve(__dirname, "../../../../engine/world-map/offline-data/world-washington.pmtiles"));
function scene() {
  const doc = createEmptyWorldMap();
  doc.locations = ["南岸", "客栈"].map((name, i) => ({
    id: String(i), name, kind: "city", placement: { mapId: doc.rootMapId, pos: { u: i, v: 0.5 } },
  }));
  doc.edges = [{ id: "bridge", label: "石桥", fromLocationId: "0", toLocationId: "1", terrain: "blocked", bidirectional: true, distance: 2 }];
  return { doc, currentMap: doc.maps[0], projection: null, onRegister: vi.fn(), onExit: vi.fn(), onSelectLocation: vi.fn() };
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("离线地球", () => {
  it.each([200, 206])("HTTP %i 能从真实本地包读出全球与样区，整包只取一次", async (status) => {
    const fetch = vi.fn(async (url: URL, request: RequestInit) => {
      expect(url.pathname).toMatch(/world-washington.*\.pmtiles$/);
      expect(request.mode).toBe("same-origin");
      expect(request.redirect).toBe("error");
      const value = new Headers(request.headers).get("Range")!;
      const [start, end] = value.slice(6).split("-").map(Number);
      if (status === 200) return new Response(archive);
      return new Response(archive.subarray(start, end + 1), { status, headers: { "Content-Range": `bytes ${start}-${end}/${archive.length}` } });
    });
    vi.stubGlobal("fetch", fetch);
    const pm = new PMTiles(localArchiveSource(new AbortController().signal));
    expect((await pm.getZxy(0, 0, 0))?.data.byteLength).toBeGreaterThan(0);
    const [lon, lat] = manifest.city.center;
    const n = 2 ** manifest.city.zoom;
    const x = Math.floor((lon + 180) / 360 * n);
    const y = Math.floor((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * n);
    expect((await pm.getZxy(manifest.city.zoom, x, y))?.data.byteLength).toBeGreaterThan(0);
    if (status === 200) expect(fetch).toHaveBeenCalledTimes(1);
    else expect(fetch.mock.calls.length).toBeGreaterThan(1);
  });

  it("拒绝丢包、错误分段和回退 HTML，不尝试在线来源", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response("bad", { status: 206 })).mockResolvedValueOnce(new Response("<html>"));
    vi.stubGlobal("fetch", fetch);
    const source = localArchiveSource(new AbortController().signal);
    for (let i = 0; i < 3; i++) await expect(source.getBytes(0, 3)).rejects.toThrow("离线包");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("内置城市离线补齐中文，外部街道按语言回退，作品标记永远保留原文", () => {
    const { doc, currentMap } = scene();
    const data = earthStory(doc, currentMap, null).data;
    const fields = (language?: Parameters<typeof earthStyle>[6]) => {
      const style = earthStyle("base", "modern", getComputedStyle(document.documentElement), data,
        [{ tiles: ["nfstreets1://15/{z}/{x}/{y}"], maxzoom: 15 }], false, language);
      return Object.fromEntries(style.layers.flatMap(layer => layer.type === "symbol" ? [[layer.id, layer.layout?.["text-field"]]] : []));
    };
    const zh = fields();
    expect(zh.cities).toEqual(zh["city-name"]);
    expect(JSON.stringify(zh.cities)).toContain('"Beijing":"北京"');
    expect(JSON.stringify(zh.cities)).toContain('"Washington, D.C.":"华盛顿特区"');
    expect(JSON.stringify(zh["osm-15-roads-names"])).toContain("name:zh-Hans");
    expect(JSON.stringify(zh["osm-15-places-names"])).not.toContain("Beijing");
    expect(JSON.stringify(fields("en").cities)).toContain("name:en");
    expect(fields("local").cities).toEqual(["get", "name"]);
    expect(zh["pin-name"]).toEqual(["get", "name"]);
  });
  it("历史不挂载现代城市数据、地名或街道；平行模式弱化地名但保留作品封锁", () => {
    const { doc, currentMap } = scene();
    currentMap.geoRegistration = { ...sampleRegistration, west: 170, east: -170 };
    const story = earthStory(doc, currentMap, { map: doc } as WorldProjectionResult);
    expect(story.routes[0].blocked).toBe(true);
    expect(story.data.features[0].geometry.coordinates).toMatchObject([[170, expect.any(Number)], [190, expect.any(Number)]]);
    expect(earthStory(doc, currentMap, null).routes).toEqual([]);
    const theme = getComputedStyle(document.documentElement);
    const layers = (mode: Parameters<typeof earthStyle>[1]) => earthStyle("nfearth://tiles/{z}/{x}/{y}", mode, theme, story.data);
    const historical = layers("historical");
    expect(historical.sources).not.toHaveProperty("city");
    expect(historical.layers.filter((layer) => "source" in layer && layer.source === "world").map((layer) => layer.id)).toEqual(["land", "shore"]);
    expect(layers("parallel").layers.map((layer) => layer.id)).toContain("blocked");
    expect(layers("parallel").layers.map((layer) => layer.id)).not.toContain("street-name");
    expect(layers("modern").layers.map((layer) => layer.id)).toContain("street-name");
    expect(JSON.stringify(layers("modern"))).not.toMatch(/https?:|glyphs|sprite/);
  });

  it("2077 年只作全书设定，现代底图不覆盖封锁状态，也不显示当代路名", async () => {
    vi.stubGlobal("WebGL2RenderingContext", undefined);
    const props = scene();
    const change = vi.fn();
    render(<OfflineEarthView {...props} onYearChange={change} />);
    fireEvent.click(screen.getByRole("button", { name: "背景年份" }));
    fireEvent.click(screen.getByRole("button", { name: "应用未来背景" }));
    expect(change).toHaveBeenCalledWith(2077);
    const theme = getComputedStyle(document.documentElement);
    const sources = [{ tiles: ["nfstreets1://15/{z}/{x}/{y}"], maxzoom: 15 }];
    const style = (mode: Parameters<typeof earthStyle>[1]) => earthStyle("base", mode, theme,
      earthStory(props.doc, props.currentMap, null).data, sources, true);
    const layers = style("future").layers.map((layer) => layer.id);
    expect(layers).toContain("osm-15-buildings");
    expect(layers.indexOf("osm-15-roads")).toBeLessThan(layers.indexOf("blocked"));
    expect(layers).not.toContain("osm-15-roads-names");
    expect(style("modern").layers.some((layer) => layer.id === "osm-15-roads-names")).toBe(true);
    expect(style("historical").sources).not.toHaveProperty("osm-15");
  });

  it("无 WebGL 时仍可查地点、退出、快捷配准和手填跨日界线范围", async () => {
    vi.stubGlobal("WebGL2RenderingContext", undefined);
    const props = scene();
    render(<OfflineEarthView {...props} />);
    await screen.findByText("离线底图不可用");
    const click = (name: RegExp) => fireEvent.click(screen.getByRole("button", { name }));
    click(/客栈/);
    expect(props.onSelectLocation).toHaveBeenCalledWith("1");
    click(/地理配准/);
    click(/按华盛顿样区配准/);
    expect(props.onRegister).toHaveBeenCalledWith(sampleRegistration);
    click(/地理配准/);
    for (const [field, value] of Object.entries({ 西界经度: "170", 东界经度: "-170", 南界纬度: "10", 北界纬度: "90" })) {
      fireEvent.change(screen.getByLabelText(field), { target: { value } });
    }
    click(/应用手动配准/);
    expect(screen.getByText(/北界超出墨卡托范围/)).toBeTruthy();
    expect(props.onRegister).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText("北界纬度"), { target: { value: "40" } });
    click(/应用手动配准/);
    expect(props.onRegister).toHaveBeenLastCalledWith({ ...sampleRegistration, west: 170, east: -170, south: 10, north: 40 });
    click(/返回原图/);
    expect(props.onExit).toHaveBeenCalledOnce();
  });
});
