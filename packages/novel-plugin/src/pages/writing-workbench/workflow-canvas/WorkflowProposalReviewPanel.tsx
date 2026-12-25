/**
 * 工作流 AI 提议差异审阅面板（画布左侧浮层）：
 * - 按「新增 / 修改 / 删除」列出提议改动的节点、连线与方案字段，点名称在画布上定位；
 * - 每项可勾选「拒绝此项」，接受时被拒项退回原版本；
 * - 唯一实心主按钮「接受（其余）」，次要按钮「全部拒绝」；「稍后再审」只收起面板，提议保留在版本抽屉。
 * - 冲突（409）时显示服务端的三段式说明并提供「重新加载」。
 */

import { AlertCircle, Bot, FileCode2, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  isDrawioAuthorProposal,
  PROPOSAL_KIND_LABELS,
  type ProposalItemKind,
  type ProposalReviewItem,
  type WorkflowProposalPayload,
} from "./workflow-proposal-review";

interface Explanation {
  readonly what: string;
  readonly why: string;
  readonly action: string;
}

export interface WorkflowProposalReviewPanelProps {
  readonly proposal: WorkflowProposalPayload;
  readonly items: readonly ProposalReviewItem[];
  readonly rejectedIds: ReadonlySet<string>;
  readonly busy: boolean;
  readonly error: { readonly message: string; readonly explanation?: Explanation; readonly conflict: boolean } | null;
  readonly onToggleReject: (id: string) => void;
  readonly onFocusItem: (item: ProposalReviewItem) => void;
  readonly onAccept: () => void;
  readonly onRejectAll: () => void;
  readonly onClose: () => void;
  readonly onReload: () => void;
}

const KIND_TONE: Readonly<Record<ProposalItemKind, string>> = {
  created: "bg-success/10 text-success",
  changed: "bg-warning/10 text-warning",
  removed: "bg-destructive/10 text-destructive",
};

const KIND_ORDER: readonly ProposalItemKind[] = ["created", "changed", "removed"];

export function WorkflowProposalReviewPanel({
  proposal,
  items,
  rejectedIds,
  busy,
  error,
  onToggleReject,
  onFocusItem,
  onAccept,
  onRejectAll,
  onClose,
  onReload,
}: WorkflowProposalReviewPanelProps) {
  const rejectedCount = items.filter((item) => rejectedIds.has(item.id)).length;
  const allRejected = items.length > 0 && rejectedCount === items.length;
  const isDrawio = isDrawioAuthorProposal(proposal);
  return (
    <aside
      className="absolute top-3 bottom-3 left-3 z-20 flex w-[300px] max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-xl border border-[var(--nf-hairline)] bg-card/95 shadow-overlay backdrop-blur-md"
      data-testid="workflow-proposal-review"
      aria-label={isDrawio ? "draw.io 提议差异审阅" : "AI 提议差异审阅"}
    >
      <header className="flex shrink-0 items-start justify-between gap-2 border-b border-[var(--nf-hairline)] px-3.5 py-2.5">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold">
            {isDrawio ? <FileCode2 className="size-3.5 text-primary" /> : <Bot className="size-3.5 text-primary" />}
            {isDrawio ? "draw.io 提议（待审）" : "AI 提议（待审）"}
          </div>
          <p className="text-2xs text-muted-foreground tabular-nums">
            新增 {proposal.counts.created} · 修改 {proposal.counts.changed + proposal.counts.meta} · 删除 {proposal.counts.removed}
            {" · "}基于 {proposal.baseRev === 0 ? "出厂版" : `v${proposal.baseRev}`}
          </p>
          {proposal.note ? <p className="line-clamp-3 text-2xs text-muted-foreground">{proposal.note}</p> : null}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="inline-flex size-8 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label="稍后再审（提议保留在版本抽屉）"
          title="稍后再审（提议保留在版本抽屉）"
        >
          <X className="size-3.5" />
        </button>
      </header>

      {proposal.stale ? (
        <div role="alert" className="mx-3 mt-2 shrink-0 rounded-md border border-warning/60 bg-warning/10 p-2 text-2xs text-warning" data-testid="workflow-proposal-stale">
          <div className="font-medium">方案在提议之后又被修改，这份提议已过期</div>
          <div>原因：提议是按旧版本算出的差异，接受会覆盖之后的修改。</div>
          <div>建议：{isDrawio ? "全部拒绝后，请重新从工作流打开 draw.io 后再转回。" : "全部拒绝后，请叙述者按最新版本重新提交。"}</div>
        </div>
      ) : null}

      {error ? (
        <div role="alert" className="mx-3 mt-2 shrink-0 space-y-0.5 rounded-md border border-destructive/40 bg-destructive/5 p-2 text-2xs text-destructive" data-testid="workflow-proposal-error">
          <div className="flex items-center gap-1 font-medium">
            <AlertCircle className="size-3" />
            {error.explanation?.what ?? error.message}
          </div>
          {error.explanation ? (
            <>
              <div>原因：{error.explanation.why}</div>
              <div>建议：{error.explanation.action}</div>
            </>
          ) : null}
          {error.conflict ? (
            <Button type="button" size="xs" variant="outline" className="mt-1 h-8 px-2 text-2xs" onClick={onReload}>
              重新加载
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2" data-testid="workflow-proposal-items">
        {KIND_ORDER.map((kind) => {
          const group = items.filter((item) => item.kind === kind);
          if (group.length === 0) return null;
          return (
            <section key={kind} className="mb-2">
              <h4 className="px-1 pb-1 text-2xs font-medium text-muted-foreground">
                {PROPOSAL_KIND_LABELS[kind]}（{group.length}）
              </h4>
              <ul className="space-y-0.5">
                {group.map((item) => {
                  const rejected = rejectedIds.has(item.id);
                  return (
                    <li
                      key={item.id}
                      className={cn("flex min-h-8 items-center gap-1 rounded-md pr-1 transition-colors hover:bg-muted/60", rejected && "opacity-60")}
                      data-testid={`workflow-proposal-item-${item.id}`}
                    >
                      <button
                        type="button"
                        className="flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 text-left text-xs"
                        onClick={() => onFocusItem(item)}
                        disabled={item.target === "meta"}
                        title={item.target === "meta" ? undefined : "在画布上定位"}
                      >
                        <span className={cn("shrink-0 rounded px-1 py-0.5 text-2xs font-medium", KIND_TONE[item.kind])}>
                          {PROPOSAL_KIND_LABELS[item.kind]}
                        </span>
                        <span className={cn("truncate", rejected && "line-through")}>{item.label}</span>
                      </button>
                      <label className="inline-flex min-h-8 shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 text-2xs text-muted-foreground hover:text-foreground">
                        <input
                          type="checkbox"
                          className="size-3.5 accent-[var(--destructive)]"
                          checked={rejected}
                          onChange={() => onToggleReject(item.id)}
                          aria-label={`拒绝此项：${item.label}`}
                        />
                        拒绝此项
                      </label>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
        {proposal.issueCount > 0 ? (
          <p className="px-1 text-2xs text-warning">提议后的方案还有 {proposal.issueCount} 处结构问题。</p>
        ) : null}
      </div>

      <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-border/70 px-3 py-2">
        <span className="text-2xs text-muted-foreground tabular-nums">
          {rejectedCount > 0 ? `已拒绝 ${rejectedCount} / ${items.length} 项` : `共 ${items.length} 项改动`}
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 px-2.5 text-xs"
            disabled={busy}
            onClick={onRejectAll}
            data-testid="workflow-proposal-reject-all"
          >
            全部拒绝
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-8 px-2.5 text-xs"
            disabled={busy || proposal.stale || allRejected}
            title={allRejected ? "所有改动都已拒绝，请用「全部拒绝」" : undefined}
            onClick={onAccept}
            data-testid="workflow-proposal-accept"
          >
            {rejectedCount > 0 ? "接受（其余）" : "接受"}
          </Button>
        </div>
      </footer>
    </aside>
  );
}
