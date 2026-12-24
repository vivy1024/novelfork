/// <reference path="./offline-earth-assets.d.ts" />
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, Crosshair, Globe2, List, MapPin, Minus, Plus, X } from "lucide-react";
import type { GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import "maplibre-gl/dist/maplibre-gl.css";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { GeoRegistrationSchema, type GeoRegistration } from "../../../../engine/world-map/geo-registration";
import type { MapNode, WorldMapDocument, WorldProjectionResult } from "../world-map-client-types";
import { earthStyle, frameBounds, manifest, openOfflineTiles, sampleCamera, sampleRegistration, type EarthMode } from "./offline-earth-map";
import { earthStory } from "./offline-earth-story";
import { openStreetTiles } from "./offline-streets";
import StandardChinaMap from "./StandardChinaMap";
import StreetPackPanel from "./StreetPackPanel";
import { useStreetPacks } from "./useStreetPacks";
import type { EarthLabelLanguage } from "./earth-place-names";

const labelKey = "novelfork:earth-label-language";
function readLabelLanguage(): EarthLabelLanguage {
  try {
    const saved = localStorage.getItem(labelKey);
    if (saved === "local" || saved === "en") return saved;
  } catch { /* 禁用存储时仍可使用当前视图的选择。 */ }
  return "zh-CN";
}

interface EarthCamera { center: [number, number]; zoom: number }

interface OfflineEarthProps {
  initialCamera?: EarthCamera;
  onCameraChange?: (camera: EarthCamera) => void;
  bookId?: string;
  onYearChange?: (year?: number) => void;
  doc: WorldMapDocument;
  currentMap: MapNode;
  projection: WorldProjectionResult | null;
  onSelectLocation: (id: string) => void;
  onExit: () => void;
  onRegister: (registration: NonNullable<MapNode["geoRegistration"]>) => void;
}

const modes = { modern: "现代", historical: "历史", parallel: "平行", future: "未来" } as const;
const panels = { registration: "地理配准", story: "地点与路线", packs: "地图资源", year: "背景年份" } as const;
const fields = { west: "西界经度", east: "东界经度", south: "南界纬度", north: "北界纬度" } as const;
const missingArchive = "未找到匹配的离线包，或文件已损坏。请恢复随应用提供的地图包后重试。";
const webGLUnavailable = "设备未能启用 WebGL 2。请检查硬件加速设置，或返回原图。";
const unavailable = "离线地图未能完成绘制。请重试或返回原图，作品中的地点与路线不受影响。";

function fitRegistration(map: MapLibreMap, registration: GeoRegistration) {
  map.fitBounds(frameBounds(registration), { padding: 24, maxZoom: 17, duration: 0 });
}

function RegistrationForm({ registration, onRegister }: { registration?: GeoRegistration; onRegister: OfflineEarthProps["onRegister"] }) {
  const id = useId();
  const [invalid, setInvalid] = useState<{ field: PropertyKey; message: string }>();
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const values = new FormData(e.currentTarget);
    const result = GeoRegistrationSchema.safeParse({
      ...sampleRegistration,
      ...Object.fromEntries(Array.from(values, ([key, value]) => [key, Number(value)])),
    });
    if (result.success) {
      onRegister(result.data);
      return;
    }
    const issue = result.error.issues[0];
    setInvalid({ field: issue.path[0], message: issue.message });
    e.currentTarget.querySelector<HTMLInputElement>(`[name="${String(issue.path[0])}"]`)?.focus();
  }
  return (
    <form className="flex flex-col gap-3 text-xs" onSubmit={submit}>
      <p>将本图四边对齐地球。北向上，WGS84 经度在前、纬度在后，按墨卡托投影换算。只改配准，不改落点和故事距离。</p>
      <Button type="button" variant="outline" onClick={() => onRegister(sampleRegistration)}>按西安样区配准</Button>
      <FieldGroup className="grid grid-cols-2 gap-2">
        {(Object.keys(fields) as (keyof typeof fields)[]).map((key) => (
          <Field key={key} data-invalid={invalid?.field === key}>
            <FieldLabel htmlFor={`${id}-${key}`}>{fields[key]}</FieldLabel>
            <Input id={`${id}-${key}`} type="number" name={key} step="any" required defaultValue={registration?.[key]}
              aria-invalid={invalid?.field === key} onChange={() => setInvalid(undefined)} />
          </Field>
        ))}
      </FieldGroup>
      <p className="text-muted-foreground">经度 ±180°，纬度约 ±85.0511°。向东跨日界线时，东界小于西界。</p>
      {invalid && <p role="alert" className="text-destructive">{invalid.message}</p>}
      <Button type="submit">应用手动配准</Button>
      <p className="text-muted-foreground">配准随地图保存，可用地图撤销恢复。</p>
    </form>
  );
}

/** 地图、协议、主题监听和未完成的文件请求均随视图释放。切章只更新作品层。 */
function useEarthMap(mode: EarthMode, story: ReturnType<typeof earthStory>, { currentMap, onSelectLocation, initialCamera, onCameraChange }: OfflineEarthProps,
  { path, files }: ReturnType<typeof useStreetPacks>, language: EarthLabelLanguage) {
  const [packError, setPackError] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const [live, setLive] = useState<{ map: MapLibreMap; tiles: string; gl: typeof import("maplibre-gl") }>();
  const [error, setError] = useState<string>();
  const latest = useRef({ language, mode, story, currentMap, onSelectLocation, initialCamera, onCameraChange });
  latest.current = { language, mode, story, currentMap, onSelectLocation, initialCamera, onCameraChange };

  useEffect(() => {
    const node = container.current;
    if (!node || error) return;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    let map: MapLibreMap | undefined;
    const fail = (message: string) => {
      if (signal.aborted) return;
      setError(message);
      setLive(undefined);
    };
    const timeout = window.setTimeout(() => fail(unavailable), 20_000);
    async function mount(container: HTMLDivElement) {
      if (typeof WebGL2RenderingContext === "undefined") return fail(webGLUnavailable);
      const gl = await import("maplibre-gl");
      if (signal.aborted) return;
      // 6.22.0 的独立工作线程需按原文件发布；Vite 再打包（?worker&url）会破坏矢量解码。
      gl.setWorkerUrl(workerUrl);
      const tiles = await openOfflineTiles(gl, signal).catch(() => { fail(missingArchive); });
      if (!tiles || signal.aborted) return;
      const { language, mode, story, currentMap, initialCamera } = latest.current;
      try {
        map = new gl.Map({
          container, style: earthStyle(tiles, mode, getComputedStyle(container), story.data, [], false, language),
          center: initialCamera?.center ?? sampleCamera.center, zoom: initialCamera?.zoom ?? sampleCamera.zoom, maxZoom: 17, attributionControl: false, dragRotate: false, pitchWithRotate: false,
          canvasContextAttributes: { preserveDrawingBuffer: false }, fadeDuration: 0,
          locale: { "Map.Title": "离线地球，可用方向键平移，加减键缩放" },
        });
      } catch {
        return fail(webGLUnavailable);
      }
      const instance = map;
      if (!initialCamera && currentMap.geoRegistration) fitRegistration(instance, currentMap.geoRegistration);
      instance.on("moveend", () => {
        if (!signal.aborted) latest.current.onCameraChange?.({ center: instance.getCenter().toArray(), zoom: instance.getZoom() });
      });
      instance.on("error", () => fail(unavailable));
      instance.on("webglcontextlost", () => fail(webGLUnavailable));
      instance.on("load", () => {
        window.clearTimeout(timeout);
        if (!signal.aborted) setLive({ map: instance, tiles, gl });
      });
      instance.on("click", (event) => {
        const { x, y } = event.point;
        const hit = instance.queryRenderedFeatures([[x - 8, y - 8], [x + 8, y + 8]], { layers: ["pin", "pin-name"] })[0];
        if (hit?.properties.id) latest.current.onSelectLocation(hit.properties.id);
      });
      instance.on("mouseenter", "pin", () => { instance.getCanvas().style.cursor = "pointer"; });
      instance.on("mouseleave", "pin", () => { instance.getCanvas().style.cursor = ""; });
    }
    void mount(node).catch(() => fail(unavailable));
    return () => {
      window.clearTimeout(timeout);
      lifetime.abort();
      map?.remove();
    };
  }, [error]);

  useEffect(() => {
    if (!live) return;
    const { map, tiles, gl } = live;
    const lifetime = new AbortController();
    setPackError(false);
    const sources = files?.length && path && mode !== "historical"
      ? openStreetTiles(gl, path, files, lifetime.signal, () => setPackError(true)) : [];
    const restyle = () => map.setStyle(earthStyle(tiles, mode, getComputedStyle(map.getContainer()), latest.current.story.data,
      sources, files?.some((file) => !file.region), language));
    restyle();
    const observer = new MutationObserver(restyle);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-nf-style"] });
    return () => { observer.disconnect(); lifetime.abort(); };
  }, [live, mode, path, files, language]);

  useEffect(() => {
    if (!live) return;
    let stale = false;
    void live.map.getSource<GeoJSONSource>("story")?.setData(story.data).catch(() => {
      if (!stale) { setLive(undefined); setError(unavailable); }
    });
    return () => { stale = true; };
  }, [live, story]);

  return { container, map: live?.map, error, packError, retry: () => setError(undefined) };
}

export default function OfflineEarthView(props: OfflineEarthProps) {
  const [standard, setStandard] = useState(false);
  const camera = useRef(props.initialCamera);
  if (standard && props.bookId) return <StandardChinaMap key={props.bookId} bookId={props.bookId} onClose={() => setStandard(false)} />;
  return <VectorEarthView {...props} initialCamera={camera.current} onCameraChange={next => {
    camera.current = next;
    props.onCameraChange?.(next);
  }} onStandard={() => setStandard(true)} />;
}

function VectorEarthView(props: OfflineEarthProps & { onStandard: () => void }) {
  const { currentMap, doc, projection, onExit, onSelectLocation, onRegister } = props;
  const packs = useStreetPacks(props.bookId);
  const installed = packs.files;
  const coverage = installed.some((file) => !file.region) ? "全球街道" : installed.length
    ? `${installed.length} 个区域包及西安样区` : `${manifest.city.year} 年内置街道仅覆盖西安中心城区`;
  const [mode, setMode] = useState<EarthMode>(doc.futureEarthYear ? "future" : "modern");
  const [language, setLanguage] = useState<EarthLabelLanguage>(readLabelLanguage);
  const [panel, setPanel] = useState<keyof typeof panels | null>(null);
  const yearId = useId();
  useEffect(() => { setMode(doc.futureEarthYear ? "future" : "modern"); }, [doc.futureEarthYear]);
  const panelId = useId();
  const story = useMemo(() => earthStory(doc, currentMap, projection), [doc, currentMap, projection]);
  const { container, map, error, packError, retry } = useEarthMap(mode, story, props, packs, language);
  const registration = currentMap.geoRegistration;
  const plane = currentMap.frame.kind === "2d";
  const canRegister = currentMap.frame.kind === "2d" && currentMap.frame.northUp;
  const register = (next: GeoRegistration) => {
    onRegister(next);
    setPanel(null);
    if (map) fitRegistration(map, next);
  };
  const list = (error || panel === "story") && (
    <div className="flex flex-col gap-2 text-xs">
      {story.locations.length === 0 && <p>本图暂无落点。可返回原图，从托盘放置地点。</p>}
      {story.locations.map(({ id, name, point }) => (
        <Button key={id} variant="ghost" className="w-full justify-start" onClick={() => {
          if (point && map) map.jumpTo({ center: point, zoom: Math.max(map.getZoom(), sampleCamera.zoom) });
          onSelectLocation(id);
          setPanel(null);
        }}>
          <MapPin data-icon="inline-start" /><span className="truncate">{name}</span>
          {!point && <span className="ml-auto text-xs text-muted-foreground">未配准</span>}
        </Button>
      ))}
      {story.routes.length > 0 && <p className="font-medium">作品路线 · 非实路导航</p>}
      {story.routes.map(({ edge, from, to, blocked }) => (
        <p key={edge.id} className="break-words">{from.name} {edge.bidirectional ? "↔" : "→"} {to.name} · {edge.label ? `${edge.label} · ` : ""}
          {blocked ? <span className="text-destructive">封锁{edge.blockedReason && `：${edge.blockedReason}`}</span> : "未封锁"}
        </p>
      ))}
      {!projection && <p>当前章的通行状态未知，暂不显示路线。</p>}
    </div>
  );
  return (
    <section aria-label="离线地球" className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background tabular-nums">
      <div data-slot="earth-controls" className="flex max-h-[40%] shrink-0 flex-wrap items-center gap-1 overflow-auto bg-card p-1.5">
        <Button variant="ghost" onClick={onExit}><ArrowLeft data-icon="inline-start" />返回原图</Button>
        {!error && <>
          <Button variant="ghost" disabled={!map} onClick={() => map?.jumpTo({ center: [0, 20], zoom: 0 })}>
            <Globe2 data-icon="inline-start" />全球
          </Button>
          <Button variant="ghost" disabled={!map} onClick={() => map?.fitBounds([73, 3, 136, 54], { padding: 24, duration: 0 })}>中国全域</Button>
        </>}
        {props.bookId && <Button variant="outline" onClick={props.onStandard}>标准地图</Button>}
        {!error && <>
          <Button variant="ghost" disabled={!map} onClick={() => map?.jumpTo(sampleCamera)}>西安样区</Button>
          {registration && <Button variant="ghost" disabled={!map} onClick={() => map && fitRegistration(map, registration)}>本图范围</Button>}
          {mode !== "historical" && <label className="inline-flex min-h-8 items-center gap-1 text-xs text-muted-foreground">
            地名
            <select className="h-8 rounded-md bg-secondary px-1 text-foreground" aria-label="底图地名语言" value={language}
              title="中文模式隐藏无中文名的底图标签，不改变作品地点" onChange={event => {
                const next = event.currentTarget.value as EarthLabelLanguage;
                setLanguage(next);
                try { localStorage.setItem(labelKey, next); } catch { /* 仅本次生效。 */ }
              }}>
              <option value="zh-CN">中文</option>
              <option value="en">English</option>
              <option value="local">原名</option>
            </select>
          </label>}
          <ToggleGroup spacing={0} aria-label="现实题材" value={[mode]} onValueChange={([next]) => {
            if (next && Object.hasOwn(modes, next)) {
              setMode(next as EarthMode);
              if (next === "future" && !doc.futureEarthYear) setPanel("year");
            }
          }}>
            {Object.entries(modes).map(([key, name]) => <ToggleGroupItem key={key} value={key}>{name}</ToggleGroupItem>)}
          </ToggleGroup>
        </>}
        {props.onYearChange && <Button variant="ghost" aria-expanded={panel === "year"} aria-controls={panelId}
          onClick={() => setPanel(panel === "year" ? null : "year")}>{doc.futureEarthYear ? `背景 · ${doc.futureEarthYear} 年` : "背景年份"}</Button>}
        {props.bookId && <Button variant="outline" aria-expanded={panel === "packs"} aria-controls={panelId}
          onClick={() => { if (panel !== "packs" && !packs.busy) void packs.onAction(); setPanel(panel === "packs" ? null : "packs"); }}>
          地图资源{packs.status?.job && " · 有任务"}
        </Button>}
        {canRegister && <Button variant="outline" aria-expanded={panel === "registration"} aria-controls={panelId}
          onClick={() => setPanel(panel === "registration" ? null : "registration")}><Crosshair data-icon="inline-start" />地理配准</Button>}
        {!error && <Button variant="ghost" aria-expanded={panel === "story"} aria-controls={panelId}
          onClick={() => setPanel(panel === "story" ? null : "story")}><List data-icon="inline-start" />地点与路线</Button>}
      </div>
      <div className="relative min-h-0 flex-1">
        <div ref={container} data-slot="earth-canvas" className="size-full" />
        {error ? (
          <div className="absolute inset-0 flex flex-col gap-3 overflow-y-auto bg-background p-3">
            <Alert>
              <AlertTitle>离线底图不可用</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
              <Button className="mt-2" variant="outline" onClick={retry}>重新加载</Button>
            </Alert>
            {list}
          </div>
        ) : !map ? <div role="status" className="absolute inset-0 grid place-items-center bg-muted text-sm">正在打开本地地图…</div> : (
          <>
            <div className="absolute bottom-3 left-3 flex flex-col rounded-md bg-card shadow-sm">
              <Button variant="ghost" size="icon" aria-label="放大地图" onClick={() => map.zoomIn({ duration: 0 })}><Plus /></Button>
              <Button variant="ghost" size="icon" aria-label="缩小地图" onClick={() => map.zoomOut({ duration: 0 })}><Minus /></Button>
            </div>
            <div className="pointer-events-none absolute top-2 left-2 max-w-[calc(100%-1rem)] rounded-md bg-card/95 px-3 py-1.5 text-xs shadow-sm" role="status">
              {mode === "historical" ? "历史地名、政区和道路未知。仅以现代海岸线定位。"
                : mode === "parallel" ? "平行地球 · 作品设定优先，现代街道仅作参照。"
                  : mode === "future" ? `${doc.futureEarthYear ?? "2077（预览）"} 年 · ${coverage}。现代道路和建筑仅作定位参考，通行以作品为准。`
                    : `现代 · ${coverage}。`}
              {packError && <p role="alert">本地街道分段不可用，请在「地图资源」校验安装包。</p>}
              {plane && !registration && <p>{canRegister ? "本图未配准。请用「地理配准」对齐故事地点。" : "非北向图无法直接配准，仅供对照。"}</p>}
              {registration && registration.source !== sampleRegistration.source && <p>配准来自其他版本的底图，请核对范围。</p>}
              {!projection ? <p>通行状态未知，暂不显示路线。</p> : story.routes.length > 0 && (!plane || registration)
                ? <p>作品连线示意 · 实线未封锁，虚线封锁 · 非导航</p> : null}
            </div>
          </>
        )}
        {panel && (
          <aside id={panelId} aria-label={panels[panel]}
            className="absolute inset-y-0 right-0 w-80 max-w-full overflow-auto bg-card p-3 shadow-md"
            onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setPanel(null); } }}>
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="truncate text-sm font-medium">{panels[panel]} · {currentMap.name}</h3>
              <Button variant="ghost" size="icon" aria-label="关闭面板" onClick={() => setPanel(null)}><X /></Button>
            </div>
            {panel === "packs" ? <StreetPackPanel {...packs} map={map} /> : panel === "year" ? (
              <form className="flex flex-col gap-3 text-xs" onSubmit={(event) => {
                event.preventDefault();
                const year = Number(new FormData(event.currentTarget).get("year"));
                if (year !== doc.futureEarthYear) props.onYearChange?.(year);
                setMode("future"); setPanel(null);
              }}>
                <FieldGroup><Field>
                  <FieldLabel htmlFor={yearId}>全书地球背景年份</FieldLabel>
                  <Input key={doc.futureEarthYear} id={yearId} name="year" type="number" min={2000} max={9999} required defaultValue={doc.futureEarthYear ?? 2077} />
                </Field></FieldGroup>
                <p>未来视图淡化现代街道、隐藏现代路名。年份随地图保存，用于写前空间提示，不改变章节时间和作品路线。</p>
                <Button type="submit">应用未来背景</Button>
                {doc.futureEarthYear && <Button type="button" variant="outline" onClick={() => { props.onYearChange?.(); setPanel(null); }}>清除背景年份</Button>}
              </form>
            ) : panel === "registration" ? <RegistrationForm registration={registration} onRegister={register} /> : list}
          </aside>
        )}
      </div>
      <footer className="max-h-16 shrink-0 overflow-auto bg-card px-3 py-1 text-2xs text-muted-foreground">
        {installed.length > 0 && mode !== "historical" && <>Protomaps · </>}
        {manifest.attribution} · v{manifest.version} · 仅示自然海岸，不表示国界
      </footer>
    </section>
  );
}
