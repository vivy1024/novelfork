/**
 * 领域写类结果卡的安全历史对比与显式确认恢复面板（A0.1）。
 *
 * 手动恢复携带当前预览版本号 manualExpectedVersion（绝不与自动一键回退的 expectedVersion 混用），
 * 确保作者在打开对比面板期间若又在别处保存了新版本，不会被陈旧预览覆盖。
 */
import { useState } from "react";
import { CheckCircle2, Loader2, RotateCcw } from "lucide-react";

import { dispatchWritingProgress } from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench/writing-progress-event";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

import { buildBookScopedApiPath } from "../backend-contract/api-paths";
import { runtimeJson } from "../runtime/auth";
import {
  CHANGED_BY_LABELS,
  UNDO_PROGRESS_SCOPES,
  errorStatusAndCode,
  formatRevisionTime,
  formatShortFieldSummary,
  friendlyRevertError,
  normalizeLiveEntry,
  normalizeRevisionRow,
  type LiveEntrySnapshot,
  type RevisionApiItem,
} from "./DomainWriteResultCardModel";

export function HistoryComparePanel({
  bookId,
  entryId,
  entryTitle,
  preferredRevisionId,
  onClose,
  onRestored,
}: {
  readonly bookId: string;
  readonly entryId: string;
  readonly entryTitle?: string;
  readonly preferredRevisionId?: string;
  readonly onClose: () => void;
  readonly onRestored?: () => void;
}) {
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [liveEntry, setLiveEntry] = useState<LiveEntrySnapshot | null>(null);
  const [revisions, setRevisions] = useState<readonly RevisionApiItem[]>([]);
  const [selectedRevisionId, setSelectedRevisionId] = useState<string>("");
  const [confirmingRestore, setConfirmingRestore] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState("");
  const [restoredDone, setRestoredDone] = useState(false);

  const loadComparison = async () => {
    setLoading(true);
    setLoadError("");
    try {
      const [revisionsRes, entryRes] = await Promise.all([
        runtimeJson<{ revisions?: unknown[] }>(
          buildBookScopedApiPath(bookId, "jingwei", "entries", entryId, "revisions"),
        ),
        runtimeJson<unknown>(
          buildBookScopedApiPath(bookId, "jingwei", "entries", entryId),
        ).catch(() => null),
      ]);
      const parsedRevisions = (Array.isArray(revisionsRes?.revisions) ? revisionsRes.revisions : [])
        .map(normalizeRevisionRow)
        .filter((row): row is RevisionApiItem => row !== null)
        .sort((a, b) => b.createdAt - a.createdAt);
      const parsedEntry = normalizeLiveEntry(entryRes);
      setRevisions(parsedRevisions);
      setLiveEntry(parsedEntry);
      const matched = preferredRevisionId
        ? parsedRevisions.find((row) => row.id === preferredRevisionId)
        : undefined;
      setSelectedRevisionId(matched?.id ?? parsedRevisions[0]?.id ?? "");
      setLoaded(true);
    } catch (error) {
      setLoadError(friendlyRevertError(error, "加载历史修订失败，请稍后重试。"));
      setLoaded(true);
    } finally {
      setLoading(false);
    }
  };

  if (!loaded && !loading) {
    void loadComparison();
  }

  const selected = revisions.find((row) => row.id === selectedRevisionId) ?? revisions[0] ?? null;
  const previewVersion = liveEntry?.version ?? null;
  const canManualRestore = Boolean(selected && previewVersion !== null);
  const liveFieldsText = liveEntry ? formatShortFieldSummary(liveEntry.fields) : "";
  const selectedFieldsText = selected ? formatShortFieldSummary(selected.fields) : "";

  const handleConfirmManualRestore = async () => {
    if (!selected || restoring) return;
    if (previewVersion === null) {
      setRestoreError("未能确认当前最新版本号，为避免覆盖你的新改动，请刷新对比或到设定面板恢复。");
      setConfirmingRestore(false);
      return;
    }
    setRestoring(true);
    setRestoreError("");
    try {
      const res = await runtimeJson<{ ok?: boolean }>(
        buildBookScopedApiPath(bookId, "jingwei", "entries", entryId, "revert"),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            revisionId: selected.id,
            manualExpectedVersion: previewVersion,
          }),
        },
      );
      if (res?.ok !== true) throw new Error("恢复历史版本没有成功，请稍后再试。");
      setRestoredDone(true);
      setConfirmingRestore(false);
      dispatchWritingProgress({ reason: "undo-write", bookId, scopes: [...UNDO_PROGRESS_SCOPES] });
      onRestored?.();
    } catch (error) {
      const { status, code } = errorStatusAndCode(error);
      if (status === 409 || code === "ENTRY_VERSION_CONFLICT") {
        setConfirmingRestore(false);
        setRestoreError("对比期间该条目又有新的修改已保存，未覆盖你的最新内容；已重新读取当前版本，请重新核对。");
        void loadComparison();
      } else {
        setRestoreError(friendlyRevertError(error, "恢复历史版本失败，请稍后再试。"));
      }
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div
      className="mt-1 flex w-full flex-col gap-2 rounded-md border border-border/80 bg-background/80 p-2.5 text-xs"
      data-testid="history-compare-panel"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground">
          历史版本对比{entryTitle || liveEntry?.title ? ` · 「${entryTitle || liveEntry?.title}」` : ""}
        </span>
        <Button type="button" variant="ghost" onClick={onClose} data-testid="close-history-compare">
          收起对比
        </Button>
      </div>

      {loading ? (
        <p className="flex items-center gap-1.5 text-muted-foreground" role="status">
          <Loader2 className="size-3.5 animate-spin" />
          正在读取当前内容与历史快照…
        </p>
      ) : loadError ? (
        <p className="text-destructive" role="alert">{loadError}</p>
      ) : revisions.length === 0 ? (
        <p className="text-muted-foreground">该条目目前没有可对照的历史快照。</p>
      ) : (
        <>
          {revisions.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="选择要对照的历史版本">
              {revisions.slice(0, 6).map((rev, idx) => {
                const active = rev.id === selected?.id;
                const actor = CHANGED_BY_LABELS[rev.changedBy] ?? (rev.changedBy || "历史快照");
                const time = formatRevisionTime(rev.createdAt);
                const isBoundPreWrite = Boolean(preferredRevisionId && rev.id === preferredRevisionId);
                return (
                  <Button
                    key={rev.id}
                    type="button"
                    variant={active ? "secondary" : "outline"}
                    className="tabular-nums"
                    data-testid={`history-revision-option-${idx}`}
                    onClick={() => {
                      setSelectedRevisionId(rev.id);
                      setConfirmingRestore(false);
                      setRestoreError("");
                    }}
                  >
                    {rev.snapshotVersion !== null ? `v${rev.snapshotVersion} · ` : ""}
                    {isBoundPreWrite ? "本次写前快照" : actor}
                    {time ? ` (${time})` : ""}
                  </Button>
                );
              })}
            </div>
          ) : null}

          <div className="grid gap-2 sm:grid-cols-2">
            <div className="flex flex-col gap-1 rounded border border-border/60 bg-muted/25 p-2" data-testid="compare-current-pane">
              <div className="flex items-center justify-between gap-1 font-medium text-foreground">
                <span>当前生效内容</span>
                {liveEntry?.version !== null && liveEntry?.version !== undefined ? (
                  <Badge variant="outline" className="tabular-nums">v{liveEntry.version}</Badge>
                ) : null}
              </div>
              <p className="max-h-32 overflow-y-auto whitespace-pre-wrap text-muted-foreground">
                {liveEntry ? (liveEntry.contentMd || "（空正文）") : "（请在设定面板查看最新完整内容）"}
              </p>
              {liveFieldsText ? (
                <p className="border-t border-border/50 pt-1 text-muted-foreground">{liveFieldsText}</p>
              ) : null}
            </div>

            {selected ? (
              <div className="flex flex-col gap-1 rounded border border-border/60 bg-muted/10 p-2" data-testid="compare-revision-pane">
                <div className="flex items-center justify-between gap-1 font-medium text-foreground">
                  <span>
                    {preferredRevisionId && selected.id === preferredRevisionId ? "本次写前快照" : "所选历史快照"}
                  </span>
                  {selected.snapshotVersion !== null ? (
                    <Badge variant="outline" className="tabular-nums">v{selected.snapshotVersion}</Badge>
                  ) : null}
                </div>
                <p className="max-h-32 overflow-y-auto whitespace-pre-wrap text-muted-foreground">
                  {selected.contentMd || "（空正文）"}
                </p>
                {selectedFieldsText ? (
                  <p className="border-t border-border/50 pt-1 text-muted-foreground">{selectedFieldsText}</p>
                ) : null}
              </div>
            ) : null}
          </div>

          {restoredDone ? (
            <Badge variant="secondary" data-testid="manual-restore-done">
              <CheckCircle2 data-icon="inline-start" />
              已恢复到所选历史版本（原最新内容已留存进历史）
            </Badge>
          ) : selected && !canManualRestore ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-muted-foreground" data-testid="manual-restore-missing-version">
                暂时读不到当前条目的最新版本号，为保护你的内容未开放直接覆盖；可刷新对比或在设定面板查看。
              </span>
              <Button type="button" variant="outline" onClick={() => void loadComparison()} data-testid="reload-history-compare">
                重新读取
              </Button>
            </div>
          ) : selected ? (
            confirmingRestore ? (
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-muted/30 px-2.5 py-2"
                data-testid="manual-restore-confirm-bar"
              >
                <span className="text-foreground">
                  确认用该历史快照替换当前内容？当前内容会自动保存为新历史记录，不会丢失。
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={restoring}
                    data-testid="manual-restore-cancel"
                    onClick={() => setConfirmingRestore(false)}
                  >
                    保留当前内容
                  </Button>
                  <Button
                    type="button"
                    variant="default"
                    disabled={restoring}
                    data-testid="manual-restore-confirm"
                    onClick={() => void handleConfirmManualRestore()}
                  >
                    {restoring ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
                    确认恢复此版本
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-muted-foreground">核对无误后可手动恢复；恢复前不会改动你的当前版本。</span>
                <Button
                  type="button"
                  variant="outline"
                  data-testid="manual-restore-trigger"
                  onClick={() => {
                    setRestoreError("");
                    setConfirmingRestore(true);
                  }}
                >
                  <RotateCcw className="size-3.5" />
                  恢复到此历史版本
                </Button>
              </div>
            )
          ) : null}

          {restoreError ? <p className="text-destructive" role="alert">{restoreError}</p> : null}
        </>
      )}
    </div>
  );
}
