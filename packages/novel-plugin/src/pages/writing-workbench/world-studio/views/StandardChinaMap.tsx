import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, Download, Minus, Plus, Scan } from "lucide-react";
import { ApiRequestError, fetchAuthorizedResponse } from "@/lib/api-client";
import { Button } from "@/components/ui/button";
import { STANDARD_MAP_RELEASE as release } from "../../../../engine/world-map/standard-map-release";

/** 只移动等比原图的视窗，不用地图投影、画布或二次制图。 */
export default function StandardChinaMap({ bookId, onClose }: { bookId: string; onClose: () => void }) {
  const [request, setRequest] = useState(0);
  const [src, setSrc] = useState<string>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string>();
  const [zoom, setZoom] = useState(1);
  const viewport = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const drag = useRef<{ id: number; x: number; y: number } | undefined>(undefined);
  const focus = useRef({ x: 0.5, y: 0.5 });

  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    setBusy(true);
    setError(undefined);
    setSrc(undefined);
    async function load() {
      try {
        const response = await fetchAuthorizedResponse(`/api/books/${encodeURIComponent(bookId)}/world-map/standard-map`, {
          method: request ? "POST" : "GET", cache: "no-store", signal: controller.signal, redirect: "error", mode: "same-origin",
        });
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        if (blob.type !== "image/jpeg" || blob.size !== release.bytes) throw new Error("原图格式或大小与审图号不匹配，请重新下载。");
        url = URL.createObjectURL(blob);
        setSrc(url);
      } catch (e) {
        if (controller.signal.aborted || (!request && e instanceof ApiRequestError && e.status === 404)) return;
        setError(e instanceof Error ? e.message : "标准地图暂时无法读取，请检查网络后重试。");
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    }
    void load();
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [bookId, request]);

  // 记录原图归一化坐标；缩放后保持选中的位置在视窗中心。
  function centerView() {
    const box = viewport.current, img = image.current;
    if (!box || !img) return;
    box.scrollLeft = img.offsetLeft + img.clientWidth * focus.current.x - box.clientWidth / 2;
    box.scrollTop = img.offsetTop + img.clientHeight * focus.current.y - box.clientHeight / 2;
  }
  useLayoutEffect(centerView, [zoom]);
  function resize(next: number, target?: { x: number; y: number }) {
    const box = viewport.current, img = image.current;
    if (!box || !img || !img.clientWidth || !img.clientHeight) return;
    focus.current = target ?? {
      x: (box.scrollLeft + box.clientWidth / 2 - img.offsetLeft) / img.clientWidth,
      y: (box.scrollTop + box.clientHeight / 2 - img.offsetTop) / img.clientHeight,
    };
    if (next === zoom) centerView();
    else setZoom(next);
  }

  return <section aria-label="中国标准地图" className="flex min-h-0 flex-1 flex-col bg-muted tabular-nums">
    <div className="flex shrink-0 flex-wrap items-center gap-1 bg-card p-1.5 text-xs">
      <Button variant="ghost" onClick={onClose}><ArrowLeft data-icon="inline-start" />返回矢量地图</Button>
      <span className="mr-auto px-2 font-medium">中国全域 · 标准地图</span>
      {src && <>
        <Button variant="ghost" onClick={() => resize(1, { x: 0.5, y: 0.5 })}><Scan data-icon="inline-start" />适应全图</Button>
        <Button variant="ghost" onClick={() => resize(3, { x: 0.73, y: 0.77 })}>南海诸岛</Button>
        <Button variant="ghost" size="icon" aria-label="缩小标准地图" disabled={zoom <= 1} onClick={() => resize(Math.max(1, zoom - 0.5))}><Minus /></Button>
        <span className="min-w-12 text-center" aria-live="polite">{zoom} 倍</span>
        <Button variant="ghost" size="icon" aria-label="放大标准地图" disabled={zoom >= 8} onClick={() => resize(Math.min(8, zoom + 0.5))}><Plus /></Button>
      </>}
    </div>
    {src ? <div ref={viewport} role="region" tabIndex={0} aria-label="标准地图原图，可用方向键或拖动平移"
      className="relative min-h-0 flex-1 overflow-auto overscroll-contain focus-visible:outline-ring [container-type:size]"
      style={{ cursor: zoom > 1 ? "grab" : "default" }}
      onPointerDown={event => {
        if (zoom <= 1 || event.button !== 0 || event.pointerType === "touch") return;
        const box = event.currentTarget;
        box.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: box.scrollLeft + event.clientX, y: box.scrollTop + event.clientY };
      }}
      onPointerMove={event => {
        const start = drag.current;
        if (!start || start.id !== event.pointerId) return;
        event.currentTarget.scrollLeft = start.x - event.clientX;
        event.currentTarget.scrollTop = start.y - event.clientY;
      }}
      onLostPointerCapture={() => { drag.current = undefined; }}>
      <div className="flex min-h-full min-w-full w-max items-center justify-center">
        <img ref={image} src={src} alt={`中华人民共和国 · ${release.approval}`} draggable={false}
          className="block h-auto max-w-none shrink-0 select-none" width={2183} height={2663}
          style={{ width: `min(${100 * zoom}cqw, ${100 * zoom * 2183 / 2663}cqh)` }}
          onError={() => { setSrc(undefined); setError("浏览器无法显示标准地图原图，请重试或返回矢量地图。"); }} />
      </div>
    </div> : <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-auto px-5 text-center text-sm">
      <strong>中华人民共和国 · 竖版全图</strong>
      {busy ? <p role="status">{request ? "正在下载并校验原图…" : "正在检查本地原图…"}</p> : <>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <p className="text-muted-foreground">从中国政府网下载原图，保存到本机后可离线查看。标准地图不叠加作品地点和路线。</p>
        <Button variant="outline" onClick={() => setRequest(n => n + 1)}><Download data-icon="inline-start" />{error ? "重新下载" : "下载标准地图"} · {(release.bytes / 1024 / 1024).toFixed(2)} MiB</Button>
      </>}
    </div>}
    <footer className="flex shrink-0 flex-wrap justify-center gap-x-3 bg-card px-3 py-1.5 text-xs">
      <strong>审图号：{release.approval}</strong>
      <span>自然资源部监制 · 来源：<a className="underline underline-offset-2" href={release.url} target="_blank" rel="noopener noreferrer">中国政府网</a></span>
    </footer>
  </section>;
}
