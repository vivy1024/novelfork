import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Clock,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  SkipForward,
  Users,
  Workflow,
  XCircle,
} from "lucide-react";
import type { NovelWorkflowRecipe } from "../../engine/workflows/novel-workflows.js";
import { stepNodes, type WorkflowGraphEdge, type WorkflowGraphNode, type WorkflowNodePosition } from "../../engine/workflows/workflow-graph.js";
import { blankRecipe, copyRecipe, uniqueRecipeId, type CanvasRunStep } from "./workflow-canvas/workflow-canvas-model";
import { WorkflowCanvas } from "./workflow-canvas/WorkflowCanvas";
import { WorkflowRecipeEditor } from "./workflow-canvas/WorkflowRecipeEditor";
import { OutlineCandidatePreview } from "../workflows/OutlineCandidatePreview";
import { writesChapter } from "../workflows/workflow-step-list-model";
import { compactedProsePreview } from "../workflows/prose-preview";

export interface WorkflowTimelinePanelProps {
  bookId: string;
  currentChapter?: number;
  /** 从画布同步过来的当前选中方案 ID。 */
  initialRecipeId?: string;
  /** 当前打开的本书叙述者会话；工作流约束作用在它身上。没有时不能启动。 */
  narratorId?: string;
  /** 启动后给叙述者发一句开工提示（工序简报本身由系统注入，不走这里）。 */
  onSendToNarrator?: (message: string) => Promise<void> | void;
  /** 作为 BookWorkflowStudio 的「运行工作日志」标签页嵌入时，隐藏重复的画布编辑器与冗余引导，保持界面清爽。 */
  hideEmbeddedEditor?: boolean;
}

// ─── 接口数据形状（与 routes/workflow-runs.ts 的序列化一致） ─────────────────

type RunStatus = "running" | "awaiting_approval" | "paused" | "blocked" | "done" | "cancelled";
type StepStatus = "pending" | "running" | "awaiting_approval" | "done" | "skipped" | "bypassed" | "failed";

interface Explanation {
  readonly what: string;
  readonly why: string;
  readonly action: string;
}

interface RunStepView {
  readonly stepId: string;
  readonly ordinal: number;
  readonly label: string;
  readonly status: StepStatus;
  readonly attempt: number;
  readonly executorKind: "narrator" | "subagent" | "domain-tool" | "manual-gate" | "server-runner";
  readonly agentId?: string;
  readonly requiresApproval: boolean;
  readonly approver?: "author" | "narrator" | "auto";
  /** 工序可调用的工具；含落盘工具的工序失败不能跳过（见 writesChapter）。 */
  readonly tools?: readonly string[];
  readonly expectedOutput: "scene-spec" | "prose" | "audit" | "outline" | "scene-deduction" | "storyboard" | "script" | "media" | "other" | null;
  /** 门禁或分支工序声明的可选结果。 */
  readonly outcomes?: readonly string[];
  /** 分支工序本轮提交给出的结果。 */
  readonly outcome?: string;
  readonly note?: Explanation;
}

interface RunSummaryView {
  readonly id: string;
  readonly chapterNumber: number;
  readonly recipeName: string;
  readonly status: RunStatus;
  readonly currentStepId: string | null;
  readonly revision: number;
  readonly updatedAt: number;
}

interface CandidateView {
  readonly id: string;
  readonly stepId: string;
  readonly kind: "scene-spec" | "prose" | "audit" | "outline" | "scene-deduction" | "storyboard" | "script" | "media" | "other";
  readonly payload: unknown;
  readonly validation: unknown;
  readonly decision: "pending" | "approved" | "rejected";
  readonly reviewerNote?: string;
  readonly committedRef?: string;
}

interface RunEventView {
  readonly seq: number;
  readonly at: number;
  readonly type: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

interface RunDetailView {
  readonly run: RunSummaryView & { readonly steps: readonly RunStepView[] };
  /** 本次运行所用方案的快照结构，画布据此叠加状态。 */
  readonly graph?: {
    readonly nodes: readonly WorkflowGraphNode[];
    readonly edges: readonly WorkflowGraphEdge[];
    readonly layout?: { readonly positions: Readonly<Record<string, WorkflowNodePosition>> };
  };
  readonly brief: string | null;
  readonly candidates: readonly CandidateView[];
  readonly events?: readonly RunEventView[];
}

const EVENT_TYPE_LABEL: Record<string, string> = {
  run_started: "启动运行",
  run_paused: "暂停运行",
  run_resumed: "恢复运行",
  candidates_marked_stale: "旧候选标过期",
  step_jumped: "跳转工序",
  step_started: "开始工序",
  step_submitted: "提交产物",
  step_approved: "批准放行",
  step_rejected: "打回重做",
  step_failed: "工序受阻",
  step_retried: "重试工序",
  step_skipped: "跳过工序",
  run_completed: "运行完成",
  run_cancelled: "运行取消",
};

function formatRunEventSummary(event: RunEventView): string {
  const label = EVENT_TYPE_LABEL[event.type] ?? event.type;
  const stepId = typeof event.payload.stepId === "string" ? event.payload.stepId : undefined;
  const reason = typeof event.payload.note === "string"
    ? event.payload.note
    : typeof event.payload.reason === "string"
      ? event.payload.reason
      : undefined;
  return [label, stepId ? `(${stepId})` : "", reason ? `— ${reason}` : ""].filter(Boolean).join(" ");
}

const POLL_INTERVAL_MS = 2500;
const ACTIVE_STATUSES: readonly RunStatus[] = ["running", "awaiting_approval", "blocked"];

const RUN_STATUS_LABEL: Record<RunStatus, string> = {
  running: "执行中",
  awaiting_approval: "待确认",
  paused: "已暂停",
  blocked: "受阻",
  done: "已完成",
  cancelled: "已取消",
};

/** 开工提示：只是一句触发，不复述工序——工序简报由产品在系统层注入，并随工序推进更新。 */
export function buildWorkflowKickoffMessage(recipeName: string, chapterNumber: number): string {
  return `开始执行第 ${chapterNumber} 章的创作工作流「${recipeName}」。当前工序与要求在系统简报里；请先调用 workflow_step（action=current）确认，再按简报逐道推进，每道工序的产物用 workflow_step（action=submit）提交。`;
}

class WorkflowRequestError extends Error {}

interface EnsureWorkflowTeamResponse {
  readonly recipeId: string;
  readonly recipeName: string;
  readonly members: readonly {
    readonly roleKey: string;
    readonly title: string;
    readonly narratorId: string;
    readonly created: boolean;
    readonly stepIds: readonly string[];
    readonly model?: string;
  }[];
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const body = await res.json().catch(() => null) as { summary?: string } | null;
  if (!res.ok) {
    throw new WorkflowRequestError(body?.summary ?? `请求失败：HTTP ${res.status}`);
  }
  return body as T;
}

function postJson<T>(url: string, body: unknown): Promise<T> {
  return requestJson<T>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

// ─── 子视图 ──────────────────────────────────────────────────────────────────

function StepIcon({ status }: { status: StepStatus }) {
  switch (status) {
    case "done":
      return <CheckCircle2 className="size-4 text-success" />;
    case "running":
      return <Loader2 className="size-4 animate-spin text-primary" />;
    case "awaiting_approval":
      return <Pause className="size-4 text-warning" />;
    case "failed":
      return <XCircle className="size-4 text-destructive" />;
    case "skipped":
    case "bypassed":
      return <Circle className="size-4 text-muted-foreground/50" />;
    default:
      return <Clock className="size-4 text-muted-foreground/50" />;
  }
}

function ExplanationBlock({ note, tone }: { note: Explanation; tone: "warn" | "error" }) {
  const color = tone === "error"
    ? "border-destructive/40 bg-destructive/5 text-destructive"
    : "border-warning/60 bg-warning/10 text-warning";
  return (
    <div className={`space-y-0.5 rounded-md border p-2 text-xs ${color}`}>
      <div className="font-medium">{note.what}</div>
      <div>原因：{note.why}</div>
      <div>建议：{note.action}</div>
    </div>
  );
}

/** 待确认产物的预览：按类别展示作者需要判断的内容。 */
function CandidatePreview({ candidate }: { candidate: CandidateView }) {
  const payload = record(candidate.payload) ?? {};
  const validation = record(candidate.validation) ?? {};
  if (candidate.kind === "prose") {
    const title = typeof payload.title === "string" ? payload.title : "";
    const content = typeof payload.content === "string" ? payload.content : compactedProsePreview(payload);
    return (
      <div className="space-y-1" data-testid="workflow-candidate-prose">
        <div className="text-xs text-muted-foreground">
          正文{title ? `「${title}」` : ""} · {typeof validation.wordCount === "number" ? `${validation.wordCount} 字` : ""}
          {typeof validation.wordTarget === "number" ? ` / 目标 ${validation.wordTarget} 字` : ""}
        </div>
        <div className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded border bg-background p-2 text-xs leading-relaxed">{content}</div>
      </div>
    );
  }
  if (candidate.kind === "outline") return <OutlineCandidatePreview payload={payload} />;
  if (candidate.kind === "scene-spec") {
    const spec = record(payload.sceneSpec) ?? {};
    const scenes = Array.isArray(spec.scenes) ? spec.scenes.map(record).filter(Boolean) as Record<string, unknown>[] : [];
    return (
      <ol className="space-y-1 text-xs" data-testid="workflow-candidate-scenes">
        {scenes.map((scene, index) => (
          <li key={index} className="rounded border bg-background p-2">
            <span className="font-medium">场景 {index + 1}</span>
            {typeof scene.location === "string" ? ` · ${scene.location}` : ""}
            {typeof scene.conflict === "string" ? ` · 冲突：${scene.conflict}` : ""}
            {typeof scene.outcome === "string" ? ` · 结果：${scene.outcome}` : ""}
          </li>
        ))}
      </ol>
    );
  }
  if (candidate.kind === "audit") {
    const issues = Array.isArray(payload.issues) ? payload.issues.map(record).filter(Boolean) as Record<string, unknown>[] : [];
    return (
      <div className="space-y-1 text-xs" data-testid="workflow-candidate-audit">
        <div className={payload.passed === true ? "text-success" : "text-destructive"}>
          {payload.passed === true ? "审查通过" : "审查未通过"}：{typeof payload.summary === "string" ? payload.summary : ""}
        </div>
        {issues.length > 0 ? (
          <ul className="list-disc space-y-0.5 pl-4">
            {issues.map((issue, index) => (
              <li key={index}>[{String(issue.severity ?? "info")}] {String(issue.description ?? "")}</li>
            ))}
          </ul>
        ) : null}
      </div>
    );
  }
  if (candidate.kind === "media" || candidate.kind === "storyboard" || candidate.kind === "script") {
    const uri = typeof payload.uri === "string" ? payload.uri : "";
    const mediaType = typeof payload.mediaType === "string" ? payload.mediaType : candidate.kind;
    const frames = Array.isArray(payload.frames) ? payload.frames.map(record).filter(Boolean) as Record<string, unknown>[] : [];
    const content = typeof payload.content === "string" ? payload.content : "";
    return (
      <div className="space-y-2 text-xs" data-testid={`workflow-candidate-${candidate.kind}`}>
        {typeof payload.summary === "string" && payload.summary ? (
          <div className="font-medium text-foreground">{payload.summary}</div>
        ) : null}
        {uri && (mediaType === "image" || mediaType === "storyboard-frame") ? (
          <img src={uri} alt={String(payload.summary ?? "生成预览")} className="max-h-64 rounded border object-contain" />
        ) : null}
        {uri && mediaType === "video" ? (
          <video src={uri} controls className="max-h-64 w-full rounded border bg-black" />
        ) : null}
        {frames.length > 0 ? (
          <ol className="space-y-1.5">
            {frames.map((frame, index) => (
              <li key={String(frame.shotId ?? index)} className="rounded border bg-background p-2">
                <div className="font-medium">
                  镜头 {String(frame.shotNumber ?? index + 1)} · {String(frame.camera ?? "")}
                </div>
                <div className="mt-0.5 text-muted-foreground">{String(frame.visualPrompt ?? frame.prompt ?? "")}</div>
              </li>
            ))}
          </ol>
        ) : content ? (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded border bg-background p-2 text-2xs">{content}</pre>
        ) : null}
      </div>
    );
  }
  return <div className="whitespace-pre-wrap text-xs">{typeof payload.summary === "string" ? payload.summary : ""}</div>;
}

/** 待确认工序的卡片：产物预览、批准 / 放行（支持分支 outcome 按钮）、打回（打回目标由流程图上的打回线决定）。 */
function ApprovalCard({
  step,
  candidate,
  rejectTarget,
  rejectNote,
  onRejectNote,
  busy,
  onApprove,
  onReject,
}: {
  step: RunStepView;
  candidate?: CandidateView;
  /** 流程图上从这道工序连出的打回线指向的工序；没有时打回本工序重做。 */
  rejectTarget?: string;
  rejectNote: string;
  onRejectNote: (note: string) => void;
  busy: boolean;
  onApprove: (outcome?: string) => void;
  onReject: () => void;
}) {
  const isGate = step.executorKind === "manual-gate";
  const canReject = !isGate || rejectTarget !== undefined;
  const outcomes = Array.isArray(step.outcomes) ? step.outcomes : [];
  return (
    <>
      <div className="text-xs font-medium">
        {isGate ? `人工门禁「${step.label}」：请选择分支决定或打回上游` : `「${step.label}」的产物等你确认`}
      </div>
      {candidate ? <CandidatePreview candidate={candidate} /> : null}
      {canReject ? (
        <textarea
          aria-label="打回意见"
          placeholder={rejectTarget ? `打回后从「${rejectTarget}」重做；写明哪里不行、希望怎么改，意见会原样交给上游` : "打回时写明哪里不行、希望怎么改；意见会原样交给叙述者"}
          value={rejectNote}
          onChange={(e) => onRejectNote(e.target.value)}
          className="min-h-16 w-full rounded border bg-background p-2 text-xs"
        />
      ) : null}
      <div className="flex flex-wrap gap-2">
        {outcomes.length > 0 ? (
          outcomes.map((choice, idx) => (
            <button
              key={choice}
              type="button"
              disabled={busy}
              onClick={() => onApprove(choice)}
              className={idx === 0
                ? "flex items-center gap-1 rounded bg-primary px-3 py-1 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                : "flex items-center gap-1 rounded border px-3 py-1 text-xs hover:bg-muted disabled:opacity-50"}
            >
              <CheckCircle2 className="size-3.5" />
              {choice}
            </button>
          ))
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => onApprove()}
            className="flex items-center gap-1 rounded bg-primary px-3 py-1 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            <CheckCircle2 className="size-3.5" />
            {isGate ? "放行" : "批准"}
          </button>
        )}
        {canReject ? (
          <button
            type="button"
            disabled={busy || !rejectNote.trim()}
            onClick={onReject}
            className="flex items-center gap-1 rounded border px-3 py-1 text-xs hover:bg-muted disabled:opacity-50"
          >
            <RotateCcw className="size-3.5" />
            {rejectTarget ? `打回到「${rejectTarget}」` : "打回重做"}
          </button>
        ) : null}
      </div>
    </>
  );
}

// ─── 主组件 ──────────────────────────────────────────────────────────────────

export function WorkflowTimelinePanel({
  bookId,
  currentChapter = 1,
  initialRecipeId,
  narratorId,
  onSendToNarrator,
  hideEmbeddedEditor = false,
}: WorkflowTimelinePanelProps) {
  const [recipes, setRecipes] = useState<readonly NovelWorkflowRecipe[]>([]);
  const [builtinIds, setBuiltinIds] = useState<ReadonlySet<string>>(new Set());
  const [activeRecipeId, setActiveRecipeId] = useState(initialRecipeId ?? "");
  const [bookDefaultId, setBookDefaultId] = useState<string | null>(null);
  const [chapterInput, setChapterInput] = useState(String(currentChapter));
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<RunDetailView | null>(null);
  const [recent, setRecent] = useState<readonly RunSummaryView[]>([]);
  // 打回意见按工序分开记：并行时可能同时有几道工序等你确认。
  const [rejectNotes, setRejectNotes] = useState<Record<string, string>>({});
  const [teamNotice, setTeamNotice] = useState<string | null>(null);
  const [teamPlugin, setTeamPlugin] = useState<{ status: "unknown" | "inactive" | "active" | "installing"; version?: string }>({ status: "unknown" });
  const [showRunGraph, setShowRunGraph] = useState(false);
  const [showEditor, setShowEditor] = useState(true);
  // 画布上有未保存的修改时锁住方案切换与刷新，免得修改被丢掉。
  const [editorDirty, setEditorDirty] = useState(false);
  const bookRef = useRef(bookId);
  bookRef.current = bookId;
  const base = `/api/books/${encodeURIComponent(bookId)}`;

  useEffect(() => {
    setChapterInput(String(currentChapter));
  }, [currentChapter]);

  useEffect(() => {
    if (initialRecipeId && recipes.some((r) => r.id === initialRecipeId)) {
      setActiveRecipeId(initialRecipeId);
    }
  }, [initialRecipeId, recipes]);

  // 方案与运行一起载入；切书时用 AbortController 取消旧请求，避免串书。
  const load = useCallback(async (signal?: AbortSignal) => {
    if (!bookId) {
      setRecipes([]);
      setActiveRecipeId("");
      setDetail(null);
      setRecent([]);
      return;
    }
    setIsLoading(true);
    setLoadError(null);
    try {
      const res = await fetch(`${base}/workflow-recipes`, { signal });
      if (!res.ok) throw new Error(`加载工作流配置失败: HTTP ${res.status}`);
      const data = (await res.json()) as {
        recipes?: readonly NovelWorkflowRecipe[];
        ledgers?: Readonly<Record<string, { isBuiltin?: boolean }>>;
      };
      if (signal?.aborted) return;
      const fetched = Array.isArray(data.recipes) ? data.recipes : [];
      const nextBuiltinIds = new Set<string>(
        Object.entries(data.ledgers ?? {})
          .filter(([, v]) => v?.isBuiltin)
          .map(([id]) => id),
      );
      setBuiltinIds(nextBuiltinIds);
      // 本书默认工作流：没有手动选过时默认选它（可在下拉框里临时换）。读不到就按列表第一个。
      const defaultId = await fetch(`${base}/workflow-default`, { signal })
        .then((r) => (r.ok ? r.json() : null))
        .then((body: { recipeId?: string | null } | null) => (typeof body?.recipeId === "string" ? body.recipeId : null))
        .catch(() => null);
      if (signal?.aborted) return;
      setRecipes(fetched);
      setBookDefaultId(defaultId);
      setActiveRecipeId((prev) => (fetched.some((r) => r.id === prev)
        ? prev
        : (defaultId && fetched.some((r) => r.id === defaultId) ? defaultId : fetched[0]?.id ?? "")));

      // 团队编排插件状态：决定要不要展示「一键启用」横幅（查不到不打扰）。
      fetch("/api/plugins/bundled/narrator-team/status", { signal })
        .then((r) => (r.ok ? r.json() : null))
        .then((status: { installed?: boolean; runtimeState?: string | null; bundledVersion?: string } | null) => {
          if (signal?.aborted || !status) return;
          setTeamPlugin({
            status: status.runtimeState === "active" ? "active" : "inactive",
            ...(status.bundledVersion ? { version: status.bundledVersion } : {}),
          });
        })
        .catch(() => { /* 查询失败保持 unknown，不显示横幅 */ });

      const runsUrl = narratorId ? `${base}/workflow-runs?narratorId=${encodeURIComponent(narratorId)}` : `${base}/workflow-runs`;
      const runs = await fetch(runsUrl, { signal }).then((r) => (r.ok ? r.json() : null)).catch(() => null) as
        | { active?: RunDetailView | null; recent?: RunSummaryView[] }
        | null;
      if (signal?.aborted) return;
      setDetail(runs?.active ?? null);
      setRecent(Array.isArray(runs?.recent) ? runs.recent : []);
    } catch (err) {
      if (signal?.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
      setRecipes([]);
      setActiveRecipeId("");
      setLoadError(err instanceof Error ? err.message : "获取工作流配置失败");
    } finally {
      if (!signal?.aborted) setIsLoading(false);
    }
  }, [base, bookId, narratorId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  // 进行中的运行轮询刷新：叙述者的提交会在几秒内出现在这里（P0 用轮询）。
  const activeRunId = detail && ACTIVE_STATUSES.includes(detail.run.status) ? detail.run.id : null;
  useEffect(() => {
    if (!activeRunId) return;
    const bookAtStart = bookRef.current;
    const timer = setInterval(() => {
      void requestJson<RunDetailView>(`${base}/workflow-runs/${encodeURIComponent(activeRunId)}`)
        .then((next) => {
          if (bookRef.current === bookAtStart && next?.run) setDetail(next);
        })
        .catch(() => undefined);
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [activeRunId, base]);

  const selectedRecipe = recipes.find((r) => r.id === activeRecipeId) ?? recipes[0];
  const runIsActive = Boolean(activeRunId);
  const chapterNumber = Number(chapterInput);
  const chapterValid = Number.isInteger(chapterNumber) && chapterNumber >= 1;
  // 出厂方案在账本里未改时 revision 为 0，同样已发布可直接运行；仅本地新建未保存草稿（非内置且 revision=0）不能运行。
  const isUnsavedDraft = (r: NovelWorkflowRecipe | undefined) => Boolean(r && r.revision === 0 && !builtinIds.has(r.id));
  const canRunSelected = selectedRecipe?.status === "published" && !isUnsavedDraft(selectedRecipe);

  // 运行叠加：本次运行所用方案的快照结构 + 各工序状态（含多模态产出缩略图/视频预览）。
  const runGraph = detail?.graph;
  const runSteps: readonly CanvasRunStep[] = useMemo(
    () => detail?.run.steps.map((step) => {
      const latestCand = [...detail.candidates].reverse().find((c) => c.stepId === step.stepId);
      const payload = latestCand ? record(latestCand.payload) : null;
      const uri = typeof payload?.uri === "string" && payload.uri.trim() ? payload.uri.trim() : undefined;
      const rawMediaType = typeof payload?.mediaType === "string" ? payload.mediaType : latestCand?.kind;
      const mediaType = rawMediaType === "video" || rawMediaType === "audio" || rawMediaType === "storyboard"
        ? rawMediaType
        : rawMediaType === "image" || rawMediaType === "storyboard-frame"
          ? "image"
          : undefined;
      return {
        stepId: step.stepId,
        status: step.status,
        attempt: step.attempt,
        ...(step.outcome ? { outcome: step.outcome } : {}),
        ...(uri && mediaType
          ? {
              mediaPreview: {
                mediaType,
                uri,
                ...(typeof payload?.summary === "string" ? { summary: payload.summary } : {}),
              },
            }
          : {}),
      };
    }) ?? [],
    [detail],
  );
  const runningSteps = detail?.run.steps.filter((step) => step.status === "running") ?? [];
  /** 需要作者处理的工序：受阻的全部、以及由作者把关的待确认工序（不把 approver="narrator" 误报为等作者）。 */
  const attentionSteps = detail
    ? detail.run.steps.filter((step) =>
        detail.run.status === "blocked"
          ? step.status === "failed"
          : step.status === "awaiting_approval" && step.approver !== "narrator",
      )
    : [];
  const candidateOf = (stepId: string) =>
    detail ? [...detail.candidates].reverse().find((candidate) => candidate.stepId === stepId && candidate.decision === "pending") : undefined;
  const rejectTargetOf = (stepId: string) => {
    const edge = runGraph?.edges.find((candidate) => candidate.kind === "reject" && candidate.source === stepId);
    return edge ? runGraph?.nodes.find((node) => node.id === edge.target)?.label ?? edge.target : undefined;
  };

  const act = async (fn: () => Promise<RunDetailView>, wakeAfter = false) => {
    setBusy(true);
    setActionError(null);
    try {
      const next = await fn();
      setDetail(next);
      setRejectNotes({});
      window.dispatchEvent(new CustomEvent("novelfork:workflow-run-updated", { detail: { bookId } }));
      if (wakeAfter && next.run.status === "running" && onSendToNarrator) {
        try {
          await onSendToNarrator(buildWorkflowKickoffMessage(next.run.recipeName, next.run.chapterNumber));
        } catch (err) {
          setActionError(`操作已生效，但自动唤醒叙述者失败：${err instanceof Error ? err.message : String(err)}。可在右侧对话提醒继续。`);
        }
      }
      return next;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "操作失败");
      // 版本冲突等情况下拉一次最新状态，让作者看到对方刚做的变化。
      void load();
      return null;
    } finally {
      setBusy(false);
    }
  };

  const handleStart = async () => {
    if (!selectedRecipe || !narratorId || !chapterValid) return;
    const started = await act(() => postJson<RunDetailView>(`${base}/workflow-runs`, {
      recipeId: selectedRecipe.id,
      chapterNumber,
      narratorId,
    }));

    if (started && onSendToNarrator) {
      try {
        await onSendToNarrator(buildWorkflowKickoffMessage(selectedRecipe.name, chapterNumber));
      } catch (err) {
        setActionError(`运行已启动，但给叙述者发开工提示失败：${err instanceof Error ? err.message : String(err)}。可在对话里手动提醒它。`);
      }
    }
  };

  /** 一键启用团队编排：走产品内置包安装 narrator-team（作者在本地就能装，不依赖外网）。 */
  const handleEnableTeamPlugin = async () => {
    setTeamPlugin((prev) => ({ ...prev, status: "installing" }));
    setActionError(null);
    setTeamNotice(null);
    try {
      const res = await fetch("/api/plugins/bundled/narrator-team/install", { method: "POST" });
      const body = (await res.json().catch(() => null)) as { summary?: string; status?: string } | null;
      setTeamPlugin((prev) => ({ ...prev, status: res.ok ? "active" : "inactive" }));
      if (!res.ok) {
        setActionError(`启用团队编排失败：${body?.summary ?? `HTTP ${res.status}`}`);
        return;
      }
      setTeamNotice("团队编排已启用，下一步组建工人团队。");
    } catch (err) {
      setTeamPlugin((prev) => ({ ...prev, status: "inactive" }));
      setActionError(`启用团队编排失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  /** 按当前方案幂等建/复用本书的工作流工人叙述者（narrator-team 编排的工人侧）。 */
  const handleEnsureTeam = async () => {
    if (!selectedRecipe) return;
    setBusy(true);
    setActionError(null);
    setTeamNotice(null);
    try {
      const res = await postJson<EnsureWorkflowTeamResponse>(`${base}/narrators/ensure-workflow-team`, {
        recipeId: selectedRecipe.id,
      });
      if (res.members.length === 0) {
        setTeamNotice(`方案「${res.recipeName}」没有委派工序，无需组建工人团队。`);
      } else {
        const created = res.members.filter((member) => member.created).length;
        const reused = res.members.length - created;
        setTeamNotice(
          `工人团队就绪：${res.members.map((member) => member.title).join("、")}（新建 ${created}，复用 ${reused}）。`,
        );
      }
    } catch (err) {
      setActionError(`组建工人团队失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  // ─── 画布：新建的方案先只在本地（第 0 版），保存后才写进作品目录 ─────────────

  const handleSaved = (saved: NovelWorkflowRecipe) => {
    setRecipes((current) => current.map((recipe) => (recipe.id === saved.id ? saved : recipe)));
  };

  const handleDeleted = (recipeId: string) => {
    setRecipes((current) => current.filter((recipe) => recipe.id !== recipeId));
    setActiveRecipeId("");
    setEditorDirty(false);
  };

  const handleCreate = (mode: "blank" | "copy") => {
    const taken = new Set(recipes.map((recipe) => recipe.id));
    const created = mode === "copy" && selectedRecipe
      ? copyRecipe(selectedRecipe, uniqueRecipeId(`${selectedRecipe.id}-draft`, taken), `${selectedRecipe.name}（副本）`)
      : blankRecipe(uniqueRecipeId("workflow", taken), "新工作流");
    setRecipes((current) => [...current, created]);
    setActiveRecipeId(created.id);
  };

  const runPath = detail ? `${base}/workflow-runs/${encodeURIComponent(detail.run.id)}` : "";
  const revision = detail?.run.revision ?? 0;

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto bg-background p-6 text-foreground" data-testid="workflow-run-monitor">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border bg-card p-4 shadow-sm">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <Workflow className="size-5 text-primary" />
            <h2 className="text-base font-semibold">创作工作流</h2>
          </div>
          <p className="text-xs text-muted-foreground">
            选好方案和章号后启动，需要你确认的工序会停下来等你。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select
            aria-label="生产方案"
            value={selectedRecipe?.id ?? ""}
            onChange={(e) => setActiveRecipeId(e.target.value)}
            disabled={isLoading || recipes.length === 0 || runIsActive || editorDirty}
            title={editorDirty ? "画布上有未保存的修改，先保存或放弃" : undefined}
            className="rounded-lg border bg-background px-3 py-1.5 text-xs font-medium outline-none focus:border-primary disabled:opacity-50"
          >
            {recipes.length === 0 ? (
              <option value="">{isLoading ? "正在读取配置…" : "无可用工作流"}</option>
            ) : (
              recipes.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name} ({stepNodes(r).filter((s) => s.enabled).length} 道工序){r.id === bookDefaultId ? " · 本书默认" : ""}{r.status === "draft" ? " · 草稿" : ""}{isUnsavedDraft(r) ? " · 未保存" : ""}
                </option>
              ))
            )}
          </select>
          <label className="flex items-center gap-1 text-muted-foreground">
            第
            <input
              aria-label="目标章号"
              type="number"
              min={1}
              value={chapterInput}
              onChange={(e) => setChapterInput(e.target.value)}
              disabled={runIsActive}
              className="w-16 rounded border bg-background px-2 py-1 text-xs text-foreground disabled:opacity-50"
            />
            章
          </label>
          <button
            type="button"
            onClick={() => void load()}
            disabled={isLoading || !bookId || editorDirty}
            title="刷新"
            className="rounded-lg border p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={`size-3.5 ${isLoading ? "animate-spin" : ""}`} />
          </button>
          {!hideEmbeddedEditor ? (
          <button
            type="button"
            onClick={() => void handleEnsureTeam()}
            disabled={busy || isLoading || !selectedRecipe || editorDirty || isUnsavedDraft(selectedRecipe)}
            title={
              editorDirty
                ? "画布上有未保存的修改，先保存或放弃再组建"
                : isUnsavedDraft(selectedRecipe)
                  ? "方案还没保存（第 0 版），先保存再组建团队"
                  : "为当前方案准备负责委派工序的工人"
            }
            className="flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
            data-testid="workflow-ensure-team"
          >
            <Users className="size-3.5" />
            组建工人团队
          </button>
          ) : null}
          <button
            type="button"
            onClick={() => void handleStart()}
            disabled={busy || isLoading || !canRunSelected || !narratorId || !chapterValid || runIsActive}
            title={selectedRecipe && !canRunSelected ? "草稿不能运行：在下方画布上确认结构并发布后再启动" : undefined}
            className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            <Play className="size-3.5 fill-current" />
            启动工作流
          </button>
        </div>
      </div>

      {!hideEmbeddedEditor && (teamPlugin.status === "inactive" || teamPlugin.status === "installing") ? (
        <div className="flex items-center gap-3 rounded-lg border border-info/60 bg-info/10 p-3 text-xs text-info" data-testid="workflow-team-plugin-banner">
          <Users className="size-4 shrink-0" />
          <span className="flex-1">
            团队编排还没启用：工作流仍能运行，但起草、对抗审查等委派工序不会派给工人。
          </span>
          {teamPlugin.status === "inactive" ? (
            <button
              type="button"
              onClick={() => void handleEnableTeamPlugin()}
              className="shrink-0 rounded-lg bg-info px-3 py-1.5 font-medium text-white hover:bg-info/85"
              data-testid="workflow-enable-team-plugin"
            >
              一键启用{teamPlugin.version ? `（内置 v${teamPlugin.version}）` : ""}
            </button>
          ) : (
            <span className="flex shrink-0 items-center gap-1.5">
              <Loader2 className="size-3.5 animate-spin" />
              正在启用…
            </span>
          )}
        </div>
      ) : null}

      {teamNotice ? (
        <div className="flex items-center gap-2 rounded-lg border border-success/60 bg-success/10 p-3 text-xs text-success" data-testid="workflow-team-notice">
          <CheckCircle2 className="size-4 shrink-0" />
          <span>{teamNotice}</span>
        </div>
      ) : null}

      {!narratorId ? (
        <div className="flex items-center gap-2 rounded-lg border border-warning/60 bg-warning/10 p-3 text-xs text-warning" data-testid="workflow-no-narrator">
          <AlertCircle className="size-4 shrink-0" />
          <span>本书还没有打开的对话，请先在写作页打开或新建一个对话再启动。</span>
        </div>
      ) : null}

      {loadError ? (
        <div role="alert" className="flex items-center justify-between rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive">
          <div className="flex items-center gap-2">
            <AlertCircle className="size-4 shrink-0" />
            <span>{loadError}</span>
          </div>
          <button type="button" onClick={() => void load()} className="rounded border border-destructive/30 px-2 py-1 text-xs font-medium hover:bg-destructive/10">
            重试
          </button>
        </div>
      ) : null}

      {actionError ? (
        <div role="alert" className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive" data-testid="workflow-action-error">
          <AlertCircle className="size-4 shrink-0" />
          <span>{actionError}</span>
        </div>
      ) : null}

      {detail && runIsActive ? (
        <section className="space-y-3 rounded-xl border bg-card p-4" data-testid="workflow-active-run">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-semibold">
              {detail.run.recipeName} · 第 {detail.run.chapterNumber} 章
              <span className="ml-2 rounded-full bg-primary/10 px-2 py-0.5 text-2xs font-medium text-primary" data-testid="workflow-run-status">
                {RUN_STATUS_LABEL[detail.run.status]}
              </span>
            </div>
            <div className="flex items-center gap-2">
              {runGraph ? (
                <button
                  type="button"
                  onClick={() => setShowRunGraph((value) => !value)}
                  className="flex items-center gap-1 rounded border px-2 py-1 text-xs text-muted-foreground hover:bg-muted"
                >
                  {showRunGraph ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
                  流程图
                </button>
              ) : null}
              <button
                type="button"
                disabled={busy}
                onClick={() => void act(() => postJson<RunDetailView>(`${runPath}/cancel`, { expectedRevision: revision }))}
                className="flex items-center gap-1 rounded border px-2 py-1 text-2xs text-muted-foreground hover:bg-muted disabled:opacity-50"
              >
                <Ban className="size-3" />
                取消运行
              </button>
            </div>
          </div>

          <ol className="space-y-1.5" data-testid="workflow-run-steps">
            {detail.run.steps.map((step) => (
              <li
                key={step.stepId}
                className={`flex items-center gap-2 rounded-md px-2 py-1 text-xs ${step.status === "running" || step.status === "awaiting_approval" || step.status === "failed" ? "bg-primary/5 font-medium" : ""}`}
              >
                <StepIcon status={step.status} />
                <span className={`flex-1 ${step.status === "bypassed" ? "text-muted-foreground" : ""}`}>{step.ordinal}. {step.label}</span>
                {step.outcome ? <span className="rounded bg-primary/10 px-1 text-2xs text-primary">结果：{step.outcome}</span> : null}
                {step.status === "bypassed" ? <span className="text-2xs text-muted-foreground">分支未走到</span> : null}
                {step.status === "skipped" ? <span className="text-2xs text-muted-foreground">已跳过</span> : null}
                {step.requiresApproval ? <ShieldCheck className="size-3.5 text-warning" aria-label="需要确认" /> : null}
                {step.attempt > 1 ? <span className="text-2xs text-muted-foreground">第 {step.attempt} 次</span> : null}
              </li>
            ))}
          </ol>

          {showRunGraph && runGraph ? (
            <div className="overflow-hidden rounded-lg border" data-testid="workflow-run-graph">
              <WorkflowCanvas recipe={runGraph} issues={[]} editable={false} runSteps={runSteps} className="h-[520px] w-full" />
            </div>
          ) : null}

          {detail.events && detail.events.length > 0 ? (
            <details className="rounded-lg border border-border/70 bg-muted/20 p-2.5 text-xs" open data-testid="workflow-run-events">
              <summary className="cursor-pointer select-none font-medium text-foreground">
                实时执行日志（{detail.events.length} 条）
              </summary>
              <ol className="mt-2 max-h-40 space-y-1 overflow-y-auto pr-1 font-mono text-2xs text-muted-foreground">
                {[...detail.events].reverse().slice(0, 20).map((evt) => (
                  <li key={evt.seq} className="flex items-start gap-2">
                    <span className="shrink-0 tabular-nums opacity-70">
                      {new Date(evt.at).toLocaleTimeString("zh-CN", { hour12: false })}
                    </span>
                    <span className="min-w-0 flex-1 text-foreground">{formatRunEventSummary(evt)}</span>
                  </li>
                ))}
              </ol>
            </details>
          ) : null}

          {detail.run.status === "running" && runningSteps.length > 0 ? (
            <div className="space-y-2 rounded-md border bg-muted/30 p-3 text-xs" data-testid="workflow-running-card">
              <div>
                叙述者正在执行
                {runningSteps.map((step) => `「${step.label}」${step.executorKind === "subagent" && step.agentId ? `（委派子代理 ${step.agentId}）` : ""}`).join("、")}
                {runningSteps.length > 1 ? `，${runningSteps.length} 道并行` : ""}。
              </div>
              {runningSteps.map((step) => (step.note ? <ExplanationBlock key={step.stepId} note={step.note} tone="warn" /> : null))}
              {onSendToNarrator ? (
                <button
                  type="button"
                  onClick={async () => {
                    setActionError(null);
                    try { await onSendToNarrator(buildWorkflowKickoffMessage(detail.run.recipeName, detail.run.chapterNumber)); }
                    catch (error) { setActionError(error instanceof Error ? error.message : "未能提醒叙述者继续，请重试。"); }
                  }}
                  className="rounded border px-2 py-1 text-xs text-muted-foreground hover:bg-muted"
                >
                  叙述者没动静？提醒它继续
                </button>
              ) : null}
            </div>
          ) : null}

          {attentionSteps.map((step) => (
            <div
              key={step.stepId}
              className={`space-y-2 rounded-md border p-3 ${step.status === "failed" ? "border-destructive/40" : "border-warning/60"}`}
              data-testid={step.status === "failed" ? "workflow-blocked-card" : "workflow-approval-card"}
            >
              {step.status === "failed" ? (
                <>
                  <div className="text-xs font-medium">「{step.label}」受阻</div>
                  {step.note ? <ExplanationBlock note={step.note} tone="error" /> : null}
                  {writesChapter(step) ? (
                    <>
                      <p className="text-xs text-muted-foreground" data-testid="workflow-blocked-no-skip">这道工序负责把正文写进书里，不能跳过：跳过的话运行会显示完成，正文却没进书。正文本身有问题（比如字数不够）就写明意见打回重写。</p>
                      <textarea
                        aria-label="打回重写正文的意见"
                        placeholder="写明正文哪里要改，比如还差多少字、哪段要补；意见会原样交给叙述者"
                        value={rejectNotes[step.stepId] ?? ""}
                        onChange={(e) => setRejectNotes((current) => ({ ...current, [step.stepId]: e.target.value }))}
                        className="min-h-16 w-full rounded border bg-background p-2 text-xs"
                      />
                    </>
                  ) : null}
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void act(() => postJson<RunDetailView>(`${runPath}/retry`, { expectedRevision: revision, stepId: step.stepId }), true)}
                      className="flex items-center gap-1 rounded bg-primary px-3 py-1 text-xs text-primary-foreground disabled:opacity-50"
                    >
                      <RotateCcw className="size-3.5" />
                      重试本工序
                    </button>
                    {writesChapter(step) ? (
                      <button
                        type="button"
                        disabled={busy || !(rejectNotes[step.stepId] ?? "").trim()}
                        onClick={() => void act(() => postJson<RunDetailView>(`${runPath}/steps/${encodeURIComponent(step.stepId)}/reject`, { expectedRevision: revision, note: rejectNotes[step.stepId] ?? "" }), true)}
                        className="flex items-center gap-1 rounded border px-3 py-1 text-xs hover:bg-muted disabled:opacity-50"
                      >
                        <RotateCcw className="size-3.5" />
                        打回重写正文
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void act(() => postJson<RunDetailView>(`${runPath}/skip`, { expectedRevision: revision, stepId: step.stepId }), true)}
                        className="flex items-center gap-1 rounded border px-3 py-1 text-xs hover:bg-muted disabled:opacity-50"
                      >
                        <SkipForward className="size-3.5" />
                        跳过
                      </button>
                    )}
                  </div>
                </>
              ) : (
                <ApprovalCard
                  step={step}
                  candidate={candidateOf(step.stepId) ?? (step.executorKind === "manual-gate" ? detail.candidates.at(-1) : undefined)}
                  rejectTarget={rejectTargetOf(step.stepId)}
                  rejectNote={rejectNotes[step.stepId] ?? ""}
                  onRejectNote={(note) => setRejectNotes((current) => ({ ...current, [step.stepId]: note }))}
                  busy={busy}
                  onApprove={(outcome) => void act(() => postJson<RunDetailView>(`${runPath}/steps/${encodeURIComponent(step.stepId)}/approve`, { expectedRevision: revision, ...(outcome ? { outcome } : {}) }), true)}
                  onReject={() => void act(() => postJson<RunDetailView>(`${runPath}/steps/${encodeURIComponent(step.stepId)}/reject`, { expectedRevision: revision, note: rejectNotes[step.stepId] ?? "" }), true)}
                />
              )}
            </div>
          ))}
        </section>
      ) : null}

      {!hideEmbeddedEditor && selectedRecipe && !runIsActive ? (
        <section className="space-y-2">
          <button
            type="button"
            onClick={() => setShowEditor((value) => !value)}
            className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground"
          >
            {showEditor ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
            工作流画布
            <span className="font-normal">· 编辑方案结构；叙述者起草的方案也在这里等你确认发布</span>
          </button>
          {showEditor ? (
            <WorkflowRecipeEditor
              key={selectedRecipe.id}
              recipe={selectedRecipe}
              apiBase={base}
              bookId={bookId}
              onSaved={handleSaved}
              onDeleted={handleDeleted}
              onCreate={handleCreate}
              onReload={() => void load()}
              onDirtyChange={setEditorDirty}
            />
          ) : null}
        </section>
      ) : null}

      {recent.length > 0 ? (
        <section className="space-y-1.5" data-testid="workflow-recent-runs">
          <div className="text-xs font-semibold text-muted-foreground">最近的运行</div>
          {recent.map((run) => (
            <div key={run.id} className="flex items-center justify-between rounded-lg border bg-card px-3 py-2 text-xs">
              <span>第 {run.chapterNumber} 章 · {run.recipeName}</span>
              <span className="text-muted-foreground">{RUN_STATUS_LABEL[run.status]}</span>
            </div>
          ))}
        </section>
      ) : hideEmbeddedEditor && !runIsActive ? (
        <section className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed bg-card/50 py-14 text-center">
          <Workflow className="size-8 text-muted-foreground/40" />
          <p className="text-sm font-medium text-foreground">当前没有运行中的工作流</p>
          <p className="max-w-sm text-xs text-muted-foreground">
            选好上方方案与章号后点击「启动工作流」，或直接在写作对话里让叙述者按流程开写；启动后这里会实时展示工序进度、产物审阅与执行日志。
          </p>
        </section>
      ) : null}
    </div>
  );
}
