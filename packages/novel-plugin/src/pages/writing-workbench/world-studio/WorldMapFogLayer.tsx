/**
 * 世界地图战争迷雾开荒层（v2 适配）。
 *
 * - 位于底图之上、地点节点之下（ViewportPortal 内渲染，pointer-events: none）；
 * - 支持直接读 v2 `placement.pos`（{ u, v } × width/height），同时兼容 legacy `x/y`；
 * - 主角开荒视角下：未踏足区域覆盖柔和战争迷雾，已揭示地点按地点级别开出径向清晰视野，传闻地点呈现半亮虚线光环；
 * - 迷雾揭开遵循 `--motion-map-fog`（260ms ease-out），在 `@media (prefers-reduced-motion: reduce)` 下取消过渡。
 */

import { memo } from "react";

import type { DisclosureState } from "../../../engine/disclosure/disclosure-state";
import {
  isPos2D,
  pos2DToCanvas,
  type WorldLocationKind,
  type WorldLocationNode,
} from "./world-map-client-types";

export interface WorldMapFogLayerProps {
  readonly width: number;
  readonly height: number;
  readonly active: boolean;
  readonly locations: readonly WorldLocationNode[];
  readonly disclosureByLocationId: Readonly<Record<string, { readonly state: DisclosureState }>>;
  readonly reducedMotion?: boolean;
}

function revealRadiusForKind(kind: WorldLocationKind): number {
  switch (kind) {
    case "capital":
      return 185;
    case "city":
    case "sect":
      return 145;
    case "port":
    case "landmark":
      return 125;
    default:
      return 110;
  }
}

function resolveFogCenter(loc: WorldLocationNode, width: number, height: number): { x: number; y: number } | null {
  if (loc.placement && isPos2D(loc.placement.pos)) {
    return pos2DToCanvas(loc.placement.pos, width, height);
  }
  if (typeof loc.x === "number" && typeof loc.y === "number") {
    return { x: loc.x, y: loc.y };
  }
  return null;
}

export const WorldMapFogLayer = memo(function WorldMapFogLayer(props: WorldMapFogLayerProps) {
  const { width, height, active, locations, disclosureByLocationId, reducedMotion = false } = props;
  if (!active) return null;

  const maskId = `world-map-fog-mask-${width}x${height}`;

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="pointer-events-none absolute left-0 top-0 select-none nf-world-fog-layer"
      style={{ zIndex: 0 }}
      data-testid="world-map-fog-layer"
      aria-hidden="true"
    >
      <style>{`
        .nf-world-fog-layer, .nf-world-fog-layer circle {
          transition: ${reducedMotion ? "none" : "opacity var(--motion-map-fog, 260ms) ease-out, r var(--motion-map-fog, 260ms) ease-out"};
        }
        @media (prefers-reduced-motion: reduce) {
          .nf-world-fog-layer, .nf-world-fog-layer circle {
            transition: none !important;
          }
        }
      `}</style>
      <defs>
        <radialGradient id={`${maskId}-clear`} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="black" stopOpacity="1" />
          <stop offset="68%" stopColor="black" stopOpacity="0.96" />
          <stop offset="100%" stopColor="black" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${maskId}-rumored`} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="black" stopOpacity="0.62" />
          <stop offset="72%" stopColor="black" stopOpacity="0.48" />
          <stop offset="100%" stopColor="black" stopOpacity="0" />
        </radialGradient>
        <mask id={maskId}>
          <rect x={0} y={0} width={width} height={height} fill="white" />
          {locations.map((loc) => {
            const state = disclosureByLocationId[loc.id]?.state ?? "hidden";
            if (state === "hidden") return null;
            const center = resolveFogCenter(loc, width, height);
            if (!center) return null;
            const radius = revealRadiusForKind(loc.kind);
            return (
              <circle
                key={`hole-${loc.id}`}
                cx={center.x}
                cy={center.y}
                r={state === "revealed" ? radius : Math.round(radius * 0.78)}
                fill={`url(#${maskId}-${state === "revealed" ? "clear" : "rumored"})`}
              />
            );
          })}
        </mask>
      </defs>

      {/* 战争迷雾基底 */}
      <rect
        x={0}
        y={0}
        width={width}
        height={height}
        fill="rgba(15, 23, 42, 0.56)"
        mask={`url(#${maskId})`}
      />

      {/* 传闻地点虚线环 */}
      {locations.map((loc) => {
        const state = disclosureByLocationId[loc.id]?.state ?? "hidden";
        if (state !== "rumored") return null;
        const center = resolveFogCenter(loc, width, height);
        if (!center) return null;
        const radius = Math.round(revealRadiusForKind(loc.kind) * 0.58);
        return (
          <circle
            key={`rumor-ring-${loc.id}`}
            cx={center.x}
            cy={center.y}
            r={radius}
            fill="none"
            stroke="rgba(251, 191, 36, 0.65)"
            strokeWidth={2}
            strokeDasharray="6 5"
          />
        );
      })}
    </svg>
  );
});
