/**
 * LiteHealthAndFactsPanel —— 「手机与体检」下半区：轻量体检与章后事实。
 *
 * 替代旧 4269 行 NarrativeMemoryPanel 的作者日常路径：
 * - 连续性体检：全书级 11 类零 AI 检查（GET /api/books/:id/continuity/check），
 *   按严重度列出问题，每条可展开解释、跳到章节、就地知情豁免/取消豁免；
 * - 本章事实变动极简列表：待确认就地批准/驳回，已生效的行内二次确认后撤销；
 * - 证据链查询保留（凭什么结算成这样）。
 *
 * 事实写操作都走既有 memory 事件/事实端点；豁免走 continuity/exemptions 端点，
 * 不发明新通道。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { CircleCheck, ChevronDown, Loader2, MapPin, RotateCcw, ShieldAlert, TriangleAlert } from "lucide-react";

import { toast } from "@/components/ui/toast";
import { scanMetaLeaks } from "../../engine/compliance/prose-lenses";
import {
  fetchPendingEvents,
  mutatePendingEvent,
  type PendingEvent,
} from "./narrative-pending-events";
import {
  fetchFactsByEntity,
  filterFactsAsOfChapter,
  retireFact,
  type EntityFact,
} from "./narrative-fact-edits";
import {
  exemptContinuityIssue,
  fetchContinuityCheck,
  unexemptContinuityIssue,
  type ContinuityCheckResultLite,
  type ContinuityIssueLite,
} from "./continuity-check-client";
import { EvidenceChainLookup } from "./EvidenceChainLookup";

export const WORKBENCH_NARRATOR_PROMPT_EVENT = "novelfork:narrator-prompt";

export interface LiteHealthAndFactsPanelProps {
  readonly bookId: string;
  readonly currentChapter?: number;
  /** 当前稿纸正文（穿帮词扫描用，零 Token 本地规则）。 */
  readonly content?: string;
  readonly onOpenChapter?: (chapterNumber: number, quote?: string) => void;
  readonly onSendToNarrator?: (message: string) => Promise<void> | void;
  readonly onRequestTargetedFix?: (issue: ContinuityIssueLite, prompt: string) => void;
}

function buildTargetedFixPrompt(issue: ContinuityIssueLite): string {
  const chapter = issue.currentQuote?.chapter ?? issue.chapter;
  const target = chapter ? `第 ${chapter} 章` : "涉及的章节";
  const constraint = issue.priorQuote && issue.currentQuote
    ? `请只针对${target}这句与第 ${issue.priorQuote.chapter} 章原句矛盾的地方做最小修改，不要重写整章，不要改对照原句或其他章节。`
    : `请只针对${target}中引发这个问题的句子做最小修改，不要重写整章，不要改其他章节。`;
  return [
    constraint,
    `问题：${issue.title}`,
    issue.detail,
    issue.priorQuote ? `对照原句（第 ${issue.priorQuote.chapter} 章）：${JSON.stringify(issue.priorQuote.text)}` : "",
    issue.currentQuote ? `本章原句（第 ${issue.currentQuote.chapter} 章）：${JSON.stringify(issue.currentQuote.text)}`
      : "尚未定位本章原句，请先核对正文；若无法确定具体句子，只说明情况，不要修改。",
  ].filter(Boolean).join("\n");
}

function severityRank(severity?: string): number {
  if (severity === "error" || severity === "critical") return 0;
  if (severity === "warning") return 1;
  return 2;
}

const SEVERITY_TONE: Readonly<Record<string, string>> = {
  error: "text-destructive",
  warning: "text-warning",
  info: "text-muted-foreground",
};

function isCompletedUnresolved(issue: ContinuityIssueLite): boolean {
  return issue.kind === "completed-unresolved";
}

export function LiteHealthAndFactsPanel({
  bookId,
  currentChapter,
  content,
  onOpenChapter,
  onSendToNarrator,
  onRequestTargetedFix,
}: LiteHealthAndFactsPanelProps) {
  const [check, setCheck] = useState<ContinuityCheckResultLite | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [pendingEvents, setPendingEvents] = useState<readonly PendingEvent[]>([]);
  const [chapterFacts, setChapterFacts] = useState<readonly EntityFact[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmUndoId, setConfirmUndoId] = useState<string | null>(null);
  // 豁免交互状态：exemptingFingerprint 为展开中豁免表单的那条
  const [exemptingFingerprint, setExemptingFingerprint] = useState<string | null>(null);
  const [exemptReason, setExemptReason] = useState("");
  const [exemptBusy, setExemptBusy] = useState(false);
  const [confirmUnexemptFingerprint, setConfirmUnexemptFingerprint] = useState<string | null>(null);
  const [expandedFingerprints, setExpandedFingerprints] = useState<ReadonlySet<string>>(() => new Set());
  const [exemptedOpen, setExemptedOpen] = useState(false);

  const metaLeaks = useMemo(() => (content ? scanMetaLeaks(content) : []), [content]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setCheckError(null);
    const [checkOutcome, events, groups] = await Promise.all([
      fetchContinuityCheck(bookId)
        .then((result) => ({ ok: true as const, result }))
        .catch((cause: unknown) => ({ ok: false as const, cause })),
      fetchPendingEvents(bookId).catch(() => [] as PendingEvent[]),
      fetchFactsByEntity(bookId).catch(() => []),
    ]);
    if (checkOutcome.ok) {
      setCheck(checkOutcome.result);
    } else {
      setCheck(null);
      setCheckError(checkOutcome.cause instanceof Error ? checkOutcome.cause.message : "连续性体检读取失败");
    }
    setPendingEvents(events);
    // 当前章事实变动：sourceChapter 对得上当前章的 open fact
    const scoped = groups.flatMap((group) => group.facts)
      .filter((fact) => typeof currentChapter === "number" && fact.sourceChapter === currentChapter);
    setChapterFacts(filterFactsAsOfChapter(scoped, currentChapter).live);
    setLoading(false);
  }, [bookId, currentChapter]);

  useEffect(() => {
    void load().catch((cause) => {
      setError(cause instanceof Error ? cause.message : "体检数据读取失败");
      setLoading(false);
    });
  }, [load]);

  const chapterPending = useMemo(
    () => pendingEvents.filter((event) => typeof currentChapter !== "number" || event.chapterNumber === currentChapter).slice(0, 12),
    [pendingEvents, currentChapter],
  );

  // 完结书未回收 / 未闭合的硬校验置顶；其余按严重度 → 章号排序
  const sortedIssues = useMemo(() => {
    const issues = check?.issues ?? [];
    const completedBook = check?.completed === true;
    return [...issues].sort((a, b) => {
      const pinA = completedBook && isCompletedUnresolved(a) ? 1 : 0;
      const pinB = completedBook && isCompletedUnresolved(b) ? 1 : 0;
      if (pinA !== pinB) return pinB - pinA;
      const severity = severityRank(a.severity) - severityRank(b.severity);
      if (severity !== 0) return severity;
      return (a.chapter ?? 0) - (b.chapter ?? 0);
    });
  }, [check]);

  const exemptedIssues = useMemo(() => check?.exempted ?? [], [check]);

  const stats = useMemo(() => {
    const issues = check?.issues ?? [];
    return {
      error: issues.filter((issue) => severityRank(issue.severity) === 0).length,
      warning: issues.filter((issue) => issue.severity === "warning").length,
      info: issues.filter((issue) => severityRank(issue.severity) === 2).length,
    };
  }, [check]);

  const toggleExpanded = useCallback((fingerprint: string) => {
    setExpandedFingerprints((previous) => {
      const next = new Set(previous);
      if (next.has(fingerprint)) next.delete(fingerprint);
      else next.add(fingerprint);
      return next;
    });
  }, []);

  const beginExempt = useCallback((issue: ContinuityIssueLite) => {
    if (exemptingFingerprint === issue.fingerprint) {
      setExemptingFingerprint(null);
      setExemptReason("");
      return;
    }
    setExemptingFingerprint(issue.fingerprint);
    setExemptReason("");
  }, [exemptingFingerprint]);

  const commitExempt = useCallback(async (issue: ContinuityIssueLite) => {
    const reason = exemptReason.trim();
    if (!reason || exemptBusy) return;
    setExemptBusy(true);
    setActionError(null);
    try {
      await exemptContinuityIssue(bookId, {
        fingerprint: issue.fingerprint,
        kind: issue.kind,
        reason,
        titleSnapshot: issue.title,
      });
      setExemptingFingerprint(null);
      setExemptReason("");
      await load();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "豁免没有保存");
    } finally {
      setExemptBusy(false);
    }
  }, [exemptReason, exemptBusy, bookId, load]);

  const commitUnexempt = useCallback(async (issue: ContinuityIssueLite) => {
    setBusyId(issue.fingerprint);
    setActionError(null);
    try {
      await unexemptContinuityIssue(bookId, issue.fingerprint);
      setConfirmUnexemptFingerprint(null);
      await load();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "取消豁免失败");
    } finally {
      setBusyId(null);
    }
  }, [bookId, load]);

  const mutateEvent = useCallback(async (event: PendingEvent, action: "approve" | "reject") => {
    if (!event.id) return;
    setBusyId(event.id);
    setActionError(null);
    try {
      await mutatePendingEvent(bookId, event.id, action, { reason: "工作台体检卡就地处理" });
      await load();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "事件操作失败");
    } finally {
      setBusyId(null);
    }
  }, [bookId, load]);

  const undoFact = useCallback(async (fact: EntityFact) => {
    setBusyId(fact.id);
    setActionError(null);
    try {
      await retireFact(bookId, fact.id, { reason: "工作台撤销该条" });
      setConfirmUndoId(null);
      await load();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "撤销失败");
    } finally {
      setBusyId(null);
    }
  }, [bookId, load]);

  const errorTotal = stats.error;
  const completedBook = check?.completed === true;

  const requestTargetedFix = async (issue: ContinuityIssueLite) => {
    const prompt = buildTargetedFixPrompt(issue);
    setActionError(null);
    try {
      const event = new CustomEvent(WORKBENCH_NARRATOR_PROMPT_EVENT, {
        detail: { bookId, prompt, issue, source: "continuity-targeted-fix" },
        cancelable: true,
      });
      const unhandled = window.dispatchEvent(event);
      if (onRequestTargetedFix) onRequestTargetedFix(issue, prompt);
      else if (unhandled) await onSendToNarrator?.(prompt);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "修句请求发送失败");
    }
  };

  const renderQuote = (label: string, quote: NonNullable<ContinuityIssueLite["currentQuote"]>) => (
    <figure className="min-w-0 rounded bg-background/70 px-2 pb-2">
      <figcaption className="flex min-h-8 flex-wrap items-center gap-x-1 text-2xs text-muted-foreground">
        <span>{label}</span>
        {onOpenChapter ? (
          <button type="button" onClick={() => onOpenChapter(quote.chapter, quote.text)} className="min-h-8 rounded px-1 tabular-nums text-primary hover:bg-primary/10">
            第 {quote.chapter} 章
          </button>
        ) : <span className="tabular-nums">第 {quote.chapter} 章</span>}
      </figcaption>
      <blockquote className="break-words text-2xs leading-5 text-foreground/90">{quote.text}</blockquote>
    </figure>
  );

  const renderIssue = (issue: ContinuityIssueLite) => {
    const expanded = expandedFingerprints.has(issue.fingerprint);
    const exempting = exemptingFingerprint === issue.fingerprint;
    const pinned = completedBook && isCompletedUnresolved(issue);
    const tone = SEVERITY_TONE[issue.severity] ?? SEVERITY_TONE.info;
    return (
      <li
        key={issue.fingerprint}
        data-testid={`continuity-issue-${issue.fingerprint}`}
        data-severity={issue.severity}
        className={`rounded-md border px-2 py-1.5 ${
          issue.severity === "error"
            ? "border-destructive/25 bg-destructive/5"
            : issue.severity === "warning"
              ? "border-warning/25 bg-warning/5"
              : "border-border/60 bg-muted/30"
        }`}
      >
        <div className="flex items-start gap-1.5">
          <TriangleAlert className={`mt-0.5 size-3 shrink-0 ${tone}`} strokeWidth={1.65} />
          <button
            type="button"
            aria-expanded={expanded}
            data-testid={`continuity-expand-${issue.fingerprint}`}
            onClick={() => toggleExpanded(issue.fingerprint)}
            className="flex min-h-8 min-w-0 flex-1 items-start gap-1 text-left"
          >
            <span className="min-w-0 flex-1 text-2xs leading-4 text-foreground/90">
              {pinned ? <span className="mr-1 rounded bg-destructive/12 px-1 py-0 font-medium text-destructive">完结未回收</span> : null}
              {issue.title}
            </span>
            <ChevronDown
              className={`mt-0.5 size-3 shrink-0 text-muted-foreground transition-transform duration-150 ease-out ${expanded ? "rotate-180" : ""}`}
              strokeWidth={1.65}
            />
          </button>
          {typeof issue.chapter === "number" && issue.chapter > 0 && onOpenChapter ? (
            <button
              type="button"
              data-testid={`continuity-jump-${issue.fingerprint}`}
              title={`打开第 ${issue.chapter} 章`}
              onClick={() => onOpenChapter(issue.chapter!)}
              className="inline-flex h-8 shrink-0 items-center gap-0.5 rounded px-1 text-2xs tabular-nums text-primary transition-colors hover:bg-primary/10"
            >
              <MapPin className="size-3" strokeWidth={1.65} />第 {issue.chapter} 章
            </button>
          ) : null}
        </div>
        {issue.priorQuote || issue.currentQuote ? (
          <div className={`grid gap-1 ${issue.priorQuote && issue.currentQuote ? "grid-cols-2" : ""}`} aria-label="连续性原句对照">
            {issue.priorQuote ? renderQuote(issue.priorQuote.chapter >= (issue.currentQuote?.chapter ?? issue.chapter ?? Infinity) ? "对照原句" : "前文原句", issue.priorQuote) : null}
            {issue.currentQuote ? renderQuote("本章原句", issue.currentQuote) : null}
          </div>
        ) : null}
        {expanded ? (
          <div className="mt-1 space-y-1.5 pl-5" data-testid={`continuity-detail-${issue.fingerprint}`}>
            {issue.detail ? <p className="text-2xs leading-4 text-foreground/80">{issue.detail}</p> : null}
            {issue.evidence && !issue.currentQuote ? (
              <p className="line-clamp-2 rounded bg-background/70 px-1.5 py-1 text-2xs italic leading-4 text-muted-foreground">「{issue.evidence}」</p>
            ) : null}
            {issue.explanation?.suggestedAction ? (
              <p className="text-2xs leading-4 text-muted-foreground">建议：{issue.explanation.suggestedAction}</p>
            ) : null}
          </div>
        ) : null}
        <div className="mt-1 flex flex-wrap gap-x-1 pl-5">
          <button
            type="button"
            onClick={() => void requestTargetedFix(issue)}
            className="inline-flex h-8 items-center rounded px-1.5 text-2xs font-medium text-primary transition-colors hover:bg-primary/10"
          >
            只修这几句
          </button>
          <button
            type="button"
            aria-expanded={exempting}
            aria-controls={`continuity-exempt-form-${issue.fingerprint}`}
            data-testid={`continuity-exempt-${issue.fingerprint}`}
            onClick={() => beginExempt(issue)}
            className="inline-flex h-8 items-center rounded px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            有意安排（豁免）
          </button>
        </div>
        {exempting ? (
          <div className="mt-1 rounded-md bg-primary/5 p-2" id={`continuity-exempt-form-${issue.fingerprint}`} data-testid={`continuity-exempt-form-${issue.fingerprint}`}>
            <label className="block text-2xs text-muted-foreground" htmlFor={`exempt-reason-${issue.fingerprint}`}>
              为什么这是刻意安排？
            </label>
            <input
              id={`exempt-reason-${issue.fingerprint}`}
              type="text"
              value={exemptReason}
              onChange={(event) => setExemptReason(event.target.value)}
              placeholder="如：假死伏笔，第 80 章揭晓"
              className="mt-1 h-8 w-full rounded-md border border-border bg-background px-2 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
            <div className="mt-1.5 flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => { setExemptingFingerprint(null); setExemptReason(""); }}
                className="inline-flex h-8 items-center rounded px-2 text-2xs text-muted-foreground transition-colors hover:bg-muted"
              >
                取消
              </button>
              <button
                type="button"
                data-testid={`continuity-exempt-confirm-${issue.fingerprint}`}
                disabled={!exemptReason.trim() || exemptBusy}
                onClick={() => void commitExempt(issue)}
                className="inline-flex h-8 items-center rounded px-2 text-2xs font-medium text-primary transition-colors hover:bg-primary/10 disabled:opacity-40"
              >
                确认豁免
              </button>
            </div>
          </div>
        ) : null}
      </li>
    );
  };

  return (
    <section className="flex min-h-0 flex-col" aria-label="体检与事实" data-testid="lite-health-panel">
      {/* 连续性体检：全书级 11 类零 AI 检查 */}
      <div className="shrink-0 border-b border-border px-3 py-2.5">
        <div className="flex items-center gap-2">
          <ShieldAlert className={`size-4 ${errorTotal > 0 ? "text-destructive" : "text-muted-foreground"}`} strokeWidth={1.65} />
          <span className="text-xs font-medium text-foreground">连续性体检</span>
          {loading ? <Loader2 className="size-3 animate-spin text-muted-foreground" /> : null}
          <button
            type="button"
            onClick={() => void load()}
            className="ml-auto inline-flex h-8 items-center rounded px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            刷新
          </button>
        </div>
        {checkError ? (
          <div className="mt-1.5 rounded-md border border-destructive/25 bg-destructive/5 px-2 py-1.5" role="alert" data-testid="continuity-error">
            <p className="text-2xs leading-4 text-destructive">连续性体检没能跑完：{checkError}</p>
            <button
              type="button"
              data-testid="continuity-retry"
              onClick={() => void load()}
              className="mt-1 inline-flex h-8 items-center rounded px-1.5 text-2xs font-medium text-primary transition-colors hover:bg-primary/10"
            >
              重新检查
            </button>
          </div>
        ) : null}
        {check ? (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-2xs tabular-nums">
            {completedBook ? (
              <span className="rounded bg-primary/10 px-1.5 py-0.5 font-medium text-primary">本书已完结</span>
            ) : null}
            {errorTotal > 0 ? (
              <span className="rounded bg-destructive/12 px-1.5 py-0.5 font-medium text-destructive">严重 {errorTotal}</span>
            ) : null}
            {stats.warning > 0 ? (
              <span className="rounded bg-warning/12 px-1.5 py-0.5 text-warning">警告 {stats.warning}</span>
            ) : null}
            {stats.info > 0 ? (
              <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground">提示 {stats.info}</span>
            ) : null}
            {errorTotal === 0 && stats.warning === 0 && sortedIssues.length === 0 ? (
              <span className="inline-flex items-center gap-1 rounded bg-primary/8 px-1.5 py-0.5 text-primary" data-testid="continuity-all-clear">
                <CircleCheck className="size-3" strokeWidth={1.65} />
                {exemptedIssues.length > 0 ? "豁免之外没有新的连续性问题" : "全书连续性问题清零"}
              </span>
            ) : null}
            {metaLeaks.length > 0 ? (
              <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-destructive">本章穿帮词 {metaLeaks.length}</span>
            ) : null}
          </div>
        ) : null}
        {sortedIssues.length > 0 ? (
          <ul className="mt-1.5 max-h-56 space-y-1 overflow-y-auto" aria-label="连续性问题列表">
            {sortedIssues.map(renderIssue)}
          </ul>
        ) : null}
        {exemptedIssues.length > 0 ? (
          <div className="mt-1.5">
            <button
              type="button"
              aria-expanded={exemptedOpen}
              data-testid="continuity-exempted-toggle"
              onClick={() => setExemptedOpen((open) => !open)}
              className="inline-flex h-8 items-center gap-1 rounded px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <ChevronDown className={`size-3 transition-transform duration-150 ease-out ${exemptedOpen ? "rotate-180" : ""}`} strokeWidth={1.65} />
              已豁免 {exemptedIssues.length} 条
            </button>
            {exemptedOpen ? (
              <ul className="mt-1 space-y-1" aria-label="已豁免列表" data-testid="continuity-exempted-list">
                {exemptedIssues.map((issue) => {
                  const confirming = confirmUnexemptFingerprint === issue.fingerprint;
                  return (
                    <li
                      key={issue.fingerprint}
                      data-testid={`continuity-exempted-${issue.fingerprint}`}
                      className="rounded-md border border-border/50 bg-muted/30 px-2 py-1.5"
                    >
                      <p className="text-2xs leading-4 text-foreground/70">{issue.title}</p>
                      {typeof issue.chapter === "number" && issue.chapter > 0 ? (
                        <p className="mt-0.5 text-2xs tabular-nums text-muted-foreground/80">第 {issue.chapter} 章</p>
                      ) : null}
                      {confirming ? (
                        <span className="mt-1 inline-flex items-center gap-1" role="group" aria-label="确认取消豁免">
                          <span className="text-2xs text-muted-foreground">取消后它会重新出现在检查里</span>
                          <button
                            type="button"
                            data-testid={`continuity-unexempt-confirm-${issue.fingerprint}`}
                            disabled={busyId === issue.fingerprint}
                            onClick={() => void commitUnexempt(issue)}
                            className="inline-flex h-8 items-center rounded px-1.5 text-2xs font-medium text-primary hover:bg-primary/10"
                          >
                            取消豁免
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmUnexemptFingerprint(null)}
                            className="inline-flex h-8 items-center rounded px-1.5 text-2xs text-muted-foreground hover:bg-muted"
                          >
                            留着
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          data-testid={`continuity-unexempt-${issue.fingerprint}`}
                          onClick={() => setConfirmUnexemptFingerprint(issue.fingerprint)}
                          className="mt-0.5 inline-flex h-8 items-center rounded px-1 text-2xs text-primary transition-colors hover:bg-primary/10"
                        >
                          取消豁免
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </div>
        ) : null}
        {onSendToNarrator && sortedIssues.length > 0 ? (
          <button
            type="button"
            data-testid="health-ask-narrator-fix"
            onClick={async () => {
              try {
                await onSendToNarrator(
                  `请审查并修复本书当前检出的连续性问题${typeof currentChapter === "number" ? `（重点看第 ${currentChapter} 章）` : ""}：` +
                  sortedIssues.slice(0, 5).map((issue) => `【${issue.severity}】${issue.title}`).join("；") +
                  "。逐条给出修复方案，涉及正文改动先给候选等我确认；确实刻意安排的条目告诉我豁免理由，由我决定豁免。",
                );
              } catch (error) {
                toast(error instanceof Error ? error.message : "未能发送体检修复请求，请重试。", "error");
              }
            }}
            className="mt-1.5 inline-flex h-8 items-center rounded px-2 text-2xs font-medium text-primary transition-colors hover:bg-primary/10"
          >
            发给 AI 逐条修
          </button>
        ) : null}
      </div>

      {/* 本章事实变动 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
        <p className="text-xs font-medium text-foreground">
          本章事实变动{typeof currentChapter === "number" ? <span className="ml-1 text-2xs text-muted-foreground tabular-nums">第 {currentChapter} 章</span> : null}
        </p>
        {error ? <p className="mt-1 text-2xs text-destructive" role="alert">{error}</p> : null}
        {actionError ? <p className="mt-1 text-2xs text-destructive" role="alert">{actionError}</p> : null}

        {chapterPending.length > 0 ? (
          <ul className="mt-1.5 space-y-1.5" aria-label="待确认事件">
            {chapterPending.map((event) => (
              <li key={event.id ?? `${event.subject}-${event.predicate}`} className="rounded-md border border-warning/25 bg-warning/5 px-2 py-1.5" data-testid={`lite-pending-${event.id}`}>
                <p className="text-2xs leading-4 text-foreground">
                  <span className="rounded bg-warning/15 px-1 py-0 text-warning">待确认</span>{" "}
                  {event.subject ?? event.entity} {event.predicate} {event.object}
                </p>
                {event.id ? (
                  <div className="mt-1 flex justify-end gap-1">
                    <button
                      type="button"
                      disabled={busyId === event.id}
                      onClick={() => void mutateEvent(event, "reject")}
                      className="inline-flex h-8 items-center rounded px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-muted"
                    >
                      驳回
                    </button>
                    <button
                      type="button"
                      disabled={busyId === event.id}
                      data-testid={`lite-approve-${event.id}`}
                      onClick={() => void mutateEvent(event, "approve")}
                      className="inline-flex h-8 items-center rounded px-1.5 text-2xs font-medium text-primary transition-colors hover:bg-primary/10"
                    >
                      批准
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}

        {chapterFacts.length > 0 ? (
          <ul className="mt-1.5 space-y-1" aria-label="已生效事实">
            {chapterFacts.slice(0, 10).map((fact) => (
              <li key={fact.id} className="flex items-start gap-1.5 rounded-md bg-muted/40 px-2 py-1.5" data-testid={`lite-fact-${fact.id}`}>
                <span className="min-w-0 flex-1 text-2xs leading-4 text-foreground/90">
                  {fact.subject} {fact.predicate} <span className="font-medium text-foreground">{fact.object}</span>
                </span>
                {confirmUndoId === fact.id ? (
                  <span className="inline-flex shrink-0 items-center gap-1" role="group" aria-label="确认撤销该条">
                    <button
                      type="button"
                      disabled={busyId === fact.id}
                      data-testid={`lite-confirm-undo-${fact.id}`}
                      onClick={() => void undoFact(fact)}
                      className="inline-flex h-8 items-center rounded px-1 text-2xs font-medium text-destructive hover:bg-destructive/10"
                    >
                      确认撤销
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmUndoId(null)}
                      className="inline-flex h-8 items-center rounded px-1 text-2xs text-muted-foreground hover:bg-muted"
                    >
                      保留
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    data-testid={`lite-undo-${fact.id}`}
                    onClick={() => setConfirmUndoId(fact.id)}
                    className="inline-flex h-8 shrink-0 items-center gap-0.5 rounded px-1 text-2xs text-muted-foreground transition-colors hover:bg-muted hover:text-destructive"
                    title="作废这条事实（历史保留，不进当前视图）"
                  >
                    <RotateCcw className="size-3" strokeWidth={1.65} />
                    撤销该条
                  </button>
                )}
              </li>
            ))}
          </ul>
        ) : null}

        {chapterPending.length === 0 && chapterFacts.length === 0 && !loading ? (
          <p className="mt-2 text-2xs text-muted-foreground">
            本章暂时没有事实变动记录。写完一章结算后，这里的条目可以就地批准或撤销。
          </p>
        ) : null}

        {/* 证据链：凭什么结算成这样 */}
        <div className="mt-3 border-t border-border/60 pt-2.5">
          <EvidenceChainLookup bookId={bookId} />
        </div>
      </div>
    </section>
  );
}
