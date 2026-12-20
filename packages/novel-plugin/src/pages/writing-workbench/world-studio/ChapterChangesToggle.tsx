/**
 * 「本章变化」开关 + 计数摘要 + 变化明细浮层。
 *
 * 纯展示组件：数据来自 `useChapterChanges`，开关状态由宿主持有。
 * 明细浮层是非模态 Popover（Esc / 点外部关闭）；点某项回调 `onFocus` 让画布定位该元素。
 * 已消失的地点与路线不在当前画布上，只列出不可定位。
 */

import { ChevronDown, Footprints, GitCompareArrows, MapPin, Route } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

import type { ChapterChanges, ChapterChangesSummary } from "../../../engine/world-map/chapter-changes";
import type { ChapterChangesStatus } from "./useChapterChanges";
import type { WorldAtlasDocument } from "./world-map-client-types";

export type ChapterChangeFocusKind = "location" | "route";

export interface ChapterChangesToggleProps {
  readonly active: boolean;
  readonly onActiveChange: (next: boolean) => void;
  readonly status: ChapterChangesStatus;
  readonly changes: ChapterChanges | null;
  readonly summary: ChapterChangesSummary | null;
  readonly error?: string | null;
  readonly onRetry?: () => void;
  /** 有值时禁用开关并以此作为提示（例如「全书规划没有可比较的章节」）。 */
  readonly disabledReason?: string | null;
  /** 用于把 id 解析成名称；缺失时直接显示 id。 */
  readonly doc?: Pick<WorldAtlasDocument, "locations" | "edges">;
  readonly onFocus?: (id: string, kind: ChapterChangeFocusKind) => void;
}

interface ChangeRow {
  readonly key: string;
  readonly id: string;
  readonly kind: ChapterChangeFocusKind;
  readonly label: string;
  readonly detail?: string;
  readonly focusable: boolean;
}

interface ChangeGroup {
  readonly title: string;
  readonly icon: ReactNode;
  readonly rows: readonly ChangeRow[];
}

function buildGroups(changes: ChapterChanges, doc: ChapterChangesToggleProps["doc"]): ChangeGroup[] {
  const locationName = new Map(doc?.locations.map((loc) => [loc.id, loc.name]) ?? []);
  const routeLabel = (id: string) => {
    const edge = doc?.edges.find((item) => item.id === id);
    if (!edge) return id;
    const from = locationName.get(edge.fromLocationId) ?? edge.fromLocationId;
    const to = locationName.get(edge.toLocationId) ?? edge.toLocationId;
    return edge.label?.trim() ? `${edge.label}（${from}—${to}）` : `${from}—${to}`;
  };
  const locRows = (ids: readonly string[], focusable: boolean, tag: string): ChangeRow[] =>
    ids.map((id) => ({ key: `${tag}:${id}`, id, kind: "location", label: locationName.get(id) ?? id, focusable }));
  const routeRows = (ids: readonly string[], focusable: boolean, tag: string): ChangeRow[] =>
    ids.map((id) => ({ key: `${tag}:${id}`, id, kind: "route", label: routeLabel(id), focusable }));

  const pinIcon = <MapPin className="size-3.5" aria-hidden="true" />;
  const routeIcon = <Route className="size-3.5" aria-hidden="true" />;
  const groups: ChangeGroup[] = [
    { title: "新增地点", icon: pinIcon, rows: locRows(changes.locations.created, true, "loc-new") },
    { title: "移动的地点", icon: pinIcon, rows: locRows(changes.locations.changed, true, "loc-move") },
    { title: "消失的地点", icon: pinIcon, rows: locRows(changes.locations.removed, false, "loc-gone") },
    { title: "新出现的路线", icon: routeIcon, rows: routeRows(changes.routes.created, true, "route-new") },
    { title: "路况变化的路线", icon: routeIcon, rows: routeRows(changes.routes.changed, true, "route-change") },
    { title: "失效的路线", icon: routeIcon, rows: routeRows(changes.routes.removed, false, "route-gone") },
    {
      title: "角色走位",
      icon: <Footprints className="size-3.5" aria-hidden="true" />,
      rows: changes.characterMoves.map((move) => ({
        key: `move:${move.characterName}`,
        id: move.toLocationId,
        kind: "location" as const,
        label: move.characterName,
        detail: `${move.fromLocationName ? `${move.fromLocationName} → ` : "入场 · "}${move.toLocationName}${move.stale ? "（待复核）" : ""}`,
        focusable: true,
      })),
    },
  ];
  return groups.filter((group) => group.rows.length > 0);
}

export function ChapterChangesToggle({
  active,
  onActiveChange,
  status,
  changes,
  summary,
  error,
  onRetry,
  disabledReason,
  doc,
  onFocus,
}: ChapterChangesToggleProps) {
  const [listOpen, setListOpen] = useState(false);
  const groups = useMemo(() => (changes ? buildGroups(changes, doc) : []), [changes, doc]);
  const disabled = Boolean(disabledReason);
  const showSummary = active && status === "ready" && summary;
  const total = summary?.total ?? 0;

  return (
    <div className="flex items-center gap-1.5" data-testid="chapter-changes-toggle">
      <button
        type="button"
        aria-pressed={active}
        disabled={disabled}
        title={disabledReason ?? (active ? "关闭本章变化高亮" : "高亮与上一章相比新增或移动的地点、路线与角色位置")}
        onClick={() => onActiveChange(!active)}
        className={`inline-flex h-8 min-w-8 items-center gap-1.5 rounded-md border px-2.5 text-sm font-medium outline-none transition-colors duration-150 ease-out motion-reduce:transition-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 ${
          active
            ? "border-primary/40 bg-primary/10 text-primary"
            : "border-border bg-background text-foreground hover:bg-muted"
        }`}
      >
        <GitCompareArrows className="size-4" aria-hidden="true" />
        本章变化
      </button>

      {active && status === "loading" ? (
        <span className="text-xs text-muted-foreground" role="status" aria-live="polite">比较中…</span>
      ) : null}

      {active && status === "error" ? (
        <span className="flex items-center gap-1 text-xs text-destructive" role="alert">
          {error ?? "读取章节投影失败。"}
          {onRetry ? (
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex h-8 items-center rounded-md px-2 font-medium text-foreground underline-offset-4 hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 outline-none"
            >
              重试
            </button>
          ) : null}
        </span>
      ) : null}

      {showSummary ? (
        <Popover open={listOpen} onOpenChange={setListOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              disabled={total === 0}
              aria-label={`本章变化明细：新增 ${summary.added}，移动 ${summary.moved}，角色走位 ${summary.characterMoves}${summary.removed ? `，消失 ${summary.removed}` : ""}`}
              className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground tabular-nums outline-none transition-colors duration-150 ease-out motion-reduce:transition-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-default disabled:hover:bg-transparent"
              data-testid="chapter-changes-summary"
            >
              {total === 0 ? (
                <span>与上一章相比没有变化</span>
              ) : (
                <>
                  <span>新增 {summary.added}</span>
                  <span aria-hidden="true">·</span>
                  <span>移动 {summary.moved}</span>
                  <span aria-hidden="true">·</span>
                  <span>角色走位 {summary.characterMoves}</span>
                  {summary.removed > 0 ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>消失 {summary.removed}</span>
                    </>
                  ) : null}
                  <ChevronDown className="size-3.5" aria-hidden="true" />
                </>
              )}
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="max-h-96 w-80 overflow-y-auto p-1.5" data-testid="chapter-changes-list">
            <p className="px-2 pt-1 text-xs text-muted-foreground tabular-nums">
              {changes?.fromChapter ? `第 ${changes.fromChapter} 章 → 第 ${changes.toChapter} 章` : `截至第 ${changes?.toChapter ?? "?"} 章（与空图比较）`}
            </p>
            {groups.map((group) => (
              <section key={group.title} className="mt-1.5">
                <h4 className="flex items-center gap-1.5 px-2 py-1 text-xs font-medium text-muted-foreground">
                  {group.icon}
                  {group.title}
                  <span className="tabular-nums">{group.rows.length}</span>
                </h4>
                <ul>
                  {group.rows.map((row) => (
                    <li key={row.key}>
                      <button
                        type="button"
                        disabled={!row.focusable || !onFocus}
                        onClick={() => {
                          onFocus?.(row.id, row.kind);
                          setListOpen(false);
                        }}
                        className="flex min-h-8 w-full flex-col items-start justify-center rounded-md px-2 py-1 text-left text-sm outline-none transition-colors duration-150 ease-out motion-reduce:transition-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-default disabled:text-muted-foreground disabled:hover:bg-transparent"
                      >
                        <span className="truncate">{row.label}</span>
                        {row.detail ? <span className="truncate text-xs text-muted-foreground">{row.detail}</span> : null}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </PopoverContent>
        </Popover>
      ) : null}
    </div>
  );
}
