// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorldMapAnnotationSchema } from "../../../../engine/world-map/types";
import type { MapCommand } from "../useMapCommandHistory";
import { createClientEmptyWorldMap, type MapNode, type WorldMapAnnotation } from "../world-map-client-types";
import { paintPhaserAnnotations, PhaserAtlasAnnotations, usePhaserAtlasAnnotations } from "./PhaserAtlasAnnotations";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const map: MapNode = { name: "城坊", id: "map-a", kind: "sketch-2d", scaleTier: "city", frame: { kind: "2d", aspect: 2, northUp: true }, versions: [] };
const other = { ...map, id: "map-b" };
const a = { u: 0.2, v: 0.5 }, b = { u: 0.7, v: 0.3 };
const secret: WorldMapAnnotation = { id: "secret", kind: "text", text: "作者私注", x: 320, y: 400, color: "#123456", fontSize: 22, style: "serif", opacity: 1, italic: false, letterSpacing: 3 };
function fixture() {
  const options = { perspectiveMode: "author" as "author" | "pov", enabled: true, currentMap: map,
    doc: { ...createClientEmptyWorldMap(), maps: [map,other], annotations: { [map.id]: [secret], [other.id]: [] } },
    onExecuteCommand: vi.fn<(command: MapCommand) => void>(), onActivate: vi.fn() };
  return options;
}

describe("Phaser 作者地图标注", () => {
  it("作者只读取当前图，即使编辑工具关闭；角色既无存量也无草图，先前手势回调不可写入", () => {
    const options = fixture();
    const { result, rerender } = renderHook((props) => usePhaserAtlasAnnotations(props), { initialProps: { ...options, enabled: false } });
    expect(result.current.annotations).toBe(options.doc.annotations[map.id]); expect(result.current.editable).toBe(false);
    rerender(options); act(() => result.current.setTool("stamp"));
    const stale = result.current.onPoint;
    rerender({ ...options, perspectiveMode: "pov" });
    expect(result.current.annotations).toEqual([]); expect(result.current.draft).toBeNull(); expect(result.current.tool).toBeNull();
    act(() => { expect(stale(a)).toBe(false); result.current.setTool("text"); expect(result.current.onPoint(a)).toBe(false); });
    rerender({ ...options, currentMap: other });
    act(() => { expect(stale(a)).toBe(false); });
    expect(result.current.annotations).toEqual([]); expect(options.onExecuteCommand).not.toHaveBeenCalled();
  });
  it("笔与图形拖动仅改草图，松开每次一个可撤销的合法命令并沿用旧图像素坐标", () => {
    const opts = fixture(); const { result } = renderHook(() => usePhaserAtlasAnnotations(opts));
    act(() => result.current.setTool("pen"));
    act(() => { result.current.onDrag("start", a); result.current.onDrag("move", b); });
    expect(opts.onExecuteCommand).not.toHaveBeenCalled();
    expect(result.current.draft).toMatchObject({ kind: "stroke", points: [[320,400], [1120,240]] });
    act(() => result.current.onDrag("end", b));
    expect(result.current.draft).toBeNull();
    act(() => result.current.setTool("shape"));
    act(() => { result.current.onDrag("start", b); result.current.onDrag("move", a); result.current.onDrag("cancel", a); });
    expect(opts.onExecuteCommand).toHaveBeenCalledTimes(1);
    act(() => { result.current.onDrag("start", b); result.current.onDrag("end", a); });
    for (const [cmd] of opts.onExecuteCommand.mock.calls) {
      const next = cmd.redo(opts.doc), added = next.annotations[map.id]!.at(-1)!;
      expect(WorldMapAnnotationSchema.safeParse(added).success).toBe(true);
      if (added.kind === "shape") expect(added).toMatchObject({ shapeType: "rect", x:1120, y:240, width:-800, height:160 });
      expect(cmd.undo(next).annotations).toEqual(opts.doc.annotations);
    }
    expect(opts.onExecuteCommand).toHaveBeenCalledTimes(2);
  });
  it("图章尊重选择，橡皮命中现有标注；无效坐标不产生命令", () => {
    const opts = fixture(); const { result } = renderHook(() => usePhaserAtlasAnnotations(opts));
    act(() => { result.current.setTool("stamp"); result.current.setStampKind("castle"); result.current.setStampScale(1.5); });
    act(() => { result.current.onPoint({ u: 5, v: NaN }); result.current.onPoint(b); });
    const add = opts.onExecuteCommand.mock.calls[0]![0];
    expect(add.redo(opts.doc).annotations[map.id]?.at(-1)).toMatchObject({ kind: "stamp", stampKind: "castle", x:1120, y:240, scale:1.5 });
    act(() => result.current.setTool("eraser")); act(() => result.current.onPoint(a));
    const remove = opts.onExecuteCommand.mock.calls[1]![0];
    expect(remove.redo(opts.doc).annotations[map.id]).toEqual([]);
    expect(remove.undo(remove.redo(opts.doc)).annotations).toEqual(opts.doc.annotations);
  });
  it("单击能落墨，满额后拒绝新标注、仍允许擦除", () => {
    const opts = fixture();
    const { result, rerender } = renderHook((props) => usePhaserAtlasAnnotations(props), { initialProps: opts });
    act(() => result.current.setTool("pen")); act(() => result.current.onPoint(a));
    const dot = opts.onExecuteCommand.mock.calls[0]![0].redo(opts.doc).annotations[map.id]!.at(-1);
    expect(dot).toMatchObject({ kind: "stroke", points: [[320,400],[320,400]] });
    rerender({ ...opts, doc: { ...opts.doc, annotations: { ...opts.doc.annotations, [map.id]: Array(2000).fill(secret) } } });
    act(() => result.current.onPoint(b)); expect(result.current.message).toContain("2000");
    expect(opts.onExecuteCommand).toHaveBeenCalledTimes(1);
    act(() => result.current.setTool("eraser")); act(() => result.current.onPoint(a));
    expect(opts.onExecuteCommand).toHaveBeenCalledTimes(2);
  });
  it("文字显式落字、空白无效、提交去首尾空格", () => {
    const opts = fixture();
    function Fixture() {
      const tools = usePhaserAtlasAnnotations(opts);
      return <><PhaserAtlasAnnotations tools={tools}/><button onClick={() => tools.onPoint(a)}>画布落点</button></>;
    }
    render(<Fixture/>); fireEvent.click(screen.getByRole("button", { name:"文字" })); fireEvent.click(screen.getByText("画布落点"));
    const input = screen.getByRole("textbox", { name:"标注文字" }); fireEvent.change(input, { target:{ value:"   " } });
    expect((screen.getByText("落字") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input,{ target:{ value:"  北城门  " } }); expect(opts.onExecuteCommand).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("落字"));
    expect(opts.onExecuteCommand.mock.calls[0]![0].redo(opts.doc).annotations[map.id]?.at(-1)).toMatchObject({ text:"北城门", x:320,y:400 });
    expect(screen.queryByRole("textbox")).toBeNull();
  });
  it("点绘多边形需三个不同顶点，切图丢弃未提交草图", () => {
    const opts = fixture(); const { result, rerender } = renderHook((props) => usePhaserAtlasAnnotations(props), { initialProps:opts });
    act(() => { result.current.setTool("shape"); result.current.setShapeType("polygon"); });
    act(() => { result.current.onPoint(a); result.current.onPoint(a); result.current.onPoint(b); result.current.finishPolygon(); });
    expect(result.current.polygonPoints).toBe(2); expect(opts.onExecuteCommand).not.toHaveBeenCalled();
    act(() => { result.current.onPoint({u:0.5,v:0.9}); result.current.finishPolygon(); });
    const ann = opts.onExecuteCommand.mock.calls[0]![0].redo(opts.doc).annotations[map.id]?.at(-1);
    expect(ann).toMatchObject({kind:"shape",shapeType:"polygon",points:[[320,400],[1120,240],[800,720]]});
    act(() => result.current.onPoint(a)); rerender({ ...opts, currentMap:other }); expect(result.current.draft).toBeNull();
  });
  it("清空仅当前图，需就地确认且可整步撤销；取消、改图或失权不写入", () => {
    const opts = fixture();
    opts.doc.annotations[other.id] = [{ ...secret, id: "other-text" }];
    function Fixture(props: typeof opts) { return <PhaserAtlasAnnotations tools={usePhaserAtlasAnnotations(props)} />; }
    const view = render(<Fixture {...opts} />);
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    click("清空本图标注"); click("保留标注"); expect(opts.onExecuteCommand).not.toHaveBeenCalled();
    click("清空本图标注"); view.rerender(<Fixture {...opts} currentMap={other} />);
    expect(screen.queryByRole("button", { name: "确认清空" })).toBeNull();
    click("清空本图标注"); view.rerender(<Fixture {...opts} perspectiveMode="pov" />);
    expect(screen.queryByRole("button", { name: "确认清空" })).toBeNull(); expect(opts.onExecuteCommand).not.toHaveBeenCalled();
    view.rerender(<Fixture {...opts} />); click("清空本图标注"); click("确认清空");
    const cmd = opts.onExecuteCommand.mock.calls[0]![0], next = cmd.redo(opts.doc);
    expect(next.annotations[map.id]).toEqual([]); expect(next.annotations[other.id]).toEqual(opts.doc.annotations[other.id]);
    expect(cmd.undo(next).annotations).toEqual(opts.doc.annotations);
  });
  it("标注与草图纹理独立缓存，同一快照不重绘；换视角用空集合清除敏感标注", () => {
    const ctx = { clearRect:vi.fn(), save:vi.fn(), restore:vi.fn(), measureText:() => ({width:12}), fillText:vi.fn(), strokeText:vi.fn() };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ctx as unknown as CanvasRenderingContext2D);
    const canvas = document.createElement("canvas"), draftCanvas = document.createElement("canvas");
    const items = [secret]; expect(paintPhaserAnnotations(canvas, items, false)).toBe(true);
    expect(ctx.fillText).toHaveBeenCalled(); expect(paintPhaserAnnotations(canvas, items, false)).toBe(false);
    expect(paintPhaserAnnotations(draftCanvas, [],false)).toBe(true);
    expect(paintPhaserAnnotations(canvas,items,true)).toBe(true);
    expect(paintPhaserAnnotations(canvas,[],true)).toBe(true);
    expect(ctx.clearRect).toHaveBeenCalledTimes(4);
  });
});
