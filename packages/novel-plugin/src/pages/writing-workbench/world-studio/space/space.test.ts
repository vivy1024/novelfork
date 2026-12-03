import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import {
  cartesianToLatLon,
  computeSpaceDistance,
  createSeededRandom,
  fillProceduralPlanetPixels,
  formatVoyageEstimate,
  isLatLonInBounds,
  isPointFacingCamera,
  latLonToCartesian,
  lonDelta,
  sampleLatLonRect,
  sceneToSpace,
  spaceToScene,
} from "./space-math";
import { detectWebGLSupport } from "./webgl-support";
import { CAMERA_FLIGHT_MS, createCameraFlight, planCameraFlight } from "./camera-flight";
import { FallbackSpaceView, WEBGL_FALLBACK_MESSAGE, type SpacePlacementPayload } from "./FallbackSpaceView";
import type { MapNode, WorldAtlasDocument } from "../world-map-client-types";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function expectLatLonClose(actual: { lat: number; lon: number }, lat: number, lon: number, eps = 1e-5) {
  expect(Math.abs(actual.lat - lat)).toBeLessThan(eps);
  if (Math.abs(lat) < 89.999) expect(lonDelta(actual.lon, lon)).toBeLessThan(eps);
}

describe("space-math：经纬度 ↔ 球面坐标", () => {
  it("赤道与本初子午线落在 +x 轴，北极 +y、南极 -y", () => {
    const [x, y, z] = latLonToCartesian(0, 0);
    expect(x).toBeCloseTo(1, 10);
    expect(y).toBeCloseTo(0, 10);
    expect(z).toBeCloseTo(0, 10);
    expect(latLonToCartesian(90, 0)[1]).toBeCloseTo(1, 10);
    expect(latLonToCartesian(-90, 123)[1]).toBeCloseTo(-1, 10);
    expect(cartesianToLatLon(0, 2, 0).lat).toBeCloseTo(90, 10);
    expect(cartesianToLatLon(0, -2, 0).lat).toBeCloseTo(-90, 10);
  });

  it("赤道、负经度与 ±180° 经线往返无损", () => {
    for (const [lat, lon] of [[0, 0], [0, 90], [0, -90], [12.5, -73.25], [-33.9, 151.2], [40, 180], [-40, -180], [85, -179.999]] as const) {
      const [x, y, z] = latLonToCartesian(lat, lon, 3.7);
      expectLatLonClose(cartesianToLatLon(x, y, z), lat, lon);
    }
  });

  it("随机点往返误差 < 1e-5", () => {
    const rand = createSeededRandom(42);
    for (let i = 0; i < 500; i += 1) {
      const lat = rand() * 178 - 89;
      const lon = rand() * 360 - 180;
      const [x, y, z] = latLonToCartesian(lat, lon, 0.5 + rand() * 5);
      expectLatLonClose(cartesianToLatLon(x, y, z), lat, lon);
    }
  });

  it("背面判定与经纬框采样", () => {
    expect(isPointFacingCamera([1, 0, 0], [3, 0, 0])).toBe(true);
    expect(isPointFacingCamera([-1, 0, 0], [3, 0, 0])).toBe(false);
    const pts = sampleLatLonRect({ minLat: 10, maxLat: 20, minLon: 170, maxLon: -170 }, 1, 8);
    expect(pts.length).toBe(33);
    expect(pts[0]).toEqual(pts[pts.length - 1]);
    for (const [x, y, z] of pts) expect(Math.hypot(x, y, z)).toBeCloseTo(1, 10);
    expect(isLatLonInBounds(15, 179, { minLat: 10, maxLat: 20, minLon: 170, maxLon: -170 })).toBe(true);
    expect(isLatLonInBounds(15, 0, { minLat: 10, maxLat: 20, minLon: 170, maxLon: -170 })).toBe(false);
  });

  it("星图距离、场景坐标互转与航程文案", () => {
    expect(computeSpaceDistance({ x: 0, y: 0, z: 0 }, { x: 3, y: 4, z: 12 }, "AU")).toEqual({ distance: 13, unit: "AU" });
    expect(sceneToSpace(spaceToScene({ x: 1.5, y: -2, z: 3 }))).toEqual({ x: 1.5, y: -2, z: 3 });
    expect(formatVoyageEstimate(3.2, "AU", { speedPerDay: 3.2 / 45 })).toBe("3.2 AU · 巡航约 45 天");
    expect(formatVoyageEstimate(3.2, "AU")).toBe("3.2 AU");
  });

  it("程序化星球同种子确定性输出", () => {
    const a = new Uint8ClampedArray(32 * 16 * 4);
    const b = new Uint8ClampedArray(32 * 16 * 4);
    fillProceduralPlanetPixels(a, 32, 16, 7);
    fillProceduralPlanetPixels(b, 32, 16, 7);
    expect(Array.from(a)).toEqual(Array.from(b));
    expect(a[3]).toBe(255);
  });
});

describe("webgl-support", () => {
  it("jsdom 环境安全返回不支持", () => {
    const result = detectWebGLSupport();
    expect(result.supported).toBe(false);
    expect(result.version).toBeNull();
    expect(result.reason).toBeTruthy();
  });
});

describe("camera-flight", () => {
  it("星图 → 星球 800ms", () => {
    const plan = planCameraFlight({ from: "star-map-3d", to: "planet-3d" });
    expect(plan.totalMs).toBe(800);
    expect(plan.cameraFlight).toBe(true);
    expect(plan.segments.map((s) => [s.phase, s.durationMs])).toEqual([["flying", 800]]);
  });

  it("星球 → 2D 600 + 180ms，整条链 ≤ 1600ms", () => {
    const plan = planCameraFlight({ from: "planet-3d", to: "2d" });
    expect(plan.segments.map((s) => [s.phase, s.durationMs])).toEqual([["flying", 600], ["fading", 180]]);
    const chain = planCameraFlight({ from: "star-map-3d", to: "2d" });
    expect(chain.totalMs).toBe(1580);
    expect(chain.totalMs).toBeLessThanOrEqual(CAMERA_FLIGHT_MS.chainBudget);
  });

  it("返回上一层 × 0.8 且段序反转", () => {
    const back = planCameraFlight({ from: "2d", to: "planet-3d" });
    expect(back.direction).toBe("back");
    expect(back.segments.map((s) => [s.phase, s.durationMs])).toEqual([["fading", 144], ["flying", 480]]);
    expect(planCameraFlight({ from: "planet-3d", to: "star-map-3d" }).totalMs).toBe(640);
  });

  it("减少动效：统一 160ms 淡入淡出，无相机飞行", () => {
    for (const [from, to] of [["star-map-3d", "planet-3d"], ["planet-3d", "2d"], ["2d", "star-map-3d"]] as const) {
      const plan = planCameraFlight({ from, to, reduced: true });
      expect(plan.totalMs).toBe(160);
      expect(plan.cameraFlight).toBe(false);
      expect(plan.segments).toHaveLength(1);
      expect(plan.segments[0]!.phase).toBe("fading");
    }
  });

  it("状态机按时推进；skip() 立即完成且回调只触发一次", () => {
    vi.useFakeTimers();
    const phases: string[] = [];
    const onDone = vi.fn();
    const flight = createCameraFlight(planCameraFlight({ from: "planet-3d", to: "2d" }), {
      onPhaseChange: (s) => phases.push(s.phase),
      onDone,
    });
    flight.start();
    expect(flight.getState().phase).toBe("flying");
    vi.advanceTimersByTime(600);
    expect(flight.getState().phase).toBe("fading");
    vi.advanceTimersByTime(180);
    expect(flight.getState().phase).toBe("done");
    expect(onDone).toHaveBeenCalledWith({ skipped: false });
    expect(phases).toEqual(["flying", "fading", "done"]);

    const onDone2 = vi.fn();
    const skipped = createCameraFlight(planCameraFlight({ from: "star-map-3d", to: "2d" }), { onDone: onDone2 });
    skipped.start();
    vi.advanceTimersByTime(100);
    skipped.skip();
    expect(skipped.getState().phase).toBe("done");
    expect(skipped.getState().skipped).toBe(true);
    expect(onDone2).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5000);
    skipped.skip();
    expect(onDone2).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// FallbackSpaceView
// ---------------------------------------------------------------------------

const starMap: MapNode = {
  id: "map-stars",
  name: "天枢星域",
  scaleTier: "star-system",
  kind: "star-map-3d",
  frame: { kind: "space", unit: "AU", extent: 40 },
  versions: [],
};
const planetMap: MapNode = {
  id: "map-planet",
  name: "苍梧星",
  parentMapId: "map-stars",
  representsLocationId: "loc-cangwu",
  scaleTier: "planet",
  kind: "planet-3d",
  frame: { kind: "planet", radiusKm: 6371, textureKind: "procedural", textureSeed: 9 },
  versions: [],
};
const regionMap: MapNode = {
  id: "map-region",
  name: "东洲",
  parentMapId: "map-planet",
  scaleTier: "continent",
  kind: "sketch-2d",
  frame: { kind: "2d", aspect: 2, northUp: true },
  anchorExtent: { shape: "latlon-box", west: 100, south: 10, east: 140, north: 40 },
  versions: [],
};

function makeDoc(): WorldAtlasDocument {
  return {
    schemaVersion: 2,
    rootMapId: "map-stars",
    scale: { unit: "AU", pixelsPerUnit: 1, travelSpeeds: { walk: 4, ride: 15, flight: 120, boat: 8 } },
    maps: [starMap, planetMap, regionMap],
    archivedMaps: [],
    regions: [],
    locations: [
      { id: "loc-cangwu", name: "苍梧星", kind: "landmark", placement: { mapId: "map-stars", pos: { x: 3, y: 4, z: 0 } } },
      { id: "loc-port", name: "北辰港", kind: "port", placement: { mapId: "map-stars", pos: { x: -6, y: 1, z: 1 } } },
      { id: "loc-city", name: "青州城", kind: "city", placement: { mapId: "map-planet", pos: { lat: 30, lon: 120 } } },
      { id: "loc-tray", name: "未落点", kind: "custom" },
    ],
    edges: [
      { id: "edge-jump", fromLocationId: "loc-cangwu", toLocationId: "loc-port", distance: 9, terrain: "jump", bidirectional: true, travelHoursByMode: { ship: 48 } },
    ],
    factions: [],
    zones: [],
    characterPins: [],
    voyages: [],
    stages: [],
    annotations: {},
  };
}

function renderFallback(mode: "star-map-3d" | "planet-3d", overrides: Partial<Parameters<typeof FallbackSpaceView>[0]> = {}) {
  const onPlaceLocation = vi.fn<(id: string, payload: SpacePlacementPayload) => void>();
  const onDrillIntoMap = vi.fn();
  const onSelectionChange = vi.fn();
  const doc = makeDoc();
  render(
    createElement(
      "div",
      { style: { width: 800, height: 600 } },
      createElement(FallbackSpaceView, {
        mode,
        doc,
        currentMap: mode === "star-map-3d" ? starMap : planetMap,
        projection: null,
        perspectiveMode: "author",
        selection: null,
        onSelectionChange,
        onPlaceLocation,
        onDrillIntoMap,
        ...overrides,
      }),
    ),
  );
  return { onPlaceLocation, onDrillIntoMap, onSelectionChange };
}

describe("FallbackSpaceView", () => {
  it("常驻内联提示文案", () => {
    renderFallback("star-map-3d");
    const banner = screen.getByTestId("webgl-fallback-banner");
    expect(banner.textContent).toBe("这台电脑的显卡暂不支持 3D，先用平面视图显示；数据不受影响。");
    expect(WEBGL_FALLBACK_MESSAGE).toBe("这台电脑的显卡暂不支持 3D，先用平面视图显示；数据不受影响。");
  });

  it("星图模式：显示天体标记与跃迁虚线，双击有子图的天体钻入，点击空白按 xyz + 单位落点", () => {
    const { onDrillIntoMap, onPlaceLocation, onSelectionChange } = renderFallback("star-map-3d", { placementLocationId: "loc-tray" });
    expect(screen.getByTestId("fallback-body-loc-cangwu").textContent).toContain("苍梧星");
    expect(screen.getByTestId("fallback-body-loc-port").textContent).toContain("北辰港");
    expect(screen.getByTestId("fallback-route-edge-jump").getAttribute("data-jump")).toBe("1");
    expect(screen.getByTestId("fallback-route-edge-jump").getAttribute("stroke-dasharray")).toBeTruthy();

    fireEvent.click(screen.getByTestId("fallback-body-loc-port"));
    expect(onSelectionChange).toHaveBeenCalledWith({ kind: "location", id: "loc-port" });

    fireEvent.doubleClick(screen.getByTestId("fallback-body-loc-cangwu"));
    expect(onDrillIntoMap).toHaveBeenCalledWith("map-planet");

    fireEvent.click(screen.getByTestId("fallback-star-map"));
    expect(onPlaceLocation).toHaveBeenCalledTimes(1);
    const [id, payload] = onPlaceLocation.mock.calls[0]!;
    expect(id).toBe("loc-tray");
    expect(payload.kind).toBe("space");
    if (payload.kind === "space") {
      expect(payload.unit).toBe("AU");
      expect(Object.keys(payload.pos).sort()).toEqual(["x", "y", "z"]);
    }
  });

  it("星图模式：选中天体显示 1 / 5 / 10 距离环", () => {
    renderFallback("star-map-3d", { selection: { kind: "location", id: "loc-cangwu" } });
    for (const r of [1, 5, 10]) expect(screen.getByTestId(`fallback-distance-ring-${r}`)).toBeTruthy();
  });

  it("星球模式：显示经纬标记与子图经纬框，双击框钻入，点击按经纬落点", () => {
    const { onDrillIntoMap, onPlaceLocation } = renderFallback("planet-3d", { placementLocationId: "loc-tray" });
    expect(screen.getByTestId("fallback-planet-marker-loc-city").textContent).toContain("青州城");
    const frame = screen.getByTestId("fallback-planet-frame-map-region");
    expect(frame.textContent).toContain("东洲");
    fireEvent.doubleClick(frame);
    expect(onDrillIntoMap).toHaveBeenCalledWith("map-region");

    const svg = screen.getByRole("img", { name: /星球等距圆柱/ });
    fireEvent.click(svg);
    expect(onPlaceLocation).toHaveBeenCalledTimes(1);
    const [, payload] = onPlaceLocation.mock.calls[0]!;
    expect(payload.kind).toBe("planet");
    if (payload.kind === "planet") {
      expect(Object.keys(payload.pos).sort()).toEqual(["lat", "lon"]);
      expect(Math.abs(payload.pos.lat)).toBeLessThanOrEqual(85);
    }
  });
});

// ---------------------------------------------------------------------------
// 源码合规静态扫描
// ---------------------------------------------------------------------------

function stripComments(source: string): string {
  // 先去块注释，再去行注释（不误伤字符串里的 `://`：行注释要求 // 前是行首或空白/分隔符）。
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[\s;{}(),])\/\/.*$/gm, "$1");
}

describe("space/ 源码合规", () => {
  const dir = __dirname;
  const files = readdirSync(dir).filter((name) => /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name));

  it("扫描到全部 6 个源文件", () => {
    expect(files.sort()).toEqual([
      "FallbackSpaceView.tsx",
      "Planet3DView.tsx",
      "StarMap3DView.tsx",
      "camera-flight.ts",
      "space-math.ts",
      "webgl-support.ts",
    ].sort());
  });

  it.each(files)("%s 不含外部网络地址字面量，且不从 drei 导入 Text", (name) => {
    const code = stripComments(readFileSync(join(dir, name), "utf8"));
    expect(code).not.toMatch(/https?:\/\//);
    const dreiImports = [...code.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']@react-three\/drei["']/g)];
    for (const match of dreiImports) {
      const names = match[1]!.split(",").map((part) => part.trim().split(/\s+as\s+/)[0]!.replace(/^type\s+/, "").trim());
      expect(names).not.toContain("Text");
      expect(names).not.toContain("Text3D");
    }
    expect(code).not.toMatch(/from\s*["']@react-three\/drei\/(?:core\/)?Text["']/);
    expect(code).not.toMatch(/troika-three-text/);
  });
});
