import { estimateTextWidth, isLabelInLodRange, placeTerrainLabels, regionArcGeometry, TERRAIN_LABEL_LOD } from "../../../../engine/world-map/terrain/labels";
import type { Pos2D, WorldAtlasDocument } from "../world-map-client-types";

export interface AtlasRegionLabel extends Pos2D {
  readonly id: string;
  readonly text: string;
  readonly spanU: number;
}

type Regions = WorldAtlasDocument["regions"];

/** 区域没有地图归属。只用本图可见成员定锚；不能借全书 bounds 揭示未探索区域的范围。 */
export function collectRegionLabels(
  locations: readonly (Pos2D & { readonly regionId?: string })[], regions: Regions, disclosed?: Regions,
): AtlasRegionLabel[] {
  const names = disclosed && new Map(disclosed.map(r => [r.id, r.name]));
  const groups = new Map<string, { count: number; sumU: number; sumV: number; minU: number; maxU: number }>();
  for (const { u, v, regionId } of locations) {
    if (!regionId) continue;
    const g = groups.get(regionId) ?? { count: 0, sumU: 0, sumV: 0, minU: u, maxU: u };
    g.count++; g.sumU += u; g.sumV += v;
    g.minU = Math.min(g.minU, u); g.maxU = Math.max(g.maxU, u);
    groups.set(regionId, g);
  }
  return regions.flatMap(r => {
    const g = groups.get(r.id), text = names ? names.get(r.id) : r.name;
    return g && text ? [{ id: `region:${r.id}`, text, u: g.sumU / g.count, v: g.sumV / g.count, spanU: g.maxU - g.minU }] : [];
  });
}

export interface AtlasArcGlyph { readonly char: string; readonly x: number; readonly y: number; readonly angle: number }
export interface AtlasRegionRun {
  readonly id: string;
  readonly glyphs: readonly AtlasArcGlyph[];
  readonly fontSize: number;
  readonly bounds: { left: number; right: number; top: number; bottom: number };
}

/** 沿旧 SVG 圆弧等弧长排字，旋转沿切线。布局与相机平移无关，舞台可按缩放缓存。 */
export function layoutRegionArcs(labels: readonly AtlasRegionLabel[], width: number, height: number, zoom: number): AtlasRegionRun[] {
  if (!labels.length || !isLabelInLodRange(TERRAIN_LABEL_LOD.region, zoom)) return [];
  const placed = placeTerrainLabels(labels.map(l => ({
    id: l.id, text: l.text, tier: "region", x: l.u * width, y: l.v * height,
    spanPx: Math.max(140, l.spanU * width + 120),
  })), { width, height, zoom });
  const fontSize = 24 / Math.sqrt(zoom);
  return placed.filter(l => l.visible).map(l => {
    const { radius, sagitta } = regionArcGeometry(l.width);
    const arcLength = 2 * radius * Math.asin(l.width / (2 * radius));
    const chars = Array.from(l.text);
    const advances = chars.map(char => estimateTextWidth(char, fontSize, 0.5));
    const length = advances.reduce((a, b) => a + b, 0);
    // 长名称或远景下收紧字距和字号，让全名始终留在弧内。
    const fit = Math.min(1, arcLength / length);
    let cursor = -length * fit / 2;
    const glyphs = chars.map((char, i) => {
      const advance = advances[i]! * fit;
      const angle = (cursor + advance / 2) / radius;
      cursor += advance;
      return { char, x: l.x + radius * Math.sin(angle), y: l.y - sagitta / 2 + radius * (1 - Math.cos(angle)), angle };
    });
    const size = fontSize * fit;
    return { id: l.id, glyphs, fontSize: size, bounds: {
      left: l.x - l.width / 2 - size, right: l.x + l.width / 2 + size,
      top: l.y - sagitta / 2 - size, bottom: l.y + sagitta / 2 + size,
    } };
  });
}
