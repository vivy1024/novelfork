/**
 * 地球多级缩放 XYZ（Web Mercator）瓦片 → 等距圆柱（Equirectangular）条带重投影纯数学模块（Slice 1D）。
 *
 * 为什么不能直接叠标准 XYZ 瓦片：
 * - NovelFork 世界地图采用等距圆柱投影（x = (lng+180)/360*W, y = (90-lat)/180*H），
 *   与 Haversine 球面测距和 Natural Earth 矢量严格同源；
 * - 标准在线瓦片（XYZ）采用 Web Mercator（EPSG:3857），纬度方向呈非线性拉伸；
 * - 将每张 256×256 墨卡托瓦片按 y 轴切分为 N 条水平条带（默认 16 条），
 *   每条的源 y 区间经反墨卡托映射为精确纬度，再投影到等距圆柱目标 y 区间，误差 < 0.5 屏幕像素。
 */

import { geoToCanvas, geoToFrame, type GeoBoundsBox } from "../../../engine/world-map/earth-data";

export interface TileCoord {
  readonly z: number;
  readonly x: number;
  readonly y: number;
}

export interface TileReprojectStrip {
  /** 源瓦片内裁剪区域（单位：瓦片像素，256×256） */
  readonly sy: number;
  readonly sh: number;
  /** 目标等距圆柱世界画布内的绘制矩形（单位：世界像素） */
  readonly dx: number;
  readonly dy: number;
  readonly dw: number;
  readonly dh: number;
}

const MAX_MERCATOR_LAT = 85.05112878;

export function tileXToLng(x: number, z: number): number {
  const n = 2 ** z;
  return (x / n) * 360 - 180;
}

export function tileYToLat(y: number, z: number): number {
  const n = 2 ** z;
  const rad = Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n)));
  return (rad * 180) / Math.PI;
}

export function lngToTileX(lng: number, z: number): number {
  const n = 2 ** z;
  return Math.floor(((lng + 180) / 360) * n);
}

export function latToTileY(lat: number, z: number): number {
  const clamped = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
  const rad = (clamped * Math.PI) / 180;
  const n = 2 ** z;
  const y = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n;
  return Math.max(0, Math.min(n - 1, Math.floor(y)));
}

/**
 * 根据世界画布宽度与当前缩放倍率推导最合适的瓦片层级 z。
 */
export function tileZoomForViewport(worldWidth: number, zoom: number, maxZoom: number): number {
  const effectivePixels = Math.max(256, worldWidth * Math.max(0.05, zoom));
  const z = Math.round(Math.log2(effectivePixels / 256));
  return Math.max(0, Math.min(maxZoom, z));
}

/**
 * 计算给定地理视野（支持跨 ±180° 经线，west > east）在缩放层级 z 下需要加载的全部瓦片坐标。
 */
export function visibleTiles(viewGeoBounds: GeoBoundsBox, z: number): readonly TileCoord[] {
  const n = 2 ** z;
  const yMin = latToTileY(viewGeoBounds.north, z);
  const yMax = latToTileY(viewGeoBounds.south, z);

  const xRanges: Array<readonly [number, number]> = [];
  if (viewGeoBounds.west <= viewGeoBounds.east) {
    const x0 = Math.max(0, Math.min(n - 1, lngToTileX(viewGeoBounds.west, z)));
    const x1 = Math.max(0, Math.min(n - 1, lngToTileX(viewGeoBounds.east - 1e-9, z)));
    xRanges.push([x0, Math.max(x0, x1)]);
  } else {
    // 跨越 180° 国际日期变更线：拆成 [west, 180] 与 [-180, east] 两段
    const xRightStart = Math.max(0, Math.min(n - 1, lngToTileX(viewGeoBounds.west, z)));
    xRanges.push([xRightStart, n - 1]);
    const xLeftEnd = Math.max(0, Math.min(n - 1, lngToTileX(viewGeoBounds.east - 1e-9, z)));
    xRanges.push([0, xLeftEnd]);
  }

  const tiles: TileCoord[] = [];
  const seen = new Set<string>();
  for (let y = yMin; y <= yMax; y += 1) {
    for (const [xStart, xEnd] of xRanges) {
      for (let x = xStart; x <= xEnd; x += 1) {
        const key = `${z}/${x}/${y}`;
        if (seen.has(key)) continue;
        seen.add(key);
        tiles.push({ z, x, y });
      }
    }
  }
  return tiles;
}

/**
 * 将单张 Web Mercator 瓦片切分成 stripCount 条水平条带，精确映射到等距圆柱帧（整球或 geoBounds 子图）。
 */
export function mercatorTileToEquirectStrips(
  tile: TileCoord,
  frame: { readonly width: number; readonly height: number; readonly geoBounds?: GeoBoundsBox },
  stripCount = 16,
  tileSize = 256,
): readonly TileReprojectStrip[] {
  const count = Math.max(1, Math.trunc(stripCount));
  const lngW = tileXToLng(tile.x, tile.z);
  const lngE = tileXToLng(tile.x + 1, tile.z);

  const project = (lat: number, lng: number) =>
    frame.geoBounds
      ? geoToFrame({ lat, lng }, frame.geoBounds, frame)
      : geoToCanvas({ lat, lng }, frame.width, frame.height);

  const left = project(0, lngW).x;
  const right = project(0, lngE).x;
  const dw = right - left;

  const strips: TileReprojectStrip[] = [];
  const sh = tileSize / count;
  for (let i = 0; i < count; i += 1) {
    const fracTop = i / count;
    const fracBottom = (i + 1) / count;
    const latTop = tileYToLat(tile.y + fracTop, tile.z);
    const latBottom = tileYToLat(tile.y + fracBottom, tile.z);
    const dyTop = project(latTop, lngW).y;
    const dyBottom = project(latBottom, lngW).y;
    strips.push({
      sy: fracTop * tileSize,
      sh,
      dx: left,
      dy: dyTop,
      dw,
      dh: dyBottom - dyTop,
    });
  }
  return strips;
}

export function buildTileUrl(template: string, tile: TileCoord): string {
  return template
    .replaceAll("{z}", String(tile.z))
    .replaceAll("{x}", String(tile.x))
    .replaceAll("{y}", String(tile.y));
}
