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
import { AlertTriangle, CheckCircle2, Circle, Clock, Cpu, Flag, GitMerge, Loader2, Pause, Play, ShieldCheck, Sparkles, XCircle } from "lucide-react";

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
  running: "border-primary/70 ring-2 ring-primary/20 nf-node-border-beam",
  awaiting_approval: "border-warning/80 ring-2 ring-warning/20 nf-node-awaiting-aura",
  failed: "border-destructive/75 ring-2 ring-destructive/20",
  done: "border-success/55",
};

function frameClass(props: NodeProps<WorkflowCanvasNode>): string {
  const { issues, run } = props.data;
  if (run && RUN_BORDER[run.status]) return RUN_BORDER[run.status]!;
  if (issues.length > 0) return "border-destructive/55 ring-2 ring-destructive/15";
  return props.selected
    ? "border-primary/60 ring-2 ring-primary/20 shadow-sm"
    : "border-[var(--nf-hairline)] hover:border-border";
}

const handleClass = "!size-2 !border !border-background !bg-muted-foreground/65 transition-opacity opacity-55 group-hover:opacity-100 nf-magnetic-handle";

function IssueMark({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <span className="inline-flex items-center gap-0.5 rounded bg-destructive/10 px-1 py-0.5 text-2xs font-medium text-destructive" aria-label={`${count} 处结构问题`}>
      <AlertTriangle className="size-3" />
      {count}
    </span>
  );
}

function StartNodeView(props: NodeProps<WorkflowCanvasNode>) {
  return (
    <div
      className={`group nf-canvas-node-card flex w-28 items-center justify-center gap-1.5 rounded-full border bg-card px-3 py-1.5 text-xs font-medium text-foreground shadow-2xs transition-[border-color,box-shadow] ${frameClass(props)}`}
      data-testid={`workflow-node-${props.id}`}
    >
      <span className="flex size-4.5 shrink-0 items-center justify-center rounded-full bg-success/15 text-success">
        <Play className="size-2.5 fill-current" />
      </span>
      <span className="truncate">{props.data.node.label}</span>
      <IssueMark count={props.data.issues.length} />
      <Handle id={HANDLE_NEXT} type="source" position={Position.Bottom} className={handleClass} />
    </div>
  );
}

function EndNodeView(props: NodeProps<WorkflowCanvasNode>) {
  return (
    <div
      className={`group nf-canvas-node-card flex w-28 items-center justify-center gap-1.5 rounded-full border bg-card px-3 py-1.5 text-xs font-medium text-foreground shadow-2xs transition-[border-color,box-shadow] ${frameClass(props)}`}
      data-testid={`workflow-node-${props.id}`}
    >
      <Handle id={HANDLE_IN} type="target" position={Position.Top} className={handleClass} />
      <span className="flex size-4.5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary">
        <Flag className="size-2.5" />
      </span>
      <span className="truncate">{props.data.node.label}</span>
      <IssueMark count={props.data.issues.length} />
    </div>
  );
}

function JoinNodeView(props: NodeProps<WorkflowCanvasNode>) {
  return (
    <div
      className={`group nf-canvas-node-card flex w-28 items-center justify-center gap-1.5 rounded-xl border bg-muted/35 px-3 py-2 text-xs font-medium text-foreground shadow-2xs transition-[border-color,box-shadow] ${frameClass(props)}`}
      data-testid={`workflow-node-${props.id}`}
    >
      <Handle id={HANDLE_IN} type="target" position={Position.Top} className={handleClass} />
      <span className="flex size-4.5 shrink-0 items-center justify-center rounded-md bg-background/80 text-muted-foreground">
        <GitMerge className="size-3" />
      </span>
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
      className={`group nf-canvas-node-card w-52 rounded-xl border bg-card text-xs shadow-xs transition-[border-color,box-shadow] ${frameClass(props)} ${dimmed ? "opacity-55" : ""}`}
      data-testid={`workflow-node-${props.id}`}
    >
      <Handle id={HANDLE_IN} type="target" position={Position.Top} className={handleClass} />
      {/* 打回线的落点：任何工序都可能被下游打回到这里。 */}
      <Handle id={HANDLE_REJECT_IN} type="target" position={Position.Right} style={{ top: "30%" }} className="!size-1.5 !border-0 !opacity-0" />
      <div className="p-3">
        <div className="flex items-start gap-2">
          <span className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md ${needsDecision ? "bg-warning/12 text-warning" : "bg-primary/10 text-primary"}`}>
            {needsDecision ? <ShieldCheck className="size-3.5" aria-label="需要作者确认" /> : <Sparkles className="size-3.5" />}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-start justify-between gap-1">
              <span className={`truncate font-semibold leading-snug text-foreground ${node.enabled ? "" : "line-through"}`}>{node.label}</span>
              <IssueMark count={issues.length} />
            </div>
            <div className="mt-0.5 truncate text-2xs text-muted-foreground">
              {STEP_KIND_LABEL[node.kind] ?? node.kind}
              {node.executionMode === "subagent" && node.agentId ? ` · ${agentLabel ?? node.agentId}` : ""}
              {!node.enabled ? " · 已停用" : ""}
            </div>
          </div>
        </div>
        {node.outcomes?.length ? (
          <div className="mt-2 flex flex-wrap gap-1">
            {node.outcomes.map((outcome) => (
              <span key={outcome} className="rounded-md bg-muted/70 px-1.5 py-0.5 text-2xs text-muted-foreground">{outcome}</span>
            ))}
          </div>
        ) : null}
      </div>
      {run ? (
        <div className="flex items-center gap-1.5 border-t border-[var(--nf-hairline)] px-3 py-1.5 text-2xs" data-testid={`workflow-node-run-${props.id}`}>
          <RunStatusIcon status={run.status} />
          <span className="text-foreground/90">{RUN_STATUS_LABEL[run.status]}</span>
          {run.outcome ? <span className="rounded bg-primary/10 px-1 py-0.5 text-primary">结果：{run.outcome}</span> : null}
          {run.attempt > 1 ? <span className="ml-auto tabular-nums text-muted-foreground">第 {run.attempt} 次</span> : null}
        </div>
      ) : null}
      <Handle id={HANDLE_NEXT} type="source" position={Position.Bottom} className={handleClass} />
      {canReject ? (
        <Handle
          id={HANDLE_REJECT}
          type="source"
          position={Position.Right}
          style={{ top: "70%" }}
          className="!size-2 !border !border-background !bg-warning opacity-80 group-hover:opacity-100"
          aria-label="打回连线出口"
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
      className={`group nf-canvas-node-card w-56 rounded-xl border bg-card text-xs shadow-xs transition-[border-color,box-shadow] ${frameClass(props)} ${dimmed ? "opacity-55" : ""}`}
      data-testid={`workflow-node-${props.id}`}
    >
      <Handle id={HANDLE_IN} type="target" position={Position.Top} className={handleClass} />
      <Handle id={HANDLE_REJECT_IN} type="target" position={Position.Right} style={{ top: "30%" }} className="!size-1.5 !border-0 !opacity-0" />
      <div className="flex items-start gap-2 p-3">
        <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-info/12 text-info">
          <Cpu className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-1">
            <span className={`truncate font-semibold leading-snug text-foreground ${node.enabled === false ? "line-through" : ""}`}>{node.label}</span>
            <IssueMark count={issues.length} />
          </div>
          <div className="mt-0.5 truncate text-2xs text-muted-foreground">
            {RUNNER_KIND_LABEL[node.runnerKind] ?? node.runnerKind}
            {node.commandOrTool ? ` · ${node.commandOrTool}` : ""}
            {node.enabled === false ? " · 已停用" : ""}
          </div>
        </div>
      </div>
      {resolvedMediaUri && media?.mediaType === "image" ? (
        <div className="border-t border-[var(--nf-hairline)] p-2">
          <img
            src={resolvedMediaUri}
            alt={node.label}
            className="h-24 w-full rounded-lg object-cover"
            loading="lazy"
          />
        </div>
      ) : null}
      {resolvedMediaUri && media?.mediaType === "video" ? (
        <div className="border-t border-[var(--nf-hairline)] p-2">
          <video
            src={resolvedMediaUri}
            controls
            muted
            className="h-24 w-full rounded-lg bg-black object-cover"
          />
        </div>
      ) : null}
      {run?.status === "running" && typeof media?.progressPct === "number" ? (
        <div className="border-t border-[var(--nf-hairline)] px-3 py-2">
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
        <div className="flex items-center gap-1.5 border-t border-[var(--nf-hairline)] px-3 py-1.5 text-2xs" data-testid={`workflow-node-run-${props.id}`}>
          <RunStatusIcon status={run.status} />
          <span className="text-foreground/90">{RUN_STATUS_LABEL[run.status]}</span>
          {run.outcome ? <span className="rounded bg-primary/10 px-1 py-0.5 text-primary">结果：{run.outcome}</span> : null}
          {run.attempt > 1 ? <span className="ml-auto tabular-nums text-muted-foreground">第 {run.attempt} 次</span> : null}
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
      className={`group nf-canvas-node-card w-52 rounded-xl border bg-card text-xs shadow-xs transition-[border-color,box-shadow] ${frameClass(props)} ${dimmed ? "opacity-55" : ""}`}
      data-testid={`workflow-node-${props.id}`}
    >
      <Handle id={HANDLE_IN} type="target" position={Position.Top} className={handleClass} />
      <div className="p-3">
        <div className="flex items-start gap-2">
          <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-warning/12 text-warning">
            <ShieldCheck className="size-3.5" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-start justify-between gap-1">
              <span className={`truncate font-semibold leading-snug text-foreground ${node.enabled === false ? "line-through" : ""}`}>{node.label}</span>
              <IssueMark count={issues.length} />
            </div>
            <div className="mt-0.5 truncate text-2xs text-muted-foreground">{approverLabel}</div>
          </div>
        </div>
        {node.outcomes?.length ? (
          <div className="mt-2 flex flex-wrap gap-1">
            {node.outcomes.map((outcome) => (
              <span key={outcome} className="rounded-md bg-muted/70 px-1.5 py-0.5 text-2xs text-muted-foreground">{outcome}</span>
            ))}
          </div>
        ) : null}
      </div>
      {run ? (
        <div className="flex items-center gap-1.5 border-t border-[var(--nf-hairline)] px-3 py-1.5 text-2xs" data-testid={`workflow-node-run-${props.id}`}>
          <RunStatusIcon status={run.status} />
          <span className="text-foreground/90">{RUN_STATUS_LABEL[run.status]}</span>
          {run.outcome ? <span className="rounded bg-primary/10 px-1 py-0.5 text-primary">决定：{run.outcome}</span> : null}
        </div>
      ) : null}
      <Handle id={HANDLE_NEXT} type="source" position={Position.Bottom} className={handleClass} />
      {canReject ? (
        <Handle
          id={HANDLE_REJECT}
          type="source"
          position={Position.Right}
          style={{ top: "70%" }}
          className="!size-2 !border !border-background !bg-warning opacity-80 group-hover:opacity-100"
          aria-label="门禁打回连线出口"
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

  // 仅在工作流真实执行中（active）才挂载无限 SVG SMIL 粒子动画，静态编辑或选中态零空转开销。
  const showParticles = !isDim && !hasIssue && runState === "active";
  const particleDur = "1.35s";
  const targetLabel = props.data?.targetLabel;
  const label = isReject ? (targetLabel ? `打回 → ${targetLabel}` : "打回") : edge?.outcome;

  return (
    <>
      {isFocus && !isDim ? (
        <path
          d={path}
          fill="none"
          stroke={stroke}
          strokeWidth={5}
          strokeOpacity={0.12}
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
            : isReject && runState === "active"
              ? "nf-edge-flow-reject"
              : runState === "active"
                ? "nf-edge-flow-forward"
                : undefined
        }
        style={{
          stroke,
          strokeWidth: isFocus ? 2 : 1.35,
          strokeDasharray: isReject && runState !== "active" ? "5 4" : undefined,
          opacity: runState === "dead" ? 0.22 : isDim ? 0.28 : 0.85,
          transition: "opacity 180ms ease, stroke-width 160ms ease, stroke 160ms ease",
        }}
      />
      {showParticles ? (
        <g className="nf-svg-motion-particle pointer-events-none">
          <circle r={3.4} fill={stroke} opacity={0.95}>
            <animateMotion dur={particleDur} repeatCount="indefinite" path={path} />
          </circle>
          <circle r={2.2} fill={stroke} opacity={0.55}>
            <animateMotion dur={particleDur} begin="0.42s" repeatCount="indefinite" path={path} />
          </circle>
        </g>
      ) : null}
      {label ? (
        <EdgeLabelRenderer>
          <div
            className={`nodrag nopan pointer-events-auto absolute rounded-md border px-1.5 py-0.5 text-2xs shadow-2xs transition-opacity ${
              isReject
                ? "border-warning/50 bg-card/95 text-warning"
                : isFocus
                  ? "border-primary/45 bg-card/95 text-foreground"
                  : "border-[var(--nf-hairline)] bg-card/95 text-muted-foreground"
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
