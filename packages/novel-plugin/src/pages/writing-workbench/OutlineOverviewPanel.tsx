/**
 * 大纲总览面板（OutlineOverviewPanel）—— 故事推进与分卷大纲的联动视图。
 *
 * 使用 useNarrativeStructure(bookId) 渲染分卷推进路径：
 * - 每卷卡片展示起止区间、卷目标、已完成章节比例；
 * - 卷内按章号点亮各章（已落稿章实心点亮，点击直接跳正文；待写章点击把写作意图送进叙述者）；
 * - 卷纲写作规律胶囊挂在卷纲区域上方，默认只露标题，点开看为什么和自查三问。
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  FolderTree,
  Layers,
  LayoutGrid,
  Loader2,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
} from "lucide-react";

import { DEEP_LINK_FOCUS_EVENT, takePendingDeepLinkFocus, scrollAndFlash } from "./deep-link-focus";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { useNarrativeStructure } from "./useNarrativeStructure";
import { useWritingProgressRefresh } from "./use-writing-progress-refresh";
import { CraftCapsuleSection } from "./craft/CraftCapsuleRow";

export interface OutlineOverviewPanelProps {
  readonly bookId: string;
  readonly currentChapter?: number;
  readonly onOpenChapter?: (chapterNumber: number, quote?: string) => void;
  /** 兼容保留；大纲总览聚焦全局分卷结构，不再堆砌重复的「写下一章」按钮。 */
  readonly onOpenWriteView?: () => void;
  readonly onOpenBoardProgress?: () => void;
  readonly onOpenStoryTree?: () => void;
  /** 兼容旧调用方保留。 */
  readonly onOpenNextChapter?: () => void;
  readonly onSendToNarrator?: (message: string) => Promise<void> | void;
}

export type OutlineZoomLevel = "volume" | "chapter" | "scene";

interface OutlineSelection {
  readonly volumeId: string;
  readonly chapterNumber?: number;
}

export function OutlineOverviewPanel({
  bookId,
  currentChapter,
  onOpenChapter,
  onOpenBoardProgress,
  onOpenStoryTree,
  onSendToNarrator,
}: OutlineOverviewPanelProps) {
  const { state, reload } = useNarrativeStructure(bookId);
  const [zoomLevel, setZoomLevel] = useState<OutlineZoomLevel>("chapter");
  const [scalePct, setScalePct] = useState<number>(100);
  const [selected, setSelected] = useState<OutlineSelection | null>(null);
  const [collapsedVolumes, setCollapsedVolumes] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedLongVolumes, setExpandedLongVolumes] = useState<ReadonlySet<string>>(() => new Set());

  useLayoutEffect(() => {
    setSelected(null);
    setCollapsedVolumes(new Set());
    setExpandedLongVolumes(new Set());
  }, [bookId]);

  // 深链定位（T2.3）：「第 N 卷」结果卡跳来时滚动到对应卷卡片并短暂高亮。
  const panelRef = useRef<HTMLDivElement | null>(null);
  const focusVolumeRef = useRef<number | null>(null);
  useEffect(() => {
    const pending = takePendingDeepLinkFocus("outline-volume");
    if (pending && typeof pending.volumeIndex === "number") focusVolumeRef.current = pending.volumeIndex;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ type: string; volumeIndex?: number }>).detail;
      if (detail?.type === "outline-volume" && typeof detail.volumeIndex === "number") {
        focusVolumeRef.current = detail.volumeIndex;
        window.requestAnimationFrame(() => {
          scrollAndFlash(panelRef.current?.querySelector(`[data-volume-index="${detail.volumeIndex}"]`));
        });
      }
    };
    window.addEventListener(DEEP_LINK_FOCUS_EVENT, handler);
    return () => window.removeEventListener(DEEP_LINK_FOCUS_EVENT, handler);
  }, []);
  useEffect(() => {
    if (focusVolumeRef.current === null || state.status !== "ready") return;
    const volumeIndex = focusVolumeRef.current;
    focusVolumeRef.current = null;
    window.requestAnimationFrame(() => {
      scrollAndFlash(panelRef.current?.querySelector(`[data-volume-index="${volumeIndex}"]`));
    });
  }, [state]);
  // 大纲/伏笔/章节结算落库后自动重拉（150ms 合并防抖），不用作者手动刷新。
  useWritingProgressRefresh(bookId, reload, { scopes: ["outline", "hooks", "chapter", "memory", "jingwei"], debounceMs: 150 });

  const rawScenes = state.status === "ready" ? state.data.scenes : undefined;
  const scenesByChapter = useMemo(() => {
    const map = new Map<number, Array<{ id: string; title: string; summary?: string }>>();
    for (const scene of rawScenes ?? []) {
      const list = map.get(scene.chapterNumber) ?? [];
      list.push({
        id: scene.id,
        title: scene.title || `场景 ${list.length + 1}`,
        ...(typeof (scene as { summary?: unknown }).summary === "string"
          ? { summary: (scene as { summary?: string }).summary }
          : {}),
      });
      map.set(scene.chapterNumber, list);
    }
    return map;
  }, [rawScenes]);
  const sceneTitlesByChapter = useMemo(() => {
    const map = new Map<number, string[]>();
    for (const [chNum, list] of scenesByChapter.entries()) {
      map.set(chNum, list.map((s) => s.title).filter(Boolean));
    }
    return map;
  }, [scenesByChapter]);

  if (state.status === "loading") {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground" data-testid="outline-overview-loading">
        <Loader2 className="size-4 animate-spin" />
        正在加载全书大纲总览…
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-destructive">
        <p>{state.message}</p>
        <Button size="sm" variant="outline" onClick={reload}>重试</Button>
      </div>
    );
  }

  const data = state.data;
  const draftedSet = new Set(data.chapters.map((c) => c.number));
  const chapterMap = new Map(data.chapters.map((c) => [c.number, c]));
  const focusChapter = currentChapter ?? data.currentChapter ?? 0;
  const nextChapter = focusChapter + 1;

  const toggleVolumeCollapse = (volId: string) => {
    setCollapsedVolumes((prev) => {
      const next = new Set(prev);
      if (next.has(volId)) next.delete(volId);
      else next.add(volId);
      return next;
    });
  };

  const toggleLongVolumeExpand = (volId: string) => {
    setExpandedLongVolumes((prev) => {
      const next = new Set(prev);
      if (next.has(volId)) next.delete(volId);
      else next.add(volId);
      return next;
    });
  };

  const selectedVolume = selected
    ? data.volumes.find((v, i) => (v.id || `vol-${i + 1}`) === selected.volumeId)
    : undefined;
  const selectedChapterInfo = selected?.chapterNumber ? chapterMap.get(selected.chapterNumber) : undefined;
  const selectedChapterScenes = selected?.chapterNumber ? (scenesByChapter.get(selected.chapterNumber) ?? []) : [];

  // 点待写章：把这一章的写作意图送进叙述者（只商量方向与章纲，不直接动稿纸）。
  // 卷纲原本指向的「写前筹备」整页已下线，这里不再保留任何悬空入口。
  const sendOutlineRequest = async (message: string) => {
    try { await onSendToNarrator?.(message); }
    catch (error) { toast(error instanceof Error ? error.message : "未能把大纲请求发给叙述者，请重试。", "error"); }
  };
  const handleOpenUndraftedChapter = (chapterNumber: number, sceneTitles: readonly string[]) => {
    if (!onSendToNarrator) return;
    const sceneLine = sceneTitles.length > 0
      ? `\n这一章在章纲里已经排了这些场景：${sceneTitles.join("、")}。`
      : "\n这一章还没有排场景。";
    void sendOutlineRequest(
      `我想推进第 ${chapterNumber} 章。${sceneLine}\n请陪我先理一理这一章要写什么、怎么开头——先问我、给方向，由我来定稿，不要直接动笔写正文。`,
    );
  };

  return (
    <div ref={panelRef} className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-3" data-testid="outline-overview-panel">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <Layers className="size-4 shrink-0 text-info" />
            <h3 className="whitespace-nowrap text-sm font-semibold text-foreground">全书分卷与大纲总览</h3>
            <Badge variant="outline" className="shrink-0 whitespace-nowrap tabular-nums text-2xs">
              已写 {data.chapters.length} 章 · {data.volumes.length} 卷
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            点已写好的章节直接打开正文，点还没写的章让叙述者陪你商量怎么写。
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {data.volumes.length > 0 ? (
            <>
              <div
                role="group"
                aria-label="大纲层级缩放"
                data-testid="outline-zoom-group"
                className="inline-flex items-center gap-0.5 rounded-md border border-border bg-muted/40 p-0.5"
              >
                {(
                  [
                    ["volume", "卷级"],
                    ["chapter", "章节"],
                    ["scene", "场景"],
                  ] as const
                ).map(([level, label]) => (
                  <button
                    key={level}
                    type="button"
                    aria-pressed={zoomLevel === level}
                    data-testid={`outline-zoom-${level}`}
                    onClick={() => setZoomLevel(level)}
                    className={`min-h-8 rounded px-2 text-2xs font-medium transition-colors motion-reduce:transition-none ${
                      zoomLevel === level
                        ? "bg-primary/15 text-primary"
                        : "text-muted-foreground hover:bg-background/80 hover:text-foreground"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div
                role="group"
                aria-label="视图比例缩放"
                className="inline-flex items-center gap-0.5 rounded-md border border-border bg-background px-1"
              >
                <button
                  type="button"
                  aria-label="缩小大纲视图"
                  data-testid="outline-scale-minus"
                  onClick={() => setScalePct((p) => Math.max(85, p - 15))}
                  className="inline-flex size-8 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <Minus className="size-3.5" />
                </button>
                <span className="min-w-10 text-center text-2xs tabular-nums text-foreground" data-testid="outline-scale-value">
                  {scalePct}%
                </span>
                <button
                  type="button"
                  aria-label="放大大纲视图"
                  data-testid="outline-scale-plus"
                  onClick={() => setScalePct((p) => Math.min(115, p + 15))}
                  className="inline-flex size-8 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <Plus className="size-3.5" />
                </button>
                {scalePct !== 100 ? (
                  <button
                    type="button"
                    aria-label="重置缩放比例"
                    data-testid="outline-scale-reset"
                    onClick={() => setScalePct(100)}
                    className="inline-flex size-8 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <RotateCcw className="size-3" />
                  </button>
                ) : null}
              </div>
            </>
          ) : null}
          {onOpenBoardProgress ? (
            <Button size="xs" variant="outline" className="h-8 shrink-0 gap-1 whitespace-nowrap px-2.5 text-xs" onClick={onOpenBoardProgress}>
              <LayoutGrid className="size-3" />
              <span>伏笔中心</span>
            </Button>
          ) : null}
          {onOpenStoryTree ? (
            <Button size="xs" variant="outline" className="h-8 shrink-0 gap-1 whitespace-nowrap px-2.5 text-xs" onClick={onOpenStoryTree}>
              <FolderTree className="size-3" />
              <span>编年史时间线</span>
            </Button>
          ) : null}
          <Button size="xs" variant="ghost" className="h-8 shrink-0 px-2" onClick={reload} aria-label="刷新大纲总览">
            <RefreshCw className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* 选中焦点状态栏：切换卷/章/场景粒度或缩放比例时保留选择 */}
      {selected ? (
        <div
          data-testid="outline-selection-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="font-semibold text-primary">当前选中：</span>
            <span className="font-medium text-foreground">
              {selectedVolume?.title ?? selected.volumeId}
              {selected.chapterNumber !== undefined
                ? ` · 第 ${selected.chapterNumber} 章${selectedChapterInfo?.title ? `「${selectedChapterInfo.title}」` : ""}`
                : ""}
            </span>
            {selected.chapterNumber !== undefined ? (
              <span className="text-2xs text-muted-foreground tabular-nums">
                {draftedSet.has(selected.chapterNumber)
                  ? `已落稿 ${selectedChapterInfo?.wordCount ?? 0} 字`
                  : "待写规划章"}
                {selectedChapterScenes.length > 0 ? ` · ${selectedChapterScenes.length} 场` : ""}
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-1.5">
            {selected.chapterNumber !== undefined && draftedSet.has(selected.chapterNumber) && onOpenChapter ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 px-2.5 text-2xs"
                onClick={() => onOpenChapter(selected.chapterNumber!)}
              >
                打开正文
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-8 px-2 text-2xs"
              onClick={() => setSelected(null)}
            >
              清除选择
            </Button>
          </div>
        </div>
      ) : null}

      {/* 卷纲写作规律胶囊：默认只露一行大白话标题，点开看违反后果与自查三问；没有可挂的输入框时不渲染。 */}
      <CraftCapsuleSection
        bookId={bookId}
        stage="volume-beats"
        {...(onSendToNarrator ? { onSendToNarrator } : {})}
      />

      {data.volumes.length === 0 ? (
        <div
          className="flex flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed border-border bg-card/40 px-6 py-10 text-center"
          data-testid="outline-overview-empty"
        >
          <div className="flex size-10 items-center justify-center rounded-full bg-muted/70 text-muted-foreground">
            <BookOpen className="size-5" />
          </div>
          <div className="space-y-1">
            <p className="text-sm font-semibold text-foreground">这本书还没有分卷大纲</p>
            <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
              {data.chapters.length > 0
                ? `当前已落稿 ${data.chapters.length} 章，但尚未整理分卷结构。可以让叙述者按现有正文反推第一卷卷纲草案，再逐章点亮进度。`
                : "先让叙述者根据书名与设定生成第一卷卷纲草案，确认后再按章推进写作。"}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
            {onSendToNarrator ? (
              <Button
                size="sm"
                className="h-8 shrink-0 gap-1.5 whitespace-nowrap px-3 text-xs"
                onClick={() => {
                  void sendOutlineRequest("请根据当前设定与已有正文为我起草第一卷卷纲草案，确认后再写入。");
                }}
              >
                <Sparkles className="size-3.5" />
                <span>让叙述者起草第一卷卷纲</span>
              </Button>
            ) : null}
            {data.chapters.length > 0 && onOpenBoardProgress ? (
              <Button size="sm" variant="outline" className="h-8 shrink-0 gap-1 whitespace-nowrap px-3 text-xs" onClick={onOpenBoardProgress}>
                <LayoutGrid className="size-3.5" />
                <span>查看伏笔中心</span>
              </Button>
            ) : null}
          </div>
        </div>
      ) : (
        <div
          className="space-y-3"
          style={
            scalePct !== 100
              ? {
                  transform: `scale(${scalePct / 100})`,
                  transformOrigin: "top left",
                  width: `${Math.round(10000 / scalePct)}%`,
                }
              : undefined
          }
        >
          {data.volumes.map((volume, volIdx) => {
            const volKey = volume.id || `vol-${volIdx + 1}`;
            const rawFrom = Number.isFinite(volume.chapterRange?.from) ? volume.chapterRange.from : 0;
            const rawTo = Number.isFinite(volume.chapterRange?.to) ? volume.chapterRange.to : 0;
            const isEmptyVolume = rawTo <= 0 || rawTo < rawFrom;
            const from = isEmptyVolume ? 0 : Math.max(1, rawFrom);
            const to = isEmptyVolume ? 0 : Math.max(from, rawTo);
            const totalInVolume = isEmptyVolume ? 0 : to - from + 1;
            const draftedInVolume = isEmptyVolume
              ? 0
              : data.chapters.filter((c) => c.number >= from && c.number <= to).length;
            const pct = totalInVolume > 0 ? Math.min(100, Math.round((draftedInVolume / totalInVolume) * 100)) : 0;
            const containsCurrentChapter = !isEmptyVolume && focusChapter >= from && focusChapter <= to;
            const isVolumeSelected = selected?.volumeId === volKey;
            const isCollapsed = collapsedVolumes.has(volKey);
            const isLongExpanded = expandedLongVolumes.has(volKey);

            // 长篇多卷保护：单卷超过 80 章默认折叠中段，但始终保证当前章与已选章所在窗口可见，可一键展开全卷
            const chapterSlots: number[] = [];
            let hiddenChapterCount = 0;
            if (!isEmptyVolume) {
              if (totalInVolume <= 80 || isLongExpanded) {
                for (let ch = from; ch <= to; ch += 1) chapterSlots.push(ch);
              } else {
                const keep = new Set<number>();
                for (let ch = from; ch < Math.min(to + 1, from + 40); ch += 1) keep.add(ch);
                for (const anchor of [focusChapter, selected?.chapterNumber]) {
                  if (typeof anchor === "number" && anchor >= from && anchor <= to) {
                    for (let ch = Math.max(from, anchor - 5); ch <= Math.min(to, anchor + 5); ch += 1) keep.add(ch);
                  }
                }
                for (let ch = Math.max(from, to - 9); ch <= to; ch += 1) keep.add(ch);
                const sorted = [...keep].sort((a, b) => a - b);
                chapterSlots.push(...sorted);
                hiddenChapterCount = Math.max(0, totalInVolume - sorted.length);
              }
            }

            return (
              <section
                key={volKey}
                data-volume-index={volIdx + 1}
                data-current-volume={containsCurrentChapter ? "true" : "false"}
                className={`rounded-lg border bg-card p-3 space-y-2.5 transition-colors motion-reduce:transition-none ${
                  containsCurrentChapter
                    ? "border-primary/50 ring-1 ring-primary/25"
                    : isVolumeSelected
                      ? "border-primary/40"
                      : "border-border"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <button
                      type="button"
                      aria-expanded={!isCollapsed}
                      aria-label={isCollapsed ? `展开第 ${volIdx + 1} 卷` : `折叠第 ${volIdx + 1} 卷`}
                      data-testid={`volume-toggle-${volIdx + 1}`}
                      onClick={() => {
                        setSelected((prev) => (prev?.volumeId === volKey ? prev : { volumeId: volKey }));
                        toggleVolumeCollapse(volKey);
                      }}
                      className="inline-flex min-h-8 items-center gap-1 rounded-md px-1.5 text-left hover:bg-muted/60"
                    >
                      {isCollapsed ? <ChevronRight className="size-3.5 text-muted-foreground" /> : <ChevronDown className="size-3.5 text-muted-foreground" />}
                      <Badge variant="secondary" className="text-2xs">第 {volIdx + 1} 卷</Badge>
                      <h4 className="text-sm font-semibold text-foreground">{volume.title}</h4>
                    </button>
                    <span className="text-2xs text-muted-foreground tabular-nums">
                      {isEmptyVolume ? "尚未划分章节区间" : `第 ${from}–${to} 章`}
                    </span>
                    {containsCurrentChapter ? (
                      <Badge variant="default" className="text-2xs" data-testid="outline-current-volume-badge">
                        当前所在卷 · 第 {focusChapter} 章
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2 text-2xs text-muted-foreground">
                    {isEmptyVolume ? (
                      <span>空卷待排章</span>
                    ) : (
                      <>
                        <span>已完成 {draftedInVolume}/{totalInVolume} 章</span>
                        <span className="font-medium text-foreground tabular-nums">{pct}%</span>
                      </>
                    )}
                  </div>
                </div>
                {volume.goal ? (
                  <p className="text-xs text-muted-foreground">{volume.goal}</p>
                ) : null}
                {Array.isArray(volume.mainlineBeats) && volume.mainlineBeats.length > 0 && zoomLevel === "volume" ? (
                  <ul className="flex flex-wrap gap-1.5 pt-0.5 text-2xs text-muted-foreground">
                    {volume.mainlineBeats.map((beat, bIdx) => (
                      <li key={bIdx} className="rounded-md border border-border/70 bg-muted/30 px-2 py-0.5">
                        {bIdx + 1}. {beat}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {!isEmptyVolume ? (
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div className="h-full rounded-full bg-primary transition-all motion-reduce:transition-none" style={{ width: `${pct}%` }} />
                  </div>
                ) : null}

                {!isCollapsed && zoomLevel !== "volume" ? (
                  isEmptyVolume ? (
                    <p className="rounded-md border border-dashed border-border bg-muted/20 px-3 py-2 text-2xs text-muted-foreground" data-testid={`empty-volume-hint-${volIdx + 1}`}>
                      本卷尚未配置起止章节；可在经纬卷纲条目或通过叙述者补充章节范围。
                    </p>
                  ) : zoomLevel === "scene" ? (
                    <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2 lg:grid-cols-3" data-testid={`volume-scene-grid-${volIdx + 1}`}>
                      {chapterSlots.map((ch) => {
                        const drafted = draftedSet.has(ch);
                        const isCurrent = ch === focusChapter;
                        const isSelected = selected?.chapterNumber === ch;
                        const chInfo = chapterMap.get(ch);
                        const chScenes = scenesByChapter.get(ch) ?? [];
                        const sceneTitles = sceneTitlesByChapter.get(ch) ?? [];
                        const canSend = Boolean(onSendToNarrator);
                        return (
                          <div
                            key={ch}
                            data-testid={`outline-scene-card-${ch}`}
                            data-current-chapter={isCurrent ? "true" : "false"}
                            data-selected={isSelected ? "true" : "false"}
                            className={`rounded-md border p-2.5 text-xs transition-colors ${
                              isCurrent
                                ? "border-primary bg-primary/8 ring-2 ring-primary/35"
                                : isSelected
                                  ? "border-primary/50 bg-primary/5"
                                  : drafted
                                    ? "border-border bg-card"
                                    : "border-dashed border-border bg-muted/15"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-1.5">
                              <button
                                type="button"
                                disabled={!drafted && !canSend}
                                onClick={() => {
                                  setSelected({ volumeId: volKey, chapterNumber: ch });
                                  if (drafted) onOpenChapter?.(ch);
                                  else handleOpenUndraftedChapter(ch, sceneTitles);
                                }}
                                className="inline-flex min-h-8 min-w-0 flex-1 items-center gap-1.5 text-left font-medium text-foreground hover:text-primary disabled:opacity-60"
                              >
                                {drafted ? <CheckCircle2 className="size-3.5 shrink-0 text-primary" /> : <Circle className="size-3.5 shrink-0 text-muted-foreground" />}
                                <span className="truncate">
                                  第{ch}章{chInfo?.title ? ` · ${chInfo.title}` : ""}
                                </span>
                              </button>
                              {isCurrent ? (
                                <span className="shrink-0 rounded bg-primary px-1.5 py-0.5 text-2xs font-semibold text-primary-foreground">
                                  当前章
                                </span>
                              ) : null}
                            </div>
                            {chScenes.length > 0 ? (
                              <ul className="mt-1.5 space-y-1 border-t border-border/60 pt-1.5 text-2xs text-muted-foreground">
                                {chScenes.map((sc, sIdx) => (
                                  <li key={sc.id} className="truncate">
                                    {sIdx + 1}. <span className="text-foreground/90">{sc.title}</span>
                                    {sc.summary ? `：${sc.summary}` : ""}
                                  </li>
                                ))}
                              </ul>
                            ) : (
                              <p className="mt-1 text-2xs text-muted-foreground">
                                {drafted ? `已落稿 ${chInfo?.wordCount ?? 0} 字` : "暂未拆解场景细纲"}
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {chapterSlots.map((ch) => {
                        const drafted = draftedSet.has(ch);
                        const isCurrent = ch === focusChapter;
                        const isNext = ch === nextChapter;
                        const isSelected = selected?.chapterNumber === ch;
                        const chInfo = chapterMap.get(ch);
                        const sceneTitles = sceneTitlesByChapter.get(ch) ?? [];
                        const sceneCount = sceneTitles.length;
                        const canSend = Boolean(onSendToNarrator);
                        return (
                          <button
                            key={ch}
                            type="button"
                            disabled={!drafted && !canSend}
                            aria-current={isCurrent ? "step" : undefined}
                            data-testid={`outline-chapter-slot-${ch}`}
                            data-current-chapter={isCurrent ? "true" : "false"}
                            data-selected={isSelected ? "true" : "false"}
                            title={
                              drafted
                                ? `第 ${ch} 章 ${chInfo?.title ?? ""}（${chInfo?.wordCount ?? 0} 字${sceneCount > 0 ? ` · ${sceneCount} 场` : ""}），点击打开正文`
                                : sceneCount > 0
                                  ? `第 ${ch} 章（还没写 · 章纲已排 ${sceneCount} 场），点击让叙述者陪你商量怎么写`
                                  : `第 ${ch} 章（还没写），点击让叙述者陪你商量怎么写`
                            }
                            onClick={() => {
                              setSelected({ volumeId: volKey, chapterNumber: ch });
                              if (drafted) onOpenChapter?.(ch);
                              else handleOpenUndraftedChapter(ch, sceneTitles);
                            }}
                            className={`inline-flex min-h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2.5 py-1 text-2xs transition-colors motion-reduce:transition-none ${
                              isCurrent
                                ? "border-primary bg-primary font-semibold text-primary-foreground ring-2 ring-primary/35"
                                : drafted
                                  ? "border-primary/30 bg-primary/10 text-primary hover:bg-primary/15"
                                  : isNext
                                    ? "border-warning/50 bg-warning/10 text-warning hover:bg-warning/15"
                                    : "border-dashed border-border text-muted-foreground hover:border-primary/40 hover:text-foreground"
                            } ${isSelected && !isCurrent ? "ring-2 ring-primary/50" : ""}`}
                          >
                            {drafted ? (
                              <CheckCircle2 className="size-3 shrink-0" />
                            ) : (
                              <Circle className="size-3 shrink-0" />
                            )}
                            <span>第{ch}章</span>
                            {isCurrent ? <span className="rounded bg-primary-foreground/20 px-1 text-2xs">当前</span> : null}
                            {sceneCount > 0 ? <span className="opacity-75">·{sceneCount}场</span> : null}
                          </button>
                        );
                      })}
                      {totalInVolume > 80 ? (
                        <button
                          type="button"
                          data-testid={`volume-expand-all-${volIdx + 1}`}
                          onClick={() => toggleLongVolumeExpand(volKey)}
                          className="inline-flex min-h-8 items-center rounded-md border border-border bg-muted/40 px-2.5 text-2xs font-medium text-foreground hover:bg-muted"
                        >
                          {isLongExpanded ? "收起长卷折叠" : `展开其余 ${hiddenChapterCount} 章（共 ${totalInVolume} 章）`}
                        </button>
                      ) : null}
                    </div>
                  )
                ) : null}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
