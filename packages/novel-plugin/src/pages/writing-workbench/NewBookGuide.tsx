import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Compass,
  Feather,
  Layers,
  PenLine,
  Shuffle,
  SlidersHorizontal,
  Sparkles,
  TrendingUp,
  UserRound,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { fetchJson, postApi } from "@/hooks/use-api";
import { cn } from "@/lib/utils";
import { getGenreComplexity, type GenreComplexity } from "../../engine/jingwei/genre-templates";
import { BUILTIN_WRITING_METHODS, SNOWFLAKE_METHOD } from "../../engine/writing-methods/builtin/index";
import type { WritingMethod, WritingMethodLayer } from "../../engine/writing-methods/types";
import { recordBookCreationEdit, type BookCreationStepId } from "./book-creation/book-creation-client";
import { CraftCapsuleSection } from "./craft/CraftCapsuleRow";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type AnswerMode = "preset" | "custom" | "random";

interface GuideAnswer {
  mode: AnswerMode;
  value: string;
}

/** guided-setup 返回体里前端会用到的部分。 */
export interface GuidedSetupOutcome {
  readonly ok?: boolean;
  readonly writingMethodId?: string;
  readonly recommendedWritingSkills?: readonly {
    readonly name: string;
    readonly reason: string;
    readonly kind?: string;
  }[];
  readonly matchedGenreCluster?: string | null;
}

interface GuidedSetupInitialData {
  readonly method?: WritingMethod | null;
  readonly premise?: string | null;
  readonly genre?: string | null;
}

interface WritingMethodVerifyData {
  readonly method?: { readonly id?: string } | null;
}

type SetupLoadStatus = "loading" | "ready" | "error";

export interface NewBookGuideProps {
  bookId: string;
  bookTitle: string;
  /** 开书引导提交成功后回调；带上 guided-setup 的返回体供上层做后续编排。 */
  onComplete: (outcome?: GuidedSetupOutcome) => void;
  /** 每层的「帮我想 3 个方向」与胶囊「和叙述者讨论」：把中文指令送进当前叙述者。 */
  onSendToNarrator?: (message: string) => Promise<void> | void;
}

/**
 * 立书四层向导 → 立书五步的对应关系（五步见服务端 book-creation/state.ts）：
 * - 第 1 层（题材 + 一句话立意）→ 故事核 story-core
 * - 第 2 层（主角与金手指）→ 主角 protagonist
 * - 第 3 层（故事骨架）→ 近似对应卷纲节拍 volume-beats（骨架覆盖全书走向，是节拍的上游蓝本）
 * - 第 4 层（发布平台与写作偏好）→ 不属于内容五步，不硬凑
 * 五步里的「人物关系网」「章纲场景」在开书阶段还没有内容可写，不在向导里出现。
 */
const LAYER_STEP: Readonly<Partial<Record<LayerIndex, BookCreationStepId>>> = {
  0: "story-core",
  1: "protagonist",
  2: "volume-beats",
};

type LayerIndex = 0 | 1 | 2 | 3;

interface GuideLayerMeta {
  readonly index: LayerIndex;
  readonly id: string;
  readonly shortTitle: string;
  readonly title: string;
  readonly subtitle: string;
}

// ---------------------------------------------------------------------------
// 常量与引导素材（纯大白话，无技术术语）
// ---------------------------------------------------------------------------

/** 默认将雪花写作法排在首位，其余沿用内置顺序。 */
const ORDERED_WRITING_METHODS: readonly WritingMethod[] = [
  SNOWFLAKE_METHOD,
  ...BUILTIN_WRITING_METHODS.filter((method) => method.id !== SNOWFLAKE_METHOD.id),
];

const FIT_LENGTH_LABELS: Readonly<Record<"long" | "medium" | "short", string>> = {
  long: "长篇",
  medium: "中篇",
  short: "短篇",
};

const COMPLEXITY_META: Readonly<Record<GenreComplexity, { readonly label: string; readonly hint: string }>> = {
  light: { label: "轻快设定", hint: "聚焦主角与核心冲突，世界观和力量体系可按需展开" },
  medium: { label: "中度设定", hint: "建议补一句世界背景，其余可边写边长" },
  heavy: { label: "宏大世界", hint: "建议先定好世界格局和力量阶梯，后面更好铺排" },
};

const GUIDE_LAYERS: readonly GuideLayerMeta[] = [
  {
    index: 0,
    id: "premise",
    shortTitle: "一句话立意",
    title: "先定题材，再用一句话说清这本书",
    subtitle: "先把故事最抓人的念头落下来，先不剧透结局",
  },
  {
    index: 1,
    id: "character",
    shortTitle: "主角与金手指",
    title: "立住主角、独有优势与整体基调",
    subtitle: "读者点进来先认人，再看他凭什么在困境里翻盘",
  },
  {
    index: 2,
    id: "skeleton",
    shortTitle: "故事骨架",
    title: "把一句话展开成故事骨架",
    subtitle: "按所选写作法勾勒关键转折，也可以留空进工作台再磨",
  },
  {
    index: 3,
    id: "publish",
    shortTitle: "出版与协作",
    title: "定好发布平台、章字数与协作手感",
    subtitle: "告诉 AI 你的更新习惯和文风把关尺度",
  },
];

const GENRE_PRESETS: readonly string[] = [
  "玄幻", "仙侠", "武侠", "都市", "科幻", "历史", "言情", "悬疑",
  "游戏", "末日", "穿越", "重生", "系统流", "无限流", "诡秘", "赘婿",
  "种田", "官场", "军事", "体育", "同人", "轻小说", "克苏鲁", "赛博朋克",
  "修真", "灵异",
];

const PREMISE_PRESETS: readonly string[] = [
  "废柴逆袭成神",
  "穿越异世重生",
  "都市隐藏高手",
  "星际文明崛起",
  "修仙问道长生",
  "系统流升级打怪",
];

const PREMISE_INSPIRATIONS: readonly string[] = [
  "一个账房学徒发现宗门欠条能改写命数，被迫卷入千年债局。",
  "被贬边城的寒门小吏靠前世记忆破奇案，步步查到朝堂暗手。",
  "外卖骑手意外听见旧物残响，靠修补执念在都市暗面立足。",
  "末日废土里的维修工捡到一台会说谎的星舰核心，带人杀出封锁区。",
  "失忆剑修在凡间开杂货铺，每天顺手替邻里解厄却引来旧敌追杀。",
];

const PROTAGONIST_PRESETS: readonly string[] = [
  "隐忍型天才",
  "热血莽夫",
  "腹黑谋士",
  "佛系咸鱼",
  "冷面杀手",
  "苟住发育型",
];

const PROTAGONIST_INSPIRATIONS: readonly string[] = [
  "表面温和好说话、实则记仇又算账极细的落魄账房，只想护住家人安稳度日。",
  "惜命怕麻烦却总被推到风口浪尖的边缘修士，嘴上认怂手里从不手软。",
  "把一切情绪藏在玩笑背后的落难世子，核心渴望是夺回被抹掉的姓氏。",
];

const GOLDEN_FINGER_PRESETS: readonly string[] = [
  "系统面板",
  "前世记忆",
  "特殊血脉",
  "神秘空间",
  "时间回溯",
  "无金手指（凡人流）",
];

const WORLD_PRESETS: readonly string[] = [
  "九州大陆修真界",
  "现代都市暗面",
  "星际联邦时代",
  "架空古代王朝",
  "末日废墟",
  "蒸汽朋克异世",
];

const POWER_SYSTEM_PRESETS: readonly string[] = [
  "练气→筑基→金丹→元婴",
  "武者九重→宗师→大宗师",
  "序列途径（诡秘类）",
  "异能觉醒等级",
  "斗气大陆式",
  "无超凡（纯现实）",
];

const TONE_PRESETS: readonly string[] = [
  "热血爽文",
  "轻松日常",
  "沉重黑暗",
  "悬疑烧脑",
  "温馨治愈",
  "黑色幽默",
  "冷峻质朴",
  "沙雕轻快",
];

const PHILOSOPHY_PRESETS: readonly string[] = [
  "建筑师派（先大纲后写作）",
  "花园派（边写边发现）",
  "混合（粗纲+自由发挥）",
];

const PLATFORM_PRESETS: readonly string[] = [
  "起点中文网",
  "番茄小说",
  "飞卢小说",
  "晋江文学城",
  "七猫小说",
  "暂不确定",
];

const CHAPTER_LENGTH_PRESETS: readonly string[] = [
  "2000字（短章）",
  "3000字（标准）",
  "4000字（长章）",
  "5000字+（超长章）",
];

const AI_TASTE_PRESETS: readonly string[] = [
  "零容忍（明显模板腔均需人工复核）",
  "低容忍（明显 AI 味需修改）",
  "中等（能读通就行）",
  "不在意",
];

const STANDARD_PAYLOAD_FIELDS = [
  "genre",
  "premise",
  "protagonist",
  "goldenFinger",
  "worldModel",
  "powerSystem",
  "tone",
  "writingPhilosophy",
  "platform",
  "chapterWordCount",
  "aiTasteLevel",
] as const;

type StandardFieldKey = (typeof STANDARD_PAYLOAD_FIELDS)[number];

// ---------------------------------------------------------------------------
// 辅助函数
// ---------------------------------------------------------------------------

function pickNextInspiration(pool: readonly string[], current: string): string {
  const idx = pool.indexOf(current);
  return pool[(idx + 1 + pool.length) % pool.length] ?? pool[0] ?? "";
}

function findLayerByTarget(
  method: WritingMethod,
  targets: readonly WritingMethodLayer["output"]["target"][],
): WritingMethodLayer | undefined {
  return method.layers.find((layer) => targets.includes(layer.output.target));
}

function buildSkeletonTemplate(method: WritingMethod): string {
  if (method.id === "snowflake") {
    return [
      "开局局面：",
      "第一次灾难（约 1/4 处）：",
      "第二次灾难（约中点）：",
      "第三次灾难（约 3/4 处）：",
      "结局方向：",
    ].join("\n");
  }
  const skeletonLayers = method.layers.filter(
    (layer) => layer.output.target === "outline" || layer.output.target === "volume",
  );
  const questions = skeletonLayers.flatMap((layer) => layer.questions).slice(0, 4);
  if (questions.length === 0) {
    return ["开局局面：", "中段升级：", "高潮转折：", "结局方向："].join("\n");
  }
  return questions.map((question, idx) => `${idx + 1}. ${question}\n`).join("\n");
}

function hasFilledAnswer(answer: GuideAnswer | undefined): boolean {
  return Boolean(answer && answer.mode !== "random" && answer.value.trim().length > 0);
}

function displayAnswer(answer: GuideAnswer | undefined): string | null {
  if (!answer) return null;
  if (answer.mode === "random") return "交由 AI 随机发挥";
  const trimmed = answer.value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const FOCUS_RING_CLASS =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 focus-visible:ring-offset-1 focus-visible:ring-offset-background";

function isValidWritingMethod(value: unknown): value is WritingMethod {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<WritingMethod>;
  return (
    typeof candidate.id === "string"
    && candidate.id.trim().length > 0
    && typeof candidate.name === "string"
    && candidate.name.trim().length > 0
    && Array.isArray(candidate.layers)
    && Array.isArray(candidate.pacingAnchors)
    && Boolean(candidate.fit && Array.isArray(candidate.fit.length))
  );
}

function formatAnchorPosition(anchor: WritingMethod["pacingAnchors"][number]): string {
  if (typeof anchor.ratio === "number") {
    return `${Math.round(anchor.ratio * 100)}% 处`;
  }
  if (typeof anchor.words === "number") {
    return anchor.words >= 10_000
      ? `约 ${Number((anchor.words / 10_000).toFixed(1))} 万字`
      : `约 ${anchor.words.toLocaleString("zh-CN")} 字`;
  }
  return anchor.scope === "volume" ? "本卷内" : "全书内";
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function NewBookGuide({ bookId, bookTitle, onComplete, onSendToNarrator }: NewBookGuideProps) {
  const [setupStatus, setSetupStatus] = useState<SetupLoadStatus>("loading");
  const [setupError, setSetupError] = useState<string | null>(null);
  const [loadedMethod, setLoadedMethod] = useState<WritingMethod | null>(null);
  const [expectedMethodId, setExpectedMethodId] = useState<string | null>(null);
  const [savedPremise, setSavedPremise] = useState("");
  const [savedGenre, setSavedGenre] = useState("");

  const [selectedMethodId, setSelectedMethodId] = useState<string>(SNOWFLAKE_METHOD.id);
  const [activeLayer, setActiveLayer] = useState<LayerIndex>(0);
  const [answers, setAnswers] = useState<Partial<Record<StandardFieldKey, GuideAnswer>>>({});
  const [storySkeleton, setStorySkeleton] = useState("");
  const [showOptionalWorld, setShowOptionalWorld] = useState(false);
  const [showAnchors, setShowAnchors] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 提交成功后先停在摘要屏：让作者当场看见系统按他的回答挑了哪些技能、为什么挑，
  // 而不是事后自己去设置页翻找。
  const [outcome, setOutcome] = useState<GuidedSetupOutcome | null>(null);
  const [marketSnapLoading, setMarketSnapLoading] = useState(false);
  const [marketSnapHint, setMarketSnapHint] = useState<{
    readonly categories: readonly string[];
    readonly totalBooks: number;
    readonly error?: string;
  } | null>(null);

  const loadSeqRef = useRef(0);
  const methodButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const layerTabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const loadInitialSetup = useCallback(async (targetBookId: string) => {
    const seq = ++loadSeqRef.current;
    setSetupStatus("loading");
    setSetupError(null);
    setLoadedMethod(null);
    setExpectedMethodId(null);
    setSelectedMethodId(SNOWFLAKE_METHOD.id);
    setSavedPremise("");
    setSavedGenre("");
    setAnswers({});
    setStorySkeleton("");
    setActiveLayer(0);
    setError(null);
    setOutcome(null);
    setMarketSnapHint(null);
    setSubmitting(false);

    try {
      const data = await fetchJson<GuidedSetupInitialData>(
        `/books/${encodeURIComponent(targetBookId)}/guided-setup`,
      );
      if (loadSeqRef.current !== seq) return;
      if (!data || !isValidWritingMethod(data.method)) {
        throw new Error("未能读取本书当前写作法，请重试。");
      }
      const initialPremise = typeof data.premise === "string" ? data.premise.trim() : "";
      const initialGenre = typeof data.genre === "string" ? data.genre.trim() : "";
      setLoadedMethod(data.method);
      setExpectedMethodId(data.method.id);
      setSelectedMethodId(data.method.id);
      setSavedPremise(initialPremise);
      setSavedGenre(initialGenre);
      if (initialGenre) {
        const genreMode: AnswerMode = GENRE_PRESETS.includes(initialGenre) ? "preset" : "custom";
        setAnswers({ genre: { mode: genreMode, value: initialGenre } });
      }
      setSetupStatus("ready");
    } catch (err) {
      if (loadSeqRef.current !== seq) return;
      setSetupStatus("error");
      setSetupError(err instanceof Error ? err.message : "读取开书设定失败，请重试。");
    }
  }, []);

  useEffect(() => {
    void loadInitialSetup(bookId);
    return () => {
      loadSeqRef.current += 1;
    };
  }, [bookId, loadInitialSetup]);

  const availableMethods = useMemo<readonly WritingMethod[]>(() => {
    if (!loadedMethod) return ORDERED_WRITING_METHODS;
    if (ORDERED_WRITING_METHODS.some((m) => m.id === loadedMethod.id)) {
      return ORDERED_WRITING_METHODS.map((m) => (m.id === loadedMethod.id ? loadedMethod : m));
    }
    return [loadedMethod, ...ORDERED_WRITING_METHODS];
  }, [loadedMethod]);

  const selectedMethod = useMemo(
    () => availableMethods.find((m) => m.id === selectedMethodId) ?? loadedMethod ?? SNOWFLAKE_METHOD,
    [availableMethods, loadedMethod, selectedMethodId],
  );

  const hasSavedPremise = savedPremise.length > 0;
  const canSubmit = setupStatus === "ready" && Boolean(expectedMethodId) && !submitting;
  const isBusy = setupStatus === "loading" || submitting;

  const selectedGenre = answers.genre && answers.genre.mode !== "random" ? answers.genre.value : "";
  const complexity = getGenreComplexity(selectedGenre);
  const complexityMeta = COMPLEXITY_META[complexity];

  const premiseLayer = useMemo(
    () => findLayerByTarget(selectedMethod, ["premise"]),
    [selectedMethod],
  );
  const characterLayer = useMemo(
    () => findLayerByTarget(selectedMethod, ["character"]),
    [selectedMethod],
  );
  const skeletonLayers = useMemo(() => {
    const matched = selectedMethod.layers.filter(
      (layer) =>
        layer.output.target === "outline"
        || layer.output.target === "volume"
        || layer.output.target === "chapter-outline",
    );
    return matched.length > 0 ? matched.slice(0, 2) : selectedMethod.layers.slice(0, 2);
  }, [selectedMethod]);

  const setFieldAnswer = (field: StandardFieldKey, mode: AnswerMode, value: string) => {
    setAnswers((prev) => ({ ...prev, [field]: { mode, value } }));
  };

  const togglePreset = (field: StandardFieldKey, preset: string) => {
    setAnswers((prev) => {
      const current = prev[field];
      if (current?.mode === "preset" && current.value === preset) {
        const next = { ...prev };
        delete next[field];
        return next;
      }
      return { ...prev, [field]: { mode: "preset", value: preset } };
    });
  };

  const handleLoadMarketRef = async () => {
    if (marketSnapLoading) return;
    const seq = loadSeqRef.current;
    setMarketSnapLoading(true);
    try {
      const platformAnswer = answers.platform?.value ?? "";
      const platform = platformAnswer.includes("番茄") ? "fanqie" : "qidian";
      const data = await fetchJson<{
        analysis?: { summary?: { total_books?: number; top_categories?: string[] } };
      }>(`/api/market/snapshots?platform=${platform}&analyze=true`);
      if (loadSeqRef.current !== seq) return;
      const summary = data?.analysis?.summary;
      setMarketSnapHint({
        categories: Array.isArray(summary?.top_categories) ? summary.top_categories.slice(0, 6) : [],
        totalBooks: typeof summary?.total_books === "number" ? summary.total_books : 0,
      });
    } catch (err) {
      if (loadSeqRef.current !== seq) return;
      setMarketSnapHint({
        categories: [],
        totalBooks: 0,
        error: err instanceof Error ? err.message : "读取榜单数据失败",
      });
    } finally {
      if (loadSeqRef.current === seq) {
        setMarketSnapLoading(false);
      }
    }
  };

  // 每层是否有有效填写，用于导航完成态与小卡计数
  const layerCompletion = useMemo<readonly boolean[]>(() => {
    const layer0 = hasFilledAnswer(answers.genre) || hasFilledAnswer(answers.premise) || hasSavedPremise;
    const layer1 =
      hasFilledAnswer(answers.protagonist)
      || hasFilledAnswer(answers.goldenFinger)
      || hasFilledAnswer(answers.tone)
      || hasFilledAnswer(answers.worldModel)
      || hasFilledAnswer(answers.powerSystem);
    const layer2 = storySkeleton.trim().length > 0;
    const layer3 =
      hasFilledAnswer(answers.platform)
      || hasFilledAnswer(answers.chapterWordCount)
      || hasFilledAnswer(answers.writingPhilosophy)
      || hasFilledAnswer(answers.aiTasteLevel);
    return [layer0, layer1, layer2, layer3];
  }, [answers, storySkeleton, hasSavedPremise]);

  const filledFieldCount = useMemo(() => {
    const standardCount = STANDARD_PAYLOAD_FIELDS.filter((key) => {
      if (key === "premise" && hasSavedPremise) return true;
      return hasFilledAnswer(answers[key]);
    }).length;
    return standardCount + (storySkeleton.trim().length > 0 ? 1 : 0);
  }, [answers, storySkeleton, hasSavedPremise]);

  const handleSkipCurrentLayer = () => {
    if (activeLayer === 0) {
      setAnswers((prev) => ({
        ...prev,
        genre: prev.genre ?? { mode: "random", value: "" },
        ...(hasSavedPremise ? {} : { premise: prev.premise ?? { mode: "random", value: "" } }),
      }));
    } else if (activeLayer === 1) {
      setAnswers((prev) => ({
        ...prev,
        protagonist: prev.protagonist ?? { mode: "random", value: "" },
        goldenFinger: prev.goldenFinger ?? { mode: "random", value: "" },
        tone: prev.tone ?? { mode: "random", value: "" },
      }));
    } else if (activeLayer === 3) {
      setAnswers((prev) => ({
        ...prev,
        platform: prev.platform ?? { mode: "random", value: "" },
        chapterWordCount: prev.chapterWordCount ?? { mode: "random", value: "" },
        writingPhilosophy: prev.writingPhilosophy ?? { mode: "random", value: "" },
        aiTasteLevel: prev.aiTasteLevel ?? { mode: "random", value: "" },
      }));
    }

    if (activeLayer < 3) {
      setActiveLayer((prev) => (prev + 1) as LayerIndex);
    } else {
      void handleSubmit();
    }
  };

  const handleNextLayer = () => {
    if (activeLayer < 3) {
      setActiveLayer((prev) => (prev + 1) as LayerIndex);
    }
  };

  const handlePrevLayer = () => {
    if (activeLayer > 0) {
      setActiveLayer((prev) => (prev - 1) as LayerIndex);
    }
  };

  const handleLayerKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: LayerIndex) => {
    let nextIndex: LayerIndex | null = null;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      nextIndex = ((index + 1) % 4) as LayerIndex;
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      nextIndex = ((index + 3) % 4) as LayerIndex;
    } else if (event.key === "Home") {
      event.preventDefault();
      nextIndex = 0;
    } else if (event.key === "End") {
      event.preventDefault();
      nextIndex = 3;
    }
    if (nextIndex !== null) {
      setActiveLayer(nextIndex);
      layerTabRefs.current[nextIndex]?.focus();
    }
  };

  const handleMethodKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (isBusy) return;
    const count = availableMethods.length;
    if (count === 0) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      nextIndex = (index + 1) % count;
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      nextIndex = (index - 1 + count) % count;
    }
    if (nextIndex !== null) {
      const next = availableMethods[nextIndex];
      if (next) {
        setSelectedMethodId(next.id);
        methodButtonRefs.current[nextIndex]?.focus();
      }
    }
  };

  // 每层已写内容的汇总（一句话给叙述者和胶囊用）：预设与手写都算，空层返回空串。
  const layerContentText = (layer: LayerIndex): string => {
    const take = (...fields: StandardFieldKey[]) =>
      fields
        .map((field) => answers[field])
        .filter((answer) => answer && answer.mode !== "random" && answer.value.trim())
        .map((answer) => answer!.value.trim());
    if (layer === 0) {
      return [...take("genre"), ...(hasSavedPremise ? [savedPremise] : take("premise"))].join("\n");
    }
    if (layer === 1) return [...take("protagonist", "goldenFinger", "tone", "worldModel", "powerSystem")].join("\n");
    if (layer === 2) return storySkeleton.trim();
    return [...take("platform", "chapterWordCount", "writingPhilosophy", "aiTasteLevel")].join("\n");
  };

  // 「帮我想 3 个方向」：只让叙述者出差异化候选供作者挑，严禁替他定稿。
  const handleAskThreeDirections = async (layer: LayerIndex) => {
    if (!onSendToNarrator) return;
    const meta = GUIDE_LAYERS[layer];
    const content = layerContentText(layer);
    setError(null);
    try {
      await onSendToNarrator([
        `我正在开新书，进行到「${meta.shortTitle}」这一步。请就这一步给我 3 个差异化方向供我挑选，每个方向两三句话说清它会带来什么不一样的故事，不要替我定稿、不要直接写进设定。`,
        content ? `\n我目前已经写了：\n${content}` : "\n我这一步还没写内容，请从零开始发散。",
      ].join("\n"));
    } catch (error) {
      setError(error instanceof Error ? error.message : "未能把请求发给叙述者，请重试。");
    }
  };

  const handleSubmit = async () => {
    if (submitting || setupStatus !== "ready" || !expectedMethodId) return;
    const seq = loadSeqRef.current;
    const submitBookId = bookId;
    const targetMethodId = selectedMethod.id;

    setSubmitting(true);
    setError(null);
    try {
      const payload: Record<string, { mode: AnswerMode; value: string }> = {};
      for (const field of STANDARD_PAYLOAD_FIELDS) {
        if (field === "premise" && hasSavedPremise) continue;
        const current = answers[field];
        payload[field] = current && (current.mode === "random" || current.value.trim())
          ? current
          : { mode: "random", value: "" };
      }
      payload.writingMethod = { mode: "preset", value: targetMethodId };
      if (storySkeleton.trim()) {
        payload.storySkeleton = { mode: "custom", value: storySkeleton.trim() };
      }

      const result = (await postApi(
        `/books/${encodeURIComponent(submitBookId)}/guided-setup`,
        { answers: payload, expectedMethodId },
      )) as GuidedSetupOutcome | null;
      if (loadSeqRef.current !== seq) return;

      if (!result || result.ok !== true || result.writingMethodId !== targetMethodId) {
        throw new Error(
          result?.writingMethodId && result.writingMethodId !== targetMethodId
            ? "写作法保存结果与所选不一致，未完成保存，请重试。"
            : "开书设定保存未确认生效，请重试。",
        );
      }

      const verified = await fetchJson<WritingMethodVerifyData>(
        `/books/${encodeURIComponent(submitBookId)}/writing-method`,
      );
      if (loadSeqRef.current !== seq) return;

      if (verified?.method?.id !== targetMethodId) {
        throw new Error("已提交但核对本书写作法未生效，请重试保存。");
      }

      // 立书五步标脏：仅对本次实际修改过的层记一次实质修改，服务端自动把下游标为待核对。
      // 这是温和的后台记账（失败只影响提醒出现与否），不阻断也不打扰开书主流程。
      const genreChanged = hasFilledAnswer(answers.genre) && answers.genre!.value.trim() !== savedGenre;
      const premiseChanged = !hasSavedPremise && hasFilledAnswer(answers.premise);
      const layerModified: Readonly<Record<0 | 1 | 2, boolean>> = {
        0: genreChanged || premiseChanged,
        1: layerContentText(1).length > 0,
        2: storySkeleton.trim().length > 0,
      };
      const layerNotes: Readonly<Partial<Record<LayerIndex, string>>> = {
        0: `题材与一句话立意：${layerContentText(0).slice(0, 60)}`,
        1: `主角与金手指：${layerContentText(1).slice(0, 60)}`,
        2: `故事骨架：${storySkeleton.trim().slice(0, 60)}`,
      };
      for (const layer of [0, 1, 2] as const) {
        const step = LAYER_STEP[layer];
        if (!step || !layerModified[layer]) continue;
        try {
          await recordBookCreationEdit(submitBookId, step, {
            ...(layerNotes[layer] ? { note: layerNotes[layer]! } : {}),
          });
        } catch {
          // 记账失败不让开书流程跟着失败；下游提醒只是少出现一次。
        }
      }
      if (loadSeqRef.current !== seq) return;

      const recommended = result.recommendedWritingSkills ?? [];
      if (recommended.length > 0) {
        setOutcome(result);
        return;
      }
      onComplete(result);
    } catch (err) {
      if (loadSeqRef.current === seq) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (loadSeqRef.current === seq) {
        setSubmitting(false);
      }
    }
  };

  // ---------------------------------------------------------------------------
  // 提交后的推荐技能摘要屏（保持原有清晰流程）
  // ---------------------------------------------------------------------------
  if (outcome) {
    const recommended = outcome.recommendedWritingSkills ?? [];
    return (
      <div className="flex h-full flex-col items-center justify-center p-6" data-testid="new-book-guide-summary">
        <div className="w-full max-w-lg space-y-5 rounded-xl bg-card p-6 shadow-xs ring-1 ring-border/70">
          <div className="space-y-1.5 text-center">
            <Badge variant="outline" className="border-primary/40 bg-primary/10 text-primary">
              {selectedMethod.name}
            </Badge>
            <h2 className="text-lg font-semibold text-foreground">设定已保存</h2>
            <p className="text-sm text-muted-foreground">
              已按你的回答挑好 <span className="tabular-nums font-medium text-foreground">{recommended.length}</span> 个写作技能
              {outcome.matchedGenreCluster ? `（题材方向：${outcome.matchedGenreCluster}）` : ""}。
              进入工作台后，AI 会先和你确认要启用哪些，再追问几个关键设定。
            </p>
          </div>

          <ul className="space-y-2">
            {recommended.map((skill) => (
              <li key={skill.name} className="rounded-lg bg-muted/40 px-3.5 py-2.5">
                <p className="text-sm font-medium text-foreground">{skill.name}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">{skill.reason}</p>
              </li>
            ))}
          </ul>

          <p className="text-xs text-muted-foreground">
            这些只是建议，还没有启用。你可以在对话里增删，也能随时去「本书设置 › 写作技能」里自己调。
          </p>

          <Button
            className="min-h-9 w-full"
            onClick={() => onComplete(outcome)}
            data-testid="new-book-guide-continue"
          >
            <Check className="mr-1.5 size-4" />
            进入工作台
          </Button>
        </div>
      </div>
    );
  }

  const currentLayerMeta = GUIDE_LAYERS[activeLayer];
  const premiseLength = answers.premise && answers.premise.mode !== "random"
    ? answers.premise.value.trim().length
    : 0;
  const shouldShowWorldExpanded = complexity !== "light" || showOptionalWorld;
  const shouldShowPowerExpanded = complexity === "heavy" || showOptionalWorld;

  const marketRefPanel = marketSnapHint ? (
    <div
      className="space-y-2 rounded-lg bg-muted/45 px-3.5 py-2.5 text-xs"
      data-testid="new-book-guide-market-hint"
    >
      {marketSnapHint.error ? (
        <p className="text-destructive">{marketSnapHint.error}</p>
      ) : marketSnapHint.categories.length > 0 ? (
        <>
          <p className="text-muted-foreground">
            已参考最新榜单（<span className="tabular-nums">{marketSnapHint.totalBooks}</span> 本在榜样本），点击热门题材可直接填入：
          </p>
          <div className="flex flex-wrap gap-1.5">
            {marketSnapHint.categories.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setFieldAnswer("genre", "custom", cat)}
                className="min-h-8 rounded-md bg-card px-2.5 py-1 text-xs font-medium text-primary ring-1 ring-primary/30 transition-colors hover:bg-primary/10 motion-reduce:transition-none"
              >
                {cat}
              </button>
            ))}
          </div>
        </>
      ) : (
        <p className="text-muted-foreground">
          还没有最近的榜单数据；先去「市场扫榜」扫一次，再回来对照选材。
        </p>
      )}
    </div>
  ) : null;

  return (
    <div
      className="h-full min-h-0 overflow-y-auto bg-background px-4 py-5 sm:px-6"
      data-testid="new-book-guide"
      aria-busy={isBusy}
    >
      <div className="mx-auto max-w-5xl space-y-5">
        {/* 头部标题 + 写作法选择条 */}
        <header className="space-y-3 rounded-xl bg-card px-5 py-4 ring-1 ring-border/70">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline" className="border-primary/35 bg-primary/10 text-primary">
                  <Sparkles className="mr-1 size-3" />
                  四层立书向导
                </Badge>
                <span className="text-xs tabular-nums text-muted-foreground">
                  第 {activeLayer + 1} / 4 层 · 已填 {filledFieldCount} 项
                </span>
              </div>
              <h2 className="nf-display text-lg font-semibold text-foreground">
                {bookTitle === "未命名作品" ? "从一句话长出一本书" : `为《${bookTitle}》搭起故事骨架`}
              </h2>
              <p className="text-xs text-muted-foreground">
                先粗后细、一层层展开；每一层都可以跳过，也可以随时点回去改。
              </p>
            </div>

            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-8 shrink-0"
              onClick={() => void handleSubmit()}
              disabled={!canSubmit}
            >
              <Sparkles className="mr-1.5 size-3.5" />
              {submitting ? "生成中…" : "全部跳过，直接开始"}
            </Button>
          </div>

          {setupStatus === "loading" ? (
            <div
              role="status"
              aria-live="polite"
              data-testid="guide-setup-loading"
              className="rounded-lg bg-muted/45 px-3.5 py-2 text-xs text-muted-foreground"
            >
              正在读取本书当前写作法与已有设定…
            </div>
          ) : null}

          {setupStatus === "error" ? (
            <div
              role="alert"
              data-testid="guide-setup-error"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
            >
              <span>{setupError ?? "读取本书开书设定失败，暂不可提交，请重试。"}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-8 shrink-0 border-destructive/30 text-xs text-destructive hover:bg-destructive/10"
                onClick={() => void loadInitialSetup(bookId)}
                data-testid="guide-setup-retry-btn"
              >
                重试读取
              </Button>
            </div>
          ) : null}

          {/* 写作法选择条 */}
          <div className="space-y-2 rounded-lg bg-muted/40 p-3" data-testid="new-book-guide-method-bar">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                <BookOpen className="size-3.5 text-primary" />
                选择开书写作法
              </span>
              <span className="text-2xs text-muted-foreground">
                适用篇幅：
                {selectedMethod.fit.length.map((len) => FIT_LENGTH_LABELS[len]).join(" / ")}
              </span>
            </div>

            <div
              role="radiogroup"
              aria-label="选择开书写作法"
              className="flex flex-wrap gap-1.5"
            >
              {availableMethods.map((method, idx) => {
                const selected = method.id === selectedMethod.id;
                return (
                  <button
                    key={method.id}
                    ref={(el) => {
                      methodButtonRefs.current[idx] = el;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={isBusy || setupStatus === "error"}
                    onClick={() => setSelectedMethodId(method.id)}
                    onKeyDown={(e) => handleMethodKeyDown(e, idx)}
                    data-testid={`writing-method-option-${method.id}`}
                    className={cn(
                      "min-h-8 rounded-lg px-3 py-1.5 text-xs transition-colors motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-60",
                      FOCUS_RING_CLASS,
                      selected
                        ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/40"
                        : "bg-card text-muted-foreground hover:bg-card/80 hover:text-foreground",
                    )}
                  >
                    {method.name}
                  </button>
                );
              })}
            </div>

            <p className="text-xs leading-relaxed text-muted-foreground" data-testid="writing-method-summary">
              {selectedMethod.summary}
            </p>
          </div>
        </header>

        {/* 四层步骤导航 */}
        <nav
          role="tablist"
          aria-label="立书四层步骤"
          className="grid grid-cols-2 gap-2 sm:grid-cols-4"
        >
          {GUIDE_LAYERS.map((layer) => {
            const active = activeLayer === layer.index;
            const completed = layerCompletion[layer.index];
            return (
              <button
                key={layer.id}
                ref={(el) => {
                  layerTabRefs.current[layer.index] = el;
                }}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls={`guide-layer-panel-${layer.id}`}
                id={`guide-layer-tab-${layer.id}`}
                onClick={() => setActiveLayer(layer.index)}
                onKeyDown={(e) => handleLayerKeyDown(e, layer.index)}
                data-testid={`guide-layer-tab-${layer.index + 1}`}
                className={cn(
                  "flex min-h-11 items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-left transition-colors motion-reduce:transition-none",
                  FOCUS_RING_CLASS,
                  active
                    ? "bg-card text-foreground shadow-2xs ring-1 ring-primary/45"
                    : "bg-muted/35 text-muted-foreground hover:bg-muted/65 hover:text-foreground",
                )}
              >
                <span
                  className={cn(
                    "inline-flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums",
                    active
                      ? "bg-primary text-primary-foreground"
                      : completed
                        ? "bg-success/15 text-success"
                        : "bg-background text-muted-foreground",
                  )}
                >
                  {completed && !active ? <Check className="size-3.5" /> : layer.index + 1}
                </span>
                <div className="min-w-0">
                  <p className="text-2xs text-muted-foreground">第 {layer.index + 1} 层</p>
                  <p className="truncate text-xs font-medium text-foreground">{layer.shortTitle}</p>
                </div>
              </button>
            );
          })}
        </nav>

        {/* 主体两栏：左四层编辑工作区 + 右侧实时「我的立书小卡」。
            向导嵌在写作台中栏里，宽度取决于左右栏而非视口，不能按视口断点切两栏
            （1440 宽、右栏展开时编辑区会被挤到 200px）；按自身可用宽度换行：放得下 26rem + 280px 才并排。 */}
        <div className="flex flex-wrap items-start gap-5">
          <section
            role="tabpanel"
            id={`guide-layer-panel-${currentLayerMeta.id}`}
            aria-labelledby={`guide-layer-tab-${currentLayerMeta.id}`}
            className="min-w-0 flex-[999_1_26rem] space-y-5 rounded-xl bg-card p-5 ring-1 ring-border/70"
            data-testid={`guide-layer-panel-${activeLayer + 1}`}
          >
            {/* 本层导语 */}
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs text-primary">
                  {activeLayer === 0 ? <Feather className="size-3.5" /> : null}
                  {activeLayer === 1 ? <UserRound className="size-3.5" /> : null}
                  {activeLayer === 2 ? <Layers className="size-3.5" /> : null}
                  {activeLayer === 3 ? <SlidersHorizontal className="size-3.5" /> : null}
                  <span className="font-medium">第 {activeLayer + 1} 层 · {currentLayerMeta.shortTitle}</span>
                </div>
                {onSendToNarrator ? (
                  <button
                    type="button"
                    onClick={() => handleAskThreeDirections(activeLayer)}
                    data-testid={`guide-three-directions-${activeLayer + 1}`}
                    className="min-h-8 shrink-0 rounded-md px-2 text-2xs text-primary transition-colors duration-150 ease-out hover:bg-primary/10 motion-reduce:transition-none"
                  >
                    让叙述者帮我想 3 个方向
                  </button>
                ) : null}
              </div>
              <h3 className="text-base font-semibold text-foreground">{currentLayerMeta.title}</h3>
              <p className="text-xs text-muted-foreground">{currentLayerMeta.subtitle}</p>
            </div>

            {/* ── 第 1 层：一句话立意 ── */}
            {activeLayer === 0 ? (
              <div className="space-y-5">
                {/* 题材 */}
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <label htmlFor="guide-genre-input" className="text-sm font-medium text-foreground">
                        1. 你想写什么类型的故事？
                      </label>
                      {selectedGenre ? (
                        <Badge variant="secondary" className="text-2xs font-normal">
                          {complexityMeta.label}
                        </Badge>
                      ) : null}
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-8 shrink-0 text-xs"
                      onClick={() => void handleLoadMarketRef()}
                      disabled={marketSnapLoading}
                      data-testid="new-book-guide-market-scan"
                    >
                      <TrendingUp className="mr-1 size-3.5" />
                      {marketSnapLoading ? "读取中…" : "扫榜参考"}
                    </Button>
                  </div>

                  {marketRefPanel}

                  <div className="flex flex-wrap gap-1.5">
                    {GENRE_PRESETS.map((preset) => {
                      const active = answers.genre?.mode === "preset" && answers.genre.value === preset;
                      return (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => togglePreset("genre", preset)}
                          className={cn(
                            "min-h-8 rounded-lg px-3 py-1 text-xs transition-colors motion-reduce:transition-none",
                            active
                              ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/45"
                              : "bg-muted/45 text-foreground hover:bg-muted",
                          )}
                        >
                          {preset}
                        </button>
                      );
                    })}
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span className="inline-flex items-center gap-1">
                        <PenLine className="size-3" />
                        或者自己写一个题材组合：
                      </span>
                      {selectedGenre ? <span>{complexityMeta.hint}</span> : null}
                    </div>
                    <Input
                      id="guide-genre-input"
                      value={answers.genre?.mode === "custom" ? answers.genre.value : ""}
                      onChange={(e) => setFieldAnswer("genre", "custom", e.target.value)}
                      onFocus={() => {
                        if (answers.genre?.mode !== "custom") {
                          setFieldAnswer("genre", "custom", answers.genre?.value ?? "");
                        }
                      }}
                      placeholder="输入你想写的类型，如：末日废土、赛博朋克、盗墓灵异…"
                      className="text-sm"
                    />
                  </div>
                </div>

                {/* 一句话核心前提 */}
                <div className="space-y-2.5 rounded-xl bg-muted/30 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label htmlFor="guide-premise-input" className="text-sm font-medium text-foreground">
                      2. 用一句话说出核心前提
                    </label>
                    {!hasSavedPremise ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-8 text-xs text-muted-foreground hover:text-foreground"
                        onClick={() =>
                          setFieldAnswer(
                            "premise",
                            "custom",
                            pickNextInspiration(PREMISE_INSPIRATIONS, answers.premise?.value ?? ""),
                          )
                        }
                        data-testid="guide-premise-random-idea"
                      >
                        <Shuffle className="mr-1 size-3.5" />
                        随机来一条灵感
                      </Button>
                    ) : (
                      <Badge variant="outline" className="border-border/80 bg-card text-2xs font-normal text-muted-foreground">
                        已有前提 · 只读
                      </Badge>
                    )}
                  </div>

                  {hasSavedPremise ? (
                    <div className="space-y-2" data-testid="guide-premise-readonly">
                      <p className="rounded-lg bg-card px-3.5 py-2.5 text-sm leading-relaxed text-foreground ring-1 ring-border/70">
                        {savedPremise}
                      </p>
                      <p className="text-2xs text-muted-foreground">
                        当前书籍已有核心前提，此处仅作只读展示；如需修改请前往「故事基线」编辑，避免在向导中直接覆盖。
                      </p>
                    </div>
                  ) : (
                    <>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {premiseLayer?.questions[0] ?? "二十来个字说清这本书，别剧透结局。"}
                      </p>

                      <div className="flex flex-wrap gap-1.5">
                        {PREMISE_PRESETS.map((preset) => {
                          const active = answers.premise?.mode === "preset" && answers.premise.value === preset;
                          return (
                            <button
                              key={preset}
                              type="button"
                              onClick={() => togglePreset("premise", preset)}
                              className={cn(
                                "min-h-8 rounded-lg px-3 py-1 text-xs transition-colors motion-reduce:transition-none",
                                FOCUS_RING_CLASS,
                                active
                                  ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/45"
                                  : "bg-card text-foreground hover:bg-card/70",
                              )}
                            >
                              {preset}
                            </button>
                          );
                        })}
                      </div>

                      <Textarea
                        id="guide-premise-input"
                        value={answers.premise?.mode === "random" ? "" : (answers.premise?.value ?? "")}
                        onChange={(e) => setFieldAnswer("premise", "custom", e.target.value)}
                        placeholder="二十来个字说清这本书，别剧透结局。例：落魄账房发现宗门欠条能改写命数，被迫卷入千年债局…"
                        className="min-h-20 bg-card text-sm"
                        data-testid="guide-premise-textarea"
                      />

                      <div className="flex items-center justify-between text-2xs text-muted-foreground">
                        <span>提示：说清「谁 + 遭遇什么 + 陷入什么麻烦」就够了。</span>
                        <span className="tabular-nums">
                          已写 {premiseLength} 字{premiseLength > 0 && premiseLength <= 45 ? "（刚刚好）" : ""}
                        </span>
                      </div>
                    </>
                  )}

                  <CraftCapsuleSection
                    bookId={bookId}
                    stage="story-core"
                    currentContent={[answers.genre?.value, hasSavedPremise ? savedPremise : answers.premise?.value].filter((v) => v?.trim()).join("\n")}
                    {...(onSendToNarrator ? { onSendToNarrator } : {})}
                  />
                </div>
              </div>
            ) : null}

            {/* ── 第 2 层：主角与金手指 ── */}
            {activeLayer === 1 ? (
              <div className="space-y-5">
                {/* 主角 */}
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label htmlFor="guide-protagonist-input" className="text-sm font-medium text-foreground">
                      1. 主角是什么样的人？最想要什么？
                    </label>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="min-h-8 text-xs text-muted-foreground hover:text-foreground"
                      onClick={() =>
                        setFieldAnswer(
                          "protagonist",
                          "custom",
                          pickNextInspiration(PROTAGONIST_INSPIRATIONS, answers.protagonist?.value ?? ""),
                        )
                      }
                    >
                      <Shuffle className="mr-1 size-3.5" />
                      随机来一个
                    </Button>
                  </div>

                  {characterLayer?.questions[0] ? (
                    <p className="text-xs text-muted-foreground">{characterLayer.questions[0]}</p>
                  ) : null}

                  <div className="flex flex-wrap gap-1.5">
                    {PROTAGONIST_PRESETS.map((preset) => {
                      const active = answers.protagonist?.mode === "preset" && answers.protagonist.value === preset;
                      return (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => togglePreset("protagonist", preset)}
                          className={cn(
                            "min-h-8 rounded-lg px-3 py-1 text-xs transition-colors motion-reduce:transition-none",
                            active
                              ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/45"
                              : "bg-muted/45 text-foreground hover:bg-muted",
                          )}
                        >
                          {preset}
                        </button>
                      );
                    })}
                  </div>

                  <Textarea
                    id="guide-protagonist-input"
                    value={answers.protagonist?.mode === "random" ? "" : (answers.protagonist?.value ?? "")}
                    onChange={(e) => setFieldAnswer("protagonist", "custom", e.target.value)}
                    placeholder="描述主角性格、软肋或核心欲望，如：表面平庸实则心思缜密的大学生，只想查清失踪兄长的下落…"
                    className="min-h-20 text-sm"
                  />
                  <CraftCapsuleSection
                    bookId={bookId}
                    stage="protagonist"
                    currentContent={answers.protagonist?.mode === "random" ? "" : (answers.protagonist?.value ?? "")}
                    {...(onSendToNarrator ? { onSendToNarrator } : {})}
                  />
                </div>

                {/* 金手指 */}
                <div className="space-y-2.5">
                  <label htmlFor="guide-goldenfinger-input" className="block text-sm font-medium text-foreground">
                    2. 主角的独有优势（金手指）是什么？
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {GOLDEN_FINGER_PRESETS.map((preset) => {
                      const active = answers.goldenFinger?.mode === "preset" && answers.goldenFinger.value === preset;
                      return (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => togglePreset("goldenFinger", preset)}
                          className={cn(
                            "min-h-8 rounded-lg px-3 py-1 text-xs transition-colors motion-reduce:transition-none",
                            active
                              ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/45"
                              : "bg-muted/45 text-foreground hover:bg-muted",
                          )}
                        >
                          {preset}
                        </button>
                      );
                    })}
                  </div>
                  <Input
                    id="guide-goldenfinger-input"
                    value={answers.goldenFinger?.mode === "random" ? "" : (answers.goldenFinger?.value ?? "")}
                    onChange={(e) => setFieldAnswer("goldenFinger", "custom", e.target.value)}
                    placeholder="描述主角凭什么破局，如：能看到他人头顶欠下的因果数字，或纯靠智谋…"
                    className="text-sm"
                  />
                </div>

                {/* 整体基调与文风 */}
                <div className="space-y-2.5">
                  <label htmlFor="guide-tone-input" className="block text-sm font-medium text-foreground">
                    3. 整体基调与文风倾向
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {TONE_PRESETS.map((preset) => {
                      const active = answers.tone?.mode === "preset" && answers.tone.value === preset;
                      return (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => togglePreset("tone", preset)}
                          className={cn(
                            "min-h-8 rounded-lg px-3 py-1 text-xs transition-colors motion-reduce:transition-none",
                            active
                              ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/45"
                              : "bg-muted/45 text-foreground hover:bg-muted",
                          )}
                        >
                          {preset}
                        </button>
                      );
                    })}
                  </div>
                  <Input
                    id="guide-tone-input"
                    value={answers.tone?.mode === "random" ? "" : (answers.tone?.value ?? "")}
                    onChange={(e) => setFieldAnswer("tone", "custom", e.target.value)}
                    placeholder="或者用自己的话描述想要的阅读感受，如：克制幽默、节奏偏快…"
                    className="text-sm"
                  />
                </div>

                {/* 世界观与力量体系：中/重度展开，轻量折叠为可选不压迫新手 */}
                <div className="space-y-3 rounded-xl bg-muted/30 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <p className="text-xs font-medium text-foreground">
                        世界观与力量体系
                        <span className="ml-1.5 text-2xs font-normal text-muted-foreground">
                          （当前为{complexityMeta.label}）
                        </span>
                      </p>
                      <p className="text-2xs text-muted-foreground">{complexityMeta.hint}</p>
                    </div>
                    {complexity !== "heavy" ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-8 text-xs"
                        onClick={() => setShowOptionalWorld((prev) => !prev)}
                        data-testid="guide-world-optional-toggle"
                      >
                        <ChevronDown
                          className={cn(
                            "mr-1 size-3.5 transition-transform motion-reduce:transition-none",
                            showOptionalWorld && "rotate-180",
                          )}
                        />
                        {showOptionalWorld ? "收起可选设定" : "可选展开"}
                      </Button>
                    ) : null}
                  </div>

                  {shouldShowWorldExpanded ? (
                    <div className="space-y-4 pt-1">
                      <div className="space-y-2">
                        <label htmlFor="guide-world-input" className="block text-xs font-medium text-foreground">
                          故事发生在什么样的世界？
                        </label>
                        <div className="flex flex-wrap gap-1.5">
                          {WORLD_PRESETS.map((preset) => {
                            const active = answers.worldModel?.mode === "preset" && answers.worldModel.value === preset;
                            return (
                              <button
                                key={preset}
                                type="button"
                                onClick={() => togglePreset("worldModel", preset)}
                                className={cn(
                                  "min-h-8 rounded-lg px-3 py-1 text-xs transition-colors motion-reduce:transition-none",
                                  active
                                    ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/45"
                                    : "bg-card text-foreground hover:bg-card/80",
                                )}
                              >
                                {preset}
                              </button>
                            );
                          })}
                        </div>
                        <Textarea
                          id="guide-world-input"
                          value={answers.worldModel?.mode === "random" ? "" : (answers.worldModel?.value ?? "")}
                          onChange={(e) => setFieldAnswer("worldModel", "custom", e.target.value)}
                          placeholder="用一两句话概括世界规则或时代背景，如：灵气复苏后的现代都市…"
                          className="min-h-16 bg-card text-sm"
                        />
                      </div>

                      {shouldShowPowerExpanded ? (
                        <div className="space-y-2">
                          <label htmlFor="guide-power-input" className="block text-xs font-medium text-foreground">
                            力量体系 / 升级阶梯
                          </label>
                          <div className="flex flex-wrap gap-1.5">
                            {POWER_SYSTEM_PRESETS.map((preset) => {
                              const active =
                                answers.powerSystem?.mode === "preset" && answers.powerSystem.value === preset;
                              return (
                                <button
                                  key={preset}
                                  type="button"
                                  onClick={() => togglePreset("powerSystem", preset)}
                                  className={cn(
                                    "min-h-8 rounded-lg px-3 py-1 text-xs transition-colors motion-reduce:transition-none",
                                    active
                                      ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/45"
                                      : "bg-card text-foreground hover:bg-card/80",
                                  )}
                                >
                                  {preset}
                                </button>
                              );
                            })}
                          </div>
                          <Input
                            id="guide-power-input"
                            value={answers.powerSystem?.mode === "random" ? "" : (answers.powerSystem?.value ?? "")}
                            onChange={(e) => setFieldAnswer("powerSystem", "custom", e.target.value)}
                            placeholder="如：灵根→练气→筑基→结丹→元婴→化神…"
                            className="bg-card text-sm"
                          />
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}

            {/* ── 第 3 层：故事骨架（五句话 / 关键转折） ── */}
            {activeLayer === 2 ? (
              <div className="space-y-4">
                <div className="space-y-3 rounded-xl bg-muted/35 p-4" data-testid="guide-skeleton-guidance">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <Compass className="size-3.5 text-primary" />
                      <span>「{selectedMethod.name}」的骨架搭法</span>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-8 text-xs"
                      onClick={() => setStorySkeleton((prev) => (prev.trim() ? prev : buildSkeletonTemplate(selectedMethod)))}
                      data-testid="guide-skeleton-template-btn"
                    >
                      按提示分项填入
                    </Button>
                  </div>

                  {selectedMethod.id === "snowflake" ? (
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                      <div className="rounded-lg bg-card p-3">
                        <p className="text-2xs font-medium text-primary">1. 开局局面</p>
                        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                          交代主角最初的日常与处境，什么事让他无法再原地不动。
                        </p>
                      </div>
                      <div className="rounded-lg bg-card p-3">
                        <p className="text-2xs font-medium text-primary">2. 三次灾难转折</p>
                        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                          三次升级危机，把主角一次次逼出舒适圈、迫使他换打法。
                        </p>
                      </div>
                      <div className="rounded-lg bg-card p-3">
                        <p className="text-2xs font-medium text-primary">3. 结局方向</p>
                        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                          最后一战怎么收束，主角拿到或失去了什么。
                        </p>
                      </div>
                    </div>
                  ) : null}

                  <div className="space-y-2">
                    {skeletonLayers.map((layer) => (
                      <div key={layer.id} className="rounded-lg bg-card px-3.5 py-2.5">
                        <p className="text-xs font-medium text-foreground">{layer.title}</p>
                        <ul className="mt-1 space-y-1 text-xs text-muted-foreground">
                          {layer.questions.map((question) => (
                            <li key={question}>• {question}</li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="guide-skeleton-textarea" className="block text-sm font-medium text-foreground">
                    故事骨架草稿（可选，想到哪写到哪）
                  </label>
                  <Textarea
                    id="guide-skeleton-textarea"
                    value={storySkeleton}
                    onChange={(e) => setStorySkeleton(e.target.value)}
                    placeholder={
                      selectedMethod.id === "snowflake"
                        ? "例：开局被宗门追债；第一次灾难被迫签下卖身契进禁地；第二次灾难发现幕后主使竟是师父；第三次灾难两难抉择；结局反客为主重立规矩。"
                        : "随手记下开篇、中段转折与结局大致走向；留空也可以，后续大纲随时补全。"
                    }
                    className="min-h-32 text-sm leading-relaxed"
                    data-testid="guide-skeleton-textarea"
                  />
                  <p className="text-2xs text-muted-foreground">
                    不必写满：这一层只是草稿，进工作台后随时可以改。
                  </p>
                  <CraftCapsuleSection
                    bookId={bookId}
                    stage="volume-beats"
                    currentContent={storySkeleton}
                    {...(onSendToNarrator ? { onSendToNarrator } : {})}
                  />
                </div>

                {selectedMethod.pacingAnchors.length > 0 ? (
                  <div className="rounded-lg bg-muted/30 px-3.5 py-2.5">
                    <button
                      type="button"
                      onClick={() => setShowAnchors((prev) => !prev)}
                      className="flex min-h-8 w-full items-center justify-between gap-2 text-left text-xs font-medium text-foreground"
                    >
                      <span>查看「{selectedMethod.name}」的节奏路标（{selectedMethod.pacingAnchors.length} 个）</span>
                      <ChevronDown
                        className={cn(
                          "size-3.5 text-muted-foreground transition-transform motion-reduce:transition-none",
                          showAnchors && "rotate-180",
                        )}
                      />
                    </button>
                    {showAnchors ? (
                      <ul className="mt-2 space-y-1.5 border-t border-border/60 pt-2 text-xs">
                        {selectedMethod.pacingAnchors.map((anchor) => (
                          <li key={anchor.id} className="flex items-start justify-between gap-3">
                            <div>
                              <span className="font-medium text-foreground">{anchor.label}</span>
                              <p className="text-2xs text-muted-foreground">{anchor.expectation}</p>
                            </div>
                            <span className="shrink-0 tabular-nums text-2xs text-primary">
                              {formatAnchorPosition(anchor)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* ── 第 4 层：出版与协作偏好 ── */}
            {activeLayer === 3 ? (
              <div className="space-y-5">
                {/* 发布平台 */}
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label htmlFor="guide-platform-input" className="text-sm font-medium text-foreground">
                      1. 打算在哪个平台发布？
                    </label>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-8 shrink-0 text-xs"
                      onClick={() => void handleLoadMarketRef()}
                      disabled={marketSnapLoading}
                      data-testid="new-book-guide-market-scan"
                    >
                      <TrendingUp className="mr-1 size-3.5" />
                      {marketSnapLoading ? "读取中…" : "参考榜单趋势"}
                    </Button>
                  </div>

                  {marketRefPanel}

                  <div className="flex flex-wrap gap-1.5">
                    {PLATFORM_PRESETS.map((preset) => {
                      const active = answers.platform?.mode === "preset" && answers.platform.value === preset;
                      return (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => togglePreset("platform", preset)}
                          className={cn(
                            "min-h-8 rounded-lg px-3 py-1 text-xs transition-colors motion-reduce:transition-none",
                            active
                              ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/45"
                              : "bg-muted/45 text-foreground hover:bg-muted",
                          )}
                        >
                          {preset}
                        </button>
                      );
                    })}
                  </div>
                  <Input
                    id="guide-platform-input"
                    value={answers.platform?.mode === "custom" ? answers.platform.value : ""}
                    onChange={(e) => setFieldAnswer("platform", "custom", e.target.value)}
                    placeholder="或者输入其他平台名称…"
                    className="text-sm"
                  />
                </div>

                {/* 每章目标字数 */}
                <div className="space-y-2.5">
                  <label htmlFor="guide-wordcount-input" className="block text-sm font-medium text-foreground">
                    2. 每章大约多少字？
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {CHAPTER_LENGTH_PRESETS.map((preset) => {
                      const active =
                        answers.chapterWordCount?.mode === "preset" && answers.chapterWordCount.value === preset;
                      return (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => togglePreset("chapterWordCount", preset)}
                          className={cn(
                            "min-h-8 rounded-lg px-3 py-1 text-xs tabular-nums transition-colors motion-reduce:transition-none",
                            active
                              ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/45"
                              : "bg-muted/45 text-foreground hover:bg-muted",
                          )}
                        >
                          {preset}
                        </button>
                      );
                    })}
                  </div>
                  <Input
                    id="guide-wordcount-input"
                    value={answers.chapterWordCount?.mode === "custom" ? answers.chapterWordCount.value : ""}
                    onChange={(e) => setFieldAnswer("chapterWordCount", "custom", e.target.value)}
                    placeholder="输入你期望的每章字数，如 3500…"
                    className="text-sm tabular-nums"
                  />
                </div>

                {/* 创作方式 */}
                <div className="space-y-2.5">
                  <label className="block text-sm font-medium text-foreground">
                    3. 你的创作方式更偏向哪种？
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {PHILOSOPHY_PRESETS.map((preset) => {
                      const active =
                        answers.writingPhilosophy?.mode === "preset" && answers.writingPhilosophy.value === preset;
                      return (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => togglePreset("writingPhilosophy", preset)}
                          className={cn(
                            "min-h-8 rounded-lg px-3 py-1 text-xs transition-colors motion-reduce:transition-none",
                            active
                              ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/45"
                              : "bg-muted/45 text-foreground hover:bg-muted",
                          )}
                        >
                          {preset}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 对 AI 味的容忍度 */}
                <div className="space-y-2.5">
                  <label className="block text-sm font-medium text-foreground">
                    4. 对 AI 味的容忍度？
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {AI_TASTE_PRESETS.map((preset) => {
                      const active = answers.aiTasteLevel?.mode === "preset" && answers.aiTasteLevel.value === preset;
                      return (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => togglePreset("aiTasteLevel", preset)}
                          className={cn(
                            "min-h-8 rounded-lg px-3 py-1 text-xs transition-colors motion-reduce:transition-none",
                            active
                              ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/45"
                              : "bg-muted/45 text-foreground hover:bg-muted",
                          )}
                        >
                          {preset}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            ) : null}

            {/* 错误提示 */}
            {error ? (
              <div role="alert" className="rounded-lg bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
                {error}
              </div>
            ) : null}

            {/* 底部导航栏：每屏只留 1 个实心 Primary 按钮 */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-4">
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-8"
                  onClick={handlePrevLayer}
                  disabled={activeLayer === 0 || submitting}
                >
                  <ChevronLeft className="mr-1 size-4" />
                  上一步
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-8 text-muted-foreground"
                  onClick={handleSkipCurrentLayer}
                  disabled={submitting || (activeLayer === 3 && !canSubmit)}
                  data-testid="guide-skip-layer-btn"
                >
                  <Shuffle className="mr-1 size-3.5" />
                  跳过本层
                </Button>
              </div>

              {activeLayer < 3 ? (
                <Button
                  type="button"
                  size="sm"
                  className="min-h-9 px-4"
                  onClick={handleNextLayer}
                  disabled={submitting}
                  data-testid="guide-next-layer-btn"
                >
                  进入下一层
                  <ChevronRight className="ml-1 size-4" />
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  className="min-h-9 px-4"
                  onClick={() => void handleSubmit()}
                  disabled={!canSubmit}
                  data-testid="guide-submit-btn"
                >
                  <Check className="mr-1.5 size-4" />
                  {submitting ? "生成中…" : "完成立书，生成设定骨架"}
                </Button>
              )}
            </div>
          </section>

          {/* 右侧/底部实时沉淀：我的立书小卡 */}
          <aside
            aria-label="我的立书小卡"
            className="min-w-0 flex-[1_1_280px] space-y-3 rounded-xl bg-muted/35 p-4 lg:sticky lg:top-4"
            data-testid="new-book-guide-card-preview"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">我的立书小卡</h3>
              <Badge variant="outline" className="border-border/80 bg-card text-2xs font-normal text-muted-foreground">
                {selectedMethod.name}
              </Badge>
            </div>

            <div className="space-y-2.5 text-xs">
              <PreviewBlock
                label="第 1 层 · 立意"
                active={activeLayer === 0}
                onSelect={() => setActiveLayer(0)}
              >
                <p className="font-medium text-foreground">
                  {displayAnswer(answers.genre) ?? "题材待定"}
                </p>
                <p className="mt-0.5 line-clamp-3 text-muted-foreground">
                  {hasSavedPremise ? savedPremise : (displayAnswer(answers.premise) ?? "一句话核心前提待补充")}
                </p>
              </PreviewBlock>

              <PreviewBlock
                label="第 2 层 · 主角与基调"
                active={activeLayer === 1}
                onSelect={() => setActiveLayer(1)}
              >
                <p className="line-clamp-2 text-foreground">
                  主角：{displayAnswer(answers.protagonist) ?? "待补充"}
                </p>
                <p className="mt-0.5 line-clamp-2 text-muted-foreground">
                  优势：{displayAnswer(answers.goldenFinger) ?? "待补充"}
                </p>
                {displayAnswer(answers.tone) ? (
                  <p className="mt-0.5 text-muted-foreground">基调：{displayAnswer(answers.tone)}</p>
                ) : null}
                {displayAnswer(answers.worldModel) ? (
                  <p className="mt-0.5 line-clamp-2 text-muted-foreground">
                    世界：{displayAnswer(answers.worldModel)}
                  </p>
                ) : null}
              </PreviewBlock>

              <PreviewBlock
                label="第 3 层 · 故事骨架"
                active={activeLayer === 2}
                onSelect={() => setActiveLayer(2)}
              >
                <p className="line-clamp-4 whitespace-pre-line text-muted-foreground">
                  {storySkeleton.trim() || "可先留空，建书后再细化大纲"}
                </p>
              </PreviewBlock>

              <PreviewBlock
                label="第 4 层 · 出版偏好"
                active={activeLayer === 3}
                onSelect={() => setActiveLayer(3)}
              >
                <p className="text-foreground">
                  {displayAnswer(answers.platform) ?? "平台待定"}
                  {" · "}
                  <span className="tabular-nums">
                    {displayAnswer(answers.chapterWordCount) ?? "约 3000 字/章"}
                  </span>
                </p>
                {displayAnswer(answers.writingPhilosophy) ? (
                  <p className="mt-0.5 text-muted-foreground">{displayAnswer(answers.writingPhilosophy)}</p>
                ) : null}
              </PreviewBlock>
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}

interface PreviewBlockProps {
  readonly label: string;
  readonly active: boolean;
  readonly onSelect: () => void;
  readonly children: React.ReactNode;
}

function PreviewBlock({ label, active, onSelect, children }: PreviewBlockProps) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        "block w-full rounded-lg p-3 text-left transition-colors motion-reduce:transition-none",
        FOCUS_RING_CLASS,
        active
          ? "bg-card ring-1 ring-primary/40"
          : "bg-card/70 hover:bg-card",
      )}
    >
      <p className="text-2xs font-medium text-primary">{label}</p>
      <div className="mt-1 leading-relaxed">{children}</div>
    </button>
  );
}
