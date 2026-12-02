/**
 * 中间全宽「AI 写章筹备台」（ChapterPrepWorkspace）
 *
 * 定位：只服务于「待写/准备写的章节」，不侵入已写章节的正文信纸模式。
 * 居中单列三步线性主流程（适配三栏分屏中宽与宽屏，无 12 列双栏挤压）：
 * 1. 顶部章头摘要条 + 状态灯 + 一键刷新/手写入口；
 * 2. 步骤 1 · 确认本章目标与大纲承接（核心指令框 + 大纲/前章/到期伏笔轻量摘要）；
 * 3. 步骤 2 · 可选增强装配（机制卡 / 文风范文点菜 + 防注水细节锚点 + 按需展开节拍预算与热梗转译）；
 * 4. 步骤 3 · 起草派单（生成蓝图 / 交叙述者起草本章）+ 底部折叠高级诊断区（写前预检、AI 注入透视、创作罗盘、内嵌工作流）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BookMarked,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Compass,
  FilePlus2,
  Flame,
  HelpCircle,
  Layers,
  Lightbulb,
  PenLine,
  RefreshCw,
  Sparkles,
  Wand2,
  Workflow,
  XCircle,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { fetchJson } from "@/hooks/use-api";
import { cn } from "@/lib/utils";
import type { BeatBudgetItem } from "../../handlers/beat-budget";
import { toWireToolName } from "../../engine/workflows/run-brief";
import { BUILTIN_WRITING_METHODS } from "../../engine/writing-methods/builtin/index";
import { BeatBudgetEditor } from "./BeatBudgetEditor";
import { CreativeCompassPanel } from "./CreativeCompassPanel";
import { InlineWorkflowRunBar } from "./InlineWorkflowRunBar";
import { PrepInjectionPreviewCard } from "./PrepInjectionPreviewCard";
import { StuckBreakerDrawer, type StuckBreakerMove } from "./StuckBreakerDrawer";
import { useNarrativeStructure } from "./useNarrativeStructure";
import { usePacingProfile } from "./usePacingProfile";
import { buildWriteRequestMessage } from "./write-request";
import {
  buildWriteViewModel,
  planFixAction,
  type ReadyCheckItem,
  type WriteFixActionId,
} from "./write-view-state";

export interface PrepTargetChapter {
  readonly chapterNumber: number;
  readonly title?: string;
  readonly summary?: string;
}

export interface ChapterPrepWorkspaceProps {
  readonly bookId: string;
  readonly callTool?: (tool: string, input: Record<string, unknown>) => Promise<unknown>;
  readonly targetChapter?: PrepTargetChapter | null;
  readonly chapterWordTarget?: number;
  readonly narratorId?: string;
  readonly onSendToNarrator?: (message: string) => Promise<void> | void;
  readonly onCreateAndOpenChapter?: (chapterNumber?: number, title?: string) => void;
  readonly onJumpToChapter?: (chapterNumber: number) => void;
  readonly onOpenWorkflow?: () => void;
  readonly onOpenOutlineZone?: () => void;
  readonly onOpenSettingsZone?: () => void;
  readonly onOpenLoreZone?: () => void;
  readonly onOpenDissectZone?: () => void;
}

interface MechanismCardLite {
  readonly id: string;
  readonly name: string;
  readonly sourceTitle?: string;
  readonly readerDesire?: string;
  readonly emotionChain?: string;
  readonly status?: string;
  readonly needsTermSanitization?: boolean;
  readonly residualTerms?: readonly string[];
  readonly tags?: readonly string[];
}

interface StyleSampleLite {
  readonly id: string;
  readonly sourceTitle: string;
  readonly sceneType: string;
  readonly text: string;
}

interface KnowledgeBookGuidanceItem {
  readonly bookTitle: string;
  readonly sourcePath: string;
  readonly excerpt: string;
}

interface KnowledgeBookGuidance {
  readonly totalBooks: number;
  readonly items: readonly KnowledgeBookGuidanceItem[];
  readonly formattedText: string;
  readonly charCount: number;
}

const FALLBACK_CHAPTER_QUESTIONS: readonly string[] = [
  "主角这一章想要拿到什么？",
  "谁或什么在拦着他？",
  "结尾局势会变成什么样？",
];

function extractKnowledgeBookGuidance(raw: unknown): KnowledgeBookGuidance | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const data = (
    obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)
      ? obj.data
      : obj
  ) as Record<string, unknown>;

  const candidate = data.knowledgeBookGuidance;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  const record = candidate as Record<string, unknown>;
  const rawItems = Array.isArray(record.items) ? record.items : [];
  const items: KnowledgeBookGuidanceItem[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const bookTitle = typeof item.bookTitle === "string" ? item.bookTitle.trim() : "";
    const sourcePath = typeof item.sourcePath === "string" ? item.sourcePath.trim() : "";
    const excerpt = typeof item.excerpt === "string" ? item.excerpt.trim() : "";
    if (!bookTitle && !excerpt) continue;
    items.push({
      bookTitle: bookTitle || "未命名拆书笔记",
      sourcePath,
      excerpt,
    });
  }
  if (items.length === 0) return null;
  const totalBooks = typeof record.totalBooks === "number" && record.totalBooks > 0
    ? record.totalBooks
    : items.length;
  const formattedText = typeof record.formattedText === "string" ? record.formattedText : "";
  const charCount = typeof record.charCount === "number" ? record.charCount : formattedText.length;
  return { totalBooks, items, formattedText, charCount };
}

const CHECK_ICON: Record<ReadyCheckItem["state"], { glyph: string; cls: string }> = {
  ok: { glyph: "✓", cls: "text-success" },
  warn: { glyph: "!", cls: "text-warning" },
  block: { glyph: "×", cls: "text-destructive" },
};

const SCENE_TYPE_LABELS: Record<string, string> = {
  dialogue: "对话",
  action: "动作",
  description: "描写",
  interiority: "心理",
  transition: "过渡",
  general: "通用",
};

export function ChapterPrepWorkspace({
  bookId,
  callTool,
  targetChapter,
  chapterWordTarget = 0,
  narratorId,
  onSendToNarrator,
  onCreateAndOpenChapter,
  onJumpToChapter,
  onOpenWorkflow,
  onOpenOutlineZone,
  onOpenSettingsZone,
  onOpenLoreZone,
  onOpenDissectZone,
}: ChapterPrepWorkspaceProps) {
  const { state: structureState, reload: reloadStructure } = useNarrativeStructure(bookId);
  const { profile: pacingProfile } = usePacingProfile(bookId);
  const [preflightRaw, setPreflightRaw] = useState<unknown>(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [preflightError, setPreflightError] = useState<string | null>(null);

  const [directive, setDirective] = useState("");
  const [chapterQuestionAnswers, setChapterQuestionAnswers] = useState<readonly string[]>(["", "", ""]);
  const [threeQuestionsOpen, setThreeQuestionsOpen] = useState(true);
  const [stuckBreakerOpen, setStuckBreakerOpen] = useState(false);
  const [knowledgeBooksOpen, setKnowledgeBooksOpen] = useState(true);
  const [acceptFocusDefault, setAcceptFocusDefault] = useState(false);
  const [beatBudget, setBeatBudget] = useState<readonly BeatBudgetItem[]>([]);
  const [fleshNotes, setFleshNotes] = useState("");
  const [selectedMechanisms, setSelectedMechanisms] = useState<Set<string>>(() => new Set());
  const [selectedSamples, setSelectedSamples] = useState<Set<string>>(() => new Set());

  const [mechanisms, setMechanisms] = useState<readonly MechanismCardLite[]>([]);
  const [styleSamples, setStyleSamples] = useState<readonly StyleSampleLite[]>([]);
  const [primaryStyleTitle, setPrimaryStyleTitle] = useState<string | null>(null);
  const [confirmingCardId, setConfirmingCardId] = useState<string | null>(null);
  const [fixBusy, setFixBusy] = useState<WriteFixActionId | null>(null);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [outlineExpanded, setOutlineExpanded] = useState(false);
  const [suppliesOpen, setSuppliesOpen] = useState(true);
  const [beatsOpen, setBeatsOpen] = useState(false);
  const [preflightOpen, setPreflightOpen] = useState(false);
  const [compassOpen, setCompassOpen] = useState(false);

  const activeWritingMethod = useMemo(
    () => BUILTIN_WRITING_METHODS.find((method) => method.id === pacingProfile.writingMethodId) ?? null,
    [pacingProfile.writingMethodId],
  );
  const chapterQuestions = useMemo<readonly string[]>(() => {
    const qs = activeWritingMethod?.chapterQuestions ?? [];
    return qs.length >= 3 ? qs.slice(0, 3) : FALLBACK_CHAPTER_QUESTIONS;
  }, [activeWritingMethod]);

  const knowledgeBookGuidance = useMemo(
    () => extractKnowledgeBookGuidance(preflightRaw),
    [preflightRaw],
  );

  // 当切到新的待写大纲章节时，把细纲摘要预填进指令框（如果作者还没写过其它内容）
  useEffect(() => {
    if (targetChapter?.summary && !directive.trim()) {
      setDirective(targetChapter.summary);
    }
  }, [targetChapter?.chapterNumber, targetChapter?.summary]); // eslint-disable-line react-hooks/exhaustive-deps

  const pinnedSampleArray = useMemo(() => [...selectedSamples], [selectedSamples]);
  const preflightSeqRef = useRef(0);
  const preflightHydratedRef = useRef(false);

  const runPreflight = useCallback(async () => {
    const seq = ++preflightSeqRef.current;
    setPreflightLoading(true);
    setPreflightError(null);
    try {
      const payload: Record<string, unknown> = {
        ...(targetChapter?.chapterNumber ? { chapterNumber: targetChapter.chapterNumber } : {}),
        userDirectives: directive,
        acceptFocusDefault,
        ...(pinnedSampleArray.length > 0 ? { pinnedSampleIds: pinnedSampleArray } : {}),
        includeRecallPreview: true,
      };
      // 优先走只读 HTTP 预检入口（支持 pinnedSampleIds 与 recallSummary 注入透视，且不污染会话召回记录）；
      // HTTP 不可达（如纯单测注入 callTool 环境）时平滑回退 callTool。
      let resolved: unknown = null;
      try {
        resolved = await fetchJson<unknown>(
          `/api/books/${encodeURIComponent(bookId)}/write/preflight`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          },
        );
      } catch (httpErr) {
        if (callTool) {
          resolved = await callTool("chapter.preflight", payload);
        } else {
          throw httpErr;
        }
      }
      if (seq === preflightSeqRef.current) {
        setPreflightRaw(resolved);
      }
    } catch (err) {
      if (seq === preflightSeqRef.current) {
        setPreflightError(err instanceof Error ? err.message : "写前检查未通过");
      }
    } finally {
      if (seq === preflightSeqRef.current) {
        setPreflightLoading(false);
      }
    }
  }, [acceptFocusDefault, bookId, callTool, directive, pinnedSampleArray, targetChapter?.chapterNumber]);

  const loadSupplies = useCallback(async () => {
    try {
      const [cardsPayload, presetPayload] = await Promise.all([
        fetchJson<{ cards?: readonly MechanismCardLite[] }>(
          `/api/books/${encodeURIComponent(bookId)}/mechanism-cards`,
        ).catch(() => ({ cards: [] })),
        fetchJson<{
          preset?: {
            sources?: ReadonlyArray<{
              id: string;
              title: string;
              role?: string;
              samples?: ReadonlyArray<{
                id: string;
                sceneType: string;
                text: string;
                status?: string;
              }>;
            }>;
          };
        }>(`/api/books/${encodeURIComponent(bookId)}/style/preset`).catch(() => ({ preset: undefined })),
      ]);

      setMechanisms(Array.isArray(cardsPayload?.cards) ? cardsPayload.cards.slice(0, 12) : []);

      const sources = presetPayload?.preset?.sources ?? [];
      const primary = sources.find((s) => s.role === "primary_voice") ?? sources[0];
      setPrimaryStyleTitle(primary?.title ?? null);
      const collectedSamples: StyleSampleLite[] = [];
      for (const src of sources) {
        for (const smp of src.samples ?? []) {
          if (smp.status === "confirmed" || !smp.status) {
            collectedSamples.push({
              id: `${src.id}:${smp.id}`,
              sourceTitle: src.title,
              sceneType: smp.sceneType,
              text: smp.text,
            });
          }
        }
      }
      setStyleSamples(collectedSamples.slice(0, 10));
    } catch {
      // 读取供料失败不阻塞筹备主界面
    }
  }, [bookId]);

  // 供料列表只随 bookId 重拉，不随写作指令按键重复请求
  useEffect(() => {
    void loadSupplies();
  }, [loadSupplies]);

  // 首次挂载立即跑一次预检；后续指令/勾选变化防抖 400ms，避免每次按键触发请求风暴
  useEffect(() => {
    if (!preflightHydratedRef.current) {
      preflightHydratedRef.current = true;
      void runPreflight();
      return;
    }
    const timer = window.setTimeout(() => {
      void runPreflight();
    }, 400);
    return () => window.clearTimeout(timer);
  }, [runPreflight]);

  const model = useMemo(() => buildWriteViewModel(preflightRaw), [preflightRaw]);
  const effectiveChapterNumber = targetChapter?.chapterNumber ?? (model.chapterNumber > 0 ? model.chapterNumber : 1);
  const effectiveWordTarget = chapterWordTarget > 0 ? chapterWordTarget : model.wordTarget;

  const outlinePosition = useMemo(() => {
    if (structureState.status !== "ready") return null;
    const data = structureState.data;
    const vol = data.volumes.find(
      (v) => effectiveChapterNumber >= v.chapterRange.from && effectiveChapterNumber <= v.chapterRange.to,
    ) ?? data.volumes[0] ?? null;
    const scenes = data.scenes.filter((s) => s.chapterNumber === effectiveChapterNumber);
    const prevChapter = data.chapters
      .filter((c) => c.number < effectiveChapterNumber)
      .sort((a, b) => b.number - a.number)[0];
    const urgentHooks = data.foreshadows
      .filter((f) => f.urgency === "overdue" || f.urgency === "watch")
      .slice(0, 4);
    const draftedCountInVol = vol
      ? data.chapters.filter((c) => c.number >= vol.chapterRange.from && c.number <= vol.chapterRange.to).length
      : data.chapters.length;
    const span = vol ? Math.max(1, vol.chapterRange.to - vol.chapterRange.from + 1) : 0;
    return { vol, scenes, prevChapter, urgentHooks, draftedCountInVol, span };
  }, [structureState, effectiveChapterNumber]);

  const toggleMechanism = (id: string) => {
    setSelectedMechanisms((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSample = (id: string) => {
    setSelectedSamples((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const parseInfoAnchors = (): string[] =>
    fleshNotes
      .split(/\r?\n|；|;/u)
      .map((line) => line.replace(/^\s*\d+[.)、]\s*/u, "").trim())
      .filter(Boolean);

  const updateChapterQuestionAnswer = (index: number, value: string) => {
    setChapterQuestionAnswers((prev) => prev.map((item, i) => (i === index ? value : item)));
  };

  const filledThreeQuestionCount = useMemo(
    () => chapterQuestionAnswers.filter((item) => item.trim().length > 0).length,
    [chapterQuestionAnswers],
  );

  const handleApplyStuckBreaker = (snippet: string, move: StuckBreakerMove) => {
    setDirective((prev) => {
      const trimmed = prev.trim();
      if (!trimmed) return snippet;
      return `${trimmed}\n\n${snippet}`;
    });
    setStuckBreakerOpen(false);
    setActionFeedback(`已把「${move.title}」填进本章写作思路，可继续润色后再派给叙述者。`);
  };

  const handleSendStuckBreakerToNarrator = async (message: string, move: StuckBreakerMove) => {
    if (!onSendToNarrator) {
      setActionFeedback("当前尚未连接右侧叙述者会话，请先打开或新建叙述者对话。");
      return;
    }
    await onSendToNarrator(message);
    setStuckBreakerOpen(false);
    setActionFeedback(`已请右侧叙述者按「${move.title}」为第 ${effectiveChapterNumber} 章出 3 个剧情走法。`);
  };

  const composeEnrichedDirective = (): string => {
    const parts: string[] = [];
    const base = directive.trim() || targetChapter?.summary || model.resolvedDirective || "";
    if (base) parts.push(base);

    const answeredQuestions = chapterQuestions
      .map((question, idx) => ({ question, answer: (chapterQuestionAnswers[idx] ?? "").trim() }))
      .filter((entry) => entry.answer.length > 0);
    if (answeredQuestions.length > 0) {
      parts.push(
        `【本章三问】\n${answeredQuestions
          .map((entry, idx) => `${idx + 1}. ${entry.question}\n答：${entry.answer}`)
          .join("\n")}`,
      );
    }

    if (fleshNotes.trim()) {
      parts.push(`【细节与信息增量】\n${fleshNotes.trim()}`);
    }
    const chosenCards = mechanisms.filter((m) => selectedMechanisms.has(m.id));
    if (chosenCards.length > 0) {
      parts.push(
        `【指定复用机制卡】\n${chosenCards
          .map((c) => `- ${c.name}：${c.emotionChain ?? c.readerDesire ?? ""}`)
          .join("\n")}`,
      );
    }
    const chosenSmps = styleSamples.filter((s) => selectedSamples.has(s.id));
    if (chosenSmps.length > 0) {
      parts.push(
        `【参考文风片段（只学写法节奏，不抄专名）】\n${chosenSmps
          .map((s) => `- [${s.sourceTitle}·${SCENE_TYPE_LABELS[s.sceneType] ?? s.sceneType}] ${s.text.slice(0, 140)}`)
          .join("\n")}`,
      );
    }
    return parts.join("\n\n");
  };

  const dispatchWrite = (mode: "blueprint" | "chapter") => {
    if (!onSendToNarrator) {
      setActionFeedback("当前尚未连接右侧叙述者会话，请先打开或新建叙述者对话。");
      return;
    }
    const enriched = composeEnrichedDirective();
    if (!enriched.trim() && !acceptFocusDefault) {
      setActionFeedback("请先填写一句话写作目标或勾选采用当前焦点默认目标。");
      return;
    }
    const pinnedMechanismIds = [...selectedMechanisms];
    const pinnedSampleIds = [...selectedSamples];
    const infoAnchors = parseInfoAnchors();
    const msg = buildWriteRequestMessage({
      mode,
      chapterNumber: effectiveChapterNumber,
      directive: enriched,
      acceptFocusDefault,
      ...(beatBudget.length > 0 ? { beatBudget } : {}),
      ...(pinnedMechanismIds.length > 0 ? { pinnedMechanismIds } : {}),
      ...(pinnedSampleIds.length > 0 ? { pinnedSampleIds } : {}),
      ...(infoAnchors.length > 0 ? { infoAnchors } : {}),
    });
    void onSendToNarrator(msg);
    setActionFeedback(
      mode === "blueprint"
        ? `已将第 ${effectiveChapterNumber} 章蓝图筹备单派发给右侧叙述者。`
        : `已将第 ${effectiveChapterNumber} 章写章筹备单派发给右侧叙述者，正文落盘后会自动加入左栏目录。`,
    );
  };

  const handleConfirmMechanismCard = async (cardId: string, cardName: string) => {
    setConfirmingCardId(cardId);
    try {
      const updated = await fetchJson<{
        ok?: boolean;
        card?: MechanismCardLite;
        warnings?: readonly string[];
      }>(
        `/api/books/${encodeURIComponent(bookId)}/mechanism-cards/${encodeURIComponent(cardId)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "confirmed" }),
        },
      );
      if (updated?.card?.status === "confirmed") {
        setMechanisms((prev) =>
          prev.map((m) => (m.id === cardId ? { ...m, ...updated.card, status: "confirmed" } : m)),
        );
        setActionFeedback(`机制卡「${cardName}」已确认为可用状态。`);
      } else {
        const warnText = updated?.warnings?.[0] ?? "机制卡仍含原著专名残留，请先到拆书与文风库清洗专名。";
        setActionFeedback(warnText);
      }
    } catch (err) {
      setActionFeedback(err instanceof Error ? err.message : "机制卡确认失败");
    } finally {
      setConfirmingCardId(null);
    }
  };


  const handleFixAction = async (action: WriteFixActionId) => {
    const plan = planFixAction(action, { chapterNumber: effectiveChapterNumber });
    if (plan.kind === "view") {
      // 旧写作侧栏的「切视图」落点映射到书房分区：待确认事件在大纲与脉络；写作技能的唯一入口
      // 在「本书设置 › 写作技能」（拆书与文风只做文风提炼，改不了启用态），其余（章字数目标等）也在本书设置。
      if (plan.view === "storyline") onOpenOutlineZone?.();
      else if (plan.view === "skills-style") onOpenSettingsZone?.();
      else onOpenSettingsZone?.();
      return;
    }
    if (plan.kind === "settings") {
      onOpenSettingsZone?.();
      return;
    }
    if (plan.kind === "story-canvas") {
      onOpenOutlineZone?.();
      return;
    }
    if (plan.kind === "lore-panel" || plan.kind === "world-map") {
      onOpenLoreZone?.();
      return;
    }
    if (!plan.message || !onSendToNarrator) return;
    setFixBusy(action);
    try {
      await onSendToNarrator(plan.message);
      setActionFeedback(`已把「${plan.label}」交给右侧叙述者处理。`);
    } finally {
      setFixBusy(null);
    }
  };

  const handleMemeAdaptation = () => {
    if (!onSendToNarrator) {
      setActionFeedback("请先开启右侧叙述者会话。");
      return;
    }
    const chapterGoal = directive.trim() || targetChapter?.summary || `第 ${effectiveChapterNumber} 章推进`;
    void onSendToNarrator(
      [
        `请为第 ${effectiveChapterNumber} 章（目标：${chapterGoal}）提供「互联网热梗 / 热门桥段同步与本书世界观二次创作方案」：`,
        `1. 先调用 ${toWireToolName("market.radar")}（action=query 或 scan），或结合当前互联网热梗/职场与社会爽点结构；`,
        "2. 禁止生硬照抄现代烂梗，必须结合本书世界观和当前出场角色口吻做「二创转译」（给出：原梗逻辑 → 本书映射规则 → 2–3 条可直接放进本章的台词或细节包袱草案）；",
        "3. 输出给我挑选，我选定后再写进正文。",
      ].join("\n"),
    );
    setActionFeedback("已派单给叙述者检索热梗并生成贴合本书世界观的二创桥段草案。");
  };

  const lightBadge =
    model.light === "green"
      ? { icon: CheckCircle2, label: "就绪绿灯", cls: "text-success border-success/40 bg-success/10" }
      : model.light === "yellow"
        ? { icon: AlertTriangle, label: "可写（有提醒）", cls: "text-warning border-warning/40 bg-warning/10" }
        : model.light === "red"
          ? { icon: XCircle, label: "存在阻断项", cls: "text-destructive border-destructive/40 bg-destructive/10" }
          : { icon: Compass, label: "等待写前检查", cls: "text-muted-foreground border-border bg-muted/40" };
  const LightIcon = lightBadge.icon;
  const blockingOrWarnChecks = useMemo(
    () => model.checks.filter((c) => c.state !== "ok"),
    [model.checks],
  );
  const selectedSupplyCount = selectedMechanisms.size + selectedSamples.size;

  return (
    <div className="h-full min-h-0 overflow-y-auto bg-background px-4 py-4 sm:px-6 sm:py-5" data-testid="chapter-prep-workspace">
      <div className="mx-auto max-w-[820px] space-y-4">
        {/* 顶部章头摘要条：单行清晰、按钮绝不挤压折行 */}
        <header className="rounded-xl bg-card px-4 py-3.5 ring-1 ring-border/70 shadow-2xs space-y-2.5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline" className="shrink-0 gap-1 border-primary/40 bg-primary/8 tabular-nums text-primary">
                  <Sparkles className="size-3" />
                  AI 写章筹备 · 第 {effectiveChapterNumber} 章
                </Badge>
                <span className={cn("inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium", lightBadge.cls)}>
                  <LightIcon className="size-3" />
                  {lightBadge.label}
                </span>
              </div>
              <h2 className="nf-display truncate text-base font-bold text-foreground">
                {targetChapter?.title || `第 ${effectiveChapterNumber} 章（待写）`}
              </h2>
              <p className="text-xs tabular-nums text-muted-foreground">
                {outlinePosition?.vol
                  ? `所属卷：${outlinePosition.vol.title}（已写 ${outlinePosition.draftedCountInVol}/${outlinePosition.span} 章）`
                  : "尚未绑定卷纲"}
                {effectiveWordTarget > 0 ? ` · 目标 ${effectiveWordTarget.toLocaleString()} 字` : ""}
                {primaryStyleTitle ? ` · 主文风：${primaryStyleTitle}` : ""}
              </p>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  void runPreflight();
                  void loadSupplies();
                  reloadStructure();
                }}
                disabled={preflightLoading}
                className="h-8 shrink-0 gap-1 whitespace-nowrap px-2.5 text-xs"
              >
                <RefreshCw className={cn("size-3.5 motion-reduce:animate-none", preflightLoading && "animate-spin")} />
                <span>刷新筹备状态</span>
              </Button>
              {onOpenWorkflow ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={onOpenWorkflow}
                  className="h-8 shrink-0 gap-1 whitespace-nowrap px-2.5 text-xs"
                >
                  <Workflow className="size-3.5 text-primary" />
                  <span>按工作流写</span>
                </Button>
              ) : null}
              {onCreateAndOpenChapter ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => onCreateAndOpenChapter(effectiveChapterNumber, targetChapter?.title)}
                  className="h-8 shrink-0 gap-1 whitespace-nowrap border-primary/40 px-2.5 text-xs text-primary hover:bg-primary/10"
                  data-testid="prep-open-blank-paper"
                >
                  <FilePlus2 className="size-3.5" />
                  <span>直接手写</span>
                </Button>
              ) : null}
            </div>
          </div>

          {/* 轻量工作流状态条（只在有活跃任务时显式展开，空闲时极简） */}
          <InlineWorkflowRunBar
            bookId={bookId}
            chapterNumber={effectiveChapterNumber}
            {...(narratorId ? { narratorId } : {})}
            {...(onSendToNarrator ? { onSendToNarrator } : {})}
            {...(onOpenWorkflow ? { onOpenFullWorkflowStudio: onOpenWorkflow } : {})}
            onChapterCommitted={() => {
              reloadStructure();
              if (onJumpToChapter) onJumpToChapter(effectiveChapterNumber);
            }}
            showLauncherWhenIdle={false}
          />
        </header>

        {actionFeedback ? (
          <div className="rounded-lg border border-primary/30 bg-primary/8 px-3.5 py-2 text-xs text-primary">
            {actionFeedback}
          </div>
        ) : null}

        {preflightError ? (
          <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2 text-xs text-destructive">
            写前准备没通过：{preflightError}
          </div>
        ) : null}


        {/* ════════════════════════════════════════════════════════════════
           步骤 1 · 确认本章目标与大纲承接
          ════════════════════════════════════════════════════════════════ */}
        <section className="rounded-xl bg-card p-4 ring-1 ring-border/70 space-y-3" data-testid="prep-step-1-goal">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-2xs font-bold tabular-nums text-primary-foreground">
                1
              </span>
              <h3 className="text-sm font-semibold text-foreground">明确本章目标</h3>
              <span className="text-2xs text-muted-foreground">写清这一章最核心的推进事件或转折</span>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setStuckBreakerOpen(true)}
                className="min-h-8 shrink-0 gap-1 whitespace-nowrap px-2.5 text-xs"
                data-testid="prep-stuck-breaker-btn"
              >
                <Lightbulb className="size-3.5 text-primary" />
                <span>卡文破局</span>
              </Button>
              <button
                type="button"
                onClick={() => setOutlineExpanded((prev) => !prev)}
                className="inline-flex min-h-8 items-center gap-1 whitespace-nowrap rounded-md px-2 text-2xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground motion-reduce:transition-none"
                data-testid="prep-outline-toggle"
              >
                <Layers className="size-3 text-primary" />
                <span>{outlineExpanded ? "收起大纲承接" : "查看大纲与伏笔"}</span>
                {outlinePosition?.urgentHooks && outlinePosition.urgentHooks.length > 0 ? (
                  <Badge variant="outline" className="h-4 border-warning/40 bg-warning/10 px-1 text-2xs tabular-nums text-warning">
                    {outlinePosition.urgentHooks.length} 伏笔待收
                  </Badge>
                ) : null}
              </button>
              {onOpenOutlineZone ? (
                <button
                  type="button"
                  onClick={onOpenOutlineZone}
                  className="inline-flex min-h-8 items-center whitespace-nowrap rounded-md px-2 text-2xs text-primary transition-colors hover:bg-primary/10 motion-reduce:transition-none"
                >
                  去大纲画布 →
                </button>
              ) : null}
            </div>
          </div>

          {/* 细纲/前章轻量承接条（一行可见，详情按需展开，不占首屏） */}
          {(targetChapter?.summary || outlinePosition?.prevChapter || outlineExpanded) ? (
            <div
              className="rounded-lg border border-border/70 bg-muted/25 px-3 py-2 space-y-2 text-xs"
              data-testid="prep-outline-position"
            >
              {targetChapter?.summary ? (
                <div className="space-y-0.5">
                  <span className="text-2xs font-semibold text-primary">本章细纲锚点</span>
                  <p className="text-2xs leading-relaxed text-foreground">{targetChapter.summary}</p>
                </div>
              ) : null}

              {outlinePosition?.prevChapter ? (
                <div className="flex items-center justify-between gap-2 text-2xs">
                  <span className="min-w-0 truncate text-muted-foreground">
                    承接上一章：第{outlinePosition.prevChapter.number}章 {outlinePosition.prevChapter.title}
                  </span>
                  {onJumpToChapter ? (
                    <button
                      type="button"
                      onClick={() => onJumpToChapter(outlinePosition.prevChapter!.number)}
                      className="shrink-0 whitespace-nowrap text-primary hover:underline"
                    >
                      翻看前章
                    </button>
                  ) : null}
                </div>
              ) : null}

              {outlineExpanded ? (
                <div className="space-y-2 border-t border-border/60 pt-2">
                  {outlinePosition?.vol ? (
                    <div className="space-y-0.5 text-2xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-foreground">{outlinePosition.vol.title}</span>
                        <span className="shrink-0 tabular-nums text-muted-foreground">
                          第 {outlinePosition.vol.chapterRange.from}–{outlinePosition.vol.chapterRange.to} 章
                        </span>
                      </div>
                      {outlinePosition.vol.goal ? (
                        <p className="leading-relaxed text-muted-foreground">卷目标：{outlinePosition.vol.goal}</p>
                      ) : null}
                    </div>
                  ) : (
                    <p className="text-2xs text-muted-foreground">尚未规划卷纲，可先去「大纲」分区或让叙述者起第一卷。</p>
                  )}

                  {outlinePosition?.scenes && outlinePosition.scenes.length > 0 ? (
                    <div className="space-y-1">
                      <span className="text-2xs font-medium text-muted-foreground">
                        已挂载场景节拍 ({outlinePosition.scenes.length})
                      </span>
                      <ul className="space-y-1">
                        {outlinePosition.scenes.map((sc, i) => (
                          <li key={sc.id} className="rounded border border-border/70 bg-background/60 px-2.5 py-1.5 text-2xs">
                            <span className="font-medium text-foreground">
                              {i + 1}. {sc.title}
                            </span>
                            {sc.summary ? <p className="mt-0.5 text-muted-foreground">{sc.summary}</p> : null}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {outlinePosition?.urgentHooks && outlinePosition.urgentHooks.length > 0 ? (
                    <div className="space-y-1">
                      <span className="text-2xs font-medium text-warning">到期/待收伏笔提醒</span>
                      <ul className="space-y-1">
                        {outlinePosition.urgentHooks.map((hook) => (
                          <li
                            key={hook.entryId}
                            className="flex items-center justify-between gap-2 rounded bg-warning/8 px-2 py-1 text-2xs text-warning"
                          >
                            <span className="truncate">{hook.title}</span>
                            <span className="shrink-0">第{hook.plantedChapter ?? "?"}章埋</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* 写前先想三件事（本章三问）：默认展开、紧凑轻量，填了自动并入写章指令，没填零打扰 */}
          <div className="rounded-xl bg-muted/35 px-3.5 py-2.5 space-y-2.5" data-testid="prep-three-questions-card">
            <button
              type="button"
              onClick={() => setThreeQuestionsOpen((prev) => !prev)}
              className="flex min-h-8 w-full items-center justify-between gap-2 text-left"
              data-testid="prep-three-questions-toggle"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                {threeQuestionsOpen ? (
                  <ChevronDown className="size-3.5 text-muted-foreground" />
                ) : (
                  <ChevronRight className="size-3.5 text-muted-foreground" />
                )}
                <HelpCircle className="size-3.5 text-primary" />
                <span className="text-xs font-semibold text-foreground">写前先想三件事</span>
                {activeWritingMethod ? (
                  <Badge variant="outline" className="h-5 border-border/70 bg-card px-1.5 text-2xs font-normal text-muted-foreground">
                    {activeWritingMethod.name}
                  </Badge>
                ) : null}
                {filledThreeQuestionCount > 0 ? (
                  <Badge className="h-5 px-1.5 text-2xs tabular-nums">已答 {filledThreeQuestionCount}/3</Badge>
                ) : (
                  <span className="text-2xs text-muted-foreground">可选，填一句会自动带给叙述者</span>
                )}
              </div>
              <span className="shrink-0 text-2xs text-muted-foreground">
                {threeQuestionsOpen ? "收起" : "展开"}
              </span>
            </button>

            {threeQuestionsOpen ? (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                {chapterQuestions.map((question, idx) => (
                  <div key={idx} className="space-y-1 rounded-lg bg-card/85 p-2.5">
                    <label
                      htmlFor={`prep-three-q-${idx}`}
                      className="block text-2xs font-medium leading-snug text-foreground"
                    >
                      <span className="mr-1 tabular-nums text-primary">{idx + 1}.</span>
                      {question}
                    </label>
                    <input
                      id={`prep-three-q-${idx}`}
                      type="text"
                      value={chapterQuestionAnswers[idx] ?? ""}
                      onChange={(e) => updateChapterQuestionAnswer(idx, e.target.value)}
                      placeholder="随手记一句，可留空…"
                      className="min-h-8 w-full rounded-md border border-border/80 bg-background px-2.5 py-1 text-xs text-foreground outline-none transition-colors focus:border-primary motion-reduce:transition-none"
                      data-testid={`prep-three-q-input-${idx}`}
                    />
                  </div>
                ))}
              </div>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <label htmlFor="prep-directive" className="block text-xs font-medium text-foreground">
              第 {effectiveChapterNumber} 章写作目标与指令
            </label>
            <textarea
              id="prep-directive"
              rows={3}
              value={directive}
              onChange={(e) => setDirective(e.target.value)}
              placeholder={model.resolvedDirective ?? "一句话说明本章目标，例如：林舟当堂拆穿旧账漏洞，迫使管事交出仓库钥匙…"}
              className="w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-xs leading-relaxed outline-none focus:border-primary"
              data-testid="prep-directive-input"
            />
            {model.needsUserConfirm && !directive.trim() ? (
              <label className="flex min-h-8 items-center gap-1.5 text-2xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={acceptFocusDefault}
                  onChange={(e) => setAcceptFocusDefault(e.target.checked)}
                />
                采用当前焦点的默认目标
              </label>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="prep-flesh-notes" className="text-xs font-medium text-foreground">
                本章关键细节 / 道具 / 对话包袱（防注水锚点，可选）
              </label>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={handleMemeAdaptation}
                className="min-h-8 shrink-0 gap-1 whitespace-nowrap px-2.5 text-2xs text-primary hover:bg-primary/10"
                data-testid="prep-meme-adapt-btn"
              >
                <Flame className="size-3.5" />
                <span>热梗二创转译</span>
              </Button>
            </div>
            <textarea
              id="prep-flesh-notes"
              rows={2}
              value={fleshNotes}
              onChange={(e) => setFleshNotes(e.target.value)}
              placeholder="例：1）补灵田折旧率算法与管事贪墨账本细节；2）对话里留半句双关讽刺；3）章末抛出黑市丹炉异响。"
              className="w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-xs leading-relaxed outline-none focus:border-primary"
            />
          </div>
        </section>

        {/* ════════════════════════════════════════════════════════════════
           步骤 2 · 写前资料、血肉供料与节奏微调（单列清晰分组，杜绝双栏挤压）
          ════════════════════════════════════════════════════════════════ */}
        <section className="rounded-xl bg-card p-4 ring-1 ring-border/70 space-y-3" data-testid="prep-supplies-section">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setSuppliesOpen((prev) => !prev)}
              className="flex min-h-8 items-center gap-2 text-left"
              data-testid="prep-supplies-toggle"
            >
              <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-2xs font-bold tabular-nums text-primary">
                2
              </span>
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground">
                <Wand2 className="size-3.5 text-primary" />
                血肉供料与参考资料（可选）
              </span>
              {selectedSupplyCount > 0 ? (
                <Badge className="h-5 px-1.5 text-2xs tabular-nums">已选 {selectedSupplyCount} 项</Badge>
              ) : (
                <span className="text-2xs text-muted-foreground">点选机制卡/文风范文或微调节拍</span>
              )}
              {suppliesOpen ? (
                <ChevronDown className="size-3.5 text-muted-foreground" />
              ) : (
                <ChevronRight className="size-3.5 text-muted-foreground" />
              )}
            </button>
            {onOpenDissectZone ? (
              <button
                type="button"
                onClick={onOpenDissectZone}
                className="inline-flex min-h-8 items-center whitespace-nowrap rounded-md px-2 text-2xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-primary motion-reduce:transition-none"
              >
                去拆书/文风库 →
              </button>
            ) : null}
          </div>

          {suppliesOpen ? (
            <div className="space-y-3 pt-1">
              {/* 已带入的拆书知识书要点：有内容才显示，无内容零噪音 */}
              {knowledgeBookGuidance ? (
                <div
                  className="rounded-lg bg-muted/40 px-3.5 py-2.5 space-y-2"
                  data-testid="prep-knowledge-books-card"
                >
                  <button
                    type="button"
                    onClick={() => setKnowledgeBooksOpen((prev) => !prev)}
                    className="flex min-h-8 w-full items-center justify-between gap-2 text-left"
                    data-testid="prep-knowledge-books-toggle"
                  >
                    <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-foreground">
                      {knowledgeBooksOpen ? (
                        <ChevronDown className="size-3.5 text-muted-foreground" />
                      ) : (
                        <ChevronRight className="size-3.5 text-muted-foreground" />
                      )}
                      <BookMarked className="size-3.5 text-primary" />
                      <span>
                        已带入的拆书知识书（
                        <span className="tabular-nums">{knowledgeBookGuidance.totalBooks}</span> 本）
                      </span>
                      <Badge variant="outline" className="h-5 border-primary/35 bg-primary/10 px-1.5 text-2xs font-normal text-primary">
                        已自动参与写章参考
                      </Badge>
                    </div>
                    <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                      {knowledgeBookGuidance.charCount > 0 ? `约 ${knowledgeBookGuidance.charCount.toLocaleString()} 字要点` : ""}
                    </span>
                  </button>

                  {knowledgeBooksOpen ? (
                    <ul className="space-y-1.5 border-t border-border/60 pt-2">
                      {knowledgeBookGuidance.items.map((item, idx) => (
                        <li
                          key={`${item.sourcePath || item.bookTitle}-${idx}`}
                          className="rounded-md bg-card px-3 py-2 text-2xs"
                          data-testid={`prep-knowledge-book-item-${idx}`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-foreground">《{item.bookTitle}》</span>
                            {item.sourcePath ? (
                              <span className="truncate text-2xs text-muted-foreground">{item.sourcePath}</span>
                            ) : null}
                          </div>
                          {item.excerpt ? (
                            <p className="mt-1 line-clamp-3 leading-relaxed text-muted-foreground">
                              {item.excerpt}
                            </p>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}

              {/* 机制卡与文风范文改为紧凑两列（仅在足够宽时并排）且固定单卡片信息密度 */}
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="space-y-2 rounded-lg bg-muted/30 p-3">
                  <div className="flex items-center justify-between text-xs font-medium text-foreground">
                    <span>可迁移机制卡 ({mechanisms.length})</span>
                    <span className="text-2xs tabular-nums text-muted-foreground">已选 {selectedMechanisms.size}</span>
                  </div>
                  {mechanisms.length === 0 ? (
                    <p className="text-2xs leading-relaxed text-muted-foreground">
                      暂未提炼机制卡，可在「拆书与文风」提炼后在此点选。
                    </p>
                  ) : (
                    <div className="max-h-44 space-y-1.5 overflow-y-auto pr-1">
                      {mechanisms.map((card) => {
                        const checked = selectedMechanisms.has(card.id);
                        const needsReview = card.status === "needs-review";
                        const confirming = confirmingCardId === card.id;
                        return (
                          <div
                            key={card.id}
                            className={cn(
                              "rounded-md border px-2.5 py-2 text-2xs transition-colors",
                              checked
                                ? "border-primary bg-primary/10 text-foreground"
                                : "border-border/60 bg-card hover:border-border",
                            )}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <button
                                type="button"
                                onClick={() => toggleMechanism(card.id)}
                                className="min-w-0 flex-1 text-left font-medium"
                              >
                                <span className="block truncate">{card.name}</span>
                              </button>
                              <div className="flex shrink-0 items-center gap-1">
                                {needsReview ? (
                                  <>
                                    <Badge
                                      variant="outline"
                                      className="h-4 border-warning/40 bg-warning/10 px-1 text-2xs text-warning"
                                    >
                                      待确认
                                    </Badge>
                                    {!card.needsTermSanitization ? (
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        disabled={confirmingCardId !== null}
                                        onClick={() => void handleConfirmMechanismCard(card.id, card.name)}
                                        className="min-h-8 whitespace-nowrap border-success/40 px-2 text-2xs text-success hover:bg-success/10"
                                        data-testid={`prep-confirm-mech-${card.id}`}
                                      >
                                        {confirming ? "确认中" : "一键确认"}
                                      </Button>
                                    ) : null}
                                  </>
                                ) : null}
                                {checked ? <Badge className="h-4 px-1 text-2xs">已选</Badge> : null}
                              </div>
                            </div>
                            {card.emotionChain || card.readerDesire ? (
                              <button
                                type="button"
                                onClick={() => toggleMechanism(card.id)}
                                className="mt-1 block w-full text-left"
                              >
                                <p className="line-clamp-1 text-muted-foreground">
                                  {card.emotionChain ?? card.readerDesire}
                                </p>
                              </button>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="space-y-2 rounded-lg bg-muted/30 p-3">
                  <div className="flex items-center justify-between text-xs font-medium text-foreground">
                    <span>已确认文风范文 ({styleSamples.length})</span>
                    <span className="text-2xs tabular-nums text-muted-foreground">已选 {selectedSamples.size}</span>
                  </div>
                  {styleSamples.length === 0 ? (
                    <p className="text-2xs leading-relaxed text-muted-foreground">
                      暂无已确认范文，蒸馏采纳或文风金库采纳后将自动出现在此。
                    </p>
                  ) : (
                    <div className="max-h-44 space-y-1.5 overflow-y-auto pr-1">
                      {styleSamples.map((smp) => {
                        const checked = selectedSamples.has(smp.id);
                        return (
                          <button
                            key={smp.id}
                            type="button"
                            onClick={() => toggleSample(smp.id)}
                            className={cn(
                              "min-h-8 w-full rounded-md border px-2.5 py-2 text-left text-2xs transition-colors motion-reduce:transition-none",
                              checked
                                ? "border-primary bg-primary/10 text-foreground"
                                : "border-border/60 bg-card hover:border-border",
                            )}
                          >
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="truncate font-medium text-foreground">
                                {smp.sourceTitle} · {SCENE_TYPE_LABELS[smp.sceneType] ?? smp.sceneType}
                              </span>
                              {checked ? <Badge className="h-4 shrink-0 px-1 text-2xs">已选</Badge> : null}
                            </div>
                            <p className="mt-1 line-clamp-2 text-muted-foreground">{smp.text}</p>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              {/* 情节点字数预算：默认折叠，避免未拆节点时塞满主界面 */}
              <div className="rounded-lg bg-muted/30 px-3 py-2" data-testid="prep-beats-section">
                <button
                  type="button"
                  onClick={() => setBeatsOpen((prev) => !prev)}
                  className="flex min-h-8 w-full items-center justify-between gap-2 text-left"
                  data-testid="prep-beats-toggle"
                >
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    {beatsOpen ? (
                      <ChevronDown className="size-3.5 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="size-3.5 text-muted-foreground" />
                    )}
                    <span>手动拆解情节点与字数预算</span>
                    {beatBudget.length > 0 ? (
                      <Badge variant="secondary" className="h-4 px-1.5 text-2xs">
                        {beatBudget.length} 个节拍
                      </Badge>
                    ) : (
                      <span className="text-2xs font-normal text-muted-foreground">默认由 AI 蓝图自动排节奏</span>
                    )}
                  </div>
                  {effectiveWordTarget > 0 ? (
                    <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                      目标 {effectiveWordTarget.toLocaleString()} 字
                    </span>
                  ) : null}
                </button>
                {beatsOpen ? (
                  <div className="mt-2.5 border-t border-border/60 pt-2.5">
                    <BeatBudgetEditor
                      chapterTarget={effectiveWordTarget}
                      value={beatBudget}
                      onChange={setBeatBudget}
                    />
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
        </section>

        {/* ════════════════════════════════════════════════════════════════
            步骤 3 · 派单起草（每屏仅 1 个实心 Primary 主按钮）
           ════════════════════════════════════════════════════════════════ */}
        <section
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/30 bg-primary/[0.04] px-4 py-3.5"
          data-testid="prep-step-3-dispatch"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-2xs font-bold text-primary-foreground">
              3
            </span>
            <div className="min-w-0">
              <p className="text-xs font-semibold text-foreground">交由右侧叙述者动笔</p>
              <p className="text-2xs text-muted-foreground">
                {selectedSupplyCount > 0 || beatBudget.length > 0
                  ? `已装配：${selectedMechanisms.size} 张机制卡 · ${selectedSamples.size} 段范文${beatBudget.length > 0 ? ` · ${beatBudget.length} 个手拆节拍` : ""}`
                  : "可先出场景蓝图再写正文，或直接起草完整章节。"}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => dispatchWrite("blueprint")}
              className="h-9 shrink-0 gap-1.5 whitespace-nowrap px-3 text-xs"
              data-testid="prep-run-blueprint"
            >
              <Compass className="size-3.5" />
              <span>先出场景蓝图</span>
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => dispatchWrite("chapter")}
              className="h-9 shrink-0 gap-1.5 whitespace-nowrap px-4 text-xs"
              data-testid="prep-run-chapter"
            >
              <PenLine className="size-3.5" />
              <span>交叙述者起草第 {effectiveChapterNumber} 章</span>
            </Button>
          </div>
        </section>

        {/* ════════════════════════════════════════════════════════════════
           底部诊断与参考区（低频/进阶信息，避免抢占首屏视觉焦点）
          ════════════════════════════════════════════════════════════════ */}
        <div className="space-y-3 pt-1">
          {/* 写前预检清单：无阻塞/告警时默认收起，有阻塞时自动可见 */}
          <section className="rounded-xl bg-card px-4 py-3 ring-1 ring-border/70 space-y-2" data-testid="prep-preflight-section">
            <button
              type="button"
              onClick={() => setPreflightOpen((prev) => !prev)}
              className="flex min-h-8 w-full items-center justify-between gap-2 text-left"
              data-testid="prep-preflight-toggle"
            >
              <div className="flex items-center gap-1.5">
                {preflightOpen || blockingOrWarnChecks.length > 0 ? (
                  <ChevronDown className="size-3.5 text-muted-foreground" />
                ) : (
                  <ChevronRight className="size-3.5 text-muted-foreground" />
                )}
                <BookOpen className="size-3.5 text-primary" />
                <h3 className="text-xs font-semibold text-foreground">写前检查状态</h3>
                {blockingOrWarnChecks.length > 0 ? (
                  <Badge variant="outline" className="h-4 border-warning/40 bg-warning/10 px-1.5 text-2xs tabular-nums text-warning">
                    {blockingOrWarnChecks.length} 项提醒
                  </Badge>
                ) : null}
              </div>
              <span className="truncate text-2xs text-muted-foreground">{model.headline}</span>
            </button>

            {preflightOpen || blockingOrWarnChecks.length > 0 ? (
              model.checks.length > 0 ? (
                <ul className="space-y-1.5 border-t border-border/60 pt-2">
                  {model.checks.map((check, idx) => {
                    const icon = CHECK_ICON[check.state];
                    return (
                      <li
                        key={`${check.code}-${idx}`}
                        className="flex items-start gap-2 rounded-md bg-muted/35 px-2.5 py-2 text-2xs"
                      >
                        <span className={cn("mt-0.5 font-bold", icon.cls)}>{icon.glyph}</span>
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-foreground">{check.label}</div>
                          {check.explanation?.suggestedAction || check.message ? (
                            <p className="mt-0.5 text-muted-foreground">
                              {check.explanation?.suggestedAction ?? check.message}
                            </p>
                          ) : null}
                        </div>
                        {check.fixAction ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={fixBusy !== null}
                            onClick={() => void handleFixAction(check.fixAction!)}
                            className="min-h-8 shrink-0 whitespace-nowrap px-2.5 text-2xs"
                          >
                            {fixBusy === check.fixAction ? "处理中" : "一键修"}
                          </Button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="border-t border-border/60 pt-2 text-2xs text-muted-foreground">
                  当前没有写前检查的阻断或提醒。
                </p>
              )
            ) : null}
          </section>

          {/* 本章送给 AI 的资料概览 */}
          <PrepInjectionPreviewCard preflightRaw={preflightRaw} loading={preflightLoading} />

          {/* 创作罗盘（近 1–3 章焦点，按需折叠，避免与本章指令框抢主次） */}
          <section className="rounded-xl bg-card px-4 py-3 ring-1 ring-border/70 space-y-2" data-testid="prep-compass-section">
            <button
              type="button"
              onClick={() => setCompassOpen((prev) => !prev)}
              className="flex min-h-8 w-full items-center justify-between gap-2 text-left"
              data-testid="prep-compass-toggle"
            >
              <div className="flex items-center gap-1.5">
                {compassOpen ? (
                  <ChevronDown className="size-3.5 text-muted-foreground" />
                ) : (
                  <ChevronRight className="size-3.5 text-muted-foreground" />
                )}
                <Compass className="size-3.5 text-primary" />
                <h3 className="text-xs font-semibold text-foreground">创作罗盘（近 1–3 章方向约束）</h3>
              </div>
              <span className="text-2xs text-muted-foreground">
                {compassOpen ? "收起" : "点击展开编辑"}
              </span>
            </button>
            {compassOpen ? (
              <div className="pt-1">
                <CreativeCompassPanel bookId={bookId} onFillDirective={(goal) => setDirective(goal)} />
              </div>
            ) : null}
          </section>
        </div>
      </div>

      {/* 卡文破局抽屉（7 招网文破局招式） */}
      <StuckBreakerDrawer
        open={stuckBreakerOpen}
        onClose={() => setStuckBreakerOpen(false)}
        chapterNumber={effectiveChapterNumber}
        chapterGoal={directive.trim() || targetChapter?.summary || model.resolvedDirective || undefined}
        onApplyToDirective={handleApplyStuckBreaker}
        onSendToNarrator={onSendToNarrator ? handleSendStuckBreakerToNarrator : undefined}
      />
    </div>
  );
  }
