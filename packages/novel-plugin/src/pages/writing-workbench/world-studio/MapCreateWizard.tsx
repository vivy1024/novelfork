/**
 * 建图向导抽屉（Sheet/Drawer 形态，返工计划 §3.3、§3.4、§4.0）。
 *
 * 规则：
 * - 含表单，禁止点击外部蒙层误关闭（`onInteractOutside={(e) => e.preventDefault()}`）；
 * - 支持三种建图位置：当前图的子图（钻入）、同一地点的叠层（地表/地下/秘境等）、在顶层上方补一层（wrap-root）；
 * - 根据 `ALLOWED_KINDS_BY_SCALE` / `STACK_LAYER_ALLOWED_KINDS` 动态展示可选图种，五类图种
 *   （图片 / 白纸 / 地形 2D、星球 / 星图 3D）全部可建；预设可带 `scaleTier` 预选尺度
 *   （尺度切换条点到本书还没有的尺度时直接落到对应 3D/2D 图种）；
 * - 每屏只留 1 个实心 Primary 主按钮（「创建这张图」）。
 */

import { useEffect, useMemo, useState } from "react";
import { Layers, Lock, Plus, SquareArrowUp } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  ALLOWED_KINDS_BY_SCALE,
  createDefaultFrameForKind,
  MAP_KIND_META,
  MAP_STACK_LAYER_KINDS,
  PHASE2_ENABLED_MAP_KINDS,
  SCALE_TIER_LABELS,
  SCALE_TIERS,
  STACK_LAYER_ALLOWED_KINDS,
  STACK_LAYER_KIND_LABELS,
  type MapKind,
  type MapNode,
  type MapScaleTier,
  type MapStackLayerKind,
  type WorldAtlasDocument,
} from "./world-map-client-types";

export type CreateMapMode = "child" | "stack" | "wrap-root";

export interface MapCreateWizardPreset {
  readonly mode: CreateMapMode;
  readonly parentMapId?: string;
  readonly representsLocationId?: string;
  /** 预选尺度（尺度切换条点到本书还没有的尺度时带入，如「星球（3D）」）；叠层模式忽略。 */
  readonly scaleTier?: MapScaleTier;
}

export interface CreateLocalMapInput {
  readonly mode: "child" | "stack";
  readonly name: string;
  readonly parentMapId: string;
  readonly representsLocationId?: string;
  readonly scaleTier: MapScaleTier;
  readonly kind: MapKind;
  readonly extentWidthKm?: number;
  readonly extentHeightKm?: number;
  readonly stack?: {
    readonly order: number;
    readonly layerKind: MapStackLayerKind;
    readonly label: string;
    readonly sealed?: boolean;
  };
}

export interface WrapRootSubmitInput {
  readonly name: string;
  readonly scaleTier: MapScaleTier;
  readonly kind: MapKind;
}

export interface MapCreateWizardProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly doc: WorldAtlasDocument;
  readonly activeMap: MapNode;
  readonly preset?: MapCreateWizardPreset | null;
  readonly wrappingRoot?: boolean;
  readonly errorMessage?: string | null;
  readonly onCreateLocalMap: (input: CreateLocalMapInput) => void;
  readonly onWrapRootAbove: (input: WrapRootSubmitInput) => Promise<void> | void;
}

export function getAllowedKindsForWizard(mode: CreateMapMode, scaleTier: MapScaleTier): readonly MapKind[] {
  if (mode === "stack") return STACK_LAYER_ALLOWED_KINDS;
  return ALLOWED_KINDS_BY_SCALE[scaleTier];
}

export function MapCreateWizard({
  open,
  onOpenChange,
  doc,
  activeMap,
  preset,
  wrappingRoot = false,
  errorMessage,
  onCreateLocalMap,
  onWrapRootAbove,
}: MapCreateWizardProps) {
  const [mode, setMode] = useState<CreateMapMode>("child");
  const [name, setName] = useState("");
  const [parentMapId, setParentMapId] = useState<string>(activeMap.id);
  const [representsLocationId, setRepresentsLocationId] = useState<string>("");
  const [scaleTier, setScaleTier] = useState<MapScaleTier>("region");
  const [selectedKind, setSelectedKind] = useState<MapKind>("picture-2d");
  const [stackLayerKind, setStackLayerKind] = useState<MapStackLayerKind>("underground");
  const [stackLabel, setStackLabel] = useState("地下层");
  const [stackOrder, setStackOrder] = useState("-1");
  const [stackSealed, setStackSealed] = useState(false);
  const [extentW, setExtentW] = useState("");
  const [extentH, setExtentH] = useState("");

  useEffect(() => {
    if (!open) return;
    const nextMode = preset?.mode ?? "child";
    setMode(nextMode);
    setName("");
    setParentMapId(preset?.parentMapId ?? activeMap.id);
    setRepresentsLocationId(
      preset?.representsLocationId
      ?? (nextMode === "stack" ? (activeMap.representsLocationId ?? "") : ""),
    );
    const defaultTier: MapScaleTier = nextMode !== "stack" && preset?.scaleTier
      ? preset.scaleTier
      : nextMode === "wrap-root"
        ? "continent"
        : nextMode === "stack"
          ? activeMap.scaleTier
          : activeMap.scaleTier === "continent"
            ? "region"
            : activeMap.scaleTier === "region"
              ? "city"
              : "site";
    setScaleTier(defaultTier);
    const allowed = getAllowedKindsForWizard(nextMode, defaultTier);
    const firstEnabled = allowed.find((k) => PHASE2_ENABLED_MAP_KINDS.has(k)) ?? allowed[0]!;
    setSelectedKind(firstEnabled);
    setStackLayerKind("underground");
    setStackLabel("地下层");
    setStackOrder("-1");
    setStackSealed(false);
    setExtentW("");
    setExtentH("");
  }, [activeMap.id, activeMap.representsLocationId, activeMap.scaleTier, open, preset]);

  const allowedKinds = useMemo(
    () => getAllowedKindsForWizard(mode, scaleTier),
    [mode, scaleTier],
  );

  // 切换尺度/模式时自动对齐可用图种
  useEffect(() => {
    if (!allowedKinds.includes(selectedKind) || !PHASE2_ENABLED_MAP_KINDS.has(selectedKind)) {
      const enabled = allowedKinds.find((k) => PHASE2_ENABLED_MAP_KINDS.has(k));
      setSelectedKind(enabled ?? allowedKinds[0]!);
    }
  }, [allowedKinds, selectedKind]);

  // 父图上的地点列表（用于指定钻入子图代表的地点）
  const parentLocations = useMemo(
    () => doc.locations.filter((loc) => loc.placement?.mapId === parentMapId),
    [doc.locations, parentMapId],
  );

  const selectedKindEnabled = PHASE2_ENABLED_MAP_KINDS.has(selectedKind) && allowedKinds.includes(selectedKind);
  const canSubmit = Boolean(name.trim()) && selectedKindEnabled && !wrappingRoot;

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    const trimmed = name.trim();
    if (mode === "wrap-root") {
      await onWrapRootAbove({
        name: trimmed,
        scaleTier,
        kind: selectedKind,
      });
      return;
    }
    const parsedW = Number.parseFloat(extentW);
    const parsedH = Number.parseFloat(extentH);
    const resolvedParentId = mode === "stack" ? (activeMap.parentMapId ?? activeMap.id) : parentMapId;
    const resolvedRepresents = mode === "stack"
      ? (activeMap.representsLocationId ?? (representsLocationId || undefined))
      : (representsLocationId || undefined);

    onCreateLocalMap({
      mode,
      name: trimmed,
      parentMapId: resolvedParentId,
      ...(resolvedRepresents ? { representsLocationId: resolvedRepresents } : {}),
      scaleTier,
      kind: selectedKind,
      ...(Number.isFinite(parsedW) && parsedW > 0 && Number.isFinite(parsedH) && parsedH > 0
        ? { extentWidthKm: parsedW, extentHeightKm: parsedH }
        : {}),
      ...(mode === "stack"
        ? {
            stack: {
              order: Number.parseInt(stackOrder, 10) || -1,
              layerKind: stackLayerKind,
              label: stackLabel.trim() || STACK_LAYER_KIND_LABELS[stackLayerKind],
              ...(stackSealed ? { sealed: true } : {}),
            },
          }
        : {}),
    });
    onOpenChange(false);
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="flex w-full flex-col gap-0 overflow-y-auto p-0 sm:max-w-md"
        data-testid="map-create-wizard"
        onInteractOutside={(e) => e.preventDefault()}
      >
        <SheetHeader className="border-b border-border px-4 py-3">
          <SheetTitle className="flex items-center gap-2 text-base">
            {mode === "wrap-root" ? <SquareArrowUp className="size-4 text-primary" /> : <Layers className="size-4 text-primary" />}
            {mode === "wrap-root" ? "在顶层上方补一层" : mode === "stack" ? "新增叠层地图" : "新建分层地图"}
          </SheetTitle>
          <SheetDescription className="text-xs">
            每张地图在创建时绑定尺度与图种；建好后坐标系固定，如需更换图种请使用「重建这一层」。
          </SheetDescription>
        </SheetHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-1 flex-col justify-between">
          <div className="space-y-4 p-4 text-xs">
            {/* 1. 建图位置 */}
            <div className="space-y-1.5">
              <div className="font-medium text-foreground">1. 建图位置</div>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    ["child", "子图（钻入）"],
                    ["stack", "同位叠层"],
                    ["wrap-root", "顶层补上层"],
                  ] as const
                ).map(([m, label]) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setMode(m)}
                    data-testid={`wizard-mode-${m}`}
                    className={`rounded-md border px-2 py-2 text-xs transition-colors ${
                      mode === m
                        ? "border-primary bg-primary/10 font-medium text-primary"
                        : "border-border bg-card text-muted-foreground hover:bg-muted"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {/* 2. 名称与挂接点 */}
            <div className="space-y-2">
              <label className="block space-y-1">
                <span className="font-medium text-foreground">地图名称</span>
                <Input
                  aria-label="地图名称"
                  value={name}
                  onChange={(e) => setName(e.currentTarget.value)}
                  placeholder={mode === "stack" ? "例如：终南三号矿深井" : mode === "wrap-root" ? "例如：关中全域" : "例如：樊川区 / 杜陵镇"}
                  className="h-8 text-xs"
                />
              </label>

              {mode === "child" ? (
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <span className="text-2xs text-muted-foreground">上级父图</span>
                    <select
                      aria-label="上级父图"
                      value={parentMapId}
                      onChange={(e) => {
                        setParentMapId(e.currentTarget.value);
                        setRepresentsLocationId("");
                      }}
                      className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
                    >
                      {doc.maps.map((m) => (
                        <option key={m.id} value={m.id}>{m.name}</option>
                      ))}
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-2xs text-muted-foreground">代表父图地点（可选）</span>
                    <select
                      aria-label="代表父图地点"
                      value={representsLocationId}
                      onChange={(e) => setRepresentsLocationId(e.currentTarget.value)}
                      className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
                    >
                      <option value="">不绑定具体地点</option>
                      {parentLocations.map((loc) => (
                        <option key={loc.id} value={loc.id}>{loc.name}</option>
                      ))}
                    </select>
                  </label>
                </div>
              ) : null}

              {mode === "stack" ? (
                <div className="space-y-2 rounded-lg border border-border bg-muted/25 p-2.5">
                  <div className="text-2xs text-muted-foreground">
                    将作为「{activeMap.name}」同位置的叠层兄弟（地表为 0，地下为负数，秘境为正数）。
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <label className="space-y-1">
                      <span className="text-2xs text-muted-foreground">叠层类型</span>
                      <select
                        aria-label="叠层类型"
                        value={stackLayerKind}
                        onChange={(e) => {
                          const nextKind = e.currentTarget.value as MapStackLayerKind;
                          setStackLayerKind(nextKind);
                          setStackLabel(STACK_LAYER_KIND_LABELS[nextKind]);
                          if (nextKind === "underground") setStackOrder("-1");
                          else if (nextKind === "surface") setStackOrder("0");
                          else setStackOrder("1");
                        }}
                        className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
                      >
                        {MAP_STACK_LAYER_KINDS.map((lk) => (
                          <option key={lk} value={lk}>{STACK_LAYER_KIND_LABELS[lk]}</option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1">
                      <span className="text-2xs text-muted-foreground">标签名</span>
                      <Input
                        aria-label="叠层标签名"
                        value={stackLabel}
                        onChange={(e) => setStackLabel(e.currentTarget.value)}
                        className="h-8 text-xs"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-2xs text-muted-foreground">层序</span>
                      <Input
                        aria-label="叠层序号"
                        type="number"
                        value={stackOrder}
                        onChange={(e) => setStackOrder(e.currentTarget.value)}
                        className="h-8 text-xs tabular-nums"
                      />
                    </label>
                  </div>
                  <label className="flex items-center gap-2 text-2xs text-foreground">
                    <input
                      type="checkbox"
                      checked={stackSealed}
                      onChange={(e) => setStackSealed(e.currentTarget.checked)}
                    />
                    封锁秘境（不自动连通，必须走登记的层间通道）
                  </label>
                </div>
              ) : null}
            </div>

            {/* 3. 尺度选择 */}
            {mode !== "stack" ? (
              <div className="space-y-1.5">
                <div className="font-medium text-foreground">2. 空间尺度</div>
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                  {SCALE_TIERS.map((tier) => (
                    <button
                      key={tier}
                      type="button"
                      onClick={() => setScaleTier(tier)}
                      aria-pressed={scaleTier === tier}
                      data-testid={`wizard-scale-${tier}`}
                      className={`rounded-md border px-2 py-1.5 text-left text-xs transition-colors ${
                        scaleTier === tier
                          ? "border-primary bg-primary/10 font-medium text-primary"
                          : "border-border bg-card text-muted-foreground hover:bg-muted"
                      }`}
                    >
                      {SCALE_TIER_LABELS[tier]}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {/* 4. 按尺度过滤后的可选图种 */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="font-medium text-foreground">
                  {mode === "stack" ? "2. 叠层图种" : "3. 图种（由尺度决定，建后只读）"}
                </span>
                <span className="text-2xs text-muted-foreground">第一项为推荐</span>
              </div>
              <div className="space-y-1.5" data-testid="wizard-kind-list">
                {allowedKinds.map((kind, idx) => {
                  const meta = MAP_KIND_META[kind];
                  const enabled = meta.enabledInCurrentPhase;
                  const isSelected = selectedKind === kind;
                  return (
                    <button
                      key={kind}
                      type="button"
                      disabled={!enabled}
                      onClick={() => enabled && setSelectedKind(kind)}
                      data-testid={`wizard-kind-${kind}`}
                      data-coming-soon={enabled ? "false" : "true"}
                      className={`flex w-full items-start justify-between gap-2 rounded-lg border p-2.5 text-left transition-colors ${
                        !enabled
                          ? "cursor-not-allowed border-dashed border-border bg-muted/35 opacity-65"
                          : isSelected
                            ? "border-primary bg-primary/8"
                            : "border-border bg-card hover:border-primary/50"
                      }`}
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-1.5">
                          <span className="font-medium text-foreground">{meta.label}</span>
                          {idx === 0 && enabled ? <Badge variant="secondary" className="text-2xs">推荐</Badge> : null}
                          {!enabled ? (
                            <Badge variant="outline" className="gap-1 text-2xs text-muted-foreground">
                              <Lock className="size-2.5" />
                              {meta.plannedPhaseNote ?? "即将提供"}
                            </Badge>
                          ) : null}
                        </div>
                        <p className="text-2xs text-muted-foreground">{meta.description}</p>
                      </div>
                    </button>
                  );
                })}
              </div>
              {!selectedKindEnabled ? (
                <p className="rounded-md border border-border bg-muted/40 p-2 text-2xs text-muted-foreground" data-testid="wizard-upcoming-hint">
                  当前所选尺度的 3D 星图 / 星球视图将在后续阶段提供；如需立刻开始地球 / 地域创作，请先选择「大陆/洲」「区域」「城镇」或「场所/建筑」尺度的 2D 平面图。
                </p>
              ) : null}
            </div>

            {/* 可选地理跨度（用于比例尺与直线估算） */}
            {mode !== "wrap-root" && selectedKindEnabled ? (
              <div className="space-y-1.5">
                <div className="text-2xs text-muted-foreground">
                  可选：实际地理跨度（公里，填写后将在画布左下角显示自动分段比例尺）
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <Input
                    aria-label="地图实际宽度（公里）"
                    type="number"
                    min={0.1}
                    step="any"
                    value={extentW}
                    onChange={(e) => setExtentW(e.currentTarget.value)}
                    placeholder="宽（km），如 40"
                    className="h-8 text-xs tabular-nums"
                  />
                  <Input
                    aria-label="地图实际高度（公里）"
                    type="number"
                    min={0.1}
                    step="any"
                    value={extentH}
                    onChange={(e) => setExtentH(e.currentTarget.value)}
                    placeholder="高（km），如 20"
                    className="h-8 text-xs tabular-nums"
                  />
                </div>
              </div>
            ) : null}

            {errorMessage ? (
              <p className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
                {errorMessage}
              </p>
            ) : null}
          </div>

          <SheetFooter className="flex-row items-center justify-end gap-2 border-t border-border px-4 py-3">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            {/* 每屏唯一的实心 Primary 主动作 */}
            <Button
              type="submit"
              size="sm"
              disabled={!canSubmit}
              data-testid="wizard-submit-btn"
              className="gap-1.5"
            >
              <Plus className="size-3.5" />
              {wrappingRoot ? "提交中…" : "创建这张图"}
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}

export { createDefaultFrameForKind };
