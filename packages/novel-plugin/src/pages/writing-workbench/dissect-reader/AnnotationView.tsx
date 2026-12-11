/**
 * 精读批注视图：把宿主拼装的批注 Markdown 渲染成「原文 + 批注」的阅读版面。
 * - 章级总评在顶部（主线/转折/钩子/价值翻转/温度 + 结论），行内 [章-段] 锚点可点跳；
 * - 每一段一个区块：原文用衬线正文，批注/读者体感/关键句用低一度表面呈现，
 *   承重段加 ⭐，关键句在原文里高亮；
 * - 每段右上角一个「引用给叙述者」小按钮（热区 ≥32px）；
 * - 解析失败（旧版手写笔记）降级为通用 Markdown 渲染，绝不空白。
 */

import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { Quote } from "lucide-react";

import { DissectMarkdown, renderMarkdownBlocks, renderMarkdownInline, type AnchorJumpTarget } from "./DissectMarkdown";
import { parseAnnotationMarkdown, type AnnotationSegment } from "./reading-model";

const HIGHLIGHT_STYLE_ID = "dissect-reader-highlight-style";

/** 段落高亮样式挂一次：keyframes 由令牌驱动，`prefers-reduced-motion` 下常亮不闪。 */
function ensureHighlightStyle(): void {
  if (typeof document === "undefined" || document.getElementById(HIGHLIGHT_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = HIGHLIGHT_STYLE_ID;
  style.textContent = `
@keyframes dissect-anchor-flash {
  0%, 60% { box-shadow: 0 0 0 2px var(--primary); background: color-mix(in oklab, var(--primary) 10%, transparent); }
  100% { box-shadow: 0 0 0 0 transparent; background: transparent; }
}
.dissect-segment-anchor {
  border-radius: 0.5rem;
  transition: box-shadow 160ms ease-out, background 160ms ease-out;
}
.dissect-segment-anchor.is-flashing {
  animation: dissect-anchor-flash 1.6s ease-out 1;
}
@media (prefers-reduced-motion: reduce) {
  .dissect-segment-anchor.is-flashing {
    animation: none;
    box-shadow: 0 0 0 2px var(--primary);
    background: color-mix(in oklab, var(--primary) 8%, transparent);
  }
  .dissect-segment-anchor {
    transition: none;
  }
}
`;
  document.head.appendChild(style);
}

function scrollBehavior(): ScrollBehavior {
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return "auto";
  return "smooth";
}

/** 把某个段落元素滚动到视野中央并短暂高亮。 */
export function scrollToDissectSegment(root: ParentNode | null, paragraph: number): boolean {
  if (!root) return false;
  const el = root.querySelector(`[data-dissect-paragraph="${paragraph}"]`);
  if (!(el instanceof HTMLElement)) return false;
  ensureHighlightStyle();
  el.scrollIntoView({ block: "center", behavior: scrollBehavior() });
  el.classList.remove("is-flashing");
  // 强制重排后再加回，保证连续点击同一段也能重新播一次。
  void el.offsetWidth;
  el.classList.add("is-flashing");
  window.setTimeout(() => el.classList.remove("is-flashing"), 1900);
  return true;
}

/** 原文里高亮关键句（宿主保证关键句是原文连续子串；找不到就原样返回）。 */
function sourceWithKeyHighlight(source: string, keySentence: string): ReactNode {
  const key = keySentence.trim();
  if (!key) return source;
  const index = source.indexOf(key);
  if (index < 0) return source;
  return (
    <>
      {source.slice(0, index)}
      <mark className="rounded-sm bg-primary/15 px-0.5 text-inherit">{key}</mark>
      {source.slice(index + key.length)}
    </>
  );
}

function SegmentBlock({
  segment,
  onQuoteSegment,
  onAnchorJump,
}: {
  segment: AnnotationSegment;
  onQuoteSegment?: ((segment: AnnotationSegment) => void) | undefined;
  onAnchorJump?: ((target: AnchorJumpTarget) => void) | undefined;
}) {
  const anchorLabel = `[${segment.ordinal}-${segment.paragraph}]`;
  return (
    <section data-dissect-paragraph={segment.paragraph} className="dissect-segment-anchor group scroll-mt-24 px-3 py-3">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => onAnchorJump?.({ ordinal: segment.ordinal, paragraph: segment.paragraph })}
          title={`第 ${segment.ordinal} 章第 ${segment.paragraph} 段`}
          className="inline-flex h-6 items-center rounded border border-primary/30 bg-primary/8 px-1.5 font-sans text-2xs font-medium leading-none text-primary tabular-nums transition-colors hover:border-primary/60 hover:bg-primary/15"
        >
          {anchorLabel}
        </button>
        {segment.loadBearing && (
          <span className="text-xs" title="承重段：删掉后冲突或读者判断会改变" aria-label="承重段">
            ⭐
          </span>
        )}
        <span className="flex-1" />
        {onQuoteSegment && (
          <button
            type="button"
            aria-label={`引用第 ${segment.paragraph} 段批注给叙述者`}
            title="引用这段批注给叙述者"
            onClick={() => onQuoteSegment(segment)}
            className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:bg-muted hover:text-primary focus-visible:text-primary"
          >
            <Quote className="size-3.5" strokeWidth={1.75} />
          </button>
        )}
      </div>
      <p className="mt-2 whitespace-pre-wrap font-serif text-sm leading-loose text-foreground/95">
        {sourceWithKeyHighlight(segment.source, segment.keySentence)}
      </p>
      {(segment.note || segment.readerSense || segment.keySentence) && (
        <div className="mt-2 space-y-1.5 rounded-lg bg-muted/35 px-3 py-2.5 text-xs leading-relaxed">
          {segment.note && (
            <p className="text-foreground/90">
              <span className="mr-1.5 font-medium text-primary/80">批注</span>
              {renderMarkdownInline(segment.note, { onAnchorJump, keyPrefix: `note-${segment.paragraph}` })}
            </p>
          )}
          {segment.readerSense && (
            <p className="text-muted-foreground">
              <span className="mr-1.5 font-medium text-foreground/70">读者体感</span>
              {renderMarkdownInline(segment.readerSense, { onAnchorJump, keyPrefix: `sense-${segment.paragraph}` })}
            </p>
          )}
          {segment.keySentence && (
            <p className="text-muted-foreground">
              <span className="mr-1.5 font-medium text-foreground/70">关键句</span>
              <span className="font-serif">{segment.keySentence}</span>
            </p>
          )}
        </div>
      )}
    </section>
  );
}

export interface AnnotationViewProps {
  readonly markdown: string;
  /** 挂载或变化后要滚动定位的段号。 */
  readonly highlightParagraph?: number | undefined;
  readonly onAnchorJump?: ((target: AnchorJumpTarget) => void) | undefined;
  readonly onQuoteSegment?: ((segment: AnnotationSegment) => void) | undefined;
}

export function AnnotationView({ markdown, highlightParagraph, onAnchorJump, onQuoteSegment }: AnnotationViewProps) {
  const parsed = useMemo(() => parseAnnotationMarkdown(markdown), [markdown]);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!highlightParagraph || !parsed) return;
    const frame = requestAnimationFrame(() => {
      scrollToDissectSegment(containerRef.current, highlightParagraph);
    });
    return () => cancelAnimationFrame(frame);
  }, [highlightParagraph, parsed]);

  if (!parsed) {
    return <DissectMarkdown content={markdown} onAnchorJump={onAnchorJump} ariaLabel="精读批注" />;
  }

  return (
    <div ref={containerRef} className="h-full overflow-auto bg-card" aria-label="精读批注">
      <div className="mx-auto max-w-3xl px-6 py-6">
        <h1 className="mb-4 font-serif text-xl font-semibold text-foreground">{parsed.title}</h1>

        {(parsed.reviewRows.length > 0 || parsed.conclusion) && (
          <div className="mb-6 rounded-xl border border-border bg-background/70 p-4">
            <h2 className="mb-2.5 text-xs font-semibold text-foreground">章级总评</h2>
            <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 sm:grid-cols-2">
              {parsed.reviewRows.map((row) => (
                <div key={row.label} className="flex items-baseline gap-2 text-xs">
                  <dt className="shrink-0 font-medium text-muted-foreground">{row.label}</dt>
                  <dd className="min-w-0 text-foreground/90">
                    {renderMarkdownInline(row.value, { onAnchorJump, keyPrefix: `review-${row.label}` })}
                  </dd>
                </div>
              ))}
            </dl>
            {parsed.conclusion && (
              <p className="mt-3 border-t border-border/60 pt-2.5 text-xs leading-relaxed text-foreground/90">
                <span className="mr-1.5 font-medium text-primary/80">结论</span>
                {renderMarkdownInline(parsed.conclusion, { onAnchorJump, keyPrefix: "conclusion" })}
              </p>
            )}
          </div>
        )}

        <div className="divide-y divide-border/40">
          {parsed.segments.map((segment) => (
            <SegmentBlock key={segment.paragraph} segment={segment} onQuoteSegment={onQuoteSegment} onAnchorJump={onAnchorJump} />
          ))}
        </div>

        {parsed.appendix && (
          <div className="mt-6 border-t border-border/60 pt-4" aria-label="跨章查证附录">
            {renderMarkdownBlocks(parsed.appendix, onAnchorJump)}
          </div>
        )}
      </div>
    </div>
  );
}
