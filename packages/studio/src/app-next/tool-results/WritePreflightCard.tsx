import { useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, FileText, XCircle } from "lucide-react";

import { asRecord, getNumber, getString, getToolResultData, type ToolResultRenderer, type ToolResultRendererContext } from "./types";

interface DiagnosticRow {
  readonly code: string;
  readonly message: string;
  readonly whatHappened?: string;
  readonly whyItMatters?: string;
  readonly suggestedAction?: string;
}

/** 只读 preflight 返回的 explanation 三段式，不按 code 自造文案。 */
function readDiagnostics(value: unknown): DiagnosticRow[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const record = asRecord(item);
    if (!record) return [];
    const explanation = asRecord(record.explanation);
    return [{
      code: getString(record.code, "other"),
      message: getString(record.message),
      whatHappened: explanation ? getString(explanation.whatHappened) : "",
      whyItMatters: explanation ? getString(explanation.whyItMatters) : "",
      suggestedAction: explanation ? getString(explanation.suggestedAction) : "",
    }];
  });
}

function DiagnosticList({ rows, tone }: { rows: readonly DiagnosticRow[]; tone: "block" | "warn" }) {
  if (rows.length === 0) return null;
  const Icon = tone === "block" ? XCircle : AlertTriangle;
  const color = tone === "block" ? "text-destructive" : "text-warning";
  return (
    <ul className="space-y-1.5">
      {rows.map((row) => (
        <li key={`${tone}-${row.code}`} className="text-xs">
          <div className="flex items-start gap-1.5">
            <Icon className={`mt-0.5 size-3.5 shrink-0 ${color}`} />
            <div className="min-w-0">
              <p className="text-foreground">{row.whatHappened || row.message}</p>
              {row.whyItMatters && <p className="text-muted-foreground">{row.whyItMatters}</p>}
              {row.suggestedAction && (
                <p className="flex items-start gap-1 text-muted-foreground">
                  <ChevronRight className="mt-0.5 size-3 shrink-0" />
                  <span>{row.suggestedAction}</span>
                </p>
              )}
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

interface ReceiptCategoryRow {
  readonly label: string;
  readonly tier?: "must" | "pool";
  readonly items: readonly string[];
  readonly sharePercent: number;
  readonly approxChars: number;
}

interface ReceiptFoldedRow {
  readonly title: string;
  readonly categoryLabel: string;
  readonly chapter?: number;
  readonly summary?: string;
  readonly reason: string;
  readonly refetchHint?: string;
}

interface ContextReceiptView {
  readonly asOfChapter: number;
  readonly headline: string;
  readonly categories: readonly ReceiptCategoryRow[];
  readonly mustHaveCategories: readonly ReceiptCategoryRow[];
  readonly poolCategories: readonly ReceiptCategoryRow[];
  readonly foldedPointers: readonly ReceiptFoldedRow[];
  readonly includesUnconfirmedVolumeSummary: boolean;
}

function parseCategoryRows(rawList: unknown): ReceiptCategoryRow[] {
  if (!Array.isArray(rawList)) return [];
  return rawList.flatMap((item) => {
    const rec = asRecord(item);
    if (!rec) return [];
    const label = getString(rec.label);
    if (!label) return [];
    const items = Array.isArray(rec.items)
      ? rec.items.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : [];
    const tier = rec.tier === "must" || rec.tier === "pool" ? rec.tier : undefined;
    return [{
      label,
      ...(tier ? { tier } : {}),
      items,
      sharePercent: getNumber(rec.sharePercent) ?? 0,
      approxChars: getNumber(rec.approxChars) ?? 0,
    }];
  });
}

function readContextReceipt(data: Record<string, unknown>): ContextReceiptView | null {
  const recallSummary = asRecord(data.recallSummary);
  const raw = asRecord(data.contextReceipt) ?? (recallSummary ? asRecord(recallSummary.contextReceipt) : null);
  if (!raw) return null;
  const headline = getString(raw.headline);
  if (!headline) return null;
  const categories = parseCategoryRows(raw.categories);
  const mustHaveCategories = parseCategoryRows(raw.mustHaveCategories);
  const poolCategories = parseCategoryRows(raw.poolCategories);
  const foldedPointers = Array.isArray(raw.foldedPointers)
    ? raw.foldedPointers.flatMap((item) => {
        const rec = asRecord(item);
        if (!rec) return [];
        const title = getString(rec.title);
        if (!title) return [];
        const refetchHint = getString(rec.refetchHint);
        const chapter = getNumber(rec.chapter);
        const summary = getString(rec.summary);
        return [{
          title,
          categoryLabel: getString(rec.categoryLabel, "相关资料"),
          ...(chapter !== null && chapter !== undefined ? { chapter } : {}),
          ...(summary ? { summary } : {}),
          reason: getString(rec.reason, "因篇幅限制折叠为可回查目录"),
          ...(refetchHint ? { refetchHint } : {}),
        }];
      })
    : [];
  return {
    asOfChapter: getNumber(raw.asOfChapter) ?? 0,
    headline,
    categories,
    mustHaveCategories,
    poolCategories,
    foldedPointers,
    includesUnconfirmedVolumeSummary: raw.includesUnconfirmedVolumeSummary === true,
  };
}

function ContextReceiptSection({ receipt }: { receipt: ContextReceiptView }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div
      data-testid="write-preflight-context-receipt"
      className="rounded-md border border-border/70 bg-muted/25 px-2.5 py-2 text-xs"
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-start justify-between gap-2 text-left"
        aria-expanded={expanded}
      >
        <span className="flex min-w-0 items-start gap-1.5">
          <FileText className="mt-0.5 size-3.5 shrink-0 text-primary/80" />
          <span className="min-w-0">
            <span className="font-medium text-foreground">{receipt.headline}</span>
            <span className="ml-1.5 text-muted-foreground">
              （截至第 {receipt.asOfChapter} 章）
            </span>
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-0.5 text-2xs text-muted-foreground">
          {expanded ? "收起明细" : "查看明细"}
          {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        </span>
      </button>

      {receipt.includesUnconfirmedVolumeSummary && (
        <p className="mt-1.5 flex items-center gap-1 text-2xs text-warning">
          <AlertTriangle className="size-3 shrink-0" />
          <span>包含尚未确认的卷摘要，如有出入可先在谋篇中核对。</span>
        </p>
      )}

      {expanded && (
        <div className="mt-2 space-y-2 border-t border-border/60 pt-2">
          {receipt.mustHaveCategories.length > 0 || receipt.poolCategories.length > 0 ? (
            <div className="space-y-2">
              {receipt.mustHaveCategories.length > 0 && (
                <div>
                  <p className="mb-1 text-2xs font-medium text-foreground">必带资料</p>
                  <ul className="space-y-1">
                    {receipt.mustHaveCategories.map((cat) => (
                      <li key={`must-${cat.label}`} className="flex flex-col gap-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-foreground">{cat.label}</span>
                          <span className="tabular-nums text-muted-foreground">
                            约 {cat.approxChars} 字 · 占 {cat.sharePercent}%
                          </span>
                        </div>
                        {cat.items.length > 0 && (
                          <p className="text-2xs text-muted-foreground">{cat.items.join("、")}</p>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {receipt.poolCategories.length > 0 && (
                <div>
                  <p className="mb-1 text-2xs font-medium text-muted-foreground">从资料池挑入</p>
                  <ul className="space-y-1">
                    {receipt.poolCategories.map((cat) => (
                      <li key={`pool-${cat.label}`} className="flex flex-col gap-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-foreground">{cat.label}</span>
                          <span className="tabular-nums text-muted-foreground">
                            约 {cat.approxChars} 字 · 占 {cat.sharePercent}%
                          </span>
                        </div>
                        {cat.items.length > 0 && (
                          <p className="text-2xs text-muted-foreground">{cat.items.join("、")}</p>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : receipt.categories.length > 0 ? (
            <ul className="space-y-1">
              {receipt.categories.map((cat) => (
                <li key={cat.label} className="flex flex-col gap-0.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">{cat.label}</span>
                    <span className="tabular-nums text-muted-foreground">
                      约 {cat.approxChars} 字 · 占 {cat.sharePercent}%
                    </span>
                  </div>
                  {cat.items.length > 0 && (
                    <p className="text-2xs text-muted-foreground">{cat.items.join("、")}</p>
                  )}
                </li>
              ))}
            </ul>
          ) : null}

          {receipt.foldedPointers.length > 0 && (
            <div className="rounded border border-warning/30 bg-warning/5 px-2 py-1.5">
              <p className="font-medium text-warning">
                折进可回查目录（{receipt.foldedPointers.length} 项）
              </p>
              <ul className="mt-1 space-y-0.5 text-2xs text-muted-foreground">
                {receipt.foldedPointers.map((item) => (
                  <li key={`${item.categoryLabel}-${item.title}`}>
                    · {item.chapter !== undefined ? `[第${item.chapter}章] ` : ""}{item.title}（{item.categoryLabel}）— {item.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** chapter.preflight 预检卡：能不能写、缺什么、建议怎么做。 */
export const WritePreflightCard: ToolResultRenderer = (context: ToolResultRendererContext) => {
  const data = asRecord(getToolResultData(context.result));
  if (!data) return null;

  const ok = data.ok === true;
  const chapterNumber = getNumber(data.chapterNumber);
  const blockers = readDiagnostics(data.blockers);
  const warnings = readDiagnostics(data.warningItems);
  const directive = getString(data.resolvedDirective);
  const needsUserConfirm = data.needsUserConfirm === true;
  const volume = asRecord(data.currentVolume);
  const platform = asRecord(data.platform);
  const recent = Array.isArray(data.recentChapters) ? data.recentChapters.length : 0;
  const receipt = readContextReceipt(data);

  return (
    <div data-testid="tool-result-write-preflight" className="space-y-3 rounded-lg border border-border bg-card p-3 text-sm">
      <div className="flex items-center gap-2">
        {ok ? <CheckCircle2 className="size-4 text-success" /> : <XCircle className="size-4 text-destructive" />}
        <span className="font-medium">
          {ok ? "写前检查通过" : "写前检查未通过"}
          {chapterNumber ? ` · 第${chapterNumber}章` : ""}
        </span>
        {warnings.length > 0 && (
          <span className="text-xs text-warning">{warnings.length} 条提醒</span>
        )}
      </div>

      {directive && (
        <p className="text-xs text-muted-foreground">
          本章目标：<span className="text-foreground">{directive}</span>
          {needsUserConfirm && <span className="ml-1 text-warning">（来自焦点默认，需你确认）</span>}
        </p>
      )}

      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
        {volume && <span>卷纲：{getString(volume.title) || "未命名"}</span>}
        {platform && <span>平台：{getString(platform.label) || getString(platform.platform)}</span>}
        <span>近章记忆：{recent} 条</span>
      </div>

      {receipt && <ContextReceiptSection receipt={receipt} />}

      <DiagnosticList rows={blockers} tone="block" />
      <DiagnosticList rows={warnings} tone="warn" />

      {!ok && (
        <p className="border-t border-border pt-2 text-xs text-muted-foreground">
          阻断项未解决前不要直接写正文，先按上面的建议处理。
        </p>
      )}
    </div>
  );
};
