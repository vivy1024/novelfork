/**
 * 重建这一层抽屉（Sheet/Drawer 形态，返工计划 §3.3 & §4.0）。
 *
 * - 含表单，禁止点击蒙层误关闭（`onInteractOutside={(e) => e.preventDefault()}`）；
 * - 选择目标新图种与画幅适配方式（`fit` 等比放入 / `crop` 裁切直通）；
 * - 提交前实时调用引擎纯函数 `migratePositions` 预览「将迁移 N 个地点、M 个进托盘」；
 * - 确认后调用 `POST /api/books/:bookId/world-map/rebuild`，旧图自动归档进 `doc.archivedMaps`；
 * - 底部提供归档回收站列表，支持一键「撤销归档」（调 `POST /api/books/:bookId/world-map/restore-archived`）。
 */

import { useEffect, useMemo, useState } from "react";
import { ArchiveRestore, ArrowRight, Lock, RefreshCw } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  familyOfKind,
  migratePositions,
} from "../../../engine/world-map/map-kinds";
import {
  ALLOWED_KINDS_BY_SCALE,
  MAP_KIND_LABELS,
  MAP_KIND_META,
  PHASE2_ENABLED_MAP_KINDS,
  SCALE_TIER_LABELS,
  SCALE_TIERS,
  STACK_LAYER_ALLOWED_KINDS,
  type MapKind,
  type MapNode,
  type MapScaleTier,
  type WorldAtlasDocument,
} from "./world-map-client-types";

export interface RebuildLayerSubmitInput {
  readonly mapId: string;
  readonly kind: MapKind;
  readonly scaleTier: MapScaleTier;
  readonly aspectMode: "fit" | "crop";
}

export interface RebuildLayerDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly doc: WorldAtlasDocument;
  readonly currentMap: MapNode;
  readonly submitting?: boolean;
  readonly errorMessage?: string | null;
  readonly onRebuild: (input: RebuildLayerSubmitInput) => Promise<void> | void;
  readonly onRestoreArchived: (archivedId: string) => Promise<void> | void;
}

export function RebuildLayerDrawer({
  open,
  onOpenChange,
  doc,
  currentMap,
  submitting = false,
  errorMessage,
  onRebuild,
  onRestoreArchived,
}: RebuildLayerDrawerProps) {
  const isStack = Boolean(currentMap.stack);
  const [targetScaleTier, setTargetScaleTier] = useState<MapScaleTier>(currentMap.scaleTier);
  const [targetKind, setTargetKind] = useState<MapKind>(currentMap.kind === "picture-2d" ? "sketch-2d" : "picture-2d");
  const [aspectMode, setAspectMode] = useState<"fit" | "crop">("fit");

  useEffect(() => {
    if (!open) return;
    setTargetScaleTier(currentMap.scaleTier);
    const allowed = isStack ? STACK_LAYER_ALLOWED_KINDS : ALLOWED_KINDS_BY_SCALE[currentMap.scaleTier];
    const alternative = allowed.find((k) => k !== currentMap.kind && PHASE2_ENABLED_MAP_KINDS.has(k))
      ?? allowed.find((k) => PHASE2_ENABLED_MAP_KINDS.has(k))
      ?? allowed[0]!;
    setTargetKind(alternative);
    setAspectMode("fit");
  }, [currentMap.kind, currentMap.scaleTier, isStack, open]);

  const allowedKinds = useMemo(
    () => (isStack ? STACK_LAYER_ALLOWED_KINDS : ALLOWED_KINDS_BY_SCALE[targetScaleTier]),
    [isStack, targetScaleTier],
  );

  useEffect(() => {
    if (!allowedKinds.includes(targetKind)) {
      const enabled = allowedKinds.find((k) => PHASE2_ENABLED_MAP_KINDS.has(k));
      setTargetKind(enabled ?? allowedKinds[0]!);
    }
  }, [allowedKinds, targetKind]);

  // 实时用引擎纯函数 migratePositions 预览迁移结果
  const migrationPreview = useMemo(() => {
    const placed = doc.locations.filter((loc) => loc.placement?.mapId === currentMap.id);
    const items = placed.map((loc) => ({ refId: loc.id, pos: loc.placement!.pos }));
    const results = migratePositions(currentMap.kind, targetKind, items, {
      aspectMode,
      ...(currentMap.frame.kind === "2d" ? { fromAspect: currentMap.frame.aspect, toAspect: currentMap.frame.aspect } : {}),
    });
    const migratedCount = results.filter((r) => r.migrated).length;
    const trayCount = results.length - migratedCount;
    return { total: results.length, migratedCount, trayCount };
  }, [aspectMode, currentMap.frame, currentMap.id, currentMap.kind, doc.locations, targetKind]);

  const showAspectChoice = familyOfKind(currentMap.kind) === "2d" && familyOfKind(targetKind) === "2d";
  const targetEnabled = PHASE2_ENABLED_MAP_KINDS.has(targetKind) && allowedKinds.includes(targetKind);
  const canSubmit = targetEnabled && !submitting;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="flex w-full flex-col gap-0 overflow-y-auto p-0 sm:max-w-md"
        data-testid="rebuild-layer-drawer"
        onInteractOutside={(e) => e.preventDefault()}
      >
        <SheetHeader className="border-b border-border px-4 py-3">
          <SheetTitle className="flex items-center gap-2 text-base">
            <RefreshCw className="size-4 text-primary" />
            重建这一层 · {currentMap.name}
          </SheetTitle>
          <SheetDescription className="text-xs">
            当前图种为「{MAP_KIND_LABELS[currentMap.kind]}」。重建会生成新图并把旧图移入归档回收站，随时可一步撤销。
          </SheetDescription>
        </SheetHeader>

        <div className="flex-1 space-y-4 p-4 text-xs">
          {!isStack ? (
            <div className="space-y-1.5">
              <div className="font-medium text-foreground">目标尺度</div>
              <div className="grid grid-cols-3 gap-1.5">
                {SCALE_TIERS.map((tier) => (
                  <button
                    key={tier}
                    type="button"
                    onClick={() => setTargetScaleTier(tier)}
                    className={`rounded-md border px-2 py-1.5 text-left text-xs transition-colors ${
                      targetScaleTier === tier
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

          <div className="space-y-1.5">
            <div className="font-medium text-foreground">目标新图种</div>
            <div className="space-y-1.5">
              {allowedKinds.map((kind) => {
                const meta = MAP_KIND_META[kind];
                const enabled = meta.enabledInCurrentPhase;
                const selected = targetKind === kind;
                return (
                  <button
                    key={kind}
                    type="button"
                    disabled={!enabled}
                    onClick={() => enabled && setTargetKind(kind)}
                    data-testid={`rebuild-kind-${kind}`}
                    className={`flex w-full items-start justify-between gap-2 rounded-lg border p-2.5 text-left transition-colors ${
                      !enabled
                        ? "cursor-not-allowed border-dashed border-border bg-muted/35 opacity-65"
                        : selected
                          ? "border-primary bg-primary/8"
                          : "border-border bg-card hover:border-primary/50"
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-1.5">
                        <span className="font-medium text-foreground">{meta.label}</span>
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
          </div>

          {showAspectChoice ? (
            <div className="space-y-1.5">
              <div className="font-medium text-foreground">2D 画幅适配方式</div>
              <div className="grid grid-cols-2 gap-1.5">
                {(
                  [
                    ["fit", "等比放入（fit）", "保持原始比例居中缩放"],
                    ["crop", "直接裁切（crop）", "归一化 u/v 原样直通"],
                  ] as const
                ).map(([modeKey, title, desc]) => (
                  <button
                    key={modeKey}
                    type="button"
                    onClick={() => setAspectMode(modeKey)}
                    className={`rounded-lg border p-2 text-left transition-colors ${
                      aspectMode === modeKey
                        ? "border-primary bg-primary/10"
                        : "border-border bg-card hover:bg-muted/50"
                    }`}
                  >
                    <div className="font-medium text-foreground">{title}</div>
                    <div className="text-2xs text-muted-foreground">{desc}</div>
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {/* 实时迁移预览 */}
          <div
            className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3"
            data-testid="rebuild-migration-preview"
          >
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <span>{MAP_KIND_LABELS[currentMap.kind]}</span>
              <ArrowRight className="size-3.5 text-muted-foreground" />
              <span className="text-primary">{MAP_KIND_LABELS[targetKind]}</span>
            </div>
            <p className="text-xs text-muted-foreground tabular-nums">
              本图现有 {migrationPreview.total} 个落点：将自动迁移{" "}
              <strong className="text-foreground">{migrationPreview.migratedCount}</strong> 个地点，{" "}
              <strong className="text-foreground">{migrationPreview.trayCount}</strong> 个进入待放置托盘（名称与连线全部保留）。
            </p>
          </div>

          {errorMessage ? (
            <p className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
              {errorMessage}
            </p>
          ) : null}

          {/* 归档回收站：一步撤销归档 */}
          <div className="space-y-2 border-t border-border pt-3">
            <div className="flex items-center justify-between">
              <span className="font-medium text-foreground">
                归档回收站（<span className="tabular-nums">{doc.archivedMaps.length}</span>）
              </span>
              <span className="text-2xs text-muted-foreground">重建或删除的旧图均可一步恢复</span>
            </div>
            {doc.archivedMaps.length === 0 ? (
              <p className="rounded-md border border-dashed border-border p-2.5 text-2xs text-muted-foreground">
                暂无已归档的旧图。
              </p>
            ) : (
              <ul className="space-y-1.5">
                {doc.archivedMaps.map((archived) => (
                  <li
                    key={archived.id}
                    data-testid={`archived-map-${archived.id}`}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-foreground">{archived.name}</div>
                      <div className="text-2xs text-muted-foreground">
                        {MAP_KIND_LABELS[archived.kind]} ·{" "}
                        {archived.archiveMeta?.reason === "rebuild" ? "重建归档" : "删除归档"}
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={submitting}
                      onClick={() => void onRestoreArchived(archived.id)}
                      className="h-7 shrink-0 gap-1 text-2xs"
                      data-testid={`restore-archived-${archived.id}`}
                    >
                      <ArchiveRestore className="size-3" />
                      撤销归档
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        <SheetFooter className="flex-row items-center justify-end gap-2 border-t border-border px-4 py-3">
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!canSubmit}
            onClick={() => void onRebuild({
              mapId: currentMap.id,
              kind: targetKind,
              scaleTier: targetScaleTier,
              aspectMode,
            })}
            data-testid="rebuild-confirm-btn"
          >
            {submitting ? "正在重建…" : "确认重建这一层"}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
