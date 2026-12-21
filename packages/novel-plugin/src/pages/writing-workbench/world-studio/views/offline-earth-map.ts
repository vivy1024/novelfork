import type { Map as MapLibreMap } from "maplibre-gl";
import { PMTiles, TileType, type Source } from "pmtiles";
import manifest from "../../../../engine/world-map/offline-data/world-xian.json";
import type { GeoRegistration } from "../../../../engine/world-map/geo-registration";
import type { earthStory } from "./offline-earth-story";
import { earthLabel, type EarthLabelLanguage } from "./earth-place-names";

export { manifest };
export type EarthMode = "modern" | "historical" | "parallel" | "future";
const archiveUrl = new URL("../../../../engine/world-map/offline-data/world-xian.pmtiles", import.meta.url);
const [west, south, east, north] = manifest.city.bounds;
export const sampleRegistration: GeoRegistration = {
  source: `world-xian@${manifest.version}`, crs: "WGS84", projection: "web-mercator", west, south, east, north,
};

/** 开发服务器按段返回；静态宿主若忽略 Range，只存本次视图的一份小包，不让每张瓦片重取整包。 */
export function localArchiveSource(lifetime: AbortSignal): Source {
  let archive: ArrayBuffer | undefined;
  return {
    getKey: () => archiveUrl.href,
    async getBytes(offset, length, signal) {
      const end = Math.min(offset + length, manifest.bytes);
      if (offset < 0 || offset >= end) throw new Error("离线包索引越界");
      if (archive) return { data: archive.slice(offset, end) };
      const response = await fetch(archiveUrl, {
        mode: "same-origin", redirect: "error", headers: { Range: `bytes=${offset}-${end - 1}` },
        signal: signal ? AbortSignal.any([signal, lifetime]) : lifetime,
      });
      if (response.status !== 206 && response.status !== 200) throw new Error("找不到本地离线包");
      const data = await response.arrayBuffer();
      if (response.status === 206) {
        if (response.headers.get("content-range") !== `bytes ${offset}-${end - 1}/${manifest.bytes}` || data.byteLength !== end - offset) {
          throw new Error("离线包分段与清单不符");
        }
        return { data };
      }
      if (data.byteLength !== manifest.bytes) throw new Error("离线包长度与清单不符");
      if (globalThis.crypto?.subtle) {
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
        const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
        if (hash !== manifest.sha256) throw new Error("离线包校验失败");
      }
      archive = data;
      return { data: archive.slice(offset, end) };
    },
  };
}

/** 协议仅接受本图实例的 XYZ 编号，没有把任意 URL 交给 PMTiles 的入口。 */
let sequence = 0;
export async function openOfflineTiles(gl: typeof import("maplibre-gl"), lifetime: AbortSignal) {
  const pm = new PMTiles(localArchiveSource(lifetime));
  const header = await pm.getHeader();
  lifetime.throwIfAborted();
  if (header.tileType !== TileType.Mvt || header.maxZoom !== manifest.maxzoom) throw new Error("离线包版本不符");
  const protocol = `nfearth${++sequence}`;
  gl.addProtocol(protocol, async ({ url }, abort) => {
    const match = /:\/\/tiles\/(\d+)\/(\d+)\/(\d+)$/.exec(url);
    if (!match) throw new Error("离线瓦片地址无效");
    const tile = await pm.getZxy(Number(match[1]), Number(match[2]), Number(match[3]), abort.signal);
    return { data: tile?.data ?? new ArrayBuffer(0) };
  });
  lifetime.addEventListener("abort", () => gl.removeProtocol(protocol), { once: true });
  return `${protocol}://tiles/{z}/{x}/{y}`;
}

export const sampleCamera = { center: [manifest.city.center[0], manifest.city.center[1]] as [number, number], zoom: manifest.city.zoom };
export function frameBounds(r: GeoRegistration): [number, number, number, number] {
  return [r.west, r.south, r.east < r.west ? r.east + 360 : r.east, r.north];
}

// 公开地理资料中的代表坐标，仅作文字锚点，不推导岸线、界线或范围。
// 全域尺度下西沙、中沙、黄岩岛很近，分别向左、下、右排字，坐标本身不偏移。
const islandLabels = [
  ["东沙群岛", 116.7, 20.71667, "left"],
  ["西沙群岛", 112, 16.667, "right"],
  ["中沙群岛", 114.5, 16, "top"],
  ["南沙群岛", 114, 10, "top"],
  ["黄岩岛", 117.85, 15.11667, "left"],
  ["海南岛", 109.7, 19.2, "right"],
  ["台湾岛", 121, 23.5, "left"],
] as const;

/** MapLibre 直接读取主题颜色；省略 glyphs、sprite 和远程样式，6.x 用系统字体在本地栅格化字形。 */
export function earthStyle(tiles: string, mode: EarthMode, theme: CSSStyleDeclaration, data: ReturnType<typeof earthStory>["data"],
  streets: import("./offline-streets").StreetSources = [], planet = false, language: EarthLabelLanguage = "zh-CN"): ReturnType<MapLibreMap["getStyle"]> {
  const color = (key: string) => theme.getPropertyValue(`--${key}`).trim();
  const paper = color("background");
  const ink = color("foreground");
  const water = color("info");
  const quiet = color("muted-foreground");
  const marker = color("primary");
  const base = { "text-font": ["Arial", "sans-serif"], "text-field": ["get", "name"] as ["get", string] };
  const cityLabel = earthLabel(language, true);
  const streetLabel = earthLabel(language);
  const names = { "text-color": ink, "text-halo-color": paper, "text-halo-width": 1.5 };
  const modern = mode === "modern";
  // 历史模式从样式里移除现代来源和地名图层，保留明确标注为现代参考的粗略陆地轮廓。
  const style: ReturnType<MapLibreMap["getStyle"]> = {
    version: 8,
    transition: { duration: 0, delay: 0 },
    sources: {
      world: { type: "vector", tiles: [tiles], minzoom: 0, maxzoom: 6 },
      story: { type: "geojson", data },
    },
    layers: [
      { id: "paper", type: "background", paint: { "background-color": paper } },
      { id: "ocean", type: "background", paint: { "background-color": water, "background-opacity": 0.22 } },
      { id: "land", type: "fill", source: "world", "source-layer": "land", paint: { "fill-color": paper } },
      { id: "shore", type: "line", source: "world", "source-layer": "land", paint: { "line-color": water, "line-opacity": 0.45 } },
      // 低缩放的岛屿面小于像素，用同一自然地貌的内点定位，不连接、不表达疆界。
      { id: "islets", type: "circle", source: "world", "source-layer": "islet", minzoom: 2, maxzoom: 8,
        paint: { "circle-radius": 1.3, "circle-color": paper, "circle-stroke-color": water, "circle-stroke-width": 0.6 } },
    ],
  };
  if (mode !== "historical") {
    style.sources.city = { type: "vector", tiles: [tiles], minzoom: 7, maxzoom: manifest.maxzoom, bounds: [west, south, east, north] };
    style.layers.push(
      { id: "cities", type: "symbol", source: "world", "source-layer": "place", maxzoom: 7,
        layout: { ...base, "text-field": cityLabel, "text-size": 12, "symbol-sort-key": ["get", "rank"], "text-padding": 5 }, paint: names },
      { id: "water", type: "fill", source: "city", "source-layer": "water", paint: { "fill-color": water, "fill-opacity": 0.36 } },
      { id: "road", type: "line", source: "city", "source-layer": "road",
        paint: { "line-color": quiet, "line-opacity": modern ? 0.47 : 0.2,
          "line-width": ["interpolate", ["linear"], ["zoom"], 9, 0.5, 12, 0.85, 16, 3] } },
      { id: "main-road", type: "line", source: "city", "source-layer": "road", filter: ["in", "class", ...manifest.city.mainRoads],
        paint: { "line-color": color("warning"), "line-opacity": modern ? 0.85 : 0.3, "line-width": 1.8 } },
      { id: "city-name", type: "symbol", source: "city", "source-layer": "place", minzoom: 7, maxzoom: 12,
        layout: { ...base, "text-field": cityLabel, "text-size": 15 }, paint: names },
    );
    if (modern) style.layers.push(
      { id: "street-name", type: "symbol", source: "city", "source-layer": "road", minzoom: 11,
        filter: ["!=", "name", ""], layout: { ...base, "text-field": streetLabel, "symbol-placement": "line", "symbol-spacing": 280, "text-size": 11 }, paint: names },
      { id: "landmark", type: "symbol", source: "city", "source-layer": "landmark", minzoom: 12,
        layout: { ...base, "text-field": streetLabel, "text-size": 12, "text-padding": 6 }, paint: { ...names, "text-color": marker } },
    );
    if (planet) {
      delete style.sources.city;
      style.layers = style.layers.filter((layer) => !("source" in layer) || layer.source !== "city");
    }
    for (const pack of streets) {
      const source = `osm-${pack.maxzoom}`;
      style.sources[source] = { ...pack, type: "vector", minzoom: 7 };
      style.layers.push(
        { id: `${source}-land`, type: "fill", source, "source-layer": "earth", paint: { "fill-color": paper } },
        { id: `${source}-water`, type: "fill", source, "source-layer": "water", paint: { "fill-color": water, "fill-opacity": 0.32 } },
        { id: `${source}-buildings`, type: "fill", source, "source-layer": "buildings", minzoom: 13,
          paint: { "fill-color": quiet, "fill-opacity": modern ? 0.24 : 0.13 } },
        { id: `${source}-roads`, type: "line", source, "source-layer": "roads",
          paint: { "line-color": ["match", ["get", "kind"], ["highway", "major_road"], color("warning"), quiet],
            "line-opacity": modern ? 0.72 : 0.36, "line-width": ["interpolate", ["linear"], ["zoom"], 7, 0.55, 12, 1, 16, 3] } },
      );
      if (modern) for (const layer of ["places", "roads"] as const) {
        style.layers.push({ id: `${source}-${layer}-names`, type: "symbol", source, "source-layer": layer,
          minzoom: layer === "roads" ? 12 : 7,
          // 只取聚落，不把外源国别、地区或争议政区作为城市名标出。
          filter: layer === "places" ? ["in", "kind", "locality", "neighbourhood", "macrohood", "microhood"] : ["==", "$type", "LineString"],
          layout: { ...base, "symbol-placement": layer === "roads" ? "line" : "point", "text-size": layer === "roads" ? 11 : 13,
            "text-field": streetLabel }, paint: names });
      }
    }
    if (language === "zh-CN") {
      style.sources.islandNames = { type: "geojson", data: {
        type: "FeatureCollection",
        features: islandLabels.map(([name, lon, lat, anchor]) => ({
          type: "Feature", geometry: { type: "Point", coordinates: [lon, lat] }, properties: { name, anchor },
        })),
      } };
      // 在普通底图标签之上优先放置，允许自身通过碰撞检查，但为后排普通标签留出占位。
      style.layers.push({ id: "island-names", type: "symbol", source: "islandNames", minzoom: 2, maxzoom: 8,
        layout: { ...base, "text-anchor": ["get", "anchor"], "text-radial-offset": 0.5,
          "text-size": ["interpolate", ["linear"], ["zoom"], 2, 10, 3, 12, 5, 14],
          "text-allow-overlap": true, "text-ignore-placement": false, "symbol-sort-key": -1 },
        paint: { ...names, "text-halo-width": 1.8 },
      });
    }
  }
  style.layers.push(
    { id: "route", type: "line", source: "story", filter: ["==", "blocked", false],
      paint: { "line-color": marker, "line-width": 2.5, "line-opacity": 0.9 } },
    { id: "blocked", type: "line", source: "story", filter: ["==", "blocked", true],
      paint: { "line-color": color("destructive"), "line-width": 3, "line-dasharray": [2, 1] } },
    { id: "pin", type: "circle", source: "story", filter: ["==", "$type", "Point"],
      paint: { "circle-radius": 6, "circle-color": marker, "circle-stroke-width": 2, "circle-stroke-color": color("card") } },
    { id: "pin-name", type: "symbol", source: "story", filter: ["==", "$type", "Point"],
      layout: { ...base, "text-size": 14, "text-offset": [0, 0.7], "text-anchor": "top" }, paint: { ...names, "text-halo-width": 2 } },
  );
  return style;
}
