/**
 * 世界地图统一可拖分隔条（支持左侧目录树右缘、右侧检查器/证据栏左缘）。
 *
 * - 指针拖拽即时零回弹（0ms），松手后提交持久化偏好；
 * - 键盘调整：ArrowLeft / ArrowRight（16px，Shift 32px）、Home / End（极值）、Enter（复位默认宽度）；
 * - 双击复位默认宽度；
 * - 热区 ≥ 12px 宽全高无死缝，悬停与可见焦点均给出清晰分割高亮，遵循 prefers-reduced-motion。
 */

import { useEffect, useRef, useState } from "react";
import { ATLAS_RESIZE_FAST_STEP, ATLAS_RESIZE_STEP } from "./atlas-layout";

export interface AtlasResizeHandleProps {
  /** "left" 表示位于左侧栏右缘（向右拖变宽）；"right" 表示位于右侧栏左缘（向左拖变宽）。 */
  readonly side: "left" | "right";
  readonly label: string;
  readonly controlsId?: string;
  readonly width: number;
  readonly minWidth: number;
  readonly maxWidth: number;
  readonly defaultWidth: number;
  /** 拖拽过程中的实时预览宽度回调（仅更新当前视图，不写持久存储）。 */
  readonly onPreviewWidth?: (width: number | null) => void;
  /** 用户完成拖拽、键盘调整或双击复位后的主动提交回调（写入按书偏好）。 */
  readonly onCommitWidth: (width: number) => void;
  readonly testId?: string;
}

export function AtlasResizeHandle({
  side,
  label,
  controlsId,
  width,
  minWidth,
  maxWidth,
  defaultWidth,
  onPreviewWidth,
  onCommitWidth,
  testId,
}: AtlasResizeHandleProps) {
  const dragRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const effectiveMin = Math.min(minWidth, maxWidth);
  const effectiveMax = Math.max(minWidth, maxWidth);
  const clamp = (val: number) => Math.min(effectiveMax, Math.max(effectiveMin, Math.round(val)));

  useEffect(() => {
    return () => {
      dragRef.current = null;
    };
  }, []);

  const computeNextFromPointer = (startX: number, startWidth: number, clientX: number): number => {
    const delta = side === "left" ? clientX - startX : startX - clientX;
    return clamp(startWidth + delta);
  };

  const resetToDefault = () => {
    dragRef.current = null;
    setDragging(false);
    onPreviewWidth?.(null);
    onCommitWidth(clamp(defaultWidth));
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-controls={controlsId}
      aria-valuenow={width}
      aria-valuemin={effectiveMin}
      aria-valuemax={effectiveMax}
      tabIndex={0}
      data-testid={testId}
      data-side={side}
      data-dragging={dragging ? "true" : "false"}
      title={`${label}（拖动调整 · 方向键微调 · 双击或回车复位 ${defaultWidth}px）`}
      onPointerDown={(event) => {
        if (event.button !== 0 || dragRef.current) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.focus();
        if (typeof event.currentTarget.setPointerCapture === "function") {
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            // 测试环境未挂载真实指针时忽略
          }
        }
        dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: width };
        setDragging(true);
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        event.stopPropagation();
        onPreviewWidth?.(computeNextFromPointer(drag.startX, drag.startWidth, event.clientX));
      }}
      onPointerUp={(event) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        event.stopPropagation();
        const committed = computeNextFromPointer(drag.startX, drag.startWidth, event.clientX);
        dragRef.current = null;
        setDragging(false);
        onPreviewWidth?.(null);
        onCommitWidth(committed);
      }}
      onLostPointerCapture={(event) => {
        if (dragRef.current?.pointerId !== event.pointerId) return;
        dragRef.current = null;
        setDragging(false);
        onPreviewWidth?.(null);
      }}
      onDoubleClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        resetToDefault();
      }}
      onKeyDown={(event) => {
        const step = event.shiftKey ? ATLAS_RESIZE_FAST_STEP : ATLAS_RESIZE_STEP;
        let next: number | undefined;
        if (event.key === "ArrowLeft") {
          next = side === "left" ? width - step : width + step;
        } else if (event.key === "ArrowRight") {
          next = side === "left" ? width + step : width - step;
        } else if (event.key === "Home") {
          next = effectiveMin;
        } else if (event.key === "End") {
          next = effectiveMax;
        } else if (event.key === "Enter") {
          next = clamp(defaultWidth);
        }
        if (next === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        onPreviewWidth?.(null);
        onCommitWidth(clamp(next));
      }}
      className="group relative z-20 flex h-full w-3 shrink-0 -mx-1.5 cursor-col-resize touch-none select-none items-center justify-center outline-none"
    >
      <span
        aria-hidden="true"
        className={`h-full w-0.5 rounded-full transition-colors duration-150 ease-out motion-reduce:transition-none ${
          dragging
            ? "bg-primary"
            : "bg-transparent group-hover:bg-primary/45 group-focus-visible:bg-primary"
        }`}
      />
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute top-1/2 h-8 w-1 -translate-y-1/2 rounded-full transition-opacity duration-150 ease-out motion-reduce:transition-none ${
          dragging
            ? "bg-primary opacity-100"
            : "bg-primary/60 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
        } group-focus-visible:ring-2 group-focus-visible:ring-ring/60`}
      />
    </div>
  );
}
