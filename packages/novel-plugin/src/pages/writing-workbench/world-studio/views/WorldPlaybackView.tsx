import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ArrowLeft, List, Map, Maximize, Minus, Plus } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import type { MapNode, WorldProjectionResult } from "../world-map-client-types";
import { mountPlaybackCanvas } from "./world-playback-canvas";
import { buildWorldPlaybackScene, type PlaybackScene, type PlaybackSite } from "./world-playback-scene";

export interface WorldPlaybackViewProps {
  projection: WorldProjectionResult;
  currentMap: MapNode;
  selectedLocationId?: string;
  onSelectLocation: (id: string) => void;
  onExit: () => void;
}

type PlaybackProps = Pick<WorldPlaybackViewProps, "onExit" | "onSelectLocation" | "selectedLocationId"> & {
  scene: PlaybackScene;
  chapter: string;
};

function SiteDetails({ site, scene }: { site: PlaybackSite; scene: PlaybackScene }) {
  const roads = scene.roads.filter(({ from, to }) => from === site || to === site);
  return (
    <div className="flex flex-col gap-1 text-sm">
      <div>{site.residents.length ? `在场：${site.residents.join("、")}` : site.point ? "无当前在场记录" : "已知地名，位置未确认"}</div>
      {roads.map(({ from, to, blocked, bidirectional }, index) => (
        <div key={index}>
          {from.name} {bidirectional ? "往返" : "前往"} {to.name} · {blocked ? "封闭" : "可通行"}
        </div>
      ))}
      {site.visits.map(({ name, chapter, staleSince }, index) => (
        <div key={index} className="text-muted-foreground">
          第 {chapter} 章 · {name} 到访{staleSince !== undefined && `，第 ${staleSince} 章起去向待核对`}
        </div>
      ))}
    </div>
  );
}

function SiteIndex({ scene, onSelectLocation, selectedLocationId }: PlaybackProps) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(40);
  const selected = scene.sites.get(selectedLocationId ?? "");
  const sites = useMemo(() => Array.from(scene.sites.values()).filter(({ name }) => name.includes(query.trim())), [scene, query]);
  return (
    <div className="min-h-0 flex-1 overflow-auto p-3">
      <Input type="search" aria-label="查找回放地点" placeholder="查找地名" value={query}
        onChange={(event) => { setQuery(event.target.value); setLimit(40); }} />
      <ul className="mt-2 divide-y divide-border/50">
        {sites.slice(0, limit).map((site) => (
          <li key={site.id}>
            <Button type="button" variant="ghost" className="w-full justify-start" aria-pressed={selected === site}
              onClick={() => onSelectLocation(site.id)}>
              <span className="truncate">{site.name}</span>
              {!site.point && <span className="text-muted-foreground">位置未确认</span>}
            </Button>
            {selected === site && <div className="bg-muted/50 p-3"><SiteDetails site={site} scene={scene} /></div>}
          </li>
        ))}
      </ul>
      {!sites.length && <p role="status" className="p-3 text-sm text-muted-foreground">没有匹配的地点。</p>}
      {limit < sites.length && <Button type="button" variant="ghost" onClick={() => setLimit(limit + 40)}>显示更多地点</Button>}
    </div>
  );
}

function PlaybackPanel(props: PlaybackProps) {
  const { scene, chapter, onSelectLocation, onExit, selectedLocationId } = props;
  const hint = useId();
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<ReturnType<typeof mountPlaybackCanvas> | null>(null);
  const select = useRef(onSelectLocation);
  const [text, setText] = useState(false);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const showCanvas = !text && status !== "failed" && scene.markers.length > 0;
  const selected = scene.sites.get(selectedLocationId ?? "");
  useLayoutEffect(() => {
    if (!showCanvas || !host.current) return;
    setStatus("loading");
    const view = mountPlaybackCanvas(host.current, {
      onReady: () => setStatus("ready"),
      onError: () => setStatus("failed"),
      onSelect: (id) => select.current(id),
    });
    canvas.current = view;
    return () => { canvas.current = null; view.destroy(); };
  }, [showCanvas]);
  useLayoutEffect(() => { select.current = onSelectLocation; }, [onSelectLocation]);
  useLayoutEffect(() => {
    canvas.current?.update(scene, selectedLocationId);
  }, [scene, selectedLocationId, showCanvas]);

  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    const view = canvas.current;
    switch (event.key) {
      case "ArrowUp": view?.pan(0, -48); break;
      case "ArrowDown": view?.pan(0, 48); break;
      case "ArrowLeft": view?.pan(-48, 0); break;
      case "ArrowRight": view?.pan(48, 0); break;
      case "=": case "+": view?.zoom(1.25); break;
      case "-": view?.zoom(0.8); break;
      case "Home": view?.fit(); break;
      case "Escape": onExit(); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  return (
    <section aria-label="地图回放" data-slot="world-playback" className="flex size-full min-h-0 min-w-0 flex-col bg-background tabular-nums">
      <div className="flex flex-wrap items-center gap-x-2 bg-card px-2 py-1">
        <Button type="button" variant="ghost" onClick={onExit}><ArrowLeft data-icon="inline-start" />退出回放</Button>
        <span role="status" className="mr-auto text-sm text-muted-foreground">{chapter} · 只读</span>
        {showCanvas && (
          <div role="group" aria-label="回放视口" className="flex">
            <Button type="button" variant="ghost" size="icon" aria-label="缩小回放地图" onClick={() => canvas.current?.zoom(0.8)}><Minus /></Button>
            <Button type="button" variant="ghost" size="icon" aria-label="放大回放地图" onClick={() => canvas.current?.zoom(1.25)}><Plus /></Button>
            <Button type="button" variant="ghost" size="icon" aria-label="适应画幅" onClick={() => canvas.current?.fit()}><Maximize /></Button>
          </div>
        )}
        {scene.markers.length > 0 && status !== "failed" && (
          <Button type="button" variant="ghost" onClick={() => setText(!text)}>
            {text ? <><Map data-icon="inline-start" />返回地图</> : <><List data-icon="inline-start" />文字查询</>}
          </Button>
        )}
      </div>
      {!scene.sites.size ? (
        <Empty role="status"><EmptyHeader>
          <EmptyTitle>此时没有可回放的地点</EmptyTitle>
          <EmptyDescription>可调整章节，或退出回放查看当前地图。</EmptyDescription>
        </EmptyHeader></Empty>
      ) : showCanvas ? (
        <>
          <div className="relative min-h-0 flex-1">
            <div ref={host} role="group" tabIndex={0} aria-label="回放地图" aria-describedby={hint}
              onKeyDown={handleKey} data-state={status}
              className="absolute inset-0 cursor-grab touch-none overflow-hidden outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset" />
            {status === "loading" && <div role="status" className="pointer-events-none absolute inset-0 grid place-items-center bg-muted text-sm text-muted-foreground">正在载入回放地图…</div>}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 bg-card px-3 py-2 text-xs text-muted-foreground">
            <span id={hint}>拖动或方向键平移，滚轮或正负键缩放；文字查询可选点</span>
            <span>虚线为足迹，叉号为封闭</span>
            <span aria-live="polite" className="min-w-0 truncate text-foreground">
              {selected && <span key={selected.id} className="motion-safe:animate-in motion-safe:fade-in motion-safe:duration-[var(--motion-map-spotlight)] motion-reduce:animate-none">
                {selected.name}{selected.residents.length > 0 && ` · ${selected.residents.join("、")}`}
              </span>}
            </span>
          </div>
        </>
      ) : (
        <>
          {status === "failed" && scene.markers.length > 0 ? (
            <Alert>
              <AlertTitle>回放画布无法显示</AlertTitle>
              <AlertDescription>已切换到文字查询，可继续查看地点、路线与足迹。</AlertDescription>
              <Button type="button" variant="outline" className="mt-2" onClick={() => setStatus("loading")}>重试画布</Button>
            </Alert>
          ) : !scene.markers.length && <p role="status" className="px-3 pt-3 text-sm text-muted-foreground">此时只有地名，没有已确认的落点。</p>}
          <SiteIndex key={chapter} {...props} />
        </>
      )}
    </section>
  );
}

export default function WorldPlaybackView({ projection, currentMap, ...props }: WorldPlaybackViewProps) {
  const scene = useMemo(() => buildWorldPlaybackScene(projection, { id: currentMap.id }), [projection, currentMap.id]);
  const key = JSON.stringify([currentMap.id, projection.disclosure.pov?.character]);
  const chapter = projection.asOfChapter === undefined ? "全书规划" : scene.chapter === 0 ? "开篇前" : `第 ${scene.chapter} 章`;
  return <PlaybackPanel key={key} scene={scene} chapter={chapter} {...props} />;
}
