import { z } from "zod";
import { streetRegion, type StreetBounds, type StreetRegion } from "./street-contract.js";
import { streetLibraryFor } from "./street-library.js";
import { regionId } from "./street-files.js";
import { StreetError } from "./street-source.js";

const placeName = z.string().trim().min(1).max(55).regex(/^[\p{L}\p{M}\p{N} .·'’()\-]+$/u)
  .refine((value) => /\p{L}/u.test(value) && !/\d+\s*(?:号|室|单元)|^\d+[a-z]?\s+\p{L}|\d+\.\d+|[a-z0-9-]+\.[a-z]{2,}\b/iu.test(value.normalize("NFKC")));
const areaSchema = z.object({
  countryCode: z.string().regex(/^[a-z]{2}$/i).transform((value) => value.toUpperCase()),
  city: placeName, state: placeName.optional(), district: placeName.optional(), street: placeName.optional(),
}).strict().refine((area) => !area.district || !!area.street);
type Area = z.infer<typeof areaSchema>;
const feature = z.object({
  properties: z.object({
    name: z.string(), countrycode: z.string(), type: z.string(), osm_key: z.string(), osm_value: z.string(),
    osm_id: z.number().int().positive(), osm_type: z.enum(["N", "W", "R"]),
    city: z.string().optional(), state: z.string().optional(), district: z.string().optional(), county: z.string().optional(),
    extent: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  }),
  geometry: z.object({ type: z.literal("Point"), coordinates: z.tuple([z.number().min(-180).max(180), z.number().min(-85).max(85)]) }),
});
const normalize = (value = "") => value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const municipality = (name?: string) => normalize(name).replace(/市$/u, "");
const directCities = new Set(["北京", "上海", "重庆", "天津"]);

/** 只采纳匹配行政区的真实道路；不把车站、村庄或同名商店当作城市或道路。 */
function matches(area: Area, p: z.infer<typeof feature>["properties"]) {
  if (p.countrycode.toUpperCase() !== area.countryCode) return false;
  const city = municipality(area.city);
  if (!city) return false;
  const direct = area.countryCode === "CN" && directCities.has(city);
  const state = direct && !area.street && p.type === "state" ? p.name : p.state;
  if (area.state && normalize(state) !== normalize(area.state)) return false;
  if (!area.street) {
    if (municipality(p.name) !== city) return false;
    if (p.osm_key === "boundary") return p.osm_value === "administrative" && (p.type === "city" || (direct && p.type === "state"));
    if (p.osm_key !== "place") return false;
    return (p.type === "city" && ["city", "town"].includes(p.osm_value))
      || (p.type === "district" && p.osm_value === "city")
      || (direct && p.type === "state" && p.osm_value === "state");
  }
  if (p.type !== "street" || p.osm_key !== "highway" || normalize(p.name) !== normalize(area.street)) return false;
  if (direct ? municipality(p.state) !== city : municipality(p.city) !== city) return false;
  return !area.district || [p.district, p.county, direct ? p.city : undefined].some((value) => normalize(value) === normalize(area.district));
}

const ambiguous = () => new StreetError("无法唯一定位或路段范围过大，未下载。请补充省州、区县，或由作者在地图资源中框选。");
function select(area: Area, results: unknown[]) {
  const found = results.flatMap((value) => {
    const item = feature.safeParse(value);
    return item.success && matches(area, item.data.properties) ? [item.data] : [];
  });
  if (!found.length) throw new StreetError("未核实到对应城市或街道，未下载。请核对国家代码和当地正式地名，不要改用猜测坐标。");
  const [lon, lat] = found[0].geometry.coordinates;
  const kmX = 111.32 * Math.cos(lat * Math.PI / 180);
  let west = lon, east = lon, south = lat, north = lat;
  const states = new Set<string>();
  const districts = new Set<string>();
  for (const { properties: p, geometry: { coordinates: [x, y] } } of found) {
    if (p.state) states.add(normalize(p.state));
    // 近邻区县也可能各有同名路，不能只凭路段相距不到 4 公里就合并。
    if (area.street && !area.district) {
      const direct = area.countryCode === "CN" && directCities.has(municipality(area.city));
      const district = direct ? p.city ?? p.district : p.district ?? p.county;
      if (district) districts.add(normalize(district));
      if (districts.size > 1) throw ambiguous();
    }
    // Photon 的 extent 顺序是西、北、东、南；城市只取中心，不对行政区作整域下载。
    const [w, n, e, s] = (area.street && p.extent) || [x, y, x, y];
    west = Math.min(west, x, w); east = Math.max(east, x, e);
    south = Math.min(south, y, s); north = Math.max(north, y, n);
    if (w > e || s > n || states.size > 1 || Math.hypot((east - west) * kmX, (north - south) * 111.32) > 4) throw ambiguous();
  }
  const pad = area.street ? 0.85 : 4;
  const bounds = [west - pad / kmX, south - pad / 111.32, east + pad / kmX, north + pad / 111.32]
    .map((value) => Number(value.toFixed(6))) as StreetBounds;
  const name = [area.countryCode, area.city, area.district, area.street ?? "市中心"].filter(Boolean).join(" · ");
  const region = streetRegion.safeParse({ name, bounds, maxZoom: 15 });
  if (!region.success) throw ambiguous();
  return { region: region.data, osm: found.map(({ properties: p }) => `${p.osm_type}${p.osm_id}`) };
}

export async function resolveStreetArea(input: unknown) {
  const parsed = areaSchema.safeParse(input);
  if (!parsed.success) throw new StreetError("请仅传两位国家代码、城市及可选的正式路名和行政区，不传住址、坐标或正文。");
  const area = parsed.data;
  const url = new URL("https://photon.komoot.io/api/");
  url.searchParams.set("q", [area.state, area.city, area.street].filter(Boolean).join(" "));
  url.searchParams.set("lang", "default");
  url.searchParams.set("limit", "30");
  if (area.street) url.searchParams.set("layer", "street");
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000), headers: { "User-Agent": "NovelFork (offline map lookup)" } });
  if (!response.ok) throw new StreetError("Photon 地名服务暂不可用，未下载，请稍后重试。");
  const data = await response.json() as { features?: unknown[] };
  return select(area, Array.isArray(data?.features) ? data.features.slice(0, 30) : []);
}

function covers(existing: StreetRegion | undefined, [w, s, e, n]: StreetBounds) {
  if (!existing) return true;
  const [west, south, east, north] = existing.bounds;
  return existing.maxZoom === 15 && west <= w && south <= s && east >= e && north >= n;
}

/** 只有宿主确认的单次工具写入能联网，不提供 URL、文件路径、整包或删除操作。 */
export async function downloadStreetArea(bookRoot: string, input: unknown) {
  const library = streetLibraryFor(bookRoot);
  const status = await library.status();
  if (status.job) throw new StreetError("本书已有地图任务，请先用 street_packs 查看进度或在地图资源处理。");
  const { region, osm } = await resolveStreetArea(input);
  const installed = status.installed.find((item) => !item.invalid && covers(item.region, region.bounds));
  if (installed) return { id: installed.id, region, osm, installed: true };
  const { latest } = await library.act({ action: "check" });
  if (!latest) throw new StreetError("没有可校验的版本，未下载。");
  await library.act({ action: "install", key: latest.key, region }, 128 * 1024 ** 2);
  return { id: regionId(region), region, osm, installed: false };
}
