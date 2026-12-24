import type { Pos2D } from "../world-map-client-types";

export interface AtlasStagePoint {
  readonly locationId: string | null;
  readonly pos: Pos2D;
  readonly clientX: number;
  readonly clientY: number;
}

export interface AtlasInputCallbacks {
  /** 返回 true 消费点选，不触发默认选择或双击下钻。 */
  onPoint?(point: AtlasStagePoint): boolean | void;
  /** 越过 5 CSS 像素才开始拖动；返回 true 接管本次手势，不平移地图。 */
  onDragStart?(origin: AtlasStagePoint): boolean | void;
  onDragMove?(point: AtlasStagePoint): void;
  onDragEnd?(point: AtlasStagePoint): void;
  onDragCancel?(lastValidPoint: AtlasStagePoint): void;
  onHoverPoint?(point: AtlasStagePoint | null): void;
}

type XY = { x: number; y: number };
type Pointer = { clientX: number; clientY: number; pointerId: number };
type Rect = { left: number; top: number; width: number; height: number };

/** CSS 可缩放、画布可有偏移，投影使用 Phaser 相机的逻辑像素而非设备像素。 */
export function clientToScreen(clientX: number, clientY: number, rect: Rect, width: number, height: number): XY | null {
  if (!(rect.width > 0 && rect.height > 0 && width > 0 && height > 0)) return null;
  const x = (clientX - rect.left) / rect.width;
  const y = (clientY - rect.top) / rect.height;
  return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x: x * width, y: y * height } : null;
}

export function worldToPos({ x, y }: XY, width: number, height: number): Pos2D | null {
  const u = x / width, v = y / height;
  return width > 0 && height > 0 && u >= 0 && u <= 1 && v >= 0 && v <= 1 ? { u, v } : null;
}

interface AtlasGestureHost {
  callbacks(): AtlasInputCallbacks;
  point(e: Pointer, locationId?: string | null): AtlasStagePoint | null;
  pan(dxClient: number, dyClient: number): void;
  select(point: AtlasStagePoint | null): void;
  preview(point: AtlasStagePoint | null): void;
}

/** 单指手势：挂起 → 平移或工具捕获；只有捕获后正常放手才发送 end。 */
export function createAtlasGesture(host: AtlasGestureHost) {
  let active: { start: Pointer; last: Pointer; origin: AtlasStagePoint | null; valid: AtlasStagePoint | null; mode: "pending" | "pan" | "tool" } | null = null;
  const cancel = () => {
    const drag = active;
    active = null;
    if (drag?.mode === "tool" && drag.valid) {
      host.preview(null);
      host.callbacks().onDragCancel?.(drag.valid);
    }
  };
  const advance = (e: Pointer, release: boolean) => {
    const drag = active;
    if (!drag || drag.start.pointerId !== e.pointerId) return;
    if (drag.mode === "pending") {
      if (Math.hypot(e.clientX - drag.start.clientX, e.clientY - drag.start.clientY) < 5) {
        if (release) {
          active = null;
          const point = host.point(e);
          if (Boolean(point) !== Boolean(drag.origin)) return;
          if (!point || host.callbacks().onPoint?.(point) !== true) host.select(point);
        } else if (drag.origin && !host.point(e, drag.origin.locationId)) {
          cancel();
        }
        return;
      }
      drag.mode = drag.origin && host.callbacks().onDragStart?.(drag.origin) === true ? "tool" : "pan";
      if (active !== drag) return;
    }
    if (drag.mode === "pan") {
      host.pan(e.clientX - drag.last.clientX, e.clientY - drag.last.clientY);
      drag.last = e;
      if (release) active = null;
      return;
    }
    const point = host.point(e, drag.origin!.locationId);
    if (!point) { cancel(); return; }
    drag.valid = point;
    if (release) {
      active = null;
      host.preview(null);
      host.callbacks().onDragEnd?.(point);
    } else {
      host.preview(point);
      host.callbacks().onDragMove?.(point);
    }
  };
  return {
    pointerId: () => active?.start.pointerId,
    down(e: Pointer) {
      if (active) return;
      const origin = host.point(e);
      active = { start: e, last: e, origin, valid: origin, mode: "pending" };
    },
    move: (e: Pointer) => advance(e, false),
    up: (e: Pointer) => advance(e, true),
    cancel,
  };
}
