import { AlertTriangle, CheckCircle2, Database, RefreshCw, XCircle } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";

import {
  readForeshadowSuggestions,
  readStoryDecisionNotices,
  SettlementDecisionList,
  type ForeshadowSuggestionRow,
  type StoryDecisionRow,
} from "./SettlementDecisionList";
import { ToolResultSurface } from "./ToolResultSurface";
import {
  asRecord,
  getNumber,
  getString,
  getStringArray,
  getToolResultData,
  type ToolResultRenderer,
  type ToolResultRendererContext,
} from "./types";

/** 结算返回的三段式说明（发生了什么 / 为什么要看 / 建议怎么做），原样展示，不按 code 自造文案。 */
function ExplanationBlock({ value, fallback }: { readonly value: unknown; readonly fallback: string }) {
  const record = asRecord(value);
  const parts = [
    ["发生了什么", getString(record?.whatHappened)],
    ["为什么要看", getString(record?.whyItMatters)],
    ["建议怎么做", getString(record?.suggestedAction)],
  ].filter(([, text]) => text);
  if (parts.length === 0) {
    return fallback ? <p className="whitespace-pre-wrap text-muted-foreground">{fallback}</p> : null;
  }
  return (
    <dl className="flex flex-col gap-1">
      {parts.map(([label, text]) => (
        <div key={label}>
          <dt className="font-medium text-foreground">{label}</dt>
          <dd className="whitespace-pre-wrap text-muted-foreground">{text}</dd>
        </div>
      ))}
    </dl>
  );
}

interface AppliedEventRow {
  readonly key: string;
  readonly text: string;
}

const APPLIED_EVENT_PREVIEW_LIMIT = 30;

function readAppliedEvents(value: unknown): AppliedEventRow[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    const record = asRecord(item);
    if (!record || getString(record.status) !== "applied") return [];
    const text = [getString(record.subject), getString(record.predicate), getString(record.object)].filter(Boolean).join(" · ");
    return text ? [{ key: getString(record.id, `applied-${index}`), text }] : [];
  });
}

function StatLine({ items }: { readonly items: readonly (string | false | null)[] }) {
  const shown = items.filter((item): item is string => Boolean(item));
  if (shown.length === 0) return null;
  return (
    <p className="flex flex-wrap gap-x-3 gap-y-1 tabular-nums text-muted-foreground">
      {shown.map((item) => <span key={item}>{item}</span>)}
    </p>
  );
}

function PendingHint({ pending }: { readonly pending: number }) {
  if (pending <= 0) return null;
  return (
    <p className="text-muted-foreground">
      {pending} 条暂未生效（置信度不足，或本书配置要求高风险事件先确认），可在大纲与脉络 › 章后事实的待确认队列里核对。
    </p>
  );
}

/** 单章结算：chapter.commit 自动派发的结算、改稿重结与手动重试都落在这里。 */
function SingleChapterSettlement({ data, settlement }: {
  readonly data: Record<string, unknown>;
  readonly settlement: Record<string, unknown>;
}) {
  const chapterNumber = getNumber(settlement.chapterNumber) ?? getNumber(data.chapterNumber);
  const status = getString(settlement.status);
  const idempotency = asRecord(settlement.idempotency);
  const resettled = getString(idempotency?.outcome) === "resettled";
  const settlementCount = getNumber(idempotency?.settlementCount);
  const extracted = getNumber(settlement.extracted) ?? 0;
  const autoApplied = getNumber(settlement.autoApplied) ?? 0;
  const pending = getNumber(settlement.pending) ?? 0;
  const warnings = getStringArray(settlement.warnings);
  const appliedEvents = readAppliedEvents(settlement.events);
  const sceneCheck = asRecord(settlement.sceneCheck);
  const spatialCheck = asRecord(settlement.spatialCheck);
  const suggestions = readForeshadowSuggestions(settlement.suggestedForeshadows);
  const notices = readStoryDecisionNotices(settlement.storyDecisionNotices);
  const skipped = status === "skipped";
  const alreadySettled = data.alreadySettled === true || getString(settlement.skipReason) === "already-settled";

  return (
    <ToolResultSurface
      testId="tool-result-memory-settle"
      title={chapterNumber !== null ? `第${chapterNumber}章 章后结算` : "章后结算"}
      icon={<Database className="size-4 text-primary" />}
      meta={skipped
        ? alreadySettled ? "已是最新" : "未结算"
        : resettled ? `重新结算${settlementCount !== null ? ` · 第 ${settlementCount} 次` : ""}` : "已完成"}
    >
      {skipped ? (
        <div className="flex flex-col gap-1 text-xs" data-testid="memory-settle-skipped">
          <ExplanationBlock value={settlement.explanation} fallback={warnings[0] ?? "这次没有结算。"} />
        </div>
      ) : (
        <div className="flex flex-col gap-1.5 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">
              <CheckCircle2 data-icon="inline-start" />
              直接生效 {autoApplied} 条
            </Badge>
            {resettled && (
              <Badge variant="outline">
                <RefreshCw data-icon="inline-start" />
                正文改过，已重新抽取
              </Badge>
            )}
          </div>
          <StatLine items={[`抽取事件 ${extracted} 条`, pending > 0 && `暂未生效 ${pending} 条`]} />
          <PendingHint pending={pending} />
          {resettled && <ExplanationBlock value={settlement.explanation} fallback="" />}
        </div>
      )}

      {(getNumber(sceneCheck?.found) ?? 0) > 0 && getString(sceneCheck?.summary) && (
        <p className="flex items-start gap-1.5 text-xs text-warning">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>{getString(sceneCheck?.summary)}</span>
        </p>
      )}
      {(getNumber(spatialCheck?.found) ?? 0) > 0 && getString(spatialCheck?.summary) && (
        <p className="flex items-start gap-1.5 text-xs text-warning">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>{getString(spatialCheck?.summary)}</span>
        </p>
      )}

      <SettlementDecisionList
        suggestions={suggestions}
        notices={notices}
        convergence={settlement.convergencePhase === true}
        askedByNarrator
      />

      {appliedEvents.length > 0 && (
        <details className="text-xs" data-testid="memory-settle-applied-events">
          <summary className="cursor-pointer text-muted-foreground">本次生效的事件（{appliedEvents.length} 条）</summary>
          <ul className="mt-1 flex flex-col gap-0.5">
            {appliedEvents.slice(0, APPLIED_EVENT_PREVIEW_LIMIT).map((event) => (
              <li key={event.key} className="text-foreground">{event.text}</li>
            ))}
          </ul>
          {appliedEvents.length > APPLIED_EVENT_PREVIEW_LIMIT && (
            <p className="mt-0.5 text-muted-foreground">另有 {appliedEvents.length - APPLIED_EVENT_PREVIEW_LIMIT} 条，在「章后事实」里看全部。</p>
          )}
        </details>
      )}

      {!skipped && warnings.length > 0 && (
        <details className="text-xs" data-testid="memory-settle-warnings">
          <summary className="cursor-pointer text-muted-foreground">结算提醒（{warnings.length} 条）</summary>
          <ul className="mt-1 flex list-disc flex-col gap-1 pl-4 text-muted-foreground">
            {warnings.map((warning, index) => <li key={`settle-warning-${index}`} className="whitespace-pre-wrap">{warning}</li>)}
          </ul>
        </details>
      )}
    </ToolResultSurface>
  );
}

interface RangeChapterRow {
  readonly key: string;
  readonly chapterNumber: number;
  readonly state: "settled" | "skipped" | "failed";
  readonly reason: string;
}

function readRangeChapters(value: unknown): { rows: RangeChapterRow[]; suggestions: ForeshadowSuggestionRow[]; notices: StoryDecisionRow[] } {
  const rows: RangeChapterRow[] = [];
  const suggestions: ForeshadowSuggestionRow[] = [];
  const notices: StoryDecisionRow[] = [];
  if (!Array.isArray(value)) return { rows, suggestions, notices };
  value.forEach((item, index) => {
    const record = asRecord(item);
    const chapterNumber = getNumber(record?.chapterNumber);
    if (!record || chapterNumber === null) return;
    const state: RangeChapterRow["state"] = record.ok === false && record.skipped !== true
      ? "failed"
      : record.skipped === true ? "skipped" : "settled";
    rows.push({ key: `range-${index}-${chapterNumber}`, chapterNumber, state, reason: getString(record.reason) });
    const settlement = asRecord(record.settlement);
    suggestions.push(...readForeshadowSuggestions(settlement?.suggestedForeshadows).map((row) => ({ ...row, key: `${chapterNumber}-${row.key}` })));
    notices.push(...readStoryDecisionNotices(settlement?.storyDecisionNotices).map((row) => ({ ...row, key: `${chapterNumber}-${row.key}` })));
  });
  return { rows, suggestions, notices };
}

/** 历史范围补结算：逐章状态 + 汇总的伏笔建议与走向变化（结果里不提示叙述者逐条问）。 */
function RangeSettlement({ data }: { readonly data: Record<string, unknown> }) {
  const from = getNumber(data.fromChapter);
  const to = getNumber(data.toChapter);
  const dryRun = data.dryRun === true;
  const attempted = getNumber(data.chaptersAttempted) ?? 0;
  const settled = getNumber(data.chaptersSettled) ?? 0;
  const skippedCount = getNumber(data.chaptersSkipped) ?? 0;
  const failedCount = getNumber(data.chaptersFailed) ?? 0;
  const pending = getNumber(data.totalPending) ?? 0;
  const purged = asRecord(data.purgedTransient);
  const { rows, suggestions, notices } = readRangeChapters(data.results);
  const notSettled = rows.filter((row) => row.state !== "settled");

  return (
    <ToolResultSurface
      testId="tool-result-memory-settle-range"
      title={from !== null && to !== null ? `第${from}–${to}章 ${dryRun ? "补结算预演" : "范围补结算"}` : "范围补结算"}
      icon={<Database className="size-4 text-primary" />}
      meta={dryRun ? "只扫描未写入" : `${settled}/${attempted} 章已结算`}
    >
      <div className="flex flex-col gap-1.5 text-xs">
        {dryRun ? (
          <p className="text-muted-foreground">{getString(data.summary)}</p>
        ) : (
          <>
            <StatLine
              items={[
                `抽取事件 ${getNumber(data.totalExtracted) ?? 0} 条`,
                `直接生效 ${getNumber(data.totalAutoApplied) ?? 0} 条`,
                pending > 0 && `暂未生效 ${pending} 条`,
                skippedCount > 0 && `跳过 ${skippedCount} 章`,
                failedCount > 0 && `失败 ${failedCount} 章`,
              ]}
            />
            <PendingHint pending={pending} />
            {failedCount > 0 && (
              <p className="text-destructive">失败的章没有写入记忆；让叙述者重试同一范围即可，已结算的章会自动跳过。</p>
            )}
          </>
        )}
        {purged && (
          <p className="text-muted-foreground">
            {purged.dryRun === true ? "将清理" : "已清理"}旧瞬时噪声 {getNumber(purged.events) ?? 0} 条事件、{getNumber(purged.facts) ?? 0} 条事实。
          </p>
        )}
      </div>

      {!dryRun && notSettled.length > 0 && (
        <details className="text-xs" data-testid="memory-settle-range-chapters">
          <summary className="cursor-pointer text-muted-foreground">未结算的章（{notSettled.length} 章）</summary>
          <ul className="mt-1 flex flex-col gap-0.5">
            {notSettled.map((row) => (
              <li key={row.key} className={row.state === "failed" ? "text-destructive" : "text-muted-foreground"}>
                第{row.chapterNumber}章：{row.state === "failed" ? "失败" : "跳过"}{row.reason ? `（${row.reason}）` : ""}
              </li>
            ))}
          </ul>
        </details>
      )}

      <SettlementDecisionList suggestions={suggestions} notices={notices} askedByNarrator={false} />
    </ToolResultSurface>
  );
}

/** memory.settle 结算结果卡：单章结算 / 范围补结算 / 失败三种形态。 */
export const MemorySettleCard: ToolResultRenderer = (context: ToolResultRendererContext) => {
  const wrapper = asRecord(context.result);
  const data = asRecord(getToolResultData(context.result)) ?? wrapper;
  if (!data) return null;

  const failed = wrapper?.ok === false || data.ok === false;
  const settlement = asRecord(data.settlement);
  if (failed && getString(settlement?.status) !== "skipped") {
    const summary = getString(wrapper?.summary) || getString(data.summary) || getString(wrapper?.error) || getString(data.error);
    const chapterNumber = getNumber(data.chapterNumber) ?? getNumber(settlement?.chapterNumber);
    return (
      <ToolResultSurface
        testId="tool-result-memory-settle"
        title={chapterNumber !== null ? `第${chapterNumber}章 章后结算` : "章后结算"}
        icon={<XCircle className="size-4 text-destructive" />}
        meta="未完成"
      >
        <Alert className="border-destructive/40 bg-destructive/5" data-testid="memory-settle-failure">
          <XCircle className="size-4 text-destructive" />
          <AlertTitle className="text-destructive">结算没有完成，记忆没有更新</AlertTitle>
          <AlertDescription>
            <ExplanationBlock value={settlement?.explanation} fallback={summary} />
          </AlertDescription>
        </Alert>
      </ToolResultSurface>
    );
  }

  if (Array.isArray(data.results)) return <RangeSettlement data={data} />;
  if (settlement) return <SingleChapterSettlement data={data} settlement={settlement} />;
  return null;
};
