/**
 * 另存为新地形版本抽屉（Sheet 形态，阶段 1.2）。
 *
 * - 含表单，禁止点击蒙层误关闭（`onInteractOutside={(e) => e.preventDefault()}`）；
 * - 选择新地形模板、种子与海平面，并排对照当前版本与新地形海岸线预览；
 * - 实时列出受影响地点（落入海中）与穿过海面的陆上路线，提供「等比放入陆地 / 保持原坐标」；
 * - 确认后新建 `MapVersion`（`createdBy: "author"`），保留全部旧版本并提供一键切回。
 */

import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, Dices, GitBranchPlus, History } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  generateTerrainBundle,
  normalizeTerrainParams,
  TERRAIN_TEMPLATE_LABELS,
  TERRAIN_TEMPLATES,
  type GeneratedTerrainBundle,
  type TerrainCell,
  type TerrainGenerationParams,
  type TerrainHeightmapResult,
  type TerrainTemplateId,
} from "../../../../engine/world-map/terrain";
import {
  clampUnit,
  isPos2D,
  type MapNode,
  type MapVersion,
  type Pos2D,
  type WorldAtlasDocument,
  type WorldLocationNode,
} from "../world-map-client-types";
import type { TerrainSaveVersionOptions } from "../atlas-view-contracts";

export interface SubmergedLocationImpact {
  readonly locationId: string;
  readonly locationName: string;
  readonly originalPos: Pos2D;
  /** 最近陆地单元的归一化坐标（无陆地时回退原坐标）。 */
  readonly fittedPos: Pos2D;
}

export interface SeaCrossingRouteImpact {
  readonly edgeId: string;
  readonly label: string;
}

export interface TerrainVersionImpactReport {
  readonly submergedLocations: readonly SubmergedLocationImpact[];
  readonly seaCrossingRoutesKeep: readonly SeaCrossingRouteImpact[];
  readonly seaCrossingRoutesFit: readonly SeaCrossingRouteImpact[];
}

function findNearestCell(heightmap: TerrainHeightmapResult, u: number, v: number, landOnly = false): TerrainCell | null {
  const px = clampUnit(u) * heightmap.params.width;
  const py = clampUnit(v) * heightmap.params.height;
  let best: TerrainCell | null = null;
  let bestDistSq = Number.POSITIVE_INFINITY;
  for (const cell of heightmap.cells) {
    if (landOnly && !cell.isLand) continue;
    const dx = cell.x - px;
    const dy = cell.y - py;
    const distSq = dx * dx + dy * dy;
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      best = cell;
    }
  }
  return best;
}

const ROUTE_SAMPLE_STEPS = [0.2, 0.35, 0.5, 0.65, 0.8] as const;

/** 计算在目标地形高度图下，当前地图已放置地点的落海情况与陆路穿海情况。 */
export function computeTerrainVersionImpact(
  doc: Pick<WorldAtlasDocument, "locations" | "edges">,
  mapId: string,
  previewBundle: Pick<GeneratedTerrainBundle, "heightmap">,
): TerrainVersionImpactReport {
  const { heightmap } = previewBundle;
  const placed = doc.locations.filter((loc) => loc.placement?.mapId === mapId && isPos2D(loc.placement.pos));
  const submergedLocations: SubmergedLocationImpact[] = [];
  const fittedById = new Map<string, Pos2D>();
  const keepById = new Map<string, Pos2D>();

  for (const loc of placed) {
    const pos = loc.placement!.pos as Pos2D;
    keepById.set(loc.id, pos);
    const cell = findNearestCell(heightmap, pos.u, pos.v, false);
    if (cell && !cell.isLand) {
      const nearestLand = findNearestCell(heightmap, pos.u, pos.v, true);
      const fittedPos: Pos2D = nearestLand
        ? {
            u: Number(clampUnit(nearestLand.x / heightmap.params.width).toFixed(4)),
            v: Number(clampUnit(nearestLand.y / heightmap.params.height).toFixed(4)),
          }
        : pos;
      submergedLocations.push({
        locationId: loc.id,
        locationName: loc.name,
        originalPos: pos,
        fittedPos,
      });
      fittedById.set(loc.id, fittedPos);
    } else {
      fittedById.set(loc.id, pos);
    }
  }

  const nameById = new Map<string, string>(placed.map((l) => [l.id, l.name]));
  const landEdges = doc.edges.filter(
    (edge) =>
      (edge.terrain === "road" || edge.terrain === "mountain")
      && keepById.has(edge.fromLocationId)
      && keepById.has(edge.toLocationId),
  );

  const checkRoutes = (posLookup: ReadonlyMap<string, Pos2D>): SeaCrossingRouteImpact[] => {
    const impacts: SeaCrossingRouteImpact[] = [];
    for (const edge of landEdges) {
      const from = posLookup.get(edge.fromLocationId)!;
      const to = posLookup.get(edge.toLocationId)!;
      const crossesSea = ROUTE_SAMPLE_STEPS.some((t) => {
        const u = from.u + (to.u - from.u) * t;
        const v = from.v + (to.v - from.v) * t;
        const sample = findNearestCell(heightmap, u, v, false);
        return Boolean(sample && !sample.isLand);
      });
      if (crossesSea) {
        const fromName = nameById.get(edge.fromLocationId) ?? edge.fromLocationId;
        const toName = nameById.get(edge.toLocationId) ?? edge.toLocationId;
        impacts.push({
          edgeId: edge.id,
          label: edge.label?.trim() || `${fromName} ↔ ${toName}`,
        });
      }
    }
    return impacts;
  };

  return {
    submergedLocations,
    seaCrossingRoutesKeep: checkRoutes(keepById),
    seaCrossingRoutesFit: checkRoutes(fittedById),
  };
}

export interface TerrainNewVersionSubmitPayload extends TerrainSaveVersionOptions {
  readonly params: TerrainGenerationParams;
}

export interface TerrainNewVersionDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly doc: WorldAtlasDocument;
  readonly currentMap: MapNode;
  readonly currentParams: TerrainGenerationParams;
  readonly currentBundle: GeneratedTerrainBundle;
  readonly onConfirmNewVersion: (payload: TerrainNewVersionSubmitPayload) => void;
  readonly onActivateVersion?: (version: MapVersion) => void;
}

function MiniTerrainPreview({
  title,
  bundle,
  locations,
  submergedIds,
  relocatedMap,
}: {
  readonly title: string;
  readonly bundle: GeneratedTerrainBundle;
  readonly locations: readonly WorldLocationNode[];
  readonly submergedIds?: ReadonlySet<string>;
  readonly relocatedMap?: Readonly<Record<string, Pos2D>>;
}) {
  const { width, height } = bundle.params;
  return (
    <div className="space-y-1">
      <div className="text-2xs font-medium text-muted-foreground">{title}</div>
      <div className="overflow-hidden rounded-md border border-border bg-muted/40">
        <svg viewBox={`0 0 ${width} ${height}`} className="block h-28 w-full" aria-label={title}>
          <rect x={0} y={0} width={width} height={height} fill="var(--muted)" fillOpacity={0.45} />
          {bundle.coastlines.map((c) => (
            <path
              key={c.id}
              d={c.svgPath}
              fill="var(--card)"
              stroke="var(--foreground)"
              strokeOpacity={0.45}
              strokeWidth={Math.max(2, width * 0.003)}
            />
          ))}
          {locations.map((loc) => {
            const basePos = loc.placement?.pos;
            if (!isPos2D(basePos)) return null;
            const pos = relocatedMap?.[loc.id] ?? basePos;
            const submerged = Boolean(submergedIds?.has(loc.id) && !relocatedMap?.[loc.id]);
            return (
              <circle
                key={loc.id}
                cx={pos.u * width}
                cy={pos.v * height}
                r={Math.max(8, width * 0.012)}
                fill={submerged ? "var(--destructive)" : "var(--primary)"}
                stroke="var(--card)"
                strokeWidth={Math.max(2, width * 0.003)}
              />
            );
          })}
        </svg>
      </div>
    </div>
  );
}

export function TerrainNewVersionDrawer({
  open,
  onOpenChange,
  doc,
  currentMap,
  currentParams,
  currentBundle,
  onConfirmNewVersion,
  onActivateVersion,
}: TerrainNewVersionDrawerProps) {
  const [template, setTemplate] = useState<TerrainTemplateId>(currentParams.template);
  const [seed, setSeed] = useState<number>(currentParams.seed);
  const [seaLevel, setSeaLevel] = useState<number>(currentParams.seaLevel);
  const [placementMode, setPlacementMode] = useState<"fit" | "keep">("fit");
  const [label, setLabel] = useState("");

  useEffect(() => {
    if (!open) return;
    setTemplate(currentParams.template);
    setSeed(currentParams.seed);
    setSeaLevel(currentParams.seaLevel);
    setPlacementMode("fit");
    setLabel("");
  }, [currentParams.seaLevel, currentParams.seed, currentParams.template, open]);

  const draftParams = useMemo<TerrainGenerationParams>(
    () =>
      normalizeTerrainParams({
        ...currentParams,
        template,
        seed,
        seaLevel,
        // 新地形版本从干净基底生成，不混入旧模板的局部笔刷补丁
        patches: [],
      }),
    [currentParams, seaLevel, seed, template],
  );

  // 抽屉关闭时不重算预览，零开销
  const previewBundle = useMemo<GeneratedTerrainBundle>(
    () =>
      open
        ? generateTerrainBundle({ ...draftParams, cellCount: Math.min(1600, draftParams.cellCount) })
        : currentBundle,
    [currentBundle, draftParams, open],
  );

  const impact = useMemo(
    () =>
      open
        ? computeTerrainVersionImpact(doc, currentMap.id, previewBundle)
        : { submergedLocations: [], seaCrossingRoutesKeep: [], seaCrossingRoutesFit: [] },
    [currentMap.id, doc, open, previewBundle],
  );

  const mapLocations = useMemo(
    () => doc.locations.filter((loc) => loc.placement?.mapId === currentMap.id && isPos2D(loc.placement.pos)),
    [currentMap.id, doc.locations],
  );

  const submergedIdSet = useMemo(
    () => new Set(impact.submergedLocations.map((item) => item.locationId)),
    [impact.submergedLocations],
  );

  const relocatedPositions = useMemo<Readonly<Record<string, Pos2D>>>(() => {
    if (placementMode !== "fit") return {};
    const out: Record<string, Pos2D> = {};
    for (const item of impact.submergedLocations) {
      out[item.locationId] = item.fittedPos;
    }
    return out;
  }, [impact.submergedLocations, placementMode]);

  const activeRoutesImpact = placementMode === "fit" ? impact.seaCrossingRoutesFit : impact.seaCrossingRoutesKeep;
  const activeVersionId = currentMap.activeVersionId ?? currentMap.versions[0]?.versionId;

  function handleSubmit() {
    const versionIndex = currentMap.versions.length + 1;
    const finalLabel = label.trim() || `${TERRAIN_TEMPLATE_LABELS[template]} v${versionIndex}（#${seed}）`;
    onConfirmNewVersion({
      params: draftParams,
      label: finalLabel,
      ...(Object.keys(relocatedPositions).length > 0 ? { relocatedPositions } : {}),
    });
    onOpenChange(false);
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="flex w-full flex-col gap-0 overflow-y-auto p-0 sm:max-w-lg"
        data-testid="terrain-version-drawer"
        onInteractOutside={(e) => e.preventDefault()}
      >
        <SheetHeader className="border-b border-border px-4 py-3">
          <SheetTitle className="flex items-center gap-2 text-base">
            <GitBranchPlus className="size-4 text-primary" />
            另存为新地形版本 · {currentMap.name}
          </SheetTitle>
          <SheetDescription className="text-xs">
            另存不会覆盖历史版本。切换版本只换底图，保留当前点位，不会还原已搬迁的地点。要恢复点位等地图状态，请到地图设置中恢复历史快照。
          </SheetDescription>
        </SheetHeader>

        <div className="flex-1 space-y-4 p-4 text-xs">
          {/* 1. 地形模板单选组 */}
          <div className="space-y-1.5">
            <div className="font-medium text-foreground">地形模板</div>
            <div className="grid grid-cols-3 gap-1.5" role="radiogroup" aria-label="新版本地形模板">
              {TERRAIN_TEMPLATES.map((id) => {
                const selected = template === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setTemplate(id)}
                    data-testid={`terrain-drawer-template-${id}`}
                    className={`min-h-8 rounded-md border px-2.5 py-1.5 text-left text-xs transition-colors ${
                      selected
                        ? "border-primary bg-primary/10 font-medium text-primary"
                        : "border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground"
                    }`}
                  >
                    {TERRAIN_TEMPLATE_LABELS[id]}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 2. 种子与海平面 */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label htmlFor="terrain-drawer-seed" className="font-medium text-foreground">地形种子</label>
              <div className="flex items-center gap-1.5">
                <Input
                  id="terrain-drawer-seed"
                  type="number"
                  min={1}
                  value={seed}
                  onChange={(e) => {
                    const n = Number(e.currentTarget.value);
                    if (Number.isFinite(n) && n >= 1) setSeed(Math.floor(n));
                  }}
                  className="h-8 text-xs tabular-nums"
                  data-testid="terrain-drawer-seed-input"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 px-2"
                  onClick={() => setSeed(Math.floor(Math.random() * 899_999) + 100_000)}
                  aria-label="随机新种子"
                  title="随机新种子"
                  data-testid="terrain-drawer-random-seed-btn"
                >
                  <Dices className="size-3.5" />
                </Button>
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label htmlFor="terrain-drawer-sealevel" className="font-medium text-foreground">海平面</label>
                <span className="text-2xs text-muted-foreground tabular-nums" data-testid="terrain-drawer-sealevel-value">{seaLevel}</span>
              </div>
              <input
                id="terrain-drawer-sealevel"
                type="range"
                min={5}
                max={60}
                step={1}
                value={Math.min(60, Math.max(5, seaLevel))}
                onChange={(e) => setSeaLevel(Number(e.currentTarget.value))}
                className="mt-2 h-2 w-full cursor-pointer accent-primary"
                data-testid="terrain-drawer-sealevel-slider"
              />
            </div>
          </div>

          {/* 3. 新旧地形对照预览 */}
          <div className="grid grid-cols-2 gap-2.5" data-testid="terrain-drawer-preview-compare">
            <MiniTerrainPreview
              title={`当前版本（${TERRAIN_TEMPLATE_LABELS[currentParams.template]} #${currentParams.seed}）`}
              bundle={currentBundle}
              locations={mapLocations}
            />
            <MiniTerrainPreview
              title={`新版本预览（${TERRAIN_TEMPLATE_LABELS[template]} #${seed}）`}
              bundle={previewBundle}
              locations={mapLocations}
              submergedIds={submergedIdSet}
              relocatedMap={relocatedPositions}
            />
          </div>

          {/* 4. 地点与路线影响检查 + 坐标处理策略 */}
          <div className="space-y-2 rounded-md border border-border bg-muted/25 p-3" data-testid="terrain-drawer-impact-box">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">既有地点与路线影响预览</span>
              <span className="text-2xs text-muted-foreground tabular-nums">
                共 {mapLocations.length} 个已落位地点
              </span>
            </div>

            {impact.submergedLocations.length === 0 && activeRoutesImpact.length === 0 ? (
              <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                <Check className="size-3.5 text-primary" />
                所有已落位地点均在新陆地上，陆上路线未穿过海面。
              </div>
            ) : (
              <div className="space-y-1.5 text-2xs">
                {impact.submergedLocations.length > 0 ? (
                  <div className="flex items-start gap-1.5 text-foreground" data-testid="terrain-impact-submerged">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-destructive" />
                    <span>
                      落入海中的地点（{impact.submergedLocations.length}）：
                      {impact.submergedLocations.map((l) => `「${l.locationName}」`).join("、")}
                    </span>
                  </div>
                ) : null}
                {activeRoutesImpact.length > 0 ? (
                  <div className="flex items-start gap-1.5 text-foreground" data-testid="terrain-impact-routes">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-destructive" />
                    <span>
                      穿过海面的陆路（{activeRoutesImpact.length}）：
                      {activeRoutesImpact.map((r) => r.label).join("、")}
                    </span>
                  </div>
                ) : null}
              </div>
            )}

            <div className="grid grid-cols-2 gap-1.5 pt-1" role="radiogroup" aria-label="落海地点坐标处理方式">
              <button
                type="button"
                role="radio"
                aria-checked={placementMode === "fit"}
                onClick={() => setPlacementMode("fit")}
                data-testid="terrain-drawer-placement-fit"
                className={`min-h-8 rounded-md border px-2.5 py-1.5 text-left text-2xs transition-colors ${
                  placementMode === "fit"
                    ? "border-primary bg-primary/10 font-medium text-primary"
                    : "border-border bg-card text-muted-foreground hover:bg-muted"
                }`}
              >
                等比放入最近陆地
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={placementMode === "keep"}
                onClick={() => setPlacementMode("keep")}
                data-testid="terrain-drawer-placement-keep"
                className={`min-h-8 rounded-md border px-2.5 py-1.5 text-left text-2xs transition-colors ${
                  placementMode === "keep"
                    ? "border-primary bg-primary/10 font-medium text-primary"
                    : "border-border bg-card text-muted-foreground hover:bg-muted"
                }`}
              >
                保持原坐标不变
              </button>
            </div>
          </div>

          {/* 5. 版本标签 */}
          <div className="space-y-1">
            <label htmlFor="terrain-drawer-label" className="font-medium text-foreground">新版本名称（可选）</label>
            <Input
              id="terrain-drawer-label"
              placeholder={`${TERRAIN_TEMPLATE_LABELS[template]} v${currentMap.versions.length + 1}（#${seed}）`}
              value={label}
              onChange={(e) => setLabel(e.currentTarget.value)}
              className="h-8 text-xs"
              data-testid="terrain-drawer-label-input"
            />
          </div>

          {/* 6. 已有地形版本列表（支持一键切回） */}
          {currentMap.versions.length > 0 ? (
            <div className="space-y-1.5 border-t border-border pt-3" data-testid="terrain-drawer-version-list">
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                <History className="size-3.5 text-muted-foreground" />
                已保存版本（{currentMap.versions.length}）
              </div>
              <div className="space-y-1">
                {currentMap.versions.map((ver) => {
                  const isActive = ver.versionId === activeVersionId;
                  return (
                    <div
                      key={ver.versionId}
                      className="flex items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-1.5"
                      data-testid={`terrain-version-item-${ver.versionId}`}
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium text-foreground">{ver.label}</div>
                        <div className="text-2xs text-muted-foreground tabular-nums">{ver.versionId}</div>
                      </div>
                      {isActive ? (
                        <Badge variant="secondary" className="text-2xs">当前使用</Badge>
                      ) : onActivateVersion ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            onActivateVersion(ver);
                            onOpenChange(false);
                          }}
                          data-testid={`terrain-switch-version-${ver.versionId}`}
                        >
                          换用此地形底图
                        </Button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>

        <SheetFooter className="flex flex-row justify-end gap-2 border-t border-border px-4 py-3">
          <Button type="button" size="sm" variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="button" size="sm" variant="default" onClick={handleSubmit} data-testid="terrain-drawer-confirm-btn">
            新建地形版本
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
