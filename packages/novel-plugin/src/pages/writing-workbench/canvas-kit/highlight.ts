/**
 * 画布临时高亮：接受一组 id 并按类别着色。
 *
 * 用途：
 * - AI 指认「你看这几个地点」（focus）；
 * - AI 写入后闪示本次变化（created / changed / removed），过几秒自动褪去；
 * - 差异审阅时常驻三色高亮（sticky），直到作者接受或拒绝。
 *
 * 纯 UI 状态：绝不写进文档或导出物。颜色与动效在 studio `canvas-theme.css` 的
 * `.nf-canvas-hl--*` 里按主题令牌定义，并带 prefers-reduced-motion 降级。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { CanvasChangeSet } from "../../../engine/canvas-collab/types.js";

export type CanvasHighlightKind = "created" | "changed" | "removed" | "focus";

export const CANVAS_HIGHLIGHT_LABELS: Readonly<Record<CanvasHighlightKind, string>> = {
  created: "新增",
  changed: "修改",
  removed: "删除",
  focus: "指认",
};

/** AI 写入后闪示的默认时长。 */
export const CANVAS_HIGHLIGHT_FLASH_MS = 6000;

export type CanvasHighlightMap = ReadonlyMap<string, CanvasHighlightKind>;

export function highlightFromChangeSet(changes: CanvasChangeSet): Map<string, CanvasHighlightKind> {
  const map = new Map<string, CanvasHighlightKind>();
  for (const id of changes.created) map.set(id, "created");
  for (const id of changes.changed) map.set(id, "changed");
  for (const id of changes.removed) map.set(id, "removed");
  return map;
}

export function highlightFromIds(ids: readonly string[], kind: CanvasHighlightKind = "focus"): Map<string, CanvasHighlightKind> {
  return new Map(ids.map((id) => [id, kind]));
}

/** 节点/连线应挂的类名；没有高亮时返回空串。 */
export function canvasHighlightClass(kind: CanvasHighlightKind | undefined): string {
  return kind ? `nf-canvas-hl nf-canvas-hl--${kind}` : "";
}

export interface CanvasHighlightController {
  readonly highlights: CanvasHighlightMap;
  readonly sticky: boolean;
  /** 显示一组高亮；sticky=false 时 durationMs 后自动清除。 */
  show(next: ReadonlyMap<string, CanvasHighlightKind>, options?: { readonly sticky?: boolean; readonly durationMs?: number }): void;
  clear(): void;
  kindOf(id: string): CanvasHighlightKind | undefined;
}

export function useCanvasHighlight(defaultDurationMs: number = CANVAS_HIGHLIGHT_FLASH_MS): CanvasHighlightController {
  const [state, setState] = useState<{ readonly map: CanvasHighlightMap; readonly sticky: boolean }>({ map: new Map(), sticky: false });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const clear = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setState({ map: new Map(), sticky: false });
  }, []);

  const show = useCallback<CanvasHighlightController["show"]>((next, options) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const sticky = options?.sticky ?? false;
    setState({ map: new Map(next), sticky });
    if (!sticky && next.size > 0) {
      timer.current = setTimeout(() => {
        timer.current = null;
        setState({ map: new Map(), sticky: false });
      }, options?.durationMs ?? defaultDurationMs);
    }
  }, [defaultDurationMs]);

  const kindOf = useCallback((id: string) => state.map.get(id), [state.map]);

  return useMemo(() => ({ highlights: state.map, sticky: state.sticky, show, clear, kindOf }), [clear, kindOf, show, state.map, state.sticky]);
}
