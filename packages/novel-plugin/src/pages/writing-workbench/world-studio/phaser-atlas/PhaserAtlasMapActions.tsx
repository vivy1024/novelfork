import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Compass, Layers, Ruler, Upload, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { KM_PER_AU, KM_PER_LY, straightLineDistanceKmOnMap } from "../../../../engine/world-map/spatial-query";
import { ROUTE_TERRAIN_STROKE, type MeasureOverlayState } from "../atlas-view-contracts";
import { computeScaleBar, formatDistanceValue, formatDurationHours, LOCATION_KIND_META, TERRAIN_META, type MapNode, type Pos2D, type WorldAtlasDocument } from "../world-map-client-types";
import type { AtlasDraftPreview, AtlasStagePoint } from "./atlas-phaser-stage";
import type { AtlasSceneLocation, AtlasSceneRegion, AtlasSceneRoute, AtlasTier } from "./atlas-scene-model";

type MeasureLocation = Pick<AtlasSceneLocation, "id" | "name" | "u" | "v"> & Partial<Pick<AtlasSceneLocation, "kind" | "tier" | "selected" | "inferred" | "factionId">>;
export interface PhaserAtlasMapActionOptions {
  readonly doc: WorldAtlasDocument;
  readonly currentMap: MapNode;
  readonly perspectiveMode: "author" | "pov";
  readonly locations: readonly MeasureLocation[];
  readonly routes?: readonly Pick<AtlasSceneRoute, "terrain" | "dashed">[];
  readonly regions?: readonly Pick<AtlasSceneRegion, "factionId" | "color">[];
  readonly factions?: ReadonlyArray<Pick<WorldAtlasDocument["factions"][number], "id" | "name">>;
  readonly onMeasureBetweenLocations?: (fromId: string, toId: string) => Promise<void>;
  readonly onSetMeasureState?: (state: MeasureOverlayState | null) => void;
  readonly measureState?: MeasureOverlayState | null;
  readonly onStartMeasure?: () => void;
  readonly onOpenVersionsDrawer?: () => void;
  readonly onUploadBasemapFile?: (file: File) => Promise<void>;
  readonly uploadingBasemap?: boolean;
}

type Endpoint = { label: string; pos: Pos2D; id: string | null };
const EMPTY: readonly never[] = [];

function collectLegend(locations: readonly MeasureLocation[], routes: NonNullable<PhaserAtlasMapActionOptions["routes"]>, regions: NonNullable<PhaserAtlasMapActionOptions["regions"]>, factions: NonNullable<PhaserAtlasMapActionOptions["factions"]>) {
  const kinds = new Map<NonNullable<MeasureLocation["kind"]>, AtlasTier>();
  const visibleFactions = new Map<string, Set<string>>();
  let inferred = false, selected = false;
  for (const loc of locations) {
    if (loc.kind && loc.tier !== undefined) kinds.set(loc.kind, loc.tier);
    if (loc.factionId && !visibleFactions.has(loc.factionId)) visibleFactions.set(loc.factionId, new Set());
    inferred ||= !!loc.inferred;
    selected ||= !!loc.selected;
  }
  for (const region of regions) {
    const colors = visibleFactions.get(region.factionId) ?? new Set<string>();
    colors.add(region.color || "var(--primary)"); visibleFactions.set(region.factionId, colors);
  }
  return { kinds: [...kinds].sort((a, b) => a[1] - b[1]), routes: [...new Map(routes.map(r => [r.terrain, r])).values()],
    factions: factions.filter(f => visibleFactions.has(f.id)).map(f => ({ ...f, colors: [...visibleFactions.get(f.id)!] })), inferred, selected };
}

const KM_PER_UNIT = { km: 1, li: 0.5, AU: KM_PER_AU, ly: KM_PER_LY, day_walk: 40 };

export function usePhaserAtlasMapActions(options: PhaserAtlasMapActionOptions) {
  const { currentMap, perspectiveMode, doc, locations } = options;
  const author = perspectiveMode === "author" && currentMap.frame.kind === "2d";
  const scope = `${currentMap.id}:${currentMap.activeVersionId ?? ""}:${perspectiveMode}`;
  const [activeScope, setActiveScope] = useState<string | null>(null);
  const measuring = author && activeScope === scope;
  const points = useRef<readonly Endpoint[]>(EMPTY);
  const [anchors, setAnchors] = useState<readonly Endpoint[]>(EMPTY);
  const [hover, setHover] = useState<Pos2D | null>(null);
  const [localResult, setLocalResult] = useState<MeasureOverlayState | null>(null);
  const controlled = options.measureState !== undefined && !!options.onSetMeasureState;
  const epoch = useRef(0);
  const previousScope = useRef(scope);
  const byId = useMemo(() => new Map(locations.map(l => [l.id, l])), [locations]);
  const write = (value: MeasureOverlayState | null) => {
    if (!controlled) setLocalResult(value);
    options.onSetMeasureState?.(value);
  };
  function clear() {
    epoch.current++;
    points.current = EMPTY; setAnchors(EMPTY); setHover(null); write(null);
  }
  function stop() {
    if (activeScope === null) return;
    clear(); setActiveScope(null);
  }
  useLayoutEffect(() => {
    if (previousScope.current !== scope) { previousScope.current = scope; stop(); }
  }, [scope]);
  function toggle() {
    if (!author) return;
    if (measuring) { stop(); return; }
    clear(); options.onStartMeasure?.(); setActiveScope(scope);
  }
  function endpoint(point: AtlasStagePoint): Endpoint | null {
    const { u, v } = point.pos;
    if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) return null;
    const loc = point.locationId ? byId.get(point.locationId) : undefined;
    if (point.locationId && !loc) return null;
    return loc ? { pos: { u: loc.u, v: loc.v }, label: loc.name, id: loc.id }
      : { pos: point.pos, label: `图上位置（${u.toFixed(3)}, ${v.toFixed(3)}）`, id: null };
  }
  function onPoint(point: AtlasStagePoint) {
    if (!measuring) return false;
    const hit = endpoint(point);
    if (!hit) return true;
    const start = points.current.length === 1 ? points.current[0] : null;
    const next = start ? [start, hit] : [hit];
    points.current = next; setAnchors(next); setHover(null);
    const seq = ++epoch.current;
    if (!start) { write({ fromLabel: hit.label }); return true; }
    const straightKm = straightLineDistanceKmOnMap(currentMap, start.pos, hit.pos);
    const walkKmh = doc.scale.travelSpeeds.walk * KM_PER_UNIT[doc.scale.unit];
    const routePair = start.id && hit.id && start.id !== hit.id;
    const query = routePair && controlled ? options.onMeasureBetweenLocations : undefined;
    const result: MeasureOverlayState = { fromLabel: start.label, toLabel: hit.label,
      ...(straightKm !== null ? { straightKm, ...(walkKmh > 0 ? { straightEstimatedHours: straightKm / walkKmh } : {}) } : {}),
      ...(query ? { loading: true } : {}),
      ...(!query && straightKm === null ? { error: "本图未设置实际尺寸，无法估算直线距离。" } : {}),
    };
    write(result);
    if (query && start.id && hit.id) {
      void query(start.id, hit.id).catch((err: unknown) => {
        if (seq === epoch.current) write({ ...result, loading: false, error: err instanceof Error ? err.message : "路线测算失败。" });
      });
    }
    return true;
  }
  function onHover(point: AtlasStagePoint | null) {
    if (measuring && points.current.length === 1) setHover(point ? endpoint(point)?.pos ?? null : null);
  }
  const preview = useMemo<AtlasDraftPreview | null>(() => measuring && anchors.length
    ? { kind: "route", points: [...anchors.map(a => a.pos), ...(hover && anchors.length === 1 ? [hover] : [])] }
    : null, [anchors, hover, measuring]);
  const result = measuring ? (controlled ? options.measureState : localResult) ?? null : null;
  const wantsRoute = anchors.length === 2 && anchors[0]?.id && anchors[1]?.id && anchors[0].id !== anchors[1].id;
  const picture = author && currentMap.kind === "picture-2d";
  const factions = options.factions ?? (author ? doc.factions : EMPTY);
  const legend = useMemo(() => collectLegend(locations, options.routes ?? EMPTY, options.regions ?? EMPTY, factions), [locations, options.routes, options.regions, factions]);
  return { doc, currentMap, legend, author, measuring, toggle, stop, clear, preview, onPoint, onHover,
    // 旧查询完成时，不能把它的路线拼到已经开始的自由测距上。
    result: result && !wantsRoute && result.routeResult ? { ...result, routeResult: null, loading: false } : result,
    openVersions: picture ? options.onOpenVersionsDrawer : undefined,
    upload: picture ? options.onUploadBasemapFile : undefined,
    uploading: !!options.uploadingBasemap,
    straightOnly: !!wantsRoute && (!controlled || !options.onMeasureBetweenLocations),
  };
}

type MapActions = ReturnType<typeof usePhaserAtlasMapActions>;
export function PhaserAtlasMapActions({ actions }: { actions: MapActions }) {
  const file = useRef<HTMLInputElement>(null);
  if (!actions.author) return null;
  return <div className="flex flex-wrap items-center gap-1" aria-label="地图设置">
    <Button type="button" size="sm" variant={actions.measuring ? "secondary" : "ghost"} aria-pressed={actions.measuring} onClick={actions.toggle}>
      <Ruler />测距
    </Button>
    {actions.upload && <>
      <input key={actions.currentMap.id} ref={file} type="file" className="hidden" aria-label="选择图片底图" accept="image/png,image/jpeg,image/webp" disabled={actions.uploading}
        onChange={e => { const image = e.currentTarget.files?.[0]; e.currentTarget.value = ""; if (image && !actions.uploading) void actions.upload?.(image); }} />
      <Button type="button" size="sm" variant="ghost" disabled={actions.uploading} onClick={() => file.current?.click()}><Upload />{actions.uploading ? "上传中…" : "上传图片底图"}</Button>
    </>}
    {actions.openVersions && <Button type="button" size="sm" variant="ghost" onClick={actions.openVersions}><Layers />底图版本与地名核验（{actions.currentMap.versions.length}）</Button>}
    {actions.measuring && actions.straightOnly && <p role="status" className="basis-full px-2 text-xs text-muted-foreground">此视图未接入登记路线查询，仅提供直线估算。</p>}
    {actions.measuring && !actions.result && <p role="status" className="basis-full px-2 text-xs text-muted-foreground">依次点击两个地点或图上位置；拖动可平移地图。</p>}
  </div>;
}

function LocationMark({ tier }: { tier: AtlasTier }) {
  return <svg aria-hidden="true" viewBox="0 0 16 16" className={tier === 0 ? "size-4 text-destructive" : "size-4 text-foreground"}>
    {tier === 0 ? <><circle cx="8" cy="8" r="6" stroke="currentColor" fill="none" /><path d="M8 4l4 4-4 4-4-4z" fill="currentColor" /></>
      : tier === 1 ? <><rect x="3" y="3" width="10" height="10" strokeWidth="1.5" stroke="currentColor" fill="none" /><rect x="6" y="6" width="4" height="4" fill="currentColor" /></>
      : <circle cx="8" cy="8" r={tier === 2 ? 4.5 : 3.5} fill={tier === 2 ? "none" : "currentColor"} stroke="currentColor" strokeWidth="1.8" />}
  </svg>;
}

function AtlasLegend({ legend }: { legend: MapActions["legend"] }) {
  if (!legend.kinds.length && !legend.routes.length && !legend.factions.length) return null;
  return <details data-testid="map-auto-legend" className="pointer-events-auto absolute right-3 top-14 max-h-[38%] max-w-[min(14rem,70%)] overflow-y-auto rounded-md bg-popover px-2 text-xs text-popover-foreground shadow-sm">
    <summary className="min-h-8 cursor-pointer select-none py-2 font-medium">图例</summary>
    <dl className="space-y-2 pb-2">
      {legend.kinds.length > 0 && <><dt className="text-muted-foreground">地点</dt><dd className="flex flex-wrap gap-x-2 gap-y-1">{legend.kinds.map(([kind, tier]) => <span key={kind} className="inline-flex items-center gap-1"><LocationMark tier={tier} />{LOCATION_KIND_META[kind].label}</span>)}{legend.inferred && <span className="inline-flex items-center gap-1"><i className="size-3 rounded-full border border-dashed border-warning" />推断落位</span>}</dd></>}
      {legend.routes.length > 0 && <><dt className="text-muted-foreground">路线</dt><dd className="flex flex-wrap gap-x-2 gap-y-1">{legend.routes.map(r => <span key={r.terrain} className="inline-flex items-center gap-1"><i className="w-4 border-t-2" style={{ borderTopColor: ROUTE_TERRAIN_STROKE[r.terrain], borderTopStyle: r.dashed ? "dashed" : "solid" }} />{TERRAIN_META[r.terrain].label}</span>)}</dd></>}
      {legend.factions.length > 0 && <><dt className="text-muted-foreground">势力</dt><dd className="flex flex-wrap gap-x-2 gap-y-1">{legend.factions.map(f => <span key={f.id} className="inline-flex items-center gap-1">{f.colors.map(color => <i key={color} className="size-2.5 rounded-xs" style={{ backgroundColor: color }} />)}{f.name}</span>)}</dd></>}
    </dl>
  </details>;
}

function MeasureCard({ actions, result }: { actions: MapActions; result: MeasureOverlayState }) {
  const route = result.routeResult;
  return <section aria-label="测距结果" data-testid="map-measure-card" className="pointer-events-auto absolute bottom-16 left-3 max-h-[45%] max-w-[min(20rem,90%)] overflow-y-auto rounded-lg bg-popover p-2 text-xs text-popover-foreground shadow-md tabular-nums">
    <div className="flex items-center justify-between gap-2"><b>测距</b><Button type="button" variant="ghost" size="icon-xs" aria-label="清除测距" onClick={actions.clear}><X /></Button></div>
    <div aria-live="polite" className="space-y-1"><p>{result.toLabel ? `${result.fromLabel} → ${result.toLabel}` : `起点：${result.fromLabel}（请点击第二个地点或画布位置）`}</p>
      {result.loading && <p>正在测算最短路线…</p>}
      {route && (route.reachable ? <><p>沿登记路线：{formatDistanceValue(route.totalDistance, actions.doc.scale.unit)} · {route.formattedDuration || formatDurationHours(route.totalHours)}</p><p>途经：{route.path.map(p => p.name).join(" → ")}</p></> : <p>两地暂无可达登记路线。</p>)}
      {result.straightKm !== undefined && <p>直线估算：{result.straightKm < 1 ? `${Math.round(result.straightKm * 1000)} m` : `${result.straightKm.toFixed(1)} km`}{result.straightEstimatedHours !== undefined && `（步行约 ${formatDurationHours(result.straightEstimatedHours)}，估算）`}</p>}
      {result.error && <p className="text-destructive">{result.error}</p>}
    </div>
  </section>;
}

export function PhaserAtlasMeasureOverlay({ actions, worldWidth, getZoom }: {
  actions: MapActions; worldWidth: number; getZoom: () => number | undefined;
}) {
  const { currentMap } = actions;
  const hasScale = currentMap.frame.kind === "2d" && !!currentMap.frame.extentKm;
  const latestZoom = useRef(getZoom); latestZoom.current = getZoom;
  const [zoom, setZoom] = useState(1);
  useEffect(() => {
    if (!hasScale) return;
    let previous = 0;
    const sync = () => { const next = latestZoom.current(); if (next && next !== previous) { previous = next; setZoom(next); } };
    sync(); const timer = window.setInterval(sync, 100);
    return () => window.clearInterval(timer);
  }, [hasScale]);
  const host = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(true);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    const measure = () => setNarrow(el.clientWidth < 560);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure); observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const extent = currentMap.frame.kind === "2d" ? currentMap.frame.extentKm : undefined;
  const scale = extent ? computeScaleBar({ extentWidthKm: extent.w, canvasWidthPx: worldWidth, zoom }) : null;
  const northUp = currentMap.frame.kind !== "2d" || currentMap.frame.northUp;
  const hideForDetail = narrow && actions.legend.selected;
  return <div ref={host} className="pointer-events-none absolute inset-y-0 left-12 right-0 z-10">
    <div data-testid="map-compass" aria-label={northUp ? "指北针：上北下南" : "指北针：非正北朝向"} className="absolute right-3 top-3 flex flex-col items-center rounded-md bg-popover px-2 py-1 text-2xs text-popover-foreground shadow-xs">N<Compass className={`size-4 ${northUp ? "" : "rotate-45"}`} /></div>
    {!hideForDetail && <AtlasLegend key={currentMap.id} legend={actions.legend} />}
    {actions.result && <MeasureCard actions={actions} result={actions.result} />}
    {scale && !hideForDetail && <div data-testid="map-scale-bar" aria-label={`比例尺 ${scale.label}`} className="absolute bottom-3 left-3 rounded-md bg-popover px-2 py-1 text-2xs text-popover-foreground shadow-xs tabular-nums">
      <div className="mb-0.5 flex justify-between"><span>0</span><span>{scale.label}</span></div>
      <div className="flex h-1.5 border border-foreground" style={{ width: scale.totalPx }}>{Array.from({ length: scale.segments }, (_, i) => <i key={i} className={`flex-1 ${i % 2 ? "bg-background" : "bg-foreground"}`} />)}</div>
    </div>}
  </div>;
}
