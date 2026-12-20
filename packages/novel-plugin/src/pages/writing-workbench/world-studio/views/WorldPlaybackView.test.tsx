// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createEmptyWorldMap } from "../../../../engine/world-map/types";
import type { ProjectedCharacterLocation, WorldProjectionResult } from "../world-map-client-types";
import WorldPlaybackView from "./WorldPlaybackView";
import { buildWorldPlaybackScene, playbackSpotlight } from "./world-playback-scene";

// jsdom 没有 Canvas 渲染器；只在组件降级测试中模拟引擎初始化失败。
vi.mock("phaser", () => ({
  CANVAS: 1,
  Game: class { constructor() { throw new Error("没有可用的画布"); } },
}));

function sample(n: number): WorldProjectionResult {
  const map = createEmptyWorldMap();
  const mapId = map.rootMapId;
  const track: ProjectedCharacterLocation[] = [];
  for (let i = 0; i < n; i++) {
    const id = `site-${i}`;
    const name = `渡口${i}`;
    const pos = { u: ((i * 23) % n) / n, v: ((i * 131) % n) / n };
    map.locations.push({ id, name, kind: i % 10 ? "landmark" : "city", placement: { mapId, pos }, summary: "作者笔记" });
    if (i) map.edges.push({
      id: `road-${i}`, fromLocationId: `site-${i - 1}`, toLocationId: id, distance: 1,
      terrain: i % 10 === 1 ? "blocked" : "road", bidirectional: i % 2 === 0, blockedReason: "作者的封闭原因",
    });
    track.push({ characterName: "许穗", locationId: id, locationName: name, chapterNumber: i + 1, mapId, pos,
      source: "author", evidenceText: "作者原句" });
    if (!(i % 30)) map.zones.push({
      id: `zone-${i}`, factionId: "faction", mapId, label: "南岸", points: [pos, { u: 0.4, v: 0.1 }, { u: 0.2, v: 0.5 }],
    });
  }
  return {
    map, asOfChapter: n, maxChapter: n, characterPositions: track.slice(-1), characterTracks: { 许穗: track },
    timelineTicks: track.map(({ chapterNumber }) => ({ chapterNumber, movementCount: 1 })),
    continuity: { issues: [], checkedCharacters: [], checkedPairs: 0, notes: [] },
    continuityContext: { chapterStoryDays: {}, simultaneousChapterPairs: [], characterFactions: {} },
    disclosure: { reader: {} }, byMapId: {}, activeVoyages: [], factionRelations: [],
    sourcesUsed: { jingwei: false, narrativeState: false, narrativeRelations: false, storyTime: false },
  };
}

const shown = { state: "revealed", source: "derived", retired: false } as const;

function restricted(): WorldProjectionResult {
  const author = sample(4);
  return {
    ...author,
    disclosure: { reader: { "site-2": shown }, pov: { character: "许穗", byLocation: {
      "site-0": shown, "site-1": { ...shown, state: "rumored" }, "site-2": { ...shown, state: "hidden" },
    } } },
  };
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("回放场景", () => {
  it("仅用视角投影，传闻可查但没有坐标；不带出笔记、原句、势力或不可见焦点", () => {
    const projection = restricted();
    const scene = buildWorldPlaybackScene(projection, projection.map.maps[0]!);
    expect([...scene.sites.keys()]).toEqual(["site-0", "site-1"]);
    expect(scene.markers.map(({ name }) => name)).toEqual(["渡口0"]);
    expect(scene.fog).toBe(true);
    expect(scene.roads).toHaveLength(1);
    expect(scene.roads[0]!.to.point).toBeUndefined();
    expect(scene.tracks).toEqual([]);
    expect(scene.zones).toEqual([]);
    expect(playbackSpotlight(scene, "site-2")).toBeUndefined();
    expect(JSON.stringify(scene)).not.toMatch(/作者|渡口2|渡口3/);
    const other = buildWorldPlaybackScene(projection, { id: "不存在的子图" });
    expect(other.sites.size).toBe(0);
    expect(other.roads).toHaveLength(0);
  });

  it("按章节窗口显示道路和势力范围，封闭只读投影地形，不使用旧原因暗示真相", () => {
    const projection = sample(4);
    const root = projection.map.maps[0]!;
    Object.assign(projection.map.edges[0]!, { validFromChapter: 2, validUntilChapter: 3 });
    Object.assign(projection.map.zones[0]!, { validFromChapter: 2, validUntilChapter: 3 });
    for (const chapter of [1, 2, 3, 4]) {
      const scene = buildWorldPlaybackScene({ ...projection, asOfChapter: chapter }, root);
      const valid = chapter === 2 || chapter === 3;
      expect(scene.roads.some((road) => road.blocked)).toBe(valid);
      expect(scene.zones.length).toBe(valid ? 1 : 0);
      expect(scene.tracks).toHaveLength(chapter - 1);
      expect(scene.markers.flatMap(({ residents }) => residents)).toHaveLength(chapter === 4 ? 1 : 0);
    }
    expect(playbackSpotlight(buildWorldPlaybackScene(projection, root), "site-2"))
      .toEqual(new Set(["site-1", "site-2", "site-3"]));
  });

  it("跨图和作废章不连线，旧记录不当在场，不修改投影数组", () => {
    const projection = sample(5);
    const pins = projection.characterTracks.许穗!;
    const last = { ...pins[4]!, staleSinceChapter: 6 };
    const track = [last, pins[3]!, { ...pins[2]!, mapId: "另一图" }, pins[1]!, pins[0]!];
    const scene = buildWorldPlaybackScene({ ...projection, asOfChapter: 6, staleChapters: [2, 6],
      characterTracks: { 许穗: Object.freeze(track) }, characterPositions: [last] }, projection.map.maps[0]!);
    expect(scene.tracks.map(({ from, to }) => [from.id, to.id])).toEqual([["site-3", "site-4"]]);
    expect(scene.markers.flatMap(({ residents }) => residents)).toEqual([]);
    expect(scene.sites.get("site-4")!.visits[0]!.staleSince).toBe(6);
    expect(scene.sites.get("site-1")!.visits).toEqual([]);
  });

  it.each([300, 1000, 3000])("%i 章：构造落点、道路、势力、移动轨迹并测时", (n) => {
    const projection = sample(n);
    const root = projection.map.maps[0]!;
    const times: number[] = [];
    for (let pass = 0; pass < 30; pass++) {
      const start = performance.now();
      const scene = buildWorldPlaybackScene(projection, root);
      if (pass >= 5) times.push(performance.now() - start);
      expect(scene.markers.length).toBe(n);
      expect(scene.tracks.length).toBe(n - 1);
      expect(scene.roads.length).toBe(n - 1);
      expect(scene.zones.length).toBe(Math.ceil(n / 30));
      expect(scene.markers.at(-1)!.residents).toEqual(["许穗"]);
    }
    times.sort((a, b) => a - b);
    console.info(`${n} 章回放场景构造（25 次）：中位数 ${times[12]!.toFixed(2)} ms，P95 ${times[23]!.toFixed(2)} ms`);
    expect(times[23]).toBeLessThan(300);
  });
});

describe("只读回放视图", () => {
  it("切换到空投影即清除画布与旧焦点，退出回调仍可用", () => {
    const projection = sample(2);
    const props = { currentMap: projection.map.maps[0]!, selectedLocationId: "site-1", onExit: vi.fn(), onSelectLocation: vi.fn() };
    const view = render(<WorldPlaybackView {...props} projection={projection} />);
    expect(screen.getByRole("group", { name: "回放地图" })).toBeTruthy();
    expect(screen.getByText(/渡口1/)).toBeTruthy();
    view.rerender(<WorldPlaybackView {...props} projection={sample(0)} />);
    expect(screen.queryByRole("group", { name: "回放地图" })).toBeNull();
    expect(screen.queryByText(/渡口1/)).toBeNull();
    expect(screen.getByText("此时没有可回放的地点")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "退出回放" }));
    expect(props.onExit).toHaveBeenCalledOnce();
  });

  it("引擎加载失败后只能查同一视角；无坐标传闻不尝试启用画布", async () => {
    const projection = restricted();
    const props = { currentMap: projection.map.maps[0]!, onSelectLocation: vi.fn(), onExit: vi.fn() };
    const view = render(<WorldPlaybackView {...props} projection={projection} />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByText(/渡口2|渡口3/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /渡口1/ }));
    expect(props.onSelectLocation).toHaveBeenCalledWith("site-1");
    const rumor = restricted();
    rumor.map.locations = rumor.map.locations.slice(1);
    view.rerender(<WorldPlaybackView {...props} projection={rumor} />);
    expect(screen.queryByRole("group", { name: "回放地图" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重试画布" })).toBeNull();
  });

  it("文字查询支持直接选点和查看方向、封闭、足迹，不含不可见地名", () => {
    const projection = restricted();
    const props = { projection, currentMap: projection.map.maps[0]!, onSelectLocation: vi.fn(), onExit: vi.fn() };
    const view = render(<WorldPlaybackView {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "文字查询" }));
    expect(screen.queryByText(/渡口2|渡口3/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "渡口0" }));
    expect(props.onSelectLocation).toHaveBeenCalledWith("site-0");
    view.rerender(<WorldPlaybackView {...props} selectedLocationId="site-0" />);
    expect(screen.getByText("渡口0 前往 渡口1 · 封闭")).toBeTruthy();
    expect(screen.getByText(/许穗 到访/)).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "不存在" } });
    expect(screen.getByText("没有匹配的地点。")).toBeTruthy();
  });
});
