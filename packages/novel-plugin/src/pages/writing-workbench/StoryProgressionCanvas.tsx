/**
 * 故事画布（借鉴文以载道简洁纸面工作台：彻底砍掉自嗨泳道/重复因果画布/空张力占位）
 *
 * 收敛为作者一眼看懂的两个平级页签：
 * - overview   大纲总览：分卷大纲进度点亮、直达章节与卷纲编辑
 * - clues      伏笔中心：独立待回收/超期/已回收账本，一键新建、标记回收、排入下章、跳转埋设章
 *
 * 历史视图（timeline/evolution/chronicle/facts/memory/settlement/narrative-memory…）
 * 经 normalizeStoryProgressionView 平滑落到两个合法页签，旧深链不崩。
 */

import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  BookmarkCheck,
  Loader2,
  Maximize2,
  Minimize2,
  ScrollText,
  type LucideIcon,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

import { ForeshadowCenterPanel } from "./ForeshadowCenterPanel";
import type { WorkbenchResourceNode } from "./useWorkbenchResources";

const OutlineOverviewPanel = lazy(() =>
  import("./OutlineOverviewPanel").then((m) => ({ default: m.OutlineOverviewPanel })),
);

export type StoryProgressionView = "overview" | "clues" | "timeline" | "facts";

export interface StoryProgressionViewDef {
  readonly id: StoryProgressionView;
  readonly label: string;
  readonly description: string;
  readonly icon: LucideIcon;
}

export const STORY_PROGRESSION_VIEWS: readonly StoryProgressionViewDef[] = [
  { id: "overview", label: "大纲总览", description: "分卷大纲进度总览，直达章节与卷纲编辑", icon: ScrollText },
  { id: "clues", label: "伏笔中心", description: "管理待回收、超期与已回收伏笔，直达埋设章节", icon: BookmarkCheck },
];

export const LEGACY_VIEW_TARGETS: Record<string, { view: "overview" | "clues" }> = {
  next: { view: "overview" },
  workflow: { view: "overview" },
  overview: { view: "overview" },
  outline: { view: "overview" },
  chapters: { view: "overview" },
  board: { view: "clues" },
  clues: { view: "clues" },
  foreshadow: { view: "clues" },
  tree: { view: "overview" },
  timeline: { view: "overview" },
  evolution: { view: "overview" },
  chronicle: { view: "overview" },
  network: { view: "clues" },
  map: { view: "overview" },
  facts: { view: "clues" },
  memory: { view: "clues" },
  settlement: { view: "clues" },
  "narrative-memory": { view: "clues" },
};

export function isStoryProgressionView(value: unknown): value is StoryProgressionView {
  return value === "overview" || value === "clues";
}

export function normalizeStoryProgressionView(value: unknown): StoryProgressionView {
  if (typeof value === "string" && LEGACY_VIEW_TARGETS[value]) return LEGACY_VIEW_TARGETS[value].view;
  if (isStoryProgressionView(value)) return value;
  return "overview";
}

export interface StoryProgressionCanvasProps {
  readonly bookId: string;
  /**
   * 初始视图。可传字符串视图名，也可传 `{ view, seq }` 形式的定位请求：
   * seq 递增时即使视图不变也会重新落到该页签（命令面板/结果卡重复点同一页也能生效）。
   */
  readonly initialView?: StoryProgressionView | string | { readonly view: StoryProgressionView | string; readonly seq?: number };
  readonly currentChapter?: number;
  readonly loreEntries?: readonly WorkbenchResourceNode[];
  readonly onOpenChapter?: (chapterNumber: number, quote?: string) => void;
  readonly onOpenWriteView?: () => void;
  readonly onOpenEntityDetail?: (entity: string, entryId?: string) => void;
  readonly onOpenWorldMap?: (entryId?: string | null) => void;
  readonly onSendToNarrator?: (message: string) => Promise<void> | void;
  /**
   * 宿主接管「全屏编排」（如工作台中栏浮层）。传入后全屏按钮改走宿主，
   * 不再使用组件内 fixed 全屏——内嵌在右栏窄抽屉里时，fixed 全屏会盖掉
   * 聊天和目录，而用户真正要的是「铺开编排，一键回到稿纸」。
   */
  readonly onRequestFullscreen?: () => void;
}

function initialViewName(initialView: StoryProgressionCanvasProps["initialView"]): unknown {
  return typeof initialView === "object" && initialView !== null ? initialView.view : initialView;
}

export function StoryProgressionCanvas({
  bookId,
  initialView = "overview",
  currentChapter,
  loreEntries,
  onOpenChapter,
  onOpenEntityDetail,
  onOpenWorldMap,
  onSendToNarrator,
  onRequestFullscreen,
}: StoryProgressionCanvasProps) {
  const [view, setView] = useState<StoryProgressionView>(() => normalizeStoryProgressionView(initialViewName(initialView)));
  const [fullscreen, setFullscreen] = useState(false);
  const initialViewKey = typeof initialView === "object" && initialView !== null ? `${initialView.seq ?? 0}` : String(initialView);

  useEffect(() => {
    setView(normalizeStoryProgressionView(initialViewName(initialView)));
    // initialViewKey 把 seq 计入：同一页签的重复定位请求也会重新生效。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialView, initialViewKey]);

  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFullscreen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [fullscreen]);

  const openEntityDetail = useCallback(
    (entity: string, entryId?: string) => onOpenEntityDetail?.(entity, entryId),
    [onOpenEntityDetail],
  );

  if (!bookId) {
    return (
      <div
        className="flex h-full min-h-[60vh] flex-col items-center justify-center gap-2 text-sm text-muted-foreground"
        data-testid="story-progression-canvas"
      >
        <AlertCircle className="h-8 w-8 text-muted-foreground/60" />
        <p>请先在左侧选择一本书籍。</p>
      </div>
    );
  }

  const fallback = (label: string) => (
    <div className="flex h-full min-h-[60vh] items-center justify-center gap-2 text-sm text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" /> {label}
    </div>
  );

  return (
    <section
      className={
        fullscreen
          ? "fixed inset-0 z-[80] flex flex-col bg-background"
          : "flex h-full min-h-0 flex-col"
      }
      data-testid="story-progression-canvas"
      data-fullscreen={fullscreen ? "true" : "false"}
    >
      <header className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
        <div className="flex shrink-0 items-center gap-2">
          <ScrollText className="h-4 w-4 shrink-0 text-success" />
          <span className="whitespace-nowrap text-sm font-semibold">大纲与脉络</span>
          <Badge variant="outline" className="shrink-0 whitespace-nowrap tabular-nums" data-testid="story-progression-chapter-badge">
            第 {currentChapter ?? "?"} 章
          </Badge>
        </div>

        <nav
          className="flex shrink-0 items-center gap-1 rounded-md bg-muted/60 p-1"
          role="tablist"
          aria-label="大纲与脉络视图切换"
        >
          {STORY_PROGRESSION_VIEWS.map((def) => {
            const Icon = def.icon;
            const active = view === def.id;
            return (
              <button
                key={def.id}
                type="button"
                role="tab"
                aria-selected={active}
                title={def.description}
                onClick={() => setView(def.id)}
                className={
                  "flex min-h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded px-2.5 text-xs transition-colors motion-reduce:transition-none "
                  + (active ? "bg-background font-medium shadow-sm text-foreground" : "text-muted-foreground hover:text-foreground")
                }
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span>{def.label}</span>
              </button>
            );
          })}
        </nav>

        <Button
          size="xs"
          variant={fullscreen ? "default" : "outline"}
          className="ml-auto h-8 shrink-0 gap-1 whitespace-nowrap px-2.5 text-xs"
          title={fullscreen ? "退出全屏（Esc）" : "全屏查看"}
          data-testid="story-progression-fullscreen"
          onClick={() => (onRequestFullscreen ? onRequestFullscreen() : setFullscreen((v) => !v))}
        >
          {fullscreen ? <Minimize2 className="size-3" /> : <Maximize2 className="size-3" />}
          <span>{fullscreen ? "退出全屏" : "全屏"}</span>
        </Button>
      </header>

      <div className="min-h-0 flex-1 overflow-hidden p-3" data-testid="story-progression-viewport">
        {view === "overview" ? (
          <div className="h-full min-h-0 overflow-y-auto" data-testid="story-progression-overview">
            <Suspense fallback={fallback("正在加载大纲总览…")}>
              <OutlineOverviewPanel
                bookId={bookId}
                {...(currentChapter !== undefined ? { currentChapter } : {})}
                {...(onOpenChapter ? { onOpenChapter } : {})}
                onOpenBoardProgress={() => setView("clues")}
                onOpenStoryTree={() => setView("clues")}
                {...(onSendToNarrator ? { onSendToNarrator } : {})}
              />
            </Suspense>
          </div>
        ) : view === "clues" ? (
          <div className="h-full min-h-0" data-testid="story-progression-clues">
            <ForeshadowCenterPanel
              bookId={bookId}
              {...(currentChapter !== undefined ? { currentChapter } : {})}
              {...(loreEntries ? { loreEntries } : {})}
              {...(onOpenChapter ? { onOpenChapter } : {})}
              {...(onOpenEntityDetail ? { onOpenEntityDetail: openEntityDetail } : {})}
              {...(onOpenWorldMap ? { onOpenWorldMap } : {})}
              {...(onSendToNarrator ? { onSendToNarrator } : {})}
            />
          </div>
        ) : null}
      </div>
    </section>
  );
}

export default StoryProgressionCanvas;
