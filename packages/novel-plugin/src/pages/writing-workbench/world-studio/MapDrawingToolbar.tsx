/**
 * 51mazi 风格悬浮地图绘图工具栏 + 矢量图章弹层 + 颜色/粗细设置条。
 *
 * 与 51mazi MapDesign.vue 的操作逻辑保持一致，并针对 React Flow 世界画布深度融合：
 * - 浏览/地标模式（select / hand）：正常拖拽地图、拖动地标节点、连线、双击钻取子图；
 * - 绘图模式（pen / highlighter / shape / stamp / text / eraser）：在世界坐标系上直接手绘、
 *   拖放矢量图章、标注大洲/山海名，并支持完整撤销（Ctrl+Z）/ 重做（Ctrl+Y / Ctrl+Shift+Z）。
 */

import { memo, useState } from "react";
import {
  Eraser,
  Highlighter,
  MousePointer2,
  PenTool,
  Redo2,
  Shapes,
  Stamp,
  Trash2,
  Type,
  Undo2,
} from "lucide-react";

import {
  MAP_SHAPE_META,
  MAP_STAMP_LIBRARY,
  type MapStampMeta,
} from "./map-drawing-kit";
import type { MapShapeType, MapStampKind } from "./world-map-client-types";

export type MapCanvasTool = "select" | "pen" | "highlighter" | "shape" | "stamp" | "text" | "eraser";

export interface MapDrawingToolbarProps {
  readonly activeTool: MapCanvasTool;
  readonly onToolChange: (tool: MapCanvasTool) => void;
  readonly color: string;
  readonly onColorChange: (color: string) => void;
  readonly strokeSize: number;
  readonly onStrokeSizeChange: (size: number) => void;
  readonly shapeType: MapShapeType;
  readonly onShapeTypeChange: (shape: MapShapeType) => void;
  readonly stampKind: MapStampKind;
  readonly onStampKindChange: (kind: MapStampKind) => void;
  readonly stampScale: number;
  readonly onStampScaleChange: (scale: number) => void;
  readonly textStyle: "serif" | "sans" | "banner";
  readonly onTextStyleChange: (style: "serif" | "sans" | "banner") => void;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly annotationCount: number;
  readonly onClearAnnotations: () => void;
}

const COLOR_SWATCHES = [
  "#2c2218",
  "#8b3a2b",
  "#b45309",
  "#2f6b47",
  "#0369a1",
  "#6d28d9",
  "#dc2626",
  "#f59e0b",
  "#38bdf8",
  "#f8fafc",
] as const;

function StampPreviewIcon({ meta, color }: { readonly meta: MapStampMeta; readonly color: string }) {
  return (
    <svg width={24} height={24} viewBox="0 0 24 24" fill="none" className="shrink-0">
      {meta.fills?.map((d, idx) => (
        <path key={`f-${idx}`} d={d} fill={color} fillOpacity={0.25} />
      ))}
      {meta.strokes.map((d, idx) => (
        <path
          key={`s-${idx}`}
          d={d}
          stroke={color}
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
    </svg>
  );
}

export const MapDrawingToolbar = memo(function MapDrawingToolbar({
  activeTool,
  onToolChange,
  color,
  onColorChange,
  strokeSize,
  onStrokeSizeChange,
  shapeType,
  onShapeTypeChange,
  stampKind,
  onStampKindChange,
  stampScale,
  onStampScaleChange,
  textStyle,
  onTextStyleChange,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  annotationCount,
  onClearAnnotations,
}: MapDrawingToolbarProps) {
  const [popover, setPopover] = useState<"stamp" | "shape" | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const selectTool = (tool: MapCanvasTool) => {
    onToolChange(tool);
    if (tool === "stamp") {
      setPopover((prev) => (prev === "stamp" ? null : "stamp"));
    } else if (tool === "shape") {
      setPopover((prev) => (prev === "shape" ? null : "shape"));
    } else {
      setPopover(null);
    }
  };

  const toolBtn = (tool: MapCanvasTool, title: string, icon: React.ReactNode) => (
    <button
      type="button"
      onClick={() => selectTool(tool)}
      title={title}
      aria-label={title}
      data-testid={`map-tool-${tool}`}
      className={`flex size-8 items-center justify-center rounded-md transition-colors ${
        activeTool === tool
          ? "bg-primary text-primary-foreground shadow-xs"
          : "text-foreground/80 hover:bg-muted"
      }`}
    >
      {icon}
    </button>
  );

  const isDrawingMode = activeTool !== "select";

  return (
    <div
      className="pointer-events-auto relative flex flex-col items-center gap-1.5"
      data-testid="map-drawing-toolbar"
    >
      {/* 主悬浮工具条（对齐 51mazi 居中悬浮胶囊） */}
      <div className="flex items-center gap-1 rounded-xl border border-border/70 bg-background/94 px-2 py-1 shadow-md backdrop-blur-md">
        {toolBtn("select", "浏览 / 地标选择 (V)", <MousePointer2 className="size-4" />)}
        <span className="mx-0.5 h-5 w-px bg-border/70" />
        {toolBtn("pen", "压感画笔 (P)", <PenTool className="size-4" />)}
        {toolBtn("highlighter", "疆域荧光涂色笔 (M)", <Highlighter className="size-4" />)}
        {toolBtn("shape", "手绘几何图形 / 行军箭头 (G)", <Shapes className="size-4" />)}
        {toolBtn("stamp", "舆图矢量图章库 (S)", <Stamp className="size-4" />)}
        {toolBtn("text", "舆图文字标注 (T)", <Type className="size-4" />)}
        {toolBtn("eraser", "橡皮擦：点击或涂抹擦除绘制元素 (E)", <Eraser className="size-4" />)}

        <span className="mx-0.5 h-5 w-px bg-border/70" />
        <button
          type="button"
          onClick={onUndo}
          disabled={!canUndo}
          title="撤销 (Ctrl+Z)"
          aria-label="撤销"
          className="flex size-8 items-center justify-center rounded-md text-foreground/80 transition-colors hover:bg-muted disabled:opacity-35"
        >
          <Undo2 className="size-4" />
        </button>
        <button
          type="button"
          onClick={onRedo}
          disabled={!canRedo}
          title="重做 (Ctrl+Y)"
          aria-label="重做"
          className="flex size-8 items-center justify-center rounded-md text-foreground/80 transition-colors hover:bg-muted disabled:opacity-35"
        >
          <Redo2 className="size-4" />
        </button>

        {annotationCount > 0 ? (
          <>
            <span className="mx-0.5 h-5 w-px bg-border/70" />
            {confirmClear ? (
              <div className="flex items-center gap-1 px-1 text-2xs">
                <button
                  type="button"
                  onClick={() => {
                    onClearAnnotations();
                    setConfirmClear(false);
                  }}
                  className="rounded bg-destructive px-2 py-0.5 font-medium text-destructive-foreground"
                >
                  清空({annotationCount})
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClear(false)}
                  className="rounded border border-border px-1.5 py-0.5 text-muted-foreground hover:text-foreground"
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                title={`清空全部 ${annotationCount} 处手绘标注（不影响地标与路线）`}
                aria-label="清空手绘标注"
                className="flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
              >
                <Trash2 className="size-3.5" />
              </button>
            )}
          </>
        ) : null}
      </div>

      {/* 参数条：仅在启用绘图/图章/文字时显示，零视觉干扰 */}
      {isDrawingMode && activeTool !== "eraser" ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/60 bg-background/94 px-2.5 py-1.5 text-2xs shadow-sm backdrop-blur-md">
          {/* 预设色板 */}
          <div className="flex items-center gap-1">
            {COLOR_SWATCHES.map((swatch) => (
              <button
                key={swatch}
                type="button"
                onClick={() => onColorChange(swatch)}
                className={`size-4 rounded-full border transition-transform ${
                  color.toLowerCase() === swatch.toLowerCase()
                    ? "scale-125 border-primary ring-2 ring-primary/35"
                    : "border-border/80 hover:scale-110"
                }`}
                style={{ backgroundColor: swatch }}
                title={`颜色 ${swatch}`}
              />
            ))}
          </div>

          {(activeTool === "pen" || activeTool === "highlighter" || activeTool === "shape") ? (
            <label className="flex items-center gap-1.5 text-muted-foreground">
              <span>粗细</span>
              <input
                type="range"
                min={2}
                max={32}
                step={1}
                value={strokeSize}
                onChange={(e) => onStrokeSizeChange(Number(e.target.value))}
                className="w-20 accent-primary"
              />
              <span className="w-5 text-right tabular-nums text-foreground">{strokeSize}</span>
            </label>
          ) : null}

          {activeTool === "stamp" ? (
            <label className="flex items-center gap-1.5 text-muted-foreground">
              <span>缩放</span>
              <input
                type="range"
                min={0.5}
                max={2.6}
                step={0.1}
                value={stampScale}
                onChange={(e) => onStampScaleChange(Number(e.target.value))}
                className="w-20 accent-primary"
              />
              <span className="w-7 text-right tabular-nums text-foreground">{stampScale.toFixed(1)}×</span>
              <button
                type="button"
                onClick={() => setPopover((prev) => (prev === "stamp" ? null : "stamp"))}
                className="ml-1 rounded border border-border px-1.5 py-0.5 text-2xs text-foreground hover:bg-muted"
              >
                图章库
              </button>
            </label>
          ) : null}

          {activeTool === "text" ? (
            <div className="flex items-center gap-1">
              {(
                [
                  ["serif", "古卷宋体"],
                  ["banner", "卷轴铭牌"],
                  ["sans", "现代无衬线"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => onTextStyleChange(key)}
                  className={`rounded px-2 py-0.5 transition-colors ${
                    textStyle === key
                      ? "bg-primary/15 font-medium text-primary"
                      : "text-muted-foreground hover:bg-muted"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 图形子选择器弹层（对齐 51mazi ShapeToolPanel） */}
      {popover === "shape" ? (
        <div
          className="flex items-center gap-1 rounded-xl border border-border/70 bg-background/96 p-1.5 shadow-lg backdrop-blur-md"
          data-testid="map-shape-popover"
        >
          {(["line", "arrow", "rect", "ellipse"] as const).map((st) => (
            <button
              key={st}
              type="button"
              onClick={() => {
                onShapeTypeChange(st);
                setPopover(null);
              }}
              className={`rounded-md px-2.5 py-1 text-xs transition-colors ${
                shapeType === st
                  ? "bg-primary text-primary-foreground"
                  : "text-foreground/80 hover:bg-muted"
              }`}
            >
              {MAP_SHAPE_META[st].label}
            </button>
          ))}
        </div>
      ) : null}

      {/* 矢量图章弹层（对齐 51mazi ResourceToolPanel，14 套舆图图章） */}
      {popover === "stamp" ? (
        <div
          className="w-[380px] rounded-xl border border-border/70 bg-background/96 p-3 shadow-xl backdrop-blur-md"
          data-testid="map-stamp-popover"
        >
          <div className="mb-2 flex items-center justify-between text-xs font-medium text-foreground">
            <span>舆图矢量图章库（选中后点击画布落印）</span>
            <button
              type="button"
              onClick={() => setPopover(null)}
              className="text-2xs text-muted-foreground hover:text-foreground"
            >
              收起
            </button>
          </div>
          <div className="grid grid-cols-5 gap-1.5">
            {MAP_STAMP_LIBRARY.map((meta) => {
              const selected = stampKind === meta.kind;
              return (
                <button
                  key={meta.kind}
                  type="button"
                  onClick={() => {
                    onStampKindChange(meta.kind);
                    setPopover(null);
                  }}
                  className={`flex flex-col items-center gap-1 rounded-lg border px-1.5 py-2 text-center transition-colors ${
                    selected
                      ? "border-primary bg-primary/10 text-primary"
                      : "border-transparent hover:border-border/70 hover:bg-muted/60"
                  }`}
                >
                  <StampPreviewIcon meta={meta} color={selected ? color : meta.defaultColor} />
                  <span className="text-2xs leading-tight text-foreground/85">{meta.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
});
