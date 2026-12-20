/**
 * A3 统一搜索面板（UnifiedSearchDialog）
 *
 * 一个入口承接三种模式：
 * 1. `search`（默认）：搜当前作品（章节号/标题/正文片段、角色别名/地点/设定/大纲/伏笔、有效记忆、地图、媒体）、
 *    本书已绑定叙述者对话记录、以及单独标明范围的 Runtime 全局知识库；支持显式切换跨作品并逐书鉴权。
 * 2. `files`（Ctrl+P）：快速打开文件与设定条目（fuzzysort 模糊匹配）。
 * 3. `commands`（Ctrl+Shift+P）：执行工作台命令。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import fuzzysort from "fuzzysort";
import {
  AlertTriangle,
  BookOpen,
  Brain,
  Check,
  Command,
  CornerUpLeft,
  Database,
  FileSearch,
  FileText,
  Globe,
  Image as ImageIcon,
  Layers,
  Loader2,
  Map as MapIcon,
  MessageSquare,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import type { PaletteCommand } from "../command-palette";
import { HighlightedText } from "./highlight";
import { useSearchReturnHistory } from "./return-origin";
import type {
  SearchResultGroupKey,
  SearchResultScopeKind,
  UnifiedSearchDialogProps,
  UnifiedSearchMode,
  UnifiedSearchResultItem,
} from "./types";
import { useUnifiedSearch } from "./use-unified-search";

function GroupIcon({ groupKey }: { groupKey: SearchResultGroupKey }) {
  const cls = "h-3.5 w-3.5 shrink-0";
  switch (groupKey) {
    case "chapter":
      return <BookOpen className={cls} aria-hidden="true" />;
    case "entry":
      return <Sparkles className={cls} aria-hidden="true" />;
    case "memory":
      return <Brain className={cls} aria-hidden="true" />;
    case "map":
      return <MapIcon className={cls} aria-hidden="true" />;
    case "media":
      return <ImageIcon className={cls} aria-hidden="true" />;
    case "sessions":
      return <MessageSquare className={cls} aria-hidden="true" />;
    case "knowledge":
      return <Database className={cls} aria-hidden="true" />;
  }
}

function scopeBadgeClasses(scopeKind: SearchResultScopeKind): string {
  switch (scopeKind) {
    case "current-book":
      return "bg-primary/10 text-primary border-primary/20";
    case "cross-book":
      return "bg-info/15 text-info border-info/30";
    case "book-session":
      return "bg-secondary text-secondary-foreground border-border";
    case "global-knowledge":
      return "bg-warning/15 text-warning border-warning/30";
  }
}

function loadMoreButtonLabel(groupKey: SearchResultGroupKey, itemCount: number): string {
  if (groupKey === "sessions") {
    return itemCount === 0
      ? "当前页无本书绑定对话，继续检索更早会话记录"
      : "加载更多对话记录";
  }
  if (groupKey === "knowledge") {
    return "加载更多全局知识库结果";
  }
  return "加载更多作品命中结果";
}

export function UnifiedSearchDialog({
  open,
  onClose,
  bookId = null,
  bookTitle,
  initialMode = "search",
  initialQuery = "",
  fileCommands = [],
  ideCommands = [],
  availableBooks,
  requestJson,
  fetchImpl,
  debounceMs = 180,
  pageSize = 30,
  onNavigate,
  captureOrigin,
  onRestoreOrigin,
  returnHistory: externalReturnHistory,
}: UnifiedSearchDialogProps) {
  const internalReturnHistory = useSearchReturnHistory();
  const returnHistory = externalReturnHistory ?? internalReturnHistory;

  const search = useUnifiedSearch({
    open,
    bookId,
    bookTitle,
    initialMode,
    initialQuery,
    availableBooks,
    requestJson,
    fetchImpl,
    debounceMs,
    pageSize,
  });

  const { mode, setMode, query, setQuery } = search;

  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // 文件 / 命令模式的客户端过滤（与原 CommandPalette 行为兼容）
  const filteredCommands = useMemo<PaletteCommand[]>(() => {
    if (mode === "search") return [];
    const source = mode === "files" ? fileCommands : ideCommands;
    const trimmed = query.trim();
    if (!trimmed) return [...source];
    const q = trimmed.toLowerCase();

    if (mode === "files") {
      const scored: Array<{ cmd: PaletteCommand; score: number }> = [];
      for (const cmd of source) {
        const res = fuzzysort.single(q, cmd.label);
        if (res !== null) {
          scored.push({ cmd, score: res.score });
        }
      }
      scored.sort((a, b) => b.score - a.score);
      return scored.map((s) => s.cmd);
    }

    return source.filter(
      (cmd) =>
        cmd.label.toLowerCase().includes(q) ||
        (cmd.category?.toLowerCase().includes(q) ?? false),
    );
  }, [mode, query, fileCommands, ideCommands]);

  const activeListLength =
    mode === "search" ? search.flatItems.length : filteredCommands.length;

  // 打开或切换模式时聚焦输入框并重置选中索引
  useEffect(() => {
    if (!open) return;
    setSelectedIndex(0);
    const raf =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(() => inputRef.current?.focus())
        : null;
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(raf);
      }
    };
  }, [open, mode]);

  // 查询词变更时回到首项，列表缩短时夹紧索引
  useEffect(() => {
    setSelectedIndex(0);
  }, [query, search.scopeMode, search.includeKnowledge]);

  useEffect(() => {
    setSelectedIndex((prev) => Math.min(prev, Math.max(0, activeListLength - 1)));
  }, [activeListLength]);

  // 键盘移动时自动滚入可视区域
  useEffect(() => {
    if (!open || !listRef.current) return;
    const activeEl = listRef.current.querySelector<HTMLElement>("[data-active='true']");
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [open, selectedIndex]);

  // 映射扁平索引查找表（O(1) 获取每个搜索项的全局序号）
  const itemIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    search.flatItems.forEach((item, idx) => {
      map.set(item.uid, idx);
    });
    return map;
  }, [search.flatItems]);

  const activateSearchItem = useCallback(
    (item: UnifiedSearchResultItem) => {
      if (captureOrigin) {
        const origin = captureOrigin();
        if (origin) {
          returnHistory.pushOrigin(origin);
        }
      }
      onClose();
      void onNavigate?.(item.target);
    },
    [captureOrigin, returnHistory, onClose, onNavigate],
  );

  const activateCommandItem = useCallback(
    (cmd: PaletteCommand) => {
      onClose();
      cmd.execute();
    },
    [onClose],
  );

  const handleReturnOrigin = useCallback(() => {
    if (!onRestoreOrigin || !returnHistory.canReturn) return;
    const snapshot = returnHistory.popOrigin();
    if (snapshot) {
      onClose();
      void onRestoreOrigin(snapshot);
    }
  }, [onRestoreOrigin, returnHistory, onClose]);

  const executeCurrentSelection = useCallback(() => {
    if (mode === "search") {
      const item = search.flatItems[selectedIndex];
      if (item) activateSearchItem(item);
      return;
    }
    const cmd = filteredCommands[selectedIndex];
    if (cmd) activateCommandItem(cmd);
  }, [
    mode,
    search.flatItems,
    filteredCommands,
    selectedIndex,
    activateSearchItem,
    activateCommandItem,
  ]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // 模式切换热键（打开面板期间仍可一键切模式）
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (lower === "p" && e.shiftKey) {
          e.preventDefault();
          setMode("commands");
          return;
        }
        if (lower === "p" && !e.shiftKey) {
          e.preventDefault();
          setMode("files");
          return;
        }
        if (lower === "k" || (lower === "f" && e.shiftKey)) {
          e.preventDefault();
          setMode("search");
          return;
        }
      }

      // Alt+Left 一键回到跳转前原位置
      if (e.altKey && e.key === "ArrowLeft" && returnHistory.canReturn && onRestoreOrigin) {
        e.preventDefault();
        handleReturnOrigin();
        return;
      }

      switch (e.key) {
        case "ArrowDown": {
          e.preventDefault();
          if (activeListLength > 0) {
            setSelectedIndex((i) => (i + 1) % activeListLength);
          }
          break;
        }
        case "ArrowUp": {
          e.preventDefault();
          if (activeListLength > 0) {
            setSelectedIndex((i) => (i - 1 + activeListLength) % activeListLength);
          }
          break;
        }
        case "Home": {
          if (e.ctrlKey || e.altKey) {
            e.preventDefault();
            setSelectedIndex(0);
          }
          break;
        }
        case "End": {
          if (e.ctrlKey || e.altKey) {
            e.preventDefault();
            if (activeListLength > 0) {
              setSelectedIndex(activeListLength - 1);
            }
          }
          break;
        }
        case "Enter": {
          // 焦点落在显式按钮（如「加载更多」「跨作品切换」）上时尊重按钮自身激活
          const targetTag = (e.target as HTMLElement | null)?.tagName;
          if (targetTag === "BUTTON") return;
          e.preventDefault();
          executeCurrentSelection();
          break;
        }
        case "Escape": {
          e.preventDefault();
          onClose();
          break;
        }
      }
    },
    [
      activeListLength,
      executeCurrentSelection,
      handleReturnOrigin,
      onClose,
      onRestoreOrigin,
      returnHistory.canReturn,
      setMode,
    ],
  );

  if (!open) return null;

  const placeholder =
    mode === "commands"
      ? "输入工作台命令..."
      : mode === "files"
        ? "输入文件名或作品基础设定快速打开..."
        : search.scopeMode === "cross-book"
          ? "跨作品搜索章节号、正文、角色别名、设定、记忆与绑定会话..."
          : bookTitle
            ? `搜索《${bookTitle}》的章号、正文、角色别名、设定、记忆、地图与对话...`
            : "搜索章节正文、角色设定、有效记忆、对话与知识库...";

  const modeTabs: Array<{
    id: UnifiedSearchMode;
    label: string;
    shortcut: string;
    icon: React.ReactNode;
  }> = [
    {
      id: "search",
      label: "统一搜索",
      shortcut: "Ctrl+K",
      icon: <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />,
    },
    {
      id: "files",
      label: "快速打开",
      shortcut: "Ctrl+P",
      icon: <FileSearch className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />,
    },
    {
      id: "commands",
      label: "命令",
      shortcut: "Ctrl+Shift+P",
      icon: <Command className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />,
    },
  ];

  const hasQuery = query.trim().length > 0;
  const hasAnySearchItems = search.flatItems.length > 0 || search.groups.length > 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="统一搜索与命令面板"
      data-testid="unified-search-dialog"
      className="fixed inset-0 z-50 flex items-start justify-center bg-background/70 px-3 pt-[10vh] backdrop-blur-[1px]"
      onClick={onClose}
      onKeyDown={handleKeyDown}
    >
      <div
        className="flex max-h-[78vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 顶层模式栏 + 回到原位置动作（所有交互热区 ≥ 32px） */}
        <div className="flex flex-wrap items-center justify-between gap-1 border-b border-border bg-muted/30 px-2 py-1.5">
          <div role="tablist" aria-label="面板模式" className="flex items-center gap-0.5">
            {modeTabs.map((tab) => {
              const active = mode === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`unified-search-mode-${tab.id}`}
                  onClick={() => setMode(tab.id)}
                  className={`inline-flex min-h-8 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none ${
                    active
                      ? "bg-card text-foreground shadow-sm"
                      : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                  }`}
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                  <kbd className="hidden rounded border border-border bg-background/80 px-1 py-0.5 font-mono text-2xs text-muted-foreground sm:inline">
                    {tab.shortcut}
                  </kbd>
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-1">
            {returnHistory.canReturn && onRestoreOrigin && returnHistory.latestOrigin && (
              <button
                type="button"
                onClick={handleReturnOrigin}
                data-testid="unified-search-return-origin"
                title={`回到原位置：${returnHistory.latestOrigin.label} (Alt+←)`}
                className="inline-flex min-h-8 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-primary transition-colors duration-150 ease-out hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
              >
                <CornerUpLeft className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="max-w-[10rem] truncate">
                  回到：{returnHistory.latestOrigin.label}
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭搜索面板"
              data-testid="unified-search-close"
              className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 ease-out hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* 搜索输入框 */}
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            role="searchbox"
            aria-label={placeholder}
            data-testid="unified-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={placeholder}
            className="min-h-8 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
          {mode === "search" && search.loading && (
            <Loader2
              data-testid="unified-search-loading"
              className="h-4 w-4 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
              aria-label="正在检索"
            />
          )}
          {query.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              aria-label="清空输入"
              data-testid="unified-search-clear"
              className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 ease-out hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
          {mode === "search" && hasQuery && (
            <button
              type="button"
              onClick={search.refresh}
              aria-label="刷新搜索结果"
              title="重新查询最新正文与设定"
              data-testid="unified-search-refresh"
              className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 ease-out hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>

        {/* 统一搜索范围控制栏（默认仅当前作品，跨作品须显式切换） */}
        {mode === "search" && (
          <div className="flex flex-col gap-1.5 border-b border-border bg-muted/20 px-3 py-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1" role="group" aria-label="作品检索范围">
                <button
                  type="button"
                  aria-pressed={search.scopeMode === "current-book"}
                  data-testid="search-scope-current-book"
                  onClick={() => search.setScopeMode("current-book")}
                  className={`inline-flex min-h-8 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none ${
                    search.scopeMode === "current-book"
                      ? "bg-primary/15 text-primary"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground"
                  }`}
                >
                  <BookOpen className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    当前作品{bookTitle ? `：《${bookTitle}》` : bookId ? "" : "（未打开作品）"}
                  </span>
                </button>
                <button
                  type="button"
                  aria-pressed={search.scopeMode === "cross-book"}
                  data-testid="search-scope-cross-book"
                  onClick={() => search.setScopeMode("cross-book")}
                  className={`inline-flex min-h-8 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none ${
                    search.scopeMode === "cross-book"
                      ? "bg-info/15 text-info"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground"
                  }`}
                >
                  <Layers className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>跨作品检索</span>
                </button>
              </div>

              <button
                type="button"
                aria-pressed={search.includeKnowledge}
                data-testid="search-toggle-knowledge"
                onClick={() => search.setIncludeKnowledge(!search.includeKnowledge)}
                className={`inline-flex min-h-8 items-center gap-1.5 rounded-md px-2.5 text-xs transition-colors duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none ${
                  search.includeKnowledge
                    ? "bg-warning/15 font-medium text-warning"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground"
                }`}
                title="Runtime 全局知识库跨越作品共享，结果将单独标明全局范围"
              >
                <Globe className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>含全局知识库</span>
              </button>
            </div>

            {/* 显式开启跨作品时的逐书选择面板 */}
            {search.scopeMode === "cross-book" && (
              <div
                data-testid="search-cross-book-selector"
                className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-1.5"
              >
                <span className="text-2xs text-muted-foreground">逐书鉴权范围：</span>
                {search.loadingCrossBooks ? (
                  <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
                    <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
                    加载已授权作品...
                  </span>
                ) : search.crossBooks.length === 0 ? (
                  <span className="text-2xs text-muted-foreground">暂无可检索作品</span>
                ) : (
                  <>
                    {search.crossBooks.map((b) => {
                      const checked = search.selectedCrossBookIds.includes(b.id);
                      return (
                        <button
                          key={b.id}
                          type="button"
                          aria-pressed={checked}
                          data-testid={`search-cross-book-option-${b.id}`}
                          onClick={() => search.toggleCrossBook(b.id)}
                          className={`inline-flex min-h-8 items-center gap-1 rounded-md border px-2 text-xs transition-colors duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none ${
                            checked
                              ? "border-info/40 bg-info/10 font-medium text-foreground"
                              : "border-border bg-background text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {checked && <Check className="h-3 w-3 text-info" aria-hidden="true" />}
                          <span className="max-w-[10rem] truncate">{b.title}</span>
                        </button>
                      );
                    })}
                    {search.selectedCrossBookIds.length < search.crossBooks.length && (
                      <button
                        type="button"
                        onClick={search.selectAllCrossBooks}
                        data-testid="search-cross-book-select-all"
                        className="inline-flex min-h-8 items-center rounded-md px-2 text-2xs font-medium text-primary hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        全选 ({search.crossBooks.length})
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        )}

        {/* 来源不可用提示横幅（与「零结果」严格分开） */}
        {mode === "search" && search.unavailableNotices.length > 0 && (
          <div
            role="status"
            data-testid="search-unavailable-banner"
            className="border-b border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="font-medium">
                  部分检索来源暂不可用（已隔离，未混入未验证结果）：
                </div>
                <ul className="list-disc space-y-0.5 pl-4 text-2xs">
                  {search.unavailableNotices.map((notice) => (
                    <li key={notice.id}>
                      <span className="font-medium">{notice.label}</span>
                      {notice.reason ? `：${notice.reason}` : ""}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        )}

        {/* 主列表容器 */}
        <div
          ref={listRef}
          role="listbox"
          aria-label={mode === "search" ? "搜索结果" : mode === "files" ? "文件列表" : "命令列表"}
          className="min-h-[12rem] flex-1 overflow-y-auto"
        >
          {mode === "search" ? (
            !hasQuery ? (
              <div
                data-testid="unified-search-idle"
                className="flex flex-col items-center justify-center gap-1.5 px-6 py-10 text-center"
              >
                <p className="text-sm font-medium text-foreground">
                  输入关键词检索{search.scopeMode === "cross-book" ? "已选作品" : "当前作品"}
                </p>
                <p className="max-w-md text-xs text-muted-foreground">
                  支持搜章节号（如「第2章」）、正文原句、角色中文名与别名、地点设定、大纲伏笔、有效记忆、地图、媒体资产及本书对话记录。
                </p>
              </div>
            ) : search.scopeMode === "cross-book" && search.selectedCrossBookIds.length === 0 && !search.includeKnowledge ? (
              <div
                data-testid="unified-search-no-books-selected"
                className="px-6 py-10 text-center text-sm text-muted-foreground"
              >
                请在上方至少勾选一部已授权作品，或开启「含全局知识库」进行检索。
              </div>
            ) : search.loading && !hasAnySearchItems ? (
              <div
                data-testid="unified-search-skeleton"
                className="flex items-center justify-center gap-2 px-6 py-10 text-sm text-muted-foreground"
              >
                <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
                <span>正在服务端检索匹配内容...</span>
              </div>
            ) : !hasAnySearchItems && search.hasSearched ? (
              <div
                data-testid="unified-search-empty"
                className="flex flex-col items-center justify-center gap-1 px-6 py-10 text-center"
              >
                {search.unavailableNotices.length > 0 ? (
                  <>
                    <p className="text-sm font-medium text-foreground">
                      可用来源未找到与「{query.trim()}」匹配的结果
                    </p>
                    <p className="text-xs text-muted-foreground">
                      上方列出的不可用来源尚未完成检索，这不代表那些来源中一定没有内容。
                    </p>
                  </>
                ) : (
                  <>
                    <p className="text-sm font-medium text-foreground">
                      未找到与「{query.trim()}」匹配的结果
                    </p>
                    <p className="text-xs text-muted-foreground">
                      可尝试更换角色别名、缩短原句片段，或切换到「跨作品检索」。
                    </p>
                  </>
                )}
              </div>
            ) : (
              <div className="divide-y divide-border/60">
                {search.groups.map((group) => (
                  <section
                    key={group.key}
                    aria-label={group.label}
                    data-testid={`search-group-${group.key}`}
                    className="py-1"
                  >
                    {/* 分组头 */}
                    <div className="sticky top-0 z-10 flex items-center justify-between gap-2 bg-popover/95 px-3 py-1.5 backdrop-blur-sm">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="text-muted-foreground">
                          <GroupIcon groupKey={group.key} />
                        </span>
                        <span className="text-xs font-semibold text-foreground">{group.label}</span>
                        <span className="tabular-nums text-2xs text-muted-foreground">
                          ({group.items.length})
                        </span>
                        <span className="hidden truncate text-2xs text-muted-foreground sm:inline">
                          · {group.scopeDescription}
                        </span>
                      </div>
                      <span
                        className={`shrink-0 rounded border px-1.5 py-0.5 text-2xs font-medium ${scopeBadgeClasses(group.scopeKind)}`}
                      >
                        {group.scopeKind === "global-knowledge"
                          ? "全局范围"
                          : group.scopeKind === "book-session"
                            ? "可信会话绑定"
                            : group.scopeKind === "cross-book"
                              ? "跨作品逐书鉴权"
                              : "本书范围"}
                      </span>
                    </div>

                    {/* 分组结果项 */}
                    <div>
                      {group.items.map((item) => {
                        const globalIndex = itemIndexMap.get(item.uid) ?? -1;
                        const isActive = globalIndex === selectedIndex;
                        return (
                          <div
                            key={item.uid}
                            role="option"
                            aria-selected={isActive}
                            data-active={isActive}
                            data-testid={`search-result-item-${item.groupKey}`}
                            onClick={() => activateSearchItem(item)}
                            onMouseEnter={() => {
                              if (globalIndex >= 0) setSelectedIndex(globalIndex);
                            }}
                            className={`cursor-pointer px-3 py-2 transition-colors duration-150 ease-out motion-reduce:transition-none ${
                              isActive
                                ? "bg-accent text-accent-foreground"
                                : "text-foreground hover:bg-accent/50"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <HighlightedText
                                  text={item.title}
                                  query={query}
                                  className="truncate text-sm font-medium"
                                />
                                {item.badges.map((badge, bIdx) => (
                                  <span
                                    key={bIdx}
                                    className="shrink-0 rounded bg-muted px-1.5 py-0.5 tabular-nums text-2xs text-muted-foreground"
                                  >
                                    {badge}
                                  </span>
                                ))}
                              </div>
                              <span
                                data-testid="search-item-scope-badge"
                                className={`shrink-0 rounded border px-1.5 py-0.5 text-2xs ${scopeBadgeClasses(item.scopeKind)}`}
                              >
                                {item.scopeBadge}
                              </span>
                            </div>
                            {item.snippet && (
                              <div className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                                <HighlightedText text={item.snippet} query={query} />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {/* 分组独立分页按钮 */}
                    {group.hasMore && group.loadMore && (
                      <div className="px-3 py-1.5">
                        <button
                          type="button"
                          disabled={group.loadingMore}
                          data-testid={`search-load-more-${group.key}`}
                          onClick={group.loadMore}
                          className="inline-flex min-h-8 w-full items-center justify-center gap-1.5 rounded-md border border-border bg-muted/40 px-3 text-xs font-medium text-foreground transition-colors duration-150 ease-out hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 motion-reduce:transition-none"
                        >
                          {group.loadingMore && (
                            <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
                          )}
                          <span>
                            {group.loadingMore
                              ? "正在加载下一页..."
                              : loadMoreButtonLabel(group.key, group.items.length)}
                          </span>
                        </button>
                      </div>
                    )}
                  </section>
                ))}
              </div>
            )
          ) : (
            /* 文件快速打开（files）与命令面板（commands）模式 */
            <div>
              {filteredCommands.length === 0 ? (
                <div
                  data-testid="unified-palette-empty"
                  className="px-4 py-8 text-center text-sm text-muted-foreground"
                >
                  无匹配{mode === "files" ? "文件或设定" : "命令"}
                </div>
              ) : (
                filteredCommands.map((cmd, index) => {
                  const isActive = index === selectedIndex;
                  return (
                    <div
                      key={cmd.id}
                      role="option"
                      aria-selected={isActive}
                      data-active={isActive}
                      data-testid={`palette-item-${mode}`}
                      onClick={() => activateCommandItem(cmd)}
                      onMouseEnter={() => setSelectedIndex(index)}
                      className={`flex min-h-9 cursor-pointer items-center justify-between gap-2 px-3 py-2 text-sm transition-colors duration-150 ease-out motion-reduce:transition-none ${
                        isActive
                          ? "bg-accent text-accent-foreground"
                          : "text-foreground hover:bg-accent/50"
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        {mode === "files" ? (
                          <FileText
                            className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                        ) : (
                          <Command
                            className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                        )}
                        <HighlightedText
                          text={cmd.label}
                          query={query}
                          className="truncate"
                        />
                        {cmd.category && (
                          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                            {cmd.category}
                          </span>
                        )}
                      </div>
                      {cmd.shortcut && (
                        <kbd className="ml-2 shrink-0 rounded border border-border bg-background px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                          {cmd.shortcut}
                        </kbd>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>

        {/* 底部键盘操作提示栏 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/30 px-3 py-1.5 text-2xs text-muted-foreground">
          <div className="flex flex-wrap items-center gap-3">
            <span>
              <kbd className="rounded border border-border bg-background px-1 font-mono">↑↓</kbd>{" "}
              选择
            </span>
            <span>
              <kbd className="rounded border border-border bg-background px-1 font-mono">Enter</kbd>{" "}
              {mode === "commands" ? "执行" : "定位跳转"}
            </span>
            <span>
              <kbd className="rounded border border-border bg-background px-1 font-mono">Esc</kbd>{" "}
              关闭
            </span>
            {returnHistory.canReturn && onRestoreOrigin && (
              <span>
                <kbd className="rounded border border-border bg-background px-1 font-mono">
                  Alt+←
                </kbd>{" "}
                回到原位置
              </span>
            )}
          </div>
          <span className="tabular-nums">
            {mode === "search"
              ? hasQuery
                ? `共 ${search.flatItems.length} 条当前可见命中`
                : "服务端增量检索 · 不拉取全书"
              : `共 ${filteredCommands.length} 项`}
          </span>
        </div>
      </div>
    </div>
  );
}
