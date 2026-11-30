/**
 * 世界地图与阵营星云画布节点/连线视图。
 *
 * - 地理视图：彻底去除流程图大卡片味，采用**舆图地标徽章 + 描边古卷文字标签 + 悬浮角色头像针**：
 *   - 锚点精确居中（`translate(-50%, -50%)`），真实地球城市坐标零偏移；
 *   - 8 种聚落/地貌采用经典舆图标志（皇冠/星城/宗门殿/险地山/林海/碑塔/船锚/地标针）+ 势力双色环；
 *   - 连线把手平时隐身，仅在悬停/选中时柔和浮现，连线视觉更像古舆图驿道/航线；
 *   - 仅当存在驻留角色或子图时显示精致微型徽章，不遮挡底层山川海岸线。
 * - 阵营星云视图：势力节点（掌控据点数、首府标注）与外交连线（同盟/中立/敌对/交战/附庸语义色）。
 * - 聚光降噪：选中节点或势力时，无关节点/边淡退至 20% 透明度，焦点邻域保持清晰。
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
  Anchor,
  Building2,
  Castle,
  Crown,
  Landmark,
  MapPin,
  Mountain,
  Swords,
  Trees,
  type LucideIcon,
} from "lucide-react";

import {
  FACTION_STANCE_META,
  LOCATION_KIND_META,
  type DisclosureState,
  type FactionStance,
  type WorldLocationKind,
  type WorldRouteTerrain,
} from "./world-map-client-types";

// ─── 地理视图：舆图地标针节点（去流程图卡片化） ─────────────────────────────

export interface LocationNodeData extends Record<string, unknown> {
  readonly name: string;
  readonly kind: WorldLocationKind;
  readonly kindLabel: string;
  readonly factionColor?: string;
  readonly factionName?: string;
  readonly isCapital?: boolean;
  /** 内部子地点数量（>0 时双击可钻取进入子图）。 */
  readonly childCount?: number;
  /** 当前最新驻留在此的角色列表（前 3 枚显示头像微章）。 */
  readonly residents: readonly string[];
  readonly dimmed?: boolean;
  readonly spotlight?: boolean;
  /** 战争迷雾披露三态（Slice 1C）。 */
  readonly disclosure?: DisclosureState;
  /** AI 待审节点标识（Slice 1B/1C）。 */
  readonly needsReview?: boolean;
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

const KIND_ACCENT: Record<WorldLocationKind, string> = {
  capital: "#d97706",
  city: "#2563eb",
  sect: "#7c3aed",
  dungeon: "#be123c",
  wilderness: "#15803d",
  landmark: "#4338ca",
  port: "#0891b2",
  custom: "#475569",
};

export const WorldLocationNodeView = memo(function WorldLocationNodeView(props: NodeProps<WorldLocationFlowNode>) {
  const { data, selected } = props;
  const Icon = KIND_ICONS[data.kind] ?? MapPin;
  const accent = data.factionColor ?? KIND_ACCENT[data.kind] ?? KIND_ACCENT.custom;
  const isMajor = data.kind === "capital" || data.isCapital;
  const isHiddenDisclosure = data.disclosure === "hidden";
  const isRumoredDisclosure = data.disclosure === "rumored";

  return (
    <div
      className={`group relative flex -translate-x-1/2 -translate-y-1/2 flex-col items-center transition-opacity duration-150 ${
        data.dimmed ? "opacity-20" : isHiddenDisclosure ? "opacity-45" : isRumoredDisclosure ? "opacity-80" : "opacity-100"
      }`}
      data-testid="world-location-node"
      data-disclosure={data.disclosure ?? "revealed"}
    >
      {/* 悬停或选中才显现的连线锚点，固定在圆形徽章中心附近，确保连线从徽章出发而不偏到文字底 */}
      <Handle
        type="target"
        position={Position.Top}
        className="!left-1/2 !top-1/2 !-translate-x-1/2 !-translate-y-1/2 !size-2.5 !border-2 !border-background !bg-primary opacity-0 transition-opacity group-hover:opacity-100"
      />

      {/* 驻留角色微型头像针（浮于地标正上方，一眼看清人物位置） */}
      {data.residents.length > 0 ? (
        <div
          className="mb-1 flex items-center -space-x-1"
          title={`当前在场：${data.residents.join("、")}`}
        >
          {data.residents.slice(0, 3).map((name, idx) => (
            <span
              key={`${name}-${idx}`}
              className="flex size-5 items-center justify-center rounded-full border-[1.5px] border-background bg-amber-500 text-2xs font-semibold text-white shadow-xs"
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

      {/* 舆图圆形徽章（首府/帝都带外圈光环） */}
      <div
        className={`relative flex items-center justify-center rounded-full border-2 border-background shadow-md transition-transform duration-150 group-hover:scale-110 ${
          isMajor ? "size-8" : "size-6"
        } ${
          selected
            ? "ring-2 ring-primary ring-offset-2 ring-offset-background/80 scale-110"
            : data.spotlight
              ? "ring-2 ring-primary/50"
              : ""
        }`}
        style={{ background: accent }}
        title={`${data.name}（${data.kindLabel}${data.factionName ? ` · ${data.factionName}` : ""}）`}
      >
        <Icon className={`${isMajor ? "size-4" : "size-3"} text-white drop-shadow-xs`} />
        {isMajor ? (
          <span
            className="pointer-events-none absolute -inset-1 rounded-full border border-dashed opacity-70"
            style={{ borderColor: accent }}
          />
        ) : null}
        {data.childCount && data.childCount > 0 ? (
          <span
            className="absolute -bottom-1 -right-1.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full border border-background bg-foreground px-1 text-2xs font-semibold text-background tabular-nums"
            title={`包含 ${data.childCount} 处子地点（双击钻取）`}
          >
            {data.childCount}
          </span>
        ) : null}
      </div>

      {/* 舆图风格地名排印：紧凑高对比描边标签，限制最大宽度防相邻节点撞字，完整名称悬停可见 */}
      <div className="mt-1 flex flex-col items-center">
        <span
          title={data.name}
          className={`max-w-[136px] truncate whitespace-nowrap rounded-sm px-1.5 py-[1px] leading-tight tracking-wide ${
            isMajor
              ? "font-serif text-xs font-bold text-foreground bg-background/85 shadow-xs ring-1 ring-border/50"
              : "font-serif text-2xs font-semibold text-foreground bg-background/78 ring-1 ring-border/35"
          }`}
        >
          {data.name}
        </span>
        {data.factionName ? (
          <span
            className="mt-0.5 whitespace-nowrap text-[9.5px] font-medium leading-none opacity-85"
            style={{
              color: accent,
              textShadow: "0 0 3px var(--background), 0 0 6px var(--background)",
            }}
          >
            {data.factionName}
          </span>
        ) : null}
        {(isHiddenDisclosure || isRumoredDisclosure || data.needsReview) ? (
          <div className="mt-0.5 flex items-center gap-1">
            {isHiddenDisclosure ? (
              <span className="rounded bg-slate-800/85 px-1 py-[1px] text-2xs font-medium leading-none text-slate-100">
                隐藏
              </span>
            ) : isRumoredDisclosure ? (
              <span className="rounded bg-amber-500/85 px-1 py-[1px] text-2xs font-medium leading-none text-white">
                传闻
              </span>
            ) : null}
            {data.needsReview ? (
              <span className="rounded bg-sky-600/90 px-1 py-[1px] text-2xs font-medium leading-none text-white">
                待审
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

// ─── 地理视图：舆图驿道/航线/秘道连线 ───────────────────────────────────────

export interface RouteEdgeData extends Record<string, unknown> {
  readonly terrain: WorldRouteTerrain;
  readonly terrainLabel: string;
  readonly distanceLabel: string;
  readonly label?: string;
  readonly bidirectional: boolean;
  readonly highlighted?: boolean;
  readonly selectedEdge?: boolean;
  readonly dimmed?: boolean;
}

export type WorldRouteFlowEdge = Edge<RouteEdgeData, "route">;

export const WorldRouteEdgeView = memo(function WorldRouteEdgeView(props: EdgeProps<WorldRouteFlowEdge>) {
  const { id, sourceX, sourceY, targetX, targetY, data, selected } = props;
  // 舆图路线使用柔和直线/微弧而非机械上下折弯流程图贝塞尔
  const [path, labelX, labelY] = getStraightPath({ sourceX, sourceY, targetX, targetY });

  const terrain = data?.terrain ?? "road";
  const blocked = terrain === "blocked";
  const portal = terrain === "portal";
  const highlighted = data?.highlighted === true;
  const isSelected = selected || data?.selectedEdge === true;
  const dimmed = data?.dimmed === true && !highlighted && !isSelected;

  const stroke = blocked
    ? "#dc2626"
    : highlighted || isSelected
      ? "#f59e0b"
      : portal
        ? "#06b6d4"
        : terrain === "sea"
          ? "#0284c7"
          : terrain === "mountain"
            ? "#92400e"
            : terrain === "secret"
              ? "#9333ea"
              : "#78716c";

  const caption = [data?.label, data?.distanceLabel].filter(Boolean).join(" · ");
  const animatedFlow = (portal || highlighted) && !dimmed;
  const edgeLength = Math.hypot(targetX - sourceX, targetY - sourceY);
  // 距离过近的两城默认隐藏路径文字（选中或路径高亮时再显），彻底避免密集城市群文字互叠
  const showLabel = Boolean(caption) && !dimmed && (highlighted || isSelected || edgeLength >= 150);

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        className={animatedFlow ? "nf-edge-flow nf-edge-flow-forward" : undefined}
        style={{
          stroke,
          strokeWidth: highlighted ? 3.2 : isSelected ? 2.5 : terrain === "road" ? 1.8 : 1.6,
          strokeDasharray: blocked
            ? "6 4"
            : portal
              ? "4 5"
              : terrain === "sea"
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
            className={`pointer-events-none absolute rounded-full px-1.5 py-[1px] text-[9.5px] tabular-nums backdrop-blur-xs ${
              highlighted || isSelected
                ? "bg-amber-500/20 text-amber-700 dark:text-amber-300 font-semibold ring-1 ring-amber-500/40"
                : blocked
                  ? "bg-destructive/15 text-destructive ring-1 ring-destructive/30"
                  : "bg-background/80 text-muted-foreground ring-1 ring-border/40"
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

// ─── 阵营星云视图：势力节点 ─────────────────────────────────────────────────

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
      className={`min-w-[176px] max-w-[232px] rounded-xl border bg-card/95 px-3.5 py-2.5 transition-opacity duration-150 ${
        data.dimmed ? "opacity-20" : "opacity-100"
      } ${selected ? "ring-2 ring-primary/40 shadow-md" : "shadow-xs"}`}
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
        <div className="mt-0.5 flex items-center gap-1 text-2xs text-muted-foreground/85">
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

// ─── 阵营星云视图：外交连线 ─────────────────────────────────────────────────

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
  const stroke = FACTION_STANCE_META[stance]?.stroke ?? "var(--muted-foreground, #94a3b8)";

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        className={spotlight && stance === "war" ? "nf-edge-flow nf-edge-flow-forward" : undefined}
        style={{
          stroke,
          strokeWidth: spotlight ? 2.3 : 1.4,
          strokeDasharray: stance === "rival" || stance === "war" ? "5 4" : undefined,
          opacity: dimmed ? 0.14 : 0.92,
        }}
      />
      {!dimmed ? (
        <EdgeLabelRenderer>
          <div
            className="pointer-events-none absolute rounded bg-background/90 px-1.5 py-0.5 text-2xs ring-1 ring-border/50"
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
