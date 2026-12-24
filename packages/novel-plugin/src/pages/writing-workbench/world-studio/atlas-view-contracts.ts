/** 地图展示层的共同契约。只导入类型，不装载任何渲染器。 */
import type { Pos2D, ShortestPathResult, WorldLocationKind, WorldRouteTerrain } from "./world-map-client-types";

export type AtlasSelection =
  | { readonly kind: "location"; readonly id: string }
  | { readonly kind: "edge"; readonly id: string }
  | null;

export interface MeasureOverlayState {
  readonly fromLabel: string;
  readonly toLabel?: string;
  readonly loading?: boolean;
  readonly straightKm?: number;
  readonly straightEstimatedHours?: number;
  readonly routeResult?: ShortestPathResult | null;
  readonly error?: string | null;
}

export interface TerrainSaveVersionOptions {
  readonly label?: string;
  readonly relocatedPositions?: Readonly<Record<string, Pos2D>>;
}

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
