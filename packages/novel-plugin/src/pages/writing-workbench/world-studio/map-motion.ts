/**
 * 世界地图 2D 动效令牌与 prefers-reduced-motion 无障碍降级（返工计划 §5，对应 DESIGN.md Motion 节）。
 *
 * 所有时长与曲线单一来源于此处，React Flow 平滑缩放、层交叉淡入、叠层切换、
 * 托盘落位弹簧、悬停聚光与战争迷雾全部通过本模块解析，严禁各组件硬编码散落时长。
 */

import { useEffect, useState } from "react";

export const MAP_MOTION_CSS_VARS = {
  "--motion-map-drill-zoom": "600ms",
  "--motion-map-drill-fade": "180ms",
  "--motion-map-stack": "180ms",
  "--motion-map-place": "220ms",
  "--motion-map-spotlight": "140ms",
  "--motion-map-fog": "260ms",
  "--motion-map-lod": "120ms",
  "--motion-map-route-flow": "1600ms",
  "--motion-map-ease-out": "cubic-bezier(0.22, 1, 0.36, 1)",
} as const;

export const MAP_MOTION_REDUCED_CSS_VARS = {
  "--motion-map-drill-zoom": "0ms",
  "--motion-map-drill-fade": "160ms",
  "--motion-map-stack": "0ms",
  "--motion-map-place": "0ms",
  "--motion-map-spotlight": "0ms",
  "--motion-map-fog": "0ms",
  "--motion-map-lod": "0ms",
  "--motion-map-route-flow": "0ms",
  "--motion-map-ease-out": "linear",
} as const;

export interface MapMotionProfile {
  readonly reduced: boolean;
  /** 层级钻入：父图缩放聚焦到子图框时长（ms）。减少动效时为 0（不生成缩放过渡）。 */
  readonly drillZoomMs: number;
  /** 层级钻入：子图交叉淡入时长（ms）。减少动效时为 160ms 直接淡入淡出。 */
  readonly drillFadeMs: number;
  /** 返回上一层：反向缩放时长（钻入 × 0.8 = 480ms）；减少动效时为 0。 */
  readonly backZoomMs: number;
  /** 返回上一层：淡入淡出时长（ms）。 */
  readonly backFadeMs: number;
  /** 切换叠层（地表 ↔ 地下 ↔ 秘境）：180ms；减少动效时为 0（立即替换）。 */
  readonly stackSwitchMs: number;
  /** 叠层切换时的垂直位移（px）：正常 8px；减少动效时为 0。 */
  readonly stackOffsetPx: number;
  /** 托盘落位临界阻尼弹簧：220ms；减少动效时为 0（立即出现）。 */
  readonly placeSpringMs: number;
  /** 悬停聚光降噪与子图框高亮：140ms；减少动效时为 0。 */
  readonly spotlightMs: number;
  /** 迷雾揭开时长：260ms；减少动效时为 0。 */
  readonly fogRevealMs: number;
  /** 地名 LOD 显隐时长：120ms；减少动效时为 0。 */
  readonly lodFadeMs: number;
  /** 路线流动动画是否启用：减少动效时关闭（静态虚线 + 箭头）。 */
  readonly routeFlowEnabled: boolean;
  /** React Flow fitView / setViewport 的平滑插值开关。 */
  readonly viewportInterpolate: "smooth" | "linear";
  /** 标准进入缓动曲线。 */
  readonly easeOut: string;
}

export function resolveMapMotion(reduced: boolean): MapMotionProfile {
  if (reduced) {
    return {
      reduced: true,
      drillZoomMs: 0,
      drillFadeMs: 160,
      backZoomMs: 0,
      backFadeMs: 160,
      stackSwitchMs: 0,
      stackOffsetPx: 0,
      placeSpringMs: 0,
      spotlightMs: 0,
      fogRevealMs: 0,
      lodFadeMs: 0,
      routeFlowEnabled: false,
      viewportInterpolate: "linear",
      easeOut: "linear",
    };
  }
  return {
    reduced: false,
    drillZoomMs: 600,
    drillFadeMs: 180,
    backZoomMs: 480,
    backFadeMs: 144,
    stackSwitchMs: 180,
    stackOffsetPx: 8,
    placeSpringMs: 220,
    spotlightMs: 140,
    fogRevealMs: 260,
    lodFadeMs: 120,
    routeFlowEnabled: true,
    viewportInterpolate: "smooth",
    easeOut: "cubic-bezier(0.22, 1, 0.36, 1)",
  };
}

/** 读取当前环境的 prefers-reduced-motion 媒体查询（SSR / 简易测试环境安全降级为 false）。 */
export function readPrefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** 响应式检测 prefers-reduced-motion: reduce 钩子。 */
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

export function useMapMotion(): MapMotionProfile {
  const reduced = usePrefersReducedMotion();
  return resolveMapMotion(reduced);
}

/** 构造 React Flow 视口过渡参数：减少动效时不传入非零 duration，彻底消除缩放过渡。 */
export function buildViewportTransitionOptions(
  motion: MapMotionProfile,
  direction: "drill" | "back" | "fit" = "fit",
): { readonly duration: number; readonly interpolate?: "smooth" } {
  if (motion.reduced) {
    return { duration: 0 };
  }
  const duration = direction === "drill"
    ? motion.drillZoomMs
    : direction === "back"
      ? motion.backZoomMs
      : 320;
  return { duration, interpolate: "smooth" };
}
