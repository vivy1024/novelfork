import { Compass, MessageCircleQuestion, Sprout } from "lucide-react";

import { Badge } from "@/components/ui/badge";

import { asRecord, getNumber, getString } from "./types";

/**
 * 章后结算交给作者决定的两类内容：伏笔建议（新埋 / 回收，尚未登记）与故事走向变化（已按正文记入记忆）。
 * memory.settle 结算卡与 chapter.commit 结果卡共用这一个子组件，数据形状对应
 * novel-plugin settlement-risk-gate 的 ForeshadowSuggestion / StoryDecisionNotice。
 */

export interface ForeshadowSuggestionRow {
  readonly key: string;
  readonly kind: "plant" | "payoff";
  readonly name: string;
  readonly chapterNumber: number | null;
  readonly description: string;
  readonly evidence: string;
}

export interface StoryDecisionRow {
  readonly key: string;
  readonly label: string;
  readonly subject: string;
  readonly summary: string;
  readonly chapterNumber: number | null;
  readonly evidence: string;
}

const STORY_DECISION_LABEL: Record<string, string> = {
  "turning-point": "主线转折",
  death: "人物死亡",
  "identity-reveal": "身份揭晓",
  "allegiance-flip": "阵营反转",
};

export function readForeshadowSuggestions(value: unknown): ForeshadowSuggestionRow[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    const record = asRecord(item);
    const name = getString(record?.name).trim();
    const kind = getString(record?.kind);
    if (!record || !name || (kind !== "plant" && kind !== "payoff")) return [];
    const chapterNumber = getNumber(record.chapterNumber);
    return [{
      key: `foreshadow-${index}-${kind}-${name}`,
      kind,
      name,
      chapterNumber,
      description: getString(record.description).trim(),
      evidence: getString(record.evidenceText).trim(),
    }];
  });
}

export function readStoryDecisionNotices(value: unknown): StoryDecisionRow[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    const record = asRecord(item);
    const summary = getString(record?.summary).trim();
    const subject = getString(record?.subject).trim();
    if (!record || (!summary && !subject)) return [];
    const kind = getString(record.kind);
    return [{
      key: `story-decision-${index}-${kind}-${subject}`,
      label: STORY_DECISION_LABEL[kind] ?? "故事走向",
      subject,
      summary,
      chapterNumber: getNumber(record.chapterNumber),
      evidence: getString(record.evidenceText).trim(),
    }];
  });
}

function Evidence({ text }: { readonly text: string }) {
  if (!text) return null;
  return (
    <details className="mt-0.5">
      <summary className="cursor-pointer text-muted-foreground">正文依据</summary>
      <p className="mt-0.5 whitespace-pre-wrap text-muted-foreground">{text}</p>
    </details>
  );
}

interface SettlementDecisionListProps {
  readonly suggestions: readonly ForeshadowSuggestionRow[];
  readonly notices: readonly StoryDecisionRow[];
  /** 本书已进入收敛期：新开的坑要提醒作者想好能否本书内回收。 */
  readonly convergence?: boolean;
  /**
   * 结算结果是否已提示叙述者用 AskUserQuestion 问作者。
   * 单章结算与写章入库会提示；历史范围补结算不会，卡片据此换说法，不许诺叙述者会问。
   */
  readonly askedByNarrator: boolean;
  readonly testId?: string;
}

/** 伏笔建议与故事走向变化列表；两类都为空时不渲染。 */
export function SettlementDecisionList({
  suggestions,
  notices,
  convergence = false,
  askedByNarrator,
  testId = "settlement-decisions",
}: SettlementDecisionListProps) {
  if (suggestions.length === 0 && notices.length === 0) return null;

  return (
    <div className="flex flex-col gap-2 rounded-md bg-muted/40 px-2.5 py-2 text-xs" data-testid={testId}>
      {suggestions.length > 0 && (
        <section className="flex flex-col gap-1.5" data-testid={`${testId}-foreshadows`}>
          <p className="flex flex-wrap items-center gap-1.5">
            <Sprout className="size-3.5 text-primary" />
            <span className="font-medium text-foreground">伏笔建议</span>
            <span className="tabular-nums text-muted-foreground">{suggestions.length} 条 · 尚未登记</span>
          </p>
          {convergence && suggestions.some((item) => item.kind === "plant") && (
            <p className="text-muted-foreground">本书已进入收敛期，新开的坑要想好能不能在本书内回收。</p>
          )}
          <ul className="flex flex-col gap-1.5">
            {suggestions.map((item) => (
              <li key={item.key}>
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-foreground">
                  <Badge variant={item.kind === "plant" ? "outline" : "secondary"}>
                    {item.kind === "plant" ? "新埋" : "回收"}
                  </Badge>
                  <span>{item.name}</span>
                  {item.chapterNumber !== null && (
                    <span className="tabular-nums text-muted-foreground">第{item.chapterNumber}章</span>
                  )}
                </p>
                {item.description && <p className="text-muted-foreground">{item.description}</p>}
                <Evidence text={item.evidence} />
              </li>
            ))}
          </ul>
        </section>
      )}

      {notices.length > 0 && (
        <section className="flex flex-col gap-1.5" data-testid={`${testId}-story`}>
          <p className="flex flex-wrap items-center gap-1.5">
            <Compass className="size-3.5 text-primary" />
            <span className="font-medium text-foreground">故事走向变化</span>
            <span className="tabular-nums text-muted-foreground">{notices.length} 处 · 已按正文记入记忆</span>
          </p>
          <ul className="flex flex-col gap-1.5">
            {notices.map((item) => (
              <li key={item.key}>
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-foreground">
                  <Badge variant="outline">{item.label}</Badge>
                  {item.subject && <span>{item.subject}</span>}
                  {item.chapterNumber !== null && (
                    <span className="tabular-nums text-muted-foreground">第{item.chapterNumber}章</span>
                  )}
                </p>
                {item.summary && item.summary !== item.subject && <p className="text-muted-foreground">{item.summary}</p>}
                <Evidence text={item.evidence} />
              </li>
            ))}
          </ul>
        </section>
      )}

      <p className="flex items-start gap-1.5 text-muted-foreground" data-testid={`${testId}-hint`}>
        <MessageCircleQuestion className="mt-0.5 size-3.5 shrink-0" />
        <span>
          {askedByNarrator
            ? "伏笔埋不埋、走向对不对由你决定：叙述者会在对话里就这些问你，你说不要的会记下，之后不再提。"
            : "这是历史补结算发现的，叙述者不会逐条来问；要登记伏笔或否决某个走向，直接告诉叙述者。"}
        </span>
      </p>
    </div>
  );
}
