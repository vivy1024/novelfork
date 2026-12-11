/**
 * 右侧可折叠检查器面板（返工计划 §4.0）。
 *
 * 组合四个标签页：地点详情 / 路线与寻路 / 舞台卡（`StageInspectorTab`）/ 地图设置与历史（`MapSettingsInspectorTab`）。
 */

import { useEffect, useMemo, useState } from "react";
import {
  BookOpen,
  Bookmark,
  Check,
  ExternalLink,
  FolderOpen,
  Inbox,
  MapPin,
  PanelRightClose,
  Plus,
  Route,
  Settings2,
  Trash2,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { fetchJson } from "@/hooks/use-api";
import { MapSettingsInspectorTab } from "./MapSettingsInspectorTab";
import { StageInspectorTab } from "./StageInspectorTab";
import type { AtlasSelection } from "./views/Plane2DView";
import {
  formatDistanceValue,
  formatDurationHours,
  LOCATION_KIND_META,
  TERRAIN_META,
  type MapNode,
  type ShortestPathResult,
  type SpatialContinuityReport,
  type WorldAtlasDocument,
  type WorldLocationKind,
  type WorldLocationNode,
  type WorldMapHistoryEntry,
  type WorldRouteTerrain,
} from "./world-map-client-types";

export type InspectorTabKey = "location" | "route" | "stage" | "settings";

export interface WorldAtlasInspectorProps {
  readonly bookId?: string;
  readonly asOfChapter?: number | null;
  readonly onOpenChapter?: (chapterNumber: number, quote?: string) => void;
  readonly doc: WorldAtlasDocument;
  readonly currentMap: MapNode;
  readonly activeTab: InspectorTabKey;
  readonly onTabChange: (tab: InspectorTabKey) => void;
  readonly selection: AtlasSelection;
  readonly onSelectionChange: (next: AtlasSelection) => void;
  readonly onUpdateDocument: (updater: (prev: WorldAtlasDocument) => WorldAtlasDocument) => void;
  readonly onAddLocationAtCenter: (name: string, kind: WorldLocationKind) => void;
  readonly onMoveLocationToTray: (locationId: string) => void;
  readonly onDeleteEdge: (edgeId: string) => void;
  readonly onSelectMap: (mapId: string) => void;
  readonly onDrillIntoMap: (mapId: string) => void;
  readonly onOpenCreateChildForLocation: (locationId: string) => void;
  readonly onOpenRebuildDrawer: () => void;
  readonly onOpenVersionsDrawer: () => void;
  readonly onDeleteCurrentMap: () => Promise<void> | void;
  readonly deletingMap?: boolean;
  readonly onOpenEntry?: (entryId: string, title: string) => void;
  readonly onRunRouteQuery: (fromId: string, toId: string) => Promise<void>;
  readonly routeQueryResult: ShortestPathResult | null;
  readonly routeQueryLoading?: boolean;
  readonly onRunContinuityCheck: () => Promise<void>;
  readonly continuityReport: SpatialContinuityReport | null;
  readonly continuityLoading?: boolean;
  readonly historyEntries: readonly WorldMapHistoryEntry[];
  readonly historyLoading?: boolean;
  readonly onLoadHistory: () => Promise<void>;
  readonly onRestoreHistory: (historyId: string) => Promise<void>;
  readonly onCollapse?: () => void;
}

export function WorldAtlasInspector({
  bookId,
  asOfChapter,
  onOpenChapter,
  doc,
  currentMap,
  activeTab,
  onTabChange,
  selection,
  onSelectionChange,
  onUpdateDocument,
  onAddLocationAtCenter,
  onMoveLocationToTray,
  onDeleteEdge,
  onSelectMap,
  onDrillIntoMap,
  onOpenCreateChildForLocation,
  onOpenRebuildDrawer,
  onOpenVersionsDrawer,
  onDeleteCurrentMap,
  deletingMap = false,
  onOpenEntry,
  onRunRouteQuery,
  routeQueryResult,
  routeQueryLoading = false,
  onRunContinuityCheck,
  continuityReport,
  continuityLoading = false,
  historyEntries,
  historyLoading = false,
  onLoadHistory,
  onRestoreHistory,
  onCollapse,
}: WorldAtlasInspectorProps) {
  const [newLocName, setNewLocName] = useState("");
  const [newLocKind, setNewLocKind] = useState<WorldLocationKind>("city");
  const [confirmDeleteLocId, setConfirmDeleteLocId] = useState<string | null>(null);
  const [confirmDeleteEdgeId, setConfirmDeleteEdgeId] = useState<string | null>(null);
  const [routeFromId, setRouteFromId] = useState("");
  const [routeToId, setRouteToId] = useState("");

  const mapLocations = useMemo(
    () => doc.locations.filter((loc) => loc.placement?.mapId === currentMap.id),
    [currentMap.id, doc.locations],
  );
  const selectedLocation = selection?.kind === "location"
    ? doc.locations.find((loc) => loc.id === selection.id)
    : undefined;
  const selectedEdge = selection?.kind === "edge"
    ? doc.edges.find((edge) => edge.id === selection.id)
    : undefined;

  const childMapForSelectedLocation = useMemo(() => {
    if (!selectedLocation) return undefined;
    return doc.maps.find(
      (m) => m.parentMapId === currentMap.id && m.representsLocationId === selectedLocation.id,
    );
  }, [currentMap.id, doc.maps, selectedLocation]);

  const updateLocation = (locId: string, patch: Partial<WorldLocationNode>) => {
    onUpdateDocument((prev) => ({
      ...prev,
      locations: prev.locations.map((loc) => (loc.id === locId ? { ...loc, ...patch } : loc)),
    }));
  };

  const deleteLocation = (locId: string) => {
    onUpdateDocument((prev) => ({
      ...prev,
      locations: prev.locations.filter((loc) => loc.id !== locId),
      edges: prev.edges.filter((edge) => edge.fromLocationId !== locId && edge.toLocationId !== locId),
      characterPins: prev.characterPins.filter((pin) => pin.locationId !== locId),
      maps: prev.maps.map((m) => (m.representsLocationId === locId ? { ...m, representsLocationId: undefined } : m)),
    }));
    setConfirmDeleteLocId(null);
    onSelectionChange(null);
  };

  const updateCurrentMap = (patch: Partial<MapNode>) => {
    onUpdateDocument((prev) => ({
      ...prev,
      maps: prev.maps.map((m) => (m.id === currentMap.id ? { ...m, ...patch } : m)),
    }));
  };

  const tabButton = (key: InspectorTabKey, label: string, icon: React.ReactNode) => (
    <button
      key={key}
      type="button"
      role="tab"
      aria-selected={activeTab === key}
      onClick={() => {
        onTabChange(key);
        if (key === "settings" && historyEntries.length === 0) {
          void onLoadHistory();
        }
      }}
      data-testid={`inspector-tab-${key}`}
      className={`flex h-8 flex-1 items-center justify-center gap-1 border-b-2 text-2xs transition-colors ${
        activeTab === key
          ? "border-primary font-medium text-foreground"
          : "border-transparent text-muted-foreground hover:text-foreground"
      }`}
    >
      {icon}
      <span>{label}</span>
    </button>
  );

  return (
    <aside
      className="flex h-full w-[264px] shrink-0 flex-col border-l border-border bg-card/75"
      aria-label="地图检查器"
      data-testid="world-atlas-inspector"
    >
      <div className="flex items-center justify-between border-b border-border px-2 pt-1">
        <div role="tablist" className="flex flex-1 items-center">
          {tabButton("location", "地点", <MapPin className="size-3" />)}
          {tabButton("route", "路线", <Route className="size-3" />)}
          {tabButton("stage", "舞台", <Bookmark className="size-3" />)}
          {tabButton("settings", "设置", <Settings2 className="size-3" />)}
        </div>
        {onCollapse ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={onCollapse}
            aria-label="收起检查器"
            title="收起检查器"
            className="ml-1"
          >
            <PanelRightClose className="size-3.5" />
          </Button>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3 text-xs">
        {activeTab === "location" ? (
          <div className="space-y-3" data-testid="inspector-location-pane">
            <div className="space-y-1.5 rounded-lg border border-border bg-muted/25 p-2.5">
              <div className="text-2xs font-medium text-foreground">在本图新建地点</div>
              <div className="flex items-center gap-1.5">
                <Input
                  aria-label="新地点名称"
                  value={newLocName}
                  onChange={(e) => setNewLocName(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && newLocName.trim()) {
                      onAddLocationAtCenter(newLocName.trim(), newLocKind);
                      setNewLocName("");
                    }
                  }}
                  placeholder="输入地点名…"
                  className="h-8 flex-1 text-xs"
                />
                <select
                  aria-label="新地点类型"
                  value={newLocKind}
                  onChange={(e) => setNewLocKind(e.currentTarget.value as WorldLocationKind)}
                  className="h-8 rounded-md border border-input bg-background px-1.5 text-2xs"
                >
                  {(Object.keys(LOCATION_KIND_META) as WorldLocationKind[]).map((k) => (
                    <option key={k} value={k}>{LOCATION_KIND_META[k].label}</option>
                  ))}
                </select>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 shrink-0 px-2 text-xs"
                  disabled={!newLocName.trim()}
                  onClick={() => {
                    onAddLocationAtCenter(newLocName.trim(), newLocKind);
                    setNewLocName("");
                  }}
                  data-testid="inspector-add-location-btn"
                >
                  <Plus className="size-3.5" />
                  添加
                </Button>
              </div>
            </div>

            {selectedLocation ? (
              <div className="space-y-2.5 rounded-lg border border-border bg-card p-3" data-testid="inspector-location-detail">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">地点详情</span>
                  <div className="flex items-center gap-1">
                    {selectedLocation.provenance?.status === "needs-review" ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className="h-7 gap-1 text-2xs"
                        onClick={() => updateLocation(selectedLocation.id, {
                          provenance: { ...selectedLocation.provenance!, status: "confirmed" },
                        })}
                      >
                        <Check className="size-3" />
                        确认地点
                      </Button>
                    ) : null}
                    {selectedLocation.jingweiEntryId && onOpenEntry ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className="h-7 gap-1 text-2xs"
                        onClick={() => onOpenEntry(selectedLocation.jingweiEntryId!, selectedLocation.name)}
                      >
                        <ExternalLink className="size-3" />
                        打开设定详情
                      </Button>
                    ) : null}
                  </div>
                </div>

                <label className="block space-y-1">
                  <span className="text-2xs text-muted-foreground">名称</span>
                  <Input
                    aria-label="地点名称"
                    value={selectedLocation.name}
                    onChange={(e) => updateLocation(selectedLocation.id, { name: e.currentTarget.value })}
                    className="h-8 text-xs"
                  />
                </label>

                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <span className="text-2xs text-muted-foreground">类型</span>
                    <select
                      aria-label="地点类型"
                      value={selectedLocation.kind}
                      onChange={(e) => updateLocation(selectedLocation.id, { kind: e.currentTarget.value as WorldLocationKind })}
                      className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
                    >
                      {(Object.keys(LOCATION_KIND_META) as WorldLocationKind[]).map((k) => (
                        <option key={k} value={k}>{LOCATION_KIND_META[k].label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-2xs text-muted-foreground">归属势力</span>
                    <select
                      aria-label="归属势力"
                      value={selectedLocation.factionId ?? ""}
                      onChange={(e) => updateLocation(selectedLocation.id, { factionId: e.currentTarget.value || undefined })}
                      className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
                    >
                      <option value="">无归属</option>
                      {doc.factions.map((f) => (
                        <option key={f.id} value={f.id}>{f.name}</option>
                      ))}
                    </select>
                  </label>
                </div>

                <label className="flex items-center gap-2 text-2xs text-foreground">
                  <input
                    type="checkbox"
                    checked={Boolean(selectedLocation.isVehicle)}
                    onChange={(e) => updateLocation(selectedLocation.id, { isVehicle: e.currentTarget.checked || undefined })}
                  />
                  移动载具地点（飞船 / 母舰 / 移动城市）
                </label>

                <label className="block space-y-1">
                  <span className="text-2xs text-muted-foreground">简介</span>
                  <Textarea
                    aria-label="地点简介"
                    rows={2}
                    value={selectedLocation.summary ?? ""}
                    onChange={(e) => updateLocation(selectedLocation.id, { summary: e.currentTarget.value || undefined })}
                    placeholder="地理特征、剧情定位或风物…"
                    className="text-xs"
                  />
                </label>

                <div className="flex flex-wrap items-center gap-1.5 border-t border-border pt-2">
                  {childMapForSelectedLocation ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="h-7 gap-1 text-2xs"
                      onClick={() => onDrillIntoMap(childMapForSelectedLocation.id)}
                      data-testid="inspector-drill-submap-btn"
                    >
                      <FolderOpen className="size-3" />
                      进入子图：{childMapForSelectedLocation.name}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="h-7 gap-1 text-2xs"
                      onClick={() => onOpenCreateChildForLocation(selectedLocation.id)}
                    >
                      <Plus className="size-3" />
                      为此地点建子图
                    </Button>
                  )}

                  {selectedLocation.placement ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="h-7 gap-1 text-2xs text-muted-foreground"
                      onClick={() => onMoveLocationToTray(selectedLocation.id)}
                      data-testid="inspector-move-to-tray-btn"
                    >
                      <Inbox className="size-3" />
                      移回托盘
                    </Button>
                  ) : null}

                  {confirmDeleteLocId === selectedLocation.id ? (
                    <div className="ml-auto flex items-center gap-1">
                      <Button type="button" size="xs" variant="destructive" className="h-7 px-2 text-2xs" onClick={() => deleteLocation(selectedLocation.id)}>
                        确认删除
                      </Button>
                      <Button type="button" size="xs" variant="ghost" className="h-7 px-1.5 text-2xs" onClick={() => setConfirmDeleteLocId(null)}>
                        取消
                      </Button>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="ml-auto h-7 gap-1 text-2xs text-destructive hover:bg-destructive/10"
                      onClick={() => setConfirmDeleteLocId(selectedLocation.id)}
                    >
                      <Trash2 className="size-3" />
                      删除地点
                    </Button>
                  )}
                </div>

                {bookId ? (
                  <LocationMemoryTimelineSection
                    bookId={bookId}
                    locationId={selectedLocation.id}
                    asOfChapter={asOfChapter}
                    onOpenChapter={onOpenChapter}
                  />
                ) : null}
              </div>
            ) : (
              <div className="space-y-1.5">
                <div className="text-2xs font-medium text-muted-foreground">
                  本图已落位地点（<span className="tabular-nums">{mapLocations.length}</span>）
                </div>
                {mapLocations.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border p-3 text-2xs text-muted-foreground">
                    当前地图还没有已落位的地点。可从右下角待放置托盘拖入，或用工具栏「地点 (L)」点击画布新增。
                  </p>
                ) : (
                  <ul className="space-y-1">
                    {mapLocations.map((loc) => (
                      <li key={loc.id}>
                        <button
                          type="button"
                          onClick={() => onSelectionChange({ kind: "location", id: loc.id })}
                          className="flex w-full items-center justify-between rounded-md border border-border bg-card px-2.5 py-1.5 text-left text-xs hover:border-primary/50"
                        >
                          <span className="truncate font-medium text-foreground">{loc.name}</span>
                          <span className="text-2xs text-muted-foreground">{LOCATION_KIND_META[loc.kind]?.label ?? loc.kind}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        ) : null}

        {activeTab === "route" ? (
          <div className="space-y-3" data-testid="inspector-route-pane">
            {selectedEdge ? (
              <div className="space-y-2.5 rounded-lg border border-border bg-card p-3" data-testid="inspector-edge-detail">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-foreground">路线属性</span>
                  {confirmDeleteEdgeId === selectedEdge.id ? (
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant="destructive"
                        className="h-7 px-2 text-2xs"
                        onClick={() => {
                          onDeleteEdge(selectedEdge.id);
                          setConfirmDeleteEdgeId(null);
                          onSelectionChange(null);
                        }}
                      >
                        确认删除
                      </Button>
                      <Button type="button" size="xs" variant="ghost" className="h-7 px-1.5 text-2xs" onClick={() => setConfirmDeleteEdgeId(null)}>
                        取消
                      </Button>
                    </div>
                  ) : (
                    <Button type="button" size="xs" variant="ghost" className="h-7 gap-1 text-2xs text-destructive" onClick={() => setConfirmDeleteEdgeId(selectedEdge.id)}>
                      <Trash2 className="size-3" />
                      删除路线
                    </Button>
                  )}
                </div>

                <label className="block space-y-1">
                  <span className="text-2xs text-muted-foreground">路线名称（可选）</span>
                  <Input
                    value={selectedEdge.label ?? ""}
                    onChange={(e) => onUpdateDocument((prev) => ({
                      ...prev,
                      edges: prev.edges.map((ed) => (ed.id === selectedEdge.id ? { ...ed, label: e.currentTarget.value || undefined } : ed)),
                    }))}
                    placeholder="例如：官道 / 终南三号井梯"
                    className="h-8 text-xs"
                  />
                </label>

                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <span className="text-2xs text-muted-foreground">距离（{selectedEdge.distanceUnit ?? doc.scale.unit}）</span>
                    <Input
                      type="number"
                      min={0.1}
                      step="any"
                      value={selectedEdge.distance}
                      onChange={(e) => {
                        const val = Number.parseFloat(e.currentTarget.value);
                        if (Number.isFinite(val) && val > 0) {
                          onUpdateDocument((prev) => ({
                            ...prev,
                            edges: prev.edges.map((ed) => (ed.id === selectedEdge.id ? { ...ed, distance: val } : ed)),
                          }));
                        }
                      }}
                      className="h-8 text-xs tabular-nums"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-2xs text-muted-foreground">地形 / 通道类型</span>
                    <select
                      value={selectedEdge.terrain}
                      onChange={(e) => onUpdateDocument((prev) => ({
                        ...prev,
                        edges: prev.edges.map((ed) => (ed.id === selectedEdge.id ? { ...ed, terrain: e.currentTarget.value as WorldRouteTerrain } : ed)),
                      }))}
                      className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
                    >
                      {(Object.keys(TERRAIN_META) as WorldRouteTerrain[]).map((t) => (
                        <option key={t} value={t}>{TERRAIN_META[t].label}</option>
                      ))}
                    </select>
                  </label>
                </div>

                <label className="flex items-center gap-2 text-2xs text-foreground">
                  <input
                    type="checkbox"
                    checked={selectedEdge.bidirectional}
                    onChange={(e) => onUpdateDocument((prev) => ({
                      ...prev,
                      edges: prev.edges.map((ed) => (ed.id === selectedEdge.id ? { ...ed, bidirectional: e.currentTarget.checked } : ed)),
                    }))}
                  />
                  双向通行
                </label>
              </div>
            ) : null}

            <div className="space-y-2 rounded-lg border border-border bg-muted/25 p-2.5">
              <div className="font-medium text-foreground">两地寻路测距</div>
              <div className="grid grid-cols-2 gap-1.5">
                <select aria-label="起点" value={routeFromId} onChange={(e) => setRouteFromId(e.currentTarget.value)} className="h-8 rounded-md border border-input bg-background px-2 text-xs">
                  <option value="">选择起点</option>
                  {doc.locations.map((loc) => <option key={loc.id} value={loc.id}>{loc.name}</option>)}
                </select>
                <select aria-label="终点" value={routeToId} onChange={(e) => setRouteToId(e.currentTarget.value)} className="h-8 rounded-md border border-input bg-background px-2 text-xs">
                  <option value="">选择终点</option>
                  {doc.locations.map((loc) => <option key={loc.id} value={loc.id}>{loc.name}</option>)}
                </select>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 w-full text-xs"
                disabled={!routeFromId || !routeToId || routeFromId === routeToId || routeQueryLoading}
                onClick={() => void onRunRouteQuery(routeFromId, routeToId)}
              >
                {routeQueryLoading ? "测算中…" : "测算路线"}
              </Button>
              {routeQueryResult ? (
                <div className="space-y-1 rounded-md border border-border bg-card p-2 text-2xs tabular-nums" data-testid="route-query-result">
                  {routeQueryResult.reachable ? (
                    <>
                      <div data-testid="route-total-distance">
                        总里程：<strong>{formatDistanceValue(routeQueryResult.totalDistance, doc.scale.unit)}</strong>
                      </div>
                      <div data-testid="route-total-duration">
                        预计耗时：<strong>{routeQueryResult.formattedDuration || formatDurationHours(routeQueryResult.totalHours)}</strong>
                      </div>
                      <div className="text-muted-foreground">
                        路线：{routeQueryResult.path.map((p) => p.name).join(" → ")}
                      </div>
                    </>
                  ) : (
                    <div className="text-warning">两地之间暂无可达登记路线。</div>
                  )}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {activeTab === "stage" ? (
          <StageInspectorTab
            doc={doc}
            currentMap={currentMap}
            onUpdateDocument={onUpdateDocument}
            onSelectMap={onSelectMap}
          />
        ) : null}

        {activeTab === "settings" ? (
          <MapSettingsInspectorTab
            doc={doc}
            currentMap={currentMap}
            onUpdateCurrentMap={updateCurrentMap}
            onOpenRebuildDrawer={onOpenRebuildDrawer}
            onOpenVersionsDrawer={onOpenVersionsDrawer}
            onDeleteCurrentMap={onDeleteCurrentMap}
            deletingMap={deletingMap}
            onRunContinuityCheck={onRunContinuityCheck}
            continuityReport={continuityReport}
            continuityLoading={continuityLoading}
            historyEntries={historyEntries}
            historyLoading={historyLoading}
            onLoadHistory={onLoadHistory}
            onRestoreHistory={onRestoreHistory}
          />
        ) : null}
      </div>
    </aside>
  );
}

interface ClientLocationMemoryResponse {
  readonly ok?: boolean;
  readonly memory?: {
    readonly locationId: string;
    readonly locationName: string;
    readonly lastSeenChapter: number | null;
    readonly latestStateSummary: string | null;
    readonly openChanges: readonly string[];
    readonly chapters: ReadonlyArray<{
      readonly chapterNumber: number;
      readonly items: ReadonlyArray<{
        readonly id: string;
        readonly kind: "event" | "fact" | "pin";
        readonly summary: string;
        readonly status: string;
        readonly evidenceText?: string;
      }>;
    }>;
  } | null;
}

function LocationMemoryTimelineSection({
  bookId,
  locationId,
  asOfChapter,
  onOpenChapter,
}: {
  bookId: string;
  locationId: string;
  asOfChapter?: number | null;
  onOpenChapter?: (chapterNumber: number, quote?: string) => void;
}) {
  const [memory, setMemory] = useState<ClientLocationMemoryResponse["memory"]>(null);

  useEffect(() => {
    let cancelled = false;
    const qs = typeof asOfChapter === "number" && asOfChapter > 0 ? `?asOfChapter=${asOfChapter}` : "";
    void fetchJson<ClientLocationMemoryResponse>(
      `/api/books/${encodeURIComponent(bookId)}/world-map/locations/${encodeURIComponent(locationId)}/memory${qs}`,
    )
      .then((res) => {
        if (!cancelled) setMemory(res?.memory ?? null);
      })
      .catch(() => {
        if (!cancelled) setMemory(null);
      });
    return () => {
      cancelled = true;
    };
  }, [bookId, locationId, asOfChapter]);

  return (
    <div className="space-y-2 border-t border-border pt-2.5" data-testid="inspector-location-memory">
      <div className="flex items-center justify-between gap-2">
        <span className="text-2xs font-semibold text-foreground">按章记忆与原句回看</span>
        {memory?.lastSeenChapter ? (
          <span className="text-2xs tabular-nums text-muted-foreground">最近出场：第 {memory.lastSeenChapter} 章</span>
        ) : null}
      </div>

      {!memory || memory.chapters.length === 0 ? (
        <p className="text-2xs text-muted-foreground">暂无该地点的章后事实或出场记录。</p>
      ) : (
        <div className="max-h-48 space-y-2 overflow-y-auto pr-0.5">
          {memory.chapters.map((ch) => {
            const firstQuote = ch.items.find((item) => item.evidenceText)?.evidenceText;
            return (
              <div key={ch.chapterNumber} className="rounded-md border border-border/70 bg-background/70 p-2 space-y-1">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="text-2xs font-semibold tabular-nums text-primary">第 {ch.chapterNumber} 章</span>
                  {onOpenChapter ? (
                    <button
                      type="button"
                      onClick={() => onOpenChapter(ch.chapterNumber, firstQuote)}
                      data-testid={`location-jump-chapter-${ch.chapterNumber}`}
                      className="inline-flex items-center gap-0.5 text-2xs text-primary hover:underline"
                    >
                      <BookOpen className="size-3" />
                      <span>跳回本章</span>
                    </button>
                  ) : null}
                </div>
                {ch.items.map((item) => (
                  <div key={item.id} className="space-y-0.5 text-2xs">
                    <div className="text-foreground">
                      {item.summary}
                      {item.status === "pending" ? <span className="ml-1 text-warning">（待确认）</span> : null}
                    </div>
                    {item.evidenceText ? (
                      onOpenChapter ? (
                        <button
                          type="button"
                          onClick={() => onOpenChapter(ch.chapterNumber, item.evidenceText)}
                          data-testid={`location-jump-quote-${item.id}`}
                          className="block w-full border-l-2 border-primary/40 pl-1.5 text-left text-muted-foreground hover:border-primary hover:text-foreground"
                          title="点击跳回该章并定位到此原句"
                        >
                          「{item.evidenceText}」
                        </button>
                      ) : (
                        <blockquote className="border-l-2 border-primary/40 pl-1.5 text-muted-foreground">
                          「{item.evidenceText}」
                        </blockquote>
                      )
                    ) : null}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
