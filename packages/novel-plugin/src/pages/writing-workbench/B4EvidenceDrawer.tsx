import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BookOpen, CornerDownLeft, Loader2, Quote, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { DissectBookKind } from "../../engine/dissect-library/dissect-library";
import { locateQuoteInParagraphs } from "./b4-study-model";

export interface B4EvidenceTarget {
  readonly slug: string;
  readonly bookKind: DissectBookKind;
  readonly chapterNumber: number;
  readonly paragraphNumber?: number;
  readonly quote: string;
  readonly label: string;
}

export interface B4EvidenceChapterSnapshot {
  readonly chapterNumber: number;
  readonly title: string;
  readonly paragraphs: readonly string[];
}

export interface B4EvidenceDrawerProps {
  readonly base: string;
  readonly evidence: B4EvidenceTarget | null;
  readonly totalChapters: number;
  readonly currentSnapshot?: B4EvidenceChapterSnapshot | null;
  readonly fetchJson: (path: string, init?: RequestInit) => Promise<unknown>;
  readonly onClose: () => void;
  readonly onLocateInReader?: (chapterNumber: number, paragraphNumber?: number) => void;
  readonly onQuoteParagraph?: (label: string, paragraphText: string) => void;
}

export function renderParagraphWithEvidenceMark(
  paragraph: string,
  matchedQuote: string | null,
  testId = "evidence-highlight",
): ReactNode {
  if (!matchedQuote) return paragraph;
  const idx = paragraph.indexOf(matchedQuote);
  if (idx === -1) return paragraph;
  return (
    <>
      {paragraph.slice(0, idx)}
      <mark
        data-testid={testId}
        className="rounded-xs border-b-2 border-primary bg-primary/20 px-0.5 text-foreground"
      >
        {paragraph.slice(idx, idx + matchedQuote.length)}
      </mark>
      {paragraph.slice(idx + matchedQuote.length)}
    </>
  );
}

export function B4EvidenceDrawer({
  base,
  evidence,
  totalChapters,
  currentSnapshot,
  fetchJson,
  onClose,
  onLocateInReader,
  onQuoteParagraph,
}: B4EvidenceDrawerProps) {
  const [activeOrdinal, setActiveOrdinal] = useState<number>(evidence?.chapterNumber ?? 1);
  const [loadedChapter, setLoadedChapter] = useState<B4EvidenceChapterSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const highlightRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (evidence) {
      setActiveOrdinal(evidence.chapterNumber);
      setLoadError(null);
    }
  }, [evidence]);

  useEffect(() => {
    if (!evidence) return;
    if (currentSnapshot && currentSnapshot.chapterNumber === activeOrdinal) {
      setLoadedChapter(currentSnapshot);
      setLoading(false);
      setLoadError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    const qs = `?kind=${encodeURIComponent(evidence.bookKind)}`;
    void fetchJson(
      `${base}/books/${encodeURIComponent(evidence.slug)}/chapters/${activeOrdinal}${qs}`,
    )
      .then((res) => {
        if (cancelled) return;
        const pair = res as {
          chapterNumber?: number;
          title?: string;
          paragraphs?: readonly string[];
          sourceText?: string;
        };
        const paragraphs =
          pair.paragraphs && pair.paragraphs.length > 0
            ? pair.paragraphs
            : (pair.sourceText ?? "")
                .split(/\n+/)
                .map((p) => p.trim())
                .filter(Boolean);
        setLoadedChapter({
          chapterNumber: pair.chapterNumber ?? activeOrdinal,
          title: pair.title ?? `第${activeOrdinal}${evidence.bookKind === "knowledge" ? "节" : "章"}`,
          paragraphs,
        });
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : "读取原文失败");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeOrdinal, base, currentSnapshot, evidence, fetchJson]);

  useEffect(() => {
    if (!evidence) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    closeBtnRef.current?.focus();
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [evidence, onClose]);

  const located = useMemo(() => {
    if (!evidence || !loadedChapter || activeOrdinal !== evidence.chapterNumber) {
      return { paragraphNumber: undefined, matchedSubstring: null };
    }
    const found = locateQuoteInParagraphs(loadedChapter.paragraphs, evidence.quote);
    return {
      paragraphNumber: found.paragraphNumber ?? evidence.paragraphNumber,
      matchedSubstring: found.matchedSubstring || null,
    };
  }, [activeOrdinal, evidence, loadedChapter]);

  useEffect(() => {
    if (!evidence || !loadedChapter || !highlightRef.current) return;
    const reduced =
      typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const frame = requestAnimationFrame(() => {
      if (typeof highlightRef.current?.scrollIntoView === "function") {
        highlightRef.current.scrollIntoView({
          block: "center",
          behavior: reduced ? "auto" : "smooth",
        });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [evidence, loadedChapter, located.paragraphNumber]);

  if (!evidence) return null;

  const unit = evidence.bookKind === "knowledge" ? "节" : "章";
  const maxChapter = Math.max(totalChapters, evidence.chapterNumber, activeOrdinal);
  const windowOrdinals: number[] = [];
  const startOrd = Math.max(1, Math.min(activeOrdinal - 2, Math.max(1, maxChapter - 5)));
  const endOrd = Math.min(maxChapter, startOrd + 5);
  for (let n = startOrd; n <= endOrd; n += 1) {
    windowOrdinals.push(n);
  }
  if (!windowOrdinals.includes(evidence.chapterNumber)) {
    windowOrdinals.unshift(evidence.chapterNumber);
  }

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/45"
      role="dialog"
      aria-modal="true"
      aria-label="原文证据定位"
      data-testid="b4-evidence-drawer"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className="flex h-full w-full max-w-xl flex-col border-l border-[var(--nf-hairline)] bg-card shadow-overlay sm:rounded-l-xl">
        <header className="flex items-start justify-between gap-3 border-b border-[var(--nf-hairline)] px-4 py-3.5 sm:px-5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <BookOpen className="size-4 shrink-0 text-primary" aria-hidden="true" />
              <h2 className="nf-display truncate text-base font-semibold text-foreground">
                原文证据定位 · 《{evidence.slug}》
              </h2>
              <Badge
                variant="outline"
                className="border-success/40 bg-success/10 text-2xs font-medium text-success"
              >
                只读原文核验
              </Badge>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              引用来源：{evidence.label}（参考书原文只读锁定，不写入正式稿）
            </p>
          </div>
          <Button
            ref={closeBtnRef}
            type="button"
            variant="outline"
            size="sm"
            onClick={onClose}
            aria-label="关闭原文证据抽屉"
            className="h-8 w-8 shrink-0 p-0"
          >
            <X className="size-4" />
          </Button>
        </header>

        <nav
          aria-label="切换参考书章节核验上下文"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--nf-hairline)] bg-muted/20 px-4 py-2 sm:px-5"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {windowOrdinals.map((ord) => {
              const isCurrent = ord === activeOrdinal;
              const isOrigin = ord === evidence.chapterNumber;
              return (
                <button
                  key={ord}
                  type="button"
                  onClick={() => setActiveOrdinal(ord)}
                  className={`min-h-8 rounded-md px-2.5 text-xs font-medium transition-colors motion-reduce:transition-none ${
                    isCurrent
                      ? "bg-primary text-primary-foreground"
                      : "border border-border bg-card text-foreground hover:bg-accent"
                  }`}
                >
                  第{ord}{unit}
                  {isOrigin && !isCurrent ? " · 原引" : ""}
                </button>
              );
            })}
          </div>

          {onLocateInReader ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="evidence-locate-in-desk-btn"
              className="h-8 gap-1 text-xs text-primary"
              onClick={() => {
                onLocateInReader(activeOrdinal, located.paragraphNumber);
                onClose();
              }}
            >
              <CornerDownLeft className="size-3.5" />
              <span>在阅读区展开</span>
            </Button>
          ) : null}
        </nav>

        <div
          className="min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-7"
          style={{ backgroundColor: "var(--nf-paper, var(--card))" }}
        >
          {loading ? (
            <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground" role="status">
              <Loader2 className="size-4 animate-spin text-primary" />
              <span>正在定位第 {activeOrdinal} {unit}原文…</span>
            </div>
          ) : loadError ? (
            <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive">
              {loadError}
            </p>
          ) : loadedChapter ? (
            <div className="space-y-4">
              <h3 className="nf-display border-b border-border/60 pb-2.5 text-lg font-semibold text-foreground">
                {loadedChapter.title.includes(`第${loadedChapter.chapterNumber}`)
                  ? loadedChapter.title
                  : `第 ${loadedChapter.chapterNumber} ${unit} · ${loadedChapter.title}`}
              </h3>

              {loadedChapter.paragraphs.length === 0 ? (
                <p className="text-xs text-muted-foreground">本章暂无保存的原文快照。</p>
              ) : (
                loadedChapter.paragraphs.map((para, index) => {
                  const paraNo = index + 1;
                  const isMatched =
                    located.paragraphNumber === paraNo
                    || Boolean(
                      !located.paragraphNumber
                        && located.matchedSubstring
                        && para.includes(located.matchedSubstring),
                    );
                  return (
                    <div
                      key={`${loadedChapter.chapterNumber}-${paraNo}`}
                      ref={isMatched ? highlightRef : undefined}
                      data-evidence-paragraph={paraNo}
                      className={`group relative rounded-md px-3 py-2 transition-colors motion-reduce:transition-none ${
                        isMatched ? "bg-accent ring-1 ring-primary/40" : "hover:bg-muted/35"
                      }`}
                    >
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                          [{loadedChapter.chapterNumber}-{paraNo}]
                          {isMatched ? " · 命中引用段" : ""}
                        </span>
                        {onQuoteParagraph ? (
                          <button
                            type="button"
                            onClick={() => {
                              onQuoteParagraph(
                                `《${evidence.slug}》第${loadedChapter.chapterNumber}${unit}第${paraNo}段`,
                                para,
                              );
                              onClose();
                            }}
                            aria-label={`引用第 ${paraNo} 段到对话输入框`}
                            className="inline-flex min-h-8 items-center gap-1 rounded px-1.5 text-2xs text-muted-foreground hover:bg-card hover:text-primary"
                          >
                            <Quote className="size-3" />
                            <span>引用</span>
                          </button>
                        ) : null}
                      </div>
                      <p className="font-serif text-base leading-8 text-foreground">
                        {renderParagraphWithEvidenceMark(
                          para,
                          isMatched ? located.matchedSubstring : null,
                        )}
                      </p>
                    </div>
                  );
                })
              )}
            </div>
          ) : null}
        </div>
      </aside>
    </div>
  );
}
