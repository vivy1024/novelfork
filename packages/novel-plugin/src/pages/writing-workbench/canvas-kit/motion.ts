/**
 * 画布动效令牌与 prefers-reduced-motion 降级（四块 React Flow 画布共用）。
 *
 * 性格分档（全局前端规范）：
 * - 拖拽：即时跟手、零回弹（CSS 里 .dragging 不加 transition）；
 * - 视口适配 / 聚焦：ease-out 平滑插值；
 * - 悬停 / 切换：ease-out 140–200ms；
 * - 落印 / 变化闪示：临界阻尼弹簧。
 * 减少动效时视口过渡时长一律为 0，闪示改为静态描边（见 canvas-theme.css）。
 *
 * CSS 侧同名令牌在 studio `canvas-theme.css` 的 `.react-flow` 上定义；JS 只在需要
 * 给 React Flow 传时长（fitView / setCenter）时读取这里。
 */

import { useEffect, useState } from "react";

export const CANVAS_MOTION_TOKENS = {
  /** 视口适配（fitView）。 */
  viewportMs: 320,
  /** 双击聚焦到节点（setCenter）。 */
  focusMs: 380,
  /** 悬停 / 切换。 */
  hoverMs: 160,
  /** 节点坐标弹簧归位。 */
  settleMs: 340,
  /** 变化闪示一次脉冲。 */
  flashPulseMs: 900,
  easeOut: "cubic-bezier(0.22, 1, 0.36, 1)",
  spring: "cubic-bezier(0.34, 1.56, 0.64, 1)",
} as const;

export interface CanvasMotionProfile {
  readonly reduced: boolean;
  readonly viewportMs: number;
  readonly focusMs: number;
  readonly hoverMs: number;
  readonly settleMs: number;
}

export function resolveCanvasMotion(reduced: boolean): CanvasMotionProfile {
  if (reduced) return { reduced: true, viewportMs: 0, focusMs: 0, hoverMs: 0, settleMs: 0 };
  return {
    reduced: false,
    viewportMs: CANVAS_MOTION_TOKENS.viewportMs,
    focusMs: CANVAS_MOTION_TOKENS.focusMs,
    hoverMs: CANVAS_MOTION_TOKENS.hoverMs,
    settleMs: CANVAS_MOTION_TOKENS.settleMs,
  };
}

/** 读取当前环境的 prefers-reduced-motion（SSR / 简易测试环境安全降级为 false）。 */
export function readPrefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** 响应式检测 prefers-reduced-motion: reduce。 */
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(readPrefersReducedMotion);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setReduced(event.matches);
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    }
    return undefined;
  }, []);
  return reduced;
}

export function useCanvasMotion(): CanvasMotionProfile {
  return resolveCanvasMotion(usePrefersReducedMotion());
}
