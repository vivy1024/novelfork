import { useEffect, useRef, useState } from "react";
import { BookOpen, X } from "lucide-react";
import { SAMPLE_CHAPTERS } from "./sample-book-data";
import type { EvidenceRef } from "./types";

interface EvidenceDrawerProps {
  evidence: EvidenceRef | null;
  onClose: () => void;
}

function renderParagraphWithHighlight(paragraph: string, quote: string | null) {
  if (!quote) return paragraph;
  const idx = paragraph.indexOf(quote);
  if (idx === -1) return paragraph;
  const before = paragraph.slice(0, idx);
  const match = paragraph.slice(idx, idx + quote.length);
  const after = paragraph.slice(idx + quote.length);
  return (
    <>
      {before}
      <mark className="story-evidence-mark" data-testid="evidence-highlight">
        {match}
      </mark>
      {after}
    </>
  );
}

export function EvidenceDrawer({ evidence, onClose }: EvidenceDrawerProps) {
  const [activeChapterNum, setActiveChapterNum] = useState<number>(evidence?.chapterNumber ?? 1);
  const highlightRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (evidence) {
      setActiveChapterNum(evidence.chapterNumber);
    }
  }, [evidence]);

  useEffect(() => {
    if (!evidence) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    closeButtonRef.current?.focus();
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [evidence, onClose]);

  useEffect(() => {
    if (!evidence || !highlightRef.current) return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (typeof highlightRef.current.scrollIntoView === "function") {
      highlightRef.current.scrollIntoView({
        block: "center",
        behavior: reduced ? "auto" : "smooth",
      });
    }
  }, [evidence, activeChapterNum]);

  if (!evidence) return null;

  const chapter = SAMPLE_CHAPTERS.find((c) => c.number === activeChapterNum) ?? SAMPLE_CHAPTERS[0];
  const activeQuote = activeChapterNum === evidence.chapterNumber ? evidence.quote : null;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/45 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label="原文证据定位"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className="story-lab-surface flex h-full w-full max-w-xl flex-col rounded-none border-y-0 border-r-0 shadow-2xl sm:rounded-l-xl">
        <header className="flex items-start justify-between gap-3 border-b border-[var(--border)] px-4 py-3.5 sm:px-5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <BookOpen className="h-4 w-4 shrink-0 text-[var(--primary)]" aria-hidden="true" />
              <h2 className="story-lab-display text-base font-semibold">
                原文证据定位 · 《雾港巡夜人》
              </h2>
              <span
                className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                  chapter.status === "occurred" ? "story-badge-occurred" : "story-badge-planned"
                }`}
              >
                {chapter.status === "occurred" ? "已发生正文" : "规划纲要（未成文）"}
              </span>
            </div>
            <p className="mt-1 text-xs text-[var(--muted-foreground)]">
              引用来源：{evidence.label}（隔离样书只读原文，不写入正式稿）
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="关闭原文证据抽屉"
            className="story-lab-hit story-transition inline-flex items-center justify-center rounded-md border border-[var(--border)] bg-[var(--secondary)] px-2.5 text-sm text-[var(--foreground)] hover:bg-[var(--accent)]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </header>

        <nav
          aria-label="切换样书章节"
          className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border)] bg-[var(--muted)] px-4 py-2 sm:px-5"
        >
          {SAMPLE_CHAPTERS.map((ch) => {
            const isCurrent = ch.number === activeChapterNum;
            return (
              <button
                key={ch.number}
                type="button"
                onClick={() => setActiveChapterNum(ch.number)}
                className={`story-lab-hit story-transition rounded-md px-2.5 text-xs font-medium ${
                  isCurrent
                    ? "bg-[var(--primary)] text-[var(--primary-foreground)]"
                    : "border border-[var(--border)] bg-[var(--card)] text-[var(--foreground)] hover:bg-[var(--accent)]"
                }`}
              >
                第{ch.number}章 {ch.status === "planned" ? "· 规划" : ""}
              </button>
            );
          })}
        </nav>

        <div className="story-lab-paper flex-1 overflow-y-auto px-5 py-5 sm:px-7">
          {chapter.paragraphs.map((para, index) => {
            const hasMatch = Boolean(activeQuote && para.includes(activeQuote));
            return (
              <div
                key={`${chapter.number}-${index}`}
                ref={hasMatch ? highlightRef : undefined}
                className={`mb-4 rounded-md px-2 py-1 ${
                  hasMatch ? "bg-[var(--accent)] ring-1 ring-[var(--primary)]/35" : ""
                }`}
              >
                {index === 0 ? (
                  <h3 className="story-lab-display text-lg font-semibold text-[var(--foreground)]">
                    {para.replace(/^#\s*/, "")}
                  </h3>
                ) : (
                  <p className="text-base leading-8 text-[var(--foreground)]">
                    {renderParagraphWithHighlight(para, activeQuote)}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      </aside>
    </div>
  );
}
