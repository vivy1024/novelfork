/**
 * MobileReaderPreview —— 手机阅读仿真预览（「手机与体检」上半区）。
 *
 * 网文读者 90% 在手机屏上读：一页 17 字满行。这里的仿真屏严格按 17 字宽渲染
 * （中文全角计 1、英文数字等半角计 0.5），段首按常规缩进两格；
 * 连续超过 5 行没有换气的段落会被温和地标出来——网文的分段密度直接决定弃书率。
 * 点击提示即可滚动到对应段落，对照着拆段。
 */

import { useMemo, useRef } from "react";
import { Smartphone, TriangleAlert } from "lucide-react";

export const MOBILE_CHARS_PER_LINE = 17;
/** 仿真手机屏的正文字号（px）：模拟真机阅读器，不属于界面字号阶梯；屏宽 = 17 字 × 该字号 + 两侧安全边距。 */
export const MOBILE_FONT_PX = 15;
/** 连续多少行无换行算密字墙。 */
export const DENSE_WALL_LINES = 5;
/** 段首缩进占的全角字数：缩进挤占首行，第一段剩余容量只有 15 字。 */
export const PARAGRAPH_INDENT_CHARS = 2;

export interface MobileParagraph {
  readonly index: number;
  readonly text: string;
  /** 在 17 字满行 + 段首缩进下的渲染行数。 */
  readonly lines: number;
  /** 是否为密字墙（>5 行无换气）。 */
  readonly dense: boolean;
}

export interface MobileReadabilityReport {
  readonly paragraphs: readonly MobileParagraph[];
  readonly denseCount: number;
  readonly longestRunLines: number;
  readonly totalLines: number;
}

/** 视觉字宽：中文与全角符号按 1 字，英文字母/数字等半角字符按 0.5 字折算。 */
export function visualLength(text: string): number {
  let length = 0;
  for (const char of text) {
    // CJK 统一表意文字、兼容表意文字与全角形式按 1 字，其余按半字
    length += /[　-鿿豈-﫿＀-￯]/.test(char) ? 1 : 0.5;
  }
  return length;
}

/**
 * 一段文字在「17 字满行 + 段首缩进两格」下渲染几行。
 * 段首缩进挤占首行容量：首行只能放 (charsPerLine - indentChars) 字，
 * 其余行满行 17 字。空段保底 1 行。
 */
export function wrappedLineCount(
  text: string,
  charsPerLine: number = MOBILE_CHARS_PER_LINE,
  indentChars: number = PARAGRAPH_INDENT_CHARS,
): number {
  const width = visualLength(text);
  if (width <= 0) return 1;
  const firstLineCapacity = Math.max(1, charsPerLine - indentChars);
  if (width <= firstLineCapacity) return 1;
  return 1 + Math.ceil((width - firstLineCapacity) / charsPerLine);
}

export function analyzeMobileReadability(
  content: string,
  charsPerLine: number = MOBILE_CHARS_PER_LINE,
): MobileReadabilityReport {
  const rawParagraphs = content
    .split(/\n+/)
    // 章节文件首行是 Markdown 标题（`# 第一章`）：读者在手机上看到的是标题文字，不是井号
    .map((line) => line.trim().replace(/^#{1,6}\s+/, "").trim())
    .filter(Boolean);
  const paragraphs: MobileParagraph[] = rawParagraphs.map((text, index) => {
    const lines = wrappedLineCount(text, charsPerLine);
    return { index, text, lines, dense: lines > DENSE_WALL_LINES };
  });
  return {
    paragraphs,
    denseCount: paragraphs.filter((item) => item.dense).length,
    longestRunLines: paragraphs.reduce((max, item) => Math.max(max, item.lines), 0),
    totalLines: paragraphs.reduce((sum, item) => sum + item.lines, 0),
  };
}

export interface MobileReaderPreviewProps {
  readonly content: string;
  readonly chapterNumber?: number;
  readonly className?: string;
  /** 点击密字墙定位按钮时的回调（宿主可联动稿纸滚动到对应段落）。 */
  readonly onLocateParagraph?: (index: number) => void;
}

export function MobileReaderPreview({ content, chapterNumber, className, onLocateParagraph }: MobileReaderPreviewProps) {
  const report = useMemo(() => analyzeMobileReadability(content), [content]);
  const phoneRef = useRef<HTMLDivElement>(null);
  const paragraphRefs = useRef(new Map<number, HTMLParagraphElement>());

  const scrollToParagraph = (index: number) => {
    onLocateParagraph?.(index);
    const node = paragraphRefs.current.get(index);
    if (!node) return;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    node.scrollIntoView({ block: "center", behavior: reduceMotion ? "instant" : "smooth" });
    node.classList.add("nf-mobile-flash");
    window.setTimeout(() => node.classList.remove("nf-mobile-flash"), 1600);
  };

  return (
    <section className={`flex min-h-0 flex-col ${className ?? ""}`} aria-label="手机阅读预览" data-testid="mobile-reader-preview">
      <style>{`
.nf-mobile-flash { background: color-mix(in srgb, var(--warning, #d97706) 14%, transparent); border-radius: 4px; }
@media (prefers-reduced-motion: reduce) { .nf-mobile-paragraph { transition: none !important; } }
`}</style>
      <div className="flex shrink-0 items-center gap-2 px-3 py-2">
        <Smartphone className="size-4 text-muted-foreground" strokeWidth={1.65} />
        <span className="text-xs font-medium text-foreground">手机屏仿真</span>
        <span className="text-2xs tabular-nums text-muted-foreground">
          17 字满行 · 约 {report.totalLines} 行
          {typeof chapterNumber === "number" ? ` · 第 ${chapterNumber} 章` : ""}
        </span>
      </div>

      {report.denseCount > 0 ? (
        <div className="mx-3 mb-2 shrink-0 rounded-md border border-warning/30 bg-warning/8 px-2.5 py-2" role="status">
          <p className="flex items-center gap-1.5 text-2xs text-warning">
            <TriangleAlert className="size-3" strokeWidth={1.65} />
            {report.denseCount} 段连续超过 5 行没有换气，手机上是一整面字墙。点下面定位拆段：
          </p>
          <div className="mt-1 flex flex-wrap gap-1">
            {report.paragraphs.filter((item) => item.dense).map((item) => (
              <button
                key={item.index}
                type="button"
                data-testid={`dense-locate-${item.index}`}
                onClick={() => scrollToParagraph(item.index)}
                className="inline-flex h-8 items-center rounded bg-warning/12 px-2 text-2xs font-medium text-warning transition-colors hover:bg-warning/18"
              >
                第 {item.index + 1} 段 · {item.lines} 行
              </button>
            ))}
          </div>
        </div>
      ) : report.paragraphs.length > 0 ? (
        <p className="mx-3 mb-2 shrink-0 rounded-md bg-primary/6 px-2.5 py-1.5 text-2xs text-muted-foreground" role="status">
          分段节奏健康：没有超过 5 行的字墙。
        </p>
      ) : null}

      <div className="flex min-h-0 flex-1 justify-center overflow-hidden px-3 pb-3">
        {/* 仿真手机：正文可视宽 = 17 字 × 15px 满行 + 两侧各 12px 安全边距 + 两侧 1px 边框
            （框宽含边框；只算 17×15+24 时正文区只剩 253px，实际一行只排得下 16 字） */}
        <div
          className="flex h-full min-h-0 shrink-0 flex-col rounded-[22px] border border-border bg-card shadow-md"
          style={{ width: MOBILE_CHARS_PER_LINE * MOBILE_FONT_PX + 2 * 12 + 2 }}
          aria-label="仿真手机屏幕"
        >
          <div className="flex shrink-0 items-center justify-center border-b border-border/60 py-1.5">
            <span className="h-1 w-12 rounded-full bg-muted-foreground/25" aria-hidden="true" />
          </div>
          {/* 真机阅读器是悬浮滚动条；这里隐藏滚动条，免得经典滚动条再吃掉一个多字宽 */}
          <div ref={phoneRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" data-testid="mobile-reader-screen">
            {report.paragraphs.length === 0 ? (
              <p className="pt-10 text-center text-xs text-muted-foreground" data-testid="mobile-reader-empty">这一章还没有正文。</p>
            ) : (
              report.paragraphs.map((item) => (
                <p
                  key={item.index}
                  ref={(node) => {
                    if (node) paragraphRefs.current.set(item.index, node);
                    else paragraphRefs.current.delete(item.index);
                  }}
                  data-testid={`mobile-paragraph-${item.index}`}
                  data-dense={item.dense}
                  className={`nf-mobile-paragraph mb-3 text-justify font-serif leading-[26px] transition-colors duration-300 ease-out ${
                    item.dense ? "-mx-1 rounded bg-warning/8 px-1 text-foreground ring-1 ring-warning/25" : "text-foreground/90"
                  }`}
                  style={{ fontSize: MOBILE_FONT_PX, wordBreak: "break-all", textIndent: `${PARAGRAPH_INDENT_CHARS}em` }}
                >
                  {item.text}
                </p>
              ))
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
