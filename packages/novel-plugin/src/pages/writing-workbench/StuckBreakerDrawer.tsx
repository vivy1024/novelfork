/**
 * 卡文破局抽屉（StuckBreakerDrawer）
 *
 * 定位：作者在写章筹备台卡壳、不知下一段怎么掀波澜时，从右侧滑出 7 招网文破局卡片。
 * 交互纪律：
 * - 内含自定义输入区，点击外部蒙层不误关；按 Esc 或点顶部关闭按钮明确退出；
 * - 整个抽屉同时只保留 1 个实心 Primary 主按钮（归属当前聚焦卡片），其余卡片按钮保持轻量描边，可直接一键点击；
 * - 高频按钮与筛选胶囊热区均 ≥ 32px，遵循 prefers-reduced-motion。
 */

import { useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  Clock,
  Compass,
  Flame,
  Handshake,
  Lightbulb,
  MapPin,
  Send,
  ShieldAlert,
  Sparkles,
  Users,
  X,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

export type StuckBreakerCategory = "all" | "tension" | "plot" | "pace";

export interface StuckBreakerMove {
  readonly id: string;
  readonly title: string;
  readonly category: Exclude<StuckBreakerCategory, "all">;
  readonly categoryLabel: string;
  readonly usage: string;
  readonly triggerQuestion: string;
  readonly placeholder: string;
}

export interface StuckBreakerDrawerProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly chapterNumber?: number;
  readonly chapterGoal?: string;
  /** 把选中的招式思路回填到本章写作指令 */
  readonly onApplyToDirective: (snippet: string, move: StuckBreakerMove) => void;
  /** 让右侧叙述者按选定招式给出 3 个剧情走法 */
  readonly onSendToNarrator?: (message: string, move: StuckBreakerMove) => Promise<void> | void;
}

const CATEGORY_FILTERS: ReadonlyArray<{ readonly id: StuckBreakerCategory; readonly label: string }> = [
  { id: "all", label: "全部 7 招" },
  { id: "tension", label: "场面太闷" },
  { id: "plot", label: "推不动线" },
  { id: "pace", label: "节奏太松" },
];

export const STUCK_BREAKER_MOVES: readonly StuckBreakerMove[] = [
  {
    id: "clumsy-ally",
    title: "猪队友闯祸",
    category: "tension",
    categoryLabel: "制造冲突",
    usage: "让信任的同伴或手下办砸一件小事，把原本平稳的局面瞬间点炸。",
    triggerQuestion: "谁最容易好心办坏事，或者一时贪便宜捅出篓子，逼主角不得不当场擦屁股？",
    placeholder: "例：小师弟贪便宜买了黑市赃物，当街被巡逻队认出来…",
  },
  {
    id: "tricky-helper",
    title: "神帮手入局",
    category: "plot",
    categoryLabel: "引新变量",
    usage: "引入一个带条件、有自己算盘的新人物或旧人，帮主角破局同时埋下新账。",
    triggerQuestion: "谁手里恰好有主角急需的东西，但他的帮忙必须拿另一个更烫手的条件来换？",
    placeholder: "例：落魄账房掌柜愿借印信，条件是帮他查清三年前失火案…",
  },
  {
    id: "switch-map",
    title: "换地图开新局",
    category: "plot",
    categoryLabel: "换场破闷",
    usage: "离开已经写干的旧场景，去往新地盘、新规矩、新势力圈。",
    triggerQuestion: "什么突发任务、通缉或变故，逼着主角这一章就得离开原地、踏进陌生场子？",
    placeholder: "例：旧据点突然被封，众人被迫连夜撤进规矩森严的漕运码头…",
  },
  {
    id: "enemy-to-ally",
    title: "化敌为友反转",
    category: "tension",
    categoryLabel: "关系反转",
    usage: "让旧对手和主角面临共同威胁，被迫暂时联手，制造张力与新信息。",
    triggerQuestion: "哪位老对手现在同样被逼入死角，嘴上互相提防却只能和主角背靠背先活下来？",
    placeholder: "例：死对头和主角一起被困暗室，先联手破机关再算旧账…",
  },
  {
    id: "old-hook-backfire",
    title: "旧伏笔反噬",
    category: "plot",
    categoryLabel: "引爆旧账",
    usage: "把前面埋下却忘了收的小隐患或代价提前引爆，逼主角当场应对。",
    triggerQuestion: "主角前几章顺手留下的破绽、欠下的人情或动用能力后的代价，哪一件正好在今天找上门？",
    placeholder: "例：第一章伪造的通行路引被人核出编号对不上…",
  },
  {
    id: "countdown-deadline",
    title: "限时倒计时",
    category: "pace",
    categoryLabel: "拉紧节奏",
    usage: "给当前目标套上死线（天亮前、阵法崩塌前、拍卖落锤前），立刻拉紧节奏。",
    triggerQuestion: "如果这件事没在某个具体时限前办成，主角立刻会失去什么再也挽不回的东西？",
    placeholder: "例：丑时落锁前拿不出担保印，商铺就会被官府查封…",
  },
  {
    id: "reveal-trump-card",
    title: "当场掀底牌",
    category: "pace",
    categoryLabel: "瞬间引爆",
    usage: "逼主角在最不合适的场合亮出本来想藏的秘密或能力，引来连锁后果。",
    triggerQuestion: "什么险境逼得主角顾不上藏拙，必须在众目睽睽下亮出底牌，并且被谁盯上了？",
    placeholder: "例：为救同伴当众使出禁术，被暗处盯梢的长老认出师门…",
  },
];

function MoveIcon({ id }: { readonly id: string }) {
  switch (id) {
    case "clumsy-ally":
      return <Flame className="size-4 text-primary" />;
    case "tricky-helper":
      return <Users className="size-4 text-primary" />;
    case "switch-map":
      return <MapPin className="size-4 text-primary" />;
    case "enemy-to-ally":
      return <Handshake className="size-4 text-primary" />;
    case "old-hook-backfire":
      return <ShieldAlert className="size-4 text-primary" />;
    case "countdown-deadline":
      return <Clock className="size-4 text-primary" />;
    case "reveal-trump-card":
      return <Sparkles className="size-4 text-primary" />;
    default:
      return <Lightbulb className="size-4 text-primary" />;
  }
}

export function buildStuckBreakerDirectiveSnippet(move: StuckBreakerMove, stuckNote: string): string {
  const note = stuckNote.trim();
  const lines = [
    `【卡文破局招式：${move.title}】${move.usage}`,
    ...(note ? [`当前卡点：${note}`] : []),
  ];
  return lines.join("\n");
}

export function buildStuckBreakerNarratorPrompt(input: {
  readonly move: StuckBreakerMove;
  readonly stuckNote: string;
  readonly chapterNumber?: number;
  readonly chapterGoal?: string;
}): string {
  const chapterLabel = input.chapterNumber ? `第 ${input.chapterNumber} 章` : "当前这一章";
  const note = input.stuckNote.trim();
  const goal = input.chapterGoal?.trim();

  const lines = [
    `我在写${chapterLabel}时卡文了，想用「${input.move.title}」这一招破局（${input.move.usage}）。`,
    ...(goal ? [`本章原本的目标：${goal}`] : []),
    ...(note ? [`我目前卡在这里：${note}`] : []),
    `请结合本书已有的人物、前情与伏笔，按「${input.move.title}」给我出 3 个风格不同的具体剧情走法：`,
    "1. 每个走法说清：怎么触发 → 当场掀起什么波澜 → 结尾把局势推向哪里；",
    "2. 贴合本书现有设定，不要凭空硬塞和前文无关的路人；",
    "3. 先把 3 个走法列给我挑，等我选定后再动笔写正文。",
  ];
  return lines.join("\n");
}

export function StuckBreakerDrawer({
  open,
  onClose,
  chapterNumber,
  chapterGoal,
  onApplyToDirective,
  onSendToNarrator,
}: StuckBreakerDrawerProps) {
  const [category, setCategory] = useState<StuckBreakerCategory>("all");
  const [activeMoveId, setActiveMoveId] = useState<string>(STUCK_BREAKER_MOVES[0]?.id ?? "clumsy-ally");
  const [notesByMove, setNotesByMove] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<string | null>(null);

  const visibleMoves = useMemo(
    () => (category === "all" ? STUCK_BREAKER_MOVES : STUCK_BREAKER_MOVES.filter((m) => m.category === category)),
    [category],
  );

  // 切换筛选后，如当前聚焦卡片不在列表内则自动切到列表第一项，保持唯一主按钮语义
  useEffect(() => {
    if (visibleMoves.length > 0 && !visibleMoves.some((m) => m.id === activeMoveId)) {
      setActiveMoveId(visibleMoves[0]!.id);
    }
  }, [activeMoveId, visibleMoves]);

  // Esc 关闭兜底（兼容直接在 document/window 派发键盘事件的场景）
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);

  const handleApply = (move: StuckBreakerMove) => {
    const snippet = buildStuckBreakerDirectiveSnippet(move, notesByMove[move.id] ?? "");
    onApplyToDirective(snippet, move);
    setFeedback(`已把「${move.title}」填进本章写作思路。`);
  };

  const handleAskNarrator = (move: StuckBreakerMove) => {
    if (!onSendToNarrator) {
      setFeedback("当前还没有打开右侧叙述者对话，可以先点「把这招填进本章思路」。");
      return;
    }
    const prompt = buildStuckBreakerNarratorPrompt({
      move,
      stuckNote: notesByMove[move.id] ?? "",
      chapterNumber,
      chapterGoal,
    });
    void onSendToNarrator(prompt, move);
    setFeedback(`已请叙述者按「${move.title}」为你出 3 个剧情走法。`);
  };

  return (
    <Sheet open={open} onOpenChange={(nextOpen) => { if (!nextOpen) onClose(); }}>
      <SheetContent
        side="right"
        showCloseButton={false}
        onPointerDownOutside={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          event.preventDefault();
          onClose();
        }}
        className="flex h-full w-[min(34rem,94vw)] flex-col gap-0 border-l border-border bg-card p-0 sm:max-w-none motion-reduce:transition-none"
        data-testid="stuck-breaker-drawer"
      >
        {/* 顶部标题区 + 清晰关闭按钮 */}
        <SheetHeader className="shrink-0 space-y-3 border-b border-border/70 bg-muted/30 px-5 py-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2">
                <Badge variant="outline" className="border-primary/40 bg-primary/10 text-primary">
                  <Compass className="mr-1 size-3" />
                  卡文破局 · 7 招
                </Badge>
                {chapterNumber ? (
                  <span className="text-2xs tabular-nums text-muted-foreground">第 {chapterNumber} 章</span>
                ) : null}
              </div>
              <SheetTitle className="text-base font-semibold text-foreground">
                写不下去了？挑一招把局面点活
              </SheetTitle>
              <SheetDescription className="text-xs leading-relaxed text-muted-foreground">
                挑一招顺手的填进本章思路，或直接让右侧叙述者按这招给你出 3 个走法。
              </SheetDescription>
            </div>

            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onClose}
              aria-label="关闭卡文破局抽屉"
              className="min-h-8 shrink-0 gap-1 px-2.5 text-xs text-muted-foreground hover:text-foreground"
              data-testid="stuck-breaker-close"
            >
              <X className="size-4" />
              <span>关闭</span>
            </Button>
          </div>

          {/* 痛点筛选条（高频热区 ≥ 32px） */}
          <div
            role="tablist"
            aria-label="按卡文原因筛选招式"
            className="flex flex-wrap gap-1.5"
          >
            {CATEGORY_FILTERS.map((item) => {
              const selected = category === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setCategory(item.id)}
                  data-testid={`stuck-filter-${item.id}`}
                  className={cn(
                    "min-h-8 rounded-lg px-3 py-1 text-xs transition-colors motion-reduce:transition-none",
                    selected
                      ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/40"
                      : "bg-card text-muted-foreground hover:bg-card/80 hover:text-foreground",
                  )}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
        </SheetHeader>

        {/* 操作即时反馈条 */}
        {feedback ? (
          <div
            role="status"
            className="shrink-0 border-b border-primary/20 bg-primary/8 px-5 py-2 text-xs text-primary"
            data-testid="stuck-breaker-feedback"
          >
            {feedback}
          </div>
        ) : null}

        {/* 7 招破局卡片滚动区 */}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
          {visibleMoves.map((move) => {
            const isFocused = move.id === activeMoveId;
            const noteValue = notesByMove[move.id] ?? "";
            return (
              <article
                key={move.id}
                onClick={() => setActiveMoveId(move.id)}
                className={cn(
                  "space-y-3 rounded-xl p-4 transition-colors motion-reduce:transition-none",
                  isFocused
                    ? "bg-muted/45 ring-1 ring-primary/45"
                    : "bg-muted/25 hover:bg-muted/40",
                )}
                data-testid={`stuck-move-card-${move.id}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary/10">
                      <MoveIcon id={move.id} />
                    </span>
                    <h3 className="text-sm font-semibold text-foreground">{move.title}</h3>
                  </div>
                  <Badge variant="secondary" className="shrink-0 text-2xs font-normal">
                    {move.categoryLabel}
                  </Badge>
                </div>

                <p className="text-xs leading-relaxed text-foreground/90">{move.usage}</p>

                <div className="rounded-lg bg-card/85 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
                  <span className="font-medium text-primary">自问一句：</span>
                  {move.triggerQuestion}
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor={`stuck-note-${move.id}`}
                    className="block text-2xs text-muted-foreground"
                  >
                    当前卡在哪（可选，填 1 句让建议更贴合）
                  </label>
                  <Input
                    id={`stuck-note-${move.id}`}
                    value={noteValue}
                    onFocus={() => setActiveMoveId(move.id)}
                    onChange={(e) =>
                      setNotesByMove((prev) => ({ ...prev, [move.id]: e.target.value }))
                    }
                    placeholder={move.placeholder}
                    className="min-h-8 bg-card text-xs"
                    data-testid={`stuck-note-input-${move.id}`}
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-8 text-xs"
                    onClick={(e) => {
                      e.stopPropagation();
                      setActiveMoveId(move.id);
                      handleApply(move);
                    }}
                    data-testid={`stuck-apply-${move.id}`}
                  >
                    <ArrowRight className="mr-1 size-3.5" />
                    把这招填进本章思路
                  </Button>

                  <Button
                    type="button"
                    size="sm"
                    variant={isFocused ? "default" : "secondary"}
                    className="min-h-8 text-xs"
                    onClick={(e) => {
                      e.stopPropagation();
                      setActiveMoveId(move.id);
                      handleAskNarrator(move);
                    }}
                    data-testid={`stuck-send-${move.id}`}
                  >
                    <Send className="mr-1 size-3.5" />
                    让叙述者按这招出 3 个走法
                  </Button>
                </div>
              </article>
            );
          })}
        </div>

        <div className="shrink-0 border-t border-border/60 bg-muted/20 px-5 py-2.5 text-2xs text-muted-foreground">
          提示：按 <kbd className="rounded bg-card px-1.5 py-0.5 font-mono text-2xs ring-1 ring-border">Esc</kbd> 或点右上角「关闭」退出，不会误关你正在写的草稿。
        </div>
      </SheetContent>
    </Sheet>
  );
}
