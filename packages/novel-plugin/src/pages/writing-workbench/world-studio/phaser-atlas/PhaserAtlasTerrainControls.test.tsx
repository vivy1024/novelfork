// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createClientEmptyWorldMap, type MapNode, type MapVersion, type WorldAtlasDocument, type WorldLocationNode } from "../world-map-client-types";
import { PhaserAtlasTerrainControls, usePhaserTerrainThematic, type PhaserAtlasTerrainEditor } from "./PhaserAtlasTerrainControls";

afterEach(cleanup);
const base = createClientEmptyWorldMap();
function version(i: number): MapVersion {
  return { versionId: `v${i}`, assetId: `ma_terrain_${i}`, label: `版本${i}`, createdBy: "author", createdAt: i,
    includeLocationIds: [], recognitions: [], generationParams: { seed: 42109, template: "nine-provinces", cellCount: 600, width: 900, height: 600, patches: [], seaLevel: 20 } };
}
const map: MapNode = { ...base.maps[0]!, kind: "terrain-2d", scaleTier: "continent", versions: [version(2), version(1)], activeVersionId: "v2" };
function location(id: string, value: number, u: number): WorldLocationNode {
  return { id, name: id, kind: "city", attributes: { 水位: value }, placement: { mapId: map.id, pos: { u, v: u } } };
}
const doc: WorldAtlasDocument = { ...base, maps: [map], locations: [location("港口", 2, 0), location("湖畔", 8, 0.5), location("山城", 14, 0.8)] };
function Harness({ visible = doc, currentMap = map, editor, pending = false }: {
  visible?: WorldAtlasDocument; currentMap?: MapNode; editor?: PhaserAtlasTerrainEditor; pending?: boolean;
}) {
  const thematic = usePhaserTerrainThematic(visible, currentMap);
  return <><output aria-label="舞台色值">{JSON.stringify(Object.fromEntries(thematic.locationColors))}</output>
    <PhaserAtlasTerrainControls currentMap={currentMap} thematic={thematic} editor={editor} hasPendingStrokes={pending} /></>;
}
const readColors = () => JSON.parse(screen.getByLabelText("舞台色值").textContent!);

describe("Phaser 地形专题与版本", () => {
  it("只按可见且已落位的有限数值着色，最小/中间/最大值与图例一致", () => {
    const view = render(<Harness visible={{ ...doc, locations: [...doc.locations,
      { id: "托盘", name: "托盘", kind: "city", attributes: { 水位: 2000, 不应出现: 1 } },
      { ...location("别图", 3000, 0.1), placement: { mapId: "other", pos: { u: 0.5, v: 0.5 } } },
      location("无值", NaN, 0.1)] }} />);
    fireEvent.change(screen.getByLabelText("专题着色"), { target: { value: "水位" } });
    expect(readColors()).toEqual({ 港口: "var(--chart-6)", 湖畔: "var(--chart-4)", 山城: "var(--chart-7)" });
    const legend = screen.getByLabelText("水位图例"); expect(legend.textContent).toBe("214");
    expect(screen.queryByRole("option", { name: "不应出现" })).toBeNull();
    view.rerender(<Harness visible={{ ...doc, locations: [doc.locations[0]!] }} />);
    expect(readColors()).toEqual({ 港口: "var(--chart-4)" }); expect(screen.getByLabelText("水位图例").textContent).toBe("2");
    fireEvent.change(screen.getByLabelText("专题着色"), { target: { value: "" } }); expect(readColors()).toEqual({});
    view.rerender(<Harness currentMap={{ ...map, kind: "star-map-3d" }} />);
    expect(screen.queryByLabelText("专题着色")).toBeNull();
  });

  it.each(["picture-2d", "sketch-2d"] as const)("%s 的属性和色阶取自可见切片，不提供地形版本", (kind) => {
    const currentMap = { ...map, kind };
    const visible = { ...doc, maps: [currentMap], locations: doc.locations.slice(0, 2) };
    const editor = { doc: { ...doc, maps: [currentMap], locations: [...doc.locations, { ...location("隐藏地", 999, 0.2), attributes: { 秘密: 999 } }] },
      onSaveTerrainParams: vi.fn(), onActivateVersion: vi.fn() };
    const view = render(<Harness visible={visible} currentMap={currentMap} editor={editor} />);
    expect(screen.queryByRole("button", { name: "地形版本" })).toBeNull(); expect(screen.queryByRole("option", { name: "秘密" })).toBeNull();
    fireEvent.change(screen.getByLabelText("专题着色"), { target: { value: "水位" } });
    expect(readColors()).toEqual({ 港口: "var(--chart-6)", 湖畔: "var(--chart-7)" }); expect(screen.getByLabelText("水位图例").textContent).toBe("28");
    view.rerender(<Harness currentMap={currentMap} visible={{ ...visible, locations: [{ ...visible.locations[0]!, attributes: {} }] }} />);
    expect(readColors()).toEqual({}); expect(screen.queryByLabelText("水位图例")).toBeNull(); expect(screen.queryByLabelText("专题着色")).toBeNull();
  });

  it("在共用抽屉预览真实地形，迁移整份作者草稿的落海地点，或保留原坐标", () => {
    const onSaveTerrainParams = vi.fn();
    render(<Harness visible={{ ...doc, locations: [] }} editor={{ doc, onSaveTerrainParams }} />);
    const open = () => fireEvent.click(screen.getByRole("button", { name: "地形版本" }));
    open(); expect(screen.getByTestId("terrain-drawer-preview-compare")).toBeTruthy();
    fireEvent.click(screen.getByTestId("terrain-drawer-template-archipelago"));
    fireEvent.change(screen.getByTestId("terrain-drawer-seed-input"), { target: { value: "77889" } });
    fireEvent.change(screen.getByTestId("terrain-drawer-label-input"), { target: { value: "群岛新版" } });
    fireEvent.click(screen.getByTestId("terrain-drawer-confirm-btn"));
    expect(onSaveTerrainParams).toHaveBeenCalledWith(expect.objectContaining({ seed: 77889, template: "archipelago" }), {
      label: "群岛新版", relocatedPositions: expect.objectContaining({ 湖畔: { u: expect.any(Number), v: expect.any(Number) } }),
    });
    open(); fireEvent.click(screen.getByTestId("terrain-drawer-placement-keep")); fireEvent.click(screen.getByTestId("terrain-drawer-confirm-btn"));
    expect(onSaveTerrainParams.mock.lastCall![1]).not.toHaveProperty("relocatedPositions");
  });

  it("切回准确旧版本；未交笔划不能切，读者没有版本入口", () => {
    const editor = { doc, onSaveTerrainParams: vi.fn(), onActivateVersion: vi.fn() };
    const view = render(<Harness editor={editor} pending />);
    expect((screen.getByRole("button", { name: "地形版本" }) as HTMLButtonElement).disabled).toBe(true);
    view.rerender(<Harness editor={editor} />); fireEvent.click(screen.getByRole("button", { name: "地形版本" }));
    fireEvent.click(screen.getByTestId("terrain-switch-version-v1")); expect(editor.onActivateVersion).toHaveBeenCalledWith(map.versions[1]);
    expect(editor.onSaveTerrainParams).not.toHaveBeenCalled(); view.rerender(<Harness />);
    expect(screen.queryByRole("button", { name: "地形版本" })).toBeNull(); expect(screen.queryByTestId("terrain-version-drawer")).toBeNull();
  });

  it("60 版上限不再创建，但历史版本仍可选", () => {
    const full = { ...map, versions: Array.from({ length: 60 }, (_, i) => version(i + 1)) };
    const editor = { doc: { ...doc, maps: [full] }, onSaveTerrainParams: vi.fn(), onActivateVersion: vi.fn() };
    render(<Harness currentMap={full} editor={editor} />); expect(screen.queryByRole("button", { name: "地形版本" })).toBeNull();
    fireEvent.change(screen.getByRole("combobox", { name: "地形版本" }), { target: { value: "v57" } });
    expect(editor.onActivateVersion).toHaveBeenCalledWith(full.versions[56]); expect(editor.onSaveTerrainParams).not.toHaveBeenCalled();
  });
});
