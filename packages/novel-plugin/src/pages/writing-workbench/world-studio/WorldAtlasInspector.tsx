/**
 * 右侧可折叠检查器面板（返工计划 §4.0）。
 *
 * 组合四个标签页：地点详情 / 路线与寻路 / 舞台卡（`StageInspectorTab`）/ 地图设置与历史（`MapSettingsInspectorTab`）。
 */

import { useEffect, useId, useMemo, useState } from "react";
import {
  Bookmark,
  Check,
  FolderOpen,
  Inbox,
  MapPin,
  PanelRightClose,
  Plus,
  Route,
  Settings2,
  Trash2,
} from "lucide-react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { fetchJson, useAuthorizedMediaUrl } from "@/hooks/use-api";
import type { MediaAssetRecord } from "../../../engine/media-assets/types";
import { Pos2DSchema, PosPlanetSchema, PosSpaceSchema } from "../../../engine/world-map/types";
import { canIllustrateLocation, rehearsalImageUrl } from "../../../engine/world-map/rehearsal-contract";
import { MapSettingsInspectorTab } from "./MapSettingsInspectorTab";
import { StageInspectorTab } from "./StageInspectorTab";
import { WorldEvidenceSection } from "./WorldEvidenceSection";
import { ATLAS_INSPECTOR_WIDTH } from "./atlas-layout";
import type { AtlasSelection } from "./atlas-view-contracts";
import {
  formatDistanceValue,
  formatDurationHours,
  LOCATION_KIND_META,
  TERRAIN_META,
  type LocationPlacement,
  type MapNode,
  type ShortestPathResult,
  type SpatialContinuityReport,
  type WorldAtlasDocument,
  type WorldLocationKind,
  type WorldLocationNode,
  type WorldMapHistoryEntry,
  type WorldProjectionResult,
  type WorldRouteTerrain,
} from "./world-map-client-types";

const coordinateSources = { cbdb: "资料库", web: "联网", inferred: "推断", author: "作者" };

function LocationCoordinates({ placement, onConfirm }: {
  placement: LocationPlacement;
  onConfirm: (placement: LocationPlacement) => void;
}) {
  const id = useId();
  const { mapId, pos, source, reference } = placement;
  const fields = "u" in pos ? [["u", "横向 U"], ["v", "纵向 V"]]
    : "lat" in pos ? [["lon", "经度"], ["lat", "纬度"]] : [["x", "X"], ["y", "Y"], ["z", "Z"]];
  const [draft, setDraft] = useState(() => Object.fromEntries(Object.entries(pos).map(([key, value]) => [key, String(value)])));
  const schema = "u" in pos ? Pos2DSchema : "lat" in pos ? PosPlanetSchema : PosSpaceSchema;
  const result = schema.safeParse(Object.fromEntries(fields.map(([key]) => [key, draft[key] === "" ? NaN : Number(draft[key])])));
  const changed = Object.entries(pos).some(([key, value]) => Number(draft[key]) !== value);
  const hint = "u" in pos ? "从左上角起算，横向和纵向均为 0 到 1。"
    : "lat" in pos ? "经度 −180° 到 180°，纬度 −85° 到 85°。" : "请填写 X、Y、Z 三个数值。";
  return (
    <section aria-label="地点坐标" className="flex flex-col gap-2 tabular-nums">
      <p className="font-medium">坐标来源：{source ? coordinateSources[source] : "未记录"}</p>
      {source === "inferred" && <Alert><AlertDescription>
        <strong>推断坐标，尚未核实。</strong>请对照地图核实，必要时修改后再确认。
      </AlertDescription></Alert>}
      {reference && <p className="text-muted-foreground [overflow-wrap:anywhere]">坐标依据：{reference}</p>}
      <FieldGroup className="flex-row gap-2">
        {fields.map(([key, label]) => {
          const invalid = result.error?.issues.some((issue) => issue.path[0] === key) || draft[key] === "";
          return <Field key={key} className="min-w-0 gap-1" data-invalid={invalid}>
            <FieldLabel htmlFor={`${id}-${key}`}>{label}</FieldLabel>
            <Input type="number" step="any" required name={key} autoComplete="off" id={`${id}-${key}`} value={draft[key]} aria-invalid={invalid}
              aria-describedby={`${id}-range`} onChange={(event) => setDraft({ ...draft, [key]: event.currentTarget.value })} />
          </Field>;
        })}
      </FieldGroup>
      <p id={`${id}-range`} role={result.success ? undefined : "alert"} className={result.success ? "text-muted-foreground" : "text-destructive"}>{hint}</p>
      <Button type="button" variant="outline" disabled={!result.success || (!changed && source === "author")}
        onClick={() => result.success && onConfirm({ mapId, pos: result.data, source: "author" })}>确认坐标</Button>
    </section>
  );
}

export type InspectorTabKey = "location" | "route" | "stage" | "settings";

export interface WorldAtlasInspectorProps {
  readonly bookId?: string;
  readonly asOfChapter?: number | null;
  readonly projection: WorldProjectionResult | null;
  readonly projectionStatus?: "loading" | "ready" | "error";
  readonly readOnly: boolean;
  readonly observer?: "author" | "reader" | "character";
  readonly onOpenForeshadow?: (entryId: string) => void;
  readonly floating?: boolean;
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
  /** 可拖拽检查器宽度（px），默认 ATLAS_INSPECTOR_WIDTH。 */
  readonly width?: number;
  readonly id?: string;
}

function RehearsalImagePicker({ bookId, chapter, location, projection, update }: {
  bookId: string; chapter: number; location: WorldLocationNode; projection: WorldProjectionResult;
  update: (images: WorldLocationNode["rehearsalImages"]) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [assets, setAssets] = useState<readonly MediaAssetRecord[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [actor, setActor] = useState("");
  const [assetId, setAssetId] = useState("");
  const [previewed, setPreviewed] = useState("");
  const actors = new Map<string, string>();
  for (const p of projection.characterPositions) {
    if (p.entityId && !p.staleSinceChapter) actors.set(p.entityId, p.characterName);
  }
  for (const { observer, observerName } of projection.beliefs?.current ?? []) {
    if (typeof observer === "object") actors.set(observer.characterId, observerName ?? observer.characterId);
  }
  const grants = location.rehearsalImages ?? [];
  const here = grants.filter((item) => item.chapterNumber === chapter);
  const selected = assets?.find((a) => a.assetId === assetId);
  const src = useAuthorizedMediaUrl(expanded && selected ? rehearsalImageUrl(bookId, selected) : null);
  useEffect(() => {
    if (!expanded) return;
    const controller = new AbortController();
    setFailed(false);
    setAssets(null);
    setAssetId("");
    setPreviewed("");
    void fetchJson<{ assets: MediaAssetRecord[] }>(`/api/books/${encodeURIComponent(bookId)}/media-assets?kind=image&status=ready`, { signal: controller.signal })
      .then(({ assets }) => {
        if (!controller.signal.aborted) setAssets(assets.filter((a) => canIllustrateLocation(a, bookId, location.id)));
      }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [expanded, bookId, location.id]);
  const without = (id: string) => grants.filter((g) => g.chapterNumber !== chapter || g.characterId !== id);
  return (
    <details onToggle={(event) => setExpanded(event.currentTarget.open)} className="text-xs tabular-nums">
      <summary className="cursor-pointer py-2">第 {chapter} 章末试演配图{here.length ? ` · ${here.length}` : ""}</summary>
      <div className="flex flex-col gap-2">
        {here.map((grant, index) => (
          <div key={index} className="flex items-center justify-between gap-1">
            <span className="truncate">{actors.get(grant.characterId) ?? grant.characterId} · {assets?.find((a) => a.assetId === grant.assetId && a.revision === grant.revision)?.title ?? "已绑定素材"}</span>
            <Button type="button" variant="ghost" size="sm" onClick={() => {
              const next = without(grant.characterId);
              update(next.length ? next : undefined);
            }}>移除配图</Button>
          </div>
        ))}
        {failed ? <p role="alert">无法读取素材库。请收起后重试，文字试演不受影响。</p>
          : !assets ? <p role="status">正在读取本书素材…</p>
          : !assets.length ? <p>暂无场景图。请先在媒体库中准备场景图或此地点的插图。</p>
          : !actors.size ? <p>本章没有可识别的角色，请先记录角色行踪或认知。</p>
          : <>
            <select aria-label="配图可见角色" className="h-8 w-full rounded-md border border-input bg-background px-2" value={actor} onChange={(e) => setActor(e.currentTarget.value)}>
              <option value="">选择可见角色</option>
              {[...actors].map(([id, name]) => <option key={id} value={id}>{name} · {id}</option>)}
            </select>
            <select aria-label="试演场景图" className="h-8 w-full rounded-md border border-input bg-background px-2" value={assetId} onChange={(e) => { setAssetId(e.currentTarget.value); setPreviewed(""); }}>
              <option value="">选择媒体库图片</option>
              {assets.map((a) => <option key={a.assetId} value={a.assetId}>{a.title}</option>)}
            </select>
            {selected && src && <img key={src} src={src} alt="核对试演配图" className="max-h-36 w-full object-contain" onLoad={() => setPreviewed(src)} />}
            <p className="text-muted-foreground">请核对画面没有剧透。保存地图后，仅本章末已知此地的所选角色可见。</p>
            <Button type="button" variant="outline" disabled={!actors.has(actor) || !src || previewed !== src || !selected || without(actor).length >= 200}
              onClick={() => { if (selected) update([...without(actor), { chapterNumber: chapter, characterId: actor, assetId, revision: selected.revision }]); }}>
              {here.some((g) => g.characterId === actor) ? "替换此角色配图" : "允许此角色查看"}
            </Button>
          </>}
      </div>
    </details>
  );
}
export function WorldAtlasInspector({
  bookId,
  asOfChapter,
  projection,
  projectionStatus,
  readOnly,
  observer,
  onOpenForeshadow,
  floating = false,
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
  width = ATLAS_INSPECTOR_WIDTH,
  id,
}: WorldAtlasInspectorProps) {
  const [newLocName, setNewLocName] = useState("");
  const [newLocKind, setNewLocKind] = useState<WorldLocationKind>("city");
  const [confirmDeleteLocId, setConfirmDeleteLocId] = useState<string | null>(null);
  const [confirmDeleteEdgeId, setConfirmDeleteEdgeId] = useState<string | null>(null);
  const [routeFromId, setRouteFromId] = useState("");
  const [routeToId, setRouteToId] = useState("");
  const names = useMemo(() => new Map(doc.locations.map((loc) => [loc.id, loc.name])), [doc.locations]);
  const roads = useMemo(() => new Map(doc.edges.map((edge) => [edge.id, edge])), [doc.edges]);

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

  // 未选择对象时保留本章受限投影概览。选中后只看该对象的证据接口，不从作者投影补证据。
  const claims = readOnly && !selection ? projection?.beliefs?.current ?? [] : [];
  const evidenceTitle = selectedLocation?.name ?? (selectedEdge
    ? selectedEdge.label || [names.get(selectedEdge.fromLocationId), names.get(selectedEdge.toLocationId)].filter(Boolean).join(" → ")
    : undefined);
  const povRef = observer === "character" ? projection?.disclosure.pov?.character : undefined;
  // 角色投影只含本人认知。旧书没有实体索引时沿用服务端已核对的视角引用。
  const povObserver = povRef && projection?.beliefs?.current.find((item) => typeof item.observer === "object")?.observer;
  const povId = typeof povObserver === "object" ? povObserver.characterId
    : povRef && projection?.characterPositions.find((point) => point.characterName === povRef)?.entityId;
  const pov = povId || povRef;
  const validChapter = asOfChapter != null && Number.isSafeInteger(asOfChapter) && asOfChapter > 0;
  const validScope = observer === "author" ? !readOnly && (asOfChapter === null || validChapter)
    : readOnly && validChapter && (observer === "reader" || !!pov);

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
      id={id}
      style={{ width: `${width}px` }}
      className={`flex h-full shrink-0 flex-col bg-card ${floating ? "max-w-full" : "border-l border-border bg-card/75"}`}
      aria-label={floating ? "选中对象详情与证据" : "地图检查器"}
      data-testid="world-atlas-inspector"
      data-floating={floating ? "true" : "false"}
      data-width={width}
    >
      <div className="flex items-center justify-between border-b border-border px-2 pt-1">
        <div role="tablist" className="flex min-w-0 flex-1 items-center">
          {tabButton("location", "地点", <MapPin className="size-3 shrink-0" />)}
          {tabButton("route", "路线", <Route className="size-3 shrink-0" />)}
          {!readOnly && tabButton("stage", "舞台", <Bookmark className="size-3 shrink-0" />)}
          {!readOnly && tabButton("settings", "设置", <Settings2 className="size-3 shrink-0" />)}
        </div>
        {onCollapse ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onCollapse}
            aria-label={floating ? "关闭详情浮层" : "收起检查器"}
            title={floating ? "关闭详情浮层 (Esc)" : "收起检查器"}
            data-testid={floating ? "immersive-detail-close-btn" : "inspector-collapse-btn"}
            className="ml-1 shrink-0 motion-reduce:transition-none"
          >
            <PanelRightClose className="size-3.5" />
          </Button>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3 text-xs">
        {readOnly && (!projection || projectionStatus === "loading" || projectionStatus === "error") ? (
          <div
            role={projectionStatus === "error" ? "alert" : "status"}
            aria-busy={projectionStatus === "loading"}
            data-testid="inspector-restricted-guard"
            className="rounded-lg border border-border bg-muted/25 p-3 text-xs text-muted-foreground"
          >
            {projectionStatus === "error"
              ? "当前视角投影不可用或无权读取，未显示全书资料。"
              : "正在核对本章视角可见范围…"}
          </div>
        ) : null}
        {bookId && observer && validScope && projection && projectionStatus === "ready" && asOfChapter !== undefined
          && selection && evidenceTitle && (activeTab === "location" || activeTab === "route") && (
          <WorldEvidenceSection
            key={JSON.stringify([bookId, selection.kind, selection.id, asOfChapter, observer, povRef, pov])}
            bookId={bookId}
            selection={selection}
            title={evidenceTitle}
            observer={observer}
            povId={povId}
            asOfChapter={asOfChapter}
            projection={projection}
            onOpenChapter={onOpenChapter}
            onOpenEntry={onOpenEntry}
            onOpenForeshadow={onOpenForeshadow}
          />
        )}
        {readOnly && projection && projectionStatus !== "loading" && projectionStatus !== "error" && activeTab === "location" && (
          <div className="mb-3 flex flex-col gap-2" data-testid="inspector-location-pane">
            <p className="font-medium">已知地点</p>
            {doc.locations.length === 0 && <p className="text-muted-foreground">当前视角暂无可显示的地点。</p>}
            {doc.locations.map((loc) => (
              <Button key={loc.id} type="button" variant={loc.id === selectedLocation?.id ? "secondary" : "ghost"}
                className="justify-start" onClick={() => onSelectionChange({ kind: "location", id: loc.id })}>
                <span className="truncate">{loc.name}</span>
              </Button>
            ))}
            {selectedLocation ? (
              <div className="mt-1 space-y-1 rounded-md border border-border bg-background/75 p-2.5" data-testid="inspector-restricted-location-detail">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">{selectedLocation.name}</span>
                  <span className="text-2xs text-muted-foreground">{LOCATION_KIND_META[selectedLocation.kind]?.label ?? selectedLocation.kind}</span>
                </div>
                {selectedLocation.summary ? <p className="text-2xs text-muted-foreground">{selectedLocation.summary}</p> : null}
              </div>
            ) : null}
          </div>
        )}
        {readOnly && projection && projectionStatus !== "loading" && projectionStatus !== "error" && claims.length > 0 && (
          <section className="mb-3 flex flex-col gap-2 tabular-nums" aria-label="本视角的说法" data-testid="inspector-restricted-claims">
            <p className="font-medium">本视角的说法</p>
            {claims.map(({ summary, claim, eventId }, index) => {
              const edge = "routeId" in claim ? roads.get(claim.routeId) : undefined;
              const target = "locationId" in claim ? names.get(claim.locationId) : edge
                ? [names.get(edge.fromLocationId), names.get(edge.toLocationId)].filter(Boolean).join(" → ") : undefined;
              return (
                <div key={eventId ?? index} className="flex flex-col items-start gap-1 rounded-md border border-border/70 bg-background/70 p-2">
                  {target && <span className="text-2xs text-muted-foreground">{target}</span>}
                  <p>{summary}</p>
                </div>
              );
            })}
          </section>
        )}
        {activeTab === "location" && !readOnly ? (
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

                {selectedLocation.placement && (
                  <LocationCoordinates key={JSON.stringify([selectedLocation.id, selectedLocation.placement])}
                    placement={selectedLocation.placement}
                    onConfirm={(placement) => updateLocation(selectedLocation.id, { placement })} />
                )}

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

                {bookId && projection && asOfChapter ? (
                  <RehearsalImagePicker key={JSON.stringify(["rehearsal", bookId, selectedLocation.id, asOfChapter])} bookId={bookId}
                    chapter={asOfChapter} location={selectedLocation} projection={projection}
                    update={(rehearsalImages) => updateLocation(selectedLocation.id, { rehearsalImages })} />
                ) : null}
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
            {selectedEdge && !readOnly ? (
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
            ) : selectedEdge && readOnly && projection && projectionStatus === "ready" ? (
              <div className="space-y-1 rounded-lg border border-border bg-card p-3" data-testid="inspector-restricted-edge-detail">
                <div className="font-medium text-foreground">
                  {selectedEdge.label || [names.get(selectedEdge.fromLocationId), names.get(selectedEdge.toLocationId)].filter(Boolean).join(" → ")}
                </div>
                <div className="text-2xs text-muted-foreground tabular-nums">
                  {TERRAIN_META[selectedEdge.terrain]?.label ?? selectedEdge.terrain} · {formatDistanceValue(selectedEdge.distance, selectedEdge.distanceUnit ?? doc.scale.unit)}
                </div>
              </div>
            ) : null}

            {/* 可见路线列表：点击任意路线即刻查看该路线按章证据与来源跳转 */}
            {(!readOnly || (projection && projectionStatus === "ready")) ? (
              <div className="space-y-1.5" data-testid="inspector-route-list">
                <div className="text-2xs font-medium text-muted-foreground">
                  可见路线（<span className="tabular-nums">{doc.edges.length}</span>）· 点击查看路线证据
                </div>
                {doc.edges.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border p-2.5 text-2xs text-muted-foreground">
                    当前范围没有已登记路线。
                  </p>
                ) : (
                  <ul className="space-y-1">
                    {doc.edges.map((edge) => {
                      const activeEdge = selectedEdge?.id === edge.id;
                      const label =
                        edge.label
                        || [names.get(edge.fromLocationId), names.get(edge.toLocationId)].filter(Boolean).join(" → ")
                        || edge.id;
                      return (
                        <li key={edge.id}>
                          <button
                            type="button"
                            data-testid={`inspector-select-route-${edge.id}`}
                            aria-pressed={activeEdge}
                            onClick={() => onSelectionChange({ kind: "edge", id: edge.id })}
                            className={`flex min-h-8 w-full items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs transition-colors ${
                              activeEdge
                                ? "border-primary/60 bg-primary/10 font-medium text-primary"
                                : "border-border bg-card text-foreground hover:border-primary/40"
                            }`}
                          >
                            <span className="truncate">{label}</span>
                            <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                              {TERRAIN_META[edge.terrain]?.label ?? edge.terrain}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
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
                disabled={!projection || !routeFromId || !routeToId || routeFromId === routeToId || routeQueryLoading
                  || !doc.locations.some((loc) => loc.id === routeFromId) || !doc.locations.some((loc) => loc.id === routeToId)}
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
