/**
 * 拆书阅览室通用 Markdown 渲染器（只读）：
 * - 继承旧面板的分块渲染（标题/表格/列表/代码块/引用/水平线）与分章长文分页展开；
 * - 正文与标题里的 `[章-段]` 锚点渲染成可点小标签，点击经 onAnchorJump 跳到对应章段；
 * - 行内元素由 renderMarkdownInline 产出，精读批注视图复用同一套锚点 token 化。
 */

import { useState, type ReactNode } from "react";

export interface AnchorJumpTarget {
  readonly ordinal: number;
  readonly paragraph: number;
}

interface InlineOptions {
  readonly onAnchorJump?: ((target: AnchorJumpTarget) => void) | undefined;
  /** 段内 key 前缀，避免 React key 冲突。 */
  readonly keyPrefix?: string;
}

const ANCHOR_TOKEN = /(\*\*[^*]+\*\*|`[^`]+`|\[\d{1,5}-\d{1,4}\])/g;
const ANCHOR_RE = /^\[(\d{1,5})-(\d{1,4})\]$/;

/** 行内 Markdown：粗体、行内代码、[章-段] 锚点小标签；残留 LaTeX 箭头归一化为符号。 */
export function renderMarkdownInline(text: string, options?: InlineOptions): ReactNode[] {
  const normalizeInline = (raw: string) =>
    raw
      .replace(/\$\s*\\rightarrow\s*\$/g, " → ")
      .replace(/\$\s*\\leftarrow\s*\$/g, " ← ")
      .replace(/\$\s*\\leftrightarrow\s*\$/g, " ↔ ");
  return normalizeInline(text)
    .split(ANCHOR_TOKEN)
    .map((part, index) => {
      const key = `${options?.keyPrefix ?? "md"}-${index}`;
      const anchor = ANCHOR_RE.exec(part);
      if (anchor && options?.onAnchorJump) {
        const ordinal = Number(anchor[1]);
        const paragraph = Number(anchor[2]);
        return (
          <button
            key={key}
            type="button"
            title={`跳到第 ${ordinal} 章第 ${paragraph} 段`}
            onClick={(event) => {
              event.stopPropagation();
              options.onAnchorJump?.({ ordinal, paragraph });
            }}
            className="mx-0.5 inline-flex min-h-5 items-center rounded border border-primary/30 bg-primary/8 px-1 align-baseline font-sans text-2xs leading-none text-primary tabular-nums transition-colors hover:border-primary/60 hover:bg-primary/15"
          >
            [{ordinal}-{paragraph}]
          </button>
        );
      }
      if (part.startsWith("**")) {
        return <strong key={key}>{part.slice(2, -2)}</strong>;
      }
      if (part.startsWith("`")) {
        return (
          <code key={key} className="rounded bg-muted px-1 font-mono text-sm">
            {part.slice(1, -1)}
          </code>
        );
      }
      return part;
    });
}

/** 判断一段纯文本是否恰好是一个 [N-M] 锚点（精读批注的段标题）。 */
export function parseAnchorHeading(text: string): AnchorJumpTarget | null {
  const match = ANCHOR_RE.exec(text.trim());
  if (!match) return null;
  return { ordinal: Number(match[1]), paragraph: Number(match[2]) };
}

/** 把 Markdown 文本逐行解析为块级 React 节点（不分页、不带滚动容器，供内嵌使用）。 */
export function renderMarkdownBlocks(content: string, onAnchorJump?: ((target: AnchorJumpTarget) => void) | undefined): ReactNode[] {
  const lines = content.split("\n");
  const blocks: ReactNode[] = [];
  const inline = (text: string, keyPrefix: string) => renderMarkdownInline(text, { onAnchorJump, keyPrefix });

  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    if (/^\s*(?:[-*_]){3,}\s*$/.test(line)) {
      blocks.push(<hr key={`hr-${i}`} className="my-5 border-border/70" />);
      i++;
      continue;
    }
    if (/^\|/.test(line) && /^\|[\s:|\-]+\|\s*$/.test(lines[i + 1] ?? "")) {
      const cells = (row: string) =>
        row
          .replace(/^\||\|\s*$/g, "")
          .split(/(?<!\\)\|/)
          .map((value) => value.trim().replace(/\\\|/g, "|"));
      const headers = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && /^\|/.test(lines[i]!)) rows.push(cells(lines[i++]!));
      blocks.push(
        <div key={`tbl-${i}`} className="my-5 overflow-x-auto rounded-lg border border-border">
          <table className="w-full border-collapse text-left font-sans text-xs leading-relaxed">
            <thead className="bg-muted/50">
              <tr>
                {headers.map((value, j) => (
                  <th key={j} className="border-b border-border px-3 py-2 font-medium text-foreground">
                    {inline(value, `tbl-${i}-h${j}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, j) => (
                <tr key={j} className="border-b border-border/50 last:border-0">
                  {row.map((value, k) => (
                    <td key={k} className="min-w-20 px-3 py-2.5 align-top">
                      {inline(value, `tbl-${i}-r${j}c${k}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      blocks.push(
        level === 1 ? (
          <h1 key={`h-${i}`} className="mb-6 mt-1 font-serif text-xl font-semibold text-foreground">
            {inline(heading[2]!, `h-${i}`)}
          </h1>
        ) : level === 2 ? (
          <h2 key={`h-${i}`} className="mb-3 mt-6 border-b border-border/60 pb-1.5 font-serif text-base font-semibold text-foreground">
            {inline(heading[2]!, `h-${i}`)}
          </h2>
        ) : (
          <h3 key={`h-${i}`} className="mb-2 mt-4 font-serif text-sm font-semibold text-foreground">
            {inline(heading[2]!, `h-${i}`)}
          </h3>
        ),
      );
      i++;
      continue;
    }
    if (line.startsWith("```")) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith("```")) code.push(lines[i++]!);
      i++;
      blocks.push(
        <pre key={`code-${i}`} className="my-4 overflow-auto rounded-md bg-muted p-3 font-mono text-xs">
          {code.join("\n")}
        </pre>,
      );
      continue;
    }
    if (line.startsWith(">")) {
      const quote: string[] = [];
      while (i < lines.length && lines[i]!.startsWith(">")) quote.push(lines[i++]!.replace(/^>\s?/, ""));
      blocks.push(
        <blockquote key={`bq-${i}`} className="my-4 rounded-r-md border-l-2 border-primary/40 bg-muted/30 py-2 pl-3.5 pr-3 text-xs leading-relaxed text-muted-foreground">
          {inline(quote.join("\n"), `bq-${i}`)}
        </blockquote>,
      );
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: { text: string; nested: boolean }[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
        const cur = lines[i++]!;
        items.push({ text: cur.replace(/^\s*[-*]\s+/, ""), nested: /^\s{2,}/.test(cur) });
      }
      blocks.push(
        <ul key={`ul-${i}`} className="my-3 space-y-1.5 pl-4 text-sm leading-relaxed">
          {items.map((item, idx) => (
            <li key={idx} className={`list-disc text-foreground/90 ${item.nested ? "ml-5 list-[circle]" : ""}`}>
              {inline(item.text, `ul-${i}-${idx}`)}
            </li>
          ))}
        </ul>,
      );
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: { text: string; nestedBullets: string[] }[] = [];
      while (i < lines.length) {
        const cur = lines[i]!;
        if (/^\s*\d+\.\s+/.test(cur)) {
          items.push({ text: cur.replace(/^\s*\d+\.\s+/, ""), nestedBullets: [] });
          i++;
        } else if (/^\s{2,}[-*]\s+/.test(cur) && items.length > 0) {
          items.at(-1)!.nestedBullets.push(cur.replace(/^\s*[-*]\s+/, ""));
          i++;
        } else if (!cur.trim()) {
          // 跳过有序列表项之间的单个或多个空行，避免把同一个列表拆成多个从 1 开始的 <ol>
          let nextNonEmpty = i + 1;
          while (nextNonEmpty < lines.length && !lines[nextNonEmpty]!.trim()) nextNonEmpty++;
          if (nextNonEmpty < lines.length && /^\s*(?:\d+\.\s+|\s{2,}[-*]\s+)/.test(lines[nextNonEmpty]!)) {
            i = nextNonEmpty;
          } else {
            break;
          }
        } else {
          break;
        }
      }
      blocks.push(
        <ol key={`ol-${i}`} className="my-3 list-decimal space-y-2 pl-5 text-sm leading-relaxed">
          {items.map((item, idx) => (
            <li key={idx} className="text-foreground/90">
              <span>{inline(item.text, `ol-${i}-${idx}`)}</span>
              {item.nestedBullets.length > 0 && (
                <ul className="mt-1 space-y-1 pl-4">
                  {item.nestedBullets.map((sub, subIdx) => (
                    <li key={subIdx} className="list-disc text-foreground/85">
                      {inline(sub, `ol-${i}-${idx}-${subIdx}`)}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ol>,
      );
      continue;
    }
    const paragraph: string[] = [line];
    i++;
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !/^(?:#{1,6}\s|\||>|```|\s*[-*]\s|\s*\d+\.\s|\s*(?:[-*_]){3,}\s*$)/.test(lines[i]!)
    ) {
      paragraph.push(lines[i++]!);
    }
    blocks.push(
      <p key={`p-${i}`} className="my-3 whitespace-pre-wrap font-serif text-sm leading-loose text-foreground/95">
        {inline(paragraph.join("\n"), `p-${i}`)}
      </p>,
    );
  }
  return blocks;
}

export function DissectMarkdown({
  content,
  onAnchorJump,
  ariaLabel = "拆书报告预览",
}: {
  content: string;
  onAnchorJump?: ((target: AnchorJumpTarget) => void) | undefined;
  ariaLabel?: string;
}) {
  const [limit, setLimit] = useState(500);
  const all = content.split("\n");
  // 若第 limit 行正好落在表格中间，自动延展到当前表格结束，避免把一张表格拦腰截断
  let effectiveLimit = Math.min(limit, all.length);
  while (effectiveLimit < all.length && /^\|/.test(all[effectiveLimit]!)) {
    effectiveLimit++;
  }
  const blocks = renderMarkdownBlocks(all.slice(0, effectiveLimit).join("\n"), onAnchorJump);
  return (
    <article aria-label={ariaLabel} className="h-full overflow-auto bg-card px-6 py-6 text-foreground">
      <div className="mx-auto max-w-3xl">
        {blocks}
        {all.length > effectiveLimit && (
          <div className="mt-4 flex items-center gap-2">
            <button
              type="button"
              onClick={() => setLimit(effectiveLimit + 500)}
              className="inline-flex h-8 items-center rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted"
            >
              继续阅读后 500 行（剩余 {all.length - effectiveLimit} 行）
            </button>
            <button
              type="button"
              onClick={() => setLimit(all.length)}
              className="inline-flex h-8 items-center rounded-md px-3 text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              展开全部
            </button>
          </div>
        )}
      </div>
    </article>
  );
}
