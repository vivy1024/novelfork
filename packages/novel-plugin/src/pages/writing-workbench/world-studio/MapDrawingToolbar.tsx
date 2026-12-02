/**
 * 2D 平面图工具栏（返工计划 §4.1：按工具模块化 + 完整快捷键表 + 命令栈撤销重做）。
 *
 * 工具清单与快捷键：
 * - 选择 V / 平移 H / 地点 L / 路线 R / 区域 Z
 * - 笔 P / 橡皮 E / 形状 S / 图章 T / 文字 X / 测距 M
 * - 撤销 Ctrl+Z / 重做 Ctrl+Shift+Z 或 Ctrl+Y
 */

import { memo, useState } from "react";
import {
  Eraser,
  Hand,
  MapPinPlus,
  MousePointer2,
  PenTool,
  Pentagon,
  Redo2,
  Route,
  Ruler,
  Shapes,
  Stamp,
  Trash2,
  Type,
  Undo2,
  type LucideIcon,
} from "lucide-react";

import {
  MAP_SHAPE_META,
  MAP_STAMP_LIBRARY,
  type MapStampMeta,
} from "./map-drawing-kit";
import type { MapShapeType, MapStampKind } from "./world-map-client-types";

export type MapCanvasTool =
  | "select"
  | "pan"
  | "location"
  | "route"
  | "zone"
  | "pen"
  | "eraser"
  | "shape"
  | "stamp"
  | "text"
  | "measure";

export interface MapToolDefinition {
  readonly id: MapCanvasTool;
  readonly label: string;
  readonly shortcut: string;
  readonly group: "navigate" | "structure" | "draw" | "measure";
  readonly icon: LucideIcon;
  readonly hint: string;
}

export const MAP_TOOL_DEFINITIONS: readonly MapToolDefinition[] = [
  { id: "select", label: "选择", shortcut: "V", group: "navigate", icon: MousePointer2, hint: "选择、拖动地点与双击钻入子图" },
  { id: "pan", label: "平移", shortcut: "H", group: "navigate", icon: Hand, hint: "拖动画布视野" },
  { id: "location", label: "地点", shortcut: "L", group: "structure", icon: MapPinPlus, hint: "点击画布在当前位置新建地点" },
  { id: "route", label: "路线", shortcut: "R", group: "structure", icon: Route, hint: "依次点击两个地点连接路线" },
  { id: "zone", label: "区域", shortcut: "Z", group: "structure", icon: Pentagon, hint: "依次点击顶点绘制势力多边形，双击闭合" },
  { id: "pen", label: "画笔", shortcut: "P", group: "draw", icon: PenTool, hint: "自由压感手绘笔触" },
  { id: "eraser", label: "橡皮", shortcut: "E", group: "draw", icon: Eraser, hint: "点击或涂抹擦除手绘标注" },
  { id: "shape", label: "形状", shortcut: "S", group: "draw", icon: Shapes, hint: "手绘直线、行军箭头、方框、圈域" },
  { id: "stamp", label: "图章", shortcut: "T", group: "draw", icon: Stamp, hint: "选择舆图矢量图章并点击画布落印" },
  { id: "text", label: "文字", shortcut: "X", group: "draw", icon: Type, hint: "点击画布放置舆图文字标注" },
  { id: "measure", label: "测距", shortcut: "M", group: "measure", icon: Ruler, hint: "点击两个地点或两点测量路线耗时 / 直线估算" },
];

export const MAP_TOOL_SHORTCUT_MAP: Readonly<Record<string, MapCanvasTool>> = Object.fromEntries(
  MAP_TOOL_DEFINITIONS.map((tool) => [tool.shortcut.toLowerCase(), tool.id]),
) as Record<string, MapCanvasTool>;

export function resolveToolByShortcutKey(key: string): MapCanvasTool | undefined {
  return MAP_TOOL_SHORTCUT_MAP[key.toLowerCase()];
}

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
  readonly undoLabel?: string;
  readonly redoLabel?: string;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly annotationCount: number;
  readonly onClearAnnotations: () => void;
}

/** 手绘颜料盘色板（属物理绘图标注颜料，与书房 UI 令牌独立）。 */
const INK_SWATCHES = [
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
    <svg width={22} height={22} viewBox="0 0 24 24" fill="none" className="shrink-0">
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
  undoLabel,
  redoLabel,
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

  const renderGroup = (group: MapToolDefinition["group"]) =>
    MAP_TOOL_DEFINITIONS.filter((item) => item.group === group).map((item) => {
      const Icon = item.icon;
      const isActive = activeTool === item.id;
      const title = `${item.label} (${item.shortcut}) — ${item.hint}`;
      return (
        <button
          key={item.id}
          type="button"
          onClick={() => selectTool(item.id)}
          title={title}
          aria-label={`${item.label} (${item.shortcut})`}
          aria-pressed={isActive}
          data-testid={`map-tool-${item.id}`}
          className={`flex size-8 items-center justify-center rounded-md transition-colors ${
            isActive
              ? "bg-primary text-primary-foreground shadow-xs"
              : "text-foreground/80 hover:bg-muted"
          }`}
        >
          <Icon className="size-4" />
        </button>
      );
    });

  const showStyleBar = activeTool === "pen" || activeTool === "shape" || activeTool === "stamp" || activeTool === "text";

  return (
    <div
      className="pointer-events-auto relative flex flex-col items-center gap-1.5"
      data-testid="map-drawing-toolbar"
    >
      <div className="flex flex-wrap items-center gap-0.5 rounded-xl border border-border bg-card/95 px-1.5 py-1 shadow-sm backdrop-blur-md">
        {renderGroup("navigate")}
        <span className="mx-0.5 h-5 w-px bg-border" />
        {renderGroup("structure")}
        <span className="mx-0.5 h-5 w-px bg-border" />
        {renderGroup("draw")}
        <span className="mx-0.5 h-5 w-px bg-border" />
        {renderGroup("measure")}

        <span className="mx-0.5 h-5 w-px bg-border" />
        <button
          type="button"
          onClick={onUndo}
          disabled={!canUndo}
          title={undoLabel ? `撤销：${undoLabel} (Ctrl+Z)` : "撤销 (Ctrl+Z)"}
          aria-label="撤销"
          data-testid="map-tool-undo"
          className="flex size-8 items-center justify-center rounded-md text-foreground/80 transition-colors hover:bg-muted disabled:opacity-35"
        >
          <Undo2 className="size-4" />
        </button>
        <button
          type="button"
          onClick={onRedo}
          disabled={!canRedo}
          title={redoLabel ? `重做：${redoLabel} (Ctrl+Shift+Z)` : "重做 (Ctrl+Shift+Z)"}
          aria-label="重做"
          data-testid="map-tool-redo"
          className="flex size-8 items-center justify-center rounded-md text-foreground/80 transition-colors hover:bg-muted disabled:opacity-35"
        >
          <Redo2 className="size-4" />
        </button>

        {annotationCount > 0 ? (
          <>
            <span className="mx-0.5 h-5 w-px bg-border" />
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
                title={`清空当前图的 ${annotationCount} 处手绘标注（不影响地点与路线）`}
                aria-label="清空手绘标注"
                className="flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
              >
                <Trash2 className="size-3.5" />
              </button>
            )}
          </>
        ) : null}
      </div>

      {showStyleBar ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card/95 px-2.5 py-1.5 text-2xs shadow-xs backdrop-blur-md">
          <div className="flex items-center gap-1">
            {INK_SWATCHES.map((swatch) => (
              <button
                key={swatch}
                type="button"
                onClick={() => onColorChange(swatch)}
                className={`size-4 rounded-full border transition-transform ${
                  color.toLowerCase() === swatch.toLowerCase()
                    ? "scale-125 border-primary ring-2 ring-primary/35"
                    : "border-border hover:scale-110"
                }`}
                style={{ backgroundColor: swatch }}
                aria-label={`标注颜色 ${swatch}`}
              />
            ))}
          </div>

          {(activeTool === "pen" || activeTool === "shape") ? (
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
              <span className="w-5 text-right text-foreground tabular-nums">{strokeSize}</span>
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
              <span className="w-7 text-right text-foreground tabular-nums">{stampScale.toFixed(1)}×</span>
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

      {popover === "shape" ? (
        <div
          className="flex items-center gap-1 rounded-lg border border-border bg-card/98 p-1.5 shadow-md backdrop-blur-md"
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

      {popover === "stamp" ? (
        <div
          className="w-[360px] rounded-xl border border-border bg-card/98 p-3 shadow-lg backdrop-blur-md"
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
                  draggable
                  onDragStart={(event) => {
                    event.dataTransfer.setData("application/x-novelfork-map-stamp", meta.kind);
                    event.dataTransfer.effectAllowed = "copy";
                    onStampKindChange(meta.kind);
                  }}
                  onClick={() => {
                    onStampKindChange(meta.kind);
                    setPopover(null);
                  }}
                  className={`flex flex-col items-center gap-1 rounded-lg border px-1.5 py-2 text-center transition-colors ${
                    selected
                      ? "border-primary bg-primary/10 text-primary"
                      : "border-transparent hover:border-border hover:bg-muted/60"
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
