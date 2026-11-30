/**
 * 真实地球可选在线瓦片层（Slice 1D）：
 * - 按 ReactFlow 缩放层级动态计算可见 XYZ 瓦片；
 * - 256 瓦片内存 LRU 缓存，视口变化自动中止过时请求；
 * - 通过 mercatorTileToEquirectStrips 逐条带重投影到等距圆柱世界画布，与国界线和 Haversine 测距严格对齐；
 * - 连续加载失败自动静默降级回离线矢量层并只提示一次；图片带 crossOrigin="anonymous"，无 CORS 时安全标记以防导出污染。
 */

import { memo, useEffect, useRef } from "react";

import type { GeoBoundsBox } from "../../../engine/world-map/earth-data";
import {
  buildTileUrl,
  mercatorTileToEquirectStrips,
  tileZoomForViewport,
  visibleTiles,
} from "./earth-tile-math";

export interface EarthTileLayerProps {
  readonly width: number;
  readonly height: number;
  readonly urlTemplate: string;
  readonly maxZoom: number;
  readonly zoom: number;
  readonly geoBounds?: GeoBoundsBox;
  readonly onFallbackNotice?: (message: string) => void;
}

const MAX_TILE_CACHE = 256;
const tileCache = new Map<string, HTMLImageElement>();

function getCachedTile(url: string): HTMLImageElement | undefined {
  const hit = tileCache.get(url);
  if (!hit) return undefined;
  // LRU 刷新
  tileCache.delete(url);
  tileCache.set(url, hit);
  return hit;
}

function setCachedTile(url: string, img: HTMLImageElement): void {
  if (tileCache.has(url)) tileCache.delete(url);
  tileCache.set(url, img);
  while (tileCache.size > MAX_TILE_CACHE) {
    const oldest = tileCache.keys().next().value;
    if (oldest !== undefined) tileCache.delete(oldest);
    else break;
  }
}

export const EarthTileLayer = memo(function EarthTileLayer({
  width,
  height,
  urlTemplate,
  maxZoom,
  zoom,
  geoBounds,
  onFallbackNotice,
}: EarthTileLayerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const warnedRef = useRef(false);

  useEffect(() => {
    warnedRef.current = false;
  }, [urlTemplate]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !urlTemplate) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;

    const bounds: GeoBoundsBox = geoBounds ?? { west: -180, south: -85, east: 180, north: 85 };
    const z = Math.min(maxZoom, Math.max(1, tileZoomForViewport(width, zoom, maxZoom)));
    const tiles = visibleTiles(bounds, z).slice(0, 96);

    let cancelled = false;
    let consecutiveErrors = 0;

    const drawTile = (img: HTMLImageElement, tile: (typeof tiles)[number]) => {
      if (cancelled) return;
      const strips = mercatorTileToEquirectStrips(
        tile,
        { width, height, ...(geoBounds ? { geoBounds } : {}) },
        16,
        img.naturalWidth || 256,
      );
      for (const s of strips) {
        if (s.dw <= 0 || s.dh <= 0) continue;
        ctx.drawImage(img, 0, s.sy, img.naturalWidth || 256, s.sh, s.dx, s.dy, s.dw, s.dh);
      }
    };

    ctx.clearRect(0, 0, width, height);

    const pendingImgs: HTMLImageElement[] = [];
    for (const tile of tiles) {
      const url = buildTileUrl(urlTemplate, tile);
      const cached = getCachedTile(url);
      if (cached && cached.complete && cached.naturalWidth > 0) {
        drawTile(cached, tile);
        continue;
      }
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        if (cancelled) return;
        consecutiveErrors = 0;
        setCachedTile(url, img);
        drawTile(img, tile);
      };
      img.onerror = () => {
        if (cancelled) return;
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3 && !warnedRef.current) {
          warnedRef.current = true;
          onFallbackNotice?.("在线瓦片加载失败（网络离线、地址不可达或服务未开启 CORS），已自动降级为本地离线矢量底图。");
        }
      };
      img.src = url;
      pendingImgs.push(img);
    }

    return () => {
      cancelled = true;
      for (const img of pendingImgs) {
        img.onload = null;
        img.onerror = null;
        img.src = "";
      }
    };
  }, [width, height, urlTemplate, maxZoom, zoom, geoBounds, onFallbackNotice]);

  return (
    <canvas
      ref={canvasRef}
      width={width}
      height={height}
      style={{ width, height }}
      className="pointer-events-none absolute inset-0 rounded-lg"
      data-testid="earth-tile-layer"
    />
  );
});
