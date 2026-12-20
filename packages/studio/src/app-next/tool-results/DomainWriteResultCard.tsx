/**
 * 领域写类工具统一结果卡（T2.3 / A0.1）：jingwei.write / hooks.manage / chapter.discard_range /
 * style.manage / mechanism.distill / writing.method。
 */
import { useState } from "react";
import {
  ArchiveRestore,
  CheckCircle2,
  FileText,
  History,
  Landmark,
  Link2,
  PenLine,
  Scissors,
  Undo2,
  XCircle,
} from "lucide-react";

import { dispatchWritingProgress } from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench/writing-progress-event";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";

import { HistoryComparePanel } from "./DomainWriteResultCardHistory";
import {
  ACTION_LABELS,
  UNDO_PROGRESS_SCOPES,
  friendlyMethodUndoError,
  parseDomainWriteItems,
  resolveTrustedBookId,
  restoreWritingMethod,
  revertEntryWithCredentials,
  skipReasonForAction,
  type DomainWriteEntryItem,
} from "./DomainWriteResultCardModel";
import {
  asRecord,
  getNumber,
  getString,
  getToolResultData,
  type ToolResultRendererContext,
} from "./types";

export {
  parseDomainWriteItems,
  resolveTrustedBookId,
  restoreWritingMethod,
  revertEntryWithCredentials,
  type DomainWriteEntryItem,
  type EntryRevertOutcome,
  type EntryUndoCredentials,
} from "./DomainWriteResultCardModel";

type UndoState = "idle" | "working" | "done" | "partial" | "conflict" | "failed";

interface BatchUndoItemOutcome {
  readonly item: DomainWriteEntryItem;
  readonly status: "reverted" | "skipped" | "conflict" | "failed";
  readonly badge: string;
  readonly detail: string;
  readonly allowCompare: boolean;
}

function UndoMethodSection({
  bookId,
  previousMethodId,
  expectedMethodId,
  previousMethodName,
}: {
  readonly bookId: string;
  readonly previousMethodId: string;
  readonly expectedMethodId: string;
  readonly previousMethodName?: string;
}) {
  const [state, setState] = useState<UndoState>("idle");
  const [message, setMessage] = useState("");

  if (!expectedMethodId) {
    return (
      <span className="text-xs text-muted-foreground" data-testid="undo-missing-credentials">
        旧记录缺少切换后写作法凭据，未提供自动切回；请在大纲或作品设置中核对。
      </span>
    );
  }

  if (state === "done") {
    return (
      <Badge variant="secondary" data-testid="undo-write-done">
        <CheckCircle2 data-icon="inline-start" />
        已切回原写作法
      </Badge>
    );
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="outline"
        disabled={state === "working"}
        data-testid="undo-write-button"
        onClick={() => {
          setState("working");
          setMessage("");
          void (async () => {
            try {
              await restoreWritingMethod(bookId, previousMethodId, expectedMethodId);
              setState("done");
              dispatchWritingProgress({ reason: "undo-write", bookId, scopes: ["settings", "outline", "prep"] });
            } catch (error) {
              setState("failed");
              setMessage(friendlyMethodUndoError(error));
            }
          })();
        }}
      >
        <Undo2 className="size-3.5" />
        {state === "working" ? "正在撤销…" : `撤销，切回「${previousMethodName || previousMethodId}」`}
      </Button>
      {state === "failed" ? <span className="text-xs text-destructive" role="alert">{message}</span> : null}
    </span>
  );
}

function UndoEntriesSection({
  bookId,
  items,
  label,
}: {
  readonly bookId: string;
  readonly items: readonly DomainWriteEntryItem[];
  readonly label: string;
}) {
  const [state, setState] = useState<UndoState>("idle");
  const [message, setMessage] = useState("");
  const [outcomes, setOutcomes] = useState<readonly BatchUndoItemOutcome[]>([]);
  const [compareTarget, setCompareTarget] = useState<{
    readonly entryId: string;
    readonly title: string;
    readonly preferredRevisionId?: string;
  } | null>(null);

  const credentialedItems = items.filter((item) => item.undoCandidate && item.credentials !== null);
  const missingCredentialItems = items.filter((item) => item.undoCandidate && item.credentials === null);
  const isBatch = items.length > 1;

  if (credentialedItems.length === 0 && missingCredentialItems.length === 0) {
    return null;
  }

  if (credentialedItems.length === 0) {
    const primaryTarget = missingCredentialItems[0]!;
    return (
      <div className="flex w-full flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground" data-testid="undo-missing-credentials">
            旧记录缺少写前版本凭据，为保护后续修改不自动回退。
          </span>
          {missingCredentialItems.map((target, index) => (
            <Button
              key={target.entryId}
              type="button"
              variant="outline"
              data-testid={index === 0 ? "compare-history-button" : `compare-history-button-${target.entryId}`}
              aria-expanded={compareTarget?.entryId === target.entryId}
              onClick={() =>
                setCompareTarget((current) =>
                  current?.entryId === target.entryId
                    ? null
                    : { entryId: target.entryId, title: target.title },
                )
              }
            >
              <History className="size-3.5" />
              {missingCredentialItems.length > 1 && target.title ? `对比「${target.title}」历史` : "对比历史版本"}
            </Button>
          ))}
        </div>
        {compareTarget ? (
          <HistoryComparePanel
            bookId={bookId}
            entryId={compareTarget.entryId}
            entryTitle={compareTarget.title || primaryTarget.title}
            onClose={() => setCompareTarget(null)}
          />
        ) : null}
      </div>
    );
  }

  const handleUndo = () => {
    setState("working");
    setMessage("");
    void (async () => {
      const resolved = new Array<BatchUndoItemOutcome>(items.length);
      let revertedCount = 0;
      let skippedCount = 0;
      let failedOrConflictCount = 0;

      // 逆序执行网络回退，使同批内针对同一条目的连续修改先撤后一步；展示仍保持原顺序。
      for (let idx = items.length - 1; idx >= 0; idx -= 1) {
        const item = items[idx]!;
        if (!item.undoCandidate) {
          skippedCount += 1;
          resolved[idx] = {
            item,
            status: "skipped",
            badge: "已跳过",
            detail: skipReasonForAction(item.action),
            allowCompare: false,
          };
          continue;
        }
        if (!item.credentials) {
          skippedCount += 1;
          resolved[idx] = {
            item,
            status: "skipped",
            badge: "已跳过",
            detail: "缺少写前版本凭据，未自动覆盖",
            allowCompare: true,
          };
          continue;
        }
        const res = await revertEntryWithCredentials(bookId, item.entryId, item.credentials);
        if (res.status === "reverted") {
          revertedCount += 1;
          resolved[idx] = {
            item,
            status: "reverted",
            badge: "已撤销",
            detail: "已回退到本次写入前的状态",
            allowCompare: false,
          };
        } else if (res.status === "conflict") {
          failedOrConflictCount += 1;
          resolved[idx] = {
            item,
            status: "conflict",
            badge: "未覆盖",
            detail: res.message,
            allowCompare: true,
          };
        } else {
          failedOrConflictCount += 1;
          resolved[idx] = {
            item,
            status: "failed",
            badge: "失败",
            detail: res.message,
            allowCompare: true,
          };
        }
      }

      setOutcomes(resolved);
      if (revertedCount > 0) {
        dispatchWritingProgress({ reason: "undo-write", bookId, scopes: [...UNDO_PROGRESS_SCOPES] });
      }

      if (!isBatch) {
        const single = resolved[0]!;
        if (single.status === "reverted") {
          setState("done");
          return;
        }
        setState(single.status === "conflict" ? "conflict" : "failed");
        setMessage(single.detail);
        return;
      }

      if (revertedCount === items.length) {
        setState("done");
      } else if (revertedCount > 0) {
        setState("partial");
        setMessage(`成功 ${revertedCount} 条，跳过 ${skippedCount} 条，未覆盖/失败 ${failedOrConflictCount} 条。`);
      } else {
        const hasConflict = resolved.some((entry) => entry.status === "conflict");
        setState(hasConflict ? "conflict" : "failed");
        setMessage(`成功 0 条，跳过 ${skippedCount} 条，未覆盖/失败 ${failedOrConflictCount} 条。`);
      }
    })();
  };

  if (!isBatch && state === "done") {
    return (
      <Badge variant="secondary" data-testid="undo-write-done">
        <CheckCircle2 data-icon="inline-start" />
        已撤销，回到修改前的样子
      </Badge>
    );
  }

  const singleItem = !isBatch ? items[0]! : null;

  return (
    <div className="flex w-full flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {state === "done" ? (
          <Badge variant="secondary" data-testid="undo-write-done">
            <CheckCircle2 data-icon="inline-start" />
            已全部撤销（共 <span className="tabular-nums">{items.length}</span> 条）
          </Badge>
        ) : state === "partial" ? (
          <Badge variant="outline" className="tabular-nums" data-testid="undo-write-partial">
            部分完成：{message}
          </Badge>
        ) : state === "conflict" ? null : (
          <Button
            type="button"
            variant="outline"
            disabled={state === "working"}
            data-testid="undo-write-button"
            onClick={handleUndo}
          >
            <Undo2 className="size-3.5" />
            {state === "working" ? "正在撤销…" : label}
          </Button>
        )}

        {(state === "conflict" || state === "failed") && message ? (
          <span className="text-xs text-destructive" role="alert">{message}</span>
        ) : null}

        {singleItem && (state === "conflict" || state === "failed") ? (
          <Button
            type="button"
            variant="outline"
            data-testid="compare-history-button"
            aria-expanded={compareTarget?.entryId === singleItem.entryId}
            onClick={() =>
              setCompareTarget((current) =>
                current?.entryId === singleItem.entryId
                  ? null
                  : {
                      entryId: singleItem.entryId,
                      title: singleItem.title,
                      ...(singleItem.credentials?.writeBeforeRevisionId
                        ? { preferredRevisionId: singleItem.credentials.writeBeforeRevisionId }
                        : {}),
                    },
              )
            }
          >
            <History className="size-3.5" />
            对比历史版本
          </Button>
        ) : null}
      </div>

      {isBatch && outcomes.length > 0 ? (
        <ul className="flex flex-col gap-1.5 text-xs" data-testid="undo-batch-results">
          {outcomes.map((outcome, index) => {
            const firstCompareIndex = outcomes.findIndex((candidate) => candidate.allowCompare);
            const compareTestId = index === firstCompareIndex
              ? "compare-history-button"
              : `compare-history-button-${outcome.item.entryId}`;
            return (
              <li
                key={`${outcome.item.entryId}-${index}`}
                data-testid={`undo-batch-item-${outcome.item.entryId}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/60 bg-background/60 px-2.5 py-1.5"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <Badge
                    variant={outcome.status === "reverted" ? "secondary" : "outline"}
                    className={outcome.status === "conflict" || outcome.status === "failed" ? "border-destructive/40 text-destructive" : ""}
                  >
                    {outcome.badge}
                  </Badge>
                  <span className="font-medium text-foreground">
                    {outcome.item.title || outcome.item.entryId}
                  </span>
                  <span className="text-muted-foreground">{outcome.detail}</span>
                </div>
                {outcome.allowCompare ? (
                  <Button
                    type="button"
                    variant="outline"
                    data-testid={compareTestId}
                    aria-expanded={compareTarget?.entryId === outcome.item.entryId}
                    onClick={() =>
                      setCompareTarget((current) =>
                        current?.entryId === outcome.item.entryId
                          ? null
                          : {
                              entryId: outcome.item.entryId,
                              title: outcome.item.title,
                              ...(outcome.item.credentials?.writeBeforeRevisionId
                                ? { preferredRevisionId: outcome.item.credentials.writeBeforeRevisionId }
                                : {}),
                            },
                      )
                    }
                  >
                    <History className="size-3.5" />
                    对比历史版本
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {compareTarget ? (
        <HistoryComparePanel
          bookId={bookId}
          entryId={compareTarget.entryId}
          entryTitle={compareTarget.title}
          {...(compareTarget.preferredRevisionId ? { preferredRevisionId: compareTarget.preferredRevisionId } : {})}
          onClose={() => setCompareTarget(null)}
          onRestored={() => {
            if (!isBatch) setState("done");
          }}
        />
      ) : null}
    </div>
  );
}

function DeepLinkOpenButton({ context, artifact, label }: {
  readonly context: ToolResultRendererContext;
  readonly artifact: { kind: string; id: string; title?: string; metadata?: Record<string, unknown> };
  readonly label: string;
}) {
  if (!context.onOpenArtifact) return null;
  return (
    <Button
      type="button"
      variant="secondary"
      data-testid="deep-link-open-button"
      onClick={() => context.onOpenArtifact?.(artifact)}
    >
      <Link2 className="size-3.5" />
      {label}
    </Button>
  );
}

const TOOL_PRESENTATION: Record<string, { icon: typeof FileText; title: string }> = {
  "jingwei.write": { icon: PenLine, title: "设定条目变更" },
  "hooks.manage": { icon: Landmark, title: "伏笔变更" },
  "chapter.discard_range": { icon: Scissors, title: "整段丢弃" },
  "style.manage": { icon: FileText, title: "文风预设变更" },
  "mechanism.distill": { icon: ArchiveRestore, title: "机制提炼" },
  "writing.method": { icon: FileText, title: "写作法切换" },
};

function canonicalToolName(raw: string): string {
  return raw.replace(/^([a-z]+)_/u, "$1.");
}

/** 统一结果卡：摘要 + 关键计数 + 深链跳转 + 精确撤销与安全历史对比。 */
export function DomainWriteResultCard(context: ToolResultRendererContext) {
  const wrapper = asRecord(context.result);
  const data = asRecord(getToolResultData(context.result));
  const payload = data ?? wrapper;
  if (!payload) return null;

  const canonical = canonicalToolName(context.toolName);
  const presentation = TOOL_PRESENTATION[canonical] ?? TOOL_PRESENTATION["jingwei.write"]!;
  const Icon = presentation.icon;
  const failed = wrapper?.ok === false || payload.ok === false;
  const summary = getString(payload.summary) || getString(wrapper?.summary);
  const errorText = failed ? getString(payload.error) || getString(payload.summary) || getString(wrapper?.error) : "";

  const bookId = resolveTrustedBookId(context.bookId, payload);
  const actionRaw = getString(payload.action).trim();
  const items = !failed ? parseDomainWriteItems(canonical, payload, bookId) : [];
  const isBatchEntries = items.length > 1;
  const actionLabel = isBatchEntries ? `批量（${items.length} 条）` : (ACTION_LABELS[actionRaw] ?? "");
  const title = isBatchEntries ? "" : getString(payload.title);

  let deepLink: { artifact: { kind: string; id: string; title?: string }; label: string } | null = null;
  if (!failed) {
    if ((canonical === "jingwei.write" || canonical === "hooks.manage") && items.length > 0) {
      const first = items[0]!;
      deepLink = canonical === "hooks.manage"
        ? { artifact: { kind: "workbench-deep-link", id: `foreshadow:${first.entryId}`, title: first.title || title || "伏笔" }, label: "在伏笔中心查看" }
        : { artifact: { kind: "workbench-deep-link", id: `jingwei-entry:${first.entryId}`, title: first.title || title || "设定条目" }, label: "查看这条设定" };
    } else if (canonical === "style.manage") {
      deepLink = { artifact: { kind: "workbench-deep-link", id: "style-preset", title: "文风预设" }, label: "打开文风预设" };
    } else if (canonical === "mechanism.distill") {
      deepLink = { artifact: { kind: "workbench-deep-link", id: "mechanism", title: "桥段套路卡" }, label: "查看桥段套路卡" };
    } else if (canonical === "writing.method") {
      deepLink = { artifact: { kind: "workbench-deep-link", id: "outline-volume", title: "大纲总览" }, label: "看看大纲怎么排" };
    }
  }

  const hasUndoCandidateEntries = !failed && Boolean(bookId) && items.some((item) => item.undoCandidate);

  const previousMethodId = getString(payload.previousMethodId).trim();
  const expectedMethodId = (getString(asRecord(payload.method)?.id) || getString(payload.methodId)).trim();
  const hasMethodUndoSection = !failed && Boolean(bookId) && canonical === "writing.method" && actionRaw === "set" && Boolean(previousMethodId);

  const counters: Array<[string, number]> = [];
  for (const [key, label] of [
    ["planted", "新埋"],
    ["ripened", "成熟"],
    ["resolved", "回收"],
    ["deletedChapters", "丢弃章节"],
    ["deletedEvents", "清理事件"],
    ["deletedFacts", "清理事实"],
    ["cards", "套路卡"],
    ["rules", "规则"],
  ] as const) {
    const value = getNumber(payload[key]);
    if (value !== null && value > 0) counters.push([label, value]);
  }

  const hasFooterContent = !failed && Boolean(context.onOpenArtifact && deepLink)
    || hasUndoCandidateEntries
    || hasMethodUndoSection;

  return (
    <Card data-testid={`tool-result-domain-write-${canonical.replace(/\W/gu, "-")}`} size="sm">
      <CardHeader>
        <CardTitle className="flex min-w-0 items-center gap-2">
          {failed ? <XCircle className="size-4 text-destructive" /> : <Icon className="size-4 text-primary" />}
          <span className="min-w-0">
            {presentation.title}
            {actionLabel ? ` · ${actionLabel}` : ""}
            {title ? `「${title}」` : ""}
          </span>
        </CardTitle>
        {canonical === "chapter.discard_range" && getNumber(payload.fromChapter) !== null ? (
          <CardAction className="text-xs text-muted-foreground tabular-nums">
            第 {getNumber(payload.fromChapter)}–{getNumber(payload.toChapter)} 章
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-2.5">
        {failed ? (
          <p className="whitespace-pre-wrap text-xs text-destructive" data-testid="domain-write-error">
            {errorText || "这次修改没有成功，没有改动任何内容。"}
          </p>
        ) : (
          <>
            {summary ? <p className="whitespace-pre-wrap text-xs text-muted-foreground" data-testid="domain-write-summary">{summary}</p> : null}
            {counters.length > 0 ? (
              <div className="flex flex-wrap gap-1.5" data-testid="domain-write-counters">
                {counters.map(([label, count]) => (
                  <Badge key={label} variant="outline" className="tabular-nums">{label} {count}</Badge>
                ))}
              </div>
            ) : null}
            {canonical === "chapter.discard_range" ? (
              <p className="text-xs text-muted-foreground">
                正文已移入 chapters/_discarded 归档目录；如需找回，让叙述者从归档恢复。
              </p>
            ) : null}
          </>
        )}
      </CardContent>
      {hasFooterContent ? (
        <>
          <Separator />
          <CardFooter className="flex flex-wrap items-center gap-2">
            {deepLink ? <DeepLinkOpenButton context={context} artifact={deepLink.artifact} label={deepLink.label} /> : null}
            {hasUndoCandidateEntries ? (
              <UndoEntriesSection
                bookId={bookId}
                items={items}
                label={isBatchEntries ? "撤销本次可回退修改" : "撤销本次修改"}
              />
            ) : null}
            {hasMethodUndoSection ? (
              <UndoMethodSection
                bookId={bookId}
                previousMethodId={previousMethodId}
                expectedMethodId={expectedMethodId}
                {...(getString(payload.previousMethodName) ? { previousMethodName: getString(payload.previousMethodName) } : {})}
              />
            ) : null}
          </CardFooter>
        </>
      ) : null}
    </Card>
  );
}
