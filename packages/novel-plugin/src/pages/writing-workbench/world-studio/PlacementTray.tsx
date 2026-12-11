/**
 * 待放置托盘（右下角浮层，返工计划 §3.5 & §4.0）。
 *
 * 集中展示全书所有 `placement === undefined` 的地点（例如 v1 earth 迁移过来的地点或从经纬新同步的地点）：
 * - 支持拖放到 2D 画布任意位置落位（dataTransfer MIME: `application/x-novelfork-tray-location`）；
 * - 支持无障碍点击「放到画布中心」直接落到当前图 `(0.5, 0.5)`（若当前图支持 2D 落位）；
 * - 若地点有 `parentLocationId` 且与当前图的 `representsLocationId` 不匹配，给出温和提示并说明落位会同步更新其所属上级。
 */

import { useState } from "react";
import { ChevronDown, ChevronUp, GripVertical, Inbox, MapPin, X } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  LOCATION_KIND_META,
  type MapNode,
  type WorldLocationNode,
} from "./world-map-client-types";

export const TRAY_LOCATION_DRAG_MIME = "application/x-novelfork-tray-location";

export interface PlacementTrayProps {
  readonly trayLocations: readonly WorldLocationNode[];
  readonly currentMap: MapNode;
  readonly canDropOnCurrentMap: boolean;
  readonly onPlaceAtCenter: (locationId: string) => void;
  readonly onSelectLocation?: (locationId: string) => void;
  readonly onDismissLocation?: (locationId: string) => void;
}

export function PlacementTray({
  trayLocations,
  currentMap,
  canDropOnCurrentMap,
  onPlaceAtCenter,
  onSelectLocation,
  onDismissLocation,
}: PlacementTrayProps) {
  const [expanded, setExpanded] = useState(true);

  if (trayLocations.length === 0) return null;

  return (
    <section
      className="pointer-events-auto w-full max-w-[236px] rounded-xl border border-border bg-card/96 shadow-md backdrop-blur-md"
      aria-label="待放置地点托盘"
      data-testid="placement-tray"
    >
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-foreground hover:bg-muted/50"
        aria-expanded={expanded}
        data-testid="placement-tray-toggle"
      >
        <span className="flex items-center gap-1.5">
          <Inbox className="size-3.5 text-primary" />
          <span>待放置托盘</span>
          <Badge variant="secondary" className="h-4 px-1.5 text-2xs tabular-nums">
            {trayLocations.length}
          </Badge>
        </span>
        {expanded ? <ChevronDown className="size-3.5 text-muted-foreground" /> : <ChevronUp className="size-3.5 text-muted-foreground" />}
      </button>

      {expanded ? (
        <div className="border-t border-border px-2.5 py-2">
          <p className="mb-2 text-2xs text-muted-foreground">
            {canDropOnCurrentMap
              ? `拖到「${currentMap.name}」画布上，或点按钮放到中心。`
              : `当前图（${currentMap.name}）为预览占位，请先切到 2D 平面图落位。`}
          </p>
          <ul className="max-h-52 space-y-1.5 overflow-y-auto pr-0.5">
            {trayLocations.map((loc) => {
              const kindLabel = LOCATION_KIND_META[loc.kind]?.label ?? "地点";
              return (
                <li
                  key={loc.id}
                  draggable={canDropOnCurrentMap}
                  onDragStart={(event) => {
                    if (!canDropOnCurrentMap) return;
                    event.dataTransfer.setData(TRAY_LOCATION_DRAG_MIME, loc.id);
                    event.dataTransfer.effectAllowed = "move";
                  }}
                  data-testid={`tray-location-${loc.id}`}
                  className="flex items-center gap-1.5 rounded-lg border border-border/80 bg-background/80 px-2 py-1.5 text-xs transition-colors hover:border-primary/50"
                >
                  <GripVertical
                    className={`size-3.5 shrink-0 text-muted-foreground ${canDropOnCurrentMap ? "cursor-grab" : "opacity-35"}`}
                    aria-hidden="true"
                  />
                  <button
                    type="button"
                    onClick={() => onSelectLocation?.(loc.id)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="truncate font-medium text-foreground">{loc.name}</div>
                    <div className="truncate text-2xs text-muted-foreground">
                      {kindLabel}
                      {loc.tags?.[0] ? ` · ${loc.tags[0]}` : ""}
                      {loc.legacyGeo ? ` · 旧经纬 ${loc.legacyGeo.lat.toFixed(1)}°, ${loc.legacyGeo.lng.toFixed(1)}°` : ""}
                    </div>
                    {loc.summary ? (
                      <div className="mt-0.5 line-clamp-2 text-2xs text-muted-foreground/85" title={loc.summary}>
                        {loc.summary}
                      </div>
                    ) : null}
                  </button>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={!canDropOnCurrentMap}
                      onClick={() => onPlaceAtCenter(loc.id)}
                      className="h-7 shrink-0 gap-1 px-2 text-2xs"
                      data-testid={`tray-place-center-${loc.id}`}
                      aria-label={`将「${loc.name}」放到画布中心`}
                    >
                      <MapPin className="size-3" />
                      放中心
                    </Button>
                    {onDismissLocation ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => onDismissLocation(loc.id)}
                        className="h-7 w-7 shrink-0 p-0 text-muted-foreground hover:text-destructive"
                        data-testid={`tray-dismiss-${loc.id}`}
                        aria-label={`忽略托盘地点「${loc.name}」`}
                        title="忽略此候选地点"
                      >
                        <X className="size-3.5" />
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
