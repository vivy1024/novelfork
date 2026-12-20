import { type ReactNode, useState } from "react";
import {
  BookMarked,
  BookOpen,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Compass,
  Feather,
  GripVertical,
  LogOut,
  MessageSquareText,
  PackageMinus,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightOpen,
  Pin,
  Plus,
  Search,
  Settings,
  Trash2,
  TrendingUp,
  Workflow,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";

import {
  getShellNavItems,
  isShellNavItemActive,
  recentTabKey,
  type BookWorkbenchZone,
  type ShellBookItem,
  type ShellNavItem,
  type ShellRecentTabItem,
  type ShellRoute,
  type ShellSessionItem,
} from "./shell-route";
import { resolveRecentNarrators } from "./NarratorWorkspaceDrawer";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { BookCover } from "@/components/BookCover";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface ShellSidebarProps {
  readonly route: ShellRoute;
  readonly books: readonly ShellBookItem[];
  readonly sessions: readonly ShellSessionItem[];
  readonly onNavigate: (route: ShellRoute) => void;
  readonly onDeleteBook?: (bookId: string) => void;
  readonly recentTabs?: readonly ShellRecentTabItem[];
  readonly onRemoveRecentTab?: (tab: ShellRecentTabItem) => void;
  readonly onPinRecentTab?: (tab: ShellRecentTabItem, pinned: boolean) => void;
  readonly onMoveRecentTab?: (tab: ShellRecentTabItem, target: ShellRecentTabItem) => void;
  readonly onClearInactiveRecentTabs?: () => void;
  readonly onLogout?: () => void;
  readonly onOpenSessionDrawer?: () => void;
  readonly collapsed?: boolean;
  readonly onToggleCollapse?: () => void;
  readonly mode?: "desktop" | "mobile";
  readonly onCloseMobile?: () => void;
}

const PLATFORM_SHORT_LABELS: Readonly<Record<string, string>> = {
  tomato: "番茄小说",
  fanqie: "番茄小说",
  qidian: "起点中文网",
  feilu: "飞卢小说",
  zhihu: "知乎盐选",
  jinjiang: "晋江文学城",
  qimao: "七猫小说",
  hongguo: "红果短剧",
  other: "通用网文",
};

/**
 * 单书次级入口：单书内部导航由工作台自身承担（稿纸 + 右栏 Tab），
 * 顶层左栏只保留「工作流」（节点画布）与「本书设置」两个轻量入口；
 * lore / outline / write / dissect 的 URL 仍然合法，但不再在左栏露出。
 */
interface BookSubEntry {
  readonly zone: BookWorkbenchZone;
  readonly label: string;
  readonly description: string;
  readonly icon: LucideIcon;
}

const BOOK_SUB_ENTRIES: readonly BookSubEntry[] = [
  {
    zone: "workflow",
    label: "工作流",
    description: "节点画布：小说 → 剧本 → 生图/漫剧流水线",
    icon: Workflow,
  },
  {
    zone: "settings",
    label: "本书设置",
    description: "本书规格、节奏与协作设置",
    icon: Settings,
  },
];

/** 「系统工具」折叠组展开状态记忆键。 */
const SYSTEM_FOLD_STORAGE_KEY = "novelfork.shell.systemToolsOpen";

function readStoredSystemFoldOpen(): boolean | null {
  try {
    const value = globalThis.localStorage?.getItem(SYSTEM_FOLD_STORAGE_KEY);
    if (value === "1") return true;
    if (value === "0") return false;
  } catch {
    // 隐私模式等场景下 localStorage 不可用，退回默认值。
  }
  return null;
}

function writeStoredSystemFoldOpen(open: boolean) {
  try {
    globalThis.localStorage?.setItem(SYSTEM_FOLD_STORAGE_KEY, open ? "1" : "0");
  } catch {
    // 写入失败只影响记忆，不影响本次交互。
  }
}

function railIcon(Icon: LucideIcon) {
  return <Icon aria-hidden="true" className="size-5" strokeWidth={1.65} />;
}

function formatBookSubline(book: ShellBookItem): string {
  const parts: string[] = [];
  if (book.platform) {
    parts.push(PLATFORM_SHORT_LABELS[book.platform] ?? book.platform);
  }
  if (typeof book.chapterWordCount === "number" && book.chapterWordCount > 0) {
    parts.push(`${book.chapterWordCount}字/章`);
  }
  return parts.length > 0 ? parts.join(" · ") : "书房创作案头";
}

function resolveEffectiveBookZone(route: ShellRoute): BookWorkbenchZone {
  if (route.kind !== "book") return "write";
  if (route.panel === "settings" || route.zone === "settings") return "settings";
  return route.zone ?? "write";
}

/**
 * 「拆书库」入口的目标书：当前书籍路由优先，其次最近打开的书籍会话，最后书架第一本。
 * 返回 null 表示书架为空，入口降级为空状态引导。
 */
function resolveDissectTargetBookId(
  route: ShellRoute,
  books: readonly ShellBookItem[],
  recentTabs: readonly ShellRecentTabItem[],
  sessions: readonly ShellSessionItem[],
): string | null {
  if (route.kind === "book" && books.some((book) => book.id === route.bookId)) {
    return route.bookId;
  }
  const bookIds = new Set(books.map((book) => book.id));
  for (const entry of resolveRecentNarrators(recentTabs, sessions)) {
    const projectId = entry.session?.projectId;
    if (projectId && bookIds.has(projectId)) return projectId;
  }
  return books[0]?.id ?? null;
}

function ShellRailItem({
  icon,
  label,
  tooltip,
  active = false,
  onClick,
  truncate = false,
  indicator,
  testId,
  className,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly tooltip?: string;
  readonly active?: boolean;
  readonly onClick?: () => void;
  readonly truncate?: boolean;
  readonly indicator?: ReactNode;
  readonly testId?: string;
  readonly className?: string;
}) {
  const item = (
    <button
      type="button"
      data-testid={testId}
      aria-label={label}
      aria-current={active ? "page" : undefined}
      onClick={onClick}
      className={cn(
        "relative flex h-14 w-14 shrink-0 flex-col items-center justify-center gap-1 rounded-md transition-colors motion-reduce:transition-none focus-visible:outline-offset-0",
        active ? "bg-primary/10 text-primary" : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
        className,
      )}
    >
      {active && <span aria-hidden="true" className="absolute bottom-2 left-0 top-2 w-[2px] rounded-r bg-primary" />}
      {icon}
      <span
        className={cn(
          "max-w-full text-2xs",
          truncate ? "truncate px-1 leading-tight" : "whitespace-nowrap leading-none",
          active ? "font-semibold" : "font-medium",
        )}
      >
        {label}
      </span>
      {indicator}
    </button>
  );
  if (!truncate && !tooltip) return item;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{item}</TooltipTrigger>
      <TooltipContent side="right">{tooltip ?? label}</TooltipContent>
    </Tooltip>
  );
}

function NarratorNavButton({
  item,
  active,
  onClick,
  onClose,
  onPin,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  isDragging,
  isDropTarget,
}: {
  readonly item: ShellNavItem & { group: "narrators" };
  readonly active: boolean;
  readonly onClick: () => void;
  readonly onClose?: () => void;
  readonly onPin?: () => void;
  readonly onDragStart?: () => void;
  readonly onDragOver?: () => void;
  readonly onDrop?: () => void;
  readonly onDragEnd?: () => void;
  readonly isDragging?: boolean;
  readonly isDropTarget?: boolean;
}) {
  const { label, unread, working, pinned } = item;
  return (
    <div
      className={cn(
        "group flex items-center rounded-md transition",
        active ? "bg-primary/10 font-medium text-primary" : "text-muted-foreground hover:bg-muted hover:text-foreground",
        isDragging && "opacity-50",
        isDropTarget && "ring-1 ring-primary/60",
      )}
      draggable={Boolean(onDragStart)}
      onDragStart={(event) => {
        if (!onDragStart) return;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", label);
        onDragStart();
      }}
      onDragOver={(event) => {
        if (!onDragOver) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        onDragOver();
      }}
      onDrop={(event) => {
        if (!onDrop) return;
        event.preventDefault();
        onDrop();
      }}
      onDragEnd={onDragEnd}
    >
      {onDragStart ? <GripVertical className="ml-1 size-3 shrink-0 cursor-grab text-muted-foreground/70" aria-hidden="true" /> : null}
      <button
        type="button"
        aria-current={active ? "page" : undefined}
        className="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-1 text-left text-2xs"
        onClick={onClick}
      >
        {pinned && <Pin className="size-3 shrink-0 text-primary" />}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {working && <span className="size-2 shrink-0 animate-pulse rounded-full bg-primary" aria-label="工作中" />}
        {!working && unread && <span className="size-2 shrink-0 rounded-full bg-muted-foreground" aria-label="未读" />}
      </button>
      {onPin ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="size-5 shrink-0 text-muted-foreground hover:text-primary"
          aria-label={`${pinned ? "取消置顶" : "置顶"}最近项 ${label}`}
          title={pinned ? "取消置顶" : "置顶"}
          onClick={onPin}
        >
          <Pin className={cn("size-3", pinned && "fill-current")} />
        </Button>
      ) : null}
      {onClose ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="mr-0.5 size-5 shrink-0 text-muted-foreground"
          aria-label={`关闭最近项 ${label}`}
          onClick={onClose}
        >
          <X />
        </Button>
      ) : null}
    </div>
  );
}

function globalNavIcon(kind: ShellRoute["kind"]) {
  switch (kind) {
    case "search": return Search;
    case "routines": return Wrench;
    case "knowledge": return BookMarked;
    case "scheduled-tasks": return CalendarClock;
    case "learn": return BookOpen;
    case "market": return TrendingUp;
    default: return Settings;
  }
}

export function ShellSidebar({
  route,
  books,
  sessions,
  onNavigate,
  recentTabs = [],
  onRemoveRecentTab,
  onPinRecentTab,
  onMoveRecentTab,
  onClearInactiveRecentTabs,
  onLogout,
  onOpenSessionDrawer,
  collapsed = false,
  onToggleCollapse,
  mode = "desktop",
  onCloseMobile,
}: ShellSidebarProps) {
  const isMobile = mode === "mobile";
  const isCollapsed = !isMobile && collapsed;
  // 「系统工具」折叠组：默认收起，处于系统页路由时自动展开；作者手动开合后记住选择（localStorage）。
  const [systemFoldOpen, setSystemFoldOpenState] = useState(() => {
    const stored = readStoredSystemFoldOpen();
    if (stored !== null) return stored;
    return (
      route.kind === "narrator"
      || route.kind === "sessions"
      || route.kind === "search"
      || route.kind === "routines"
      || route.kind === "knowledge"
      || route.kind === "scheduled-tasks"
      || route.kind === "learn"
    );
  });
  const setSystemFoldOpen = (open: boolean) => {
    setSystemFoldOpenState(open);
    writeStoredSystemFoldOpen(open);
  };
  const [draggedRecentTabKey, setDraggedRecentTabKey] = useState<string | null>(null);
  const [dropTargetRecentTabKey, setDropTargetRecentTabKey] = useState<string | null>(null);

  const items = getShellNavItems({ books, sessions });
  const narratorItems = items.filter((item) => item.group === "narrators");
  const resolvedRecentNarrators = resolveRecentNarrators(recentTabs, sessions)
    .filter((entry) => entry.session?.status === "active");
  const recentNarratorItems = resolvedRecentNarrators.map(({ tab, narratorId, session }) => ({
    id: `recent:${tab.type}:${tab.id}`,
    label: tab.title || session?.title || "未命名叙述者",
    group: "narrators" as const,
    route: { kind: "narrator" as const, sessionId: narratorId },
    unread: session?.unread,
    working: session?.working ?? tab.status === "working",
    pinned: tab.pinned,
  }));
  const effectiveNarratorItems = recentTabs.length > 0 ? recentNarratorItems : narratorItems;
  const visibleNarratorItems = effectiveNarratorItems.slice(0, 5);
  const hiddenNarratorCount = Math.max(0, effectiveNarratorItems.length - visibleNarratorItems.length);
  const recentTabByNarratorId = new Map(
    resolvedRecentNarrators.map((entry) => [entry.narratorId, entry.tab]),
  );
  const recentTabsByKey = new Map(recentTabs.map((tab) => [recentTabKey(tab), tab]));
  const clearRecentDrag = () => {
    setDraggedRecentTabKey(null);
    setDropTargetRecentTabKey(null);
  };

  // 系统工具折叠组收纳的 Runtime 系统入口：学习中心、搜索、套路、知识库、定时任务。
  // 市场风向与设置已提升为一级入口，不在折叠组内。
  const systemGlobalItems = items.filter(
    (item) => item.group === "global" && item.route.kind !== "market" && item.route.kind !== "settings",
  );

  const activeBookZone = resolveEffectiveBookZone(route);
  const activeRouteBookId = route.kind === "book" ? route.bookId : null;

  // 拆书与练笔为全局独立页，不再嵌套进单书工作台
  const dissectActive = route.kind === "dissect";

  const navigateBookZone = (bookId: string, zone: BookWorkbenchZone) => {
    if (zone === "write") {
      onNavigate({ kind: "book", bookId });
      return;
    }
    onNavigate({ kind: "book", bookId, zone });
  };

  const openDissectLibrary = () => {
    onNavigate({ kind: "dissect" });
  };

  return (
    <TooltipProvider>
      <aside
        aria-label="NovelFork 主导航"
        className={cn(
          "flex h-full shrink-0 flex-col bg-secondary/75 transition-[width] duration-200 motion-reduce:transition-none",
          isMobile ? "w-full" : "border-r border-border",
          !isMobile && (isCollapsed ? "w-16" : "w-[212px]"),
        )}
        data-slot="shell-sidebar"
        data-nf-surface="rail"
        data-collapsed={isCollapsed ? "true" : "false"}
        data-testid="shell-sidebar"
      >
        {/* 顶栏：NovelFork 书房台 */}
        {isCollapsed ? (
          <div className="flex items-center justify-center border-b border-border py-1" role="banner">
            <ShellRailItem icon={railIcon(PanelLeftOpen)} label="展开侧栏" onClick={onToggleCollapse} />
          </div>
        ) : (
          <div className="flex items-center justify-between border-b border-border px-2.5 py-2" role="banner">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="nf-display truncate text-sm font-bold tracking-wide text-foreground">NovelFork</span>
              <Badge variant="outline" className="h-4 px-1.5 text-2xs font-medium text-muted-foreground">
                书房台
              </Badge>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={isMobile ? onCloseMobile : onToggleCollapse}
              aria-label={isMobile ? "关闭主导航" : "折叠侧栏"}
              title={isMobile ? "关闭主导航" : "折叠侧栏"}
            >
              <PanelLeftClose className="size-3.5" />
            </Button>
          </div>
        )}

        {/* 主体滚动区 */}
        <div
          className={cn(
            "flex flex-1 flex-col overflow-y-auto",
            isCollapsed ? "items-center gap-1.5 overflow-x-hidden py-2" : "gap-3 px-2 py-2.5",
          )}
        >
          {/* 1. 作品书架：一级入口 + 每本书卡片；点开的书展开「工作流 / 本书设置」两个次级入口 */}
          <section className={cn("flex flex-col", isCollapsed ? "items-center gap-1" : "gap-1.5")} aria-label="作品书架">
            {isCollapsed ? (
              <>
                <ShellRailItem
                  icon={railIcon(BookOpen)}
                  label="作品书架"
                  active={route.kind === "books"}
                  onClick={() => onNavigate({ kind: "books" })}
                />
                {books.map((book) => {
                  const isBookActive = route.kind === "book" && route.bookId === book.id;
                  return (
                    <ShellRailItem
                      key={book.id}
                      icon={<BookCover bookId={book.id} title={book.title} size="xs" />}
                      label={book.title}
                      active={isBookActive}
                      onClick={() => onNavigate({ kind: "book", bookId: book.id })}
                      truncate
                    />
                  );
                })}
                {activeRouteBookId ? (
                  <>
                    <div className="my-0.5 w-8 border-t border-border/70" role="separator" />
                    {BOOK_SUB_ENTRIES.map((entry) => (
                      <ShellRailItem
                        key={entry.zone}
                        testId={`book-zone-${entry.zone}`}
                        icon={railIcon(entry.icon)}
                        label={entry.label}
                        tooltip={`${entry.label} · ${entry.description}`}
                        active={activeBookZone === entry.zone}
                        onClick={() => navigateBookZone(activeRouteBookId, entry.zone)}
                      />
                    ))}
                  </>
                ) : null}
              </>
            ) : (
              <>
                <div className="flex items-center px-1">
                  <button
                    type="button"
                    data-testid="sidebar-books-entry"
                    aria-current={route.kind === "books" ? "page" : undefined}
                    onClick={() => onNavigate({ kind: "books" })}
                    className={cn(
                      "flex min-h-8 items-center rounded-md px-1 text-xs font-bold tracking-wide transition-colors",
                      route.kind === "books" ? "text-primary" : "text-muted-foreground hover:text-primary",
                    )}
                  >
                    作品书架
                  </button>
                </div>

                {books.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    {books.map((book) => {
                      const isBookActive = route.kind === "book" && route.bookId === book.id;
                      const isSettingsActive = isBookActive && activeBookZone === "settings";
                      return (
                        <div
                          key={book.id}
                          data-testid={`shelf-book-card-${book.id}`}
                          className={cn(
                            "rounded-md border p-1.5 transition-colors",
                            isBookActive
                              ? "border-primary bg-card shadow-xs"
                              : "border-border/80 bg-card/40 hover:border-primary/40 hover:bg-card/80",
                          )}
                        >
                          <button
                            type="button"
                            aria-label={book.title}
                            aria-current={isBookActive ? "page" : undefined}
                            onClick={() => onNavigate({ kind: "book", bookId: book.id })}
                            className="flex min-h-8 w-full items-center gap-2 text-left"
                          >
                            <BookCover bookId={book.id} title={book.title} size="xs" />
                            <div className="min-w-0 flex-1">
                              <div className={cn("truncate text-xs", isBookActive ? "font-bold text-foreground" : "font-medium text-foreground/90")}>
                                {book.title}
                              </div>
                              <div className="truncate text-2xs text-muted-foreground">
                                {formatBookSubline(book)}
                              </div>
                            </div>
                          </button>
                          <div className="mt-1 flex items-center justify-between gap-1">
                            <span
                              className={cn(
                                "inline-flex items-center rounded px-1.5 py-0.5 text-2xs font-medium",
                                book.manuscriptImportJobId
                                  ? "bg-warning/15 text-warning"
                                  : "bg-primary/12 text-primary",
                              )}
                            >
                              {book.manuscriptImportJobId ? "导入待确认" : "就绪"}
                            </span>
                            {!isBookActive ? (
                              <button
                                type="button"
                                aria-label={`设置 ${book.title}`}
                                onClick={() => navigateBookZone(book.id, "settings")}
                                className={cn(
                                  "-mx-1 -my-0.5 inline-flex min-h-8 min-w-8 items-center justify-center rounded px-2 text-2xs font-semibold transition-colors",
                                  isSettingsActive
                                    ? "bg-primary/15 text-primary"
                                    : "text-muted-foreground hover:text-primary",
                                )}
                              >
                                本书设置
                              </button>
                            ) : null}
                          </div>
                          {isBookActive ? (
                            <div
                              className="mt-1 flex flex-col gap-0.5 border-t border-border/50 pt-1"
                              data-testid="book-sub-entries"
                            >
                              {BOOK_SUB_ENTRIES.map((entry) => {
                                const Icon = entry.icon;
                                const active = activeBookZone === entry.zone;
                                return (
                                  <Tooltip key={entry.zone}>
                                    <TooltipTrigger asChild>
                                      <button
                                        type="button"
                                        data-testid={`book-zone-${entry.zone}`}
                                        aria-current={active ? "page" : undefined}
                                        onClick={() => navigateBookZone(book.id, entry.zone)}
                                        className={cn(
                                          "relative flex min-h-8 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors duration-150 motion-reduce:transition-none focus-visible:outline-offset-0",
                                          active
                                            ? "bg-primary/10 font-semibold text-primary"
                                            : "text-muted-foreground hover:bg-muted/70 hover:text-foreground",
                                        )}
                                      >
                                        {active && (
                                          <span
                                            aria-hidden="true"
                                            className="absolute bottom-1.5 left-0 top-1.5 w-[2.5px] rounded-r bg-primary"
                                          />
                                        )}
                                        <Icon
                                          aria-hidden="true"
                                          className={cn("size-3.5 shrink-0", active ? "text-primary" : "text-muted-foreground")}
                                          strokeWidth={1.75}
                                        />
                                        <span className="truncate">{entry.label}</span>
                                      </button>
                                    </TooltipTrigger>
                                    <TooltipContent side="right">{entry.description}</TooltipContent>
                                  </Tooltip>
                                );
                              })}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="rounded-md border border-dashed border-border bg-card/40 px-2.5 py-2 text-2xs text-muted-foreground">
                    暂无书籍，点击下方新建作品开书。
                  </div>
                )}

                <button
                  type="button"
                  data-testid="sidebar-create-book"
                  // 跳到书架并直接打开「新建作品」对话框，不让作者再找一次按钮。
                  onClick={() => onNavigate({ kind: "books", create: true })}
                  className="flex min-h-8 w-full items-center justify-center gap-1 rounded-md border border-dashed border-primary/40 bg-primary/5 px-2 py-1 text-2xs font-medium text-primary transition-colors hover:bg-primary/10"
                >
                  <Plus className="size-3" />
                  <span>新建作品</span>
                </button>
              </>
            )}
          </section>

          <div className="border-t border-border/80" />

          {/* 2. 一级常驻入口：市场风向（扫榜开书）与拆书库 */}
          <section className={cn("flex flex-col", isCollapsed ? "items-center gap-0.5" : "gap-0.5")} aria-label="市场与拆书">
            {isCollapsed ? (
              <>
                <ShellRailItem
                  testId="sidebar-market"
                  icon={railIcon(Compass)}
                  label="市场风向"
                  active={route.kind === "market"}
                  onClick={() => onNavigate({ kind: "market" })}
                />
                <ShellRailItem
                  testId="sidebar-dissect-library"
                  icon={railIcon(Feather)}
                  label="拆书与练笔"
                  tooltip="拆书与练笔 · 全局拆书笔记与刻意练笔"
                  active={dissectActive}
                  onClick={openDissectLibrary}
                />
              </>
            ) : (
              <>
                <button
                  type="button"
                  data-testid="sidebar-market"
                  aria-current={route.kind === "market" ? "page" : undefined}
                  onClick={() => onNavigate({ kind: "market" })}
                  className={cn(
                    "flex min-h-8 w-full items-center gap-2 rounded-md border-l-[3px] px-2 py-1.5 text-left text-xs transition-colors duration-150 motion-reduce:transition-none",
                    route.kind === "market"
                      ? "border-primary bg-card font-semibold text-primary shadow-2xs"
                      : "border-transparent text-foreground/85 hover:bg-card/60 hover:text-foreground",
                  )}
                >
                  <Compass className={cn("size-3.5 shrink-0", route.kind === "market" ? "text-primary" : "text-muted-foreground")} strokeWidth={1.75} />
                  <span className="truncate">市场风向</span>
                </button>
                <button
                  type="button"
                  data-testid="sidebar-dissect-library"
                  aria-current={dissectActive ? "page" : undefined}
                  onClick={openDissectLibrary}
                  className={cn(
                    "flex min-h-8 w-full items-center gap-2 rounded-md border-l-[3px] px-2 py-1.5 text-left text-xs transition-colors duration-150 motion-reduce:transition-none",
                    dissectActive
                      ? "border-primary bg-card font-semibold text-primary shadow-2xs"
                      : "border-transparent text-foreground/85 hover:bg-card/60 hover:text-foreground",
                  )}
                >
                  <Feather className={cn("size-3.5 shrink-0", dissectActive ? "text-primary" : "text-muted-foreground")} strokeWidth={1.75} />
                  <span className="truncate">拆书与练笔</span>
                </button>
              </>
            )}
          </section>
        </div>

        {/* 3. 底部：系统工具折叠组（默认收起）+ 设置 / 退出登录 */}
        <nav
          className={cn(
            "flex flex-col gap-1 border-t border-border bg-secondary/90 py-2",
            isCollapsed ? "items-center px-1" : "px-2",
          )}
          aria-label="全局入口"
        >
          {isCollapsed ? (
            <>
              {onOpenSessionDrawer ? (
                <ShellRailItem icon={railIcon(MessageSquareText)} label="对话" onClick={onOpenSessionDrawer} />
              ) : null}
              <ShellRailItem
                icon={railIcon(PackageMinus)}
                label="系统工具"
                active={systemFoldOpen}
                onClick={() => setSystemFoldOpen(!systemFoldOpen)}
              />
              {systemFoldOpen &&
                systemGlobalItems.map((item) => {
                  const Icon = globalNavIcon(item.route.kind);
                  const isActive = isShellNavItemActive(item, route);
                  return (
                    <ShellRailItem
                      key={item.id}
                      icon={railIcon(Icon)}
                      label={item.label}
                      active={isActive}
                      onClick={() => onNavigate(item.route)}
                    />
                  );
                })}
              <ShellRailItem
                icon={railIcon(Settings)}
                label="设置"
                active={route.kind === "settings"}
                onClick={() => onNavigate({ kind: "settings" })}
              />
              {onLogout ? (
                <ShellRailItem icon={railIcon(LogOut)} label="退出登录" onClick={onLogout} className="hover:text-destructive" />
              ) : null}
            </>
          ) : (
            <>
              <button
                type="button"
                aria-expanded={systemFoldOpen}
                data-testid="system-tools-fold-toggle"
                onClick={() => setSystemFoldOpen(!systemFoldOpen)}
                className="flex min-h-8 w-full items-center justify-between rounded-md px-2 py-1 text-2xs font-semibold text-muted-foreground transition-colors duration-150 hover:bg-card/60 hover:text-foreground motion-reduce:transition-none"
              >
                <span className="inline-flex items-center gap-1.5">
                  <PackageMinus className="size-3.5" />
                  <span>系统工具</span>
                </span>
                {systemFoldOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              </button>

              {systemFoldOpen && (
                <div className="space-y-1.5 rounded-md bg-card/50 p-1.5" data-testid="system-tools-fold-body">
                  {/* 独立叙述者会话收纳于此 */}
                  <div className="space-y-0.5">
                    <div className="flex items-center justify-between px-1.5 py-0.5">
                      <span className="text-2xs font-semibold text-muted-foreground">独立叙述者会话</span>
                      <div className="flex items-center gap-0.5">
                        {recentNarratorItems.length > 0 && onClearInactiveRecentTabs ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            className="size-4 text-muted-foreground hover:text-primary"
                            onClick={onClearInactiveRecentTabs}
                            title="清理不活跃最近标签"
                            aria-label="清理不活跃最近标签"
                          >
                            <Trash2 className="size-3" />
                          </Button>
                        ) : null}
                        {onOpenSessionDrawer ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            className="size-4 text-muted-foreground hover:text-primary"
                            onClick={onOpenSessionDrawer}
                            title="打开对话列表"
                            aria-label="打开对话列表"
                          >
                            <PanelRightOpen className="size-3" />
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          className="size-4 text-muted-foreground hover:text-primary"
                          onClick={() => onNavigate({ kind: "sessions", create: true })}
                          title="新建叙述者"
                          aria-label="新建叙述者"
                        >
                          <Plus className="size-3" />
                        </Button>
                      </div>
                    </div>
                    {visibleNarratorItems.map((item) => {
                      const tab = recentTabByNarratorId.get(item.route.sessionId);
                      return (
                        <NarratorNavButton
                          key={item.id}
                          item={item as ShellNavItem & { group: "narrators" }}
                          active={isShellNavItemActive(item, route)}
                          onClick={() => onNavigate(item.route)}
                          onClose={tab && onRemoveRecentTab ? () => onRemoveRecentTab(tab) : undefined}
                          onPin={tab && onPinRecentTab ? () => onPinRecentTab(tab, !tab.pinned) : undefined}
                          onDragStart={tab && onMoveRecentTab ? () => setDraggedRecentTabKey(recentTabKey(tab)) : undefined}
                          onDragOver={tab && onMoveRecentTab ? () => {
                            const source = draggedRecentTabKey ? recentTabsByKey.get(draggedRecentTabKey) : undefined;
                            if (source && source.pinned === tab.pinned) setDropTargetRecentTabKey(recentTabKey(tab));
                            else setDropTargetRecentTabKey(null);
                          } : undefined}
                          onDrop={tab && onMoveRecentTab ? () => {
                            const source = draggedRecentTabKey ? recentTabsByKey.get(draggedRecentTabKey) : undefined;
                            if (source && source.pinned === tab.pinned && recentTabKey(source) !== recentTabKey(tab)) {
                              onMoveRecentTab(source, tab);
                            }
                            clearRecentDrag();
                          } : undefined}
                          onDragEnd={clearRecentDrag}
                          isDragging={Boolean(tab && draggedRecentTabKey === recentTabKey(tab))}
                          isDropTarget={Boolean(tab && dropTargetRecentTabKey === recentTabKey(tab))}
                        />
                      );
                    })}
                    {hiddenNarratorCount > 0 ? (
                      <p className="px-2 text-2xs text-muted-foreground">还有 {hiddenNarratorCount} 个对话</p>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => onNavigate({ kind: "sessions" })}
                      className="flex min-h-8 w-full items-center rounded px-2 py-1 text-left text-2xs font-medium text-primary hover:bg-primary/10"
                    >
                      查看全部叙述者
                    </button>
                  </div>

                  <div className="border-t border-border/60 pt-1">
                    {systemGlobalItems.map((item) => {
                      const Icon = globalNavIcon(item.route.kind);
                      const isActive = isShellNavItemActive(item, route);
                      return (
                        <button
                          key={item.id}
                          type="button"
                          aria-current={isActive ? "page" : undefined}
                          onClick={() => onNavigate(item.route)}
                          className={cn(
                            "flex min-h-8 w-full items-center gap-2 rounded px-2 py-1 text-left text-2xs transition-colors duration-150 motion-reduce:transition-none",
                            isActive
                              ? "bg-primary/10 font-medium text-primary"
                              : "text-muted-foreground hover:bg-muted hover:text-foreground",
                          )}
                        >
                          <Icon className="size-3.5 shrink-0" />
                          <span className="truncate">{item.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="flex items-center justify-between gap-1 pt-0.5">
                <button
                  type="button"
                  aria-current={route.kind === "settings" ? "page" : undefined}
                  onClick={() => onNavigate({ kind: "settings" })}
                  className={cn(
                    "inline-flex min-h-8 flex-1 items-center gap-1.5 rounded-md px-2 py-1 text-2xs transition-colors duration-150 motion-reduce:transition-none",
                    route.kind === "settings"
                      ? "bg-primary/10 font-semibold text-primary"
                      : "text-muted-foreground hover:bg-card/60 hover:text-foreground",
                  )}
                >
                  <Settings className="size-3.5 shrink-0" />
                  <span>设置</span>
                </button>
                {onLogout ? (
                  <button
                    type="button"
                    aria-label="退出登录"
                    title="退出登录"
                    onClick={onLogout}
                    className="inline-flex min-h-8 min-w-8 items-center gap-1 rounded-md px-2 py-1 text-2xs text-muted-foreground transition-colors duration-150 hover:bg-destructive/10 hover:text-destructive motion-reduce:transition-none"
                  >
                    <LogOut className="size-3.5 shrink-0" />
                    <span>退出</span>
                  </button>
                ) : null}
              </div>
            </>
          )}
        </nav>
      </aside>
    </TooltipProvider>
  );
}
