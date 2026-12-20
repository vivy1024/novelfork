/**
 * 世界地图 2D 平面图与阵营星云节点/连线视图（v2 分层地图树）。
 *
 * 相比旧版新增：
 * - 子图框态：若某地点绑定了子图（`childMapId`），徽章展示可钻入角标与柔和子图框，悬停高亮，
 *   双击或选中后按 Enter 钻入子图；
 * - 专题数值着色（§4.5）：当启用「按 <属性> 着色」时，节点徽章按归一化数值映射到色阶并显示数值角标；
 * - 候选取景/待审虚线态（§5）：AI 提议节点采用静态虚线描边，严禁呼吸/闪烁动画；
 * - 落位弹簧入场：新从托盘落位的地点按 `--motion-map-place` 临界阻尼弹簧弹出（减少动效时立即出现）；
 * - 严格遵守 font-size-guard：零 `text-[...px]` 任意像素字号类。
 */

import { memo } from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  getStraightPath,
  Handle,
  Position,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import {
  Pin,
  Anchor,
  Building2,
  Castle,
  Crown,
  FolderOpen,
  Landmark,
  MapPin,
  Mountain,
  Ship,
  Swords,
  Trees,
  type LucideIcon,
} from "lucide-react";

import {
  FACTION_STANCE_META,
  LOCATION_KIND_META,
  type DisclosureState,
  type FactionStance,
  type MapExplorationState,
  type WorldLocationKind,
  type WorldRouteTerrain,
} from "./world-map-client-types";

// ─── 地理视图：舆图地标针 & 子图框节点 ──────────────────────────────────────

export interface LocationNodeData extends Record<string, unknown> {
  readonly name: string;
  readonly kind: WorldLocationKind;
  readonly kindLabel: string;
  readonly factionColor?: string;
  readonly factionName?: string;
  readonly isCapital?: boolean;
  readonly isVehicle?: boolean;
  /** 指向该地点作为代表的直接子图 id（存在时显示子图框态并支持双击/Enter 钻入）。 */
  readonly childMapId?: string;
  /** 同一地点下挂的子图或叠层总数。 */
  readonly childMapCount?: number;
  /** 子图探索状态（主角视角下用于展示「部分已探索」等提示）。 */
  readonly childExploration?: MapExplorationState;
  /** 专题数值着色时覆盖的徽章颜色与数值展示。 */
  readonly thematicColor?: string;
  readonly thematicBadge?: string;
  /** 当前驻留在此的角色列表（前 3 枚显示头像微章）。 */
  readonly residents: readonly string[];
  readonly dimmed?: boolean;
  readonly spotlight?: boolean;
  /** 刚从托盘落位时触发一次 220ms 临界阻尼弹簧落印。 */
  readonly justPlaced?: boolean;
  /** 战争迷雾披露三态。 */
  readonly disclosure?: DisclosureState;
  /** AI 提议/待审节点：静态虚线描边，不呼吸不闪烁。 */
  readonly needsReview?: boolean;
  /** 是否处于减少动效模式。 */
  readonly reducedMotion?: boolean;
  /** 作者固定的位置（AI 写入不改坐标）。 */
  readonly pinned?: boolean;
  /** 合并更新/本章变化高亮：canvas-kit 的 nf-canvas-hl 类名（加在徽章上，跟随节点外形）。 */
  readonly highlightClass?: string;
}

export type WorldLocationFlowNode = Node<LocationNodeData, "location">;

const KIND_ICONS: Record<WorldLocationKind, LucideIcon> = {
  capital: Crown,
  city: Building2,
  sect: Castle,
  dungeon: Mountain,
  wilderness: Trees,
  landmark: Landmark,
  port: Anchor,
  custom: MapPin,
};

/** 8 种地貌/聚落语义色（读取 DESIGN.md chart 令牌）。 */
export const LOCATION_KIND_ACCENT: Readonly<Record<WorldLocationKind, string>> = {
  capital: "var(--chart-4)",
  city: "var(--chart-2)",
  sect: "var(--chart-5)",
  dungeon: "var(--chart-7)",
  wilderness: "var(--chart-1)",
  landmark: "var(--chart-6)",
  port: "var(--info)",
  custom: "var(--muted-foreground)",
};

export const WorldLocationNodeView = memo(function WorldLocationNodeView(props: NodeProps<WorldLocationFlowNode>) {
  const { data, selected } = props;
  const Icon = data.isVehicle ? Ship : (KIND_ICONS[data.kind] ?? MapPin);
  const accent = data.thematicColor ?? data.factionColor ?? LOCATION_KIND_ACCENT[data.kind] ?? LOCATION_KIND_ACCENT.custom;
  const isMajor = data.kind === "capital" || data.isCapital;
  const hasChildMap = Boolean(data.childMapId);
  const isHiddenDisclosure = data.disclosure === "hidden";
  const isRumoredDisclosure = data.disclosure === "rumored";
  const transitionClass = data.reducedMotion ? "transition-none" : "transition-all duration-150 ease-out";

  return (
    <div
      className={`group relative flex -translate-x-1/2 -translate-y-1/2 flex-col items-center ${transitionClass} ${
        data.dimmed ? "opacity-20" : isHiddenDisclosure ? "opacity-45" : isRumoredDisclosure ? "opacity-80" : "opacity-100"
      } ${data.justPlaced && !data.reducedMotion ? "nf-map-place-pop" : ""}`}
      data-testid="world-location-node"
      data-has-child-map={hasChildMap ? "true" : "false"}
      data-disclosure={data.disclosure ?? "revealed"}
    >
      {/* 连线把手（悬停/选中显现） */}
      <Handle
        type="target"
        position={Position.Top}
        className="!left-1/2 !top-1/2 !-translate-x-1/2 !-translate-y-1/2 !size-2.5 !border-2 !border-background !bg-primary opacity-0 transition-opacity group-hover:opacity-100"
      />

      {/* 子图框外圈：具备子图的地点显示柔和子图框，悬停加粗 */}
      {hasChildMap ? (
        <div
          className={`pointer-events-none absolute -inset-2.5 rounded-lg border border-dashed ${transitionClass} ${
            selected
              ? "border-primary bg-primary/10"
              : "border-primary/55 bg-primary/5 group-hover:border-primary group-hover:bg-primary/12"
          }`}
          data-testid="world-location-submap-frame"
        />
      ) : null}

      {/* 驻留角色微型头像针 */}
      {data.residents.length > 0 ? (
        <div
          className="mb-1 flex items-center -space-x-1"
          title={`当前在场：${data.residents.join("、")}`}
        >
          {data.residents.slice(0, 3).map((name, idx) => (
            <span
              key={`${name}-${idx}`}
              className="flex size-5 items-center justify-center rounded-full border border-background bg-primary text-2xs font-semibold text-primary-foreground shadow-xs"
            >
              {name.slice(0, 1)}
            </span>
          ))}
          {data.residents.length > 3 ? (
            <span className="flex h-4 items-center rounded-full border border-background bg-foreground/85 px-1 text-2xs font-medium text-background tabular-nums">
              +{data.residents.length - 3}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* 舆图圆形徽章 */}
      <div
        className={`relative flex items-center justify-center rounded-full border-2 shadow-sm ${transitionClass} group-hover:scale-110 ${
          isMajor ? "size-8" : "size-6"
        } ${
          data.needsReview
            ? "border-dashed border-primary bg-card text-foreground"
            : "border-background text-primary-foreground"
        } ${
          selected
            ? "scale-110 ring-2 ring-primary ring-offset-2 ring-offset-background"
            : data.spotlight
              ? "ring-2 ring-primary/50"
              : ""
        }`}
        style={data.needsReview ? undefined : { background: accent }}
        title={`${data.name}（${data.kindLabel}${data.factionName ? ` · ${data.factionName}` : ""}${data.pinned ? " · 位置已固定" : ""}${hasChildMap ? " · 双击或按 Enter 钻入子图" : ""}）`}
        data-highlight={data.highlightClass ? "true" : undefined}
      >
        {data.highlightClass ? <span className={`pointer-events-none absolute -inset-1 rounded-full ${data.highlightClass}`} aria-hidden /> : null}
        {data.pinned ? (
          <span
            className="absolute -left-1.5 -top-1.5 flex size-3.5 items-center justify-center rounded-full border border-background bg-foreground text-background"
            data-testid="world-location-pinned-badge"
            aria-label="位置已固定"
          >
            <Pin className="size-2" />
          </span>
        ) : null}
        <Icon className={`${isMajor ? "size-4" : "size-3"}`} />
        {isMajor ? (
          <span
            className="pointer-events-none absolute -inset-1 rounded-full border border-dashed opacity-70"
            style={{ borderColor: accent }}
          />
        ) : null}
        {hasChildMap ? (
          <span
            className="absolute -bottom-1 -right-1.5 flex h-4 min-w-4 items-center justify-center gap-0.5 rounded-full border border-background bg-primary px-1 text-2xs font-semibold text-primary-foreground tabular-nums"
            title="含子图（双击或按 Enter 钻入）"
            data-testid="world-location-submap-badge"
          >
            <FolderOpen className="size-2.5" />
            {(data.childMapCount ?? 1) > 1 ? <span>{data.childMapCount}</span> : null}
          </span>
        ) : null}
      </div>

      {/* 地名排印标签 */}
      <div className="mt-1 flex flex-col items-center">
        <span
          title={data.name}
          className={`max-w-[144px] truncate whitespace-nowrap rounded-sm px-1.5 py-0.5 leading-tight tracking-wide ${
            isMajor
              ? "bg-card/92 font-serif text-xs font-semibold text-foreground shadow-xs ring-1 ring-border/70"
              : "bg-card/85 font-serif text-2xs font-medium text-foreground ring-1 ring-border/50"
          }`}
        >
          {data.name}
        </span>

        {data.factionName ? (
          <span
            className="mt-0.5 whitespace-nowrap rounded-sm bg-background/80 px-1 text-2xs font-medium leading-tight"
            style={{ color: accent }}
          >
            {data.factionName}
          </span>
        ) : null}

        {data.thematicBadge ? (
          <span className="mt-0.5 rounded-sm bg-muted/95 px-1 text-2xs font-medium text-foreground tabular-nums ring-1 ring-border/60">
            {data.thematicBadge}
          </span>
        ) : null}

        {(isHiddenDisclosure || isRumoredDisclosure || data.needsReview || (hasChildMap && data.childExploration === "partial")) ? (
          <div className="mt-0.5 flex items-center gap-1">
            {isHiddenDisclosure ? (
              <span className="rounded bg-muted px-1 text-2xs font-medium text-muted-foreground ring-1 ring-border">
                未探索
              </span>
            ) : isRumoredDisclosure ? (
              <span className="rounded bg-accent px-1 text-2xs font-medium text-warning ring-1 ring-border">
                传闻
              </span>
            ) : null}
            {hasChildMap && data.childExploration === "partial" ? (
              <span className="rounded bg-primary/15 px-1 text-2xs font-medium text-primary ring-1 ring-primary/30">
                部分已探索
              </span>
            ) : null}
            {data.needsReview ? (
              <span className="rounded border border-dashed border-primary/60 bg-card px-1 text-2xs font-medium text-primary">
                候选
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      <Handle
        type="source"
        position={Position.Bottom}
        className="!left-1/2 !top-1/2 !-translate-x-1/2 !-translate-y-1/2 !size-2.5 !border-2 !border-background !bg-primary opacity-0 transition-opacity group-hover:opacity-100"
      />
    </div>
  );
});

// ─── 地理视图：路线 / 通道 / 航线连线 ───────────────────────────────────────

export interface RouteEdgeData extends Record<string, unknown> {
  readonly terrain: WorldRouteTerrain;
  readonly terrainLabel: string;
  readonly distanceLabel: string;
  readonly label?: string;
  readonly bidirectional: boolean;
  readonly highlighted?: boolean;
  readonly selectedEdge?: boolean;
  readonly dimmed?: boolean;
  readonly reducedMotion?: boolean;
}

export type WorldRouteFlowEdge = Edge<RouteEdgeData, "route">;

export const ROUTE_TERRAIN_STROKE: Readonly<Record<WorldRouteTerrain, string>> = {
  road: "var(--muted-foreground)",
  mountain: "var(--chart-8)",
  sea: "var(--chart-2)",
  air: "var(--chart-6)",
  portal: "var(--info)",
  secret: "var(--chart-5)",
  blocked: "var(--destructive)",
  passage: "var(--chart-4)",
  "route-space": "var(--chart-3)",
  jump: "var(--primary)",
};

export const WorldRouteEdgeView = memo(function WorldRouteEdgeView(props: EdgeProps<WorldRouteFlowEdge>) {
  const { id, sourceX, sourceY, targetX, targetY, data, selected } = props;
  const [path, labelX, labelY] = getStraightPath({ sourceX, sourceY, targetX, targetY });

  const terrain = data?.terrain ?? "road";
  const blocked = terrain === "blocked";
  const highlighted = data?.highlighted === true;
  const isSelected = selected || data?.selectedEdge === true;
  const dimmed = data?.dimmed === true && !highlighted && !isSelected;

  const stroke = blocked
    ? "var(--destructive)"
    : highlighted || isSelected
      ? "var(--primary)"
      : ROUTE_TERRAIN_STROKE[terrain] ?? "var(--muted-foreground)";

  const caption = [data?.label, blocked ? "不通" : data?.distanceLabel].filter(Boolean).join(" · ");
  // §5：仅在选中或高亮时流动，其余时间静止；减少动效时永不流动
  const animatedFlow = !blocked && (highlighted || isSelected) && !dimmed && !data?.reducedMotion;
  const edgeLength = Math.hypot(targetX - sourceX, targetY - sourceY);
  const showLabel = Boolean(caption) && !dimmed && (highlighted || isSelected || edgeLength >= 140);

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        className={animatedFlow ? "nf-edge-flow nf-edge-flow-forward" : undefined}
        style={{
          stroke,
          strokeWidth: highlighted ? 3 : isSelected ? 2.5 : terrain === "road" ? 1.8 : 1.6,
          strokeDasharray: blocked
            ? "6 4"
            : terrain === "portal" || terrain === "jump"
              ? "4 5"
              : terrain === "sea" || terrain === "passage"
                ? "7 5"
                : terrain === "secret"
                  ? "2 4"
                  : terrain === "mountain"
                    ? "4 3"
                    : undefined,
          opacity: dimmed ? 0.14 : 0.88,
        }}
      />
      {showLabel ? (
        <EdgeLabelRenderer>
          <div
            className={`pointer-events-none absolute rounded-md px-1.5 py-0.5 text-2xs tabular-nums backdrop-blur-xs ${
              highlighted || isSelected
                ? "bg-primary/15 font-semibold text-primary ring-1 ring-primary/40"
                : blocked
                  ? "bg-destructive/15 text-destructive ring-1 ring-destructive/30"
                  : "bg-card/85 text-muted-foreground ring-1 ring-border/60"
            }`}
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          >
            {caption}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
});

// ─── 阵营星云视图（可选保留导出兼容） ───────────────────────────────────────

export interface FactionNodeData extends Record<string, unknown> {
  readonly name: string;
  readonly summary?: string;
  readonly controlledCount: number;
  readonly capitalName?: string;
  readonly color: string;
  readonly dimmed?: boolean;
  readonly spotlight?: boolean;
}

export type WorldFactionFlowNode = Node<FactionNodeData, "faction">;

export const WorldFactionNodeView = memo(function WorldFactionNodeView(props: NodeProps<WorldFactionFlowNode>) {
  const { data, selected } = props;
  return (
    <div
      className={`min-w-[176px] max-w-[232px] rounded-lg border bg-card/95 px-3 py-2 transition-opacity duration-150 ${
        data.dimmed ? "opacity-20" : "opacity-100"
      } ${selected ? "ring-2 ring-primary/40 shadow-sm" : ""}`}
      style={{ borderColor: data.color }}
      data-testid="world-faction-node"
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!size-2 !border-2 !border-background !bg-muted-foreground/60"
      />
      <div className="flex items-center gap-2">
        <span className="size-2.5 shrink-0 rounded-full" style={{ background: data.color }} />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          {data.name}
        </span>
      </div>
      <div className="mt-1 flex items-center gap-2 text-2xs text-muted-foreground tabular-nums">
        <span>掌控 {data.controlledCount} 处据点</span>
      </div>
      {data.capitalName ? (
        <div className="mt-0.5 flex items-center gap-1 text-2xs text-muted-foreground">
          <Swords className="size-3 shrink-0" />
          <span className="truncate">首府：{data.capitalName}</span>
        </div>
      ) : null}
      <Handle
        type="source"
        position={Position.Right}
        className="!size-2 !border-2 !border-background !bg-muted-foreground/60"
      />
    </div>
  );
});

export interface DiplomacyEdgeData extends Record<string, unknown> {
  readonly stance: FactionStance;
  readonly relationLabel: string;
  readonly note?: string;
  readonly dimmed?: boolean;
  readonly spotlight?: boolean;
}

export type WorldDiplomacyFlowEdge = Edge<DiplomacyEdgeData, "diplomacy">;

export const WorldDiplomacyEdgeView = memo(function WorldDiplomacyEdgeView(props: EdgeProps<WorldDiplomacyFlowEdge>) {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data } = props;
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  const dimmed = data?.dimmed === true;
  const spotlight = data?.spotlight === true;
  const stance = data?.stance ?? "neutral";
  const stroke = FACTION_STANCE_META[stance]?.stroke ?? "var(--muted-foreground)";

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        style={{
          stroke,
          strokeWidth: spotlight ? 2.2 : 1.4,
          strokeDasharray: stance === "rival" || stance === "war" ? "5 4" : undefined,
          opacity: dimmed ? 0.14 : 0.92,
        }}
      />
      {!dimmed ? (
        <EdgeLabelRenderer>
          <div
            className="pointer-events-none absolute rounded bg-card/90 px-1.5 py-0.5 text-2xs ring-1 ring-border/60"
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`, color: stroke }}
          >
            {data?.relationLabel}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
});

export const worldMapNodeTypes = {
  location: WorldLocationNodeView,
  faction: WorldFactionNodeView,
};

export const worldMapEdgeTypes = {
  route: WorldRouteEdgeView,
  diplomacy: WorldDiplomacyEdgeView,
};

export { FACTION_STANCE_META, LOCATION_KIND_META };
