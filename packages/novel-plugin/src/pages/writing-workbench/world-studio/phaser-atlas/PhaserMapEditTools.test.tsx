// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClientEmptyWorldMap, type MapNode, type WorldAtlasDocument } from "../world-map-client-types";
import type { MapCommand } from "../useMapCommandHistory";
import { PhaserMapEditTools, usePhaserMapEditTools } from "./PhaserMapEditTools";
import { readTerrainParamsForMap } from "./terrain-static";

afterEach(cleanup);
const a = { u: 0.1, v: 0.2 }, b = { u: 0.7, v: 0.2 }, c = { u: 0.7, v: 0.8 };
function fixture() {
  const currentMap: MapNode = { id: "map-root", name: "地图", kind: "terrain-2d", scaleTier: "continent",
    frame: { kind: "2d", aspect: 1.5, northUp: true, extentKm: { w: 100, h: 80 } }, versions: [] };
  const doc: WorldAtlasDocument = { ...createClientEmptyWorldMap(), rootMapId: currentMap.id, maps: [currentMap],
    factions: [{ id: "guild", name: "商会", color: "#123456", controlledLocationIds: [] }],
    locations: [{ id: "a", name: "甲", kind: "city", placement: { mapId: currentMap.id, pos: a } },
      { id: "b", name: "乙", kind: "city", placement: { mapId: currentMap.id, pos: b } },
      { id: "c", name: "丙", kind: "city", placement: { mapId: "other", pos: c } },
      { id: "tray", name: "未放置", kind: "city" }] };
  return { currentMap, doc, enabled: true, canUndo: true, canRedo: true, onUndo: vi.fn(), onRedo: vi.fn(),
    onExecuteCommand: vi.fn<(command: MapCommand) => void>(), onSaveTerrainParams: vi.fn(), onSelectionChange: vi.fn() };
}

describe("Phaser 地图编辑工具", () => {
  it("新地点继承父地点与图上坐标，命名沿用全书序号，创建后自动回到选择", () => {
    const opts = fixture(); opts.currentMap.representsLocationId = "parent-location";
    const { result, rerender } = renderHook((props) => usePhaserMapEditTools(props), { initialProps: opts });
    act(() => result.current.setTool("location"));
    act(() => { result.current.onPoint(c, "a"); result.current.onPoint({ u: NaN, v: 0 }); });
    expect(opts.onExecuteCommand).not.toHaveBeenCalled();
    act(() => result.current.onPoint(c));
    const command = opts.onExecuteCommand.mock.calls[0]![0]; const next = command.redo(opts.doc); const loc = next.locations.at(-1)!;
    expect(loc).toMatchObject({ name: `新地点 ${opts.doc.locations.length + 1}`, kind: "custom", parentLocationId: "parent-location",
      placement: { mapId: opts.currentMap.id, pos: c, source: "author" }, provenance: { source: "author", status: "confirmed" } });
    expect(command.undo(next).locations).toEqual(opts.doc.locations);
    expect(opts.onSelectionChange).toHaveBeenLastCalledWith({ kind: "location", id: loc.id }); expect(result.current.tool).toBe("select");
    act(() => result.current.setTool("location")); const stale = result.current.onPoint;
    rerender({ ...opts, enabled: false }); act(() => { expect(stale(c)).toBe(false); });
    expect(opts.onExecuteCommand).toHaveBeenCalledTimes(1);
  });
  it("平移让舞台处理拖动，不移动地点或生成历史命令", () => {
    const opts = fixture(); const { result } = renderHook(() => usePhaserMapEditTools(opts));
    act(() => result.current.setTool("pan"));
    expect(result.current.tool).toBe("pan"); expect(result.current.onDrag("start", a)).toBe(false); expect(result.current.onDrag("end", b)).toBe(false);
    expect(result.current.onPoint(b, "a")).toBe(true); expect(opts.onExecuteCommand).not.toHaveBeenCalled(); expect(opts.onSelectionChange).not.toHaveBeenCalled();
  });
  it("只连同图已落位的不同地点；选择终点前只显示草图", () => {
    const opts = fixture();
    const { result } = renderHook(() => usePhaserMapEditTools(opts));
    act(() => result.current.setTool("route"));
    act(() => { result.current.onPoint(a, "tray"); result.current.onPoint(c, "c"); });
    expect(result.current.preview).toBeNull();
    act(() => { result.current.onPoint(a, "a"); result.current.onHover(b); result.current.onPoint(a, "a"); });
    expect(result.current.preview?.points).toEqual([a, b]);
    expect(opts.onExecuteCommand).not.toHaveBeenCalled();
    act(() => result.current.onPoint(b, "b"));
    const cmd = opts.onExecuteCommand.mock.calls[0]![0];
    const updated = cmd.redo(opts.doc);
    expect(updated.edges[0]).toMatchObject({ fromLocationId: "a", toLocationId: "b", distance: 60, terrain: "road" });
    expect(cmd.undo(updated).edges).toEqual([]);
    expect(opts.onSelectionChange).toHaveBeenCalledWith({ kind: "edge", id: updated.edges[0]!.id });
  });
  it("拒绝反向重复路线；角色视角或切图清空草图", () => {
    const opts = fixture();
    opts.doc.edges.push({ id: "old", fromLocationId: "b", toLocationId: "a", terrain: "road", bidirectional: true, distance: 10 });
    const { result, rerender } = renderHook((props) => usePhaserMapEditTools(props), { initialProps: opts });
    act(() => result.current.setTool("route"));
    act(() => { result.current.onPoint(a, "a"); result.current.onPoint(b, "b"); });
    expect(result.current.hint).toContain("已有路线");
    expect(opts.onExecuteCommand).not.toHaveBeenCalled();
    rerender({ ...opts, enabled: false });
    expect(result.current.preview).toBeNull();
    act(() => { result.current.setTool("zone"); result.current.onPoint(a); result.current.undo(); });
    expect(result.current.tool).toBe("select"); expect(opts.onUndo).not.toHaveBeenCalled();
    rerender(opts);
    act(() => result.current.setTool("zone")); act(() => result.current.onPoint(a));
    rerender({ ...opts, currentMap: { ...opts.currentMap, id: "other" } });
    expect(result.current.preview).toBeNull();
  });
  it("无势力、重复或无效顶点不写入，三个不共线顶点生成可撤销区域", () => {
    const opts = fixture();
    const { result, rerender } = renderHook((props) => usePhaserMapEditTools(props), { initialProps: opts });
    act(() => result.current.setTool("zone"));
    act(() => { result.current.onPoint(a); result.current.onPoint({ u: NaN, v: 1 }); result.current.onPoint(a); result.current.onPoint(b); result.current.finishZone(); });
    expect(result.current.preview?.points).toEqual([a, b]); expect(opts.onExecuteCommand).not.toHaveBeenCalled();
    act(() => { result.current.onPoint(c); result.current.finishZone(); });
    const cmd = opts.onExecuteCommand.mock.calls[0]![0];
    const updated = cmd.redo(opts.doc);
    expect(updated.zones[0]).toMatchObject({ mapId: opts.currentMap.id, factionId: "guild", points: [a,b,c] });
    expect(cmd.undo(updated).zones).toHaveLength(0);
    rerender({ ...opts, doc: { ...opts.doc, factions: [] } });
    act(() => { [a,b,c].forEach((p) => result.current.onPoint(p)); result.current.finishZone(); });
    expect(opts.onExecuteCommand).toHaveBeenCalledTimes(1); expect(result.current.hint).toContain("尚无可选势力");
  });
  it("禁止自交区域与共线边界，清空草图不产生历史", () => {
    const opts = fixture();
    const { result } = renderHook(() => usePhaserMapEditTools(opts));
    act(() => result.current.setTool("zone"));
    act(() => [a, b, { u: 0.4, v: 0.2 }].forEach((p) => result.current.onPoint(p)));
    expect(result.current.canFinishZone).toBe(false);
    act(() => result.current.cancel());
    act(() => [a, c, { u: 0.1, v: 0.85 }, b].forEach((p) => result.current.onPoint(p)));
    expect(result.current.hint).toContain("交叉");
    act(() => result.current.finishZone()); expect(opts.onExecuteCommand).not.toHaveBeenCalled();
  });
  it("多笔本地预览、取消手势、撤销重做，不在 move 中重建地形，显式提交只保存一版", () => {
    const opts = fixture();
    const { result } = renderHook(() => usePhaserMapEditTools(opts));
    act(() => result.current.setTool("raise")); act(() => result.current.onPoint(a));
    const one = result.current.terrainDraft!;
    act(() => result.current.setTool("lower"));
    act(() => { result.current.onDrag("start", b); result.current.onDrag("move", c); });
    expect(result.current.preview?.patches?.length).toBeGreaterThan(2);
    expect(result.current.terrainDraft).toBe(one);
    act(() => result.current.onDrag("cancel", c));
    expect(result.current.terrainDraft).toBe(one);
    act(() => { result.current.onDrag("start", b); result.current.onDrag("move", c); result.current.onDrag("end", c); });
    const two = result.current.terrainDraft;
    expect(two?.patches[0]?.delta).toBeGreaterThan(0); expect(two?.patches.at(-1)?.delta).toBeLessThan(0);
    expect(opts.onSaveTerrainParams).not.toHaveBeenCalled();
    act(() => result.current.undo()); expect(result.current.terrainDraft).toEqual(one); expect(opts.onUndo).not.toHaveBeenCalled();
    act(() => result.current.redo()); expect(result.current.terrainDraft).toEqual(two);
    act(() => { result.current.saveBrush(); result.current.saveBrush(); });
    expect(opts.onSaveTerrainParams).toHaveBeenCalledTimes(1); expect(opts.onSaveTerrainParams).toHaveBeenCalledWith(two);
    expect(two?.seed).toBe(readTerrainParamsForMap(opts.currentMap).seed);
    expect(result.current.terrainDraft).toBeNull();
    act(() => result.current.undo()); expect(opts.onUndo).toHaveBeenCalledOnce();
  });
  it("第 60 版后停止采样并显示原因；非地形图不显示笔刷", () => {
    const opts = fixture();
    opts.currentMap.versions = Array.from({ length: 60 }, (_, i) => ({ versionId: `ver-${i}`, assetId: `asset-${i}`, label: "初版", includeLocationIds: [], recognitions: [], createdAt: i, createdBy: "author" }));
    function Harness({ map }: { map: MapNode }) { return <PhaserMapEditTools tools={usePhaserMapEditTools({ ...opts, currentMap: map })} />; }
    const view = render(<Harness map={opts.currentMap} />);
    fireEvent.click(screen.getByRole("button", { name: "抬高" }));
    expect(screen.getByRole("status").textContent).toContain("60 个");
    expect(screen.queryByRole("button", { name: /保存地形版本/ })).toBeNull();
    view.rerender(<Harness map={{ ...opts.currentMap, id: "sketch", kind: "sketch-2d" }} />);
    expect(screen.queryByRole("button", { name: "抬高" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "撤销地图编辑" })); expect(opts.onUndo).toHaveBeenCalledOnce();
  });
});
