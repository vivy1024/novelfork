/**
 * 右侧检查器 · 地图设置、版本、空间体检与历史快照标签页。
 *
 * 包含「重建这一层」入口与「删除当前地图」就地确认（严禁 window.confirm）。
 */

import { useState } from "react";
import {
  AlertTriangle,
  History,
  Layers,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  formatHistoryStamp,
  MAP_KIND_LABELS,
  SCALE_TIER_LABELS,
  type MapNode,
  type SpatialContinuityReport,
  type WorldAtlasDocument,
  type WorldMapHistoryEntry,
} from "./world-map-client-types";

const ISSUE_KIND_LABEL: Readonly<Record<string, string>> = {
  "unreachable-travel": "路径不可达",
  "impossible-travel-speed": "瞬移时间矛盾",
  "hostile-territory-entry": "进入敌对控制区",
  "spatial-voyage-mismatch": "航程时间不匹配",
};

export interface MapSettingsInspectorTabProps {
  readonly doc: WorldAtlasDocument;
  readonly currentMap: MapNode;
  readonly onUpdateCurrentMap: (patch: Partial<MapNode>) => void;
  readonly onOpenRebuildDrawer: () => void;
  readonly onOpenVersionsDrawer: () => void;
  readonly onDeleteCurrentMap: () => Promise<void> | void;
  readonly deletingMap?: boolean;
  readonly onRunContinuityCheck: () => Promise<void>;
  readonly continuityReport: SpatialContinuityReport | null;
  readonly continuityLoading?: boolean;
  readonly historyEntries: readonly WorldMapHistoryEntry[];
  readonly historyLoading?: boolean;
  readonly onLoadHistory: () => Promise<void>;
  readonly onRestoreHistory: (historyId: string) => Promise<void>;
}

export function MapSettingsInspectorTab({
  doc,
  currentMap,
  onUpdateCurrentMap,
  onOpenRebuildDrawer,
  onOpenVersionsDrawer,
  onDeleteCurrentMap,
  deletingMap = false,
  onRunContinuityCheck,
  continuityReport,
  continuityLoading = false,
  historyEntries,
  historyLoading = false,
  onLoadHistory,
  onRestoreHistory,
}: MapSettingsInspectorTabProps) {
  const [confirmDeleteMap, setConfirmDeleteMap] = useState(false);
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);
  const isRootMap = currentMap.id === doc.rootMapId;

  return (
    <div className="space-y-3" data-testid="inspector-settings-pane">
      {/* 当前图绑定元数据 */}
      <div className="space-y-2 rounded-lg border border-border bg-card p-3">
        <div className="flex items-center justify-between">
          <span className="font-medium text-foreground">当前图层设置</span>
          <Badge variant="outline" className="text-2xs">
            {SCALE_TIER_LABELS[currentMap.scaleTier]}
          </Badge>
        </div>
        <div className="text-2xs text-muted-foreground">
          图种：<strong className="text-foreground">{MAP_KIND_LABELS[currentMap.kind]}</strong>（建图时锁定，不提供画风/模式开关）
        </div>

        <label className="block space-y-1">
          <span className="text-2xs text-muted-foreground">地图名称</span>
          <Input
            aria-label="当前地图名称"
            value={currentMap.name}
            onChange={(e) => onUpdateCurrentMap({ name: e.currentTarget.value })}
            className="h-8 text-xs"
          />
        </label>

        {currentMap.frame.kind === "2d" ? (
          <div className="space-y-2 border-t border-border pt-2">
            <div className="text-2xs text-muted-foreground">实际地理跨度（km，设置后显示比例尺）</div>
            <div className="grid grid-cols-2 gap-2">
              <Input
                aria-label="地理宽度（km）"
                type="number"
                min={0.1}
                step="any"
                placeholder="宽 km"
                value={currentMap.frame.extentKm?.w ?? ""}
                onChange={(e) => {
                  const frame2d = currentMap.frame as Extract<MapNode["frame"], { kind: "2d" }>;
                  const w = Number.parseFloat(e.currentTarget.value);
                  if (Number.isFinite(w) && w > 0) {
                    const h = frame2d.extentKm?.h ?? Math.max(0.1, Math.round((w / frame2d.aspect) * 10) / 10);
                    onUpdateCurrentMap({ frame: { ...frame2d, extentKm: { w, h } } });
                  } else {
                    const { extentKm: _omit, ...rest } = frame2d;
                    onUpdateCurrentMap({ frame: rest });
                  }
                }}
                className="h-8 text-xs tabular-nums"
              />
              <Input
                aria-label="地理高度（km）"
                type="number"
                min={0.1}
                step="any"
                placeholder="高 km"
                value={currentMap.frame.extentKm?.h ?? ""}
                onChange={(e) => {
                  const frame2d = currentMap.frame as Extract<MapNode["frame"], { kind: "2d" }>;
                  const h = Number.parseFloat(e.currentTarget.value);
                  if (Number.isFinite(h) && h > 0) {
                    const w = frame2d.extentKm?.w ?? Math.max(0.1, Math.round(h * frame2d.aspect * 10) / 10);
                    onUpdateCurrentMap({ frame: { ...frame2d, extentKm: { w, h } } });
                  }
                }}
                className="h-8 text-xs tabular-nums"
              />
            </div>
          </div>
        ) : null}

        {/* 图层操作：版本 / 重建这一层 / 删除地图（就地确认） */}
        <div className="space-y-1.5 border-t border-border pt-2">
          {currentMap.kind === "picture-2d" ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 w-full justify-start gap-1.5 text-xs"
              onClick={onOpenVersionsDrawer}
            >
              <Layers className="size-3.5" />
              底图版本与地名核验（{currentMap.versions.length}）
            </Button>
          ) : null}

          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 w-full justify-start gap-1.5 text-xs"
            onClick={onOpenRebuildDrawer}
            data-testid="inspector-rebuild-layer-btn"
          >
            <RefreshCw className="size-3.5" />
            重建这一层（换图种 / 撤销归档）
          </Button>

          {!isRootMap ? (
            confirmDeleteMap ? (
              <div
                className="space-y-1.5 rounded-md border border-destructive/40 bg-destructive/10 p-2"
                data-testid="delete-map-inline-confirm"
              >
                <p className="text-2xs text-destructive">
                  删除「{currentMap.name}」后，其子图将提级到上级地图，本图地点进入待放置托盘；旧图会留在归档回收站，可随时撤销。
                </p>
                <div className="flex items-center justify-end gap-1.5">
                  <Button type="button" size="xs" variant="ghost" className="min-h-8" onClick={() => setConfirmDeleteMap(false)}>
                    取消
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive"
                    className="min-h-8"
                    disabled={deletingMap}
                    onClick={() => {
                      setConfirmDeleteMap(false);
                      void onDeleteCurrentMap();
                    }}
                    data-testid="delete-map-confirm-btn"
                  >
                    {deletingMap ? "删除中…" : "确认删除此图"}
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 w-full justify-start gap-1.5 text-xs text-destructive hover:bg-destructive/10"
                onClick={() => setConfirmDeleteMap(true)}
                data-testid="inspector-delete-map-btn"
              >
                <Trash2 className="size-3.5" />
                删除当前地图
              </Button>
            )
          ) : (
            <p className="text-2xs text-muted-foreground">
              根图不可删除；如需在其上方扩展更高尺度，请在左侧目录树点「在顶层上方补一层」。
            </p>
          )}
        </div>
      </div>

      {/* 空间连续性体检 */}
      <div className="space-y-2 rounded-lg border border-border bg-card p-3">
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-1.5 font-medium text-foreground">
            <ShieldCheck className="size-3.5 text-primary" />
            空间连续性体检
          </span>
          <Button type="button" size="xs" variant="outline" className="min-h-8" disabled={continuityLoading} onClick={() => void onRunContinuityCheck()}>
            {continuityLoading ? "检查中…" : "开始体检"}
          </Button>
        </div>
        {continuityReport ? (
          <div className="space-y-1.5" data-testid="continuity-result">
            {continuityReport.issues.length === 0 ? (
              <p className="text-2xs text-success">未发现空间瞬移、不可达或敌对闯入矛盾。</p>
            ) : (
              continuityReport.issues.map((issue, idx) => (
                <div
                  key={`${issue.characterName}-${issue.fromChapter}-${idx}`}
                  data-testid="continuity-issue"
                  className="rounded-md border border-warning/40 bg-warning/10 p-2 text-2xs"
                >
                  <div className="flex items-center gap-1 font-medium text-foreground">
                    <AlertTriangle className="size-3 text-warning" />
                    <span>{ISSUE_KIND_LABEL[issue.kind] ?? issue.kind}</span>
                    <span className="text-muted-foreground tabular-nums">
                      第 {issue.fromChapter}→{issue.toChapter} 章
                    </span>
                  </div>
                  <p className="mt-0.5 text-muted-foreground">{issue.detail}</p>
                </div>
              ))
            )}
          </div>
        ) : null}
      </div>

      {/* 历史快照恢复 */}
      <div className="space-y-2 rounded-lg border border-border bg-card p-3">
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-1.5 font-medium text-foreground">
            <History className="size-3.5 text-primary" />
            历史快照
          </span>
          <Button type="button" size="xs" variant="ghost" className="min-h-8" disabled={historyLoading} onClick={() => void onLoadHistory()}>
            {historyLoading ? "加载中…" : "刷新"}
          </Button>
        </div>
        <p className="text-2xs text-muted-foreground">恢复完整地图快照会一并恢复当时的底图、点位等地图状态。</p>
        {historyEntries.length === 0 ? (
          <p className="text-2xs text-muted-foreground">暂无保存快照。</p>
        ) : (
          <ul className="space-y-1.5">
            {historyEntries.map((item) => (
              <li
                key={item.id}
                data-testid={`map-history-row-${item.id}`}
                className="space-y-1 rounded-md border border-border px-2 py-1.5 text-2xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground tabular-nums">
                    {formatHistoryStamp(item.savedAt)}
                  </span>
                  {confirmRestoreId === item.id ? (
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant="destructive"
                        className="min-h-8 px-2 text-2xs"
                        onClick={() => {
                          setConfirmRestoreId(null);
                          void onRestoreHistory(item.id);
                        }}
                      >
                        确认恢复
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="min-h-8 px-2 text-2xs"
                        onClick={() => setConfirmRestoreId(null)}
                      >
                        取消
                      </Button>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="min-h-8 gap-1 px-2 text-2xs"
                      onClick={() => setConfirmRestoreId(item.id)}
                    >
                      <RotateCcw className="size-3" />
                      恢复此版
                    </Button>
                  )}
                </div>
                <div className="text-muted-foreground tabular-nums">
                  {item.locationCount} 地点 · {item.edgeCount} 路线 · {item.factionCount} 势力
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
