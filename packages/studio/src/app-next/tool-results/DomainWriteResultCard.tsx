/**
 * 领域写类工具统一结果卡（T2.3）：jingwei.write / hooks.manage / chapter.discard_range /
 * style.manage / mechanism.distill / writing.method 不再展示生硬 JSON 折叠块。
 *
 * 可撤销的写类卡片提供「撤销本次修改」按钮：
 * - 经纬/伏笔条目：回滚到写入前的最新修订快照（jingwei_revision 记的是写前状态）；
 * - 撤销成功后派发写作进度事件，左中栏按 T2.2 总线自动热刷新。
 * 撤销走宿主 runtimeJson（同源 Runtime API），不依赖模型在场。
 */
import { useState } from "react";
import { ArchiveRestore, CheckCircle2, FileText, Landmark, Link2, PenLine, Scissors, Undo2, XCircle } from "lucide-react";

import { dispatchWritingProgress } from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench/writing-progress-event";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";

import { runtimeJson } from "../runtime/auth";
import { buildBookScopedApiPath } from "../backend-contract/api-paths";
import {
  asRecord,
  getNumber,
  getString,
  getToolResultData,
  type ToolResultRendererContext,
} from "./types";

type UndoState = "idle" | "working" | "done" | "failed";

const ACTION_LABELS: Record<string, string> = {
  created: "新建",
  updated: "更新",
  deleted: "删除",
  retired: "退役",
  reverted: "回滚",
  plant: "埋设",
  payoff: "兑现",
  set: "切换",
};

function readEntryIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** 查询条目修订历史，取最新一条（写前快照）；无修订（例如新建条目）返回 null。 */
export async function fetchLatestRevisionId(bookId: string, entryId: string): Promise<string | null> {
  const payload = await runtimeJson<{ revisions?: ReadonlyArray<{ id?: unknown; created_at?: unknown }> }>(
    buildBookScopedApiPath(bookId, "jingwei", "entries", entryId, "revisions"),
  );
  const rows = Array.isArray(payload?.revisions) ? payload.revisions : [];
  const sorted = [...rows].sort((a, b) => Number(b.created_at ?? 0) - Number(a.created_at ?? 0));
  const latest = sorted[0];
  return latest && typeof latest.id === "string" && latest.id ? latest.id : null;
}

/** 撤销一次经纬/伏笔写入：回滚到写前修订快照。 */
export async function revertEntryToLatestRevision(bookId: string, entryId: string): Promise<boolean> {
  const revisionId = await fetchLatestRevisionId(bookId, entryId);
  if (!revisionId) return false;
  const payload = await runtimeJson<{ ok?: boolean }>(
    buildBookScopedApiPath(bookId, "jingwei", "entries", entryId, "revert"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ revisionId }),
    },
  );
  return payload?.ok === true;
}

/** 撤销一次写作法切换：PUT 回原写作法。 */
async function restoreWritingMethod(bookId: string, methodId: string): Promise<boolean> {
  const payload = await runtimeJson<{ error?: unknown }>(
    buildBookScopedApiPath(bookId, "writing-method"),
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ methodId }),
    },
  );
  return payload != null && payload.error == null;
}

function UndoMethodButton({ bookId, previousMethodId, previousMethodName }: {
  readonly bookId: string;
  readonly previousMethodId: string;
  readonly previousMethodName?: string;
}) {
  const [state, setState] = useState<UndoState>("idle");
  const [message, setMessage] = useState("");
  if (state === "done") {
    return (
      <Badge variant="secondary" data-testid="undo-write-done">
        <CheckCircle2 data-icon="inline-start" />
        已切回原写作法
      </Badge>
    );
  }
  return (
    <span className="inline-flex items-center gap-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={state === "working"}
        data-testid="undo-write-button"
        onClick={() => {
          setState("working");
          void (async () => {
            try {
              if (!(await restoreWritingMethod(bookId, previousMethodId))) {
                throw new Error("切回原写作法没有成功，请稍后再试。");
              }
              setState("done");
              dispatchWritingProgress({ reason: "undo-write", bookId, scopes: ["settings", "outline", "prep"] });
            } catch (error) {
              setState("failed");
              setMessage(error instanceof Error ? error.message : "撤销失败，请稍后重试。");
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

function UndoButton({ bookId, entryIds, label }: { readonly bookId: string; readonly entryIds: readonly string[]; readonly label: string }) {
  const [state, setState] = useState<UndoState>("idle");
  const [message, setMessage] = useState("");
  if (entryIds.length === 0) return null;
  if (state === "done") {
    return (
      <Badge variant="secondary" data-testid="undo-write-done">
        <CheckCircle2 data-icon="inline-start" />
        已撤销，回到修改前的样子
      </Badge>
    );
  }
  return (
    <span className="inline-flex items-center gap-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={state === "working"}
        data-testid="undo-write-button"
        onClick={() => {
          setState("working");
          void (async () => {
            try {
              let okCount = 0;
              for (const entryId of entryIds) {
                if (await revertEntryToLatestRevision(bookId, entryId)) okCount += 1;
              }
              if (okCount === 0) throw new Error("这条修改没有可回滚的历史版本（新建的内容无法通过回滚撤销）。");
              setState("done");
              dispatchWritingProgress({ reason: "undo-write", bookId, scopes: ["jingwei", "hooks", "world-map", "outline", "memory"] });
            } catch (error) {
              setState("failed");
              setMessage(error instanceof Error ? error.message : "撤销失败，请稍后重试。");
            }
          })();
        }}
      >
        <Undo2 className="size-3.5" />
        {state === "working" ? "正在撤销…" : label}
      </Button>
      {state === "failed" ? <span className="text-xs text-destructive" role="alert">{message}</span> : null}
    </span>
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
      size="sm"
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

/** 统一结果卡：摘要 + 关键计数 + 深链跳转 + 撤销按钮。 */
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

  const bookId = getString(payload.bookId) || getString(asRecord(payload.book)?.id);
  const actionRaw = getString(payload.action);
  const actionLabel = ACTION_LABELS[actionRaw] ?? "";
  const entryIds = [
    ...(getString(payload.entryId) ? [getString(payload.entryId)] : []),
    // hooks.manage 的伏笔 ID 就是经纬条目 ID（伏笔的权威存储是经纬条目）。
    ...(getString(payload.hookId) ? [getString(payload.hookId)] : []),
    ...readEntryIds(payload.entryIds),
  ].filter((id, index, all) => id && all.indexOf(id) === index);
  const title = getString(payload.title);

  // 深链目标：按工具类型挑能定位的页面。
  let deepLink: { artifact: { kind: string; id: string; title?: string }; label: string } | null = null;
  if (!failed) {
    if ((canonical === "jingwei.write" || canonical === "hooks.manage") && entryIds.length > 0) {
      deepLink = canonical === "hooks.manage"
        ? { artifact: { kind: "workbench-deep-link", id: `foreshadow:${entryIds[0]}`, title: title || "伏笔" }, label: "在伏笔中心查看" }
        : { artifact: { kind: "workbench-deep-link", id: `jingwei-entry:${entryIds[0]}`, title: title || "设定条目" }, label: "查看这条设定" };
    } else if (canonical === "style.manage") {
      deepLink = { artifact: { kind: "workbench-deep-link", id: "style-preset", title: "文风预设" }, label: "打开文风预设" };
    } else if (canonical === "mechanism.distill") {
      deepLink = { artifact: { kind: "workbench-deep-link", id: "mechanism", title: "桥段套路卡" }, label: "查看桥段套路卡" };
    } else if (canonical === "writing.method") {
      deepLink = { artifact: { kind: "workbench-deep-link", id: "outline-volume", title: "大纲总览" }, label: "看看大纲怎么排" };
    }
  }

  // 撤销按钮只给后端真有撤销能力的写操作，不伪造：
  // - 经纬条目更新（写前快照已入修订历史，回滚即撤销）；
  // - 伏笔兑现（字段更新路径同样记修订）。
  // 新建条目没有可回退的历史版本，删除/丢弃已归档的内容无法经修订还原，都不给按钮。
  const undoableEntries = !failed && bookId
    && ((canonical === "jingwei.write" && (actionRaw === "updated" || actionRaw === "update"))
      || (canonical === "hooks.manage" && actionRaw === "payoff"));
  // 写作法切换：PUT /writing-method 切回原写作法（结果里带 previousMethodId 才可撤销）。
  const previousMethodId = getString(payload.previousMethodId);
  const undoableMethod = !failed && bookId && canonical === "writing.method" && actionRaw === "set" && previousMethodId;

  // 关键计数行（只展示真实返回的数字）。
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
          <CardAction className="text-xs text-muted-foreground">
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
      {!failed && (deepLink || undoableEntries || undoableMethod) ? (
        <>
          <Separator />
          <CardFooter className="flex flex-wrap items-center gap-2">
            {deepLink ? <DeepLinkOpenButton context={context} artifact={deepLink.artifact} label={deepLink.label} /> : null}
            {undoableEntries && entryIds.length > 0 ? <UndoButton bookId={bookId} entryIds={entryIds} label="撤销本次修改" /> : null}
            {undoableMethod ? (
              <UndoMethodButton
                bookId={bookId}
                previousMethodId={previousMethodId}
                {...(getString(payload.previousMethodName) ? { previousMethodName: getString(payload.previousMethodName) } : {})}
              />
            ) : null}
          </CardFooter>
        </>
      ) : null}
    </Card>
  );
}
