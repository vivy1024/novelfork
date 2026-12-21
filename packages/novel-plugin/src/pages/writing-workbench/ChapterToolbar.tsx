/**
 * ChapterToolbar — 章节编辑器底部可展开工具栏
 *
 * 仅做本地规则润色、审稿记录定位和全书发布检查。
 * 整章审查与局部修订从稿纸发起，使用编辑器的当前正文和选区。
 */
import { useEffect, useState } from "react";
import { ChevronUp, ChevronDown, Sparkles, Loader2, ShieldCheck, CheckCircle2, ListChecks } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { fetchJson } from "@/hooks/use-api";
import { toCompliancePlatform } from "./compliance-platform";
import { dispatchLocateInEditor, locateAuditIssueQuote, type AuditIssueLite } from "./audit-issue-actions";

type ToolbarTab = "humanize" | "issues" | "audit";

interface DeslopManualFlag {
  readonly rule: string;
  readonly excerpt: string;
  readonly reason: string;
  readonly instruction: string;
}

interface DeslopOutcome {
  readonly text: string;
  readonly autoEditCount: number;
  readonly manualFlags: readonly DeslopManualFlag[];
}

type ComplianceEvidence = {
  readonly ruleId: string;
  readonly rulePackId?: string;
  readonly source: string;
  readonly severity: "high" | "medium" | "low";
  readonly chapterNumber?: number;
  readonly chapterTitle?: string;
  readonly message: string;
  readonly context?: string;
  readonly suggestion?: string;
};

type PublishReadinessReport = {
  readonly platform: string;
  readonly status: "ready" | "has-warnings" | "needs-review" | "skipped";
  readonly rulePack: { readonly id: string; readonly name: string; readonly version: string; readonly confidence: string; readonly source: string };
  readonly evidence: readonly ComplianceEvidence[];
  readonly totalBlockCount: number;
  readonly totalWarnCount: number;
  readonly totalSuggestCount: number;
  readonly sensitiveScan: {
    readonly totalBlockCount: number;
    readonly totalWarnCount: number;
    readonly totalSuggestCount: number;
    readonly chapters: readonly { readonly chapterNumber: number; readonly chapterTitle: string; readonly blockCount: number; readonly warnCount: number; readonly suggestCount: number }[];
  };
  readonly formatCheck: { readonly blockCount: number; readonly warnCount: number; readonly suggestCount: number; readonly chapterCount: number };
  readonly continuity: { readonly status: "passed" | "has-issues" | "unknown"; readonly blockCount?: number; readonly warnCount?: number; readonly reason?: string };
};

function readinessStatusLabel(status: PublishReadinessReport["status"]): string {
  switch (status) {
    case "ready": return "全书可发布";
    case "has-warnings": return "全书有提醒";
    case "needs-review": return "全书需人工复核";
    case "skipped": return "检查已跳过";
  }
}

function evidenceKey(evidence: ComplianceEvidence): string {
  return `${evidence.ruleId}:${evidence.chapterNumber ?? "book"}:${evidence.message}`;
}

function EvidenceList({ evidence }: { evidence: readonly ComplianceEvidence[] }) {
  const unique = [...new Map(evidence.map((item) => [evidenceKey(item), item])).values()];
  if (unique.length === 0) return <p className="text-xs text-muted-foreground">未发现可定位证据。</p>;
  return (
    <div className="max-h-36 space-y-1 overflow-y-auto">
      {unique.slice(0, 12).map((item) => (
        <div key={evidenceKey(item)} className="rounded border border-border/60 p-1.5">
          <p className="font-medium">[{item.severity}] {item.message}</p>
          <p className="mt-1 text-muted-foreground">
            规则：{item.rulePackId ? `${item.rulePackId} · ` : ""}{item.ruleId} · 来源：{item.source}
            {item.chapterNumber !== undefined ? ` · 第 ${item.chapterNumber} 章${item.chapterTitle ? `《${item.chapterTitle}》` : ""}` : " · 全书"}
          </p>
          {item.context && <p className="mt-1 break-words text-muted-foreground">正文摘录：{item.context}</p>}
          {item.suggestion && <p className="mt-1 text-muted-foreground">建议：{item.suggestion}</p>}
        </div>
      ))}
      {unique.length > 12 && <p className="text-xs text-muted-foreground">另有 {unique.length - 12} 条证据。</p>}
    </div>
  );
}

function PublishReadinessSummary({ report, chapterNumber }: { report: PublishReadinessReport; chapterNumber?: number }) {
  const currentEvidence = chapterNumber === undefined
    ? []
    : report.evidence.filter((item) => item.chapterNumber === chapterNumber);
  const otherEvidence = chapterNumber === undefined
    ? report.evidence
    : report.evidence.filter((item) => item.chapterNumber !== chapterNumber);
  const continuityLabel = report.continuity.status === "passed"
    ? "通过"
    : report.continuity.status === "has-issues"
      ? `有问题（${(report.continuity.blockCount ?? 0) + (report.continuity.warnCount ?? 0)} 条）`
      : `未知${report.continuity.reason ? `：${report.continuity.reason}` : ""}`;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <p className={report.status === "ready" ? "font-medium text-success" : "font-medium text-destructive"}>
          {readinessStatusLabel(report.status)}
        </p>
        <span className="text-2xs text-muted-foreground">平台：{report.platform}</span>
      </div>
      <p className="rounded border border-border/60 bg-muted/30 p-2 text-xs text-muted-foreground">
        本次检查扫描全书 {report.formatCheck.chapterCount} 章，不是只检查当前章；当前章节仅用于置顶本章证据。
      </p>
      <div className="grid grid-cols-3 gap-1 text-2xs text-muted-foreground">
        <span>拦截 {report.totalBlockCount}</span>
        <span>提醒 {report.totalWarnCount}</span>
        <span>建议 {report.totalSuggestCount}</span>
      </div>
      <div className="grid gap-1 text-2xs text-muted-foreground">
        <span>敏感词：拦截 {report.sensitiveScan.totalBlockCount} · 提醒 {report.sensitiveScan.totalWarnCount} · 建议 {report.sensitiveScan.totalSuggestCount}</span>
        <span>格式：拦截 {report.formatCheck.blockCount} · 提醒 {report.formatCheck.warnCount} · 建议 {report.formatCheck.suggestCount}</span>
        <span>连续性：{continuityLabel}</span>
      </div>
      {currentEvidence.length > 0 && (
        <div className="space-y-1 border-t border-border pt-2">
          <p className="text-xs font-medium">本章证据（第 {chapterNumber} 章）</p>
          <EvidenceList evidence={currentEvidence} />
        </div>
      )}
      {otherEvidence.length > 0 && (
        <details className="border-t border-border pt-2">
          <summary className="cursor-pointer text-2xs font-medium">其他章节 / 全书证据（{otherEvidence.length} 条）</summary>
          <div className="mt-1"><EvidenceList evidence={otherEvidence} /></div>
        </details>
      )}
    </div>
  );
}

export interface ChapterToolbarProps {
  bookId: string;
  chapterNumber?: number;
  /** 书籍配置中的平台枚举，用于映射 compliance 规则包。 */
  bookPlatform?: string;
  /** 当前编辑器里的正文；人味润色必须拿真实正文才能工作。 */
  content?: string;
  /** 作者确认后把去 AI 味结果写回编辑器。 */
  onApplyContent?: (content: string) => void;
}

export function ChapterToolbar({ bookId, chapterNumber, bookPlatform, content, onApplyContent }: ChapterToolbarProps) {
  const [expanded, setExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState<ToolbarTab>("humanize");
  const [auditing, setAuditing] = useState(false);
  const [auditResult, setAuditResult] = useState<PublishReadinessReport | null>(null);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [humanizing, setHumanizing] = useState(false);
  const [humanizeOutcome, setHumanizeOutcome] = useState<DeslopOutcome | null>(null);
  const [humanizeError, setHumanizeError] = useState<string | null>(null);
  const [issues, setIssues] = useState<readonly AuditIssueLite[]>([]);
  const [issuesStale, setIssuesStale] = useState(false);
  const [issuesError, setIssuesError] = useState<string | null>(null);
  const [issuesLoading, setIssuesLoading] = useState(false);
  const [issueNote, setIssueNote] = useState<string | null>(null);

  // 跨作品或跨章节切换时，彻底重置临时分析与运行结果，防止章节正文与审计结果串流覆盖
  useEffect(() => {
    setAuditResult(null);
    setAuditError(null);
    setHumanizeOutcome(null);
    setHumanizeError(null);
    setIssueNote(null);
  }, [bookId, chapterNumber]);

  useEffect(() => {
    if (!chapterNumber) {
      setIssues([]);
      return;
    }
    let cancelled = false;
    setIssuesLoading(true);
    setIssuesError(null);
    void fetchJson<{ issues?: readonly AuditIssueLite[]; stale?: boolean }>(
      `/api/books/${encodeURIComponent(bookId)}/narrative-memory/audit-issues?chapter=${chapterNumber}`,
    ).then((payload) => {
      if (cancelled) return;
      setIssues(payload.issues ?? []);
      setIssuesStale(payload.stale === true);
    }).catch((cause) => {
      if (cancelled) return;
      setIssues([]);
      setIssuesError(cause instanceof Error ? cause.message : "读取审稿记录失败");
    }).finally(() => {
      if (!cancelled) setIssuesLoading(false);
    });
    return () => { cancelled = true; };
  }, [bookId, chapterNumber]);

  const handleRunHumanize = async () => {
    const source = content ?? "";
    if (!source.trim()) {
      setHumanizeError("当前章节没有正文，无法执行人味润色。");
      return;
    }
    setHumanizing(true);
    setHumanizeError(null);
    setHumanizeOutcome(null);
    try {
      const data = await fetchJson<{
        result?: {
          text?: string;
          edits?: readonly unknown[];
          manualFlags?: readonly DeslopManualFlag[];
        };
      }>("/api/filter/deslop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: source }),
      });
      const autoEditCount = data.result?.edits?.length ?? 0;
      const manualFlags = data.result?.manualFlags ?? [];
      if (autoEditCount === 0 && manualFlags.length === 0) {
        setHumanizeError("本地规则没有发现可改写的 AI 味特征。");
        return;
      }
      setHumanizeOutcome({
        text: data.result?.text ?? source,
        autoEditCount,
        manualFlags,
      });
    } catch (err) {
      setHumanizeError(err instanceof Error ? err.message : "人味润色失败");
    } finally {
      setHumanizing(false);
    }
  };

  const handleRunAudit = async () => {
    setAuditing(true);
    setAuditResult(null);
    setAuditError(null);
    try {
      const data = await fetchJson<{ report: PublishReadinessReport }>(
        `/api/books/${encodeURIComponent(bookId)}/compliance/publish-readiness`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ platform: toCompliancePlatform(bookPlatform) }),
        },
      );
      setAuditResult(data.report);
    } catch (err) {
      setAuditError(err instanceof Error ? err.message : "发布检查失败");
    } finally {
      setAuditing(false);
    }
  };

  return (
    <div className="shrink-0 border-t border-border bg-muted/20">
      {/* 收起状态：只显示切换条 */}
      <div className="flex items-center h-8 px-3 gap-1">
        <Button
          variant="ghost"
          size="xs"
          className="h-6 gap-1"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <ChevronDown className="size-3" /> : <ChevronUp className="size-3" />}
          <span className="text-2xs">章节体检</span>
        </Button>

        {expanded && (
          <>
            <div className="mx-1 h-4 w-px bg-border" />
            <Button
              variant={activeTab === "humanize" ? "secondary" : "ghost"}
              size="xs"
              className="h-6 gap-1"
              onClick={() => setActiveTab("humanize")}
            >
              <Sparkles className="size-3" />
              <span className="text-2xs">人味润色</span>
            </Button>
            <Button
              variant={activeTab === "issues" ? "secondary" : "ghost"}
              size="xs"
              className="h-6 gap-1"
              onClick={() => setActiveTab("issues")}
            >
              <ListChecks className="size-3" />
              <span className="text-2xs">本章审稿{issues.length > 0 ? ` ${issues.length}` : ""}</span>
            </Button>
            <Button
              variant={activeTab === "audit" ? "secondary" : "ghost"}
              size="xs"
              className="h-6 gap-1"
              onClick={() => setActiveTab("audit")}
            >
              <ShieldCheck className="size-3" />
              <span className="text-2xs">发布检查</span>
            </Button>
          </>
        )}
      </div>

      {/* 展开内容 */}
      {expanded && (
        <div className={cn("border-t border-border overflow-y-auto", "max-h-48 p-3")}>
          {activeTab === "humanize" && (
            <div className="space-y-2 py-1 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="font-medium">人味润色（本地规则去 AI 味）</p>
                  <p className="text-xs text-muted-foreground">0 模型调用：删套词、去否定翻转、规范标点；需语义判断的项只标注。</p>
                </div>
                <Button
                  variant="outline"
                  size="xs"
                  className="gap-1"
                  disabled={humanizing || !content?.trim()}
                  onClick={() => void handleRunHumanize()}
                >
                  {humanizing ? <Loader2 className="size-3 animate-spin" /> : <Sparkles className="size-3" />}
                  {humanizing ? "分析中..." : "扫描本章"}
                </Button>
              </div>
              {humanizeError && <p role="alert" className="rounded border border-destructive/30 bg-destructive/5 p-2 text-destructive">{humanizeError}</p>}
              {humanizeOutcome && (
                <div className="space-y-2">
                  <div className="rounded border border-border bg-muted/40 p-2.5 space-y-1.5">
                    <div className="flex items-center gap-1 text-2xs font-medium text-success">
                      <CheckCircle2 className="size-3" />
                      <span>规则已改 {humanizeOutcome.autoEditCount} 处</span>
                    </div>
                    {humanizeOutcome.autoEditCount > 0 && (
                      <>
                        <div className="max-h-24 overflow-y-auto text-xs whitespace-pre-wrap text-muted-foreground leading-5">
                          {humanizeOutcome.text.slice(0, 600)}
                          {humanizeOutcome.text.length > 600 ? "…" : ""}
                        </div>
                        {onApplyContent && (
                          <Button
                            size="xs"
                            className="w-full"
                            onClick={() => {
                              onApplyContent(humanizeOutcome.text);
                              setHumanizeOutcome(null);
                            }}
                          >
                            应用到正文（不自动保存）
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                  {humanizeOutcome.manualFlags.length > 0 && (
                    <div className="rounded border border-warning/30 bg-warning/5 p-2 space-y-1">
                      <div className="text-xs font-medium text-warning">
                        {humanizeOutcome.manualFlags.length} 处需语义判断，规则未改
                      </div>
                      <div className="max-h-20 space-y-0.5 overflow-y-auto">
                        {humanizeOutcome.manualFlags.slice(0, 8).map((flag, index) => (
                          <div key={`${flag.rule}-${index}`} className="text-2xs text-muted-foreground">
                            「{flag.excerpt}」{flag.reason}
                          </div>
                        ))}
                      </div>
                      <p className="text-xs text-muted-foreground">在稿纸选中片段后点「人味化」，可将语义项交给叙述者。</p>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
          {activeTab === "issues" && (
            <div className="space-y-2 py-1 text-xs" data-testid="chapter-audit-issues">
              <div>
                <p className="font-medium">本章审稿意见</p>
                <p className="text-xs text-muted-foreground">定位后可在稿纸上点击波浪线，查看建议或生成局部修订候选。</p>
              </div>
              {issuesStale ? <p className="text-xs text-warning">正文在审计后改过，意见可能过期。</p> : null}
              {issuesLoading ? <p className="text-xs text-muted-foreground">正在读取审稿记录…</p> : null}
              {issuesError ? <p role="alert" className="text-xs text-destructive">{issuesError}</p> : null}
              {issueNote ? <p className="text-xs text-muted-foreground">{issueNote}</p> : null}
              {!issuesLoading && issues.length === 0 && !issuesError ? (
                <p className="text-xs text-muted-foreground">本章还没有保存的审稿意见。</p>
              ) : null}
              <ul className="space-y-1.5">
                {issues.map((issue, index) => {
                  const locate = locateAuditIssueQuote(content ?? "", issue);
                  return (
                    <li
                      key={issue.issueId ?? `${issue.category}-${index}`}
                      className="rounded border border-border/70 bg-card/50 px-2 py-1.5"
                      data-testid="chapter-audit-issue"
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="text-2xs font-medium text-foreground">{issue.category ?? "审稿"}</span>
                        <span className="text-2xs text-muted-foreground">{issue.severity ?? "warning"}</span>
                      </div>
                      <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{issue.description}</p>
                      <div className="mt-1 flex flex-wrap gap-1">
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={!locate.quote}
                          data-testid="audit-issue-locate"
                          onClick={() => {
                            if (!locate.quote) {
                              setIssueNote("这条意见在正文里找不到可定位片段。");
                              return;
                            }
                            dispatchLocateInEditor(locate.quote);
                            setIssueNote(`已定位：${locate.quote}`);
                          }}
                        >
                          定位原文
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {activeTab === "audit" && (
            <div className="space-y-3 py-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="font-medium">全书发布检查</p>
                  <p className="text-xs text-muted-foreground">扫描本书全部章节的敏感词、格式与连续性门禁，不修改正文。</p>
                </div>
                <Button
                  variant="outline"
                  size="xs"
                  className="gap-1"
                  disabled={auditing || !chapterNumber}
                  onClick={() => void handleRunAudit()}
                >
                  {auditing ? <Loader2 className="size-3 animate-spin" /> : <ShieldCheck className="size-3" />}
                  {auditing ? "审计中..." : "运行审计"}
                </Button>
              </div>
              {auditError && <p role="alert" className="rounded border border-destructive/30 bg-destructive/5 p-2 text-destructive">{auditError}</p>}
              {auditResult && (
                <PublishReadinessSummary report={auditResult} chapterNumber={chapterNumber} />
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
