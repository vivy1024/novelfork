// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AtlasStageCallbacks, AtlasStageData } from "../phaser-atlas/atlas-phaser-stage";
import { resolveMapMotion } from "../map-motion";
import { TRAY_LOCATION_DRAG_MIME } from "../PlacementTray";
import type { MapCommand } from "../useMapCommandHistory";
import { createClientEmptyWorldMap, type WorldProjectionResult } from "../world-map-client-types";
import { PhaserAtlasView, type PhaserAtlasViewProps } from "./PhaserAtlasView";

const stage = vi.hoisted(() => ({ setCallbacks: vi.fn<(c: AtlasStageCallbacks) => void>(), update: vi.fn(), destroy: vi.fn(), setAnnotations: vi.fn(), setDraftPreview: vi.fn(), cancelGesture: vi.fn(), clientToPos: vi.fn(() => ({ u: 0.82, v: 0.35 })) }));
vi.mock("../phaser-atlas/phaser-loader", () => ({ loadPhaser: async () => ({}) }));
vi.mock("../phaser-atlas/atlas-phaser-stage", () => ({ createAtlasStage: async () => stage }));
vi.mock("../phaser-atlas/atlas-theme", () => ({ resolveAtlasTheme: () => ({ key: "test", resolve: () => "#112233" }) }));
vi.mock("@/hooks/use-api", () => ({ useAuthorizedMediaUrl: () => null }));

afterEach(() => { cleanup(); vi.clearAllMocks(); });
function fixture() {
  const doc = createClientEmptyWorldMap();
  doc.locations.push({ id: "port", name: "渡口", kind: "port", placement: { mapId: doc.rootMapId, pos: { u: 0.1, v: 0.2 }, source: "inferred" } }, { id: "tray", name: "待落位", kind: "city" });
  const editing = { doc, onExecuteCommand: vi.fn<(cmd: MapCommand) => void>(), onPlaceLocation: vi.fn(), canUndo: true, canRedo: true, onUndo: vi.fn(), onRedo: vi.fn() };
  return { bookId: "book", doc, currentMap: doc.maps[0]!, perspectiveMode: "author", projection: null, selection: null, onSelectionChange: vi.fn(), motion: resolveMapMotion(true), editing } satisfies PhaserAtlasViewProps;
}
function drop(id: string) {
  fireEvent.drop(screen.getByTestId("phaser-atlas-host"), { dataTransfer: { types: [TRAY_LOCATION_DRAG_MIME], getData: () => id }, clientX: 200, clientY: 100 });
}
const origin = { pos: { u: 0.1, v: 0.2 }, locationId: "port", clientX: 10, clientY: 20 };
const release = { ...origin, pos: { u: 0.4, v: 0.7 } };
async function mountedCallbacks() {
  await waitFor(() => expect(stage.setCallbacks).toHaveBeenCalled());
  await screen.findByRole("region", { name: "地图编辑工具" });
  return stage.setCallbacks.mock.lastCall![0];
}

describe("Phaser 编辑与外壳命令通道", () => {
  it("只在拖动结束时固定地点；撤销还原原始坐标及推断来源", async () => {
    const props = fixture(); render(<PhaserAtlasView {...props} />);
    const callbacks = await mountedCallbacks();
    expect(callbacks.onDragStart?.(origin)).toBe(true);
    callbacks.onDragMove?.(release); callbacks.onDragCancel?.(release);
    expect(props.editing.onExecuteCommand).not.toHaveBeenCalled();
    callbacks.onDragStart?.(origin); callbacks.onDragEnd?.(release);
    const cmd = props.editing.onExecuteCommand.mock.calls[0]![0];
    const next = cmd.redo(props.doc);
    expect(next.locations[0]).toMatchObject({ pinned: true, placement: { pos: release.pos, source: "author" } });
    expect(cmd.undo(next).locations[0]).toEqual(props.doc.locations[0]);
    drop("port"); drop("不存在"); drop("tray");
    expect(props.editing.onPlaceLocation.mock.calls).toEqual([["tray", { u: 0.82, v: 0.35 }]]);
    fireEvent.keyDown(screen.getByTestId("phaser-atlas-host"), { key: "z", ctrlKey: true });
    expect(props.editing.onUndo).toHaveBeenCalledOnce();
  });
  it("角色第 3 章只画外壳时态切片的路线，裸投影中的未来路线不能重新出现", async () => {
    const props = fixture(); const { doc } = props;
    doc.locations[1]!.placement = { mapId: doc.rootMapId, pos: release.pos };
    const shown = { state: "revealed", source: "derived", retired: false } as const;
    const projection = {
      map: { ...doc, edges: [{ id: "未来渡线", fromLocationId: "port", toLocationId: "tray", terrain: "road", distance: 5, bidirectional: true, validFromChapter: 4 }] },
      asOfChapter: 3, maxChapter: 4, characterPositions: [], characterTracks: {}, timelineTicks: [],
      disclosure: { reader: {}, pov: { character: "林岚", byLocation: { port: shown, tray: shown } } },
      byMapId: {}, activeVoyages: [], factionRelations: [], continuity: { issues: [], checkedCharacters: [], checkedPairs: 0, notes: [] },
      continuityContext: { chapterStoryDays: {}, simultaneousChapterPairs: [], characterFactions: {} },
      sourcesUsed: { jingwei: false, narrativeState: false, narrativeRelations: false, storyTime: false },
    } satisfies WorldProjectionResult;
    render(<PhaserAtlasView {...props} asOfChapter={3} perspectiveMode="pov" projection={projection} />);
    await waitFor(() => expect(stage.update).toHaveBeenCalled());
    const data = stage.update.mock.lastCall![0] as AtlasStageData;
    expect(data.model.locations.map(({ id }) => id)).toEqual(["port", "tray"]);
    expect(data.model.routes).toEqual([]);
  });
  it("无需进入标注工具即可显示已有标注；切角色先摘除两层标注纹理", async () => {
    const props = fixture(); const { doc } = props;
    const items = doc.annotations[doc.rootMapId] = [{ id: "往事", kind: "text", text: "作者批注", x: 34, y: 56, color: "#3a3a3a", fontSize: 18, style: "serif", italic: false, letterSpacing: 0, opacity: 1 }];
    const view = render(<PhaserAtlasView {...props} />);
    await mountedCallbacks();
    expect(stage.setAnnotations.mock.lastCall?.[0]).toMatchObject({ annotations: items, draft: null });
    view.rerender(<PhaserAtlasView {...props} perspectiveMode="pov" />);
    expect(stage.setAnnotations.mock.lastCall?.[0]).toBeNull();
    expect(screen.queryByRole("button", { name: "标注" })).toBeNull();
  });
  it("切换角色时撤销已有拖动的写权限，旧回调、快捷键与托盘均不能写", async () => {
    const props = fixture(); const view = render(<PhaserAtlasView {...props} />);
    const callbacks = await mountedCallbacks();
    callbacks.onDragStart?.(origin);
    view.rerender(<PhaserAtlasView {...props} perspectiveMode="pov" />);
    act(() => { callbacks.onDragEnd?.(release); });
    expect(callbacks.onDragStart?.(origin)).toBe(false);
    expect(screen.queryByRole("region", { name: "地图编辑工具" })).toBeNull();
    drop("tray"); fireEvent.keyDown(screen.getByTestId("phaser-atlas-host"), { key: "z", ctrlKey: true });
    expect(props.editing.onExecuteCommand).not.toHaveBeenCalled();
    expect(props.editing.onPlaceLocation).not.toHaveBeenCalled();
    expect(props.editing.onUndo).not.toHaveBeenCalled();
  });
});
