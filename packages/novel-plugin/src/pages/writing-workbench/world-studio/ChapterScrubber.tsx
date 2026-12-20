/**
 * 世界地图底部章节进度条（返工计划 §5 阶段 5：时间维度前端）。
 *
 * - 视角切换（作者 / 主角）+ 章节号输入 + 章节进度条（拖动实时投影）；
 * - 回放控制：上一章、播放 / 暂停、下一章、倍速（0.5× / 1× / 2× / 4×，每章基准 400ms）、回到「全书最新」；
 * - 显示当前章的故事日历、在位角色数与进行中的航程徽标；
 * - 减少动效时：播放按章直接跳变，进度填充不做补间。
 *
 * 同时导出航程插值纯函数，供 3D 星图与降级 SVG 星图复用（保持两边语义一致）。
 */

import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, BookOpen, Eye, SkipBack, SkipForward, UserRound } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { MapMotionProfile } from "./map-motion";
import type { ProjectedActiveVoyage, WorldProjectionResult } from "./world-map-client-types";

// ---------------------------------------------------------------------------
// 航程插值纯函数
// ---------------------------------------------------------------------------

export interface VoyagePoint3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function segmentLength(a: VoyagePoint3, b: VoyagePoint3): number {
  return Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
}

function lerpPoint(a: VoyagePoint3, b: VoyagePoint3, t: number): VoyagePoint3 {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t };
}

/**
 * 沿多段折线按弧长线性插值：progress 0 → 起点，1 → 终点，越界自动夹紧。
 * 路径为空返回 null；总长度为 0（所有点重合）时返回起点。
 */
export function computeVoyagePointAtProgress(
  points: readonly VoyagePoint3[],
  progress: number,
): VoyagePoint3 | null {
  return splitVoyagePathAtProgress(points, progress)?.point ?? null;
}

/** 同 `computeVoyagePointAtProgress`，额外返回「已航行段」折线（起点 … 当前点）。 */
export function splitVoyagePathAtProgress(
  points: readonly VoyagePoint3[],
  progress: number,
): { readonly point: VoyagePoint3; readonly traveled: readonly VoyagePoint3[] } | null {
  if (points.length === 0) return null;
  const first = points[0]!;
  if (points.length === 1) return { point: first, traveled: [first] };
  const p = clamp01(progress);
  const lengths: number[] = [];
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    const len = segmentLength(points[i - 1]!, points[i]!);
    lengths.push(len);
    total += len;
  }
  if (total <= 0) return { point: first, traveled: [first] };
  if (p >= 1) return { point: points[points.length - 1]!, traveled: [...points] };
  let remaining = p * total;
  const traveled: VoyagePoint3[] = [first];
  for (let i = 0; i < lengths.length; i += 1) {
    const len = lengths[i]!;
    const a = points[i]!;
    const b = points[i + 1]!;
    if (remaining <= len) {
      const point = len > 0 ? lerpPoint(a, b, remaining / len) : a;
      traveled.push(point);
      return { point, traveled };
    }
    remaining -= len;
    traveled.push(b);
  }
  const last = points[points.length - 1]!;
  return { point: last, traveled: [...points] };
}

/**
 * 航程进度：优先用投影现算的 progress（故事时间推算），否则按章节估算
 * `(asOfChapter - departChapter) / max(1, (arriveChapter ?? departChapter) - departChapter)`。
 */
export function estimateVoyageProgress(
  voyage: Pick<ProjectedActiveVoyage, "progress" | "departChapter" | "arriveChapter">,
  asOfChapter: number,
): number {
  if (typeof voyage.progress === "number" && Number.isFinite(voyage.progress)) return clamp01(voyage.progress);
  const span = Math.max(1, (voyage.arriveChapter ?? voyage.departChapter) - voyage.departChapter);
  return clamp01((asOfChapter - voyage.departChapter) / span);
}

// ---------------------------------------------------------------------------
// 回放常量
// ---------------------------------------------------------------------------

/** 1× 倍速下每章停留时长（ms）。 */
export const PLAYBACK_BASE_MS = 400;
export const PLAYBACK_SPEEDS = [0.5, 1, 2, 4] as const;
export type PlaybackSpeed = (typeof PLAYBACK_SPEEDS)[number];

export function playbackIntervalMs(speed: PlaybackSpeed): number {
  return Math.round(PLAYBACK_BASE_MS / speed);
}

// ---------------------------------------------------------------------------
// 组件
// ---------------------------------------------------------------------------

export interface ChapterScrubberProps {
  readonly perspectiveMode: "author" | "reader" | "pov";
  readonly onPerspectiveChange: (mode: "author" | "reader" | "pov") => void;
  /** 主角视角下的 POV 角色名（默认主角）；传入投影请求启用真战争迷雾。 */
  readonly povCharacter?: string;
  readonly onPovCharacterChange?: (name: string) => void;
  /** null 表示作者显式查看全书规划；undefined 表示未选章。 */
  readonly asOfChapter: number | null | undefined;
  readonly onChapterChange: (chapter: number | null) => void;
  readonly onClearChapter?: () => void;
  readonly chapterLimit?: number;
  readonly latestWrittenChapter?: number;
  readonly projectionStatus?: "loading" | "ready" | "error";
  readonly projection: WorldProjectionResult | null;
  readonly motion: MapMotionProfile;
}

const toolBtnClass =
  "flex h-8 min-w-8 items-center justify-center gap-1 rounded-md px-1.5 text-2xs text-muted-foreground transition-colors duration-150 ease-out hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40";

export function ChapterScrubber({
  perspectiveMode,
  onPerspectiveChange,
  povCharacter,
  onPovCharacterChange,
  asOfChapter,
  onChapterChange,
  onClearChapter,
  chapterLimit,
  latestWrittenChapter,
  projectionStatus,
  projection,
  motion,
}: ChapterScrubberProps) {
  // 受限视角只回放用户已明确选择的窗口，既不显示也不把全书进度写入滑条的 max。
  const [windowEnd, setWindowEnd] = useState(asOfChapter ?? 1);
  const maxChapter = perspectiveMode === "author"
    ? Math.max(1, chapterLimit ?? projection?.maxChapter ?? 1, asOfChapter ?? 1)
    : Math.max(1, windowEnd, asOfChapter ?? 1);
  const stalePositions = projection?.characterPositions.filter((point) => point.staleSinceChapter !== undefined) ?? [];
  const staleChapters = projection?.staleChapters ?? [];
  const current = Math.min(maxChapter, Math.max(1, asOfChapter ?? maxChapter));
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<PlaybackSpeed>(1);

  // 自动推进：每章 400ms / 倍速；到达末章自动停。
  useEffect(() => {
    if (!playing) return undefined;
    if (current >= maxChapter) {
      setPlaying(false);
      return undefined;
    }
    const timer = setTimeout(() => {
      onChapterChange(current + 1);
    }, playbackIntervalMs(speed));
    return () => clearTimeout(timer);
  }, [current, maxChapter, onChapterChange, playing, speed]);

  const tick = useMemo(
    () => projection?.timelineTicks.find((item) => item.chapterNumber === current),
    [current, projection?.timelineTicks],
  );
  const projectionMatchesCurrent = projection ? (projection.asOfChapter ?? projection.maxChapter) === current : false;
  const calendarLabel = tick?.calendarLabel
    ?? (projectionMatchesCurrent ? projection?.currentCalendarLabel : undefined);
  const storyDay = tick?.storyDay ?? (projectionMatchesCurrent ? projection?.currentStoryDay : undefined);

  const locationNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const loc of projection?.map.locations ?? []) map.set(loc.id, loc.name);
    return map;
  }, [projection?.map.locations]);

  const activeVoyages = projection?.activeVoyages ?? [];
  const progressRatio = maxChapter <= 1 ? 1 : (current - 1) / (maxChapter - 1);

  const changeChapter = (next: number) => {
    onChapterChange(Math.min(maxChapter, Math.max(1, next)));
  };

  const togglePlay = () => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (current >= maxChapter && maxChapter > 1) onChapterChange(1);
    setPlaying(true);
  };

  return (
    <footer
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-border bg-card/88 px-3 py-1.5 text-2xs"
      data-testid="world-atlas-perspective-bar"
    >
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground">视角</span>
        <div className="inline-flex rounded-md border border-border bg-background p-0.5">
          {([
            ["author", "作者", Eye],
            ["reader", "读者", BookOpen],
            ["pov", "角色", UserRound],
          ] as const).map(([mode, label, Icon]) => (
            <button
              key={mode}
              type="button"
              onClick={() => onPerspectiveChange(mode)}
              data-testid={`perspective-${mode}-btn`}
              aria-label={`${label}视角`}
              aria-pressed={perspectiveMode === mode}
              className="flex h-8 items-center gap-1 rounded-md px-2 text-2xs text-muted-foreground transition-colors hover:text-foreground aria-pressed:bg-primary/15 aria-pressed:font-medium aria-pressed:text-primary"
            >
              <Icon className="size-3" aria-hidden="true" />
              {label}
            </button>
          ))}
        </div>
        {perspectiveMode === "pov" ? (
          <Input
            name="world-pov-character"
            type="text"
            autoComplete="off"
            value={povCharacter ?? ""}
            onChange={(e) => onPovCharacterChange?.(e.target.value)}
            placeholder="角色名…"
            aria-label="角色名"
            data-testid="pov-character-input"
            className="h-8 w-24 px-2 text-2xs"
          />
        ) : null}
      </div>

      {/* 回放控制 + 进度条 */}
      <div className="flex min-w-0 flex-[1_1_24rem] flex-wrap items-center gap-1.5" data-testid="chapter-scrubber">
        <button
          type="button"
          className={toolBtnClass}
          onClick={() => changeChapter(current - 1)}
          disabled={current <= 1}
          aria-label="上一章"
          title="上一章"
          data-testid="scrubber-prev-btn"
        >
          <SkipBack className="size-3.5" />
        </button>
        <button
          type="button"
          className={`${toolBtnClass} ${playing ? "bg-primary/15 text-primary" : ""}`}
          onClick={togglePlay}
          disabled={maxChapter <= 1}
          aria-label={playing ? "暂停回放" : "播放回放"}
          aria-pressed={playing}
          title={playing ? "暂停" : "按章回放"}
          data-testid="scrubber-play-btn"
        >
          <span aria-hidden="true" className="text-xs leading-none">{playing ? "⏸" : "▶"}</span>
        </button>
        <button
          type="button"
          className={toolBtnClass}
          onClick={() => changeChapter(current + 1)}
          disabled={current >= maxChapter}
          aria-label="下一章"
          title="下一章"
          data-testid="scrubber-next-btn"
        >
          <SkipForward className="size-3.5" />
        </button>

        <div
          className="relative flex h-8 min-w-[120px] flex-1 items-center"
          data-tween={motion.reduced ? "off" : "on"}
          data-testid="scrubber-track"
        >
          <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-sm bg-muted">
            <div
              className="h-full rounded-sm bg-primary/55"
              data-testid="scrubber-fill"
              style={{
                width: `${(progressRatio * 100).toFixed(2)}%`,
                transition: motion.reduced ? "none" : "width var(--motion-map-place, 220ms) var(--motion-map-ease-out, ease-out)",
              }}
            />
          </div>
          <input
            type="range"
            min={1}
            max={maxChapter}
            step={1}
            value={current}
            aria-label="章节进度"
            aria-valuetext={`第 ${current} 章`}
            data-testid="chapter-scrubber-range"
            disabled={maxChapter <= 1}
            onChange={(event) => {
              const next = Number.parseInt(event.currentTarget.value, 10);
              if (Number.isFinite(next)) changeChapter(next);
            }}
            className="relative z-[1] h-8 w-full cursor-pointer appearance-auto bg-transparent accent-[var(--primary)] disabled:cursor-default"
          />
        </div>

        <div className="inline-flex items-center rounded-md border border-border bg-background p-0.5" role="group" aria-label="回放倍速">
          {PLAYBACK_SPEEDS.map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={speed === value}
              onClick={() => setSpeed(value)}
              data-testid={`scrubber-speed-${value}`}
              className={`h-8 min-w-8 rounded px-1 text-2xs tabular-nums transition-colors motion-reduce:transition-none ${
                speed === value ? "bg-primary/15 font-medium text-primary" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {value}×
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-muted-foreground">
          <span>章节投影</span>
          <Input
            aria-label="投影章节号"
            type="number"
            min={1}
            placeholder={asOfChapter === null ? "全书规划" : "选择章节"}
            value={asOfChapter ?? ""}
            onChange={(e) => {
              setPlaying(false);
              const next = e.currentTarget.valueAsNumber;
              if (Number.isSafeInteger(next) && next > 0) {
                setWindowEnd((end) => Math.max(end, next));
                onChapterChange(next);
              } else onClearChapter?.();
            }}
            className="h-8 w-24 px-2 text-2xs tabular-nums"
          />
        </label>
        {latestWrittenChapter ? (
          <Button type="button" variant="ghost" disabled={asOfChapter === latestWrittenChapter} onClick={() => {
            setPlaying(false);
            onChapterChange(latestWrittenChapter);
          }}>按当前进度</Button>
        ) : null}
        {perspectiveMode === "author" ? (
          <Button
            type="button"
            variant="ghost"
            disabled={asOfChapter === null}
            onClick={() => {
              setPlaying(false);
              onChapterChange(null);
            }}
            data-testid="scrubber-latest-btn"
          >
            全书规划
          </Button>
        ) : null}
        {asOfChapter === undefined ? (
          <span role="status" className="text-muted-foreground">请选择截止章</span>
        ) : perspectiveMode === "pov" && !povCharacter?.trim() ? (
          <span role="status" className="text-muted-foreground">请输入角色名</span>
        ) : projectionStatus === "error" ? (
          <span role="alert" className="flex items-center gap-1 text-warning">
            <AlertTriangle className="size-4" aria-hidden="true" />
            {perspectiveMode === "pov" ? "无法加载角色视角，请核对角色名与章节。" : "暂时无法加载本章地图。"}
            <Button type="button" variant="ghost" onClick={() => onChapterChange(asOfChapter)}>重试</Button>
          </span>
        ) : projectionStatus === "loading" ? (
          <span role="status" aria-busy="true" className="text-muted-foreground">正在读取本章地图…</span>
        ) : projection ? (
          <span className="flex flex-wrap items-center gap-1.5 text-muted-foreground tabular-nums" data-testid="scrubber-status">
            <span>
              第 <span className="text-foreground">{current}</span>{perspectiveMode === "author" && ` / ${maxChapter}`} 章
            </span>
            {calendarLabel || storyDay !== undefined ? (
              <span data-testid="scrubber-calendar">· {calendarLabel ?? `故事第 ${storyDay} 天`}</span>
            ) : null}
            <span>· {projection.characterPositions.length - stalePositions.length} 名角色在位</span>
            {activeVoyages.length > 0 ? <span>· {activeVoyages.length} 段航程进行中</span> : null}
          </span>
        ) : null}
        {stalePositions.length || staleChapters.length ? (
          <div role="status" className="flex max-h-20 max-w-full items-start gap-1 overflow-y-auto text-warning tabular-nums">
            <AlertTriangle aria-hidden="true" className="size-4 shrink-0" />
            <div>
              {stalePositions.map((point) => (
                <p key={point.characterName}>
                  {point.characterName}：{point.chapterNumber === point.staleSinceChapter
                    ? `第${point.chapterNumber}章${point.locationName}手标待复核`
                    : `上次确认在第${point.chapterNumber}章${point.locationName}`}，第{point.staleSinceChapter}章待重结算
                </p>
              ))}
              {staleChapters.filter((n) => !stalePositions.some((p) => p.staleSinceChapter === n))
                .map((n) => `第${n}章待重结算`).join("、")}
            </div>
          </div>
        ) : null}
        {activeVoyages.slice(0, 3).map((voyage) => {
          const from = locationNameById.get(voyage.fromLocationId) ?? voyage.fromLocationId;
          const to = locationNameById.get(voyage.toLocationId) ?? voyage.toLocationId;
          const vessel = voyage.name ?? (voyage.vesselLocationId ? locationNameById.get(voyage.vesselLocationId) : undefined) ?? "航程";
          return (
            <span
              key={voyage.voyageId}
              className="inline-flex min-h-6 max-w-full items-center gap-1 rounded-md border border-primary/30 bg-primary/8 px-1.5 py-0.5 text-2xs break-words text-foreground"
              data-testid={`scrubber-voyage-badge-${voyage.voyageId}`}
              title={voyage.progressLabel}
            >
              {vessel} · {from}→{to}
            </span>
          );
        })}
      </div>
    </footer>
  );
}
