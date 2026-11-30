/**
 * 统一工作流无限画布编辑器（P4）：
 * - 画布为王：点阵无限画布占满主区，右上角悬浮可折叠双页配置面板（本步 / 方案），底部可折叠版本账本抽屉。
 * - 唯一事实：内置出厂基线同样可直接拖改与保存（写时复制自动落 rev 1，不换 id 不跳页，随时可在版本抽屉回退到 v0）。
 * - 焦点稳定：仅按 recipe.id 切换状态，保存递增 revision 时绝不销毁重建编辑器或丢失当前选中/输入框焦点。
 * - 画布内闭环：工序里点击「编辑帮手 →」直接在右侧滑出 SubagentSideDrawer 编辑并保存帮手版本。
 * - 实时同步：无未保存改动时静默感知叙述者通过 workflow.manage 写入的新版本并刷新画布。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Bot,
  CopyPlus,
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
  layoutWorkflowGraph,
  type WorkflowGraphOp,
  type WorkflowGraphRecipe,
  type WorkflowNodePosition,
  type WorkflowNodeType,
  type WorkflowRecipeStatus,
} from "../../../engine/workflows/workflow-graph.js";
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
}: WorkflowRecipeEditorProps) {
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

  const [problem, setProblem] = useState<Explanation | null>(null);
  const [saveError, setSaveError] = useState<{ message: string; explanation?: Explanation; conflict: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [customSubagents, setCustomSubagents] = useState<readonly SubagentOption[]>([]);
  const [runtimeModels, setRuntimeModels] = useState<readonly RuntimeModelOption[]>([]);
  const [availableSkills, setAvailableSkills] = useState<readonly RuntimeSkillOption[]>([]);
  const [fitViewKey, setFitViewKey] = useState(0);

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
      setFitViewKey((k) => k + 1);
      return;
    }
    if (dirtyRef.current && recipe.revision !== 0) return;
    setWorking(recipe);
    setDirty(recipe.revision === 0 && !(externalLedger?.isBuiltin ?? false));
  }, [recipe, externalLedger?.isBuiltin]);

  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  // 画布实时同步（P3/P4）：无本地未保存修改且已持久化时，后台静默感知叙述者通过 workflow.manage 写入的新版本。
  const currentRevisionRef = useRef(ledger?.ledgerRevision ?? recipe.revision);
  currentRevisionRef.current = ledger?.ledgerRevision ?? recipe.revision;
  useEffect(() => {
    if (isUnsavedNew) return;
    let active = true;
    const poll = async () => {
      if (!active || dirtyRef.current || previewState !== null) return;
      const body = await fetchJsonSafe(`${apiBase}/workflow-recipes/${encodeURIComponent(recipe.id)}/versions`);
      if (!active || !body || typeof body !== "object") return;
      const nextLedger = (body as { ledger?: WorkflowRecipeLedgerClientView }).ledger;
      if (!nextLedger || nextLedger.ledgerRevision <= currentRevisionRef.current) return;
      setLedger(nextLedger);
      setWorking(nextLedger.current);
      setSyncNotice(`已同步最新版本 v${nextLedger.head}（修订 ${nextLedger.ledgerRevision}）`);
      onSaved(nextLedger.current, nextLedger);
    };
    const timer = setInterval(() => void poll(), SYNC_POLL_MS);
    const onFocus = () => void poll();
    window.addEventListener("focus", onFocus);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [apiBase, recipe.id, isUnsavedNew, previewState, onSaved]);

  const activeRecipe = previewState?.recipe ?? working;
  const editable = previewState === null;
  const issues = useMemo(() => checkWorkflowGraph(activeRecipe), [activeRecipe]);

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
    commit({ ...current, layout: { positions: { ...positions, [id]: position } } });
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
    commit({ ...result.recipe, layout: { positions: placeNewNode(working, result.recipe, id, anchor) } });
    setProblem(null);
    handleSelect({ kind: "node", id });
    setFitViewKey((key) => key + 1);
  };

  const autoLayout = () => {
    if (!editable) return;
    commit({ ...working, layout: { positions: layoutWorkflowGraph({ ...working, layout: undefined }) } });
    setFitViewKey((key) => key + 1);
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

  const isDraft = activeRecipe.status === "draft";
  const publishable = issues.length === 0;
  const toolButton = "inline-flex items-center gap-1 rounded border border-border bg-background/90 px-2 py-1 text-2xs hover:bg-muted disabled:opacity-50";

  // 双页配置：在「方案」页强制不传 selection，避免被迫切走画布高亮。
  const effectiveSelection = inspectorTab === "recipe" ? null : selection;

  return (
    <section className="flex h-full min-h-[540px] flex-col gap-2 rounded-xl border bg-card p-2.5" data-testid="workflow-recipe-editor">
      {/* 单行紧凑工具栏：方案信息 + 画布节点添加 + 核心保存/发布 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
          <span className="truncate font-semibold">{activeRecipe.name}</span>
          <span
            className={`rounded-full px-1.5 py-0.5 text-2xs font-medium ${isDraft ? "bg-warning/10 text-warning" : "bg-success/10 text-success"}`}
            data-testid="workflow-recipe-status"
          >
            {isDraft ? "草稿" : "已发布"}
          </span>
          {ledger ? (
            <span className="rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground tabular-nums">
              {ledger.head === 0 ? "出厂" : `v${ledger.head}`}
            </span>
          ) : recipe.revision > 0 ? (
            <span className="text-2xs text-muted-foreground tabular-nums">v{recipe.revision}</span>
          ) : (
            <span className="text-2xs text-muted-foreground">未保存</span>
          )}
          {activeRecipe.createdBy === "narrator" ? (
            <span className="inline-flex items-center gap-0.5 text-2xs text-muted-foreground" title="叙述者起草">
              <Bot className="size-3" />
              叙述者起草
            </span>
          ) : null}
          {dirty ? <span className="text-2xs font-medium text-warning" data-testid="workflow-recipe-dirty">未保存</span> : null}
          {syncNotice ? (
            <span className="inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-2xs text-primary" data-testid="workflow-sync-notice">
              <Sparkles className="size-3" />
              {syncNotice}
            </span>
          ) : null}

          <span className="mx-1 hidden h-3.5 w-px bg-border sm:inline-block" aria-hidden />
          <div className="flex items-center gap-1">
            <button type="button" className={toolButton} onClick={() => addNode("step")} disabled={!editable}>
              <Plus className="size-3" />
              工序
            </button>
            <button type="button" className={toolButton} onClick={() => addNode("runner")} disabled={!editable}>
              <Plus className="size-3" />
              执行器
            </button>
            <button type="button" className={toolButton} onClick={() => addNode("gate")} disabled={!editable}>
              <Plus className="size-3" />
              门禁
            </button>
            <button type="button" className={toolButton} onClick={() => addNode("join")} disabled={!editable}>
              <GitMerge className="size-3" />
              汇合
            </button>
            <button type="button" className={toolButton} onClick={() => addNode("end")} disabled={!editable}>
              <Flag className="size-3" />
              终点
            </button>
            <button type="button" className={toolButton} onClick={autoLayout} disabled={!editable} title="自动整理节点布局">
              <LayoutGrid className="size-3" />
              排版
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            className={toolButton}
            onClick={() => setInspectorOpen((v) => !v)}
            data-testid="toggle-workflow-inspector"
          >
            {inspectorOpen ? <PanelRightClose className="size-3.5" /> : <PanelRightOpen className="size-3.5" />}
            {inspectorOpen ? "收起设置" : "方案设置"}
          </button>
          <button type="button" className={toolButton} onClick={() => onCreate("copy")} disabled={busy || dirty} title={dirty ? "先保存或放弃当前修改" : "复制为新方案"}>
            <CopyPlus className="size-3" />
            复制为新方案
          </button>
          <button type="button" className={toolButton} onClick={() => onCreate("blank")} disabled={busy || dirty} title={dirty ? "先保存或放弃当前修改" : "新建空白方案"}>
            <FilePlus2 className="size-3" />
            新建空白
          </button>
          {dirty ? (
            <button type="button" className={toolButton} onClick={discard} disabled={busy}>
              <Undo2 className="size-3" />
              放弃
            </button>
          ) : null}
          {!isBuiltinRecipe ? (
            confirmDelete ? (
              <>
                <button type="button" className={`${toolButton} border-destructive/50 text-destructive`} onClick={() => void remove()} disabled={busy}>
                  确认删除
                </button>
                <button type="button" className={toolButton} onClick={() => setConfirmDelete(false)}>
                  取消
                </button>
              </>
            ) : (
              <button type="button" className={`${toolButton} text-destructive`} onClick={() => setConfirmDelete(true)} disabled={busy}>
                <Trash2 className="size-3" />
                删除方案
              </button>
            )
          ) : null}
          {isDraft ? (
            <>
              <button type="button" className={toolButton} onClick={() => void save("draft")} disabled={busy || !dirty || !editable}>
                <Save className="size-3" />
                保存草稿
              </button>
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                onClick={() => void save("published")}
                disabled={busy || !publishable || !editable}
                title={publishable ? "发布后可直接启动运行" : "还有结构问题，修好后才能发布"}
              >
                <Upload className="size-3" />
                发布
              </button>
            </>
          ) : (
            <>
              <button type="button" className={toolButton} onClick={() => void save("draft")} disabled={busy || !editable}>
                转草稿
              </button>
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                onClick={() => void save("published")}
                disabled={busy || !dirty || !publishable || !editable}
                title={publishable ? undefined : "已发布的方案必须结构完整；有问题可以先转为草稿再改"}
              >
                <Save className="size-3" />
                保存
              </button>
            </>
          )}
        </div>
      </div>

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

      {/* 主无限画布 + 右上角悬浮双页配置抽屉 */}
      <div className="relative min-h-[420px] flex-1 overflow-hidden rounded-lg border border-border bg-[var(--nf-paper,var(--background))]">
        <WorkflowCanvas
          fitViewKey={fitViewKey}
          recipe={activeRecipe}
          issues={issues}
          editable={editable}
          agentLabels={canvasAgentLabels}
          selection={selection}
          onSelect={handleSelect}
          onOps={applyOps}
          onMoveNode={moveNode}
          className="h-full min-h-[420px]"
        />

        {inspectorOpen ? (
          <aside
            className="absolute top-3 right-3 bottom-3 z-20 flex w-[320px] max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-lg border border-border/90 bg-card/95 shadow-lg backdrop-blur-md"
            data-testid="workflow-floating-inspector"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-border/70 px-2.5 py-1.5">
              <div className="inline-flex rounded bg-muted/60 p-0.5 text-2xs" role="tablist" aria-label="配置面板页签">
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === "item"}
                  disabled={!selection}
                  onClick={() => setInspectorTab("item")}
                  className={`rounded px-2 py-0.5 font-medium transition-colors disabled:opacity-40 ${
                    inspectorTab === "item" ? "bg-card text-primary shadow-2xs" : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  本步配置
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === "recipe"}
                  onClick={() => setInspectorTab("recipe")}
                  className={`rounded px-2 py-0.5 font-medium transition-colors ${
                    inspectorTab === "recipe" ? "bg-card text-primary shadow-2xs" : "text-muted-foreground hover:text-foreground"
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

      {/* 底部可折叠版本账本抽屉 */}
      <WorkflowVersionDrawer
        apiBase={apiBase}
        recipeId={recipe.id}
        ledger={ledger}
        previewRev={previewState?.rev ?? null}
        dirty={dirty}
        onPreviewVersion={(rev, snapshot) => {
          setPreviewState(rev !== null && snapshot ? { rev, recipe: snapshot } : null);
        }}
        onLedgerMutated={handleLedgerMutated}
        {...(onCopiedNewRecipe ? { onCopiedNewRecipe } : {})}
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
