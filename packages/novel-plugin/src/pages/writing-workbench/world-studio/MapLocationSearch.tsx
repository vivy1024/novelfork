/**
 * 地图面板内的地点搜索框（combobox）。
 *
 * - 输入即在已加载的地图文档上现算（`searchMapLocations`），不发请求；
 * - 键盘：↑/↓ 循环选择，Enter 确认，Esc 先收起结果、再按一次交给宿主关闭；
 * - 结果显示地点名、所在图名或「待放置」，同名地点附父级区分；
 * - 选中后回调 `onPick(locationId, mapId | undefined)`，跳图与定位由宿主完成。
 */

import { MapPin, Search } from "lucide-react";
import { useId, useMemo, useState, type KeyboardEvent } from "react";

import { searchMapLocations, type MapLocationSearchResult } from "../../../engine/world-map/location-search";
import type { WorldAtlasDocument } from "./world-map-client-types";

export interface MapLocationSearchProps {
  readonly doc: Pick<WorldAtlasDocument, "locations" | "maps">;
  readonly currentMapId?: string;
  readonly onPick: (locationId: string, mapId: string | undefined) => void;
  /** 结果已收起时再按 Esc，或选中后调用（宿主可借此收起搜索框）。 */
  readonly onClose?: () => void;
  readonly autoFocus?: boolean;
  readonly placeholder?: string;
  readonly limit?: number;
  readonly className?: string;
}

const MATCH_HINT: Record<MapLocationSearchResult["matchField"], string> = {
  name: "",
  tag: "标签",
  summary: "简介",
};

export function MapLocationSearch({
  doc,
  currentMapId,
  onPick,
  onClose,
  autoFocus,
  placeholder = "搜索地点名、标签或简介",
  limit = 20,
  className,
}: MapLocationSearchProps) {
  const listboxId = useId();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const results = useMemo(
    () => searchMapLocations(doc, query, { currentMapId, limit }),
    [currentMapId, doc, limit, query],
  );
  const showList = open && query.trim().length > 0;
  const safeActive = results.length === 0 ? -1 : Math.min(activeIndex, results.length - 1);
  const optionId = (index: number) => `${listboxId}-opt-${index}`;

  const pick = (result: MapLocationSearchResult | undefined) => {
    if (!result) return;
    onPick(result.locationId, result.mapId);
    setOpen(false);
    setQuery("");
    setActiveIndex(0);
    onClose?.();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!showList) {
        setOpen(true);
        return;
      }
      if (results.length === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((current) => (Math.min(current, results.length - 1) + step + results.length) % results.length);
      return;
    }
    if (event.key === "Enter") {
      if (!showList || safeActive < 0) return;
      event.preventDefault();
      pick(results[safeActive]);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (showList) setOpen(false);
      else onClose?.();
    }
  };

  return (
    <div className={`relative w-full ${className ?? ""}`} data-testid="map-location-search">
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <input
          type="search"
          role="combobox"
          aria-label="搜索地点"
          aria-autocomplete="list"
          aria-expanded={showList}
          aria-controls={listboxId}
          aria-activedescendant={showList && safeActive >= 0 ? optionId(safeActive) : undefined}
          autoFocus={autoFocus}
          autoComplete="off"
          spellCheck={false}
          value={query}
          placeholder={placeholder}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
          className="h-8 w-full min-w-0 rounded-md border border-input bg-background pl-8 pr-2.5 text-sm text-foreground outline-none transition-colors duration-150 ease-out motion-reduce:transition-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
        />
      </div>

      {showList ? (
        <ul
          id={listboxId}
          role="listbox"
          aria-label="地点搜索结果"
          className="absolute left-0 right-0 top-full z-50 mt-1 max-h-80 overflow-y-auto rounded-lg bg-popover p-1 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10"
        >
          {results.length === 0 ? (
            <li className="flex min-h-8 items-center px-2 text-muted-foreground" role="presentation">
              没有匹配的地点
            </li>
          ) : (
            results.map((result, index) => {
              const active = index === safeActive;
              const hint = MATCH_HINT[result.matchField];
              return (
                <li
                  key={result.locationId}
                  id={optionId(index)}
                  role="option"
                  aria-selected={active}
                  // 按下时阻止失焦，保证 click 能落到选项上
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => pick(result)}
                  className={`flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-2 py-1 transition-colors duration-100 ease-out motion-reduce:transition-none ${
                    active ? "bg-muted text-foreground" : ""
                  }`}
                >
                  <MapPin className={`size-3.5 shrink-0 ${result.mapId ? "text-primary" : "text-muted-foreground"}`} aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">
                    <span className="font-medium">{result.name}</span>
                    {result.disambiguation ? (
                      <span className="ml-1 text-xs text-muted-foreground">（{result.disambiguation}）</span>
                    ) : null}
                  </span>
                  {hint ? (
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {hint}{result.matchedTag ? `：${result.matchedTag}` : ""}
                    </span>
                  ) : null}
                  <span className={`max-w-[40%] shrink-0 truncate text-xs ${result.mapId ? "text-muted-foreground" : "text-warning"}`}>
                    {result.placeLabel}
                  </span>
                </li>
              );
            })
          )}
        </ul>
      ) : null}
    </div>
  );
}
