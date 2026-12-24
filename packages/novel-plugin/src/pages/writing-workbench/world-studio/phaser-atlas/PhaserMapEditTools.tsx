import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Hand, MapPinPlus, MousePointer2, Pentagon, Redo2, Route, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { TerrainGenerationParams, TerrainHeightPatch } from "../../../../engine/world-map/terrain";
import { MAP_STAMP_BY_KIND } from "../map-drawing-kit";
import { createAddLocationCommand, createAddEdgeCommand, createAddZoneCommand, type MapCommand } from "../useMapCommandHistory";
import { isPos2D, resolveFactionColor, type MapNode, type Pos2D, type WorldAtlasDocument } from "../world-map-client-types";
import { readTerrainParamsForMap } from "./terrain-static";

export type PhaserMapEditTool = "select" | "pan" | "location" | "route" | "zone" | "raise" | "lower";
export type PhaserMapEditPreview = {
  readonly kind: "route" | "zone" | "brush";
  readonly points: readonly Pos2D[];
  readonly radius?: number;
  readonly patches?: readonly TerrainHeightPatch[];
};

export interface PhaserMapEditOptions {
  readonly enabled: boolean;
  readonly doc: WorldAtlasDocument;
  readonly currentMap: MapNode;
  readonly onExecuteCommand?: (command: MapCommand) => void;
  readonly onSaveTerrainParams?: (params: TerrainGenerationParams) => void;
  readonly onSelectionChange?: (selection: { kind: "edge" | "location"; id: string }) => void;
  readonly canUndo?: boolean;
  readonly canRedo?: boolean;
  readonly onUndo?: () => void;
  readonly onRedo?: () => void;
}

const BRUSHES = { 小: { radius: 0.045, delta: 12 }, 中: { radius: 0.085, delta: 16 }, 大: { radius: 0.145, delta: 22 } } as const;
const brushSizes = Object.keys(BRUSHES) as (keyof typeof BRUSHES)[];
const isBrush = (tool: PhaserMapEditTool) => tool === "raise" || tool === "lower";
const valid = (p: Pos2D) => p.u >= 0 && p.u <= 1 && p.v >= 0 && p.v <= 1;
const same = (a: Pos2D, b: Pos2D) => a.u === b.u && a.v === b.v;
const author = { source: "author", status: "confirmed" } as const;

function area(points: readonly Pos2D[]) {
  return Math.abs(points.reduce((sum, a, i) => {
    const b = points[(i + 1) % points.length]!;
    return sum + a.u * b.v - a.v * b.u;
  }, 0)) / 2;
}

function zoneIssue(points: readonly Pos2D[]): string | null {
  if (points.length < 3) return "至少需要三个顶点。";
  const turn = (a: Pos2D, b: Pos2D, c: Pos2D) => (b.u - a.u) * (c.v - a.v) - (b.v - a.v) * (c.u - a.u);
  for (let i = 0; i < points.length; i++) {
    const a = points[i]!, b = points[(i + 1) % points.length]!;
    for (let j = i + 2; j < points.length; j++) {
      if (i === 0 && j === points.length - 1) continue;
      const c = points[j]!, d = points[(j + 1) % points.length]!;
      if (Math.max(a.u, b.u) < Math.min(c.u, d.u) || Math.max(c.u, d.u) < Math.min(a.u, b.u)
        || Math.max(a.v, b.v) < Math.min(c.v, d.v) || Math.max(c.v, d.v) < Math.min(a.v, b.v)) continue;
      if (turn(a, b, c) * turn(a, b, d) <= 0 && turn(c, d, a) * turn(c, d, b) <= 0) return "边界交叉，请按边界顺序重新选点。";
    }
  }
  return area(points) < 1e-10 ? "顶点未围成有效面积，请重新选点。" : null;
}

type Stroke = TerrainHeightPatch[];
interface Draft { start: string | null; vertices: Pos2D[]; strokes: Stroke[]; future: Stroke[]; active: Stroke | null }
const empty = (): Draft => ({ start: null, vertices: [], strokes: [], future: [], active: null });

/** 舞台只传入归一化落点与命中的地点 ID；工具独占笔势，直到显式提交才改变文档。 */
export function usePhaserMapEditTools(options: PhaserMapEditOptions) {
  const { currentMap, doc, onExecuteCommand, onSaveTerrainParams } = options;
  const enabled = options.enabled && currentMap.frame.kind === "2d";
  const [tool, setToolState] = useState<PhaserMapEditTool>("select");
  const [brushSize, setBrushSize] = useState<keyof typeof BRUSHES>("中");
  const [chosenFaction, setFactionId] = useState("");
  const faction = doc.factions.find((item) => item.id === chosenFaction) ?? doc.factions[0];
  const [hover, setHover] = useState<Pos2D | null>(null);
  const [message, notify] = useState("");
  const [draft, setDraft] = useState<Draft>(empty);
  // 一帧内可能连续收到 start/move/end，回调不能依赖上一帧的 React 快照。
  const live = useRef(draft);
  function update(next: Draft) { live.current = next; setDraft(next); }
  const canExecute = !!onExecuteCommand, canSaveTerrain = !!onSaveTerrainParams;
  const context = useMemo(() => ({ enabled }), [currentMap.id, currentMap.activeVersionId, enabled, canExecute, canSaveTerrain]);
  const activeContext = useRef<typeof context | null>(null);
  const canEditNow = () => context.enabled && activeContext.current === context;
  useLayoutEffect(() => {
    activeContext.current = context;
    update(empty()); setHover(null); notify(""); setToolState("select");
    return () => { activeContext.current = null; };
  }, [context]);

  const terrain = currentMap.kind === "terrain-2d" && !!onSaveTerrainParams;
  const baseTerrain = useMemo(() => terrain ? readTerrainParamsForMap(currentMap) : null, [terrain, currentMap]);
  const terrainDraft = useMemo(() => enabled && baseTerrain && draft.strokes.length
    ? { ...baseTerrain, patches: [...baseTerrain.patches, ...draft.strokes.flat()] } : null,
  [enabled, baseTerrain, draft.strokes]);
  const versionLimit = currentMap.versions.length >= 60;
  const invalidZone = useMemo(() => zoneIssue(draft.vertices), [draft.vertices]);
  const brush = BRUSHES[brushSize];
  const loc = (id: string | null | undefined) => {
    const p = id ? doc.locations.find((it) => it.id === id)?.placement : undefined;
    return p?.mapId === currentMap.id && isPos2D(p.pos) && valid(p.pos) ? p.pos : null;
  };
  function setTool(next: PhaserMapEditTool) {
    if (!canEditNow() || (isBrush(next) && !terrain) || ((next === "zone" || next === "route" || next === "location") && !onExecuteCommand) || next === tool) return;
    update({ ...empty(), strokes: live.current.strokes, future: live.current.future }); setHover(null); notify(""); setToolState(next);
  }
  function cancel() { update(empty()); setHover(null); notify(""); }
  function onHover(point: Pos2D | null) {
    if (enabled && (tool === "route" || tool === "zone" || isBrush(tool))) setHover(point && valid(point) ? point : null);
  }
  function patch(pos: Pos2D): TerrainHeightPatch {
    return { ...pos, radius: brush.radius, delta: tool === "raise" ? brush.delta : -brush.delta };
  }
  function onPoint(pos: Pos2D, locationId?: string | null) {
    if (!canEditNow() || tool === "select") return false;
    if (!valid(pos)) return true;
    const d = live.current;
    if (tool === "location" && onExecuteCommand) {
      if (locationId) {
        if (loc(locationId)) options.onSelectionChange?.({ kind: "location", id: locationId });
        return true;
      }
      if (doc.locations.length >= 2000) { notify("地点已达 2000 个上限，不能再添加地点。"); return true; }
      const id = `loc-${crypto.randomUUID()}`;
      onExecuteCommand(createAddLocationCommand({ id, name: `新地点 ${doc.locations.length + 1}`, kind: "custom",
        ...(currentMap.representsLocationId ? { parentLocationId: currentMap.representsLocationId } : {}),
        placement: { mapId: currentMap.id, pos, source: "author" }, provenance: author }));
      options.onSelectionChange?.({ kind: "location", id });
      setTool("select");
    } else if (isBrush(tool)) {
      if (terrain && !versionLimit && !d.active) update({ ...d, future: [], strokes: [...d.strokes, [patch(pos)]] });
    } else if (tool === "zone") {
      if (!faction || !onExecuteCommand) return true;
      if (d.vertices.length >= 400) { notify("区域最多支持 400 个顶点，请闭合区域。"); return true; }
      if (!d.vertices.some((p) => same(p, pos))) update({ ...d, vertices: [...d.vertices, pos] });
    } else if (tool === "route" && onExecuteCommand) {
      if (doc.edges.length >= 4000) { notify("路线已达 4000 条上限，请先移除不需要的路线。"); return true; }
      const end = loc(locationId);
      if (!end || !locationId) { notify("请选择本图已落位的地点。"); return true; }
      const start = loc(d.start);
      if (!start || !d.start) { update({ ...d, start: locationId }); notify(""); return true; }
      if (d.start === locationId) { notify("请选择另一个地点作为终点。"); return true; }
      if (doc.edges.some((e) => (e.fromLocationId === d.start && e.toLocationId === locationId) || (e.fromLocationId === locationId && e.toLocationId === d.start))) {
        notify("两地已有路线，请选择其他终点。"); return true;
      }
      const extent = currentMap.frame.kind === "2d" && currentMap.frame.extentKm;
      const distance = extent ? Math.max(1, Math.round(Math.hypot((end.u-start.u)*extent.w, (end.v-start.v)*extent.h)*10)/10) : 50;
      const id = `edge-${crypto.randomUUID()}`;
      onExecuteCommand(createAddEdgeCommand({ id, fromLocationId: d.start, toLocationId: locationId, bidirectional: true, distance, terrain: "road", provenance: author }));
      options.onSelectionChange?.({ kind: "edge", id }); update({ ...d, start: null }); notify("");
    }
    return true;
  }
  function onDrag(phase: "start" | "move" | "end" | "cancel", pos: Pos2D) {
    if (!canEditNow() || !isBrush(tool) || !terrain) return false;
    const d = live.current;
    if (phase === "cancel") { if (d.active) update({ ...d, active: null }); return true; }
    if (versionLimit) return true;
    if (phase === "start") { if (valid(pos)) update({ ...d, active: [patch(pos)] }); return true; }
    if (!d.active) return true;
    const stroke = [...d.active];
    const last = stroke[stroke.length - 1]!;
    if (valid(pos) && baseTerrain) {
      const params = baseTerrain;
      const distance = Math.hypot((pos.u - last.u)*params.width, (pos.v - last.v)*params.height);
      const step = brush.radius * Math.min(params.width, params.height) / 2;
      // 快速移动也覆盖整条路径；慢速设备或重复 move 不重复叠加高度。
      const steps = Math.floor(distance / step);
      for (let i = 1; i <= steps; i++) {
        const t = i * step / distance;
        stroke.push(patch({ u: last.u + (pos.u - last.u)*t, v: last.v + (pos.v - last.v)*t }));
      }
    }
    if (phase === "end") update({ ...d, future: [], strokes: [...d.strokes, stroke], active: null });
    else if (stroke.length !== d.active.length) update({ ...d, active: stroke });
    return true;
  }
  function finishZone() {
    const d = live.current;
    if (!canEditNow() || tool !== "zone" || !onExecuteCommand || !faction || zoneIssue(d.vertices) || doc.zones.length >= 600) return;
    onExecuteCommand(createAddZoneCommand({ id: `zone-${crypto.randomUUID()}`, mapId: currentMap.id, factionId: faction.id,
      label: `${faction.name}势力范围`, points: d.vertices, color: resolveFactionColor(faction), provenance: author }));
    update({ ...d, vertices: [] }); setHover(null); notify("");
  }
  function saveBrush() {
    const d = live.current;
    if (!canEditNow() || !terrain || !onSaveTerrainParams || versionLimit || d.active || !d.strokes.length) return;
    if (!baseTerrain) return;
    onSaveTerrainParams({ ...baseTerrain, patches: [...baseTerrain.patches, ...d.strokes.flat()] });
    update({ ...d, strokes: [], future: [] });
  }
  function undo() {
    const d = live.current;
    if (!canEditNow() || d.active) return;
    const last = d.strokes.at(-1);
    if (last) update({ ...d, strokes: d.strokes.slice(0, -1), future: [...d.future, last] });
    else if (options.canUndo) { update({ ...d, future: [] }); options.onUndo?.(); }
  }
  function redo() {
    const d = live.current;
    if (!canEditNow() || d.active) return;
    const last = d.future.at(-1);
    if (last) update({ ...d, strokes: [...d.strokes, last], future: d.future.slice(0, -1) });
    else if (!d.strokes.length && options.canRedo) options.onRedo?.();
  }
  const start = draft.start ? loc(draft.start) : null;
  let preview: PhaserMapEditPreview | null = null;
  if (enabled && tool === "route" && start) preview = { kind: "route", points: hover ? [start, hover] : [start] };
  if (enabled && tool === "zone" && draft.vertices.length) preview = { kind: "zone", points: hover ? [...draft.vertices, hover] : draft.vertices };
  if (enabled && isBrush(tool) && !versionLimit) {
    const patches = draft.strokes.flat().concat(draft.active ?? []);
    preview = { kind: "brush", points: hover ? [...patches, hover] : patches, patches, radius: brush.radius };
  }
  const zoneHint = !faction ? "此图尚无可选势力；先添加势力，再绘制其范围。"
    : doc.zones.length >= 600 ? "区域已达 600 个上限，请先移除不需要的区域。"
    : `已选 ${draft.vertices.length} 个顶点。${invalidZone ?? "可以闭合区域。"}`;
  const hint = message || (tool === "route" ? (start ? "选择终点，连接路线。" : "选择一个已落位的地点作为起点。")
    : tool === "pan" ? "拖动画布平移视野，不会移动地点。"
    : tool === "location" ? "点击图上空白处添加地点。"
    : tool === "zone" ? zoneHint
    : isBrush(tool) ? (versionLimit ? "地形版本已达 60 个，无法再保存笔刷版本。" : "点按或拖动修整地形，多笔可一起保存。") : "");
  return { tool, setTool, onPoint, onHover, onDrag, cancel, preview, enabled, terrain, hint, factions: doc.factions,
    factionId: faction?.id, setFactionId, brushSize, setBrushSize, finishZone, saveBrush, terrainDraft, undo, redo, strokeCount: draft.strokes.length,
    canSaveBrush: !draft.active && !versionLimit && draft.strokes.length > 0, canFinishZone: !!faction && !invalidZone && doc.zones.length < 600,
    canExecute: !!onExecuteCommand, canUndo: !draft.active && (!!draft.strokes.length || !!(options.canUndo && options.onUndo)),
    canRedo: !draft.active && (!!draft.future.length || (!draft.strokes.length && !!(options.canRedo && options.onRedo))) };
}

const choices = { select: "选择", pan: "平移", location: "地点", route: "路线", zone: "区域", raise: "抬高", lower: "压低" } as const;
const toolIds = Object.keys(choices) as PhaserMapEditTool[];
function ToolIcon({ tool }: { tool: PhaserMapEditTool }) {
  if (tool === "select") return <MousePointer2 aria-hidden />;
  if (tool === "pan") return <Hand aria-hidden />;
  if (tool === "location") return <MapPinPlus aria-hidden />;
  if (tool === "route") return <Route aria-hidden />;
  if (tool === "zone") return <Pentagon aria-hidden />;
  const stamp = MAP_STAMP_BY_KIND[tool === "raise" ? "mountain" : "lake"];
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>{stamp.strokes.map((d) => <path key={d} d={d} />)}</svg>;
}

export function PhaserMapEditTools({ tools: t }: { tools: ReturnType<typeof usePhaserMapEditTools> }) {
  if (!t.enabled) return null;
  return <section data-slot="phaser-map-edit-tools" aria-label="地图编辑工具" className="pointer-events-auto flex max-w-full flex-col gap-1 rounded-lg bg-popover/95 p-1 text-popover-foreground shadow-sm">
    <div className="flex flex-wrap items-center">
      <ToggleGroup aria-label="绘图工具" className="max-w-full flex-wrap" spacing={0} value={[t.tool]} onValueChange={(v) => { const id = toolIds.find((i) => i === v[0]); if (id) t.setTool(id); }}>
        {toolIds.filter((id) => !isBrush(id) || t.terrain).map((id) => <ToggleGroupItem key={id} value={id} aria-label={choices[id]} disabled={!t.canExecute && (id === "route" || id === "zone" || id === "location")}><ToolIcon tool={id} />{choices[id]}</ToggleGroupItem>)}
      </ToggleGroup>
      <Button variant="ghost" size="icon" aria-label="撤销地图编辑" disabled={!t.canUndo} onClick={t.undo}><Undo2 /></Button>
      <Button variant="ghost" size="icon" aria-label="重做地图编辑" disabled={!t.canRedo} onClick={t.redo}><Redo2 /></Button>
    </div>
    {t.tool === "zone" && <div className="flex flex-wrap items-center gap-1">
      {t.factionId && <label className="flex items-center gap-2 px-1 text-xs">所属势力<select className="h-8 rounded-md bg-muted px-1" value={t.factionId} onChange={(e) => t.setFactionId(e.target.value)}>{t.factions.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</select></label>}
      <Button variant="secondary" disabled={!t.canFinishZone} onClick={t.finishZone}>闭合区域</Button>
    </div>}
    {isBrush(t.tool) && <ToggleGroup spacing={0} aria-label="笔刷大小" value={[t.brushSize]} onValueChange={(v) => { const size = brushSizes.find((s) => s === v[0]); if (size) t.setBrushSize(size); }}>
      {brushSizes.map((s) => <ToggleGroupItem key={s} value={s} aria-label={`${s}笔刷`}>{s}</ToggleGroupItem>)}
    </ToggleGroup>}
    {(!!t.strokeCount || !!t.preview) && <div className="flex flex-wrap items-center">
      {!!t.strokeCount && <Button variant="secondary" disabled={!t.canSaveBrush} onClick={t.saveBrush}>保存地形版本<span className="tabular-nums">（{t.strokeCount} 笔）</span></Button>}
      <Button variant="ghost" onClick={t.cancel}>清空草图</Button>
    </div>}
    {t.hint && <p role="status" className="px-2 pb-1 text-xs text-muted-foreground tabular-nums">{t.hint}</p>}
  </section>;
}
