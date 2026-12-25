/**
 * 尺度与 2D/3D 视图切换条（世界地图顶栏下方常驻一行）。
 *
 * - 左侧「2D 平面 / 3D 立体」：一键走到最近的另一维度地图（区域 ⇄ 星球 / 星图）；
 *   本书还没有 3D 层时，按钮带「＋」，点开建图向导并预选「星球」尺度（顶层上方补一层）。
 * - 右侧七级尺度阶梯（星系 → 场所）：本书已有的尺度点了直接切图（放大钻入 / 缩小返回），
 *   还没有的尺度虚线显示，点开建图向导并预选该尺度。
 * 图种由尺度决定（见 ALLOWED_KINDS_BY_SCALE），所以这里切的是「层」，不是同一张图的显示模式。
 */

import { useMemo } from "react";
import { Globe, Map as MapIcon, Plus } from "lucide-react";

import type { MapCreateWizardPreset } from "./MapCreateWizard";
import {
  buildScaleLadder,
  mapKindDimension,
  resolveDimensionTarget,
  type MapDimension,
  type MapNavigateDirection,
  type ScaleLadderAction,
} from "./scale-ladder";
import {
  MAP_KIND_LABELS,
  SCALE_TIER_LABELS,
  type MapNode,
  type WorldAtlasDocument,
} from "./world-map-client-types";

export interface WorldMapScaleSwitcherProps {
  readonly doc: WorldAtlasDocument;
  readonly currentMap: MapNode;
  readonly onNavigate: (mapId: string, direction: MapNavigateDirection) => void;
  readonly onCreate: (preset: MapCreateWizardPreset) => void;
  /** 悬浮胶囊模式（用于画布右上角浮层，不再独占顶部一整行高度）。 */
  readonly floating?: boolean;
}

const DIMENSION_META: Readonly<Record<MapDimension, { readonly label: string; readonly icon: typeof Globe }>> = {
  "2d": { label: "2D 平面", icon: MapIcon },
  "3d": { label: "3D 立体", icon: Globe },
};

function describeAction(action: ScaleLadderAction, target: MapNode | undefined, fallbackLabel: string): string {
  if (action.type === "current") return `当前：${target?.name ?? ""}（${fallbackLabel}）`;
  if (action.type === "navigate") {
    return target ? `切到「${target.name}」· ${SCALE_TIER_LABELS[target.scaleTier]} · ${MAP_KIND_LABELS[target.kind]}` : fallbackLabel;
  }
  const tierLabel = SCALE_TIER_LABELS[action.preset.scaleTier];
  return action.preset.mode === "wrap-root"
    ? `本书还没有「${tierLabel}」尺度的地图：在顶层上方补建一层`
    : `本书还没有「${tierLabel}」尺度的地图：新建一张`;
}

export function WorldMapScaleSwitcher({ doc, currentMap, onNavigate, onCreate, floating = false }: WorldMapScaleSwitcherProps) {
  const ladder = useMemo(() => buildScaleLadder(doc, currentMap), [currentMap, doc]);
  const dimensionTargets = useMemo(
    () => (["2d", "3d"] as const).map((dimension) => resolveDimensionTarget(doc, currentMap, dimension)),
    [currentMap, doc],
  );
  const currentDimension = mapKindDimension(currentMap.kind);

  const runAction = (action: ScaleLadderAction) => {
    if (action.type === "navigate") onNavigate(action.mapId, action.direction);
    else if (action.type === "create") onCreate(action.preset);
  };

  return (
    <div
      role="toolbar"
      aria-label="尺度与视图切换"
      data-testid="world-map-scale-switcher"
      data-current-dimension={currentDimension}
      className={
        floating
          ? "nf-float-pill nf-pop-enter pointer-events-auto flex max-w-full shrink-0 items-center gap-1 overflow-x-auto rounded-xl px-1 py-1"
          : "flex shrink-0 items-center gap-2 overflow-x-auto border-b border-border bg-muted/25 px-2.5 py-1"
      }
    >
      <div role="group" aria-label="2D / 3D 视图" className="flex shrink-0 items-center gap-0.5 rounded-md bg-muted/50 p-0.5 ring-1 ring-border/70">
        {dimensionTargets.map(({ dimension, targetMap, action }) => {
          const meta = DIMENSION_META[dimension];
          const active = action.type === "current";
          const Icon = meta.icon;
          return (
            <button
              key={dimension}
              type="button"
              aria-pressed={active}
              data-testid={`world-map-dimension-${dimension}`}
              data-action={action.type}
              title={describeAction(action, targetMap, meta.label)}
              onClick={() => runAction(action)}
              className={`inline-flex ${floating ? "h-6 px-2" : "h-8 px-2.5"} items-center gap-1 rounded text-2xs whitespace-nowrap transition-colors duration-150 ease-out motion-reduce:transition-none ${
                active
                  ? "bg-card font-medium text-primary shadow-sm ring-1 ring-primary/30"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Icon className="size-3 shrink-0" strokeWidth={1.75} />
              {meta.label}
              {action.type === "create" ? <Plus className="size-3 shrink-0" aria-hidden="true" /> : null}
            </button>
          );
        })}
      </div>

      <span className={`${floating ? "h-4" : "h-5"} w-px shrink-0 bg-border/80`} aria-hidden="true" />

      <nav aria-label="尺度层级" className="flex shrink-0 items-center gap-0.5" data-testid="world-map-scale-ladder">
        {ladder.map((step, index) => {
          const isCurrent = step.action.type === "current";
          const isCreate = step.action.type === "create";
          const label = SCALE_TIER_LABELS[step.tier];
          const groupBreak = index > 0 && ladder[index - 1]!.dimension !== step.dimension;
          return (
            <span key={step.tier} className="flex items-center gap-0.5">
              {groupBreak ? <span className="mx-0.5 h-3.5 w-px shrink-0 bg-border/70" aria-hidden="true" /> : null}
              <button
                type="button"
                data-testid={`world-map-scale-${step.tier}`}
                data-action={step.action.type}
                data-dimension={step.dimension}
                aria-current={isCurrent ? "true" : undefined}
                title={describeAction(step.action, step.targetMap, label)}
                onClick={() => runAction(step.action)}
                className={`inline-flex ${floating ? "h-6 px-1.5" : "h-8 px-2"} items-center gap-1 rounded-md text-2xs whitespace-nowrap transition-colors duration-150 ease-out motion-reduce:transition-none ${
                  isCurrent
                    ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/35"
                    : isCreate
                      ? "border border-dashed border-border text-muted-foreground hover:border-primary/50 hover:text-foreground"
                      : "text-foreground/85 hover:bg-muted hover:text-foreground"
                }`}
              >
                {label}
                {step.dimension === "3d" ? (
                  <span className={`rounded px-0.5 text-2xs tabular-nums ${isCurrent ? "text-primary" : "text-muted-foreground"}`}>3D</span>
                ) : null}
                {isCreate ? <Plus className="size-3 shrink-0" aria-hidden="true" /> : null}
                {step.mapCount > 1 && !isCreate ? (
                  <span className="text-2xs text-muted-foreground tabular-nums">{step.mapCount}</span>
                ) : null}
              </button>
            </span>
          );
        })}
      </nav>

      <span
        className={
          floating
            ? "ml-1 hidden shrink-0 whitespace-nowrap pl-1 text-2xs text-muted-foreground 2xl:inline"
            : "ml-auto shrink-0 whitespace-nowrap pl-2 text-2xs text-muted-foreground"
        }
        data-testid="world-map-current-kind"
      >
        {SCALE_TIER_LABELS[currentMap.scaleTier]} · {MAP_KIND_LABELS[currentMap.kind]}
      </span>
    </div>
  );
}
