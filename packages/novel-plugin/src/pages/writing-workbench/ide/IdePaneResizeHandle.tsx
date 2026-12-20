import { useEffect, useRef, useState } from "react";

const RESIZE_STEP = 16;
const RESIZE_FAST_STEP = 48;

export interface IdePaneResizeHandleProps {
  /** "left" 表示左侧栏右缘（向右拖变宽）；"right" 表示右侧栏左缘（向左拖变宽）。 */
  readonly side: "left" | "right";
  readonly label: string;
  readonly controlsId?: string;
  readonly width: number;
  readonly minWidth: number;
  readonly maxWidth: number;
  readonly defaultWidth: number;
  /** 外层绝对定位模式：给定左偏移像素时居中跨在分栏边界上。 */
  readonly positionLeft?: number;
  readonly onPreviewWidth?: (width: number | null) => void;
  readonly onCommitWidth: (width: number) => void;
  readonly onResetWidth?: () => void;
  readonly testId?: string;
}

export function IdePaneResizeHandle({
  side,
  label,
  controlsId,
  width,
  minWidth,
  maxWidth,
  defaultWidth,
  positionLeft,
  onPreviewWidth,
  onCommitWidth,
  onResetWidth,
  testId,
}: IdePaneResizeHandleProps) {
  const dragRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const effectiveMin = Math.min(minWidth, maxWidth);
  const effectiveMax = Math.max(minWidth, maxWidth);
  const clamp = (value: number) => Math.min(effectiveMax, Math.max(effectiveMin, Math.round(value)));

  useEffect(() => {
    return () => {
      dragRef.current = null;
    };
  }, []);

  const computeFromPointer = (startX: number, startWidth: number, clientX: number): number => {
    const delta = side === "left" ? clientX - startX : startX - clientX;
    return clamp(startWidth + delta);
  };

  const resetToDefault = () => {
    dragRef.current = null;
    setDragging(false);
    onPreviewWidth?.(null);
    if (onResetWidth) {
      onResetWidth();
      return;
    }
    onCommitWidth(clamp(defaultWidth));
  };

  const positionClass =
    typeof positionLeft === "number"
      ? "absolute inset-y-0 z-40 w-3 -translate-x-1/2"
      : side === "right"
        ? "absolute inset-y-0 left-0 z-20 w-3 -translate-x-1/2"
        : "absolute inset-y-0 right-0 z-20 w-3 translate-x-1/2";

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
      style={typeof positionLeft === "number" ? { left: `${positionLeft}px` } : undefined}
      title={`${label}（拖动调整 · 方向键微调 · 双击或回车复位）`}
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
        onPreviewWidth?.(computeFromPointer(drag.startX, drag.startWidth, event.clientX));
      }}
      onPointerUp={(event) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        event.stopPropagation();
        const committed = computeFromPointer(drag.startX, drag.startWidth, event.clientX);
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
        const step = event.shiftKey ? RESIZE_FAST_STEP : RESIZE_STEP;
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
          event.preventDefault();
          event.stopPropagation();
          resetToDefault();
          return;
        }
        if (next === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        onPreviewWidth?.(null);
        onCommitWidth(clamp(next));
      }}
      className={`group flex cursor-col-resize touch-none select-none items-center justify-center outline-none transition-colors duration-150 ease-out motion-reduce:transition-none hover:bg-primary/15 focus-visible:bg-primary/20 ${positionClass}`}
    >
      <span
        aria-hidden="true"
        className={`h-full w-0.5 rounded-full transition-colors duration-150 ease-out motion-reduce:transition-none ${
          dragging
            ? "bg-primary"
            : "bg-transparent group-hover:bg-primary/50 group-focus-visible:bg-primary"
        }`}
      />
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute top-1/2 h-8 w-1 -translate-y-1/2 rounded-full transition-opacity duration-150 ease-out motion-reduce:transition-none ${
          dragging
            ? "bg-primary opacity-100"
            : "bg-primary/65 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
        } group-focus-visible:ring-2 group-focus-visible:ring-ring/60`}
      />
    </div>
  );
}
