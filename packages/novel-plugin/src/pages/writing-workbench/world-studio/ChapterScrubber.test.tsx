import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ChapterScrubber,
  computeVoyagePointAtProgress,
  estimateVoyageProgress,
  PLAYBACK_BASE_MS,
  playbackIntervalMs,
} from "./ChapterScrubber";
import { resolveMapMotion } from "./map-motion";
import { buildSpaceSceneData, FallbackSpaceView, resolveSpaceBodyAppearance } from "./space/FallbackSpaceView";
import type { MapNode, WorldAtlasDocument, WorldProjectionResult } from "./world-map-client-types";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

const starMap: MapNode = {
  id: "map-stars",
  name: "太阳系",
  scaleTier: "star-system",
  kind: "star-map-3d",
  frame: { kind: "space", unit: "AU", extent: 40 },
  versions: [],
};

function makeDoc(): WorldAtlasDocument {
  return {
    schemaVersion: 2,
    rootMapId: "map-stars",
    scale: { unit: "AU", pixelsPerUnit: 1, travelSpeeds: { walk: 4, ride: 15, flight: 120, boat: 8 } },
    maps: [starMap],
    archivedMaps: [],
    regions: [],
    locations: [
      { id: "loc-earth", name: "地球", kind: "landmark", placement: { mapId: "map-stars", pos: { x: 0, y: 0, z: 0 } } },
      { id: "loc-mars", name: "火星", kind: "landmark", placement: { mapId: "map-stars", pos: { x: 10, y: 0, z: 0 } } },
      { id: "loc-titan", name: "泰坦", kind: "landmark", placement: { mapId: "map-stars", pos: { x: 0, y: 8, z: 0 } } },
      { id: "loc-ship", name: "启明号", kind: "custom", isVehicle: true },
    ],
    edges: [],
    factions: [],
    zones: [],
    characterPins: [],
    voyages: [
      {
        id: "voy-1",
        name: "启明号",
        vesselLocationId: "loc-ship",
        passengers: ["林舟"],
        fromLocationId: "loc-earth",
        toLocationId: "loc-mars",
        departChapter: 2,
        arriveChapter: 6,
        legs: [],
      },
    ],
    stages: [],
    annotations: {},
  } as WorldAtlasDocument;
}

function makeProjection(overrides: Partial<WorldProjectionResult> = {}): WorldProjectionResult {
  const doc = makeDoc();
  return {
    map: doc,
    asOfChapter: 4,
    maxChapter: 10,
    characterPositions: [
      { characterName: "林舟", locationId: "loc-earth", locationName: "地球", chapterNumber: 2, source: "author" },
    ],
    characterTracks: {},
    factionRelations: [],
    timelineTicks: [
      { chapterNumber: 3, storyDay: 12, calendarLabel: "新历 3 年春", movementCount: 0 },
      { chapterNumber: 4, storyDay: 15, calendarLabel: "新历 3 年夏", movementCount: 1 },
    ],
    continuity: { issues: [], checkedCharacters: [], checkedPairs: 0 },
    continuityContext: { chapterStoryDays: {}, simultaneousChapterPairs: [], characterFactions: {} },
    disclosure: {
      reader: {
        "loc-earth": { state: "revealed", source: "derived" },
        "loc-mars": { state: "rumored", source: "derived" },
        "loc-titan": { state: "hidden", source: "derived" },
      },
    },
    byMapId: {},
    activeVoyages: [
      {
        voyageId: "voy-1",
        name: "启明号",
        vesselLocationId: "loc-ship",
        passengers: ["林舟"],
        fromLocationId: "loc-earth",
        toLocationId: "loc-mars",
        departChapter: 2,
        arriveChapter: 6,
      },
    ],
    sourcesUsed: { jingwei: true, narrativeState: true, narrativeRelations: false, storyTime: true },
    ...overrides,
  } as WorldProjectionResult;
}

function Harness({
  initial = null,
  reduced = false,
  projection = makeProjection({ asOfChapter: undefined }),
  onChange,
}: {
  readonly initial?: number | null;
  readonly reduced?: boolean;
  readonly projection?: WorldProjectionResult;
  readonly onChange?: (value: number | null) => void;
}) {
  const [chapter, setChapter] = useState<number | null>(initial);
  const [mode, setMode] = useState<"author" | "reader" | "pov">("author");
  return (
    <ChapterScrubber
      perspectiveMode={mode}
      onPerspectiveChange={setMode}
      asOfChapter={chapter}
      onChapterChange={(next) => {
        setChapter(next);
        onChange?.(next);
      }}
      projection={projection}
      motion={resolveMapMotion(reduced)}
    />
  );
}

const range = () => screen.getByTestId("chapter-scrubber-range") as HTMLInputElement;

// ---------------------------------------------------------------------------
// 进度条与回放
// ---------------------------------------------------------------------------

describe("ChapterScrubber", () => {
  it("保留视角栏测试钩子，进度条 min=1 / max=maxChapter，拖动实时回调", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    expect(screen.getByTestId("world-atlas-perspective-bar")).toBeTruthy();
    expect(screen.getByTestId("perspective-author-btn")).toBeTruthy();
    expect(screen.getByTestId("perspective-pov-btn")).toBeTruthy();
    expect(screen.getByLabelText("投影章节号")).toBeTruthy();
    expect(range().min).toBe("1");
    expect(range().max).toBe("10");
    expect(range().value).toBe("10");

    fireEvent.change(range(), { target: { value: "3" } });
    expect(onChange).toHaveBeenLastCalledWith(3);
    expect(range().value).toBe("3");
    expect(screen.getByTestId("scrubber-calendar").textContent).toContain("新历 3 年春");
    fireEvent.change(range(), { target: { value: "4" } });
    expect(onChange).toHaveBeenLastCalledWith(4);
    expect(screen.getByTestId("scrubber-calendar").textContent).toContain("新历 3 年夏");
  });

  it("上一章 / 下一章 与 回到全书最新", () => {
    const onChange = vi.fn();
    render(<Harness initial={5} onChange={onChange} />);
    fireEvent.click(screen.getByTestId("scrubber-prev-btn"));
    expect(onChange).toHaveBeenLastCalledWith(4);
    fireEvent.click(screen.getByTestId("scrubber-next-btn"));
    fireEvent.click(screen.getByTestId("scrubber-next-btn"));
    expect(onChange).toHaveBeenLastCalledWith(6);
    fireEvent.click(screen.getByTestId("scrubber-latest-btn"));
    expect(onChange).toHaveBeenLastCalledWith(null);
    expect(range().value).toBe("10");
    expect((screen.getByTestId("scrubber-latest-btn") as HTMLButtonElement).disabled).toBe(true);
  });

  it("播放按 400ms/章自动推进，暂停后停止", () => {
    vi.useFakeTimers();
    render(<Harness initial={2} />);
    const play = screen.getByTestId("scrubber-play-btn");
    expect(play.textContent).toContain("▶");
    fireEvent.click(play);
    expect(play.textContent).toContain("⏸");
    act(() => { vi.advanceTimersByTime(PLAYBACK_BASE_MS); });
    expect(range().value).toBe("3");
    act(() => { vi.advanceTimersByTime(PLAYBACK_BASE_MS); });
    expect(range().value).toBe("4");
    fireEvent.click(play);
    expect(play.textContent).toContain("▶");
    act(() => { vi.advanceTimersByTime(PLAYBACK_BASE_MS * 5); });
    expect(range().value).toBe("4");
  });

  it("倍速切换缩放间隔；末章播放从第 1 章开始并在末章自动停", () => {
    expect(playbackIntervalMs(0.5)).toBe(800);
    expect(playbackIntervalMs(1)).toBe(400);
    expect(playbackIntervalMs(2)).toBe(200);
    expect(playbackIntervalMs(4)).toBe(100);

    vi.useFakeTimers();
    render(<Harness initial={null} />);
    fireEvent.click(screen.getByTestId("scrubber-speed-4"));
    expect(screen.getByTestId("scrubber-speed-4").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("scrubber-speed-1").getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByTestId("scrubber-play-btn"));
    expect(range().value).toBe("1");
    act(() => { vi.advanceTimersByTime(100); });
    expect(range().value).toBe("2");
    for (let i = 0; i < 12; i += 1) act(() => { vi.advanceTimersByTime(100); });
    expect(range().value).toBe("10");
    expect(screen.getByTestId("scrubber-play-btn").textContent).toContain("▶");
  });

  it("显示在位角色数与进行中航程徽标", () => {
    render(<Harness projection={makeProjection()} initial={4} />);
    expect(screen.getByTestId("scrubber-status").textContent).toContain("1 名角色在位");
    expect(screen.getByTestId("scrubber-status").textContent).toContain("1 段航程进行中");
    expect(screen.getByTestId("scrubber-voyage-badge-voy-1").textContent).toBe("启明号 · 地球→火星");
  });

  it("prefers-reduced-motion 下关闭进度补间", () => {
    render(<Harness reduced />);
    expect(screen.getByTestId("scrubber-track").getAttribute("data-tween")).toBe("off");
    expect((screen.getByTestId("scrubber-fill") as HTMLElement).style.transition).toBe("none");
    cleanup();
    render(<Harness />);
    expect(screen.getByTestId("scrubber-track").getAttribute("data-tween")).toBe("on");
    expect((screen.getByTestId("scrubber-fill") as HTMLElement).style.transition).toContain("width");
  });

  it("按钮不使用 rounded-full", () => {
    render(<Harness />);
    for (const btn of screen.getAllByRole("button")) expect(btn.className).not.toMatch(/rounded-full/);
  });
});

// ---------------------------------------------------------------------------
// 航程插值
// ---------------------------------------------------------------------------

describe("computeVoyagePointAtProgress", () => {
  const path = [
    { x: 0, y: 0, z: 0 },
    { x: 10, y: 0, z: 0 },
    { x: 10, y: 10, z: 0 },
  ];

  it("多段路径按弧长线性插值：0 / 0.25 / 0.5 / 0.75 / 1", () => {
    expect(computeVoyagePointAtProgress(path, 0)).toEqual({ x: 0, y: 0, z: 0 });
    expect(computeVoyagePointAtProgress(path, 0.25)).toEqual({ x: 5, y: 0, z: 0 });
    expect(computeVoyagePointAtProgress(path, 0.5)).toEqual({ x: 10, y: 0, z: 0 });
    expect(computeVoyagePointAtProgress(path, 0.75)).toEqual({ x: 10, y: 5, z: 0 });
    expect(computeVoyagePointAtProgress(path, 1)).toEqual({ x: 10, y: 10, z: 0 });
  });

  it("边界：越界夹紧、空路径、单点、零长度", () => {
    expect(computeVoyagePointAtProgress(path, -1)).toEqual({ x: 0, y: 0, z: 0 });
    expect(computeVoyagePointAtProgress(path, 2)).toEqual({ x: 10, y: 10, z: 0 });
    expect(computeVoyagePointAtProgress(path, Number.NaN)).toEqual({ x: 0, y: 0, z: 0 });
    expect(computeVoyagePointAtProgress([], 0.5)).toBeNull();
    expect(computeVoyagePointAtProgress([{ x: 1, y: 2, z: 3 }], 0.5)).toEqual({ x: 1, y: 2, z: 3 });
    expect(computeVoyagePointAtProgress([{ x: 1, y: 1, z: 1 }, { x: 1, y: 1, z: 1 }], 0.5)).toEqual({ x: 1, y: 1, z: 1 });
  });

  it("航程进度：投影 progress 优先，否则按章估算", () => {
    expect(estimateVoyageProgress({ progress: 0.3, departChapter: 1, arriveChapter: 9 }, 5)).toBe(0.3);
    expect(estimateVoyageProgress({ departChapter: 2, arriveChapter: 6 }, 4)).toBe(0.5);
    expect(estimateVoyageProgress({ departChapter: 2 }, 5)).toBe(1);
    expect(estimateVoyageProgress({ departChapter: 2, arriveChapter: 6 }, 1)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 星图亮度迷雾 + 航迹
// ---------------------------------------------------------------------------

describe("buildSpaceSceneData 时间维度", () => {
  it("主角视角：隐藏 hidden 天体，保留 rumored / revealed", () => {
    const projection = makeProjection({
      disclosure: {
        reader: makeProjection().disclosure.reader,
        pov: { character: "林舟", byLocation: makeProjection().disclosure.reader },
      },
    });
    const scene = buildSpaceSceneData(makeDoc(), starMap, projection, "pov");
    const byId = Object.fromEntries(scene.bodies.map((b) => [b.id, b.disclosure]));
    expect(byId).toEqual({ "loc-earth": "revealed", "loc-mars": "rumored" });
    expect(resolveSpaceBodyAppearance("rumored", "pov")).toEqual({ opacity: 0.48, muted: false, dashedRing: true });
  });

  it("作者视角：hidden 保留为暗灰点", () => {
    const scene = buildSpaceSceneData(makeDoc(), starMap, makeProjection(), "author");
    const byId = Object.fromEntries(scene.bodies.map((b) => [b.id, b.disclosure]));
    expect(byId).toEqual({ "loc-earth": "revealed", "loc-mars": "rumored", "loc-titan": "hidden" });
    const hidden = resolveSpaceBodyAppearance("hidden", "author");
    expect(hidden.muted).toBe(true);
    expect(hidden.opacity).toBeGreaterThan(0);
    expect(hidden.opacity).toBeLessThan(0.5);
  });

  it("无投影时全部视为 revealed", () => {
    const scene = buildSpaceSceneData(makeDoc(), starMap, null, "author");
    expect(scene.bodies.every((b) => b.disclosure === "revealed")).toBe(true);
    expect(scene.voyages[0]!.active).toBeUndefined();
  });

  it("活跃航程按章估算插值飞船坐标与已航行段", () => {
    const scene = buildSpaceSceneData(makeDoc(), starMap, makeProjection(), "author");
    const voyage = scene.voyages.find((v) => v.id === "voy-1")!;
    expect(voyage.active).toBe(true);
    expect(voyage.progress).toBe(0.5);
    expect(voyage.vesselPos).toEqual({ x: 5, y: 0, z: 0 });
    expect(voyage.traveled).toEqual([{ x: 0, y: 0, z: 0 }, { x: 5, y: 0, z: 0 }]);
  });

  it("跃迁航程：正常动效中段淡出；减少动效直接落终点", () => {
    const doc = makeDoc();
    const jumpDoc = {
      ...doc,
      voyages: doc.voyages.map((v) => ({ ...v, legs: [{ mode: "jump" }] })),
    } as WorldAtlasDocument;
    const normal = buildSpaceSceneData(jumpDoc, starMap, makeProjection(), "author").voyages[0]!;
    expect(normal.vesselPos).toEqual({ x: 5, y: 0, z: 0 });
    expect(normal.vesselOpacity).toBeLessThan(0.5);
    const reduced = buildSpaceSceneData(jumpDoc, starMap, makeProjection(), "author", { reducedMotion: true }).voyages[0]!;
    expect(reduced.vesselPos).toEqual({ x: 10, y: 0, z: 0 });
    expect(reduced.vesselOpacity).toBe(1);
  });

  it("降级星图渲染已航行段、飞船标记与传闻虚线环", () => {
    render(
      <div style={{ width: 800, height: 600 }}>
        <FallbackSpaceView
          mode="star-map-3d"
          doc={makeDoc()}
          currentMap={starMap}
          projection={makeProjection()}
          perspectiveMode="author"
          selection={null}
          onSelectionChange={() => {}}
          onPlaceLocation={() => {}}
          onDrillIntoMap={() => {}}
          reducedMotion
        />
      </div>,
    );
    expect(screen.getByTestId("fallback-voyage-traveled-voy-1")).toBeTruthy();
    const vessel = screen.getByTestId("fallback-vessel-voy-1");
    expect(vessel.getAttribute("data-progress")).toBe("0.500");
    expect((vessel as unknown as HTMLElement).style.transition).toBe("none");
    expect(screen.getByTestId("fallback-body-loc-titan").getAttribute("data-disclosure")).toBe("hidden");
    expect(screen.getByTestId("fallback-body-rumor-ring-loc-mars")).toBeTruthy();
  });
});
