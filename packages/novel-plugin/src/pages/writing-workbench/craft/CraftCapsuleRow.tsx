/**
 * 规律胶囊行（CraftCapsuleRow / CraftCapsuleSection）。
 *
 * 挂在立书与大纲的输入处：默认只露一行大白话标题（克制的引用式小字），
 * 点开就地展开「为什么违反会崩」与自查三问；右侧「和叙述者讨论」把胶囊的
 * 提问指令加上作者当前已写内容送进叙述者——只追问，绝不替作者改稿。
 *
 * 数据一次拉取后缓存、按 stage 分发（craft-capsule-client）；
 * 没有该阶段的胶囊或读取失败时整块不渲染，绝不干扰写作。
 */

import { useEffect, useMemo, useState } from "react";
import { ChevronDown, MessageCircleQuestion } from "lucide-react";

import { cn } from "@/lib/utils";
import { toast } from "@/components/ui/toast";
import {
  capsulesForStage,
  fetchCraftCapsules,
  type CraftCapsuleFetchImpl,
  type CraftCapsuleLite,
  type CraftCapsuleStageId,
} from "./craft-capsule-client";

export interface CraftCapsuleRowProps {
  readonly capsule: CraftCapsuleLite;
  /** 作者当前输入框里的内容：点「和叙述者讨论」时一并带去，供它对着追问。 */
  readonly currentContent?: string;
  readonly onSendToNarrator?: (message: string) => Promise<void> | void;
}

function buildCoachMessage(capsule: CraftCapsuleLite, currentContent?: string): string {
  const content = currentContent?.trim();
  return [
    "我在对照一条写作规律检查自己写的东西。请你扮演提问教练，按下面的要求向我提问——只追问，不替我改稿，不出示范段落，不说「你可以这样写」：",
    capsule.aiCoachPrompt,
    content ? `\n我当前写的内容：\n${content}` : "\n我还没写内容，请先引导我动笔。",
    `\n（这条规律是「${capsule.title}」）`,
  ].join("\n");
}

export function CraftCapsuleRow({ capsule, currentContent, onSendToNarrator }: CraftCapsuleRowProps) {
  const [expanded, setExpanded] = useState(false);
  const questions = capsule.selfCheckQuestions.slice(0, 3);

  return (
    <div
      className="rounded-md border-l-2 border-primary/30 bg-muted/30 px-2.5 py-1.5"
      data-testid={`craft-capsule-${capsule.id}`}
    >
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className="flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left transition-colors duration-150 ease-out motion-reduce:transition-none"
        >
          <ChevronDown
            className={cn(
              "size-3 shrink-0 text-muted-foreground transition-transform duration-150 ease-out motion-reduce:transition-none",
              expanded && "rotate-180",
            )}
          />
          <span className="min-w-0 flex-1 text-2xs leading-snug text-foreground/85">{capsule.title}</span>
        </button>
        {onSendToNarrator ? (
          <button
            type="button"
            data-testid={`craft-capsule-ask-${capsule.id}`}
            onClick={async () => {
              try { await onSendToNarrator(buildCoachMessage(capsule, currentContent)); }
              catch (error) { toast(error instanceof Error ? error.message : "未能把讨论请求发给叙述者，请重试。", "error"); }
            }}
            className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-md px-1.5 text-2xs text-primary transition-colors duration-150 ease-out hover:bg-primary/10 motion-reduce:transition-none"
          >
            <MessageCircleQuestion className="size-3" strokeWidth={1.8} />
            和叙述者讨论
          </button>
        ) : null}
      </div>
      {expanded ? (
        <div className="space-y-1.5 pb-1 pl-4 pr-1 pt-0.5">
          <p className="text-2xs leading-relaxed text-muted-foreground">{capsule.whyItBreaks}</p>
          {questions.length > 0 ? (
            <div className="space-y-0.5">
              <p className="text-2xs font-medium text-foreground/80">对照自查：</p>
              <ul className="space-y-0.5 text-2xs leading-relaxed text-muted-foreground">
                {questions.map((question) => (
                  <li key={question}>· {question}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export interface CraftCapsuleSectionProps {
  readonly bookId?: string;
  readonly stage: CraftCapsuleStageId;
  readonly currentContent?: string;
  readonly onSendToNarrator?: (message: string) => Promise<void> | void;
  readonly fetchImpl?: CraftCapsuleFetchImpl;
}

/** 某个输入处对应的整组胶囊（拉取/过滤/渲染一体，失败静默隐藏）。 */
export function CraftCapsuleSection({ bookId, stage, currentContent, onSendToNarrator, fetchImpl }: CraftCapsuleSectionProps) {
  const [all, setAll] = useState<readonly CraftCapsuleLite[] | null>(null);

  useEffect(() => {
    if (!bookId) return;
    let cancelled = false;
    void fetchCraftCapsules(bookId, { ...(fetchImpl ? { fetchImpl } : {}) })
      .then((capsules) => {
        if (!cancelled) setAll(capsules);
      })
      .catch(() => {
        if (!cancelled) setAll([]);
      });
    return () => {
      cancelled = true;
    };
  }, [bookId, fetchImpl]);

  const capsules = useMemo(() => (all ? capsulesForStage(all, stage) : []), [all, stage]);

  if (!bookId || capsules.length === 0) return null;

  return (
    <div className="space-y-1" data-testid={`craft-capsule-section-${stage}`}>
      {capsules.map((capsule) => (
        <CraftCapsuleRow
          key={capsule.id}
          capsule={capsule}
          {...(currentContent !== undefined ? { currentContent } : {})}
          {...(onSendToNarrator ? { onSendToNarrator } : {})}
        />
      ))}
    </div>
  );
}
