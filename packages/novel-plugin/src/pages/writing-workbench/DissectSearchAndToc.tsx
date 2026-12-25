/**
 * 个人拆书库跨书全文检索面板（DissectLibrarySearchView）+ 千章级虚拟滚动目录（VirtualChapterToc）：
 * - 对接 GET /api/novelfork/study/dissect-library/search?q=...&kind=all|novel|knowledge&limit=30；
 * - 防抖 + AbortController + 递增序号丢弃过期结果，绝不在前端下载全库正文；
 * - 支持关键词高亮、上下方向键/回车/Esc 键盘操作、truncated 截断提示、无归属书的跨书横评笔记打开；
 * - VirtualChapterToc 采用定高窗口虚拟化渲染，千章以上目录仅挂载可视区约 20 行 DOM，附章号直达。
 */

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  AlertCircle,
  ArrowLeft,
  BookOpenText,
  CornerDownLeft,
  FileSearch,
  FileText,
  Loader2,
  Scale,
  Search,
  Sparkles,
  X,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { DissectChapterSummaryMetric } from "../../engine/dissect-library/dissect-library";
import type { DissectSearchHit } from "../../engine/dissect-library/search";

export type DissectSearchKind = "all" | "novel" | "knowledge";

interface SearchResponse {
  readonly hits: readonly DissectSearchHit[];
  readonly truncated: boolean;
}

const HIT_TYPE_META: Readonly<
  Record<DissectSearchHit["type"], { readonly label: string; readonly cls: string }>
> = {
  source: { label: "正文", cls: "border-primary/35 bg-primary/10 text-primary" },
  annotation: { label: "精读批注", cls: "border-success/35 bg-success/10 text-success" },
  technique: { label: "技法报告", cls: "border-border bg-secondary text-foreground" },
  note: { label: "研究笔记", cls: "border-warning/35 bg-warning/10 text-warning" },
};

/** 安全纯文本关键词高亮（不用 innerHTML，防 XSS）。 */
export function highlightKeywordNodes(text: string, keyword: string): ReactNode {
  const q = keyword.trim();
  if (!q) return text;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const regex = new RegExp(`(${escaped})`, "giu");
  const parts = text.split(regex);
  if (parts.length <= 1) return text;
  const lower = q.toLowerCase();
  return parts.map((part, idx) =>
    part.toLowerCase() === lower ? (
      <mark key={idx} className="rounded-xs bg-primary/20 px-0.5 font-medium text-foreground">
        {part}
      </mark>
    ) : (
      <span key={idx}>{part}</span>
    ),
  );
}

export interface DissectLibrarySearchViewProps {
  readonly base: string;
  readonly query: string;
  readonly kind: DissectSearchKind;
  readonly returnLabel?: string | null;
  readonly fetchJson: (path: string, init?: RequestInit) => Promise<unknown>;
  readonly onQueryChange: (next: string) => void;
  readonly onKindChange: (next: DissectSearchKind) => void;
  readonly onSelectHit: (hit: DissectSearchHit, activeKeyword: string) => void;
  readonly onReturnReading?: () => void;
}

export function DissectLibrarySearchView({
  base,
  query,
  kind,
  returnLabel,
  fetchJson,
  onQueryChange,
  onKindChange,
  onSelectHit,
  onReturnReading,
}: DissectLibrarySearchViewProps) {
  const [debouncedQuery, setDebouncedQuery] = useState(() => query.trim());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{
    readonly q: string;
    readonly kind: DissectSearchKind;
    readonly hits: readonly DissectSearchHit[];
    readonly truncated: boolean;
  } | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const seqRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // 防抖输入（清空时立即重置）
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      seqRef.current += 1;
      setDebouncedQuery("");
      setResult(null);
      setError(null);
      setLoading(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmed);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [query]);

  // 发起真实服务端跨书检索，带 AbortController 与请求序号防竞态
  useEffect(() => {
    if (!debouncedQuery) return;
    const seq = ++seqRef.current;
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    const qs = new URLSearchParams({
      q: debouncedQuery,
      kind,
      limit: "30",
    });

    void fetchJson(`${base}/search?${qs.toString()}`, { signal: controller.signal })
      .then((raw) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        const data = raw as SearchResponse;
        const hits = Array.isArray(data?.hits) ? data.hits : [];
        setResult({
          q: debouncedQuery,
          kind,
          hits,
          truncated: data?.truncated === true,
        });
        setActiveIndex(0);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        setLoading(false);
        setError(cause instanceof Error ? cause.message : "跨书全文检索失败，请稍后重试。");
      });

    return () => {
      controller.abort();
    };
  }, [base, debouncedQuery, kind, fetchJson]);

  const hits = result?.q === query.trim() || result?.q === debouncedQuery ? (result?.hits ?? []) : [];

  useEffect(() => {
    if (!listRef.current || hits.length === 0) return;
    const activeEl = listRef.current.querySelector(`[data-hit-index="${activeIndex}"]`);
    if (activeEl instanceof HTMLElement) {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, hits.length]);

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      if (query.trim()) {
        onQueryChange("");
      } else {
        onReturnReading?.();
      }
      return;
    }
    if (e.key === "ArrowDown") {
      if (hits.length > 0) {
        e.preventDefault();
        setActiveIndex((prev) => (prev + 1) % hits.length);
      }
      return;
    }
    if (e.key === "ArrowUp") {
      if (hits.length > 0) {
        e.preventDefault();
        setActiveIndex((prev) => (prev - 1 + hits.length) % hits.length);
      }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const trimmed = query.trim();
      if (!trimmed) return;
      if (debouncedQuery !== trimmed) {
        setDebouncedQuery(trimmed);
        return;
      }
      const picked = hits[activeIndex] ?? hits[0];
      if (picked) {
        onSelectHit(picked, trimmed);
      }
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-card" data-testid="dissect-fulltext-search-view">
      {/* 顶部检索与范围控制条 */}
      <div className="flex shrink-0 flex-col gap-2 border-b border-[var(--nf-hairline)] bg-card px-4 py-3 sm:px-6">
        <div className="flex flex-wrap items-center gap-2">
          {onReturnReading ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="dissect-search-back-btn"
              onClick={onReturnReading}
              className="h-8 gap-1 px-2 text-xs"
            >
              <ArrowLeft className="size-3.5" />
              <span>{returnLabel ? `返回 ${returnLabel}` : "返回阅读"}</span>
            </Button>
          ) : null}

          <div className="relative min-w-[220px] flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <input
              ref={inputRef}
              type="search"
              value={query}
              maxLength={120}
              onChange={(e) => onQueryChange(e.currentTarget.value)}
              onKeyDown={handleKeyDown}
              placeholder="跨书搜索正文句子、精读批注、技法报告或研究笔记（↑↓ 选条，Enter 打开，Esc 清空/返回）…"
              aria-label="跨书全文检索关键词"
              data-testid="dissect-fulltext-search-input"
              className="h-9 w-full rounded-lg border border-input bg-background pl-9 pr-8 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            {query ? (
              <button
                type="button"
                aria-label="清空跨书检索"
                data-testid="dissect-fulltext-search-clear"
                onClick={() => {
                  onQueryChange("");
                  inputRef.current?.focus();
                }}
                className="absolute right-2 top-1/2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>

          <div role="group" aria-label="跨书检索范围" className="inline-flex items-center gap-0.5 rounded-lg bg-muted/60 p-0.5">
            {(
              [
                ["all", "全部"],
                ["novel", "小说"],
                ["knowledge", "知识书"],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                aria-pressed={kind === k}
                data-testid={`dissect-search-kind-${k}`}
                onClick={() => onKindChange(k)}
                className={`min-h-8 rounded px-2.5 text-xs transition-colors ${
                  kind === k
                    ? "bg-primary/15 font-medium text-primary"
                    : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
          <span>
            检索范围：个人拆书库已存正文、精读批注、技法报告与研究笔记（服务端实时扫描，不下载全书到浏览器）
          </span>
          {result && query.trim() ? (
            <span className="tabular-nums" data-testid="dissect-search-count">
              命中 {hits.length} 条{result.truncated ? "（已达单次展示上限）" : ""}
            </span>
          ) : null}
        </div>
      </div>

      {/* 结果列表区 */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:px-6">
        <div className="mx-auto max-w-5xl space-y-3">
          {result?.truncated && query.trim() ? (
            <div
              role="status"
              data-testid="dissect-search-truncated"
              className="flex items-center gap-2 rounded-lg border border-warning/35 bg-warning/10 px-3.5 py-2 text-xs text-foreground"
            >
              <AlertCircle className="size-4 shrink-0 text-warning" />
              <span>结果未完全展示（当前仅显示前 {hits.length} 条匹配）。建议补充更具体的词组或切换「小说 / 知识书」缩小范围。</span>
            </div>
          ) : null}

          {error ? (
            <div role="alert" data-testid="dissect-search-error" className="rounded-lg border border-destructive/35 bg-destructive/10 p-3.5 text-xs text-destructive">
              {error}
            </div>
          ) : loading ? (
            <div role="status" className="flex items-center justify-center gap-2 py-14 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin text-primary" />
              <span>正在跨书检索「{query.trim()}」…</span>
            </div>
          ) : !query.trim() ? (
            <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-card/40 py-14 text-center text-xs text-muted-foreground">
              <FileSearch className="size-6 text-primary/70" />
              <p className="font-medium text-foreground">输入关键词检索你的全部拆书收藏</p>
              <p className="max-w-md text-2xs leading-relaxed">
                可直接搜索某句对白、描写意象、批注术语（如「钩子」「潜台词」）或跨书横评结论，点击即刻定位到原文章段或研究文档。
              </p>
            </div>
          ) : result && hits.length === 0 ? (
            <div
              data-testid="dissect-search-empty"
              className="rounded-xl border border-dashed border-border bg-card/40 py-12 text-center text-xs text-muted-foreground"
            >
              在{kind === "novel" ? "小说" : kind === "knowledge" ? "知识书" : "个人拆书全库"}中没有找到包含「{result.q}」的正文或研究文档。
            </div>
          ) : (
            <ul ref={listRef} className="space-y-2" role="listbox" aria-label="跨书检索结果列表" data-testid="dissect-search-results">
              {hits.map((hit, idx) => {
                const active = idx === activeIndex;
                const typeMeta = HIT_TYPE_META[hit.type];
                const unit = hit.bookKind === "knowledge" ? "节" : "章";
                const bookLabel = hit.slug ? `《${hit.slug}》` : "跨书横评笔记";
                const kindLabel = hit.bookKind === "novel" ? "小说" : hit.bookKind === "knowledge" ? "知识书" : "跨书成果";
                const locParts: string[] = [];
                if (hit.chapterNumber !== null && hit.chapterNumber >= 1) locParts.push(`第 ${hit.chapterNumber} ${unit}`);
                if (hit.paragraph !== null && hit.paragraph >= 1) locParts.push(`第 ${hit.paragraph} 段`);
                if (hit.title) locParts.push(hit.title);

                return (
                  <li key={`${hit.type}:${hit.slug ?? "cross"}:${hit.path ?? hit.chapterNumber}:${hit.paragraph ?? 0}:${idx}`} role="option" aria-selected={active}>
                    <button
                      type="button"
                      data-hit-index={idx}
                      data-testid={`dissect-search-hit-${idx}`}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => onSelectHit(hit, result?.q ?? query.trim())}
                      className={`flex w-full flex-col gap-1.5 rounded-xl border p-3.5 text-left transition-colors ${
                        active
                          ? "border-primary/50 bg-primary/6"
                          : "border-[var(--nf-hairline)] bg-muted/10 hover:border-border hover:bg-muted/25"
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs">
                          <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-2xs font-medium ${typeMeta.cls}`}>
                            {typeMeta.label}
                          </span>
                          <span className="font-semibold text-foreground">{bookLabel}</span>
                          <Badge variant="outline" className="text-2xs font-normal">{kindLabel}</Badge>
                          {locParts.length > 0 ? (
                            <span className="text-2xs text-muted-foreground tabular-nums">
                              · {locParts.join(" · ")}
                            </span>
                          ) : null}
                        </div>
                        <span className="inline-flex items-center gap-1 text-2xs text-primary">
                          {hit.type === "source" ? <BookOpenText className="size-3.5" /> : hit.slug === null ? <Scale className="size-3.5" /> : <FileText className="size-3.5" />}
                          <span>{hit.type === "source" ? "定位章段" : "打开文档"}</span>
                          {active ? <CornerDownLeft className="size-3 opacity-70" /> : null}
                        </span>
                      </div>
                      <p className="font-serif text-xs leading-relaxed text-foreground/90">
                        {highlightKeywordNodes(hit.snippet, result?.q ?? query.trim())}
                      </p>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── 千章级窗口虚拟化目录（避免 1000+ 章一次性挂载全量 DOM） ─────────────────

const TOC_ROW_HEIGHT = 42;
const TOC_VIEWPORT_HEIGHT = 462;
const TOC_OVERSCAN = 6;

export function VirtualChapterToc({
  chapters,
  totalChapters,
  unitLabel,
  completedSet,
  chapterQuery,
  onChapterQueryChange,
  onOpenChapter,
}: {
  readonly chapters: readonly DissectChapterSummaryMetric[];
  readonly totalChapters: number;
  readonly unitLabel: string;
  readonly completedSet: ReadonlySet<number>;
  readonly chapterQuery: string;
  readonly onChapterQueryChange: (q: string) => void;
  readonly onOpenChapter: (ordinal: number) => void;
}) {
  const [scrollTop, setScrollTop] = useState(0);
  const [jumpText, setJumpText] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setScrollTop(0);
    if (containerRef.current) containerRef.current.scrollTop = 0;
  }, [chapterQuery]);

  const { startIndex, endIndex, topPad, bottomPad } = useMemo(() => {
    const count = chapters.length;
    if (count <= 40) {
      return { startIndex: 0, endIndex: count, topPad: 0, bottomPad: 0 };
    }
    const start = Math.max(0, Math.floor(scrollTop / TOC_ROW_HEIGHT) - TOC_OVERSCAN);
    const visibleCount = Math.ceil(TOC_VIEWPORT_HEIGHT / TOC_ROW_HEIGHT) + TOC_OVERSCAN * 2;
    const end = Math.min(count, start + visibleCount);
    return {
      startIndex: start,
      endIndex: end,
      topPad: start * TOC_ROW_HEIGHT,
      bottomPad: Math.max(0, (count - end) * TOC_ROW_HEIGHT),
    };
  }, [chapters.length, scrollTop]);

  const visibleSlice = useMemo(
    () => chapters.slice(startIndex, endIndex),
    [chapters, startIndex, endIndex],
  );

  const triggerDirectJump = () => {
    const n = Number.parseInt(jumpText.trim(), 10);
    if (Number.isSafeInteger(n) && n >= 1 && (totalChapters <= 0 || n <= totalChapters)) {
      onOpenChapter(n);
      setJumpText("");
    }
  };

  return (
    <section className="flex flex-col rounded-xl border border-[var(--nf-hairline)] bg-card xl:col-span-7" aria-label="全书章节直达目录">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--nf-hairline)] px-4 py-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">
            章节目录与节奏速览
            {totalChapters > 0 ? (
              <span className="ml-1.5 text-xs font-normal text-muted-foreground tabular-nums">
                （{totalChapters} {unitLabel}）
              </span>
            ) : null}
          </h3>
          <p className="text-2xs text-muted-foreground">点击任意一{unitLabel}对照原文与拆解笔记，或输入{unitLabel}号直达</p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {totalChapters > 1 ? (
            <div className="inline-flex items-center gap-1">
              <Input
                inputMode="numeric"
                value={jumpText}
                onChange={(e) => setJumpText(e.currentTarget.value.replace(/[^\d]/gu, ""))}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    triggerDirectJump();
                  }
                }}
                placeholder={`1–${totalChapters}`}
                aria-label={`输入要跳转的${unitLabel}号`}
                data-testid="toc-direct-jump-input"
                className="h-8 w-20 px-2 text-xs tabular-nums"
              />
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="toc-direct-jump-btn"
                disabled={!jumpText.trim()}
                onClick={triggerDirectJump}
                className="h-8 px-2.5 text-xs"
              >
                跳章
              </Button>
            </div>
          ) : null}

          {totalChapters > 6 ? (
            <div className="relative w-40 sm:w-44">
              <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                value={chapterQuery}
                onChange={(e) => onChapterQueryChange(e.currentTarget.value)}
                placeholder={`筛选${unitLabel}号或标题…`}
                aria-label="筛选章节"
                className="h-8 w-full rounded-md border border-input bg-background pl-7 pr-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>
          ) : null}
        </div>
      </div>

      {chapters.length > 0 ? (
        <div
          ref={containerRef}
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
          style={{ maxHeight: `${TOC_VIEWPORT_HEIGHT}px` }}
          className="overflow-y-auto"
          data-testid="virtual-chapter-toc-scroll"
        >
          {topPad > 0 ? <div style={{ height: `${topPad}px` }} aria-hidden="true" /> : null}
          <ul className="divide-y divide-[var(--nf-hairline)]">
            {visibleSlice.map((ch) => {
              const isStudied = completedSet.has(ch.number);
              return (
                <li key={ch.number} style={{ minHeight: `${TOC_ROW_HEIGHT}px` }}>
                  <button
                    type="button"
                    data-testid={`chapter-toc-item-${ch.number}`}
                    onClick={() => onOpenChapter(ch.number)}
                    className="flex h-[42px] w-full items-center justify-between gap-3 px-4 text-left text-xs transition-colors hover:bg-muted/50"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="w-11 shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
                        #{ch.number}
                      </span>
                      <span className="truncate font-medium text-foreground">{ch.title}</span>
                      {isStudied ? (
                        <Badge variant="outline" className="border-success/40 bg-success/10 text-2xs text-success">
                          已精读
                        </Badge>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-2.5 text-2xs text-muted-foreground tabular-nums">
                      <span>{ch.words.toLocaleString("zh-CN")} 字</span>
                      {typeof ch.dialogueRatio === "number" ? (
                        <span className="hidden sm:inline">对话 {Math.round(ch.dialogueRatio * 100)}%</span>
                      ) : null}
                      {typeof ch.hookCount === "number" && ch.hookCount > 0 ? (
                        <span className="hidden md:inline">钩子 {ch.hookCount}</span>
                      ) : null}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
          {bottomPad > 0 ? <div style={{ height: `${bottomPad}px` }} aria-hidden="true" /> : null}
        </div>
      ) : totalChapters > 0 ? (
        <div className="p-4 text-xs text-muted-foreground">
          {chapterQuery
            ? "没有匹配的章节标题。"
            : `本书共 ${totalChapters} ${unitLabel}，可在右上角输入 1–${totalChapters} 直接跳章，或点击「打开逐章笔记」开始阅读。`}
        </div>
      ) : (
        <div className="p-4 text-xs text-muted-foreground">本书尚未切分章节。</div>
      )}
    </section>
  );
}
