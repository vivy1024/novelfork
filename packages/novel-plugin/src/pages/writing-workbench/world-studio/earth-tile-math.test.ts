import { describe, expect, it } from "vitest";

import { frameToGeo, geoToCanvas, geoToFrame } from "../../../engine/world-map/earth-data";
import {
  buildTileUrl,
  mercatorTileToEquirectStrips,
  tileXToLng,
  tileYToLat,
  tileZoomForViewport,
  visibleTiles,
} from "./earth-tile-math";

describe("earth-tile-math (Slice 1D)", () => {
  it("z0 / z5 / z12 条带拼接后 y 方向单调、无缝且无重叠", () => {
    const frame = { width: 2000, height: 1000 };
    for (const [z, x, y] of [
      [0, 0, 0],
      [5, 25, 12],
      [12, 3280, 1590],
    ] as const) {
      const strips = mercatorTileToEquirectStrips({ z, x, y }, frame, 16);
      expect(strips).toHaveLength(16);
      for (let i = 0; i < strips.length; i += 1) {
        const s = strips[i]!;
        expect(s.dh).toBeGreaterThan(0);
        expect(s.dw).toBeGreaterThan(0);
        if (i > 0) {
          const prev = strips[i - 1]!;
          expect(Math.abs(prev.dy + prev.dh - s.dy)).toBeLessThan(1e-9);
        }
      }
    }
  });

  it("在 1000 个随机采样点上，条带重投影与 geoToCanvas 误差小于 0.5 像素", () => {
    const frame = { width: 2000, height: 1000 };
    const z = 5;
    let maxErr = 0;
    // 确定性 LCG 伪随机，保证测试稳定可复现
    let seed = 1337;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0xffffffff;
    };
    for (let i = 0; i < 1000; i += 1) {
      const tx = Math.floor(nextRand() * 2 ** z);
      const ty = Math.floor(nextRand() * 2 ** z);
      const fracX = nextRand();
      const fracY = nextRand();
      const lng = tileXToLng(tx + fracX, z);
      const lat = tileYToLat(ty + fracY, z);
      const exact = geoToCanvas({ lat, lng }, frame.width, frame.height);

      const strips = mercatorTileToEquirectStrips({ z, x: tx, y: ty }, frame, 16);
      const stripIdx = Math.min(15, Math.floor(fracY * 16));
      const strip = strips[stripIdx]!;
      const localFracY = fracY * 16 - stripIdx;
      const approxX = strip.dx + fracX * strip.dw;
      const approxY = strip.dy + localFracY * strip.dh;
      const err = Math.hypot(approxX - exact.x, approxY - exact.y);
      if (err > maxErr) maxErr = err;
    }
    expect(maxErr).toBeLessThan(0.5);
  });

  it("视口跨越 180° 经线时正确拆分东西两段瓦片列表", () => {
    const tiles = visibleTiles({ west: 170, south: -10, east: -170, north: 10 }, 3);
    const xs = [...new Set(tiles.map((t) => t.x))].sort((a, b) => a - b);
    expect(xs).toContain(0);
    expect(xs).toContain(7);
  });

  it("geoToFrame 与 frameToGeo 严格互逆，且 tileZoomForViewport/buildTileUrl 正常", () => {
    const bounds = { west: 73, south: 18, east: 135, north: 54 };
    const frame = { width: 1000, height: 700 };
    const pt = { lat: 39.9042, lng: 116.4074 };
    const xy = geoToFrame(pt, bounds, frame);
    const back = frameToGeo(xy, bounds, frame);
    expect(Math.abs(back.lat - pt.lat)).toBeLessThan(1e-6);
    expect(Math.abs(back.lng - pt.lng)).toBeLessThan(1e-6);
    expect(tileZoomForViewport(2000, 1, 12)).toBeGreaterThanOrEqual(2);
    expect(buildTileUrl("https://tiles.test/{z}/{x}/{y}.png", { z: 4, x: 12, y: 6 })).toBe("https://tiles.test/4/12/6.png");
  });
});
