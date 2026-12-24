// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClientEmptyWorldMap, type MapNode } from "../world-map-client-types";
import type { MeasureOverlayState } from "../atlas-view-contracts";
import { PhaserAtlasMapActions, PhaserAtlasMeasureOverlay, usePhaserAtlasMapActions, type PhaserAtlasMapActionOptions } from "./PhaserAtlasMapActions";

afterEach(() => { cleanup(); vi.useRealTimers(); });
const at = (u: number, v: number, locationId: string | null = null) => ({ pos: { u, v }, locationId, clientX: 4, clientY: 8 });
function fixture(): PhaserAtlasMapActionOptions {
  const currentMap: MapNode = { id: "atlas", name: "水陆图", kind: "picture-2d", scaleTier: "continent", frame: { kind: "2d", extentKm: { w: 100, h: 200 }, aspect: 0.5, northUp: true }, versions: [] };
  const doc = createClientEmptyWorldMap();
  return { doc: { ...doc, scale: { ...doc.scale, unit: "li" } }, currentMap, perspectiveMode: "author", locations: [{ id: "a", name: "甲", u: 0.3, v: 0.4 }, { id: "b", name: "乙", u: 0.7, v: 0.8 }] };
}

describe("Phaser 测距与底图操作", () => {
  it("直接点两处或点地点与空地：按地图双轴标尺估算，步速按本书单位换算；预览保留世界坐标", () => {
    const options = fixture(); const { result } = renderHook(() => usePhaserAtlasMapActions(options));
    act(() => result.current.toggle());
    act(() => { result.current.onPoint(at(0, 0)); result.current.onHover(at(0.32, 0.42, "a")); });
    expect(result.current.preview?.points).toEqual([{ u: 0, v: 0 }, { u: 0.3, v: 0.4 }]);
    act(() => result.current.onPoint(at(0.3, 0.2)));
    expect(result.current.result).toMatchObject({ straightKm: 50, straightEstimatedHours: 25 });
    act(() => { result.current.onPoint(at(0.31, 0.42, "a")); result.current.onPoint(at(0.3, 0.2)); });
    expect(result.current.result).toMatchObject({ fromLabel: "甲", straightKm: 40, straightEstimatedHours: 20 });
    act(() => result.current.clear()); expect(result.current.preview).toBeNull();
  });

  it("两个已披露地点透传权威路线查询，原卡呈现路线、耗时与直线距离；隐藏地点不能作为端点", async () => {
    const options = fixture(); const query = vi.fn();
    const { result } = renderHook(() => {
      const [measureState, set] = useState<MeasureOverlayState | null>(null);
      return usePhaserAtlasMapActions({ ...options, measureState, onSetMeasureState: set,
        onMeasureBetweenLocations: async (a, b) => { query(a, b); set(prev => prev && { ...prev, loading: false, routeResult: {
          reachable: true, path: [{ locationId: "a", name: "甲" }, { locationId: "b", name: "乙" }], legs: [], totalDistance: 194, totalHours: 12, formattedDuration: "12 小时", blockedNotes: [],
        } }); },
      });
    });
    act(() => result.current.toggle());
    act(() => { result.current.onPoint(at(0, 0, "机密")); });
    expect(result.current.preview).toBeNull();
    await act(async () => { result.current.onPoint(at(0, 0, "a")); result.current.onPoint(at(1, 1, "b")); });
    expect(query).toHaveBeenCalledExactlyOnceWith("a", "b");
    render(<PhaserAtlasMeasureOverlay actions={result.current} worldWidth={500} getZoom={() => 1} />);
    expect(screen.getByTestId("map-measure-card").textContent).toContain("194 里");
    expect(screen.getByTestId("map-measure-card").textContent).toContain("12 小时");
    expect(screen.getByTestId("map-measure-card").textContent).toContain("甲 → 乙");
  });

  it("缺实际尺寸时不给假公里数；切图或退出作者视角清除锚点和结果", () => {
    const options = fixture();
    const { result, rerender } = renderHook((o: PhaserAtlasMapActionOptions) => usePhaserAtlasMapActions(o), { initialProps: { ...options, currentMap: { ...options.currentMap, frame: { kind: "2d" as const, aspect: 1, northUp: true } } } });
    act(() => result.current.toggle()); act(() => { result.current.onPoint(at(0, 0)); result.current.onPoint(at(1, 1)); });
    expect(result.current.result?.straightKm).toBeUndefined(); expect(result.current.result?.error).toContain("实际尺寸");
    rerender({ ...options, currentMap: { ...options.currentMap, id: "other", frame: { kind: "2d", aspect: 1, northUp: true } } });
    expect(result.current.preview).toBeNull(); expect(result.current.measuring).toBe(false);
  });

  it("比例尺响应相机缩放，无实际尺寸则不显示", () => {
    vi.useFakeTimers(); const opts = fixture(); const { result } = renderHook(() => usePhaserAtlasMapActions(opts));
    let zoom = 1; render(<PhaserAtlasMeasureOverlay actions={result.current} worldWidth={1000} getZoom={() => zoom} />);
    const first = screen.getByTestId("map-scale-bar").getAttribute("aria-label"); zoom = 3;
    act(() => { vi.advanceTimersByTime(110); });
    expect(screen.getByTestId("map-scale-bar").getAttribute("aria-label")).not.toBe(first);
  });

  it("仅列裁剪后场景的地点、路线与势力：保留区域覆盖色、虚线及可折叠状态", () => {
    const base = fixture();
    const opts: PhaserAtlasMapActionOptions = { ...base, perspectiveMode: "pov", locations: [{ ...base.locations[0]!, kind: "city", tier: 1, inferred: true }],
      routes: [{ terrain: "secret", dashed: true }], regions: [{ factionId: "g", color: "#123456" }, { factionId: "g", color: "#abcdef" }],
      factions: [{ id: "g", name: "商会" }, { id: "hidden", name: "未披露势力" }],
    };
    function Overlay({ options }: { options: PhaserAtlasMapActionOptions }) { return <PhaserAtlasMeasureOverlay actions={usePhaserAtlasMapActions(options)} worldWidth={500} getZoom={() => 1} />; }
    const view = render(<Overlay options={opts} />);
    const legend = screen.getByTestId("map-auto-legend") as HTMLDetailsElement;
    expect(legend.open).toBe(false); fireEvent.click(legend.querySelector("summary")!); expect(legend.open).toBe(true);
    expect(legend.textContent).toContain("城池"); expect(legend.textContent).toContain("推断落位");
    expect(legend.textContent).toContain("密道"); expect(legend.textContent).not.toContain("未披露势力");
    expect(screen.getByText("商会").querySelectorAll("i")).toHaveLength(2);
    expect(screen.getByText("密道").querySelector("i")?.style.borderTopStyle).toBe("dashed");
    // 小画布显示地点详情时收走图例和比例尺，不盖住详情；关闭后从折叠态恢复。
    view.rerender(<Overlay options={{ ...opts, locations: opts.locations.map(l => ({ ...l, selected: true })) }} />);
    expect(screen.queryByTestId("map-auto-legend")).toBeNull(); expect(screen.queryByTestId("map-scale-bar")).toBeNull();
    view.rerender(<Overlay options={opts} />); expect((screen.getByTestId("map-auto-legend") as HTMLDetailsElement).open).toBe(false);
    view.rerender(<Overlay options={{ ...opts, locations: [], regions: [], routes: [] }} />); expect(screen.queryByTestId("map-auto-legend")).toBeNull();
  });

  it("图片版本与上传仅在作者视角开放；角色/地形视角不暴露图片写入口", () => {
    const opts = { ...fixture(), onOpenVersionsDrawer: vi.fn(), onUploadBasemapFile: vi.fn() };
    function Tools({ options }: { options: PhaserAtlasMapActionOptions }) { return <PhaserAtlasMapActions actions={usePhaserAtlasMapActions(options)} />; }
    const view = render(<Tools options={opts} />);
    fireEvent.click(screen.getByRole("button", { name: /底图版本/ })); expect(opts.onOpenVersionsDrawer).toHaveBeenCalledTimes(1);
    const file = new File(["test"], "图.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("选择图片底图"), { target: { files: [file] } }); expect(opts.onUploadBasemapFile).toHaveBeenCalledWith(file);
    view.rerender(<Tools options={{ ...opts, uploadingBasemap: true }} />); expect((screen.getByRole("button", { name: "上传中…" }) as HTMLButtonElement).disabled).toBe(true);
    view.rerender(<Tools options={{ ...opts, perspectiveMode: "pov" }} />);
    expect(screen.queryByRole("button")).toBeNull(); expect(screen.queryByLabelText("选择图片底图")).toBeNull();
    view.rerender(<Tools options={{ ...opts, currentMap: { ...opts.currentMap, kind: "terrain-2d" } }} />);
    expect(screen.queryByRole("button", { name: "测距" })).not.toBeNull(); expect(screen.queryByRole("button", { name: /底图版本|上传/ })).toBeNull();
  });
});
