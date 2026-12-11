/**
 * 立书五步待对齐提醒条。
 *
 * 挂在章节目录底部入口上方（不挤压稿纸）：上游内容改过时温和提醒作者
 * 下游可能需要跟着核对。只在有待对齐项时渲染，没有时完全不占地方。
 *
 * 交互：
 * - 默认一行摘要（「主角改过了，卷纲节拍可能需要跟着核对」），点开就地展开清单；
 * - 每项两个动作：「标记已对齐」直接清提醒；「让叙述者帮我核对」把一句
 *   只追问不改稿的指令送进叙述者；
 * - 绝不自动调 AI 改作者手稿。
 */

import { useCallback, useEffect, useState } from "react";
import { ChevronDown, MessageCircleQuestion, TriangleAlert } from "lucide-react";

import { cn } from "@/lib/utils";
import { toast } from "@/components/ui/toast";
import {
  BOOK_CREATION_CHANGED_EVENT,
  fetchBookCreationState,
  markBookCreationStepAligned,
  type BookCreationFetchImpl,
  type BookCreationReminderLite,
} from "./book-creation-client";

export interface BookCreationReminderBarProps {
  readonly bookId?: string;
  readonly fetchImpl?: BookCreationFetchImpl;
  readonly onSendToNarrator?: (message: string) => Promise<void> | void;
}

function buildCheckMessage(reminder: BookCreationReminderLite, stepLabels: Readonly<Record<string, string>>): string {
  const upstreamLabels = reminder.upstreamSteps.map((step) => stepLabels[step] ?? step).join("、");
  return [
    `「${upstreamLabels}」最近改过，${reminder.summary}`,
    `请对照最新改动，帮我核对「${reminder.stepLabel}」里哪些内容可能需要跟着调整。`,
    "只指出不一致之处并向我提问，不要替我改稿，更不要直接改设定或正文。",
  ].join("\n");
}

export function BookCreationReminderBar({ bookId, fetchImpl, onSendToNarrator }: BookCreationReminderBarProps) {
  const [reminders, setReminders] = useState<readonly BookCreationReminderLite[]>([]);
  const [stepLabels, setStepLabels] = useState<Readonly<Record<string, string>>>({});
  const [expanded, setExpanded] = useState(false);
  const [busyStep, setBusyStep] = useState<string | null>(null);

  const reload = useCallback(() => {
    if (!bookId) return;
    fetchBookCreationState(bookId, { ...(fetchImpl ? { fetchImpl } : {}) })
      .then((data) => {
        setReminders(data.reminders ?? []);
        setStepLabels(data.stepLabels ?? {});
      })
      // 提醒条是辅助性内容：读取失败时静默隐藏，绝不用错误打断写作。
      .catch(() => {
        setReminders([]);
      });
  }, [bookId, fetchImpl]);

  useEffect(() => {
    reload();
    const handler = () => reload();
    window.addEventListener(BOOK_CREATION_CHANGED_EVENT, handler);
    return () => window.removeEventListener(BOOK_CREATION_CHANGED_EVENT, handler);
  }, [reload]);

  if (!bookId || reminders.length === 0) return null;

  const count = reminders.length;
  const first = reminders[0];
  const firstUpstreamLabels = first.upstreamSteps.map((step) => stepLabels[step] ?? step).join("、");
  const summaryText = count === 1
    ? `「${firstUpstreamLabels}」改过了，「${first.stepLabel}」可能需要跟着核对`
    : `「${firstUpstreamLabels}」改过了，「${first.stepLabel}」等 ${count} 处可能需要跟着核对`;

  return (
    <div
      className="rounded-md border border-warning/35 bg-warning/10 px-2 py-1.5"
      data-testid="book-creation-reminder-bar"
    >
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        className="flex min-h-8 w-full items-center gap-1.5 rounded-sm text-left text-2xs text-foreground transition-colors duration-150 ease-out hover:text-primary motion-reduce:transition-none"
      >
        <TriangleAlert className="size-3.5 shrink-0 text-warning" strokeWidth={1.8} />
        <span className="min-w-0 flex-1 leading-snug">{summaryText}</span>
        <ChevronDown
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-out motion-reduce:transition-none",
            expanded && "rotate-180",
          )}
        />
      </button>
      {expanded ? (
        <ul className="mt-1 space-y-1.5 border-t border-warning/25 pt-1.5">
          {reminders.map((reminder) => {
            const upstreamLabels = reminder.upstreamSteps.map((step) => stepLabels[step] ?? step).join("、");
            const busy = busyStep === reminder.step;
            return (
              <li key={reminder.step} className="space-y-1 rounded-sm bg-card/60 px-2 py-1.5">
                <p className="text-2xs leading-snug text-foreground">
                  <span className="font-medium">「{reminder.stepLabel}」</span>
                  <span className="text-muted-foreground">：上游「{upstreamLabels}」有新改动</span>
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={busy}
                    data-testid={`reminder-align-${reminder.step}`}
                    onClick={() => {
                      if (!bookId) return;
                      setBusyStep(reminder.step);
                      void markBookCreationStepAligned(bookId, reminder.step, { ...(fetchImpl ? { fetchImpl } : {}) })
                        .then((data) => setReminders(data.reminders ?? []))
                        .catch(() => reload())
                        .finally(() => setBusyStep(null));
                    }}
                    className="min-h-8 rounded-md bg-muted/70 px-2 text-2xs text-foreground transition-colors duration-150 ease-out hover:bg-muted disabled:opacity-50 motion-reduce:transition-none"
                  >
                    {busy ? "处理中…" : "我已核对，标记已对齐"}
                  </button>
                  {onSendToNarrator ? (
                    <button
                      type="button"
                      data-testid={`reminder-ask-${reminder.step}`}
                      onClick={async () => {
                        try { await onSendToNarrator(buildCheckMessage(reminder, stepLabels)); }
                        catch (error) { toast(error instanceof Error ? error.message : "未能发送核对请求，请重试。", "error"); }
                      }}
                      className="inline-flex min-h-8 items-center gap-1 rounded-md px-2 text-2xs text-primary transition-colors duration-150 ease-out hover:bg-primary/10 motion-reduce:transition-none"
                    >
                      <MessageCircleQuestion className="size-3" strokeWidth={1.8} />
                      让叙述者帮我核对
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
