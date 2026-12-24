import { useMemo, useState } from "react";
import { GitBranchPlus } from "lucide-react";

import { Button } from "@/components/ui/button";
import { generateTerrainBundle } from "../../../../engine/world-map/terrain";
import { TerrainNewVersionDrawer, type TerrainNewVersionSubmitPayload } from "../views/TerrainNewVersionDrawer";
import type { TerrainSaveVersionOptions } from "../atlas-view-contracts";
import { isPos2D, type MapNode, type MapVersion, type WorldAtlasDocument } from "../world-map-client-types";
import { readTerrainParamsForMap } from "./terrain-static";

const supportsThematic = (kind: MapNode["kind"]) => kind === "terrain-2d" || kind === "picture-2d" || kind === "sketch-2d";
const tones = ["var(--chart-6)", "var(--chart-4)", "var(--chart-7)"] as const;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** 只从当前视角与章次允许显示的地点计算范围，避免未披露点通过图例或色阶暴露。 */
export function usePhaserTerrainThematic(doc: WorldAtlasDocument, currentMap: MapNode) {
  const [selection, setSelection] = useState<{ mapId: string; key: string } | null>(null);
  const key = selection?.mapId === currentMap.id ? selection.key : "";
  const placed = useMemo(() => supportsThematic(currentMap.kind) ? doc.locations.filter((loc) =>
    loc.placement?.mapId === currentMap.id && isPos2D(loc.placement.pos)) : [], [doc.locations, currentMap.id, currentMap.kind]);
  const keys = useMemo(() => {
    const found = new Set<string>();
    for (const loc of placed) for (const [name, value] of Object.entries(loc.attributes ?? {})) if (finite(value)) found.add(name);
    return [...found].sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [placed]);
  const active = keys.includes(key) ? key : "";
  const { locationColors, range } = useMemo(() => {
    const colors = new Map<string, string>();
    let min = Infinity, max = -Infinity;
    if (active) for (const loc of placed) {
      const value = loc.attributes?.[active];
      if (finite(value)) { min = Math.min(min, value); max = Math.max(max, value); }
    }
    if (min > max) return { locationColors: colors, range: null };
    for (const loc of placed) {
      const value = loc.attributes?.[active];
      if (!finite(value)) continue;
      // 与原地形视图相同的三段色阶；极值异号时避免差值溢出。
      const span = max - min;
      const ratio = min === max ? 0.5 : finite(span) ? (value - min) / span : (value / 2 - min / 2) / (max / 2 - min / 2);
      colors.set(loc.id, tones[ratio < 0.33 ? 0 : ratio < 0.66 ? 1 : 2]);
    }
    return { locationColors: colors, range: { min, max } };
  }, [placed, active]);
  return { keys, active, range, locationColors: locationColors as ReadonlyMap<string, string>,
    select: (next: string) => setSelection(next ? { mapId: currentMap.id, key: next } : null) };
}

export interface PhaserAtlasTerrainEditor {
  readonly doc: WorldAtlasDocument;
  readonly onSaveTerrainParams?: (params: TerrainNewVersionSubmitPayload["params"], options?: TerrainSaveVersionOptions) => void;
  readonly onActivateVersion?: (version: MapVersion) => void;
}

export interface PhaserAtlasTerrainControlsProps {
  readonly currentMap: MapNode;
  readonly thematic: ReturnType<typeof usePhaserTerrainThematic>;
  readonly editor?: PhaserAtlasTerrainEditor;
  /** 待提交的笔划不应被切换版本静默丢弃。 */
  readonly hasPendingStrokes?: boolean;
}

type TerrainEditor = NonNullable<PhaserAtlasTerrainControlsProps["editor"]>;

function VersionDrawer({ editor, map, close }: { editor: TerrainEditor; map: MapNode; close: () => void }) {
  const params = useMemo(() => readTerrainParamsForMap(map), [map]);
  const currentBundle = useMemo(() => generateTerrainBundle(params), [params]);
  return <TerrainNewVersionDrawer open onOpenChange={(open) => { if (!open) close(); }} doc={editor.doc}
    currentMap={map} currentParams={params} currentBundle={currentBundle} onActivateVersion={editor.onActivateVersion}
    onConfirmNewVersion={({ params: next, ...options }) => editor.onSaveTerrainParams?.(next, options)} />;
}

function VersionControls({ editor, map, pending }: { editor: TerrainEditor; map: MapNode; pending: boolean }) {
  const [open, setOpen] = useState(false);
  const canCreate = !!editor.onSaveTerrainParams && map.versions.length < 60;
  const current = map.activeVersionId ?? map.versions[0]?.versionId;
  return <>
    {canCreate && <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setOpen(true)}>
      <GitBranchPlus data-icon="inline-start" />地形版本</Button>}
    {!canCreate && editor.onActivateVersion && map.versions.length > 1 && <label className="flex items-center gap-1 text-xs">地形版本
      <select className="h-8 max-w-36 rounded-md bg-muted px-1" value={current} disabled={pending} onChange={(e) => {
        const version = map.versions.find((v) => v.versionId === e.target.value);
        if (version && version.versionId !== current) editor.onActivateVersion?.(version);
      }}>{map.versions.map((v) => <option key={v.versionId} value={v.versionId}>{v.label || v.versionId}</option>)}</select></label>}
    {map.versions.length >= 60 && <span className="text-xs text-muted-foreground">已达 60 个版本，可切回旧版。</span>}
    {pending && <span className="text-xs text-muted-foreground">请先保存笔划或清空草图，再切换地形版本。</span>}
    {open && canCreate && !pending && <VersionDrawer editor={editor} map={map} close={() => setOpen(false)} />}
  </>;
}

export function PhaserAtlasTerrainControls({ currentMap, thematic, editor, hasPendingStrokes = false }: PhaserAtlasTerrainControlsProps) {
  if (!supportsThematic(currentMap.kind)) return null;
  const map = currentMap.kind === "terrain-2d" ? editor?.doc.maps.find((node) => node.id === currentMap.id && node.kind === "terrain-2d") : undefined;
  if (!thematic.keys.length && (!map || (!editor?.onActivateVersion && !editor?.onSaveTerrainParams))) return null;
  return <section aria-label={map ? "地形专题与版本" : "地图专题"} className="pointer-events-auto flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md bg-popover px-2 py-1 text-popover-foreground shadow-xs">
    {thematic.keys.length > 0 && <label className="flex items-center gap-1 text-xs">专题着色
      <select className="h-8 max-w-32 rounded-md bg-muted px-1" value={thematic.active} onChange={(e) => thematic.select(e.target.value)}>
        <option value="">不着色</option>{thematic.keys.map((key) => <option key={key} value={key}>{key}</option>)}
      </select></label>}
    {thematic.range && <div role="group" aria-label={`${thematic.active}图例`} className="flex items-center gap-1 text-xs tabular-nums">
      <span>{thematic.range.min}</span>
      {(thematic.range.min === thematic.range.max ? [tones[1]] : tones).map((color) => <span key={color} aria-hidden className="h-2 w-4 rounded-sm" style={{ backgroundColor: color }} />)}
      {thematic.range.min !== thematic.range.max && <span>{thematic.range.max}</span>}
    </div>}
    {editor && map && <VersionControls key={`${map.id}:${map.activeVersionId ?? ""}`} editor={editor} map={map} pending={hasPendingStrokes} />}
  </section>;
}
