/**
 * 跨尺度镜头飞行：时长规划 + 可跳过的状态机（星图 → 星球 → 2D 平面）。
 *
 * 时长（对照 DESIGN.md「世界地图动效令牌」与分层返工计划 §5）：
 * - 星图 → 星球：800ms 镜头飞向天体；
 * - 星球 → 2D：600ms 镜头对正经纬框 + 180ms 交叉淡入；
 * - 星图 → 星球 → 2D 整条链合计 1580ms（≤ 1600ms 预算）；
 * - 返回上一层：各段 × 0.8，段序反转（先淡出再拉远）；
 * - 减少动效（prefers-reduced-motion）：不做相机飞行，统一 160ms 直接淡入淡出；
 * - 任意时刻 `skip()` 立即推进到 `done` 并触发完成回调（只触发一次）。
 */

import { useCallback, useEffect, useRef, useState } from "react";

export type SpaceScale = "star-map-3d" | "planet-3d" | "2d";
export type FlightDirection = "drill" | "back";
export type FlightPhase = "idle" | "flying" | "fading" | "done";

export const CAMERA_FLIGHT_MS = {
  starToPlanet: 800,
  planetAlign: 600,
  planetFade: 180,
  reducedFade: 160,
  backFactor: 0.8,
  chainBudget: 1600,
} as const;

export interface FlightSegment {
  readonly phase: "flying" | "fading";
  readonly durationMs: number;
  readonly from: SpaceScale;
  readonly to: SpaceScale;
}

export interface FlightPlan {
  readonly from: SpaceScale;
  readonly to: SpaceScale;
  readonly direction: FlightDirection;
  readonly reduced: boolean;
  /** 是否包含相机飞行（减少动效时为 false）。 */
  readonly cameraFlight: boolean;
  readonly segments: readonly FlightSegment[];
  readonly totalMs: number;
}

const SCALE_ORDER: Readonly<Record<SpaceScale, number>> = { "star-map-3d": 0, "planet-3d": 1, "2d": 2 };
const SCALES_BY_ORDER: readonly SpaceScale[] = ["star-map-3d", "planet-3d", "2d"];

function drillSegmentsBetween(outer: SpaceScale, inner: SpaceScale): FlightSegment[] {
  if (outer === "star-map-3d" && inner === "planet-3d") {
    return [{ phase: "flying", durationMs: CAMERA_FLIGHT_MS.starToPlanet, from: outer, to: inner }];
  }
  if (outer === "planet-3d" && inner === "2d") {
    return [
      { phase: "flying", durationMs: CAMERA_FLIGHT_MS.planetAlign, from: outer, to: inner },
      { phase: "fading", durationMs: CAMERA_FLIGHT_MS.planetFade, from: outer, to: inner },
    ];
  }
  // 同尺度切换（星图 → 星图子图、星球 → 星球）：只做短淡入。
  return [{ phase: "fading", durationMs: CAMERA_FLIGHT_MS.planetFade, from: outer, to: inner }];
}

/** 规划一次跨尺度镜头飞行（可跨多级，例如星图直达 2D）。 */
export function planCameraFlight(params: {
  readonly from: SpaceScale;
  readonly to: SpaceScale;
  readonly direction?: FlightDirection;
  readonly reduced?: boolean;
}): FlightPlan {
  const { from, to } = params;
  const reduced = params.reduced === true;
  const direction: FlightDirection = params.direction ?? (SCALE_ORDER[to] >= SCALE_ORDER[from] ? "drill" : "back");

  if (reduced) {
    const segments: FlightSegment[] = [{ phase: "fading", durationMs: CAMERA_FLIGHT_MS.reducedFade, from, to }];
    return { from, to, direction, reduced, cameraFlight: false, segments, totalMs: CAMERA_FLIGHT_MS.reducedFade };
  }

  const outerIdx = Math.min(SCALE_ORDER[from], SCALE_ORDER[to]);
  const innerIdx = Math.max(SCALE_ORDER[from], SCALE_ORDER[to]);
  let segments: FlightSegment[] = [];
  if (outerIdx === innerIdx) {
    segments = drillSegmentsBetween(from, to);
  } else {
    for (let i = outerIdx; i < innerIdx; i += 1) {
      segments.push(...drillSegmentsBetween(SCALES_BY_ORDER[i]!, SCALES_BY_ORDER[i + 1]!));
    }
  }

  if (direction === "back") {
    segments = segments
      .slice()
      .reverse()
      .map((seg) => ({
        phase: seg.phase,
        durationMs: Math.round(seg.durationMs * CAMERA_FLIGHT_MS.backFactor),
        from: seg.to,
        to: seg.from,
      }));
  }

  const totalMs = segments.reduce((sum, seg) => sum + seg.durationMs, 0);
  return {
    from,
    to,
    direction,
    reduced,
    cameraFlight: segments.some((seg) => seg.phase === "flying"),
    segments,
    totalMs,
  };
}

export interface FlightState {
  readonly phase: FlightPhase;
  readonly segmentIndex: number;
  /** 当前段开始的时间戳（ms，来自 timers.now）。 */
  readonly segmentStartedAt: number;
  readonly skipped: boolean;
}

export interface FlightTimers {
  readonly setTimeout: (fn: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
  readonly now: () => number;
}

const defaultTimers: FlightTimers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  now: () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
};

export interface CameraFlightController {
  start(): void;
  /** 跳过：立即推进到 done 并触发完成回调。 */
  skip(): void;
  /** 取消：停止计时，不触发完成回调（组件卸载用）。 */
  cancel(): void;
  getState(): FlightState;
  /** 当前段的 0–1 进度（未开始 0，完成 1）。 */
  getSegmentProgress(): number;
}

export function createCameraFlight(
  plan: FlightPlan,
  callbacks: {
    readonly onPhaseChange?: (state: FlightState) => void;
    readonly onDone?: (info: { readonly skipped: boolean }) => void;
  } = {},
  timers: FlightTimers = defaultTimers,
): CameraFlightController {
  let state: FlightState = { phase: "idle", segmentIndex: -1, segmentStartedAt: 0, skipped: false };
  let handle: unknown = null;
  let finished = false;

  const emit = (next: FlightState) => {
    state = next;
    callbacks.onPhaseChange?.(state);
  };

  const finish = (skipped: boolean) => {
    if (finished) return;
    finished = true;
    if (handle !== null) timers.clearTimeout(handle);
    handle = null;
    emit({ phase: "done", segmentIndex: plan.segments.length, segmentStartedAt: timers.now(), skipped });
    callbacks.onDone?.({ skipped });
  };

  const runSegment = (index: number) => {
    const seg = plan.segments[index];
    if (!seg) {
      finish(false);
      return;
    }
    emit({ phase: seg.phase, segmentIndex: index, segmentStartedAt: timers.now(), skipped: false });
    handle = timers.setTimeout(() => {
      handle = null;
      runSegment(index + 1);
    }, seg.durationMs);
  };

  return {
    start() {
      if (state.phase !== "idle" || finished) return;
      runSegment(0);
    },
    skip() {
      finish(true);
    },
    cancel() {
      if (handle !== null) timers.clearTimeout(handle);
      handle = null;
      finished = true;
    },
    getState() {
      return state;
    },
    getSegmentProgress() {
      if (state.phase === "done") return 1;
      const seg = plan.segments[state.segmentIndex];
      if (!seg || seg.durationMs <= 0) return 0;
      return Math.min(1, Math.max(0, (timers.now() - state.segmentStartedAt) / seg.durationMs));
    },
  };
}

/** 位移类镜头曲线：ease-in-out（DESIGN.md Motion：位移用 ease-in-out）。 */
export function easeInOutCubic(t: number): number {
  const x = Math.min(1, Math.max(0, t));
  return x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2;
}

/** React 包装：视图里发起 / 跳过飞行，并订阅当前阶段。 */
export function useCameraFlight() {
  const controllerRef = useRef<CameraFlightController | null>(null);
  const planRef = useRef<FlightPlan | null>(null);
  const [phase, setPhase] = useState<FlightPhase>("idle");
  const [plan, setPlan] = useState<FlightPlan | null>(null);

  useEffect(() => () => controllerRef.current?.cancel(), []);

  const start = useCallback((nextPlan: FlightPlan, onDone: () => void) => {
    controllerRef.current?.cancel();
    planRef.current = nextPlan;
    setPlan(nextPlan);
    const controller = createCameraFlight(nextPlan, {
      onPhaseChange: (s) => setPhase(s.phase),
      onDone: () => {
        setPhase("idle");
        setPlan(null);
        planRef.current = null;
        onDone();
      },
    });
    controllerRef.current = controller;
    controller.start();
  }, []);

  const skip = useCallback(() => controllerRef.current?.skip(), []);

  return { phase, plan, controllerRef, planRef, start, skip, active: phase === "flying" || phase === "fading" };
}
