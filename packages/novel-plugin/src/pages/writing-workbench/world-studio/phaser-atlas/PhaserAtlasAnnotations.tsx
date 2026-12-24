import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { MAP_TOOL_DEFINITIONS, type MapCanvasTool } from "../MapDrawingToolbar";
import { drawAnnotationsToCanvas, hitTestAnnotation, MAP_SHAPE_META, MAP_STAMP_LIBRARY } from "../map-drawing-kit";
import { createAddAnnotationCommand, createClearAnnotationsCommand, createRemoveAnnotationCommand, type MapCommand } from "../useMapCommandHistory";
import {
  getPlane2DCanvasSize, pos2DToCanvas, type MapNode, type MapShapeType, type MapStampKind,
  type Pos2D, type WorldAtlasDocument, type WorldMapAnnotation, type WorldMapShapeAnnotation, type WorldMapTextAnnotation,
} from "../world-map-client-types";

type AnnotationTool = Extract<MapCanvasTool, "pen" | "shape" | "stamp" | "text" | "eraser">;
type Point = [number, number];
const choices = MAP_TOOL_DEFINITIONS.filter((t): t is typeof t & { id: AnnotationTool } => t.group === "draw");
const EMPTY: readonly WorldMapAnnotation[] = [];
const MAX_POINTS = 2000;
const MAX_POLYGON = 200;
const MAX_ANNOTATIONS = 2000;
const textStyles = { serif: "古卷宋体", banner: "卷轴铭牌", sans: "现代无衬线" } as const;
const id = (kind: string) => `${kind}-${crypto.randomUUID()}`;

interface PaintSnapshot {
  items: readonly WorldMapAnnotation[]; width: number; height: number; dark: boolean;
}
const painted = new WeakMap<HTMLCanvasElement, PaintSnapshot>();
/** 舞台分别持有存量、草图两张透明纹理。相机只变换纹理，不参与位图绘制。 */
export function paintPhaserAnnotations(canvas: HTMLCanvasElement, items: readonly WorldMapAnnotation[], isDark: boolean): boolean {
  const { width, height } = canvas;
  const prev = painted.get(canvas);
  if (prev?.items === items && prev.width === width && prev.height === height && prev.dark === isDark) return false;
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  ctx.clearRect(0, 0, width, height);
  drawAnnotationsToCanvas(ctx, canvas, items, isDark);
  painted.set(canvas, { items, width, height, dark: isDark });
  return true;
}

interface AnnotationOptions {
  perspectiveMode: "author" | "pov";
  enabled: boolean;
  currentMap: MapNode;
  doc: Pick<WorldAtlasDocument, "annotations">;
  onExecuteCommand?: (cmd: MapCommand) => void;
  onActivate?: () => void;
}
function shape(point: Point, shapeType: MapShapeType, color: string, size: number): WorldMapShapeAnnotation {
  return { id: id("shape"), kind: "shape", shapeType, x: point[0], y: point[1], width: 0, height: 0,
    color, strokeWidth: Math.max(1.5, Math.min(12, size / 2)), opacity: 0.9, roughness: 1.3,
    seed: Math.floor(Math.random() * 100000) + 1, ...(shapeType === "polygon" ? { points: [point] } : {}) };
}
function appendPolygon(draft: WorldMapShapeAnnotation, p: Point): WorldMapShapeAnnotation {
  const points = [...(draft.points ?? []), p];
  const xs = points.map(([x]) => x), ys = points.map(([, y]) => y);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { ...draft, x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y, points };
}

export function usePhaserAtlasAnnotations({ perspectiveMode, enabled, doc, currentMap, onExecuteCommand, onActivate }: AnnotationOptions) {
  // 标注不具备按章/角色披露元数据；不得用作者的自由文字或图章穿透角色视角。
  const author = perspectiveMode === "author" && currentMap.frame.kind === "2d";
  const annotations = author ? doc.annotations[currentMap.id] ?? EMPTY : EMPTY;
  const editable = author && enabled && !!onExecuteCommand;
  const { width, height } = getPlane2DCanvasSize(currentMap);
  const [selected, select] = useState<AnnotationTool | null>(null);
  const tool = editable ? selected : null;
  const [color, setColor] = useState("#8b3a2b");
  const [size, setSize] = useState(6);
  const [shapeType, chooseShape] = useState<MapShapeType>("rect");
  const [stampKind, setStampKind] = useState<MapStampKind>("mountain");
  const [stampScale, setStampScale] = useState(1);
  const [textStyle, setTextStyle] = useState<WorldMapTextAnnotation["style"]>("serif");
  const [pending, setPending] = useState<WorldMapAnnotation | null>(null);
  const live = useRef<WorldMapAnnotation | null>(null);
  const [message, notify] = useState("");
  function put(ann: WorldMapAnnotation | null) { live.current = ann; setPending(ann); }
  function cancel() { put(null); notify(""); }
  // 舞台可能仍持有前一地图/视角的回调；布局阶段撤销旧会话，包括卸载后的延迟事件。
  const context = useMemo(() => ({ editable }), [currentMap.id, editable, perspectiveMode]);
  const activeContext = useRef<typeof context | null>(null);
  useLayoutEffect(() => {
    activeContext.current = context;
    cancel(); select(null);
    return () => { activeContext.current = null; };
  }, [context]);
  const canEditNow = () => context.editable && activeContext.current === context;
  function setTool(next: AnnotationTool | null) {
    if (next && !canEditNow()) return;
    if (next) onActivate?.();
    cancel(); select(next);
  }
  function setShapeType(next: MapShapeType) { cancel(); chooseShape(next); }
  function point(p: Pos2D): Point | null {
    if (!(p.u >= 0 && p.u <= 1 && p.v >= 0 && p.v <= 1)) return null;
    const v = pos2DToCanvas(p, width, height);
    return [v.x, v.y];
  }
  function commit(ann: WorldMapAnnotation, label: string) {
    if (!canEditNow()) return;
    if (annotations.length >= MAX_ANNOTATIONS) { notify("本图已有 2000 条标注，请先擦除不需要的标注。"); return; }
    onExecuteCommand?.(createAddAnnotationCommand(currentMap.id, ann, label)); cancel();
  }
  // 清空只接受作者刚确认的这份快照；确认期间切图、失权或新增标注都应作废。
  const latestAnnotations = useRef(annotations);
  useLayoutEffect(() => { latestAnnotations.current = annotations; }, [annotations]);
  function clearAnnotations(confirmed: readonly WorldMapAnnotation[]) {
    if (!canEditNow() || !confirmed.length || confirmed !== latestAnnotations.current) return;
    onExecuteCommand?.(createClearAnnotationsCommand(currentMap.id, confirmed)); cancel();
  }
  function finishPolygon() {
    const ann = live.current;
    if (tool === "shape" && ann?.kind === "shape" && ann.shapeType === "polygon" && (ann.points?.length ?? 0) >= 3) commit(ann, "绘制多边形");
  }
  function setText(value: string) {
    const ann = live.current;
    if (tool === "text" && ann?.kind === "text") put({ ...ann, text: value.slice(0,160) });
  }
  function finishText() {
    const ann = live.current;
    if (tool === "text" && ann?.kind === "text" && ann.text.trim()) commit({ ...ann, text: ann.text.trim(), color, style: textStyle }, "添加文字标注");
  }
  function onPoint(pos: Pos2D): boolean {
    if (!tool || !canEditNow()) return false;
    const p = point(pos);
    if (!p) return true;
    const [x,y] = p;
    if (tool === "eraser") {
      const hit = hitTestAnnotation(annotations, x, y, 16);
      if (hit) onExecuteCommand?.(createRemoveAnnotationCommand(currentMap.id, hit, annotations.indexOf(hit)));
    } else if (tool === "pen") {
      // 单击落墨仍沿用双点笔触格式，不新增标注种类。
      commit({ kind: "stroke", id: id("stroke"), points: [p, p], color, size, opacity: 0.9, tool: "pen" }, "绘制墨点");
    } else if (tool === "stamp") {
      commit({ kind: "stamp", id: id("stamp"), x, y, stampKind, scale: stampScale, rotation: 0, opacity: 0.95, color }, "放置舆图图章");
    } else if (tool === "text") {
      const previous = live.current;
      put({ id: previous?.kind === "text" ? previous.id : id("text"), kind: "text", x, y, text: previous?.kind === "text" ? previous.text : "",
        fontSize: 22, color, style: textStyle, italic: false, letterSpacing: 3, opacity: 0.92 });
    } else if (tool === "shape" && shapeType === "polygon") {
      const previous = live.current;
      if (previous?.kind !== "shape" || previous.shapeType !== "polygon") put(shape(p, shapeType, color, size));
      else if ((previous.points?.length ?? 0) >= MAX_POLYGON) notify("已达 200 个顶点，请闭合多边形。");
      else if (!previous.points?.some(([px,py]) => px === x && py === y)) put(appendPolygon(previous, p));
    }
    return true;
  }
  function onDrag(phase: "start" | "move" | "end" | "cancel", pos: Pos2D): boolean {
    if (!tool || !canEditNow()) return false;
    if (tool !== "pen" && (tool !== "shape" || shapeType === "polygon")) return true;
    if (phase === "cancel") { cancel(); return true; }
    const p = point(pos), ann = live.current;
    if (phase === "start") {
      if (!p) { cancel(); return true; }
      put(tool === "shape" ? shape(p, shapeType, color, size) : {
        kind: "stroke", id: id("stroke"), tool: "pen", color, size, opacity: 0.9, points: [p],
      });
    } else if (ann?.kind === "stroke") {
      const last = ann.points[ann.points.length - 1]!;
      let next = ann;
      if (p && Math.hypot(p[0] - last[0], p[1] - last[1]) >= 0.75) {
        // 超长笔迹降采样而非截掉笔尾，保持命令符合 2000 点文档上限。
        const points = ann.points.length >= MAX_POINTS ? ann.points.filter((_, i) => i % 2 === 0) : ann.points;
        next = { ...ann, points: [...points, p] };
      }
      if (phase === "end") { if (next.points.length >= 2) commit(next, "绘制笔触"); else cancel(); }
      else if (next !== ann) put(next);
    } else if (ann?.kind === "shape") {
      const next = p ? { ...ann, width: p[0] - ann.x, height: p[1] - ann.y } : ann;
      if (phase === "end") { if (Math.hypot(next.width, next.height) > 4) commit(next, "绘制图形"); else cancel(); }
      else put(next);
    }
    return true;
  }
  const draft = useMemo<WorldMapAnnotation | null>(() => {
    if (!editable || !pending) return null;
    if (pending.kind === "text") return { ...pending, text: pending.text || "文字落点", color, style: textStyle };
    if (pending.kind === "shape" && pending.shapeType === "polygon" && pending.points && pending.points.length < 3) {
      const [start, end = start] = pending.points;
      if (start && end) return { ...pending, shapeType: "line", x: start[0], y: start[1], width: end[0] - start[0] || 0.01, height: end[1] - start[1] };
    }
    return pending;
  }, [editable, pending, color, textStyle]);
  const text = editable && pending?.kind === "text" ? pending.text : "";
  const polygonPoints = editable && pending?.kind === "shape" && pending.shapeType === "polygon" ? pending.points?.length ?? 0 : 0;
  return { tool, setTool, cancel, editable, annotations, clearAnnotations, mapId: currentMap.id, draft, width, height, onPoint, onDrag, message, color, setColor,
    size, setSize, shapeType, setShapeType, stampKind, setStampKind, stampScale, setStampScale, text, setText,
    textStyle, setTextStyle, finishText, polygonPoints, finishPolygon };
}

function ClearMapAnnotations({ tools: t }: { tools: ReturnType<typeof usePhaserAtlasAnnotations> }) {
  const [requested, setRequested] = useState<readonly WorldMapAnnotation[] | null>(null);
  if (!t.annotations.length) return null;
  if (requested !== t.annotations) return <Button variant="ghost" onClick={() => setRequested(t.annotations)}>清空本图标注</Button>;
  return <div role="group" aria-label="清空标注确认" className="flex flex-wrap items-center gap-1">
    <span className="px-1 text-xs tabular-nums">清空本图 {requested.length} 处标注？可撤销。</span>
    <Button variant="destructive" onClick={() => { setRequested(null); t.clearAnnotations(requested); }}>确认清空</Button>
    <Button variant="ghost" onClick={() => setRequested(null)}>保留标注</Button>
  </div>;
}

export function PhaserAtlasAnnotations({ tools: t }: { tools: ReturnType<typeof usePhaserAtlasAnnotations> }) {
  if (!t.editable) return null;
  const hasColor = t.tool && t.tool !== "eraser";
  const canSize = t.tool === "pen" || t.tool === "shape";
  return <section data-slot="phaser-atlas-annotations" aria-label="地图标注" className="pointer-events-auto flex max-w-full flex-col gap-1 rounded-lg bg-popover/95 p-1 text-popover-foreground shadow-sm">
    <ToggleGroup aria-label="标注工具" spacing={0} className="max-w-full flex-wrap" value={t.tool ? [t.tool] : []} onValueChange={(v) => t.setTool(choices.find((i) => i.id === v[0])?.id ?? null)}>
      {choices.map(({ id, icon: Icon, label }) => <ToggleGroupItem key={id} value={id} aria-label={label} title={label}><Icon aria-hidden />{label}</ToggleGroupItem>)}
    </ToggleGroup>
    <ClearMapAnnotations key={t.mapId} tools={t} />
    {t.tool && <div className="flex flex-wrap items-center gap-2 px-1 text-xs">
      {hasColor && <label>墨色 <input aria-label="标注颜色" type="color" className="size-8 align-middle" value={t.color} onChange={(e) => t.setColor(e.target.value)} /></label>}
      {canSize && <label className="flex items-center gap-1">粗细<input aria-label="笔触粗细" type="range" min={2} max={32} value={t.size} className="w-20 accent-primary" onChange={(e) => t.setSize(e.target.valueAsNumber)} /><span className="tabular-nums">{t.size}</span></label>}
      {t.tool === "shape" && <><label>形状 <select className="h-8 bg-muted" value={t.shapeType} onChange={(e) => t.setShapeType(e.target.value as MapShapeType)}>{Object.entries(MAP_SHAPE_META).map(([k,v]) => <option key={k} value={k}>{v.label}</option>)}</select></label>
        {t.shapeType === "polygon" && <Button variant="secondary" onClick={t.finishPolygon} disabled={t.polygonPoints < 3}>闭合多边形</Button>}</>}
      {t.tool === "stamp" && <><label>图章 <select className="h-8 bg-muted" value={t.stampKind} onChange={(e) => t.setStampKind(e.target.value as MapStampKind)}>{MAP_STAMP_LIBRARY.map((s) => <option key={s.kind} value={s.kind}>{s.label}</option>)}</select></label>
        <label className="flex items-center gap-1">缩放<input aria-label="图章缩放" type="range" min={0.5} max={2.6} step={0.1} className="w-16 accent-primary" value={t.stampScale} onChange={(e) => t.setStampScale(e.target.valueAsNumber)} /><span className="tabular-nums">{t.stampScale.toFixed(1)}×</span></label></>}
      {t.tool === "text" && <label>字样 <select className="h-8 bg-muted" value={t.textStyle} onChange={(e) => t.setTextStyle(e.target.value as typeof t.textStyle)}>{Object.entries(textStyles).map(([k,v]) => <option key={k} value={k}>{v}</option>)}</select></label>}
    </div>}
    {t.draft?.kind === "text" && <form className="flex flex-wrap items-center gap-1" onSubmit={(e) => { e.preventDefault(); t.finishText(); }}>
      <input aria-label="标注文字" placeholder="输入标注文字" autoFocus maxLength={160} className="h-8 min-w-0 rounded-md bg-muted px-2 text-sm" value={t.text} onChange={(e) => t.setText(e.target.value)} onKeyDown={(e) => { if (e.nativeEvent.isComposing && e.key === "Enter") e.preventDefault(); }} />
      <Button type="submit" variant="secondary" disabled={!t.text.trim()}>落字</Button><Button type="button" variant="ghost" onClick={t.cancel}>取消</Button>
    </form>}
    {t.tool && <p role="status" className="px-1 text-xs text-muted-foreground">{t.message || (t.tool === "text" ? "点击地图定位文字，输入后落字。" : t.tool === "stamp" ? "点击地图盖章。" : t.tool === "eraser" ? "点击擦除最上层标注。" : t.tool === "shape" && t.shapeType === "polygon" ? `逐点绘制，已选 ${t.polygonPoints} 个顶点。` : "按住拖动，松开完成。")}</p>}
  </section>;
}
