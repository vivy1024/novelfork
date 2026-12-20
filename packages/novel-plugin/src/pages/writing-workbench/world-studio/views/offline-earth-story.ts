import { projectEarthPosition, type LonLat } from "../../../../engine/world-map/geo-registration";
import type { MapNode, WorldMapDocument, WorldProjectionResult } from "../world-map-client-types";

/** 与原画布共用控制器传来的章节切片（包含作者未保存的改动和剧情封锁），不从全书再找一遍路线。 */
export function earthStory(doc: WorldMapDocument, map: MapNode, projection: WorldProjectionResult | null) {
  const locations = doc.locations.flatMap(({ id, name, placement }) => placement?.mapId === map.id
    ? [{ id, name, point: projectEarthPosition(map, placement.pos) }] : []);
  const byId = new Map(locations.map((loc) => [loc.id, loc]));
  const routes = projection ? doc.edges.flatMap((edge) => {
    const from = byId.get(edge.fromLocationId);
    const to = byId.get(edge.toLocationId);
    if (!from || !to) return [];
    return [{ edge, from, to, blocked: edge.terrain === "blocked" }];
  }) : [];
  const pins = locations.flatMap(({ id, point, name }) => point ? [{
    type: "Feature" as const,
    properties: { id, name },
    geometry: { type: "Point" as const, coordinates: point },
  }] : []);
  const lines = routes.flatMap(({ from, to, blocked }) => {
    if (!from.point || !to.point) return [];
    // 沿短边跨日界线，交给 GeoJSON 切片在 ±180° 接续，不能画成横穿全球的长线。
    const delta = to.point[0] - from.point[0];
    const end: LonLat = [to.point[0] + (delta > 180 ? -360 : delta < -180 ? 360 : 0), to.point[1]];
    return [{
      type: "Feature" as const,
      properties: { blocked },
      geometry: { type: "LineString" as const, coordinates: [from.point, end] },
    }];
  });
  return {
    locations, routes,
    data: { type: "FeatureCollection" as const, features: [...lines, ...pins] },
  };
}
