/**
 * 统一工作流无限画布编辑器（P4）：
 * - 画布为王：点阵无限画布占满主区，右上角悬浮可折叠双页配置面板（本步 / 方案），底部可折叠版本账本抽屉。
 * - 唯一事实：内置出厂基线同样可直接拖改与保存（写时复制自动落 rev 1，不换 id 不跳页，随时可在版本抽屉回退到 v0）。
 * - 焦点稳定：仅按 recipe.id 切换状态，保存递增 revision 时绝不销毁重建编辑器或丢失当前选中/输入框焦点。
 * - 画布内闭环：工序里点击「编辑帮手 →」直接在右侧滑出 SubagentSideDrawer 编辑并保存帮手版本。
 * - 实时同步：无未保存改动时静默感知叙述者通过 workflow.manage 写入的新版本并刷新画布。
 * - AI 提议先审阅再生效：叙述者改已发布方案只生成提议；打开方案或收到刷新事件时拉取，
 *   作者无未保存修改时自动进入差异审阅（三色高亮 + 被删节点幽灵显示 + 逐项拒绝），
 *   有未保存修改时只提示，不覆盖；提议同时常驻在版本抽屉顶部。
 * - 视口按方案记在浏览器里；自动排版用分层布局，作者拖过的节点（pinned）保持原位。
 */

import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Bot,
  CopyPlus,
  FileCode2,
  FilePlus2,
  Flag,
  GitMerge,
  LayoutGrid,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Save,
  Sparkles,
  Trash2,
  Undo2,
  Upload,
} from "lucide-react";

import {
  applyWorkflowOps,
  checkWorkflowGraph,
  END_NODE_ID,
  LAYOUT_LANE_GAP,
  LAYOUT_RANK_GAP,
  nextEdges,
  WORKFLOW_NODE_WIDTH,
  type WorkflowGraphOp,
  type WorkflowGraphRecipe,
  type WorkflowNodePosition,
  type WorkflowNodeType,
  type WorkflowRecipeStatus,
} from "../../../engine/workflows/workflow-graph.js";
import { canvasViewportKey } from "../canvas-kit/viewport";
import { layeredLayout } from "../canvas-kit/layered-layout";
import { useWritingProgressRefresh } from "../use-writing-progress-refresh";
import { Button } from "@/components/ui/button";
import { WorkflowProposalReviewPanel } from "./WorkflowProposalReviewPanel";
import {
  isDrawioAuthorProposal,
  proposalHighlights,
  proposalReviewGraph,
  proposalReviewItems,
  type ProposalReviewItem,
  type WorkflowProposalResponse,
} from "./workflow-proposal-review";
import {
  addedId,
  addNodeOps,
  nextNodeId,
  placeNewNode,
  positionsOf,
  type CanvasSelection,
} from "./workflow-canvas-model";
import { LEGACY_AGENT_TEMPLATE, NOVEL_SUBAGENT_ROSTER } from "../../../engine/agents/roster.js";
import { WorkflowCanvas } from "./WorkflowCanvas";
import { WorkflowInspector, type SubagentOption } from "./WorkflowInspector";
const LazyWorkflowDrawioEditor = lazy(() => import("./WorkflowDrawioEditor").then((m) => ({ default: m.WorkflowDrawioEditor })));
import { useColorScheme } from "@/hooks/use-color-scheme";
import { WorkflowVersionDrawer } from "./WorkflowVersionDrawer";
import { SubagentSideDrawer } from "./SubagentSideDrawer";
import {
  AUTHORITATIVE_WRITABLE_NOVEL_TOOLS,
  fetchJsonSafe,
  mergeRuntimeSkillsResponses,
  parseRuntimeGlobalSubagentsResponse,
  parseRuntimeModelsResponse,
  type RuntimeModelOption,
  type RuntimeSkillOption,
} from "./runtime-workflow-catalog";
import type {
  SubagentLedgerClientView,
  WorkflowRecipeLedgerClientView,
} from "../../workflows/workflow-api";

interface Explanation {
  readonly what: string;
  readonly why: string;
  readonly action: string;
}

export interface WorkflowRecipeEditorProps {
  /** 当前生效方案；revision 为 0 且非内置表示未保存新方案。 */
  readonly recipe: WorkflowGraphRecipe;
  /** 可选版本账本视图（由列表接口或保存返回透传，支持底部版本抽屉）。 */
  readonly ledger?: WorkflowRecipeLedgerClientView | null;
  /** `/api/books/:bookId` */
  readonly apiBase: string;
  readonly onSaved: (saved: WorkflowGraphRecipe, ledger?: WorkflowRecipeLedgerClientView) => void;
  readonly onDeleted: (recipeId: string) => void;
  readonly onCreate: (mode: "blank" | "copy") => void;
  readonly onCopiedNewRecipe?: (recipe: WorkflowGraphRecipe, ledger: WorkflowRecipeLedgerClientView) => void;
  /** 保存冲突后重新从服务端读取。 */
  readonly onReload: () => void;
  readonly onDirtyChange?: (dirty: boolean) => void;
  /** 右上角悬浮配置面板初始是否展开（全屏画布建议 false 让画布完整露出，点节点自动弹开）。 */
  readonly defaultInspectorOpen?: boolean;
  /** 本书 id：用于视口记忆与监听叙述者工具完成后的刷新事件。 */
  readonly bookId?: string;
  /** 可选叙述者会话 id：传入时 draw.io 编辑模式自动同步 Runtime draw.io 会话。 */
  readonly narratorId?: string;
  /** 递增时（聊天结果卡「打开差异预览」）强制打开 AI 提议差异审阅；处理后调用 onOpenProposalHandled 让父组件归零。 */
  readonly openProposalSeq?: number;
  readonly onOpenProposalHandled?: () => void;
}

class RecipeRequestError extends Error {
  constructor(message: string, readonly code?: string, readonly explanation?: Explanation) {
    super(message);
  }
}

async function sendRecipeRequest<T>(url: string, init: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const body = (await res.json().catch(() => null)) as ({ error?: string; code?: string; explanation?: Explanation } & T) | null;
  if (!res.ok) throw new RecipeRequestError(body?.error ?? `请求失败：HTTP ${res.status}`, body?.code, body?.explanation);
  return body as T;
}

/** 选中节点时加在它后面；没选时加在流向终点的那道工序后面。 */
function defaultAnchor(recipe: WorkflowGraphRecipe): string | null {
  const intoEnd = recipe.edges.filter((edge) => edge.kind === "next" && edge.target === END_NODE_ID);
  return intoEnd.length === 1 ? intoEnd[0]!.source : null;
}

const SYNC_POLL_MS = 6000;

export function WorkflowRecipeEditor({
  recipe,
  ledger: externalLedger = null,
  apiBase,
  onSaved,
  onDeleted,
  onCreate,
  onCopiedNewRecipe,
  onReload,
  onDirtyChange,
  defaultInspectorOpen = true,
  bookId,
  narratorId,
  openProposalSeq = 0,
  onOpenProposalHandled,
}: WorkflowRecipeEditorProps) {
  const colorMode = useColorScheme();
  const isBuiltinRecipe = externalLedger?.isBuiltin ?? false;
  const isUnsavedNew = recipe.revision === 0 && !isBuiltinRecipe;

  const [working, setWorking] = useState(recipe);
  const [ledger, setLedger] = useState<WorkflowRecipeLedgerClientView | null>(externalLedger);
  const [dirty, setDirty] = useState(isUnsavedNew);
  const [selection, setSelection] = useState<CanvasSelection>(null);
  const [inspectorOpen, setInspectorOpen] = useState(defaultInspectorOpen);
  const [inspectorTab, setInspectorTab] = useState<"item" | "recipe">("recipe");
  const [previewState, setPreviewState] = useState<{ rev: number; recipe: WorkflowGraphRecipe } | null>(null);
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [drawioMode, setDrawioMode] = useState(false);
  const [drawioDirty, setDrawioDirty] = useState(false);
  const [drawioSnapshot, setDrawioSnapshot] = useState<{ recipe: WorkflowGraphRecipe; expectedRevision: number } | null>(null);

  const [problem, setProblem] = useState<Explanation | null>(null);
  const [saveError, setSaveError] = useState<{ message: string; explanation?: Explanation; conflict: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [customSubagents, setCustomSubagents] = useState<readonly SubagentOption[]>([]);
  const [runtimeModels, setRuntimeModels] = useState<readonly RuntimeModelOption[]>([]);
  const [availableSkills, setAvailableSkills] = useState<readonly RuntimeSkillOption[]>([]);
  const [fitViewKey, setFitViewKey] = useState(0);
  const [focusRequest, setFocusRequest] = useState<{ readonly id: string; readonly seq: number } | null>(null);

  // AI 提议差异审阅
  const [proposalData, setProposalData] = useState<WorkflowProposalResponse | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [rejectedIds, setRejectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<{ message: string; explanation?: Explanation; conflict: boolean } | null>(null);
  const autoOpenedProposalRef = useRef<string | null>(null);

  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const lastRecipeIdRef = useRef(recipe.id);

  // 同步外部账本视图
  useEffect(() => {
    setLedger(externalLedger);
  }, [externalLedger]);

  // 选中节点/连线时自动切到「本步」配置页并展开浮层；清空选中切回「方案」页。
  const handleSelect = useCallback((next: CanvasSelection) => {
    setSelection(next);
    if (next) {
      setInspectorTab("item");
      setInspectorOpen(true);
    } else {
      setInspectorTab("recipe");
    }
  }, []);

  const loadCatalogs = useCallback(async () => {
    const [bookSubagentsBody, globalSubagentsBody, modelsBody, writingSkillsBody, runtimeSkillsBody] = await Promise.all([
      fetchJsonSafe(`${apiBase}/subagents`),
      fetchJsonSafe("/api/custom-subagents"),
      fetchJsonSafe("/api/settings"),
      fetchJsonSafe("/api/writing-skills"),
      fetchJsonSafe(`${apiBase}/skills`),
    ]);

    const bookViews = Array.isArray((bookSubagentsBody as { views?: unknown } | null)?.views)
      ? ((bookSubagentsBody as { views: readonly SubagentLedgerClientView[] }).views)
      : [];
    const bookCustomRaw = Array.isArray((bookSubagentsBody as { custom?: unknown } | null)?.custom)
      ? ((bookSubagentsBody as { custom: readonly { id?: unknown; nameZh?: unknown; description?: unknown }[] }).custom)
      : [];

    const bookOptions: SubagentOption[] = [];
    const seen = new Set<string>();
    for (const view of bookViews) {
      if (!view?.id || !view.current?.nameZh || seen.has(view.id)) continue;
      seen.add(view.id);
      bookOptions.push({
        id: view.id,
        nameZh: view.customized ? `${view.current.nameZh} (v${view.head})` : view.current.nameZh,
        ...(view.current.description ? { description: view.current.description } : {}),
        isCustom: !view.isBuiltin,
        source: view.isBuiltin ? "builtin" : "book-custom",
      });
    }
    for (const item of bookCustomRaw) {
      if (typeof item?.id !== "string" || typeof item?.nameZh !== "string" || seen.has(item.id)) continue;
      seen.add(item.id);
      bookOptions.push({
        id: item.id,
        nameZh: item.nameZh,
        ...(typeof item.description === "string" ? { description: item.description } : {}),
        isCustom: true,
        source: "book-custom",
      });
    }

    const globalOptions: SubagentOption[] = parseRuntimeGlobalSubagentsResponse(globalSubagentsBody).map((item) => ({
      id: item.name,
      nameZh: item.name,
      ...(item.description ? { description: item.description } : {}),
      source: "runtime-global" as const,
    }));

    setCustomSubagents([...bookOptions, ...globalOptions]);
    setRuntimeModels(parseRuntimeModelsResponse(modelsBody));
    setAvailableSkills(mergeRuntimeSkillsResponses(runtimeSkillsBody, writingSkillsBody));
  }, [apiBase]);

  useEffect(() => {
    let cancelled = false;
    void loadCatalogs().catch(() => {
      if (!cancelled) {
        // 目录加载容错，不影响主编辑
      }
    });
    return () => { cancelled = true; };
  }, [loadCatalogs]);

  // 仅当切换方案或无未保存改动时同步外部 recipe；保存成功递增 revision 不清空 selection / 不失焦。
  useEffect(() => {
    const idChanged = lastRecipeIdRef.current !== recipe.id;
    lastRecipeIdRef.current = recipe.id;
    if (idChanged) {
      setWorking(recipe);
      setDirty(recipe.revision === 0 && !(externalLedger?.isBuiltin ?? false));
      setSelection(null);
      setInspectorTab("recipe");
      setPreviewState(null);
      setProblem(null);
      setSaveError(null);
      setSyncNotice(null);
      setDrawioMode(false);
      setDrawioDirty(false);
      setDrawioSnapshot(null);
      setProposalData(null);
      setReviewing(false);
      setRejectedIds(new Set());
      setReviewError(null);
      autoOpenedProposalRef.current = null;
      setFitViewKey((k) => k + 1);
      return;
    }
    if (dirtyRef.current && recipe.revision !== 0) return;
    setWorking(recipe);
    setDirty(recipe.revision === 0 && !(externalLedger?.isBuiltin ?? false));
  }, [recipe, externalLedger?.isBuiltin]);

  useEffect(() => onDirtyChange?.(dirty || drawioDirty), [dirty, drawioDirty, onDirtyChange]);

  // AI 提议：打开方案、收到叙述者工具刷新事件、轮询与窗口聚焦时拉取。
  const loadProposal = useCallback(async () => {
    if (isUnsavedNew) return;
    const body = await fetchJsonSafe(`${apiBase}/workflow-recipes/${encodeURIComponent(recipe.id)}/proposal`);
    if (!body || typeof body !== "object" || !("proposal" in body)) return;
    const data = body as WorkflowProposalResponse;
    setProposalData(data.proposal ? data : null);
  }, [apiBase, recipe.id, isUnsavedNew]);

  useEffect(() => {
    void loadProposal();
  }, [loadProposal]);

  useWritingProgressRefresh(bookId, () => void loadProposal(), { scopes: ["workflow"], debounceMs: 150 });

  const proposal = proposalData?.proposal ?? null;
  const proposalId = proposal?.proposalId ?? null;

  // 新提议到达：作者没有未保存修改且不在 draw.io 模式时自动进入差异审阅；否则只提示，不覆盖。
  useEffect(() => {
    if (!proposalId) {
      setReviewing(false);
      setRejectedIds(new Set());
      return;
    }
    if (autoOpenedProposalRef.current === proposalId) return;
    if (dirtyRef.current || drawioMode) return;
    autoOpenedProposalRef.current = proposalId;
    setRejectedIds(new Set());
    setReviewError(null);
    setPreviewState(null);
    setReviewing(true);
  }, [proposalId, dirty, drawioMode]);

  // 聊天结果卡「打开差异预览」：强制打开（作者先前点过「稍后再审」也重新打开）。
  useEffect(() => {
    if (openProposalSeq <= 0) return;
    onOpenProposalHandled?.();
    void loadProposal();
    if (dirtyRef.current) return;
    setPreviewState(null);
    setReviewing(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只响应请求序号
  }, [openProposalSeq]);

  // 画布实时同步（P3/P4）：无本地未保存修改且已持久化时，后台静默感知叙述者通过 workflow.manage 写入的新版本。
  const currentRevisionRef = useRef(ledger?.ledgerRevision ?? recipe.revision);
  currentRevisionRef.current = ledger?.ledgerRevision ?? recipe.revision;
  useEffect(() => {
    if (isUnsavedNew) return;
    let active = true;
    let lastPollAt = 0;
    const poll = async (force = false) => {
      if (!active) return;
      if (!force && document.visibilityState !== "visible") return;
      const now = Date.now();
      if (!force && now - lastPollAt < 3000) return;
      lastPollAt = now;
      void loadProposal();
      if (dirtyRef.current || previewState !== null || drawioMode) return;
      const body = await fetchJsonSafe(`${apiBase}/workflow-recipes/${encodeURIComponent(recipe.id)}/versions`);
      if (!active || !body || typeof body !== "object") return;
      const nextLedger = (body as { ledger?: WorkflowRecipeLedgerClientView }).ledger;
      if (!nextLedger || nextLedger.ledgerRevision <= currentRevisionRef.current) return;
      setLedger(nextLedger);
      setWorking(nextLedger.current);
      setSyncNotice(`已同步最新版本 v${nextLedger.head}（修订 ${nextLedger.ledgerRevision}）`);
      onSaved(nextLedger.current, nextLedger);
    };
    const timer = setInterval(() => void poll(false), SYNC_POLL_MS);
    const onFocus = () => void poll(false);
    window.addEventListener("focus", onFocus);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [apiBase, recipe.id, isUnsavedNew, previewState, drawioMode, onSaved, loadProposal]);

  const inReview = reviewing && proposal !== null && proposalData !== null && previewState === null;
  const reviewGraph = useMemo(
    () => (inReview && proposalData && proposal ? proposalReviewGraph(proposalData.base, proposal) : null),
    [inReview, proposalData, proposal],
  );
  const reviewHighlights = useMemo(() => (inReview && proposal ? proposalHighlights(proposal.changes) : undefined), [inReview, proposal]);
  const reviewItems = useMemo(
    () => (proposalData && proposal ? proposalReviewItems(proposalData.base, proposal) : []),
    [proposalData, proposal],
  );

  const activeRecipe = reviewGraph?.recipe ?? previewState?.recipe ?? working;
  const editable = previewState === null && !inReview && !drawioMode;
  // 差异审阅时幽灵节点不参与结构检查：只看提议后的图。
  const issues = useMemo(() => checkWorkflowGraph(inReview && proposal ? proposal.proposed : activeRecipe), [activeRecipe, inReview, proposal]);

  // 执行者 id → 画布节点上的可读中文名（同时覆盖历史别名如 writer / novel-continuity-auditor）。
  const canvasAgentLabels = useMemo(() => {
    const map = new Map<string, string>(NOVEL_SUBAGENT_ROSTER.map((item) => [item.id, item.nameZh]));
    for (const option of customSubagents) map.set(option.id, option.nameZh);
    for (const [legacyId, canonicalId] of Object.entries(LEGACY_AGENT_TEMPLATE)) {
      const label = map.get(canonicalId);
      if (label) map.set(legacyId, label);
    }
    return map;
  }, [customSubagents]);

  const workingRef = useRef(working);
  workingRef.current = working;

  const commit = useCallback((next: WorkflowGraphRecipe) => {
    workingRef.current = next;
    setWorking(next);
    setDirty(true);
    setSyncNotice(null);
  }, []);

  const applyOps = useCallback((ops: WorkflowGraphOp[]) => {
    if (!editable) return;
    const current = workingRef.current;
    const result = applyWorkflowOps(current, ops);
    if (!result.ok) {
      setProblem(result.explanation);
      return;
    }
    setProblem(null);
    commit(result.recipe);
    setSelection((selected) => {
      if (selected?.kind !== "edge" || result.recipe.edges.some((edge) => edge.id === selected.id)) return selected;
      const id = addedId(current, result.recipe, "edge");
      return id ? { kind: "edge", id } : null;
    });
  }, [commit, editable]);

  const moveNode = useCallback((id: string, position: WorkflowNodePosition) => {
    if (!editable) return;
    const current = workingRef.current;
    const positions = positionsOf(current);
    const previous = positions[id];
    if (previous && previous.x === position.x && previous.y === position.y) return;
    // 作者拖过的节点记为 pinned：自动排版不再移动它。
    const pinned = [...new Set([...(current.layout?.pinned ?? []), id])];
    commit({ ...current, layout: { positions: { ...positions, [id]: position }, pinned } });
  }, [commit, editable]);

  const addNode = (type: Exclude<WorkflowNodeType, "start">) => {
    if (!editable) return;
    const anchor = selection?.kind === "node" ? selection.id : type === "end" ? null : defaultAnchor(working);
    const id = nextNodeId(working, type);
    const result = applyWorkflowOps(working, addNodeOps(working, type, id, anchor));
    if (!result.ok) {
      setProblem(result.explanation);
      return;
    }
    const pinned = result.recipe.layout?.pinned;
    commit({ ...result.recipe, layout: { positions: placeNewNode(working, result.recipe, id, anchor), ...(pinned?.length ? { pinned } : {}) } });
    setProblem(null);
    handleSelect({ kind: "node", id });
    // 不重新适配全图（保留作者的视口），只把视口移到新节点。
    setFocusRequest((prev) => ({ id, seq: (prev?.seq ?? 0) + 1 }));
  };

  /** 自动排版：分层布局，作者拖过的（pinned）节点保持原位。 */
  const autoLayout = () => {
    if (!editable) return;
    const pinnedIds = new Set(working.layout?.pinned ?? []);
    const current = positionsOf(working);
    const result = layeredLayout(
      working.nodes.map((node) => ({
        id: node.id,
        width: WORKFLOW_NODE_WIDTH[node.type],
        height: 72,
        pinned: pinnedIds.has(node.id),
        ...(current[node.id] ? { position: current[node.id] } : {}),
      })),
      nextEdges(working).map((edge) => ({ source: edge.source, target: edge.target })),
      { rankGap: LAYOUT_RANK_GAP, laneGap: LAYOUT_LANE_GAP, defaultHeight: 72 },
    );
    const pinned = [...pinnedIds].filter((id) => id in result.positions);
    commit({ ...working, layout: { positions: result.positions, ...(pinned.length > 0 ? { pinned } : {}) } });
    setFitViewKey((key) => key + 1);
  };

  /** 解除全部固定：下一次自动排版重排所有节点。 */
  const unpinAll = () => {
    if (!editable || !working.layout?.pinned?.length) return;
    commit({ ...working, layout: { positions: working.layout.positions } });
  };

  const expectedRevision = ledger?.ledgerRevision ?? recipe.revision;

  const save = async (status: WorkflowRecipeStatus) => {
    setBusy(true);
    setSaveError(null);
    try {
      const body = await sendRecipeRequest<{ recipe: WorkflowGraphRecipe; ledger?: WorkflowRecipeLedgerClientView }>(
        `${apiBase}/workflow-recipes/${encodeURIComponent(working.id)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            recipe: { ...working, status },
            expectedRevision,
            note: status === "published" ? "画布保存并发布" : "画布保存草稿",
          }),
        },
      );
      setDirty(false);
      dirtyRef.current = false;
      if (body.ledger) setLedger(body.ledger);
      setWorking(body.recipe);
      onSaved(body.recipe, body.ledger);
    } catch (error) {
      const explanation = error instanceof RecipeRequestError ? error.explanation : undefined;
      setSaveError({
        message: error instanceof Error ? error.message : "保存失败",
        ...(explanation ? { explanation } : {}),
        conflict: error instanceof RecipeRequestError && error.code === "revision-conflict",
      });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setConfirmDelete(false);
    if (isUnsavedNew) {
      onDeleted(recipe.id);
      return;
    }
    setBusy(true);
    setSaveError(null);
    try {
      await sendRecipeRequest(`${apiBase}/workflow-recipes/${encodeURIComponent(recipe.id)}?expectedRevision=${expectedRevision}`, { method: "DELETE" });
      onDeleted(recipe.id);
    } catch (error) {
      const explanation = error instanceof RecipeRequestError ? error.explanation : undefined;
      setSaveError({
        message: error instanceof Error ? error.message : "删除失败",
        ...(explanation ? { explanation } : {}),
        conflict: error instanceof RecipeRequestError && error.code === "revision-conflict",
      });
    } finally {
      setBusy(false);
    }
  };

  const discard = () => {
    if (isUnsavedNew) {
      onDeleted(recipe.id);
      return;
    }
    setWorking(recipe);
    setDirty(false);
    setSelection(null);
    setProblem(null);
    setSaveError(null);
  };

  const handleLedgerMutated = (nextRecipe: WorkflowGraphRecipe, nextLedger: WorkflowRecipeLedgerClientView) => {
    setLedger(nextLedger);
    setWorking(nextRecipe);
    setDirty(false);
    dirtyRef.current = false;
    onSaved(nextRecipe, nextLedger);
  };

  const handleSubagentSaved = (_savedView: SubagentLedgerClientView) => {
    void loadCatalogs();
  };

  const proposalUrl = `${apiBase}/workflow-recipes/${encodeURIComponent(recipe.id)}/proposal`;

  const toggleReject = (id: string) => {
    setRejectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const focusProposalItem = (item: ProposalReviewItem) => {
    if (item.target === "meta") return;
    const kind = item.target === "node" ? "node" : "edge";
    setSelection({ kind, id: item.id });
    if (kind === "node") setFocusRequest((prev) => ({ id: item.id, seq: (prev?.seq ?? 0) + 1 }));
  };

  const reviewFailure = (error: unknown, fallback: string) => {
    const explanation = error instanceof RecipeRequestError ? error.explanation : undefined;
    const code = error instanceof RecipeRequestError ? error.code : undefined;
    setReviewError({
      message: error instanceof Error ? error.message : fallback,
      ...(explanation ? { explanation } : {}),
      conflict: code === "revision-conflict" || code === "proposal-changed" || code === "proposal-not-found",
    });
  };

  const acceptProposal = async () => {
    if (!proposal || !proposalData) return;
    setReviewBusy(true);
    setReviewError(null);
    try {
      const body = await sendRecipeRequest<{ recipe: WorkflowGraphRecipe; ledger: WorkflowRecipeLedgerClientView; rev: number; unchanged: boolean }>(
        `${proposalUrl}/accept`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ proposalId: proposal.proposalId, expectedRevision: proposalData.ledgerRevision, rejectedIds: [...rejectedIds] }),
        },
      );
      setProposalData(null);
      setReviewing(false);
      setRejectedIds(new Set());
      setSelection(null);
      setLedger(body.ledger);
      setWorking(body.recipe);
      setDirty(false);
      dirtyRef.current = false;
      const label = isDrawioAuthorProposal(proposal) ? "draw.io 提议" : "AI 提议";
      setSyncNotice(body.unchanged ? "已拒绝全部改动，方案未变" : `已接受 ${label}，生效版本 v${body.rev}`);
      onSaved(body.recipe, body.ledger);
    } catch (error) {
      reviewFailure(error, "接受提议失败");
    } finally {
      setReviewBusy(false);
    }
  };

  const rejectAllProposal = async () => {
    if (!proposal) return;
    setReviewBusy(true);
    setReviewError(null);
    try {
      await sendRecipeRequest(`${proposalUrl}?proposalId=${encodeURIComponent(proposal.proposalId)}`, { method: "DELETE" });
      setProposalData(null);
      setReviewing(false);
      setRejectedIds(new Set());
      setSelection(null);
      const label = isDrawioAuthorProposal(proposal) ? "draw.io 提议" : "AI 提议";
      setSyncNotice(`已拒绝 ${label}，方案未变`);
    } catch (error) {
      reviewFailure(error, "拒绝提议失败");
    } finally {
      setReviewBusy(false);
    }
  };

  const reloadProposal = () => {
    setReviewError(null);
    setRejectedIds(new Set());
    autoOpenedProposalRef.current = null;
    void loadProposal();
    onReload();
  };

  const openProposalReview = () => {
    if (!proposal || dirty) return;
    setPreviewState(null);
    setReviewError(null);
    setReviewing(true);
  };

  const toggleDrawioMode = () => {
    if (drawioMode) {
      if (drawioDirty) {
        setSyncNotice("draw.io 中有未转回的修改，请使用编辑器内「返回节点画布」确认或先点击「转回工作流」。");
        return;
      }
      setDrawioMode(false);
      setDrawioSnapshot(null);
      return;
    }
    setDrawioSnapshot({ recipe: working, expectedRevision });
    setDrawioDirty(false);
    setDrawioMode(true);
  };

  const isDraft = activeRecipe.status === "draft";
  const publishable = issues.length === 0;
  const inDrawio = drawioMode && drawioSnapshot !== null;

  // 双页配置：在「方案」页强制不传 selection，避免被迫切走画布高亮。
  const effectiveSelection = inspectorTab === "recipe" ? null : selection;

  return (
    <section className="flex h-full min-h-[540px] flex-col bg-card" data-testid="workflow-recipe-editor">
      {/* 单行紧凑方案状态条：draw.io 模式下隐藏，避免双层废按钮条挤压画布 */}
      {!inDrawio ? (
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 overflow-x-auto border-b border-[var(--nf-hairline)] bg-card px-3.5">
        <div className="flex min-w-0 shrink items-center gap-1.5 overflow-hidden text-xs">
          <span className="min-w-0 truncate font-semibold">{activeRecipe.name}</span>
          <span
            className={`shrink-0 rounded-full px-1.5 py-0.5 text-2xs font-medium ${isDraft ? "bg-warning/10 text-warning" : "bg-success/10 text-success"}`}
            data-testid="workflow-recipe-status"
          >
            {isDraft ? "草稿" : "已发布"}
          </span>
          {ledger ? (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground tabular-nums">
              {ledger.head === 0 ? "出厂" : `v${ledger.head}`}
            </span>
          ) : recipe.revision > 0 ? (
            <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">v{recipe.revision}</span>
          ) : (
            <span className="shrink-0 text-2xs text-muted-foreground">未保存</span>
          )}
          {activeRecipe.createdBy === "narrator" ? (
            <span className="inline-flex shrink-0 items-center gap-0.5 text-2xs text-muted-foreground" title="叙述者起草">
              <Bot className="size-3" />
              叙述者起草
            </span>
          ) : null}
          {dirty ? <span className="shrink-0 text-2xs font-medium text-warning" data-testid="workflow-recipe-dirty">未保存</span> : null}
          {syncNotice ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-2xs text-primary" data-testid="workflow-sync-notice">
              <Sparkles className="size-3" />
              {syncNotice}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="h-7 shrink-0 whitespace-nowrap px-2"
            onClick={toggleDrawioMode}
            disabled={busy || inReview || previewState !== null}
            data-testid="toggle-workflow-drawio"
            aria-label="draw.io 编辑"
            title={inReview ? "请先完成差异审阅" : previewState !== null ? "历史版本预览中不可切换 draw.io 编辑" : "切换到嵌入式 draw.io 视图编辑当前工作流"}
          >
            <FileCode2 className="size-3.5 shrink-0" />
            <span className="hidden 2xl:inline">draw.io</span>
          </Button>
          <Button
            type="button"
            size="xs"
            variant={inspectorOpen ? "secondary" : "ghost"}
            className="h-7 shrink-0 whitespace-nowrap px-2"
            onClick={() => setInspectorOpen((v) => !v)}
            data-testid="toggle-workflow-inspector"
            aria-label={inspectorOpen ? "收起设置" : "方案设置"}
          >
            {inspectorOpen ? <PanelRightClose className="size-3.5 shrink-0" /> : <PanelRightOpen className="size-3.5 shrink-0" />}
            <span className="hidden 2xl:inline">{inspectorOpen ? "收起设置" : "方案设置"}</span>
          </Button>
          <Button type="button" size="xs" variant="ghost" className="h-7 shrink-0 whitespace-nowrap px-1.5" onClick={() => onCreate("copy")} disabled={busy || dirty} aria-label="复制为新方案" title={dirty ? "先保存或放弃当前修改" : "复制为新方案"}>
            <CopyPlus className="size-3.5 shrink-0" />
          </Button>
          <Button type="button" size="xs" variant="ghost" className="h-7 shrink-0 whitespace-nowrap px-1.5" onClick={() => onCreate("blank")} disabled={busy || dirty} aria-label="新建空白" title={dirty ? "先保存或放弃当前修改" : "新建空白方案"}>
            <FilePlus2 className="size-3.5 shrink-0" />
          </Button>
          {dirty ? (
            <Button type="button" size="xs" variant="ghost" className="h-7 whitespace-nowrap" onClick={discard} disabled={busy}>
              <Undo2 className="size-3" />
              放弃
            </Button>
          ) : null}
          {!isBuiltinRecipe ? (
            confirmDelete ? (
              <>
                <Button type="button" size="xs" variant="outline" className="h-7 whitespace-nowrap border-destructive/50 text-destructive hover:bg-destructive/10" onClick={() => void remove()} disabled={busy}>
                  确认删除
                </Button>
                <Button type="button" size="xs" variant="ghost" className="h-7 whitespace-nowrap" onClick={() => setConfirmDelete(false)}>
                  取消
                </Button>
              </>
            ) : (
              <Button type="button" size="xs" variant="ghost" className="h-7 whitespace-nowrap text-destructive hover:bg-destructive/10" onClick={() => setConfirmDelete(true)} disabled={busy}>
                <Trash2 className="size-3" />
                删除方案
              </Button>
            )
          ) : null}
          {inReview ? null : isDraft ? (
            <>
              <Button type="button" size="xs" variant="outline" className="h-7 whitespace-nowrap" onClick={() => void save("draft")} disabled={busy || !dirty || !editable}>
                <Save className="size-3" />
                保存草稿
              </Button>
              <Button
                type="button"
                size="xs"
                variant="default"
                className="h-7 whitespace-nowrap"
                onClick={() => void save("published")}
                disabled={busy || !publishable || !editable}
                title={publishable ? "发布后可直接启动运行" : "还有结构问题，修好后才能发布"}
              >
                <Upload className="size-3" />
                发布
              </Button>
            </>
          ) : (
            <>
              <Button type="button" size="xs" variant="ghost" className="h-7 whitespace-nowrap" onClick={() => void save("draft")} disabled={busy || !editable}>
                转草稿
              </Button>
              <Button
                type="button"
                size="xs"
                variant="default"
                className="h-7 whitespace-nowrap"
                onClick={() => void save("published")}
                disabled={busy || !dirty || !publishable || !editable}
                title={publishable ? undefined : "已发布的方案必须结构完整；有问题可以先转为草稿再改"}
              >
                <Save className="size-3" />
                保存
              </Button>
            </>
          )}
        </div>
      </div>
      ) : null}

      {problem ? (
        <div role="alert" className="shrink-0 space-y-0.5 rounded-md border border-warning/60 bg-warning/10 p-2 text-xs text-warning" data-testid="workflow-op-problem">
          <div className="font-medium">{problem.what}</div>
          <div>原因：{problem.why}</div>
          <div>建议：{problem.action}</div>
        </div>
      ) : null}

      {saveError ? (
        <div role="alert" className="shrink-0 space-y-0.5 rounded-md border border-destructive/40 bg-destructive/5 p-2 text-xs text-destructive" data-testid="workflow-save-error">
          <div className="flex items-center gap-1 font-medium">
            <AlertCircle className="size-3" />
            {saveError.explanation?.what ?? saveError.message}
          </div>
          {saveError.explanation ? (
            <>
              <div>原因：{saveError.explanation.why}</div>
              <div>建议：{saveError.explanation.action}</div>
            </>
          ) : null}
          {saveError.conflict ? (
            <button
              type="button"
              className="mt-1 rounded border border-destructive/40 px-2 py-0.5 hover:bg-destructive/10"
              onClick={() => {
                setDirty(false);
                dirtyRef.current = false;
                setSaveError(null);
                onReload();
              }}
            >
              放弃我的修改并重新载入
            </button>
          ) : null}
        </div>
      ) : null}

      {proposal && !inReview && dirty ? (
        <div role="status" className="shrink-0 rounded-md border border-primary/30 bg-primary/5 p-2 text-xs text-foreground" data-testid="workflow-proposal-waiting">
          <span className="font-medium">叙述者提交了一份修改提议。</span>
          你有未保存的修改，先保存或放弃，再在版本抽屉里打开差异审阅；提议不会覆盖你的修改。
        </div>
      ) : null}

      {/* 主无限画布（或嵌入式 draw.io 视图）+ 右上角悬浮双页配置抽屉 */}
      {drawioMode && drawioSnapshot ? (
        <div className="min-h-[420px] flex-1 overflow-hidden">
          <Suspense fallback={<div role="status" className="flex h-full items-center justify-center text-xs text-muted-foreground">正在载入 draw.io 编辑器…</div>}>
          <LazyWorkflowDrawioEditor
            recipe={drawioSnapshot.recipe}
            apiBase={apiBase}
            expectedRevision={drawioSnapshot.expectedRevision}
            isUnsavedNew={isUnsavedNew}
            {...(narratorId ? { narratorId } : {})}
            dark={colorMode === "dark"}
            onDirtyChange={setDrawioDirty}
            onReload={onReload}
            onBackToCanvas={() => {
              setDrawioMode(false);
              setDrawioDirty(false);
              setDrawioSnapshot(null);
            }}
            onApplied={(saved, nextLedger, outcome) => {
              setDrawioMode(false);
              setDrawioDirty(false);
              setDrawioSnapshot(null);
              setLedger(nextLedger);
              setWorking(saved);
              setDirty(false);
              dirtyRef.current = false;
              setSyncNotice(outcome === "unchanged" ? "draw.io 图与当前工作流无差异" : `已从 draw.io 同步并保存为 v${nextLedger.head}`);
              onSaved(saved, nextLedger);
            }}
            onApplyLocal={(nextRecipe, suggestions) => {
              setDrawioMode(false);
              setDrawioDirty(false);
              setDrawioSnapshot(null);
              commit(nextRecipe);
              if (suggestions.length > 0) {
                setSyncNotice(`已从 draw.io 转回，含 ${suggestions.length} 处自由图形建议，请在节点画布核对并连线`);
              } else {
                setSyncNotice("已从 draw.io 转回当前未保存草稿");
              }
            }}
            onProposalCreated={({ proposal: createdProposal, note }) => {
              const snapshotRev = drawioSnapshot.expectedRevision;
              const snapshotBase = drawioSnapshot.recipe;
              setDrawioMode(false);
              setDrawioDirty(false);
              setDrawioSnapshot(null);
              setPreviewState(null);
              if (createdProposal) {
                setProposalData({
                  ledgerRevision: snapshotRev,
                  base: ledger?.current ?? snapshotBase,
                  proposal: createdProposal,
                });
                autoOpenedProposalRef.current = createdProposal.proposalId;
              } else {
                autoOpenedProposalRef.current = null;
                void loadProposal();
              }
              if (dirtyRef.current) {
                setSyncNotice(note ?? "draw.io 改动已生成修改提议；已保留你本地未保存的修改，请先处理后再审阅提议。");
              } else {
                setSyncNotice(note ?? "draw.io 改动已生成修改提议，请在差异审阅面板核对");
                setReviewing(true);
              }
            }}
          />
          </Suspense>
        </div>
      ) : (
      <div className="relative min-h-[420px] flex-1 overflow-hidden bg-[var(--nf-paper,var(--background))]">
        <WorkflowCanvas
          fitViewKey={fitViewKey}
          focusRequest={focusRequest}
          recipe={activeRecipe}
          issues={issues}
          editable={editable}
          agentLabels={canvasAgentLabels}
          selection={selection}
          onSelect={handleSelect}
          onOps={applyOps}
          onMoveNode={moveNode}
          {...(bookId ? { viewportKey: canvasViewportKey(bookId, "workflow", recipe.id) } : {})}
          {...(reviewHighlights ? { highlights: reviewHighlights } : {})}
          selectionEndpoint={isUnsavedNew ? null : `${apiBase}/workflow-recipes/${encodeURIComponent(recipe.id)}/selection`}
          className="h-full min-h-[420px]"
        />

        {/* 画布底部居中悬浮胶囊工具坞：用外层 flex 居中避免动画 transform 覆盖 -translate-x-1/2 */}
        <div className="pointer-events-none absolute inset-x-0 bottom-5 z-10 flex justify-center px-11">
          <div
            role="toolbar"
            aria-label="画布节点工具"
            className="nf-float-pill nf-pop-enter pointer-events-auto flex max-w-full items-center gap-0.5 overflow-x-auto rounded-xl px-1.5 py-1"
            data-testid="workflow-floating-toolbar"
          >
            <Button type="button" size="xs" variant="ghost" className="h-6 shrink-0 whitespace-nowrap px-1.5 text-2xs" onClick={() => addNode("step")} disabled={!editable}>
              <Plus className="size-3 shrink-0" />
              工序
            </Button>
            <Button type="button" size="xs" variant="ghost" className="h-6 shrink-0 whitespace-nowrap px-1.5 text-2xs" onClick={() => addNode("runner")} disabled={!editable}>
              <Plus className="size-3 shrink-0" />
              执行器
            </Button>
            <Button type="button" size="xs" variant="ghost" className="h-6 shrink-0 whitespace-nowrap px-1.5 text-2xs" onClick={() => addNode("gate")} disabled={!editable}>
              <Plus className="size-3 shrink-0" />
              门禁
            </Button>
            <Button type="button" size="xs" variant="ghost" className="h-6 shrink-0 whitespace-nowrap px-1.5 text-2xs" onClick={() => addNode("join")} disabled={!editable}>
              <GitMerge className="size-3 shrink-0" />
              汇合
            </Button>
            <Button type="button" size="xs" variant="ghost" className="h-6 shrink-0 whitespace-nowrap px-1.5 text-2xs" onClick={() => addNode("end")} disabled={!editable}>
              <Flag className="size-3 shrink-0" />
              终点
            </Button>
            <span className="mx-0.5 h-3.5 w-px shrink-0 bg-border/80" aria-hidden />
            <Button type="button" size="xs" variant="ghost" className="h-6 shrink-0 whitespace-nowrap px-1.5 text-2xs" onClick={autoLayout} disabled={!editable} title="自动整理节点布局（拖动过的节点保持原位）">
              <LayoutGrid className="size-3 shrink-0" />
              排版
            </Button>
            {editable && (working.layout?.pinned?.length ?? 0) > 0 ? (
              <Button type="button" size="xs" variant="ghost" className="h-6 shrink-0 whitespace-nowrap px-1.5 text-2xs" onClick={unpinAll} title="解除拖动固定，下次排版重排全部节点" data-testid="workflow-unpin-all">
                解除固定
              </Button>
            ) : null}
          </div>
        </div>

        {inReview && proposal ? (
          <WorkflowProposalReviewPanel
            proposal={proposal}
            items={reviewItems}
            rejectedIds={rejectedIds}
            busy={reviewBusy}
            error={reviewError}
            onToggleReject={toggleReject}
            onFocusItem={focusProposalItem}
            onAccept={() => void acceptProposal()}
            onRejectAll={() => void rejectAllProposal()}
            onClose={() => setReviewing(false)}
            onReload={reloadProposal}
          />
        ) : null}

        {inspectorOpen ? (
          <aside
            className="absolute top-3 right-3 bottom-3 z-20 flex w-[min(300px,calc(100%-1.5rem))] flex-col overflow-hidden rounded-xl border border-[var(--nf-hairline)] bg-card/95 shadow-overlay backdrop-blur-md"
            data-testid="workflow-floating-inspector"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-[var(--nf-hairline)] px-3 py-2">
              <div className="inline-flex rounded-lg bg-muted/60 p-0.5 text-2xs" role="tablist" aria-label="配置面板页签">
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === "item"}
                  disabled={!selection}
                  onClick={() => setInspectorTab("item")}
                  className={`rounded-md px-2.5 py-0.5 font-medium transition-colors disabled:opacity-40 ${
                    inspectorTab === "item" ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  本步配置
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === "recipe"}
                  onClick={() => setInspectorTab("recipe")}
                  className={`rounded-md px-2.5 py-0.5 font-medium transition-colors ${
                    inspectorTab === "recipe" ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  方案设置
                </button>
              </div>
              <button
                type="button"
                aria-label="收起配置面板"
                onClick={() => setInspectorOpen(false)}
                className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <PanelRightClose className="size-3.5" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-3">
              <WorkflowInspector
                recipe={activeRecipe}
                issues={issues}
                selection={effectiveSelection}
                editable={editable}
                onOps={applyOps}
                onSelect={handleSelect}
                customSubagents={customSubagents}
                runtimeModels={runtimeModels}
                availableSkills={availableSkills}
                writableTools={AUTHORITATIVE_WRITABLE_NOVEL_TOOLS}
                onEditSubagent={(id) => setEditingAgentId(id)}
              />
            </div>
          </aside>
        ) : null}
      </div>
      )}

      {/* 底部可折叠版本账本抽屉 */}
      <WorkflowVersionDrawer
        apiBase={apiBase}
        recipeId={recipe.id}
        ledger={ledger}
        previewRev={previewState?.rev ?? null}
        dirty={dirty || drawioDirty || drawioMode}
        onPreviewVersion={(rev, snapshot) => {
          if (rev !== null && snapshot) setReviewing(false);
          setPreviewState(rev !== null && snapshot ? { rev, recipe: snapshot } : null);
        }}
        onLedgerMutated={handleLedgerMutated}
        {...(onCopiedNewRecipe ? { onCopiedNewRecipe } : {})}
        pendingProposal={proposal ? { counts: proposal.counts, stale: proposal.stale, ...(proposal.note ? { note: proposal.note } : {}) } : null}
        reviewingProposal={inReview}
        onOpenProposal={openProposalReview}
      />

      {/* 画布内右侧滑出帮手编辑器 */}
      <SubagentSideDrawer
        open={editingAgentId !== null}
        apiBase={apiBase}
        agentId={editingAgentId}
        runtimeModels={runtimeModels}
        onClose={() => setEditingAgentId(null)}
        onSaved={handleSubagentSaved}
      />
    </section>
  );
}
