/**
 * 画布底部可折叠版本账本抽屉（P4）：
 * - 收起态：单行胶囊栏，展示当前生效版本（出厂版 / vN）、历史版本数、新建分支/回退入口
 * - 展开态：时间线式版本树（含虚拟 v0 出厂基线、head/sealed 标记、创建者、改动说明、标签编辑、回退、切换 head、复制为新方案）
 */

import { useState } from "react";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  CopyPlus,
  GitBranch,
  History,
  Lock,
  RotateCcw,
  Tag,
  User,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { WorkflowGraphRecipe } from "../../../engine/workflows/workflow-graph.js";
import {
  errorExplanation,
  jsonInit,
  workflowRequest,
  type LedgerVersionSummary,
  type WorkflowRecipeLedgerClientView,
} from "../../workflows/workflow-api";

export interface WorkflowVersionDrawerProps {
  readonly apiBase: string;
  readonly recipeId: string;
  readonly ledger: WorkflowRecipeLedgerClientView | null;
  readonly previewRev: number | null;
  readonly dirty: boolean;
  readonly onPreviewVersion: (rev: number | null, snapshot: WorkflowGraphRecipe | null) => void;
  readonly onLedgerMutated: (recipe: WorkflowGraphRecipe, ledger: WorkflowRecipeLedgerClientView) => void;
  readonly onCopiedNewRecipe?: (recipe: WorkflowGraphRecipe, ledger: WorkflowRecipeLedgerClientView) => void;
  /** 待作者审阅的 AI 提议摘要；有提议时抽屉顶部常驻一条「AI 提议（待审）」。 */
  readonly pendingProposal?: {
    readonly counts: { readonly created: number; readonly changed: number; readonly removed: number; readonly meta: number };
    readonly stale: boolean;
    readonly note?: string;
  } | null;
  /** 当前是否正在差异审阅（按钮显示为「审阅中」）。 */
  readonly reviewingProposal?: boolean;
  readonly onOpenProposal?: () => void;
}

function formatTime(iso: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
    return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  } catch {
    return "";
  }
}

export function WorkflowVersionDrawer({
  apiBase,
  recipeId,
  ledger,
  previewRev,
  dirty,
  onPreviewVersion,
  onLedgerMutated,
  onCopiedNewRecipe,
  pendingProposal = null,
  reviewingProposal = false,
  onOpenProposal,
}: WorkflowVersionDrawerProps) {
  const [open, setOpen] = useState(false);
  const [busyRev, setBusyRev] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editingLabelRev, setEditingLabelRev] = useState<number | null>(null);
  const [labelDraft, setLabelDraft] = useState("");

  if (!ledger) return null;

  const versions: readonly LedgerVersionSummary[] = ledger.versions;
  const currentHead = ledger.head;
  const activeVersion = versions.find((v) => v.rev === currentHead);
  const sortedVersions = [...versions].sort((a, b) => b.rev - a.rev);

  const handlePreview = async (rev: number) => {
    if (rev === currentHead) {
      onPreviewVersion(null, null);
      return;
    }
    setBusyRev(rev);
    setError(null);
    try {
      const res = await workflowRequest<{ recipe: WorkflowGraphRecipe }>(
        `${apiBase}/workflow-recipes/${encodeURIComponent(recipeId)}/versions?rev=${rev}`,
      );
      onPreviewVersion(rev, res.recipe);
    } catch (err) {
      setError(errorExplanation(err).message);
    } finally {
      setBusyRev(null);
    }
  };

  const handleRollback = async (targetRev: number) => {
    setBusyRev(targetRev);
    setError(null);
    try {
      const res = await workflowRequest<{ recipe: WorkflowGraphRecipe; ledger: WorkflowRecipeLedgerClientView }>(
        `${apiBase}/workflow-recipes/${encodeURIComponent(recipeId)}/rollback`,
        jsonInit("POST", {
          targetRev,
          expectedRevision: ledger.ledgerRevision,
          note: targetRev === 0 ? "回退到出厂版本" : `回退到 v${targetRev}`,
        }),
      );
      onPreviewVersion(null, null);
      onLedgerMutated(res.recipe, res.ledger);
    } catch (err) {
      setError(errorExplanation(err).message);
    } finally {
      setBusyRev(null);
    }
  };

  const handleSetHead = async (rev: number) => {
    setBusyRev(rev);
    setError(null);
    try {
      const res = await workflowRequest<{ recipe: WorkflowGraphRecipe; ledger: WorkflowRecipeLedgerClientView }>(
        `${apiBase}/workflow-recipes/${encodeURIComponent(recipeId)}/head`,
        jsonInit("POST", { rev }),
      );
      onPreviewVersion(null, null);
      onLedgerMutated(res.recipe, res.ledger);
    } catch (err) {
      setError(errorExplanation(err).message);
    } finally {
      setBusyRev(null);
    }
  };

  const handleSaveLabel = async (rev: number) => {
    setBusyRev(rev);
    setError(null);
    try {
      const res = await workflowRequest<{ ledger: WorkflowRecipeLedgerClientView }>(
        `${apiBase}/workflow-recipes/${encodeURIComponent(recipeId)}/label`,
        jsonInit("POST", { rev, label: labelDraft.trim() || null }),
      );
      setEditingLabelRev(null);
      onLedgerMutated(res.ledger.current, res.ledger);
    } catch (err) {
      setError(errorExplanation(err).message);
    } finally {
      setBusyRev(null);
    }
  };

  const handleCopyFromRev = async (fromRev: number) => {
    if (!onCopiedNewRecipe) return;
    setBusyRev(fromRev);
    setError(null);
    try {
      const suffix = `${Date.now().toString(36).slice(-4)}`;
      const res = await workflowRequest<{ recipe: WorkflowGraphRecipe; ledger: WorkflowRecipeLedgerClientView }>(
        `${apiBase}/workflow-recipes/copy`,
        jsonInit("POST", {
          fromId: recipeId,
          fromRev,
          newId: `${recipeId}-v${fromRev}-${suffix}`,
          name: `${ledger.current.name}（v${fromRev} 分支）`,
          note: `从 ${recipeId} v${fromRev} 复制`,
        }),
      );
      onCopiedNewRecipe(res.recipe, res.ledger);
    } catch (err) {
      setError(errorExplanation(err).message);
    } finally {
      setBusyRev(null);
    }
  };

  return (
    <div
      className="border-t border-[var(--nf-hairline)] bg-card text-xs"
      data-testid="workflow-version-drawer"
    >
      {pendingProposal ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--nf-hairline)] bg-primary/5 px-3.5 py-1.5"
          data-testid="workflow-pending-proposal"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Bot className="size-3.5 text-primary" />
            <span className="font-medium text-foreground">AI 提议（待审）</span>
            <span className="text-2xs text-muted-foreground tabular-nums">
              新增 {pendingProposal.counts.created} · 修改 {pendingProposal.counts.changed + pendingProposal.counts.meta} · 删除 {pendingProposal.counts.removed}
            </span>
            {pendingProposal.stale ? (
              <span className="text-2xs text-warning">方案已更新，这份提议已过期</span>
            ) : null}
            {pendingProposal.note ? (
              <span className="max-w-[24rem] truncate text-2xs text-muted-foreground" title={pendingProposal.note}>{pendingProposal.note}</span>
            ) : null}
          </div>
          {onOpenProposal ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="h-8 px-2.5 text-2xs"
              disabled={reviewingProposal || dirty}
              title={dirty ? "先保存或放弃当前修改，再审阅 AI 提议" : undefined}
              onClick={onOpenProposal}
              data-testid="workflow-open-proposal"
            >
              {reviewingProposal ? "审阅中" : "打开差异审阅"}
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          data-testid="workflow-version-drawer-toggle"
          className="inline-flex items-center gap-2 text-left font-medium text-foreground hover:text-primary"
        >
          <History className="size-3.5 text-primary" />
          <span className="tabular-nums">
            {currentHead === 0 ? "出厂基线 (v0)" : `生效版本 v${currentHead}`}
          </span>
          {activeVersion?.label ? (
            <Badge variant="secondary" className="h-4 px-1.5 text-2xs">
              {activeVersion.label}
            </Badge>
          ) : null}
          {activeVersion?.sealed ? (
            <span className="inline-flex items-center gap-0.5 text-2xs text-muted-foreground" title="已被运行引用，下次修改将自动开启新版本">
              <Lock className="size-3" />
              已封存
            </span>
          ) : null}
          <span className="text-2xs text-muted-foreground tabular-nums">
            {versions.length === 0 ? "尚未定制（修改后自动留版）" : `共 ${versions.length} 个版本`}
          </span>
          {open ? <ChevronDown className="size-3.5 text-muted-foreground" /> : <ChevronUp className="size-3.5 text-muted-foreground" />}
        </button>

        <div className="flex flex-wrap items-center gap-1.5">
          {previewRev !== null ? (
            <div className="inline-flex items-center gap-1.5 rounded bg-warning/15 px-2 py-0.5 text-2xs text-warning">
              <span>正在预览 {previewRev === 0 ? "出厂版 (v0)" : `v${previewRev}`}（只读）</span>
              <button
                type="button"
                onClick={() => onPreviewVersion(null, null)}
                className="underline hover:text-foreground"
              >
                返回当前版
              </button>
              <button
                type="button"
                disabled={busyRev !== null || dirty}
                onClick={() => void handleRollback(previewRev)}
                className="font-semibold underline hover:text-foreground disabled:opacity-50"
              >
                回退到此版
              </button>
            </div>
          ) : null}
          {ledger.isBuiltin && ledger.customized && previewRev === null ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busyRev !== null || dirty}
              onClick={() => void handleRollback(0)}
              className="h-6 gap-1 text-2xs text-muted-foreground"
              title={dirty ? "先保存或放弃当前修改" : "以出厂基线为底生成新版本，保留全部历史"}
            >
              <RotateCcw className="size-3" />
              回退到出厂版
            </Button>
          ) : null}
        </div>
      </div>

      {open ? (
        <div className="border-t border-[var(--nf-hairline)] px-3.5 py-2.5 space-y-2 bg-muted/10">
          {error ? (
            <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-2xs text-destructive">
              {error}
            </div>
          ) : null}
          {dirty ? (
            <p className="text-2xs text-warning">当前有未保存修改；请先保存或放弃后再切换或回退版本。</p>
          ) : null}
          <ul className="max-h-48 space-y-1 overflow-y-auto pr-1" data-testid="workflow-version-list">
            {sortedVersions.map((ver) => {
              const isHead = ver.rev === currentHead;
              const isPreviewing = previewRev === ver.rev;
              const isBusy = busyRev === ver.rev;
              return (
                <li
                  key={ver.rev}
                  className={cn(
                    "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 transition-colors",
                    isPreviewing
                      ? "border-warning/45 bg-warning/10"
                      : isHead
                        ? "border-primary/35 bg-primary/6"
                        : "border-[var(--nf-hairline)] bg-card",
                  )}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold tabular-nums">
                        {ver.rev === 0 ? "v0 · 出厂基线" : `v${ver.rev}`}
                      </span>
                      {ver.parentRev !== null && ver.rev > 0 ? (
                        <span className="inline-flex items-center gap-0.5 text-2xs text-muted-foreground tabular-nums">
                          <GitBranch className="size-2.5" />
                          自 v{ver.parentRev}
                        </span>
                      ) : null}
                      {isHead ? (
                        <Badge variant="default" className="h-4 px-1.5 text-2xs">生效中</Badge>
                      ) : null}
                      {ver.sealed && ver.rev > 0 ? (
                        <Badge variant="outline" className="h-4 px-1.5 text-2xs gap-0.5">
                          <Lock className="size-2.5" />
                          已跑过
                        </Badge>
                      ) : null}
                      {ver.label ? (
                        <Badge variant="secondary" className="h-4 px-1.5 text-2xs gap-0.5">
                          <Tag className="size-2.5" />
                          {ver.label}
                        </Badge>
                      ) : null}
                      <span className="inline-flex items-center gap-0.5 text-2xs text-muted-foreground">
                        {ver.createdBy === "narrator" ? <Bot className="size-3" /> : <User className="size-3" />}
                        {ver.createdBy === "builtin" ? "出厂" : ver.createdBy === "narrator" ? "叙述者" : "作者"}
                      </span>
                      {ver.createdAt ? (
                        <span className="text-2xs text-muted-foreground tabular-nums">{formatTime(ver.createdAt)}</span>
                      ) : null}
                    </div>
                    <p className="truncate text-2xs text-muted-foreground">{ver.note || "无修改说明"}</p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1">
                    {editingLabelRev === ver.rev ? (
                      <div className="inline-flex items-center gap-1">
                        <input
                          aria-label={`v${ver.rev} 标签`}
                          value={labelDraft}
                          onChange={(e) => setLabelDraft(e.target.value)}
                          placeholder="如：日更稳定版"
                          className="h-6 w-28 rounded border bg-background px-1.5 text-2xs outline-none focus:border-primary"
                        />
                        <Button type="button" size="xs" variant="outline" className="h-6 px-1.5" onClick={() => void handleSaveLabel(ver.rev)} disabled={isBusy}>
                          <Check className="size-3" />
                        </Button>
                      </div>
                    ) : ver.rev > 0 ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="h-6 px-1.5 text-2xs"
                        onClick={() => {
                          setEditingLabelRev(ver.rev);
                          setLabelDraft(ver.label ?? "");
                        }}
                      >
                        <Tag className="size-3" />
                        标签
                      </Button>
                    ) : null}

                    {!isHead ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className="h-6 px-2 text-2xs"
                        disabled={isBusy || dirty}
                        onClick={() => void handlePreview(ver.rev)}
                      >
                        {isPreviewing ? "预览中" : "预览"}
                      </Button>
                    ) : null}

                    {!isHead && ver.rev > 0 ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className="h-6 px-2 text-2xs"
                        disabled={isBusy || dirty}
                        onClick={() => void handleSetHead(ver.rev)}
                      >
                        切为生效
                      </Button>
                    ) : null}

                    {!isHead ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className="h-6 px-2 text-2xs gap-0.5"
                        disabled={isBusy || dirty}
                        onClick={() => void handleRollback(ver.rev)}
                      >
                        <RotateCcw className="size-3" />
                        回退到此版
                      </Button>
                    ) : null}

                    {onCopiedNewRecipe ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="h-6 px-1.5 text-2xs gap-0.5"
                        disabled={isBusy}
                        onClick={() => void handleCopyFromRev(ver.rev)}
                        title="以此版本为起点另建一个独立方案"
                      >
                        <CopyPlus className="size-3" />
                        另存
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
