/**
 * 搜索关键词提取与安全高亮渲染
 *
 * - 纯文本分段渲染，不使用 dangerouslySetInnerHTML，杜绝 XSS
 * - 支持多词空格切分、最长词优先、大小写不敏感、正则元字符字面转义
 * - 支持中文「第2章」类章号检索词对「第 2 章 / 第0002章 / 第二章」的同步高亮
 */
import React, { useMemo } from "react";

export interface HighlightSegment {
  text: string;
  highlighted: boolean;
}

const CHINESE_DIGITS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"] as const;

/** 将常见章号整数（1–9999）转为中文数字写法，用于「第2章」命中「第二章」时同步高亮 */
export function numberToChineseChapterNumeral(num: number): string | null {
  if (!Number.isInteger(num) || num <= 0 || num > 9999) return null;
  if (num < 10) return CHINESE_DIGITS[num]!;
  if (num < 20) return num === 10 ? "十" : `十${CHINESE_DIGITS[num % 10]}`;
  if (num < 100) {
    const tens = Math.floor(num / 10);
    const ones = num % 10;
    return `${CHINESE_DIGITS[tens]}十${ones === 0 ? "" : CHINESE_DIGITS[ones]}`;
  }
  const units = ["", "十", "百", "千"];
  const digits = String(num).split("").map(Number);
  let out = "";
  let zeroPending = false;
  for (let i = 0; i < digits.length; i += 1) {
    const d = digits[i]!;
    const unit = units[digits.length - 1 - i]!;
    if (d === 0) {
      zeroPending = true;
    } else {
      if (zeroPending && out.length > 0) out += "零";
      out += `${CHINESE_DIGITS[d]}${unit}`;
      zeroPending = false;
    }
  }
  return out || null;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 从查询串提取去重、最长优先的高亮词表（保留字面词，并为 `第N章` 补充常见格式模式）
 */
export function extractHighlightTerms(query: string): string[] {
  const rawTokens = query
    .trim()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  if (rawTokens.length === 0) return [];

  const expanded: string[] = [];
  for (const token of rawTokens) {
    expanded.push(token);
    const chapterMatch = token.match(/^第\s*0*(\d{1,4})\s*章$/);
    if (chapterMatch) {
      const num = Number.parseInt(chapterMatch[1]!, 10);
      expanded.push(`第${num}章`, `第 ${num} 章`, `第${String(num).padStart(4, "0")}章`);
      const cn = numberToChineseChapterNumeral(num);
      if (cn) {
        expanded.push(`第${cn}章`, `第 ${cn} 章`);
      }
    }
  }

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const term of expanded) {
    const key = term.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(term);
    }
  }

  // 最长词优先，避免短词抢占长词前缀
  unique.sort((a, b) => b.length - a.length);
  return unique;
}

/**
 * 将文本按匹配词切分为带 `highlighted` 标记的纯文本片段
 */
export function splitHighlightedSegments(text: string, query: string): HighlightSegment[] {
  if (!text) return [];
  const terms = extractHighlightTerms(query);
  if (terms.length === 0) return [{ text, highlighted: false }];

  const pattern = new RegExp(`(${terms.map(escapeRegExp).join("|")})`, "gi");
  const segments: HighlightSegment[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    const matchedText = match[0];
    if (!matchedText) continue;

    if (index > lastIndex) {
      segments.push({ text: text.slice(lastIndex, index), highlighted: false });
    }
    segments.push({ text: matchedText, highlighted: true });
    lastIndex = index + matchedText.length;
  }

  if (lastIndex < text.length) {
    segments.push({ text: text.slice(lastIndex), highlighted: false });
  }

  return segments.length > 0 ? segments : [{ text, highlighted: false }];
}

export interface HighlightedTextProps {
  text: string;
  query: string;
  className?: string;
  markClassName?: string;
}

/**
 * 高亮文本组件（主题自适应对比度，无内联 HTML 注入）
 */
export function HighlightedText({
  text,
  query,
  className,
  markClassName = "rounded-sm bg-primary/20 px-0.5 font-medium text-foreground",
}: HighlightedTextProps) {
  const segments = useMemo(() => splitHighlightedSegments(text, query), [text, query]);

  return (
    <span className={className}>
      {segments.map((seg, idx) =>
        seg.highlighted ? (
          <mark key={idx} className={markClassName}>
            {seg.text}
          </mark>
        ) : (
          <React.Fragment key={idx}>{seg.text}</React.Fragment>
        ),
      )}
    </span>
  );
}
