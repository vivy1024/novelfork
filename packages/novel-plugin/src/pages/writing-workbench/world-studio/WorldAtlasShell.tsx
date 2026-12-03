/**
 * 分层世界地图共用外壳（返工计划 §4.0 & §5）。
 *
 * 三栏架构：左侧地图目录树 + 中央（面包屑 / 叠层标签 / 2D 画布 / 底部章节视角栏）+ 右侧检查器，
 * 彻底移除旧四模式切换、画风切换、智能排图与在线瓦片入口。
 */

import { lazy, Suspense, useMemo } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  Eye,
  Layers,
  Loader2,
  PanelLeftOpen,
  PanelRightOpen,
  Plus,
  RefreshCw,
  Save,
  UserRound,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MapCreateWizard } from "./MapCreateWizard";
import { MAP_MOTION_CSS_VARS, MAP_MOTION_REDUCED_CSS_VARS } from "./map-motion";
import { PlacementTray } from "./PlacementTray";
import { RebuildLayerDrawer } from "./RebuildLayerDrawer";
import { useWorldAtlasController } from "./useWorldAtlasController";
import { Plane2DView } from "./views/Plane2DView";
import { TerrainView } from "./views/TerrainView";
import { WorldAtlasInspector } from "./WorldAtlasInspector";
import { WorldMapTree } from "./WorldMapTree";
import { WorldMapVersionsDrawer } from "./WorldMapVersionsDrawer";
import {
  MAP_KIND_LABELS,
  SCALE_TIER_LABELS,
  type Pos,
} from "./world-map-client-types";

const LazyPlanet3DView = lazy(() =>
  import("./space/Planet3DView").then((m) => ({ default: m.Planet3DView })),
);
const LazyStarMap3DView = lazy(() =>
  import("./space/StarMap3DView").then((m) => ({ default: m.StarMap3DView })),
);

export interface WorldAtlasShellProps {
  readonly bookId: string;
  readonly onOpenEntry?: (entryId: string, title: string) => void;
  readonly focusEntryId?: string | null;
  readonly className?: string;
}

export function WorldAtlasShell({
  bookId,
  onOpenEntry,
  focusEntryId,
  className,
}: WorldAtlasShellProps) {
  const ctrl = useWorldAtlasController(bookId, focusEntryId);
  const {
    motion,
    doc,
    currentMap,
    breadcrumbs,
    stackTabs,
    trayLocations,
    isPlane2D,
    projection,
    perspectiveMode,
    asOfChapter,
    history,
  } = ctrl;

  const highlightedEdgeIds = useMemo(() => {
    const ids = new Set<string>();
    const activeRoute = ctrl.measureState?.routeResult ?? ctrl.routeQueryResult;
    if (activeRoute?.reachable) {
      for (const leg of activeRoute.legs) {
        if (leg.edgeId) ids.add(leg.edgeId);
      }
    }
    return ids;
  }, [ctrl.measureState?.routeResult, ctrl.routeQueryResult]);

  const currentMapLayer = useMemo(
    () => ({ activeVersionId: currentMap.activeVersionId, versions: currentMap.versions }),
    [currentMap.activeVersionId, currentMap.versions],
  );

  const currentMapLocations = useMemo(
    () => doc.locations.filter((loc) => loc.placement?.mapId === currentMap.id),
    [currentMap.id, doc.locations],
  );

  const defaultCenterPosForCurrentMap = useMemo<Pos>(() => {
    if (currentMap.kind === "planet-3d") return { lat: 34.2, lon: 108.9 };
    if (currentMap.kind === "star-map-3d") return { x: 0, y: 0, z: 0 };
    return { u: 0.5, v: 0.5 };
  }, [currentMap.kind]);

  const totalSyncPending = ctrl.syncCandidates.locations.length + ctrl.syncCandidates.factions.length;
  const cssMotionVars = (motion.reduced ? MAP_MOTION_REDUCED_CSS_VARS : MAP_MOTION_CSS_VARS) as React.CSSProperties;

  if (ctrl.loading) {
    return (
      <div className={`flex h-full min-h-[360px] items-center justify-center gap-2 text-xs text-muted-foreground ${className ?? ""}`}>
        <Loader2 className="size-4 animate-spin" />
        正在加载分层世界地图…
      </div>
    );
  }

  if (ctrl.loadError) {
    return (
      <div className={`flex h-full min-h-[360px] flex-col items-center justify-center gap-3 p-6 text-xs ${className ?? ""}`}>
        <p className="text-destructive">{ctrl.loadError}</p>
        <Button type="button" variant="outline" size="sm" onClick={() => void ctrl.loadAtlas()}>
          重新加载
        </Button>
      </div>
    );
  }

  const placementTraySlot = (
    <PlacementTray
      trayLocations={trayLocations}
      currentMap={currentMap}
      canDropOnCurrentMap
      onPlaceAtCenter={(locId) => ctrl.placeLocationOnCurrentMap(locId, defaultCenterPosForCurrentMap)}
      onSelectLocation={(locId) => {
        ctrl.setSelection({ kind: "location", id: locId });
        ctrl.setInspectorTab("location");
        ctrl.setInspectorOpen(true);
      }}
    />
  );

  const handleSelectionChange = (next: typeof ctrl.selection) => {
    ctrl.setSelection(next);
    if (next?.kind === "location") ctrl.setInspectorTab("location");
    else if (next?.kind === "edge") ctrl.setInspectorTab("route");
  };

  return (
    <div
      className={`flex h-full min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-background text-foreground ${className ?? ""}`}
      style={cssMotionVars}
      data-testid="world-atlas-shell"
      data-active-map-id={currentMap.id}
    >
      {/* 顶栏：面包屑导航 + 经纬同步 + 保存 */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card/85 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {!ctrl.treeOpen ? (
            <Button type="button" variant="ghost" size="icon-xs" onClick={() => ctrl.setTreeOpen(true)} aria-label="展开地图目录" title="展开地图目录">
              <PanelLeftOpen className="size-3.5" />
            </Button>
          ) : null}

          {currentMap.parentMapId ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="h-7 gap-1 px-1.5 text-2xs text-muted-foreground hover:text-foreground"
              onClick={() => ctrl.navigateToMap(currentMap.parentMapId!, "back")}
              data-testid="breadcrumb-back-btn"
              title="返回上一层 (Backspace / Esc)"
            >
              <ArrowLeft className="size-3.5" />
              返回上层
            </Button>
          ) : null}

          <nav aria-label="地图层级面包屑" className="flex min-w-0 items-center gap-1 text-xs" data-testid="world-map-breadcrumbs">
            {breadcrumbs.map((node, index) => {
              const isCurrent = node.id === currentMap.id;
              return (
                <span key={node.id} className="flex items-center gap-1">
                  {index > 0 ? <ChevronRight className="size-3 shrink-0 text-muted-foreground" /> : null}
                  {isCurrent ? (
                    <span className="truncate font-semibold text-foreground" aria-current="page">
                      {node.name}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => ctrl.navigateToMap(node.id, "back")}
                      data-testid={`breadcrumb-item-${node.id}`}
                      className="truncate rounded px-1 py-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      {node.name}
                    </button>
                  )}
                </span>
              );
            })}
          </nav>

          <Badge variant="outline" className="hidden text-2xs sm:inline-flex">
            {SCALE_TIER_LABELS[currentMap.scaleTier]} · {MAP_KIND_LABELS[currentMap.kind]}
          </Badge>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="hidden text-2xs text-muted-foreground tabular-nums md:inline">
            {doc.locations.length} 地点 · {doc.edges.length} 路线 · {doc.factions.length} 势力
          </span>

          {ctrl.confirmSyncDirty ? (
            <div className="flex items-center gap-1 rounded-md border border-warning/40 bg-warning/10 px-2 py-0.5 text-2xs" data-testid="world-map-sync-confirm">
              <span className="text-foreground">有未保存改动，同步将覆盖本地草稿</span>
              <Button type="button" size="xs" variant="destructive" className="h-6 px-2 text-2xs" onClick={() => void ctrl.executeSyncJingwei()}>
                放弃未保存并同步
              </Button>
              <Button type="button" size="xs" variant="ghost" className="h-6 px-1.5 text-2xs" onClick={() => ctrl.setConfirmSyncDirty(false)}>
                取消
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={ctrl.syncing}
              className="h-7 gap-1 text-2xs"
              onClick={() => (ctrl.dirty ? ctrl.setConfirmSyncDirty(true) : void ctrl.executeSyncJingwei())}
            >
              <RefreshCw className={`size-3 ${ctrl.syncing ? "animate-spin" : ""}`} />
              {totalSyncPending > 0 ? `从经纬同步（${totalSyncPending}）` : "从经纬同步"}
            </Button>
          )}

          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={ctrl.saving}
            onClick={() => void ctrl.handleSave()}
            className={`h-7 gap-1 text-2xs ${ctrl.dirty ? "border-primary text-primary" : ""}`}
            data-testid="world-map-save-btn"
          >
            {ctrl.saving ? <Loader2 className="size-3 animate-spin" /> : <Save className="size-3" />}
            {ctrl.dirty ? "保存地图 *" : "保存地图"}
          </Button>

          {!ctrl.inspectorOpen ? (
            <Button type="button" variant="ghost" size="icon-xs" onClick={() => ctrl.setInspectorOpen(true)} aria-label="展开检查器" title="展开检查器">
              <PanelRightOpen className="size-3.5" />
            </Button>
          ) : null}
        </div>
      </header>

      {/* 叠层标签栏（仅同 parentMapId + 同 representsLocationId 存在多张叠层图时出现） */}
      {stackTabs.length > 1 ? (
        <div
          className="flex items-center gap-1.5 border-b border-border bg-muted/30 px-3 py-1.5"
          role="tablist"
          aria-label="同位置叠层切换"
          data-testid="world-map-stack-tabs"
        >
          <Layers className="size-3.5 shrink-0 text-muted-foreground" />
          {stackTabs.map((tabMap) => {
            const isActive = tabMap.id === currentMap.id;
            const projectedGroup = projection?.byMapId[tabMap.id];
            const isUnexploredInPov = perspectiveMode === "pov"
              && projectedGroup
              && projectedGroup.locations.length > 0
              && projectedGroup.locations.every(
                (loc) => (projection.disclosure.pov?.byLocation[loc.locationId]?.state ?? projection.disclosure.reader[loc.locationId]?.state) === "hidden",
              );
            const label = isUnexploredInPov ? "？？" : (tabMap.stack?.label ?? tabMap.name);
            return (
              <button
                key={tabMap.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => ctrl.navigateToMap(tabMap.id, "stack")}
                data-testid={`stack-tab-${tabMap.id}`}
                className={`h-7 rounded-md px-2.5 text-xs transition-colors ${
                  isActive
                    ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/35"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                {label}
              </button>
            );
          })}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="ml-auto h-7 gap-1 text-2xs text-muted-foreground"
            onClick={() => {
              ctrl.setWizardPreset({
                mode: "stack",
                parentMapId: currentMap.parentMapId ?? currentMap.id,
                representsLocationId: currentMap.representsLocationId,
              });
              ctrl.setWizardError(null);
              ctrl.setWizardOpen(true);
            }}
            data-testid="stack-add-btn"
          >
            <Plus className="size-3" />
            新增叠层
          </Button>
        </div>
      ) : null}

      {/* 状态提示 / 409 冲突重载栏 */}
      {(ctrl.notice || ctrl.conflictBanner) ? (
        <div
          className={`flex items-center justify-between gap-2 border-b px-3 py-1.5 text-2xs ${
            ctrl.conflictBanner || ctrl.notice?.tone === "error"
              ? "border-destructive/30 bg-destructive/10 text-destructive"
              : "border-primary/20 bg-primary/8 text-foreground"
          }`}
          role="status"
          data-testid="world-map-notice"
        >
          <span className="flex items-center gap-1.5">
            {(ctrl.conflictBanner || ctrl.notice?.tone === "error") ? <AlertTriangle className="size-3.5 shrink-0" /> : null}
            <span>{ctrl.notice?.text ?? "检测到版本冲突（409），请重新加载最新地图。"}</span>
          </span>
          {ctrl.conflictBanner ? (
            <Button type="button" size="xs" variant="outline" className="h-6 text-2xs" onClick={() => void ctrl.loadAtlas()}>
              重新加载最新地图
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* 主三栏区域 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {ctrl.treeOpen ? (
          <WorldMapTree
            doc={doc}
            activeMapId={currentMap.id}
            onSelectMap={(id) => ctrl.navigateToMap(id, "none")}
            onOpenCreateWizard={(preset) => {
              ctrl.setWizardPreset(preset ?? { mode: "child", parentMapId: currentMap.id });
              ctrl.setWizardError(null);
              ctrl.setWizardOpen(true);
            }}
            onCollapse={() => ctrl.setTreeOpen(false)}
          />
        ) : null}

        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {isPlane2D ? (
            <Plane2DView
              bookId={bookId}
              doc={doc}
              currentMap={currentMap}
              uploadedBasemapUrl={ctrl.uploadedBasemapByMapId[currentMap.id]}
              projection={projection}
              perspectiveMode={perspectiveMode}
              activeTool={ctrl.activeTool}
              onToolChange={ctrl.setActiveTool}
              selection={ctrl.selection}
              onSelectionChange={handleSelectionChange}
              highlightedEdgeIds={highlightedEdgeIds}
              justPlacedLocationId={ctrl.justPlacedLocationId}
              motion={motion}
              transitionMode={ctrl.transitionMode}
              canUndo={history.canUndo}
              canRedo={history.canRedo}
              undoLabel={history.undoLabel}
              redoLabel={history.redoLabel}
              onUndo={() => {
                const cmd = history.undo();
                if (cmd) ctrl.showNotice(`已撤销：${cmd.label}`);
              }}
              onRedo={() => {
                const cmd = history.redo();
                if (cmd) ctrl.showNotice(`已重做：${cmd.label}`);
              }}
              onExecuteCommand={history.execute}
              onDropTrayLocation={ctrl.placeLocationOnCurrentMap}
              onDrillIntoMap={(targetId) => ctrl.navigateToMap(targetId, "drill")}
              onMeasureBetweenLocations={ctrl.handleMeasureBetweenLocations}
              measureState={ctrl.measureState}
              onSetMeasureState={ctrl.setMeasureState}
              onUploadBasemapFile={ctrl.handleUploadBasemapFile}
              onOpenVersionsDrawer={() => ctrl.setVersionsOpen(true)}
              uploadingBasemap={ctrl.uploadingBasemap}
              bottomRightSlot={placementTraySlot}
            />
          ) : currentMap.kind === "terrain-2d" ? (
            <TerrainView
              doc={doc}
              currentMap={currentMap}
              projection={projection}
              perspectiveMode={perspectiveMode}
              selection={ctrl.selection}
              onSelectionChange={handleSelectionChange}
              highlightedEdgeIds={highlightedEdgeIds}
              motion={motion}
              onDropTrayLocation={ctrl.placeLocationOnCurrentMap}
              onPlaceLocationAt={ctrl.placeLocationOnCurrentMap}
              onUpdateLocationPos={ctrl.placeLocationOnCurrentMap}
              onSaveTerrainParams={ctrl.saveTerrainParams}
              onDrillIntoMap={(targetId) => ctrl.navigateToMap(targetId, "drill")}
              onMeasureBetweenLocations={ctrl.handleMeasureBetweenLocations}
              measureState={ctrl.measureState}
              onSetMeasureState={ctrl.setMeasureState}
              bottomRightSlot={placementTraySlot}
            />
          ) : currentMap.kind === "planet-3d" ? (
            <Suspense
              fallback={
                <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-xs text-muted-foreground" data-testid="space-view-loading">
                  <Loader2 className="size-4 animate-spin" />
                  正在加载 3D 星球视图…
                </div>
              }
            >
              <LazyPlanet3DView
                bookId={bookId}
                doc={doc}
                currentMap={currentMap}
                projection={projection}
                perspectiveMode={perspectiveMode}
                selection={ctrl.selection}
                onSelectionChange={handleSelectionChange}
                highlightedEdgeIds={highlightedEdgeIds}
                motion={motion}
                onPlaceLocation={ctrl.placeLocationFromSpace}
                onDrillIntoMap={(targetId) => ctrl.navigateToMap(targetId, "drill")}
                bottomRightSlot={placementTraySlot}
              />
            </Suspense>
          ) : (
            <Suspense
              fallback={
                <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-xs text-muted-foreground" data-testid="space-view-loading">
                  <Loader2 className="size-4 animate-spin" />
                  正在加载 3D 星图视图…
                </div>
              }
            >
              <LazyStarMap3DView
                bookId={bookId}
                doc={doc}
                currentMap={currentMap}
                projection={projection}
                perspectiveMode={perspectiveMode}
                selection={ctrl.selection}
                onSelectionChange={handleSelectionChange}
                highlightedEdgeIds={highlightedEdgeIds}
                motion={motion}
                onPlaceLocation={ctrl.placeLocationFromSpace}
                onDrillIntoMap={(targetId) => ctrl.navigateToMap(targetId, "drill")}
                bottomRightSlot={placementTraySlot}
              />
            </Suspense>
          )}

          {/* 底部常驻轻量章节视角栏 */}
          <footer
            className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-card/88 px-3 py-1.5 text-2xs"
            data-testid="world-atlas-perspective-bar"
          >
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground">视角</span>
              <div className="inline-flex rounded-md border border-border bg-background p-0.5">
                <button
                  type="button"
                  onClick={() => ctrl.setPerspectiveMode("author")}
                  data-testid="perspective-author-btn"
                  className={`flex h-6 items-center gap-1 rounded px-2 text-2xs transition-colors ${
                    perspectiveMode === "author"
                      ? "bg-primary/15 font-medium text-primary"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Eye className="size-3" />
                  作者视角
                </button>
                <button
                  type="button"
                  onClick={() => ctrl.setPerspectiveMode("pov")}
                  data-testid="perspective-pov-btn"
                  className={`flex h-6 items-center gap-1 rounded px-2 text-2xs transition-colors ${
                    perspectiveMode === "pov"
                      ? "bg-primary/15 font-medium text-primary"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <UserRound className="size-3" />
                  主角视角
                </button>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <label className="flex items-center gap-1.5 text-muted-foreground">
                <span>章节投影</span>
                <Input
                  aria-label="投影章节号"
                  type="number"
                  min={1}
                  max={Math.max(1, projection?.maxChapter ?? 9999)}
                  placeholder="全书最新"
                  value={asOfChapter ?? ""}
                  onChange={(e) => {
                    const raw = e.currentTarget.value.trim();
                    const parsed = raw ? Math.max(1, Number.parseInt(raw, 10) || 1) : null;
                    ctrl.setAsOfChapter(parsed);
                    void ctrl.refreshProjection(parsed);
                  }}
                  className="h-6 w-20 px-1.5 text-2xs tabular-nums"
                />
              </label>
              {asOfChapter !== null ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="h-6 px-1.5 text-2xs"
                  onClick={() => {
                    ctrl.setAsOfChapter(null);
                    void ctrl.refreshProjection(null);
                  }}
                >
                  最新
                </Button>
              ) : null}
              {projection ? (
                <span className="hidden text-muted-foreground tabular-nums sm:inline">
                  截至第 {asOfChapter ?? projection.maxChapter} 章 · {projection.characterPositions.length} 名角色在位
                </span>
              ) : null}
            </div>
          </footer>
        </main>

        {ctrl.inspectorOpen ? (
          <WorldAtlasInspector
            doc={doc}
            currentMap={currentMap}
            activeTab={ctrl.inspectorTab}
            onTabChange={ctrl.setInspectorTab}
            selection={ctrl.selection}
            onSelectionChange={ctrl.setSelection}
            onUpdateDocument={ctrl.applyDocumentMutation}
            onAddLocationAtCenter={ctrl.addLocationAtCenter}
            onMoveLocationToTray={ctrl.moveLocationToTray}
            onDeleteEdge={ctrl.deleteEdgeById}
            onSelectMap={(id) => ctrl.navigateToMap(id, "none")}
            onDrillIntoMap={(id) => ctrl.navigateToMap(id, "drill")}
            onOpenCreateChildForLocation={(locationId) => {
              ctrl.setWizardPreset({ mode: "child", parentMapId: currentMap.id, representsLocationId: locationId });
              ctrl.setWizardError(null);
              ctrl.setWizardOpen(true);
            }}
            onOpenRebuildDrawer={() => {
              ctrl.setRebuildError(null);
              ctrl.setRebuildOpen(true);
            }}
            onOpenVersionsDrawer={() => ctrl.setVersionsOpen(true)}
            onDeleteCurrentMap={ctrl.handleDeleteCurrentMap}
            deletingMap={ctrl.deletingMap}
            onOpenEntry={onOpenEntry}
            onRunRouteQuery={ctrl.runRouteQuery}
            routeQueryResult={ctrl.routeQueryResult}
            routeQueryLoading={ctrl.routeQueryLoading}
            onRunContinuityCheck={ctrl.runContinuityCheck}
            continuityReport={ctrl.continuityReport}
            continuityLoading={ctrl.continuityLoading}
            historyEntries={ctrl.historyEntries}
            historyLoading={ctrl.historyLoading}
            onLoadHistory={ctrl.loadHistory}
            onRestoreHistory={ctrl.restoreHistory}
            onCollapse={() => ctrl.setInspectorOpen(false)}
          />
        ) : null}
      </div>

      <MapCreateWizard
        open={ctrl.wizardOpen}
        onOpenChange={ctrl.setWizardOpen}
        doc={doc}
        activeMap={currentMap}
        preset={ctrl.wizardPreset}
        wrappingRoot={ctrl.wrappingRoot}
        errorMessage={ctrl.wizardError}
        onCreateLocalMap={ctrl.handleCreateLocalMap}
        onWrapRootAbove={ctrl.handleWrapRootAbove}
      />

      <RebuildLayerDrawer
        open={ctrl.rebuildOpen}
        onOpenChange={ctrl.setRebuildOpen}
        doc={doc}
        currentMap={currentMap}
        submitting={ctrl.rebuildSubmitting}
        errorMessage={ctrl.rebuildError}
        onRebuild={ctrl.handleRebuildLayer}
        onRestoreArchived={ctrl.handleRestoreArchived}
      />

      <WorldMapVersionsDrawer
        open={ctrl.versionsOpen}
        onOpenChange={ctrl.setVersionsOpen}
        bookId={bookId}
        scopeKey={currentMap.id}
        scopeName={currentMap.name}
        scopeLocations={currentMapLocations}
        layer={currentMapLayer}
        onActivateVersion={ctrl.handleActivateVersion}
        onUpdateRecognition={ctrl.handleUpdateRecognition}
        onAddGeneratedVersion={ctrl.handleAddGeneratedVersion}
      />
    </div>
  );
}
