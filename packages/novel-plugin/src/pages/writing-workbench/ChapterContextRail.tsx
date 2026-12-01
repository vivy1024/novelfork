import { useCallback, useMemo, type CSSProperties } from "react";
import { AlertTriangle, Loader2, RefreshCw } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { useApi } from "@/hooks/use-api";
import { cn } from "@/lib/utils";
import { CHART_COLOR_COUNT, chartColor, withAlpha } from "@/styles/chart-palette";
import { parseChapterRange } from "../../engine/narrative-memory/foreshadow-ledger";
import {
  foreshadowDebtThresholdsFromProfile,
  type ForeshadowDebtThresholds,
} from "../../engine/narrative-taxonomy/foreshadow-debts";
import { pacingChapters } from "../../engine/pacing-profile/profile";
import type { PacingProfile } from "../../engine/pacing-profile/types";
import { usePacingProfile } from "./usePacingProfile";

export interface ChapterContextRailProps {
  bookId: string;
  chapterNumber?: number;
  onOpenJingweiEntry?: (entryId: string) => boolean;
  className?: string;
}

interface ContextEntry {
  readonly id: string;
  readonly title?: string;
  readonly lifecycle?: string;
  readonly entryStatus?: string;
  readonly status?: string;
  readonly fields?: Record<string, unknown>;
  readonly customFields?: Record<string, unknown>;
  readonly fieldsJson?: string;
}

interface EntriesResponse {
  readonly entries?: readonly ContextEntry[];
}

interface CockpitChapterResult {
  readonly chapterNumber?: number;
  readonly wordCount?: number;
}

interface CockpitChapterResultsResponse {
  readonly items?: readonly CockpitChapterResult[];
}

interface ChapterEventLite {
  readonly subject?: string;
  readonly object?: string;
  readonly subjectEntryId?: string;
  readonly objectEntryId?: string;
}

interface ChapterEventsResponse {
  readonly events?: readonly ChapterEventLite[];
}

export interface AppearingCharacter {
  readonly id: string;
  readonly name: string;
  readonly motive?: string;
  readonly fear?: string;
  readonly injury?: string;
}

export interface DueForeshadowing {
  readonly id: string;
  readonly name: string;
  readonly plantedChapter: number;
  readonly suspenseChapters: number;
}

export interface DueForeshadowingOptions {
  /** 本书节奏档案：没有约定回收章的伏笔按「伏笔留意线」换算章数，条数上限取「每次提醒条数」。缺省为规则默认。 */
  readonly pacingProfile?: PacingProfile;
  /** 直接给定阈值（优先于 pacingProfile）。 */
  readonly thresholds?: ForeshadowDebtThresholds;
  /** 最多列几条（优先于 pacingProfile 的 remindLimit）。 */
  readonly limit?: number;
}


const SETTLED_FORESHADOWING_STATUSES = new Set(["已回收", "已揭示", "已废弃"]);

function parseFields(entry: ContextEntry): Record<string, unknown> {
  const fromJson = typeof entry.fieldsJson === "string"
    ? (() => {
        try {
          const parsed: unknown = JSON.parse(entry.fieldsJson);
          return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : {};
        } catch {
          return {};
        }
      })()
    : {};

  return {
    ...fromJson,
    ...(entry.customFields ?? {}),
    ...(entry.fields ?? {}),
  };
}

function textField(fields: Record<string, unknown>, key: string): string | undefined {
  const value = fields[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberField(fields: Record<string, unknown>, key: string): number | undefined {
  const value = fields[key];
  const numeric = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : undefined;
}

function entryName(entry: ContextEntry, fields = parseFields(entry)): string {
  return textField(fields, "name") ?? entry.title?.trim() ?? "未命名条目";
}

function isActiveEntry(entry: ContextEntry): boolean {
  if (typeof entry.lifecycle === "string") return entry.lifecycle === "active";
  if (typeof entry.entryStatus === "string" && ["active", "archived", "inactive", "retired"].includes(entry.entryStatus)) {
    return entry.entryStatus === "active";
  }
  return true;
}

/**
 * 头像色取 DESIGN.md 的分类色令牌（var(--chart-N)），按名字哈希稳定分配，随书房主题与明暗切换。
 * 深色主题的分类色偏亮，白字压不住；所以用分类色作文字与描边、淡染作底，两种明暗下都读得清。
 */
function avatarColor(name: string): string {
  let hash = 0;
  for (let index = 0; index < name.length; index += 1) {
    hash = (hash * 31 + name.charCodeAt(index)) | 0;
  }
  return chartColor(Math.abs(hash) % CHART_COLOR_COUNT);
}

function avatarStyle(name: string): CSSProperties {
  const color = avatarColor(name);
  return {
    color,
    backgroundColor: withAlpha(color, 16),
    boxShadow: `inset 0 0 0 1px ${withAlpha(color, 45)}`,
  };
}

/**
 * 本章出场角色 = 本章结算事件实体 ∩ 经纬角色。
 * 优先按 subjectEntryId/objectEntryId 命中，回退按主体/客体名匹配。
 * 没有本章事件时返回空——禁止把经纬全量角色冒充出场。
 */
export function selectAppearingCharacters(
  entries: readonly ContextEntry[],
  events: readonly ChapterEventLite[],
): AppearingCharacter[] {
  const active = entries.filter(isActiveEntry);
  if (active.length === 0 || events.length === 0) return [];
  const entryIds = new Set<string>();
  const names = new Set<string>();
  for (const event of events) {
    if (event.subjectEntryId?.trim()) entryIds.add(event.subjectEntryId.trim());
    if (event.objectEntryId?.trim()) entryIds.add(event.objectEntryId.trim());
    if (event.subject?.trim()) names.add(event.subject.trim());
    if (event.object?.trim()) names.add(event.object.trim());
  }
  if (entryIds.size === 0 && names.size === 0) return [];
  return active
    .map((entry) => {
      const fields = parseFields(entry);
      return {
        id: entry.id,
        name: entryName(entry, fields),
        motive: textField(fields, "core_motive"),
        fear: textField(fields, "core_fear"),
        injury: textField(fields, "injury") ?? textField(fields, "fields.injury"),
      };
    })
    .filter((character) => entryIds.has(character.id) || names.has(character.name));
}

export function selectDueForeshadowings(
  entries: readonly ContextEntry[],
  chapterNumber: number | undefined,
  options: DueForeshadowingOptions = {},
): DueForeshadowing[] {
  if (chapterNumber === undefined) return [];
  const thresholds = options.thresholds ?? foreshadowDebtThresholdsFromProfile(options.pacingProfile);
  // 侧栏标题就是「本章到期伏笔」，条数取同名规则 dueForeshadowLimit（与写前预检同一口径）。
  const limit = options.limit ?? pacingChapters(options.pacingProfile, "dueForeshadowLimit");
  const dueWindow = thresholds.dueWindowChapters ?? 0;

  return entries
    .filter(isActiveEntry)
    .map((entry) => {
      const fields = parseFields(entry);
      const status = textField(fields, "status") ?? entry.status;
      const plantedChapter = numberField(fields, "plantedChapter");
      const suspenseChapters = plantedChapter === undefined ? 0 : chapterNumber - plantedChapter;
      // 伏笔自身数据优先：约定了回收章（targetRange / targetChapter）就按它的窗口判定，与后端伏笔债务口径一致。
      const targetRange = parseChapterRange(fields.targetRange) ?? parseChapterRange(fields.targetChapter);
      return {
        id: entry.id,
        name: entryName(entry, fields),
        plantedChapter: plantedChapter ?? 0,
        suspenseChapters,
        status,
        targetRange,
      };
    })
    .filter((item) => {
      if (item.plantedChapter <= 0 || SETTLED_FORESHADOWING_STATUSES.has(item.status ?? "")) return false;
      if (item.targetRange) return chapterNumber >= item.targetRange.from - dueWindow;
      return item.suspenseChapters >= thresholds.watchChapters;
    })
    // 约定回收章已到或将到的伏笔优先，其余按悬置章数从久到近。
    .sort((left, right) => Number(Boolean(right.targetRange)) - Number(Boolean(left.targetRange)) || right.suspenseChapters - left.suspenseChapters)
    .slice(0, limit)
    .map(({ status: _status, targetRange: _targetRange, ...item }) => item);
}

function retryButton(onRetry: () => void, label: string) {
  return (
    <button
      type="button"
      onClick={onRetry}
      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-primary hover:bg-primary/10"
    >
      <RefreshCw className="size-3" />
      {label}
    </button>
  );
}

function SectionHeader({
  title,
  loading,
  count,
  action,
}: {
  readonly title: string;
  readonly loading: boolean;
  readonly count?: number;
  readonly action?: React.ReactNode;
}) {
  return (
    <div className="flex items-center gap-1.5 border-b border-border/60 px-3 py-2">
      <h2 className="min-w-0 flex-1 truncate text-2xs font-semibold text-foreground">{title}</h2>
      {loading ? <Loader2 className="size-3 animate-spin text-muted-foreground" /> : null}
      {typeof count === "number" && count > 0 ? (
        <span className="rounded bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning">{count}</span>
      ) : null}
      {action}
    </div>
  );
}

function SectionError({ error, onRetry }: { readonly error: string; readonly onRetry: () => void }) {
  return (
    <div className="flex items-center gap-1.5 px-3 py-2 text-xs text-destructive">
      <AlertTriangle className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate">加载失败</span>
      {retryButton(onRetry, "重试")}
      <span className="sr-only">{error}</span>
    </div>
  );
}

function SectionSkeleton({ kind }: { readonly kind: "avatars" | "rows" }) {
  return kind === "avatars" ? (
    <div className="flex gap-2 px-3 py-3">
      {[0, 1, 2, 3].map((item) => <Skeleton key={item} className="size-8 rounded-full" />)}
    </div>
  ) : (
    <div className="flex flex-col gap-2 px-3 py-3">
      {[0, 1, 2].map((item) => <Skeleton key={item} className="h-5 w-full" />)}
    </div>
  );
}

export function ChapterContextRail({
  bookId,
  chapterNumber,
  onOpenJingweiEntry,
  className,
}: ChapterContextRailProps) {
  const characterQuery = useApi<EntriesResponse>(
    `/api/books/${encodeURIComponent(bookId)}/jingwei/entries?category=characters&limit=200`,
  );
  const foreshadowingQuery = useApi<EntriesResponse>(
    `/api/books/${encodeURIComponent(bookId)}/jingwei/entries?category=foreshadowing&limit=200`,
  );
  const cockpitQuery = useApi<CockpitChapterResultsResponse>(
    `/api/books/${encodeURIComponent(bookId)}/cockpit/recent-chapter-results?limit=50`,
  );
  const chapterEventsQuery = useApi<ChapterEventsResponse>(
    typeof chapterNumber === "number"
      ? `/api/books/${encodeURIComponent(bookId)}/narrative-memory/graph?view=timeline&chapterFrom=${chapterNumber}&chapterTo=${chapterNumber}`
      : null,
  );

  const reload = useCallback(() => {
    void Promise.allSettled([
      characterQuery.refetch(),
      foreshadowingQuery.refetch(),
      cockpitQuery.refetch(),
      chapterEventsQuery.refetch(),
    ]);
  }, [characterQuery, chapterEventsQuery, cockpitQuery, foreshadowingQuery]);

  const characterModels = useMemo(
    () => selectAppearingCharacters(characterQuery.data?.entries ?? [], chapterEventsQuery.data?.events ?? []),
    [characterQuery.data?.entries, chapterEventsQuery.data?.events],
  );
  const { profile: pacingProfile } = usePacingProfile(bookId);
  const dueForeshadowings = selectDueForeshadowings(foreshadowingQuery.data?.entries ?? [], chapterNumber, { pacingProfile });
  const wordCount = cockpitQuery.data?.items?.find((item) => item.chapterNumber === chapterNumber)?.wordCount;
  const isReloading = characterQuery.loading || foreshadowingQuery.loading || cockpitQuery.loading || chapterEventsQuery.loading;
  const charactersLoading = characterQuery.loading || chapterEventsQuery.loading;

  const openEntry = (entryId: string) => {
    onOpenJingweiEntry?.(entryId);
  };

  return (
    <aside
      className={cn("flex h-full min-h-0 w-[clamp(220px,28vw,320px)] shrink-0 flex-col overflow-y-auto bg-card text-card-foreground", className)}
      data-testid="chapter-context-rail"
    >
      <header className="flex shrink-0 items-start justify-between gap-2 border-b border-border px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-semibold text-foreground">
              {typeof chapterNumber === "number" ? `第 ${chapterNumber} 章` : "未选择章节"}
            </span>
            {typeof wordCount === "number" ? (
              <span className="text-2xs tabular-nums text-muted-foreground">{wordCount.toLocaleString()} 字</span>
            ) : null}
            {typeof chapterNumber === "number" && typeof wordCount === "number" ? (
              <span className={`rounded px-1.5 py-0.5 text-2xs ${wordCount > 0 ? "bg-success/15 text-success" : "bg-muted text-muted-foreground"}`}>
                {wordCount > 0 ? "已收稿" : "未收稿"}
              </span>
            ) : null}
          </div>
          {cockpitQuery.error ? (
            <div className="mt-1 flex items-center gap-1 text-xs text-destructive">
              <span>字数加载失败</span>
              {retryButton(() => void cockpitQuery.refetch(), "重试")}
            </div>
          ) : null}
        </div>
        <button
          type="button"
          onClick={reload}
          disabled={isReloading}
          className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
          title="刷新本章上下文"
          aria-label="刷新本章上下文"
          data-testid="chapter-context-refresh"
        >
          {isReloading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
        </button>
      </header>

      <section className="shrink-0 border-b border-border">
        <SectionHeader title="本章到期伏笔" loading={foreshadowingQuery.loading} count={dueForeshadowings.length} />
        {foreshadowingQuery.error ? <SectionError error={foreshadowingQuery.error} onRetry={() => void foreshadowingQuery.refetch()} /> : null}
        {!foreshadowingQuery.error && foreshadowingQuery.loading && dueForeshadowings.length === 0 ? <SectionSkeleton kind="rows" /> : null}
        {!foreshadowingQuery.error && !foreshadowingQuery.loading && dueForeshadowings.length === 0 ? (
          <p className="px-3 py-3 text-xs text-muted-foreground">暂无到期伏笔</p>
        ) : null}
        {dueForeshadowings.length > 0 ? (
          <ul className="flex flex-col gap-1.5 px-3 py-2.5">
            {dueForeshadowings.map((foreshadowing) => (
              <li key={foreshadowing.id} className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 hover:bg-muted/50">
                <span className="min-w-0 flex-1 truncate text-2xs text-foreground" title={foreshadowing.name}>{foreshadowing.name}</span>
                <span className="shrink-0 rounded bg-warning/15 px-1.5 py-0.5 text-2xs text-warning">
                  已埋 {foreshadowing.suspenseChapters} 章
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <section className="shrink-0 border-b border-border">
        <SectionHeader
          title="出场角色内核"
          loading={charactersLoading}
          count={characterModels.length}
          action={characterModels[0] && onOpenJingweiEntry ? (
            <button
              type="button"
              onClick={() => openEntry(characterModels[0]!.id)}
              className="shrink-0 text-xs text-primary hover:underline"
            >
              编辑 →
            </button>
          ) : null}
        />
        {characterQuery.error || chapterEventsQuery.error ? (
          <SectionError
            error={characterQuery.error ?? chapterEventsQuery.error ?? "加载失败"}
            onRetry={() => {
              void characterQuery.refetch();
              void chapterEventsQuery.refetch();
            }}
          />
        ) : null}
        {!characterQuery.error && !chapterEventsQuery.error && charactersLoading && characterModels.length === 0 ? <SectionSkeleton kind="avatars" /> : null}
        {!characterQuery.error && !chapterEventsQuery.error && !charactersLoading && characterModels.length === 0 ? (
          <p className="px-3 py-3 text-xs text-muted-foreground">暂无出场角色</p>
        ) : null}
        {characterModels.length > 0 ? (
          <div className="flex items-center gap-2 px-3 py-3">
            {characterModels.slice(0, 5).map((character) => {
              const tooltip = [
                character.name,
                character.motive ? `核心动机：${character.motive}` : null,
                character.fear ? `最深恐惧：${character.fear}` : null,
                character.injury ? `伤势：${character.injury}` : null,
              ].filter(Boolean).join("\n");
              return (
                <button
                  key={character.id}
                  type="button"
                  onClick={() => openEntry(character.id)}
                  title={tooltip}
                  aria-label={`打开角色 ${character.name}`}
                  className="flex size-8 shrink-0 items-center justify-center rounded-full text-2xs font-semibold shadow-sm transition-transform hover:-translate-y-0.5 hover:shadow-md"
                  style={avatarStyle(character.name)}
                >
                  {character.name.slice(0, 2)}
                </button>
              );
            })}
            {characterModels.length > 5 ? (
              <button
                type="button"
                onClick={() => openEntry(characterModels[0]!.id)}
                className="shrink-0 rounded-full bg-muted px-2 py-1 text-xs font-semibold text-muted-foreground hover:bg-accent hover:text-foreground"
                title="打开角色卡"
              >
                +{characterModels.length - 5}
              </button>
            ) : null}
          </div>
        ) : null}
      </section>

      <section className="shrink-0 border-b border-border">
        <SectionHeader title="欠账清单" loading={foreshadowingQuery.loading} count={dueForeshadowings.length} />
        {foreshadowingQuery.error ? <SectionError error={foreshadowingQuery.error} onRetry={() => void foreshadowingQuery.refetch()} /> : null}
        {!foreshadowingQuery.error && foreshadowingQuery.loading && dueForeshadowings.length === 0 ? <SectionSkeleton kind="rows" /> : null}
        {!foreshadowingQuery.error && !foreshadowingQuery.loading && dueForeshadowings.length === 0 ? (
          <p className="px-3 py-3 text-xs text-muted-foreground">暂无欠账</p>
        ) : null}
        {dueForeshadowings.length > 0 ? (
          <ul className="flex flex-col gap-1 px-3 py-2.5">
            {dueForeshadowings.map((foreshadowing) => (
              <li key={foreshadowing.id} className="flex items-start gap-1 text-xs leading-relaxed text-warning">
                <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
                <span>{foreshadowing.name}（第{foreshadowing.plantedChapter}章埋设，已{foreshadowing.suspenseChapters}章未推进）</span>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </aside>
  );
}
