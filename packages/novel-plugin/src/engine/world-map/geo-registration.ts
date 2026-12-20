import { z } from "zod";
import type { MapNode, Pos, Pos2D } from "./types.js";

/** Web 墨卡托可显示的最北、最南纬度；极区不能截到边缘冒充真实位置。 */
export const MERCATOR_LIMIT = Math.atan(Math.sinh(Math.PI)) * 180 / Math.PI;
const longitude = z.number().min(-180, "经度不能小于 −180°。").max(180, "经度不能大于 180°。");
const latitude = z.number().min(-MERCATOR_LIMIT, "南界超出墨卡托范围，请使用 −85.051128° 以北的纬度。")
  .max(MERCATOR_LIMIT, "北界超出墨卡托范围，请使用 85.051128° 以南的纬度。");

/** 北向 2D 画幅的四边；东界小于西界表示向东跨过日界线。数据源仅为版本标识，不能当 URL 使用。 */
export const GeoRegistrationSchema = z.object({
  crs: z.literal("WGS84"),
  projection: z.literal("web-mercator"),
  source: z.string().max(120).regex(/^[a-z0-9-]+@[a-z0-9.-]+$/),
  west: longitude,
  south: latitude,
  east: longitude,
  north: latitude,
}).strict().refine((r) => r.north > r.south, { path: ["north"], message: "北界纬度须大于南界纬度。" })
  .refine((r) => r.west !== r.east && !(r.west === 180 && r.east === -180), {
    path: ["east"], message: "东西界不能重合。全球范围请从 −180° 填到 180°。",
  });
export type GeoRegistration = z.infer<typeof GeoRegistrationSchema>;
export type LonLat = [longitude: number, latitude: number];

export function futureEarthNotice(year: number) {
  return `地球背景：${year} 年。现代街道与建筑只供定位，不代表该年仍然存在或可通行；以本章已知的作品设定为准。`;
}

/** 不依赖渲染器的球面墨卡托纵轴（向北为正，以地球半径为单位）。 */
function mercatorY(lat: number): number {
  return Math.asinh(Math.tan(lat * Math.PI / 180));
}

function eastUnwrapped(r: GeoRegistration): number {
  return r.east < r.west ? r.east + 360 : r.east;
}

/** 仅投影已有落点；星图没有地理意义，不读取旧 geo / legacyGeo，也不写第二份地点坐标。 */
export function projectEarthPosition(map: Pick<MapNode, "frame" | "geoRegistration">, pos: Pos): LonLat | null {
  if (map.frame.kind === "planet" && "lon" in pos) {
    return Math.abs(pos.lon) <= 180 && Math.abs(pos.lat) <= 85 ? [pos.lon, pos.lat] : null;
  }
  const r = map.geoRegistration;
  if (map.frame.kind !== "2d" || !map.frame.northUp || !r || !("u" in pos)
    || !(pos.u >= 0 && pos.u <= 1 && pos.v >= 0 && pos.v <= 1)) return null;
  const x = r.west + pos.u * (eastUnwrapped(r) - r.west);
  const y = mercatorY(r.north) * (1 - pos.v) + mercatorY(r.south) * pos.v;
  // 边界使用原值，避免舍入误差将合法角点投到图外。
  const lon = pos.u === 1 ? r.east : x > 180 ? x - 360 : x;
  const lat = pos.v === 0 ? r.north : pos.v === 1 ? r.south : Math.atan(Math.sinh(y)) * 180 / Math.PI;
  return [lon, lat];
}

/** 只接受范围内的 WGS84 [经度, 纬度]，图外返回空，不把地点挤到图边。 */
export function earthToPlane(r: GeoRegistration, [lon, lat]: LonLat): Pos2D | null {
  if (!(Math.abs(lon) <= 180 && lat >= r.south && lat <= r.north)) return null;
  const x = lon < r.west ? lon + 360 : lon;
  if (x > eastUnwrapped(r)) return null;
  const north = mercatorY(r.north);
  return {
    u: (x - r.west) / (eastUnwrapped(r) - r.west),
    v: (north - mercatorY(lat)) / (north - mercatorY(r.south)),
  };
}
