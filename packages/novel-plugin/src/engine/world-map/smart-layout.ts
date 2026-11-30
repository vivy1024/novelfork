/**
 * 一键智能排图（Phase B）。
 *
 * 解决作者“面对空白地图不知从何下手”的冷启动痛点：
 * - 地球模式（或 ≥35% 地点命中内置地球城市库）：自动绑定真实经纬度 geo，按 Equirectangular
 *   精准落位，并用 Haversine 球面大圆距离自动生成邻近干线；
 * - 架空大陆模式：解析地点名/简介中的方位关键词（北境/南疆/东海/西漠/中州等），在程序化大陆的
 *   真实陆地高度上做黄金角防重叠排布，再用最小生成树（MST）补初版官道/海路/山路。
 * - 严守非破坏性原则：绝不删除已有地点，也不覆盖作者已手工拉好的路线。
 */

import { findEarthCityByName, geoToCanvas, haversineKm } from "./earth-data.js";
import {
  generateFantasyField,
  inferEdgeTerrainOnFantasy,
  sampleFantasyElevationAt,
  type FantasyTerrainField,
} from "./fantasy-terrain.js";
import {
  createDefaultWorldMapBasemap,
  type WorldLocationKind,
  type WorldLocationNode,
  type WorldMapDocument,
  type WorldRouteEdge,
} from "./types.js";

export interface SmartLayoutEntryInput {
  readonly id: string;
  readonly title: string;
  readonly category: string;
  readonly summary?: string;
}

export interface SmartLayoutResult {
  readonly map: WorldMapDocument;
  readonly summary: string;
  readonly matchedEarthCities: number;
  readonly addedLocations: number;
  readonly addedEdges: number;
}

interface QuadrantHint {
  readonly cx: number;
  readonly cy: number;
}

function inferDirectionQuadrant(text: string): QuadrantHint {
  const north = /北|霜|雪|寒|冰|玄冰|燕|幽|极北|漠北/u.test(text);
  const south = /南|岭|瘴|蛮|炎|火|粤|琼|闽|南海/u.test(text);
  const east = /东|海|瀛|蓬莱|江东|沪|齐|鲁|东海/u.test(text);
  const west = /西|漠|沙|昆仑|荒|蜀|藏|西域|极西/u.test(text);
  const center = /中州|中原|京|帝|皇|王都|天都|总坛|中心|圣城/u.test(text);

  if (center && !north && !south && !east && !west) return { cx: 0.5, cy: 0.5 };
  let cx = 0.5;
  let cy = 0.5;
  if (west && !east) cx = 0.27;
  else if (east && !west) cx = 0.74;
  if (north && !south) cy = 0.27;
  else if (south && !north) cy = 0.74;
  return { cx, cy };
}

function inferKindFromText(text: string): WorldLocationKind {
  if (/帝都|皇城|王都|京城|首都|都城/u.test(text)) return "capital";
  if (/宗|派|教|阁|宫|殿|院|盟|帮|门/u.test(text)) return "sect";
  if (/秘境|禁地|深渊|遗迹|古墓|魔窟|鬼域|洞天/u.test(text)) return "dungeon";
  if (/港|渡|岛|湾|海|码头/u.test(text)) return "port";
  if (/山|峰|谷|湖|河|林|原|漠|岭|关/u.test(text)) return "wilderness";
  return "city";
}

function findNearestLandPoint(
  field: FantasyTerrainField,
  targetNx: number,
  targetNy: number,
  occupied: readonly { readonly x: number; readonly y: number }[],
  worldWidth: number,
  worldHeight: number,
): { x: number; y: number } {
  const minDist = 85;
  const goldenAngle = 2.399963229728653;
  // 从目标方位向外螺旋搜索最近且不与已有节点重叠的陆地点
  for (let step = 0; step < 180; step += 1) {
    const radius = step === 0 ? 0 : 0.018 * Math.sqrt(step);
    const angle = step * goldenAngle;
    const nx = Math.max(0.08, Math.min(0.92, targetNx + Math.cos(angle) * radius));
    const ny = Math.max(0.10, Math.min(0.90, targetNy + Math.sin(angle) * radius * 0.85));
    const elev = sampleFantasyElevationAt(field, nx, ny);
    if (elev < field.seaLevel + 0.03) continue;
    const x = Math.round(nx * worldWidth);
    const y = Math.round(ny * worldHeight);
    if (occupied.every((pt) => Math.hypot(pt.x - x, pt.y - y) >= minDist)) {
      return { x, y };
    }
  }
  // 极端海域兜底：找全图最高点附近的空闲格
  let fallbackX = Math.round(targetNx * worldWidth);
  let fallbackY = Math.round(targetNy * worldHeight);
  let bestH = -1;
  for (let r = 2; r < field.rows - 2; r += 2) {
    for (let c = 2; c < field.cols - 2; c += 2) {
      const h = field.elevations[r * field.cols + c]!;
      if (h > bestH) {
        const x = Math.round(((c + 0.5) / field.cols) * worldWidth);
        const y = Math.round(((r + 0.5) / field.rows) * worldHeight);
        if (occupied.every((pt) => Math.hypot(pt.x - x, pt.y - y) >= 50)) {
          bestH = h;
          fallbackX = x;
          fallbackY = y;
        }
      }
    }
  }
  return { x: fallbackX, y: fallbackY };
}

function edgeExists(edges: readonly WorldRouteEdge[], a: string, b: string): boolean {
  return edges.some(
    (edge) =>
      (edge.fromLocationId === a && edge.toLocationId === b)
      || (edge.fromLocationId === b && edge.toLocationId === a),
  );
}

/**
 * 一键智能排图：保留现有地点与连线，对缺失经纬地点补入画布并按地球/架空模式重排与补全最小连通干线。
 */
export function generateSmartMapLayout(input: {
  readonly map: WorldMapDocument;
  readonly entries?: readonly SmartLayoutEntryInput[];
  readonly relayoutExisting?: boolean;
}): SmartLayoutResult {
  const basemap = input.map.basemap ?? createDefaultWorldMapBasemap();
  const worldWidth = basemap.worldWidth;
  const worldHeight = basemap.worldHeight;

  // 1. 先合并经纬里尚未入图的地点
  const existingLocations = [...input.map.locations];
  const linkedEntryIds = new Set(existingLocations.map((loc) => loc.jingweiEntryId).filter(Boolean));
  const existingNames = new Set(existingLocations.map((loc) => loc.name.trim()));
  let addedLocations = 0;

  for (const entry of input.entries ?? []) {
    if (entry.category !== "locations" && entry.category !== "worldbuilding") continue;
    if (linkedEntryIds.has(entry.id) || existingNames.has(entry.title.trim())) continue;
    const text = `${entry.title} ${entry.summary ?? ""}`;
    existingLocations.push({
      id: `loc-jw-${entry.id.slice(0, 48)}`,
      name: entry.title.trim(),
      kind: inferKindFromText(text),
      x: 0,
      y: 0,
      jingweiEntryId: entry.id,
      ...(entry.summary ? { summary: entry.summary.slice(0, 400) } : {}),
    });
    linkedEntryIds.add(entry.id);
    existingNames.add(entry.title.trim());
    addedLocations += 1;
  }

  // 2. 判定地球模式 vs 架空大陆模式
  let earthHits = 0;
  for (const loc of existingLocations) {
    if (loc.geo || findEarthCityByName(loc.name)) earthHits += 1;
  }
  const earthRatio = existingLocations.length > 0 ? earthHits / existingLocations.length : 0;
  const useEarth = basemap.mode === "earth" || (basemap.mode !== "custom-image" && earthRatio >= 0.35 && earthHits > 0);
  const nextBasemap = useEarth
    ? { ...basemap, mode: "earth" as const }
    : basemap.mode === "free"
      ? { ...basemap, mode: "fantasy" as const }
      : basemap;

  const fantasyField = nextBasemap.mode === "fantasy"
    ? generateFantasyField({
        seed: nextBasemap.fantasySeed,
        preset: nextBasemap.fantasyPreset,
        seaLevel: nextBasemap.seaLevel,
      })
    : undefined;

  const occupied: Array<{ x: number; y: number }> = [];
  let matchedEarthCities = 0;

  const laidOutLocations: WorldLocationNode[] = existingLocations.map((loc, index) => {
    const isNew = loc.x === 0 && loc.y === 0;
    const shouldMove = input.relayoutExisting === true || isNew;
    const cityMatch = useEarth ? findEarthCityByName(loc.name) : undefined;
    if (cityMatch) matchedEarthCities += 1;

    if (useEarth) {
      const geo = loc.geo ?? (cityMatch ? { lat: cityMatch.lat, lng: cityMatch.lng } : undefined);
      if (geo) {
        const pt = geoToCanvas(geo, worldWidth, worldHeight);
        const x = Math.round(pt.x);
        const y = Math.round(pt.y);
        occupied.push({ x, y });
        return {
          ...loc,
          geo,
          kind: isNew && cityMatch ? cityMatch.kind : loc.kind,
          x: shouldMove ? x : loc.x,
          y: shouldMove ? y : loc.y,
        };
      }
      if (!shouldMove) {
        occupied.push({ x: loc.x, y: loc.y });
        return loc;
      }
      // 未命中城市库时按方位错落排布在东亚/中原陆地视野内，保证足够间距不撞字
      const q = inferDirectionQuadrant(`${loc.name} ${loc.summary ?? ""}`);
      const baseCx = 0.77 + (q.cx - 0.5) * 0.14;
      const baseCy = 0.31 + (q.cy - 0.5) * 0.14;
      const goldenAngle = 2.399963229728653;
      let chosenX = Math.round(baseCx * worldWidth);
      let chosenY = Math.round(baseCy * worldHeight);
      for (let step = 0; step < 80; step += 1) {
        const radius = step === 0 ? 0 : 72 * Math.sqrt(step);
        const angle = step * goldenAngle + index * 0.4;
        const cx = Math.round(Math.max(worldWidth * 0.64, Math.min(worldWidth * 0.87, baseCx * worldWidth + Math.cos(angle) * radius * 1.25)));
        const cy = Math.round(Math.max(worldHeight * 0.23, Math.min(worldHeight * 0.45, baseCy * worldHeight + Math.sin(angle) * radius * 0.65)));
        if (occupied.every((pt) => Math.hypot(pt.x - cx, pt.y - cy) >= 112)) {
          chosenX = cx;
          chosenY = cy;
          break;
        }
      }
      occupied.push({ x: chosenX, y: chosenY });
      return { ...loc, x: chosenX, y: chosenY };
    }

    if (!shouldMove) {
      occupied.push({ x: loc.x, y: loc.y });
      return loc;
    }

    const q = inferDirectionQuadrant(`${loc.name} ${loc.summary ?? ""}`);
    if (fantasyField) {
      const pt = findNearestLandPoint(fantasyField, q.cx, q.cy, occupied, worldWidth, worldHeight);
      occupied.push(pt);
      return { ...loc, x: pt.x, y: pt.y };
    }
    const angle = index * 2.399963229728653;
    const radius = 140 + Math.sqrt(index + 1) * 95;
    const x = Math.round(worldWidth / 2 + Math.cos(angle) * radius);
    const y = Math.round(worldHeight / 2 + Math.sin(angle) * radius * 0.65);
    occupied.push({ x, y });
    return { ...loc, x, y };
  });

  // 3. 对顶层孤立地点补最小生成树（Prim）初版连通干线（绝不覆盖已有边）
  const topLevel = laidOutLocations.filter((loc) => !loc.parentLocationId);
  const nextEdges: WorldRouteEdge[] = [...input.map.edges];
  let addedEdges = 0;

  if (topLevel.length >= 2) {
    const connected = new Set<string>([topLevel[0]!.id]);
    // 把已有边相连的连通分量先纳入判断，只在跨分量缺失时补连
    const distanceBetween = (a: WorldLocationNode, b: WorldLocationNode): number => {
      if (useEarth && a.geo && b.geo) {
        return Math.max(1, Math.round(haversineKm(a.geo, b.geo)));
      }
      const px = Math.hypot(b.x - a.x, b.y - a.y);
      return Math.max(1, Math.round(px / Math.max(0.01, input.map.scale.pixelsPerUnit)));
    };

    while (connected.size < topLevel.length) {
      let bestFrom: WorldLocationNode | null = null;
      let bestTo: WorldLocationNode | null = null;
      let bestCost = Number.POSITIVE_INFINITY;
      for (const u of topLevel) {
        if (!connected.has(u.id)) continue;
        for (const v of topLevel) {
          if (connected.has(v.id)) continue;
          const cost = Math.hypot(v.x - u.x, v.y - u.y);
          if (cost < bestCost) {
            bestCost = cost;
            bestFrom = u;
            bestTo = v;
          }
        }
      }
      if (!bestFrom || !bestTo) break;
      connected.add(bestTo.id);
      if (!edgeExists(nextEdges, bestFrom.id, bestTo.id)) {
        const dist = distanceBetween(bestFrom, bestTo);
        const terrain = fantasyField
          ? inferEdgeTerrainOnFantasy(fantasyField, bestFrom, bestTo, worldWidth, worldHeight)
          : useEarth && dist >= 1800
            ? "air"
            : "road";
        nextEdges.push({
          id: `edge-auto-${addedEdges + 1}-${bestFrom.id.slice(0, 16)}-${bestTo.id.slice(0, 16)}`,
          fromLocationId: bestFrom.id,
          toLocationId: bestTo.id,
          bidirectional: true,
          distance: dist,
          ...(useEarth ? { distanceUnit: "km" as const } : {}),
          terrain,
        });
        addedEdges += 1;
      }
    }
  }

  const nextMap: WorldMapDocument = {
    ...input.map,
    basemap: nextBasemap,
    locations: laidOutLocations,
    edges: nextEdges,
  };

  const modeLabel = nextBasemap.mode === "earth" ? "真实地球" : nextBasemap.mode === "fantasy" ? "架空大陆" : "自定义";
  const summary = `已按「${modeLabel}」完成智能排图：${addedLocations > 0 ? `导入 ${addedLocations} 处经纬地点，` : ""}${matchedEarthCities > 0 ? `自动匹配 ${matchedEarthCities} 座真实城市坐标，` : ""}补建 ${addedEdges} 条主干路线。`;

  return {
    map: nextMap,
    summary,
    matchedEarthCities,
    addedLocations,
    addedEdges,
  };
}
