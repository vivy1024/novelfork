/**
 * 画布内右侧滑出的帮手编辑抽屉（P4）：
 * 在工作流画布工序里点「编辑帮手」时滑出，不离开画布即可修改出厂或定制帮手的
 * 中文名、职责、提示词、工具白名单、默认模型，并查看/回退帮手版本历史。
 */

import { useEffect, useId, useState } from "react";
import { Bot, History, RotateCcw, Save, X } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CUSTOM_SUBAGENT_ALLOWED_TOOLS } from "../../../engine/agents/custom-subagents-shared.js";
import { toolDisplayName } from "../../workflows/workflow-step-list-model";
import {
  errorExplanation,
  jsonInit,
  workflowRequest,
  type SubagentLedgerClientView,
} from "../../workflows/workflow-api";
import type { RuntimeModelOption } from "./runtime-workflow-catalog";

export interface SubagentSideDrawerProps {
  readonly open: boolean;
  readonly apiBase: string;
  readonly agentId: string | null;
  readonly runtimeModels: readonly RuntimeModelOption[];
  readonly onClose: () => void;
  readonly onSaved: (view: SubagentLedgerClientView) => void;
}

const fieldClass = "h-8 w-full rounded-md border border-[var(--nf-hairline)] bg-muted/25 px-2.5 text-xs text-foreground outline-none transition-colors focus:border-primary focus:bg-card";

export function SubagentSideDrawer({
  open,
  apiBase,
  agentId,
  runtimeModels,
  onClose,
  onSaved,
}: SubagentSideDrawerProps) {
  const modelListId = useId();
  const [ledger, setLedger] = useState<SubagentLedgerClientView | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);

  const [nameZh, setNameZh] = useState("");
  const [description, setDescription] = useState("");
  const [prompt, setPrompt] = useState("");
  const [defaultModel, setDefaultModel] = useState("");
  const [tools, setTools] = useState<readonly string[]>([]);
  const [note, setNote] = useState("");

  useEffect(() => {
    if (!open || !agentId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setShowHistory(false);
    setNote("");
    void workflowRequest<{ ledger: SubagentLedgerClientView }>(
      `${apiBase}/subagents/${encodeURIComponent(agentId)}/versions`,
    )
      .then((res) => {
        if (cancelled) return;
        const view = res.ledger;
        setLedger(view);
        setNameZh(view.current.nameZh);
        setDescription(view.current.description);
        setPrompt(view.current.prompt);
        setDefaultModel(view.current.defaultModel ?? "");
        setTools(view.current.tools);
      })
      .catch((err) => {
        if (!cancelled) setError(errorExplanation(err).message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [open, apiBase, agentId]);

  if (!open || !agentId) return null;

  const toggleTool = (toolName: string) => {
    setTools((prev) => (prev.includes(toolName) ? prev.filter((t) => t !== toolName) : [...prev, toolName]));
  };

  const handleSave = async () => {
    if (!ledger) return;
    setSaving(true);
    setError(null);
    try {
      const res = await workflowRequest<{ ledger: SubagentLedgerClientView }>(
        `${apiBase}/subagents/${encodeURIComponent(agentId)}`,
        jsonInit("PUT", {
          nameZh: nameZh.trim() || ledger.current.nameZh,
          description: description.trim(),
          prompt,
          tools,
          defaultModel: defaultModel.trim() || undefined,
          expectedRevision: ledger.ledgerRevision,
          note: note.trim() || "在画布侧滑抽屉更新帮手定义",
        }),
      );
      setLedger(res.ledger);
      setNote("");
      onSaved(res.ledger);
    } catch (err) {
      setError(errorExplanation(err).message);
    } finally {
      setSaving(false);
    }
  };

  const handleRollback = async (targetRev: number) => {
    if (!ledger) return;
    setSaving(true);
    setError(null);
    try {
      const res = await workflowRequest<{ ledger: SubagentLedgerClientView }>(
        `${apiBase}/subagents/${encodeURIComponent(agentId)}/rollback`,
        jsonInit("POST", {
          targetRev,
          note: targetRev === 0 ? "回退到出厂帮手定义" : `回退到 v${targetRev}`,
        }),
      );
      const view = res.ledger;
      setLedger(view);
      setNameZh(view.current.nameZh);
      setDescription(view.current.description);
      setPrompt(view.current.prompt);
      setDefaultModel(view.current.defaultModel ?? "");
      setTools(view.current.tools);
      onSaved(view);
    } catch (err) {
      setError(errorExplanation(err).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-y-0 right-0 z-50 flex w-full max-w-md flex-col border-l border-[var(--nf-hairline)] bg-card shadow-overlay"
      role="dialog"
      aria-label="编辑写作帮手"
      data-testid="subagent-side-drawer"
    >
      <header className="flex items-center justify-between gap-2 border-b border-[var(--nf-hairline)] px-4 py-3">
        <div className="min-w-0 flex items-center gap-2">
          <Bot className="size-4 shrink-0 text-primary" />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h3 className="truncate text-sm font-semibold">{nameZh || agentId}</h3>
              {ledger ? (
                <Badge variant={ledger.customized ? "default" : "secondary"} className="h-4 px-1.5 text-2xs tabular-nums">
                  {ledger.head === 0 ? "出厂版" : `v${ledger.head}`}
                </Badge>
              ) : null}
            </div>
            <p className="truncate text-2xs text-muted-foreground">
              修改后自动留存本书版本，随时可回退；不离开当前工作流画布
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1">
          {ledger ? (
            <Button
              type="button"
              size="xs"
              variant={showHistory ? "secondary" : "ghost"}
              onClick={() => setShowHistory((v) => !v)}
              className="gap-1 text-2xs"
            >
              <History className="size-3" />
              历史({ledger.versions.length})
            </Button>
          ) : null}
          <Button type="button" size="xs" variant="ghost" onClick={onClose} aria-label="关闭帮手抽屉">
            <X className="size-4" />
          </Button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 space-y-3">
        {loading ? <p className="text-xs text-muted-foreground">正在载入帮手账本…</p> : null}
        {error ? (
          <div role="alert" className="rounded border border-destructive/40 bg-destructive/5 p-2 text-xs text-destructive">
            {error}
          </div>
        ) : null}

        {showHistory && ledger ? (
          <div className="space-y-1.5 rounded-md border border-border bg-muted/20 p-2.5" data-testid="subagent-drawer-history">
            <div className="flex items-center justify-between text-2xs font-medium text-muted-foreground">
              <span>帮手版本历史</span>
              {ledger.isBuiltin && ledger.customized ? (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleRollback(0)}
                  className="inline-flex items-center gap-0.5 text-primary hover:underline"
                >
                  <RotateCcw className="size-3" />
                  回退到出厂版
                </button>
              ) : null}
            </div>
            {[...ledger.versions].sort((a, b) => b.rev - a.rev).map((ver) => (
              <div key={ver.rev} className="flex items-center justify-between gap-2 rounded border border-border/60 bg-background px-2 py-1 text-2xs">
                <div className="min-w-0">
                  <span className="font-semibold tabular-nums">{ver.rev === 0 ? "v0 出厂" : `v${ver.rev}`}</span>
                  {ver.rev === ledger.head ? <Badge variant="secondary" className="ml-1 h-4 px-1 text-2xs">生效</Badge> : null}
                  <div className="truncate text-muted-foreground">{ver.note}</div>
                </div>
                {ver.rev !== ledger.head ? (
                  <Button type="button" size="xs" variant="outline" className="h-6 px-1.5 text-2xs" disabled={saving} onClick={() => void handleRollback(ver.rev)}>
                    回退
                  </Button>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}

        {ledger ? (
          <>
            <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
              中文显示名
              <input aria-label="帮手名称" value={nameZh} onChange={(e) => setNameZh(e.target.value)} className={fieldClass} />
            </label>
            <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
              职责简介（进入主叙述者的帮手名册）
              <input aria-label="职责简介" value={description} onChange={(e) => setDescription(e.target.value)} className={fieldClass} />
            </label>
            <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
              默认模型（留空跟随主会话或工序覆盖）
              {runtimeModels.length > 0 ? (
                <datalist id={modelListId}>
                  {runtimeModels.map((m) => (
                    <option key={m.value} value={m.value}>{m.label}</option>
                  ))}
                </datalist>
              ) : null}
              <input
                aria-label="默认模型"
                list={runtimeModels.length > 0 ? modelListId : undefined}
                value={defaultModel}
                placeholder="provider:model（留空跟随默认）"
                onChange={(e) => setDefaultModel(e.target.value)}
                className={fieldClass}
              />
            </label>
            <div className="space-y-1">
              <div className="text-2xs text-muted-foreground">允许使用的工具（读类 + 交稿；正文工序运行时由产品按能力放行草稿写入）</div>
              <div className="flex flex-wrap gap-1">
                {CUSTOM_SUBAGENT_ALLOWED_TOOLS.map((toolName) => {
                  const active = tools.includes(toolName);
                  return (
                    <button
                      key={toolName}
                      type="button"
                      aria-pressed={active}
                      onClick={() => toggleTool(toolName)}
                      className={`rounded border px-1.5 py-0.5 text-2xs transition-colors ${
                        active
                          ? "border-primary/40 bg-primary/10 font-medium text-primary"
                          : "border-border bg-background text-muted-foreground hover:bg-muted"
                      }`}
                    >
                      {toolDisplayName(toolName)}
                    </button>
                  );
                })}
              </div>
            </div>
            <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
              角色提示词
              <textarea
                aria-label="角色提示词"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                rows={10}
                className={`${fieldClass} font-mono text-2xs leading-relaxed`}
              />
            </label>
            <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
              本次修改说明（写入版本历史）
              <input
                aria-label="修改说明"
                value={note}
                placeholder="例如：要求对白更克制、每段不超过三句"
                onChange={(e) => setNote(e.target.value)}
                className={fieldClass}
              />
            </label>
          </>
        ) : null}
      </div>

      <footer className="flex items-center justify-end gap-2 border-t border-border px-4 py-2.5">
        <Button type="button" size="xs" variant="outline" onClick={onClose} disabled={saving}>
          取消
        </Button>
        <Button type="button" size="xs" onClick={() => void handleSave()} disabled={saving || !ledger} className="gap-1" data-testid="subagent-drawer-save">
          <Save className="size-3.5" />
          {saving ? "保存中…" : "保存新版本"}
        </Button>
      </footer>
    </div>
  );
}
