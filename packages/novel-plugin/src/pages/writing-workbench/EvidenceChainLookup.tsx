/**
 * EvidenceChainLookup —— 章后结算证据链查询（从旧 NarrativeMemoryPanel 拆出的独立组件）。
 *
 * 输入章号，拉取该章结算工件：沙漏拦截、自动应用、待确认草案与收敛指纹，
 * 让作者能回答「第 N 章的事实到底凭什么落成这样」。
 */

import { useState } from "react";
import { Loader2, Search } from "lucide-react";

import { fetchJson } from "@/hooks/use-api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

interface SettlementArtifactPayload {
  chapterNumber: number;
  fingerprint: string;
  createdAt: string;
  artifact: {
    sandboxIntercepted?: number;
    drafts?: ReadonlyArray<{
      eventType?: string;
      subject?: string;
      predicate?: string;
      object?: string;
      outcome?: string;
      reason?: string;
      riskLevel?: string;
      eventStatus?: string;
    }>;
  };
}

const OUTCOME_LABELS: Record<string, string> = {
  "auto-apply": "自动应用",
  "pending-review": "进入待确认",
  rejected: "已驳回",
  "intercepted-by-convergence": "沙漏拦截",
  "suggested-to-author": "伏笔建议",
};

export function EvidenceChainLookup({ bookId }: { bookId: string }) {
  const [chapterInput, setChapterInput] = useState("");
  const [payload, setPayload] = useState<SettlementArtifactPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const lookup = async () => {
    const chapter = Number(chapterInput);
    if (!Number.isInteger(chapter) || chapter <= 0) {
      setError("请输入有效章号");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const data = await fetchJson<SettlementArtifactPayload & { ok?: boolean }>(
        `/api/books/${encodeURIComponent(bookId)}/narrative-memory/settlement-artifact?chapter=${chapter}`,
      );
      setPayload(data);
    } catch (cause) {
      setPayload(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-1.5" data-testid="evidence-chain-lookup">
      <div className="flex items-center gap-1">
        <input
          type="number"
          min={1}
          value={chapterInput}
          onChange={(event) => setChapterInput(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void lookup();
          }}
          placeholder="章号"
          aria-label="证据链查询章号"
          className="h-6 w-16 rounded border border-border bg-background px-1 text-2xs"
        />
        <Button type="button" size="xs" variant="outline" className="h-6 text-2xs" onClick={() => void lookup()} disabled={loading}>
          {loading ? <Loader2 className="size-3 animate-spin" /> : <Search className="size-3" />}
          查证据链
        </Button>
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
      {payload && (
        <div className="nf-surface-sub p-2 text-2xs space-y-1" data-testid="evidence-chain-result">
          <p className="font-medium text-foreground tabular-nums">
            第 {payload.chapterNumber} 章证据链
            <span className="ml-1 font-normal text-muted-foreground">指纹 {payload.fingerprint.slice(0, 8)}…</span>
          </p>
          {(payload.artifact.sandboxIntercepted ?? 0) > 0 && (
            <p className="text-warning tabular-nums">收敛沙漏拦截 {payload.artifact.sandboxIntercepted} 条</p>
          )}
          {(payload.artifact.drafts ?? []).map((draft, index) => (
            <div key={index} className="flex items-start gap-1.5">
              <Badge variant="outline" className="shrink-0 text-2xs px-1 py-0 h-4">
                {OUTCOME_LABELS[draft.outcome ?? ""] ?? draft.outcome}
              </Badge>
              <span className="min-w-0 flex-1 truncate">
                {draft.subject} {draft.predicate} {draft.object}
                {draft.eventStatus ? <span className="text-muted-foreground"> · {draft.eventStatus}</span> : null}
                {draft.reason ? <span className="text-muted-foreground"> · {draft.reason}</span> : null}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
