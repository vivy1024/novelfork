import { useEffect } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Circle,
  FileText,
  Pause,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { dispatchWritingProgress } from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench/writing-progress-event";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";

import { ArtifactOpenButton } from "./ArtifactOpenButton";
import { SecondaryModelCalls } from "./SecondaryModelCalls";
import { readForeshadowSuggestions, readStoryDecisionNotices, SettlementDecisionList } from "./SettlementDecisionList";
import {
  asRecord,
  getNumber,
  getString,
  getStringArray,
  getToolResultArtifact,
  getToolResultData,
  type ToolResultRenderer,
  type ToolResultRendererContext,
} from "./types";

interface AuditCounts {
  readonly critical: number;
  readonly warning: number;
  readonly info: number;
  readonly byType: readonly { readonly type: string; readonly count: number }[];
}

function readAuditCounts(value: unknown): AuditCounts {
  const record = asRecord(value);
  const byTypeRecord = asRecord(record?.byType);
  const byType = byTypeRecord
    ? Object.entries(byTypeRecord).flatMap(([type, count]) => {
        const numericCount = getNumber(count);
        return numericCount === null ? [] : [{ type, count: numericCount }];
      })
    : [];
  return {
    critical: getNumber(record?.critical) ?? 0,
    warning: getNumber(record?.warning) ?? 0,
    info: getNumber(record?.info) ?? 0,
    byType,
  };
}

interface ContextSourceRow {
  readonly key: string;
  readonly source: string;
  readonly reason: string;
  readonly chars: number;
}

interface StageRow {
  readonly key: string;
  readonly stage: string;
  readonly status: "ok" | "skipped" | "warning" | "failed";
  readonly detail: string;
}

function readContextSources(value: unknown): ContextSourceRow[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    const record = asRecord(item);
    if (!record) return [];
    const source = getString(record.source);
    if (!source) return [];
    return [{
      key: `context-${index}-${source}`,
      source,
      reason: getString(record.reason),
      chars: getNumber(record.chars) ?? 0,
    }];
  });
}

const STAGE_STATUS: Record<StageRow["status"], { readonly label: string; readonly className: string }> = {
  ok: { label: "通过", className: "text-success" },
  skipped: { label: "跳过", className: "text-muted-foreground/70" },
  warning: { label: "有提醒", className: "text-warning" },
  failed: { label: "失败", className: "text-destructive" },
};

function StageIcon({ status }: { readonly status: StageRow["status"] }) {
  switch (status) {
    case "ok":
      return <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-success" />;
    case "warning":
      return <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" />;
    case "failed":
      return <XCircle className="mt-0.5 size-3.5 shrink-0 text-destructive" />;
    case "skipped":
      return <Circle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/40" />;
  }
}

function readStages(value: unknown): StageRow[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    const record = asRecord(item);
    if (!record) return [];
    const stage = getString(record.stage);
    if (!stage) return [];
    const rawStatus = getString(record.status);
    const status: StageRow["status"] = rawStatus === "skipped" || rawStatus === "warning" || rawStatus === "failed"
      ? rawStatus
      : "ok";
    return [{ key: `stage-${index}-${stage}`, stage, status, detail: getString(record.detail) }];
  });
}

/** 入库门禁（commit-gates）逐项结果：与阶段同形，label 作阶段名。 */
function readCommitGates(value: unknown): StageRow[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    const record = asRecord(item);
    const label = getString(record?.label);
    if (!record || !label) return [];
    const rawStatus = getString(record.status);
    const status: StageRow["status"] = rawStatus === "skipped" || rawStatus === "warning" || rawStatus === "failed" ? rawStatus : "ok";
    return [{ key: `gate-${index}-${getString(record.id) || label}`, stage: label, status, detail: getString(record.detail) }];
  });
}

/** 失败码对应的恢复建议。只覆盖 chapter.commit 已经会返回的 code，不编造未实现的按钮。 */
const PIPELINE_RECOVERY: Record<string, { readonly title: string; readonly action: string }> = {
  "invalid-input": { title: "输入不完整", action: "把本章场景蓝图补全后再提交。" },
  "content-required": { title: "缺少正文", action: "写章工具不生成正文。由当前叙述者提交已经写好的正文。" },
  "book-not-found": { title: "找不到这本书", action: "确认当前书籍绑定后再重试。" },
  "spec-invalid": { title: "场景蓝图不完整", action: "每个场景都要有人物、地点、冲突和结果，补全后再提交。" },
  "context-not-ready": { title: "近章记忆未就绪", action: "先让叙述者补结算近章记忆；若这些章是废稿，先清掉空进度再写。" },
  "preflight-execution-failed": { title: "写前预检未能执行", action: "预检失败即拒绝保存。修好写前检查后再重试。" },
  // 残留的高风险待确认事件只作软提醒；这个码现在只在读不出叙事记忆存储时返回（fail-closed）。
  "high-risk-pending": { title: "读不出叙事记忆存储", action: "按上面的说明确认数据目录可访问后，让叙述者重新提交这一章。" },
  "writing-skill-compliance-failed": { title: "写作技能硬性违规", action: "按错误里的技能条目改稿后重新提交。" },
  "fact-check-failed": { title: "事实/连续性未通过", action: "修订关键事实后重新提交；开启强制过检时不会保存。" },
  "volume-range-violation": { title: "章号不在当前卷区间", action: "修正当前卷或章号后再写。" },
  "generation-failed": { title: "落盘或执行失败", action: "查看错误详情，修复存储或正文后重试。" },
  "chapter-conflict": { title: "这一章已被更新", action: "重新打开这一章看最新正文，确认后再提交，避免覆盖别人刚改的句子。" },
  "book-locked": { title: "这本书正在被写入", action: "等当前写入完成后再提交；不要同时保存同一章。" },
  "chapter-not-found": { title: "这一章还没有正式稿", action: "新章请用 mode=new：先预检、提交蓝图，再入库。" },
  "scene-spec-required": { title: "缺少本章蓝图", action: "新章先调用 chapter.blueprint 提交蓝图；已有章节改稿用 mode=revision。" },
  "recall-required": { title: "本会话还没有预检这一章", action: "先调用 chapter.preflight，再提交蓝图与正文。" },
  "recall-outdated": { title: "写作期间前文被改稿或重新结算", action: "重新调用 chapter.preflight 刷新写前召回，核对正文后再提交。" },
  "source-term-leak": { title: "正文里有参考书原著专名", action: "把命中的专名全部改写为本书原创用词后重新提交。" },
  "blueprint-forbid-violated": { title: "正文触犯了蓝图禁区", action: "严格验收下不保存。改掉触犯禁区的段落后重新提交；作者决定放开禁区时先重新提交蓝图。" },
};

type FulfillmentVerdict = "fulfilled" | "partial" | "unfulfilled" | "violated" | "clear" | "unchecked";

interface FulfillmentRow {
  readonly key: string;
  readonly where: string;
  readonly kindLabel: string;
  readonly target: string;
  readonly verdict: FulfillmentVerdict;
  readonly evidence: string;
  readonly reason: string;
}

interface BlueprintFulfillmentView {
  readonly rows: readonly FulfillmentRow[];
  readonly summary: string;
  readonly modelNote: string;
}

const FULFILLMENT_KIND_LABEL: Record<string, string> = {
  outcome: "场景结果",
  valueTurn: "价值翻转",
  infoPayload: "信息增量",
  forbid: "禁区",
  protagonistGoal: "主角目标",
  chapterHook: "章末钩子",
  character: "出场人物",
};

const FULFILLMENT_VERDICT: Record<FulfillmentVerdict, { readonly label: string; readonly status: StageRow["status"] }> = {
  fulfilled: { label: "兑现", status: "ok" },
  clear: { label: "未触犯", status: "ok" },
  partial: { label: "部分兑现", status: "warning" },
  unfulfilled: { label: "未兑现", status: "warning" },
  violated: { label: "触犯禁区", status: "failed" },
  unchecked: { label: "未判定", status: "skipped" },
};

function readBlueprintFulfillment(value: unknown): BlueprintFulfillmentView | null {
  const record = asRecord(value);
  if (!record || !Array.isArray(record.items)) return null;
  const rows = record.items.flatMap((item, index) => {
    const entry = asRecord(item);
    const target = getString(entry?.target);
    const rawVerdict = getString(entry?.verdict);
    if (!entry || !target || !(rawVerdict in FULFILLMENT_VERDICT)) return [];
    const sceneIndex = getNumber(entry.sceneIndex) ?? 0;
    const kind = getString(entry.kind);
    return [{
      key: `fulfillment-${index}-${getString(entry.id) || target}`,
      where: sceneIndex > 0 ? `第${sceneIndex}场` : "全章",
      kindLabel: FULFILLMENT_KIND_LABEL[kind] ?? kind,
      target,
      verdict: rawVerdict as FulfillmentVerdict,
      evidence: getString(entry.evidence),
      reason: getString(entry.reason),
    }];
  });
  return {
    rows,
    summary: getString(record.summary),
    modelNote: getString(asRecord(record.modelLayer)?.note),
  };
}

/** 蓝图兑现：有问题的项排在前面，兑现的项收进折叠。 */
function BlueprintFulfillmentSection({ view, strict }: { readonly view: BlueprintFulfillmentView; readonly strict: boolean }) {
  const attention = view.rows.filter((row) => row.verdict === "violated" || row.verdict === "unfulfilled" || row.verdict === "partial");
  const rest = view.rows.filter((row) => !attention.includes(row));
  const renderRow = (row: FulfillmentRow) => {
    const verdict = FULFILLMENT_VERDICT[row.verdict];
    return (
      <li key={row.key} className="flex items-start gap-2">
        <StageIcon status={verdict.status} />
        <div className="min-w-0">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-muted-foreground">{row.where} · {row.kindLabel}</span>
            <span className={STAGE_STATUS[verdict.status].className}>{verdict.label}</span>
          </div>
          <p className="text-foreground">{row.target}</p>
          {row.evidence && <p className="text-muted-foreground">正文：「{row.evidence}」</p>}
          {row.reason && <p className="text-muted-foreground">{row.reason}</p>}
        </div>
      </li>
    );
  };
  return (
    <div className="flex flex-col gap-1.5 text-xs" data-testid="pipeline-blueprint-fulfillment">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-medium text-foreground">蓝图兑现</span>
        {view.summary && <span className="text-muted-foreground">{view.summary.replace(/^蓝图兑现：/u, "")}</span>}
        {strict && <Badge variant="outline">严格验收</Badge>}
      </div>
      {view.modelNote && <p className="text-muted-foreground">{view.modelNote}</p>}
      {attention.length > 0 && <ul className="flex flex-col gap-1.5">{attention.map(renderRow)}</ul>}
      {rest.length > 0 && (
        <details>
          <summary className="cursor-pointer text-muted-foreground">其余 {rest.length} 项</summary>
          <ul className="mt-1 flex flex-col gap-1.5">{rest.map(renderRow)}</ul>
        </details>
      )}
    </div>
  );
}

function readSkillWarnings(warnings: readonly string[]): string[] {
  return warnings.filter((warning) => warning.includes("写作技能") || warning.includes("Writing Skill"));
}

function PipelineProgressNotifier({
  bookId,
  chapterNumber,
}: {
  readonly bookId: string;
  readonly chapterNumber: number | null;
}) {
  useEffect(() => {
    dispatchWritingProgress({ reason: "chapter.commit", bookId });
  }, [bookId, chapterNumber]);
  return null;
}

function NextStep({ children }: { readonly children: string }) {
  return (
    <p className="flex items-start gap-1 text-xs text-muted-foreground">
      <ChevronRight className="mt-0.5 size-3 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

function PipelineStages({ stages }: { readonly stages: readonly StageRow[] }) {
  if (stages.length === 0) return null;
  const failed = stages.filter((item) => item.status === "failed").length;
  const warning = stages.filter((item) => item.status === "warning").length;
  const passed = stages.filter((item) => item.status === "ok").length;
  const skipped = stages.filter((item) => item.status === "skipped").length;
  const done = passed + skipped + warning + failed;
  const progress = Math.round((done / stages.length) * 100);
  const barClass = failed > 0 ? "bg-destructive" : warning > 0 ? "bg-warning" : "bg-success";

  return (
    <div className="flex flex-col gap-2 text-xs" data-testid="pipeline-stages">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-medium text-foreground">管线阶段</span>
        <span className="text-muted-foreground">
          {passed} 通过
          {warning > 0 ? ` · ${warning} 提醒` : ""}
          {failed > 0 ? ` · ${failed} 失败` : ""}
          {skipped > 0 ? ` · ${skipped} 跳过` : ""}
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div className={`h-full rounded-full transition-all ${barClass}`} style={{ width: `${progress}%` }} />
      </div>
      <ul className="flex flex-col gap-1.5">
        {stages.map((item) => (
          <li key={item.key} className="flex items-start gap-2">
            <StageIcon status={item.status} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="text-foreground">{item.stage}</span>
                <span className={STAGE_STATUS[item.status].className}>{STAGE_STATUS[item.status].label}</span>
              </div>
              {item.detail && <p className="text-muted-foreground">{item.detail}</p>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** chapter.commit 结果卡：展示真实管线阶段、错误恢复、技能结果、结算重试与人工干预，不伪造未返回的明细。 */
export const PipelineChapterResultCard: ToolResultRenderer = (context: ToolResultRendererContext) => {
  const wrapper = asRecord(context.result);
  const payload = asRecord(getToolResultData(context.result)) ?? wrapper;
  if (!payload) return null;

  const toolFailed = wrapper?.ok === false || payload.ok === false;
  const failureCode = getString(payload.code) || (toolFailed ? getString(wrapper?.error) || getString(payload.error) : "");
  // 章后结算在正文入库之后执行。旧会话可能只留错误码和摘要。
  const retrySettlement = failureCode === "settlement-pending" && payload.saved !== false;
  const failed = toolFailed && !retrySettlement;
  const failureMessage = failed
    ? getString(payload.error) || getString(payload.summary) || getString(wrapper?.summary) || getString(wrapper?.error)
    : "";
  const failureExplanation = getString(payload.explanation) || getString(payload.summary);
  const recovery = PIPELINE_RECOVERY[failureCode];

  const title = getString(payload.title);
  const chapterNumber = getNumber(payload.chapterNumber);
  const wordCount = getNumber(payload.wordCount);
  const auditResult = asRecord(payload.auditResult);
  const auditPassed = payload.auditPassed === true || auditResult?.passed === true;
  const showAudit = !failed && (!retrySettlement || typeof payload.auditPassed === "boolean" || typeof auditResult?.passed === "boolean");
  const auditCounts = readAuditCounts(payload.auditIssueCategories);
  const needsHumanReview = payload.needsHumanReview === true;
  const settlement = asRecord(payload.narrativeSettlement);
  const settlementPending = getNumber(settlement?.pending) ?? 0;
  const settlementDispatch = asRecord(payload.settlementDispatch);
  const publishHint = asRecord(payload.publishHint);
  const publishWarnings = getStringArray(publishHint?.warnings);
  const skillWarnings = readSkillWarnings(publishWarnings);
  const otherPublishWarnings = publishWarnings.filter((warning) => !skillWarnings.includes(warning));
  const publishStatus = getString(publishHint?.status);
  const settlementError = getString(payload.settlementError) || (retrySettlement ? getString(payload.summary) || getString(wrapper?.summary) : "");
  const contextSources = readContextSources(payload.contextSources);
  const stages = readStages(payload.pipelineStages);
  const commitGates = readCommitGates(payload.commitGates);
  const blueprintFulfillment = readBlueprintFulfillment(payload.blueprintFulfillment);
  const strictAcceptance = payload.strictAcceptance === true;
  const commitMode = getString(payload.mode);
  const artifact = getToolResultArtifact(context.result);
  const heading = chapterNumber
    ? `第${chapterNumber}章${title ? ` ${title}` : ""}`
    : failed
      ? "章节入库未完成"
      : title || (retrySettlement ? "正文已保存，章后结算未完成" : "章节结果");
  const bookId = getString(asRecord(artifact?.resourceRef)?.bookId)
    || getString(asRecord(artifact?.metadata)?.bookId)
    || getString(payload.bookId);

  return (
    <Card data-testid="tool-result-pipeline" size="sm">
      {!failed && bookId ? <PipelineProgressNotifier bookId={bookId} chapterNumber={chapterNumber} /> : null}
      <CardHeader>
        <CardTitle className="flex min-w-0 items-center gap-2">
          {failed ? <XCircle className="size-4 text-destructive" /> : <FileText className="size-4 text-primary" />}
          <span className="min-w-0">{heading}</span>
          {commitMode === "revision" && !failed && <Badge variant="outline">改稿</Badge>}
        </CardTitle>
        {wordCount !== null && <CardAction className="text-xs text-muted-foreground">{wordCount} 字</CardAction>}
      </CardHeader>

      <CardContent className="flex flex-col gap-3">
        {failed && (
          <Alert className="border-destructive/40 bg-destructive/5" data-testid="pipeline-failure">
            <XCircle className="size-4 text-destructive" />
            <AlertTitle className="text-destructive">{recovery?.title ?? "管线未能保存本章"}</AlertTitle>
            <AlertDescription className="flex flex-col gap-1">
              {failureMessage && <p className="whitespace-pre-wrap text-foreground">{failureMessage}</p>}
              {failureExplanation && failureExplanation !== failureMessage && (
                <p className="whitespace-pre-wrap">{failureExplanation}</p>
              )}
              <NextStep>{recovery?.action ?? "按错误信息处理后，让叙述者重新提交这一章。"}</NextStep>
            </AlertDescription>
          </Alert>
        )}

        {showAudit && (
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={auditPassed ? "secondary" : "destructive"}>
              {auditPassed ? <CheckCircle2 data-icon="inline-start" /> : <XCircle data-icon="inline-start" />}
              审计{auditPassed ? "通过" : "未通过"}
            </Badge>
            {needsHumanReview && (
              <Badge variant="destructive">
                <Pause data-icon="inline-start" />
                需要人工复核
              </Badge>
            )}
            {publishStatus && (
              <Badge variant="outline">
                发布检查：{publishStatus === "ready" ? "可以发布"
                  : publishStatus === "has-warnings" ? "有提醒"
                  : publishStatus === "needs-review" ? "需要复核"
                  : publishStatus === "skipped" ? "本次未检查"
                  : publishStatus}
              </Badge>
            )}
          </div>
        )}

        {!failed && (auditCounts.critical + auditCounts.warning + auditCounts.info > 0 || auditCounts.byType.length > 0) && (
          <div className="flex flex-col gap-2 text-xs">
            <div className="flex items-center gap-2 text-muted-foreground">
              <ShieldCheck className="size-3.5" />
              <span className="font-medium text-foreground">审计分类</span>
              <span>{auditCounts.critical} 严重</span>
              <span>{auditCounts.warning} 提醒</span>
              <span>{auditCounts.info} 备忘</span>
            </div>
            {auditCounts.byType.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {auditCounts.byType.map((item) => (
                  <Badge key={item.type} variant="outline">{item.type} {item.count}</Badge>
                ))}
              </div>
            )}
          </div>
        )}

        {settlement && (
          <div className="flex flex-wrap gap-2 text-xs tabular-nums text-muted-foreground" data-testid="pipeline-settlement-counts">
            <span className="font-medium text-foreground">章后事实</span>
            <span>抽取 {getNumber(settlement.extracted) ?? 0}</span>
            <span>直接生效 {getNumber(settlement.autoApplied) ?? 0}</span>
            {settlementPending > 0 && <span>暂未生效 {settlementPending}（在「章后事实」待确认队列里）</span>}
          </div>
        )}

        {settlement && (
          <SettlementDecisionList
            suggestions={readForeshadowSuggestions(settlement.suggestedForeshadows)}
            notices={readStoryDecisionNotices(settlement.storyDecisionNotices)}
            convergence={settlement.convergencePhase === true}
            askedByNarrator
            testId="pipeline-settlement-decisions"
          />
        )}

        {settlementDispatch && (
          <div className="flex flex-wrap items-baseline gap-x-2 text-xs" data-testid="pipeline-settlement-dispatch">
            <span className="font-medium text-foreground">结算派发</span>
            <span className={settlementDispatch.ok === false ? "text-destructive" : "text-muted-foreground"}>
              {settlementDispatch.ok === false ? "结算失败" : "已完成"}
            </span>
          </div>
        )}

        {commitGates.length > 0 && (
          <div className="flex flex-col gap-1.5 text-xs" data-testid="pipeline-commit-gates">
            <span className="font-medium text-foreground">本次门禁</span>
            <ul className="flex flex-col gap-1">
              {commitGates.map((item) => (
                <li key={item.key} className="flex items-start gap-2">
                  <StageIcon status={item.status} />
                  <span className="text-foreground">{item.stage}</span>
                  <span className={STAGE_STATUS[item.status].className}>{STAGE_STATUS[item.status].label}</span>
                  {item.detail && <span className="min-w-0 text-muted-foreground">{item.detail}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}

        {blueprintFulfillment && blueprintFulfillment.rows.length > 0 && (
          <BlueprintFulfillmentSection view={blueprintFulfillment} strict={strictAcceptance} />
        )}

        <PipelineStages stages={stages} />

        {skillWarnings.length > 0 && (
          <div className="flex flex-col gap-1 text-xs" data-testid="pipeline-skill-results">
            <span className="font-medium text-foreground">技能结果</span>
            <ul className="flex flex-col gap-1">
              {skillWarnings.map((warning, index) => (
                <li key={`skill-warning-${index}`} className="flex items-start gap-1.5">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" />
                  <span className="text-muted-foreground">{warning}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {contextSources.length > 0 && (
          <details className="text-xs" data-testid="pipeline-context-sources">
            <summary className="cursor-pointer text-muted-foreground">
              写这一章时的写前召回（{contextSources.length} 项）
            </summary>
            <ul className="mt-1 flex flex-col gap-1">
              {contextSources.map((item) => (
                <li key={item.key} className="flex flex-col">
                  <span className="flex flex-wrap items-baseline gap-x-2">
                    <span className="text-foreground">{item.source}</span>
                    <span className="text-muted-foreground">{item.chars} 字</span>
                  </span>
                  {item.reason && <span className="text-muted-foreground">{item.reason}</span>}
                </li>
              ))}
            </ul>
          </details>
        )}

        <SecondaryModelCalls value={payload.modelCalls} />

        {otherPublishWarnings.length > 0 && (
          <Alert>
            <AlertTriangle className="size-4 text-muted-foreground" />
            <AlertTitle>发布前提醒</AlertTitle>
            <AlertDescription>
              <ul className="mt-1 flex list-disc flex-col gap-1 pl-5">
                {otherPublishWarnings.map((warning, index) => <li key={`publish-warning-${index}`}>{warning}</li>)}
              </ul>
            </AlertDescription>
          </Alert>
        )}

        {needsHumanReview && !failed && (
          <Alert className="border-warning/40 bg-warning/5" data-testid="pipeline-human-review">
            <Pause className="size-4 text-warning" />
            <AlertTitle>需要人工干预</AlertTitle>
            <AlertDescription className="flex flex-col gap-1">
              <p>审计仍有可修订问题。正文已保存，但不要直接发布。</p>
              <NextStep>{retrySettlement ? "请先复核审计意见。重试结算不需要重交正文。" : "打开画布复核正文，按审计分类修订后再提交这一章。"}</NextStep>
            </AlertDescription>
          </Alert>
        )}

        {(settlementError || retrySettlement) && (
          <Alert className="border-destructive/40 bg-destructive/5" data-testid="pipeline-settlement-retry">
            <XCircle className="size-4 text-destructive" />
            <AlertTitle className="text-destructive">章后记忆没跟上</AlertTitle>
            <AlertDescription className="flex flex-col gap-1">
              {settlementError && <p className="whitespace-pre-wrap">{settlementError}</p>}
              <NextStep>正文已保存。让叙述者再结算这一章；如果前后几章也空着，就按范围补结算。</NextStep>
            </AlertDescription>
          </Alert>
        )}

        {showAudit && !auditPassed && !needsHumanReview && (
          <p className="text-xs text-muted-foreground">审计未通过；请查看分类并在画布中复核正文后再继续发布。</p>
        )}
      </CardContent>

      {artifact && context.onOpenArtifact && (
        <>
          <Separator />
          <CardFooter>
            <ArtifactOpenButton result={context.result} onOpenArtifact={context.onOpenArtifact} />
          </CardFooter>
        </>
      )}
    </Card>
  );
};
