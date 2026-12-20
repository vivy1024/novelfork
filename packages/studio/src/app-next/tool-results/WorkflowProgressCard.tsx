import { CheckCircle, Circle, Loader2, XCircle, Clock, Pause } from "lucide-react";

export type WorkflowStepStatus = "pending" | "running" | "success" | "skipped" | "failed" | "approval-pending";

export interface WorkflowStepView {
  id: string;
  label: string;
  status: WorkflowStepStatus;
  summary?: string;
  durationMs?: number;
}

export interface WorkflowProgressCardProps {
  title: string;
  steps: readonly WorkflowStepView[];
  status: "completed" | "stopped" | "approval-pending" | "failed" | "running";
  completedCount: number;
  totalCount: number;
}

function StepIcon({ status }: { status: WorkflowStepStatus }) {
  switch (status) {
    case "success":
      return <CheckCircle className="size-4 text-success" />;
    case "running":
      return <Loader2 className="size-4 text-info animate-spin" />;
    case "failed":
      return <XCircle className="size-4 text-destructive" />;
    case "skipped":
      return <Circle className="size-4 text-muted-foreground/40" />;
    case "approval-pending":
      return <Pause className="size-4 text-warning" />;
    case "pending":
    default:
      return <Clock className="size-4 text-muted-foreground/40" />;
  }
}

function formatDuration(ms: number | undefined): string {
  if (!ms) return "";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

const statusLabels: Record<WorkflowProgressCardProps["status"], string> = {
  completed: "已完成",
  stopped: "已停止",
  "approval-pending": "等待确认",
  failed: "失败",
  running: "执行中",
};

const statusColors: Record<WorkflowProgressCardProps["status"], string> = {
  completed: "text-success",
  stopped: "text-muted-foreground",
  "approval-pending": "text-warning",
  failed: "text-destructive",
  running: "text-info",
};

export function WorkflowProgressCard({ title, steps, status, completedCount, totalCount }: WorkflowProgressCardProps) {
  const progress = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;

  return (
    <section data-testid="workflow-progress-card" className="rounded-lg border border-border p-3 space-y-3">
      {/* Header */}
      <div className="flex items-center justify-between">
        <h4 className="text-sm font-semibold">{title}</h4>
        <span className={`text-2xs font-medium ${statusColors[status]}`}>
          {statusLabels[status]} · {completedCount}/{totalCount}
        </span>
      </div>

      {/* Progress bar */}
      <div className="h-1.5 rounded-full bg-muted overflow-hidden">
        <div
          className={`h-full rounded-full transition-all ${status === "failed" ? "bg-destructive" : status === "running" ? "bg-info" : "bg-success"}`}
          style={{ width: `${progress}%` }}
        />
      </div>

      {/* Steps */}
      <div className="space-y-1.5">
        {steps.map((step) => (
          <div key={step.id} className="flex items-center gap-2">
            <StepIcon status={step.status} />
            <span className={`text-xs flex-1 ${step.status === "pending" || step.status === "skipped" ? "text-muted-foreground" : ""}`}>
              {step.label}
            </span>
            {step.summary && <span className="text-2xs text-muted-foreground truncate max-w-32">{step.summary}</span>}
            {step.durationMs != null && step.status !== "pending" && (
              <span className="text-2xs text-muted-foreground shrink-0">{formatDuration(step.durationMs)}</span>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// WorkflowProgressRenderer — ToolResultRenderer 适配
// ---------------------------------------------------------------------------

import { asRecord, getToolResultArtifact, getToolResultData, type ToolResultArtifact, type ToolResultRendererContext } from "./types";
import { Button } from "@/components/ui/button";

function getStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export interface WorkflowProposalCardProps {
  readonly title: string;
  readonly created: number;
  readonly changed: number;
  readonly removed: number;
  readonly stale: boolean;
  readonly note?: string;
  readonly onOpen?: () => void;
}

/** workflow.manage 对已发布方案的修改：只生成提议，作者接受后才生效。 */
export function WorkflowProposalCard({ title, created, changed, removed, stale, note, onOpen }: WorkflowProposalCardProps) {
  return (
    <section data-testid="workflow-proposal-card" className="space-y-2 rounded-lg border border-border p-3">
      <div className="flex items-center justify-between gap-2">
        <h4 className="truncate text-sm font-semibold">{title}</h4>
        <span className="shrink-0 text-2xs font-medium text-warning">待作者审阅</span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 text-2xs tabular-nums">
        <span className="rounded bg-success/10 px-1.5 py-0.5 text-success">新增 {created}</span>
        <span className="rounded bg-warning/10 px-1.5 py-0.5 text-warning">修改 {changed}</span>
        <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-destructive">删除 {removed}</span>
      </div>
      {note ? <p className="line-clamp-2 text-xs text-muted-foreground">{note}</p> : null}
      <p className="text-2xs text-muted-foreground">
        {stale ? "方案已更新，这份提议已过期，请在工作流面板全部拒绝后让叙述者重做。" : "方案尚未改变，在工作流面板接受后才生效。"}
      </p>
      {onOpen ? (
        <Button type="button" variant="outline" size="sm" className="h-8" onClick={onOpen} data-testid="workflow-proposal-open">
          打开差异预览
        </Button>
      ) : null}
    </section>
  );
}

function proposalArtifact(result: unknown, recipeId: string, title: string): ToolResultArtifact {
  return getToolResultArtifact(result) ?? {
    kind: "workbench-deep-link",
    id: `workflow-proposal:${recipeId}`,
    title,
    metadata: { label: "打开差异预览", target: { type: "workflow-proposal", recipeId } },
  };
}

export function WorkflowProgressRenderer({ result, onOpenArtifact }: ToolResultRendererContext) {
  const data = asRecord(getToolResultData(result));
  if (!data) return null;

  const proposal = asRecord(data.proposal);
  if (proposal) {
    const recipeId = typeof proposal.recipeId === "string" ? proposal.recipeId : typeof data.recipeId === "string" ? data.recipeId : "";
    const counts = asRecord(proposal.counts);
    const title = typeof data.title === "string" ? data.title : `「${recipeId}」的修改提议`;
    return (
      <WorkflowProposalCard
        title={title}
        created={count(counts?.created)}
        changed={count(counts?.changed) + count(counts?.meta)}
        removed={count(counts?.removed)}
        stale={proposal.stale === true}
        {...(typeof proposal.note === "string" && proposal.note ? { note: proposal.note } : {})}
        {...(onOpenArtifact && recipeId ? { onOpen: () => onOpenArtifact(proposalArtifact(result, recipeId, title)) } : {})}
      />
    );
  }

  const title = typeof data.title === "string" ? data.title : typeof data.recipeId === "string" ? data.recipeId : "写作管线";
  const rawSteps = Array.isArray(data.steps) ? data.steps : [];
  const steps: WorkflowStepView[] = rawSteps.map((s, i) => {
    const step = asRecord(s);
    return {
      id: typeof step?.stepId === "string" ? step.stepId : `step-${i}`,
      label: typeof step?.label === "string" ? step.label : typeof step?.kind === "string" ? step.kind : `步骤 ${i + 1}`,
      status: (typeof step?.status === "string" ? step.status : "pending") as WorkflowStepStatus,
      summary: typeof step?.summary === "string" ? step.summary : undefined,
      durationMs: typeof step?.durationMs === "number" ? step.durationMs : undefined,
    };
  });

  const status = (typeof data.status === "string" ? data.status : "running") as WorkflowProgressCardProps["status"];
  const completedCount = typeof data.completedStepCount === "number" ? data.completedStepCount : steps.filter((s) => s.status === "success").length;
  const totalCount = typeof data.totalStepCount === "number" ? data.totalStepCount : steps.length;

  return <WorkflowProgressCard title={title} steps={steps} status={status} completedCount={completedCount} totalCount={totalCount} />;
}
