/**
 * 工作流画布的自定义节点与连线。流程自上而下：入口在节点顶部，「下一步」出口在底部。
 *
 * 节点：起点 / 终点 / 汇合 / 工序。工序卡片显示类别、是否需要确认、分支结果与结构问题；
 * 运行叠加时再显示本次运行里这道工序的状态、给出的结果与尝试次数。
 * 节点宽度固定（与排版用的标称宽度一致），自动排版才能把节点中心对齐。
 * 连线：下一步（实线，分支线带结果标签）与打回（虚线，沿工序右侧绕回上游工序）。
 */

import { memo } from "react";
import { useAuthorizedMediaUrl } from "@/hooks/use-api";
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  getSmoothStepPath,
  Handle,
  Position,
  type EdgeProps,
  type NodeProps,
} from "@xyflow/react";
import { AlertTriangle, CheckCircle2, Circle, Clock, Cpu, Flag, GitMerge, Loader2, Pause, Play, ShieldCheck, XCircle } from "lucide-react";

import {
  HANDLE_IN,
  HANDLE_NEXT,
  HANDLE_REJECT,
  HANDLE_REJECT_IN,
  STEP_KIND_LABEL,
  type CanvasRunStatus,
  type WorkflowCanvasEdge,
  type WorkflowCanvasNode,
} from "./workflow-canvas-model";

export const RUN_STATUS_LABEL: Record<CanvasRunStatus, string> = {
  pending: "未开始",
  running: "执行中",
  awaiting_approval: "等你确认",
  done: "已完成",
  skipped: "已跳过",
  bypassed: "未走到",
  failed: "受阻",
};

function RunStatusIcon({ status }: { status: CanvasRunStatus }) {
  switch (status) {
    case "done":
      return <CheckCircle2 className="size-3.5 text-success" />;
    case "running":
      return <Loader2 className="size-3.5 animate-spin text-primary" />;
    case "awaiting_approval":
      return <Pause className="size-3.5 text-warning" />;
    case "failed":
      return <XCircle className="size-3.5 text-destructive" />;
    case "skipped":
    case "bypassed":
      return <Circle className="size-3.5 text-muted-foreground/50" />;
    default:
      return <Clock className="size-3.5 text-muted-foreground/50" />;
  }
}

const RUN_BORDER: Partial<Record<CanvasRunStatus, string>> = {
  running: "border-primary/80 nf-node-border-beam",
  awaiting_approval: "border-warning nf-node-awaiting-aura",
  failed: "border-destructive ring-2 ring-destructive/30",
  done: "border-success/70",
};

function frameClass(props: NodeProps<WorkflowCanvasNode>): string {
  const { issues, run } = props.data;
  if (run && RUN_BORDER[run.status]) return RUN_BORDER[run.status]!;
  if (issues.length > 0) return "border-destructive/70";
  return props.selected ? "border-primary ring-2 ring-primary/20" : "border-border";
}

const handleClass = "!size-2.5 !border-2 !border-background !bg-muted-foreground nf-magnetic-handle";

function IssueMark({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <span className="flex items-center gap-0.5 text-xs text-destructive" title={`${count} 处结构问题`}>
      <AlertTriangle className="size-3" />
      {count}
    </span>
  );
}

function StartNodeView(props: NodeProps<WorkflowCanvasNode>) {
  return (
    <div
      className={`nf-canvas-node-card flex w-28 items-center justify-center gap-1.5 rounded-full border-2 bg-success/10 px-3 py-2 text-xs font-medium text-success shadow-sm ${frameClass(props)}`}
      data-testid={`workflow-node-${props.id}`}
    >
      <Play className="size-3.5 shrink-0 fill-current" />
      <span className="truncate">{props.data.node.label}</span>
      <IssueMark count={props.data.issues.length} />
      <Handle id={HANDLE_NEXT} type="source" position={Position.Bottom} className={handleClass} />
    </div>
  );
}

function EndNodeView(props: NodeProps<WorkflowCanvasNode>) {
  return (
    <div
      className={`nf-canvas-node-card flex w-28 items-center justify-center gap-1.5 rounded-full border-2 bg-muted px-3 py-2 text-xs font-medium shadow-sm ${frameClass(props)}`}
      data-testid={`workflow-node-${props.id}`}
    >
      <Handle id={HANDLE_IN} type="target" position={Position.Top} className={handleClass} />
      <Flag className="size-3.5 shrink-0" />
      <span className="truncate">{props.data.node.label}</span>
      <IssueMark count={props.data.issues.length} />
    </div>
  );
}

function JoinNodeView(props: NodeProps<WorkflowCanvasNode>) {
  return (
    <div
      className={`nf-canvas-node-card flex w-28 items-center justify-center gap-1.5 rounded-lg border-2 border-dashed bg-card px-3 py-1.5 text-xs shadow-sm ${frameClass(props)}`}
      data-testid={`workflow-node-${props.id}`}
      title="汇合：所有入线都走完（或作废）后才继续"
    >
      <Handle id={HANDLE_IN} type="target" position={Position.Top} className={handleClass} />
      <GitMerge className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate">{props.data.node.label}</span>
      <IssueMark count={props.data.issues.length} />
      <Handle id={HANDLE_NEXT} type="source" position={Position.Bottom} className={handleClass} />
    </div>
  );
}

function StepNodeView(props: NodeProps<WorkflowCanvasNode>) {
  const { node, issues, run, canReject, agentLabel } = props.data;
  if (node.type !== "step") return null;
  const needsDecision = node.kind === "approval-gate" || node.requiresApproval === true;
  const dimmed = !node.enabled || run?.status === "bypassed" || run?.status === "skipped";
  return (
    <div
      className={`nf-canvas-node-card w-52 rounded-lg border-2 bg-card text-xs shadow-sm ${frameClass(props)} ${dimmed ? "opacity-55" : ""}`}
      data-testid={`workflow-node-${props.id}`}
    >
      <Handle id={HANDLE_IN} type="target" position={Position.Top} className={handleClass} />
      {/* 打回线的落点：任何工序都可能被下游打回到这里。 */}
      <Handle id={HANDLE_REJECT_IN} type="target" position={Position.Right} style={{ top: "30%" }} className="!size-1.5 !border-0 !opacity-0" />
      <div className="flex items-start justify-between gap-1 px-2.5 pt-2">
        <span className={`font-medium leading-snug ${node.enabled ? "" : "line-through"}`}>{node.label}</span>
        <span className="flex shrink-0 items-center gap-1">
          {needsDecision ? <ShieldCheck className="size-3.5 text-warning" aria-label="需要作者确认" /> : null}
          <IssueMark count={issues.length} />
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-1 px-2.5 pb-2 pt-1 text-2xs text-muted-foreground">
        <span>{STEP_KIND_LABEL[node.kind] ?? node.kind}</span>
        {node.executionMode === "subagent" && node.agentId ? <span>· {agentLabel ?? node.agentId}</span> : null}
        {!node.enabled ? <span>· 已停用</span> : null}
        {node.outcomes?.length ? (
          <span className="flex flex-wrap gap-0.5">
            {node.outcomes.map((outcome) => (
              <span key={outcome} className="rounded bg-muted px-1">{outcome}</span>
            ))}
          </span>
        ) : null}
      </div>
      {run ? (
        <div className="flex items-center gap-1 border-t px-2.5 py-1 text-2xs" data-testid={`workflow-node-run-${props.id}`}>
          <RunStatusIcon status={run.status} />
          <span>{RUN_STATUS_LABEL[run.status]}</span>
          {run.outcome ? <span className="rounded bg-primary/10 px-1 text-primary">结果：{run.outcome}</span> : null}
          {run.attempt > 1 ? <span className="ml-auto text-muted-foreground">第 {run.attempt} 次</span> : null}
        </div>
      ) : null}
      <Handle id={HANDLE_NEXT} type="source" position={Position.Bottom} className={handleClass} />
      {canReject ? (
        <Handle
          id={HANDLE_REJECT}
          type="source"
          position={Position.Right}
          style={{ top: "70%" }}
          className="!size-2.5 !border-2 !border-background !bg-warning"
          title="从这里拖到要重做的上游工序：作者打回时回到那里"
        />
      ) : null}
    </div>
  );
}

const RUNNER_KIND_LABEL: Record<string, string> = {
  multimodal: "多模态执行器",
  tool: "工具执行器",
  script: "声明式转换器",
  webhook: "外部 Webhook",
};

function RunnerNodeView(props: NodeProps<WorkflowCanvasNode>) {
  const { node, issues, run } = props.data;
  if (node.type !== "runner") return null;
  const dimmed = node.enabled === false || run?.status === "bypassed" || run?.status === "skipped";
  const media = run?.mediaPreview;
  const resolvedMediaUri = useAuthorizedMediaUrl(media?.uri);
  return (
    <div
      className={`nf-canvas-node-card w-56 rounded-lg border-2 bg-card text-xs shadow-sm ${frameClass(props)} ${dimmed ? "opacity-55" : ""}`}
      data-testid={`workflow-node-${props.id}`}
    >
      <Handle id={HANDLE_IN} type="target" position={Position.Top} className={handleClass} />
      <Handle id={HANDLE_REJECT_IN} type="target" position={Position.Right} style={{ top: "30%" }} className="!size-1.5 !border-0 !opacity-0" />
      <div className="flex items-start justify-between gap-1 px-2.5 pt-2">
        <span className="flex items-center gap-1 font-medium leading-snug">
          <Cpu className="size-3.5 shrink-0 text-primary" />
          <span className={node.enabled === false ? "line-through" : ""}>{node.label}</span>
        </span>
        <IssueMark count={issues.length} />
      </div>
      <div className="flex flex-wrap items-center gap-1 px-2.5 pb-2 pt-1 text-2xs text-muted-foreground">
        <span>{RUNNER_KIND_LABEL[node.runnerKind] ?? node.runnerKind}</span>
        {node.commandOrTool ? <span className="truncate font-mono">· {node.commandOrTool}</span> : null}
        {node.enabled === false ? <span>· 已停用</span> : null}
      </div>
      {resolvedMediaUri && media?.mediaType === "image" ? (
        <div className="border-t px-2 py-1.5">
          <img
            src={resolvedMediaUri}
            alt={node.label}
            className="h-24 w-full rounded object-cover"
            loading="lazy"
          />
        </div>
      ) : null}
      {resolvedMediaUri && media?.mediaType === "video" ? (
        <div className="border-t px-2 py-1.5">
          <video
            src={resolvedMediaUri}
            controls
            muted
            className="h-24 w-full rounded bg-black object-cover"
          />
        </div>
      ) : null}
      {run?.status === "running" && typeof media?.progressPct === "number" ? (
        <div className="border-t px-2.5 py-1.5">
          <div className="mb-1 flex justify-between text-2xs text-muted-foreground tabular-nums">
            <span className="truncate">{media.stageLabel ?? "生成中"}</span>
            <span>{media.progressPct}%</span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div className="h-full bg-primary transition-all" style={{ width: `${Math.min(100, Math.max(0, media.progressPct))}%` }} />
          </div>
        </div>
      ) : null}
      {run ? (
        <div className="flex items-center gap-1 border-t px-2.5 py-1 text-2xs" data-testid={`workflow-node-run-${props.id}`}>
          <RunStatusIcon status={run.status} />
          <span>{RUN_STATUS_LABEL[run.status]}</span>
          {run.outcome ? <span className="rounded bg-primary/10 px-1 text-primary">结果：{run.outcome}</span> : null}
          {run.attempt > 1 ? <span className="ml-auto text-muted-foreground">第 {run.attempt} 次</span> : null}
        </div>
      ) : null}
      <Handle id={HANDLE_NEXT} type="source" position={Position.Bottom} className={handleClass} />
    </div>
  );
}

function GateNodeView(props: NodeProps<WorkflowCanvasNode>) {
  const { node, issues, run, canReject } = props.data;
  if (node.type !== "gate") return null;
  const dimmed = node.enabled === false || run?.status === "bypassed" || run?.status === "skipped";
  const approverLabel = node.approver === "auto" ? "自动判定" : node.approver === "narrator" ? "叙述者把关" : "作者审阅门禁";
  return (
    <div
      className={`nf-canvas-node-card w-52 rounded-lg border-2 border-dashed bg-card text-xs shadow-sm ${frameClass(props)} ${dimmed ? "opacity-55" : ""}`}
      data-testid={`workflow-node-${props.id}`}
    >
      <Handle id={HANDLE_IN} type="target" position={Position.Top} className={handleClass} />
      <div className="flex items-start justify-between gap-1 px-2.5 pt-2">
        <span className="flex items-center gap-1 font-medium leading-snug">
          <ShieldCheck className="size-3.5 shrink-0 text-warning" />
          <span className={node.enabled === false ? "line-through" : ""}>{node.label}</span>
        </span>
        <IssueMark count={issues.length} />
      </div>
      <div className="flex flex-wrap items-center gap-1 px-2.5 pb-2 pt-1 text-2xs text-muted-foreground">
        <span>{approverLabel}</span>
        {node.outcomes?.length ? (
          <span className="flex flex-wrap gap-0.5">
            {node.outcomes.map((outcome) => (
              <span key={outcome} className="rounded bg-muted px-1">{outcome}</span>
            ))}
          </span>
        ) : null}
      </div>
      {run ? (
        <div className="flex items-center gap-1 border-t px-2.5 py-1 text-2xs" data-testid={`workflow-node-run-${props.id}`}>
          <RunStatusIcon status={run.status} />
          <span>{RUN_STATUS_LABEL[run.status]}</span>
          {run.outcome ? <span className="rounded bg-primary/10 px-1 text-primary">决定：{run.outcome}</span> : null}
        </div>
      ) : null}
      <Handle id={HANDLE_NEXT} type="source" position={Position.Bottom} className={handleClass} />
      {canReject ? (
        <Handle
          id={HANDLE_REJECT}
          type="source"
          position={Position.Right}
          style={{ top: "70%" }}
          className="!size-2.5 !border-2 !border-background !bg-warning"
          title="从这里拖到要重做的上游工序或执行器：门禁打回时回到那里"
        />
      ) : null}
    </div>
  );
}

export const workflowNodeTypes = {
  start: memo(StartNodeView),
  end: memo(EndNodeView),
  join: memo(JoinNodeView),
  step: memo(StepNodeView),
  runner: memo(RunnerNodeView),
  gate: memo(GateNodeView),
};

function WorkflowEdgeView(props: EdgeProps<WorkflowCanvasEdge>) {
  const edge = props.data?.edge;
  const isReject = edge?.kind === "reject";
  const [path, labelX, labelY] = isReject
    ? getBezierPath({ ...props, curvature: 0.8 })
    : getSmoothStepPath({ ...props, borderRadius: 12 });
  const hasIssue = (props.data?.issues.length ?? 0) > 0;
  const runState = props.data?.runState;
  const spotlight = props.data?.spotlight;
  const isFocus = props.selected || spotlight === "focus" || runState === "active";
  const isDim = !hasIssue && runState !== "active" && (runState === "dead" || spotlight === "dim");

  const stroke = hasIssue
    ? "var(--destructive)"
    : isReject
      ? "var(--warning)"
      : runState === "active"
        ? "var(--primary)"
        : runState === "taken"
          ? "var(--success)"
          : isFocus
            ? "var(--primary)"
            : "var(--muted-foreground)";

  const showParticles = !isDim && !hasIssue && (runState === "active" || runState === "taken" || isFocus);
  const particleDur = runState === "active" ? "1.35s" : "2.4s";
  const targetLabel = props.data?.targetLabel;
  const label = isReject ? (targetLabel ? `打回 → ${targetLabel}` : "打回") : edge?.outcome;

  return (
    <>
      {isFocus && !isDim ? (
        <path
          d={path}
          fill="none"
          stroke={stroke}
          strokeWidth={6}
          strokeOpacity={0.14}
          className="nf-edge-glow-track"
        />
      ) : null}
      <BaseEdge
        id={props.id}
        path={path}
        markerEnd={props.markerEnd}
        className={
          isDim
            ? undefined
            : isReject && isFocus
              ? "nf-edge-flow-reject"
              : runState === "active"
                ? "nf-edge-flow-forward"
                : undefined
        }
        style={{
          stroke,
          strokeWidth: isFocus ? 2.4 : 1.6,
          strokeDasharray: isReject && !isFocus ? "6 4" : undefined,
          opacity: runState === "dead" ? 0.24 : isDim ? 0.32 : 0.92,
          transition: "opacity 220ms ease, stroke-width 200ms ease, stroke 200ms ease",
        }}
      />
      {showParticles ? (
        <g className="nf-svg-motion-particle pointer-events-none">
          <circle r={runState === "active" ? 3.6 : 2.8} fill={stroke} opacity={0.95}>
            <animateMotion dur={particleDur} repeatCount="indefinite" path={path} />
          </circle>
          {(runState === "active" || props.selected) ? (
            <circle r={2.2} fill={stroke} opacity={0.55}>
              <animateMotion dur={particleDur} begin="0.42s" repeatCount="indefinite" path={path} />
            </circle>
          ) : null}
        </g>
      ) : null}
      {label ? (
        <EdgeLabelRenderer>
          <div
            className={`nodrag nopan pointer-events-auto absolute rounded border px-1.5 py-0.5 text-2xs shadow-2xs transition-opacity ${
              isReject
                ? "border-warning/70 bg-warning/10 text-warning"
                : isFocus
                  ? "border-primary/50 bg-card text-foreground"
                  : "bg-card text-foreground"
            } ${isDim ? "opacity-40" : ""}`}
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          >
            {label}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
}

export const workflowEdgeTypes = { workflow: memo(WorkflowEdgeView) };
