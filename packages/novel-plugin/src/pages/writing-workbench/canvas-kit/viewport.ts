/**
 * 画布视口记忆：按「作品 + 视图」记住上次的平移与缩放，下次打开回到原处。
 *
 * 只存视口，不存节点坐标——树与泳道的位置都由数据算出，存了反而会和数据对不上。
 * 这是每位读者自己的浏览习惯，放 localStorage 即可；读写失败（隐私模式、存储被禁）时
 * 退回默认视图，不影响画布本身。
 *
 * 由原 `canvas-viewport.ts` 迁入 canvas-kit，并补上 React Flow 接入用的 usePersistentViewport。
 */

import { useCallback, useEffect, useMemo, useRef } from "react";

export interface SavedViewport {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

const PREFIX = "novelfork:canvas-viewport:";

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** 视口键：`<书>:<视图>[:<子对象>]`，例如 `book-1:workflow:standard-write`。 */
export function canvasViewportKey(bookId: string | undefined, view: string, sub?: string): string | undefined {
  if (!bookId) return undefined;
  return sub ? `${bookId}:${view}:${sub}` : `${bookId}:${view}`;
}

export function readSavedViewport(key: string | undefined): SavedViewport | null {
  if (!key) return null;
  try {
    const raw = storage()?.getItem(PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedViewport>;
    const { x, y, zoom } = parsed;
    if (![x, y, zoom].every((value) => typeof value === "number" && Number.isFinite(value)) || zoom! <= 0) return null;
    return { x: x!, y: y!, zoom: zoom! };
  } catch {
    return null;
  }
}

export function saveViewport(key: string | undefined, viewport: SavedViewport): void {
  if (!key) return;
  try {
    storage()?.setItem(PREFIX + key, JSON.stringify({
      x: Math.round(viewport.x),
      y: Math.round(viewport.y),
      zoom: Math.round(viewport.zoom * 1000) / 1000,
    }));
  } catch {
    // 存不下就算了：下次打开用默认视图
  }
}

export function forgetViewport(key: string | undefined): void {
  if (!key) return;
  try {
    storage()?.removeItem(PREFIX + key);
  } catch {
    // 同上
  }
}

export interface PersistentViewport {
  /** 读到的上次视口；没有时为 null，此时应 fitView。 */
  readonly savedViewport: SavedViewport | null;
  /** 有记忆时不要 fitView，直接用 defaultViewport。 */
  readonly shouldFitView: boolean;
  /** 接到 ReactFlow 的 onMoveEnd：停下后防抖写入。 */
  readonly onMoveEnd: (event: unknown, viewport: SavedViewport) => void;
  /** 作者主动「适配全部」后调用，清掉记忆，下次打开回到适配视图。 */
  readonly forget: () => void;
}

/**
 * React Flow 视口记忆：
 * ```tsx
 * const vp = usePersistentViewport(canvasViewportKey(bookId, "workflow", recipeId));
 * <ReactFlow fitView={vp.shouldFitView} defaultViewport={vp.savedViewport ?? undefined} onMoveEnd={vp.onMoveEnd} />
 * ```
 * 键变化（换书、换方案）时重新读取；写入防抖 250ms，避免连续滚轮缩放频繁写存储。
 */
export function usePersistentViewport(key: string | undefined, debounceMs = 250): PersistentViewport {
  const savedViewport = useMemo(() => readSavedViewport(key), [key]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<{ key: string | undefined; viewport: SavedViewport } | null>(null);

  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const next = pending.current;
    pending.current = null;
    if (next) saveViewport(next.key, next.viewport);
  }, []);

  useEffect(() => () => flush(), [flush, key]);

  const onMoveEnd = useCallback((_event: unknown, viewport: SavedViewport) => {
    if (!key || !viewport) return;
    pending.current = { key, viewport };
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(flush, debounceMs);
  }, [debounceMs, flush, key]);

  const forget = useCallback(() => {
    pending.current = null;
    if (timer.current) clearTimeout(timer.current);
    forgetViewport(key);
  }, [key]);

  return { savedViewport, shouldFitView: savedViewport === null, onMoveEnd, forget };
}
