/**
 * B4 拆书与隔离练笔正式版核心数据模型（纯函数，无 IO，零硬编码样书数据）：
 * 1. 从真实后端拆书数据（AI 精读批注、模型深度细拆、技法库/钩子报告、逐章结构拆解、知识书方法论条目）
 *    提取带真实原文引用、手法解析、迁移规则与可定位段号的「拆书技法卡片」；
 * 2. 基于真实练笔题目约束（字数窗口、对白比例、句长节奏、结尾留扣、克制留白、脱敏不抄原句）
 *    提供零外发、不打总分的本地即时规则反馈；
 * 3. 管理按账号/作用域隔离的阅读位置记忆。
 */

import type {
  DissectBookKind,
  KnowledgeCandidate,
  KnowledgeEssenceSummary,
  KnowledgeSectionAnalysis,
} from "../../engine/dissect-library/dissect-library";
import { parseAnnotationMarkdown } from "./dissect-reader/reading-model";

export interface RealTechniqueCard {
  readonly id: string;
  readonly chapterNumber: number;
  readonly paragraphNumber?: number;
  readonly title: string;
  readonly category: string;
  /** 用于匹配参考书派生题（bookDerivedSeeds）的技法提示词 */
  readonly drillHint: string;
  readonly provenance:
    | "ai-annotation"
    | "ai-refined"
    | "knowledge-model"
    | "knowledge-local"
    | "structure-scan";
  readonly provenanceLabel: string;
  readonly quote: string;
  readonly analysis: string;
  readonly steps?: readonly string[];
  readonly conditionsAndLimits?: string;
  readonly transferRule: string;
}

export interface PracticeFeedbackCheck {
  readonly id: string;
  readonly label: string;
  readonly passed: boolean;
  readonly severity: "ok" | "warn";
  readonly detail: string;
}

export interface DissectReadingBookmark {
  readonly slug: string;
  readonly kind: DissectBookKind;
  readonly ordinal: number;
  readonly activeInDesk: boolean;
}

const PREACHING_PHRASES = [
  "由此可见",
  "深刻明白",
  "命运的真相",
  "归根结底",
  "人生就是",
  "总而言之",
  "显而易见",
  "毫无疑问",
] as const;

function cleanMarkdownInline(raw: string): string {
  return raw
    .replace(/\*\*(.+?)\*\*/gu, "$1")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/^[\s>「“"']+|[」”"'\s]+$/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/** 在真实原文段落数组中定位引用句所在的 1-based 段号与精确子串。 */
export function locateQuoteInParagraphs(
  paragraphs: readonly string[],
  rawQuote: string,
): { readonly paragraphNumber?: number; readonly matchedSubstring: string } {
  const quote = rawQuote.trim().replace(/^[「“]+|[」”]$/gu, "").trim();
  if (!quote || paragraphs.length === 0) {
    return { matchedSubstring: rawQuote.trim() };
  }

  for (let i = 0; i < paragraphs.length; i += 1) {
    const para = paragraphs[i]!;
    if (para.includes(quote)) {
      return { paragraphNumber: i + 1, matchedSubstring: quote };
    }
    if (rawQuote.trim() && para.includes(rawQuote.trim())) {
      return { paragraphNumber: i + 1, matchedSubstring: rawQuote.trim() };
    }
  }

  // 若引用含省略号或跨句拼接，尝试按最长有效分句（≥ 8 字）定位段落
  const clauses = quote
    .split(/[。！？；…\n]+/u)
    .map((s) => s.trim())
    .filter((s) => s.length >= 8)
    .sort((a, b) => b.length - a.length);

  for (const clause of clauses) {
    for (let i = 0; i < paragraphs.length; i += 1) {
      if (paragraphs[i]!.includes(clause)) {
        return { paragraphNumber: i + 1, matchedSubstring: clause };
      }
    }
  }

  return { matchedSubstring: quote };
}

function inferDrillAndRule(featureText: string): {
  readonly category: string;
  readonly drillHint: string;
  readonly transferRule: string;
} {
  if (/对白|对话|潜台词|接话/u.test(featureText)) {
    return {
      category: "对白推进",
      drillHint: "对白推进",
      transferRule: "让人物每次接话都改变场上条件或暴露细微态度，用动作停顿替代直白心理旁白。",
    };
  }
  if (/钩|悬念|留扣|收束|断章|信息缺口|信息差/u.test(featureText)) {
    return {
      category: "章末留扣",
      drillHint: "章末留扣",
      transferRule: "段末或章末尽量落在具体物件、未完动作或新露出的代价上，不替读者总结道理。",
    };
  }
  if (/开篇|切入|开场|设疑/u.test(featureText)) {
    return {
      category: "开篇切入",
      drillHint: "开篇设疑",
      transferRule: "开场三句内借具体反常细节或手头动作立住情境，先给感官线索，延后解释原因。",
    };
  }
  if (/冲突|张力|加码|危机|转折|反转/u.test(featureText)) {
    return {
      category: "冲突加码",
      drillHint: "冲突加码",
      transferRule: "人物每化解眼前一层阻力，都顺势引出更棘手的代价，避免一步到位的轻易破局。",
    };
  }
  if (/伏笔|线索|呼应|道具|物件/u.test(featureText)) {
    return {
      category: "线索锚点",
      drillHint: "伏笔回收",
      transferRule: "关键道具首次出场先解决眼前具体小事，复现时再改写人物对旧事的判断，保持细节前后一致。",
    };
  }
  return {
    category: "节奏与场面",
    drillHint: "句长与节奏",
    transferRule: "用可感知的动作步骤与长短句切换控制叙述呼吸，关键节点收短句幅。",
  };
}

export interface NovelCardExtractInput {
  readonly chapterNumber: number;
  readonly chapterTitle: string;
  readonly paragraphs: readonly string[];
  readonly analysisContent: string;
  readonly annotationMarkdown?: string | null;
  readonly techniqueReportMarkdown?: string | null;
  readonly hooksReportMarkdown?: string | null;
  readonly metrics?: {
    readonly words: number;
    readonly dialogueRatio?: number;
    readonly tension?: number;
    readonly avgSentenceLength?: number;
    readonly hooks?: readonly string[];
  } | null;
}

/** 从真实小说章节原文、精读批注、逐章拆解与技法/钩子报告提取 B4 技法卡片。 */
export function extractNovelTechniqueCards(input: NovelCardExtractInput): RealTechniqueCard[] {
  const cards: RealTechniqueCard[] = [];
  const seenQuotes = new Set<string>();
  const { chapterNumber, paragraphs, analysisContent, annotationMarkdown, techniqueReportMarkdown, hooksReportMarkdown, metrics } = input;

  const pushCard = (card: Omit<RealTechniqueCard, "paragraphNumber" | "quote"> & { rawQuote: string; explicitParagraph?: number }) => {
    const trimmed = card.rawQuote.trim();
    if (!trimmed) return;
    const dedupKey = trimmed.replace(/[「」“”"'\s]/gu, "").slice(0, 36);
    if (!dedupKey || seenQuotes.has(dedupKey)) return;
    seenQuotes.add(dedupKey);
    const located = locateQuoteInParagraphs(paragraphs, trimmed);
    const paragraphNumber = card.explicitParagraph ?? located.paragraphNumber;
    cards.push({
      id: card.id,
      chapterNumber: card.chapterNumber,
      ...(paragraphNumber ? { paragraphNumber } : {}),
      title: card.title,
      category: card.category,
      drillHint: card.drillHint,
      provenance: card.provenance,
      provenanceLabel: card.provenanceLabel,
      quote: located.matchedSubstring || trimmed,
      analysis: card.analysis,
      transferRule: card.transferRule,
    });
  };

  // 1. 优先读取宿主拼装的 AI 逐段精读批注（真实段级引用与解析）
  if (annotationMarkdown) {
    const parsed = parseAnnotationMarkdown(annotationMarkdown);
    if (parsed) {
      const candidates = [
        ...parsed.segments.filter((s) => s.loadBearing && (s.note || s.readerSense)),
        ...parsed.segments.filter((s) => !s.loadBearing && s.note),
      ].slice(0, 5);
      for (const seg of candidates) {
        const combinedText = `${seg.note} ${seg.readerSense}`.trim();
        const inferred = inferDrillAndRule(combinedText);
        const titlePrefix = seg.loadBearing ? "承重段技法" : "段级手法";
        const shortNote = cleanMarkdownInline(seg.note).split(/[。；！]/u)[0]?.slice(0, 22) || inferred.category;
        pushCard({
          id: `ann-${seg.ordinal}-${seg.paragraph}`,
          chapterNumber: seg.ordinal,
          explicitParagraph: seg.paragraph,
          title: `${titlePrefix} · ${shortNote}`,
          category: seg.loadBearing ? `${inferred.category} ⭐` : inferred.category,
          drillHint: inferred.drillHint,
          provenance: "ai-annotation",
          provenanceLabel: "AI 精读批注",
          rawQuote: seg.keySentence.trim() || seg.source.trim(),
          analysis: [
            cleanMarkdownInline(seg.note),
            seg.readerSense ? `读者体感：${cleanMarkdownInline(seg.readerSense)}` : "",
          ]
            .filter(Boolean)
            .join(" "),
          transferRule: parsed.conclusion ? cleanMarkdownInline(parsed.conclusion) : inferred.transferRule,
        });
      }
    }
  }

  // 2. 解析逐章拆解中的「## 模型深度细拆」区块（若已运行模型精拆）
  if (analysisContent) {
    const refinedIdx = analysisContent.search(/^##\s+模型深度细拆/mu);
    if (refinedIdx >= 0) {
      const refinedBlock = analysisContent.slice(refinedIdx).replace(/^##\s+模型深度细拆[^\n]*\n+/u, "");
      const bullets = refinedBlock
        .split(/\n+/u)
        .map((line) => line.trim())
        .filter((line) => /^[-*]\s+|^\d+\.\s+/u.test(line));
      bullets.slice(0, 4).forEach((line, idx) => {
        const cleanLine = line.replace(/^[-*]\s+|^\d+\.\s+/u, "").trim();
        const quoteMatch = /[「“"]([^」”"]{6,120})[」”"]/u.exec(cleanLine);
        const labelMatch = /^\*\*([^*]{2,24})\*\*[：:]\s*(.+)$/u.exec(cleanLine);
        const title = labelMatch ? cleanMarkdownInline(labelMatch[1]!) : `本章精拆要点 ${idx + 1}`;
        const body = labelMatch ? cleanMarkdownInline(labelMatch[2]!) : cleanMarkdownInline(cleanLine);
        const fallbackQuote = paragraphs[Math.min(idx, Math.max(0, paragraphs.length - 1))] ?? "";
        const inferred = inferDrillAndRule(`${title} ${body}`);
        pushCard({
          id: `refined-${chapterNumber}-${idx}`,
          chapterNumber,
          title,
          category: inferred.category,
          drillHint: inferred.drillHint,
          provenance: "ai-refined",
          provenanceLabel: "AI 深度细拆",
          rawQuote: quoteMatch?.[1] ?? fallbackQuote,
          analysis: body,
          transferRule: inferred.transferRule,
        });
      });
    }
  }

  // 3. 解析全书《技法库.md》与《情绪与钩子.md》中命中当前章的真实切片
  if (techniqueReportMarkdown) {
    for (const line of techniqueReportMarkdown.split(/\r?\n/u)) {
      if (!line.startsWith("|")) continue;
      const cells = line.split("|").map((c) => c.trim());
      if (Number(cells[1]) !== chapterNumber) continue;
      const feature = cells[2] ?? "";
      const slice = cells[3] ?? "";
      if (!feature || !slice || feature === "场面与手法特征") continue;
      const inferred = inferDrillAndRule(feature);
      pushCard({
        id: `tech-lib-${chapterNumber}-${cards.length}`,
        chapterNumber,
        title: feature,
        category: inferred.category,
        drillHint: inferred.drillHint,
        provenance: "structure-scan",
        provenanceLabel: "技法库扫描",
        rawQuote: slice,
        analysis: `本章在「${feature}」上特征鲜明，通过该处具体动作/对话切片直接推进场面，没有依赖冗长背景说明。`,
        transferRule: inferred.transferRule,
      });
    }
  }

  if (hooksReportMarkdown) {
    for (const line of hooksReportMarkdown.split(/\r?\n/u)) {
      if (!line.startsWith("|")) continue;
      const cells = line.split("|").map((c) => c.trim());
      if (Number(cells[1]) !== chapterNumber) continue;
      const hookKind = cells[2] ?? "";
      const hookQuote = cells[3] ?? "";
      if (!hookKind || !hookQuote || hookKind === "钩子类型") continue;
      const inferred = inferDrillAndRule(hookKind);
      pushCard({
        id: `hook-lib-${chapterNumber}-${cards.length}`,
        chapterNumber,
        title: `悬念留扣 · ${hookKind}`,
        category: "章末留扣",
        drillHint: "章末留扣",
        provenance: "structure-scan",
        provenanceLabel: "钩子线索扫描",
        rawQuote: hookQuote,
        analysis: `以「${hookKind}」建立读者认知缺口，把未解问题压在具体情境或人物反应上。`,
        transferRule: inferred.transferRule,
      });
    }
  }

  // 4. 从本章拆解底稿（开篇切入 / 对白冲突 / 章末收束）提取保底真实卡片，确保任意导入章节打开即有可核验卡片
  if (analysisContent) {
    const openMatch = /^-\s*\*\*开篇切入\*\*：(.+)$/mu.exec(analysisContent);
    if (openMatch?.[1] && !openMatch[1].includes("暂无开篇句")) {
      pushCard({
        id: `scan-open-${chapterNumber}`,
        chapterNumber,
        explicitParagraph: 1,
        title: "开篇切入锚点",
        category: "开篇切入",
        drillHint: "开篇设疑",
        provenance: "structure-scan",
        provenanceLabel: "结构扫描提炼",
        rawQuote: openMatch[1].trim(),
        analysis: `本章开场即从上述切面落笔${metrics?.avgSentenceLength ? `（全章平均句长 ${metrics.avgSentenceLength} 字）` : ""}，快速建立人物所在处境与当场关注点。`,
        transferRule: "开场前三句优先交代人物手头动作或眼前反常细节，把背景说明拆进后续互动。",
      });
    }

    // 若本章对白占比较高，提取一段真实对白段落卡片
    const dialoguePct = metrics?.dialogueRatio !== undefined ? Math.round(metrics.dialogueRatio * 100) : 0;
    const dialogueParaIdx = paragraphs.findIndex((p) => /[“「][^”」]{4,}[”」]/u.test(p));
    if (dialogueParaIdx >= 0 && (dialoguePct >= 25 || cards.length < 2)) {
      pushCard({
        id: `scan-dialogue-${chapterNumber}`,
        chapterNumber,
        explicitParagraph: dialogueParaIdx + 1,
        title: dialoguePct > 0 ? `对话与动作咬合（本章对白 ${dialoguePct}%）` : "对话与动作咬合",
        category: "对白推进",
        drillHint: "对白推进",
        provenance: "structure-scan",
        provenanceLabel: "结构扫描提炼",
        rawQuote: paragraphs[dialogueParaIdx]!,
        analysis: "话语与人物神态、手头动作穿插出现，避免纯台词悬空连排，借助短句接话推动信息交锋。",
        transferRule: "写对话时删去多余情绪副词，在台词停顿处垫入一处可观察的肢体或物件动作。",
      });
    }

    const closeMatch = /^-\s*\*\*章末收束\*\*：(.+)$/mu.exec(analysisContent);
    const firstHook = metrics?.hooks?.[0];
    const closeQuote = firstHook?.trim() || closeMatch?.[1]?.trim() || paragraphs.at(-1) || "";
    if (closeQuote && !closeQuote.includes("暂无收尾句")) {
      pushCard({
        id: `scan-close-${chapterNumber}`,
        chapterNumber,
        ...(paragraphs.length > 0 ? { explicitParagraph: paragraphs.length } : {}),
        title: firstHook ? "章末钩子与断章落点" : "章末收束落点",
        category: "章末留扣",
        drillHint: "章末留扣",
        provenance: "structure-scan",
        provenanceLabel: "结构扫描提炼",
        rawQuote: closeQuote,
        analysis: firstHook
          ? "章末在关键动作或未决台词处收住，把下一章的追读动力留在未闭合的悬念上。"
          : "章末落在具体情境收束句上，不额外附加作者式总结旁白。",
        transferRule: "收尾前删掉解释性尾句，让最后一句话停在人物动作、物件变化或新露出的疑点上。",
      });
    }
  } else if (paragraphs.length > 0 && cards.length === 0) {
    pushCard({
      id: `para-open-${chapterNumber}`,
      chapterNumber,
      explicitParagraph: 1,
      title: "开场起笔切片",
      category: "开篇切入",
      drillHint: "开篇设疑",
      provenance: "structure-scan",
      provenanceLabel: "原文结构切片",
      rawQuote: paragraphs[0]!,
      analysis: "从本章首段起笔句观察叙事视角、感官锚点与起手信息密度。",
      transferRule: "开篇先落一个具体感官细节或动作，再顺势带出人物当场诉求。",
    });
  }

  return cards;
}

/** 从知识书小节结构化分析（KnowledgeSectionAnalysis）与精华（KnowledgeEssenceSummary）提取方法论卡片。 */
export function extractKnowledgeTechniqueCards(input: {
  readonly sectionOrdinal: number;
  readonly paragraphs: readonly string[];
  readonly knowledgeAnalysis?: KnowledgeSectionAnalysis | null;
  readonly essence?: KnowledgeEssenceSummary | null;
}): RealTechniqueCard[] {
  const { sectionOrdinal, paragraphs, knowledgeAnalysis, essence } = input;
  const sourceKind = knowledgeAnalysis?.source === "model" || knowledgeAnalysis?.source === "obsidian"
    ? "knowledge-model"
    : "knowledge-local";
  const provenanceLabel =
    knowledgeAnalysis?.source === "obsidian"
      ? "结构化精析"
      : knowledgeAnalysis?.source === "model"
        ? "AI 方法论精炼"
        : "方法论提炼";

  const candidates: KnowledgeCandidate[] =
    knowledgeAnalysis?.candidates && knowledgeAnalysis.candidates.length > 0
      ? [...knowledgeAnalysis.candidates]
      : (essence?.coreItems ?? []).filter((item) =>
          item.evidence.some((ev) => ev.chapter === sectionOrdinal),
        );

  const cards: RealTechniqueCard[] = [];
  for (const item of candidates) {
    const ev = item.evidence.find((e) => e.chapter === sectionOrdinal) ?? item.evidence[0];
    const rawQuote = ev?.quote?.trim() || paragraphs[0] || "";
    const located = locateQuoteInParagraphs(paragraphs, rawQuote);
    const paragraphNumber = ev?.paragraphs?.[0] ?? located.paragraphNumber;
    const inferred = inferDrillAndRule(`${item.title} ${item.topic ?? ""} ${item.explanation}`);

    const cleanQuote = rawQuote.replace(/\s+/gu, "");
    const cleanExplanation = item.explanation.trim();
    const dedupedSteps = item.steps
      .map((s) => s.trim())
      .filter(
        (s) =>
          s.length > 0
          && s.replace(/\s+/gu, "") !== cleanQuote
          && s !== cleanExplanation,
      );

    const stepSet = new Set(dedupedSteps);
    const limitsParts = [
      item.conditions && !stepSet.has(item.conditions.trim()) ? `适用条件：${item.conditions}` : "",
      item.limits && !stepSet.has(item.limits.trim()) ? `边界局限：${item.limits}` : "",
    ].filter(Boolean);

    const nonEchoExplanation =
      cleanExplanation.replace(/\s+/gu, "") === cleanQuote ? "" : cleanExplanation;
    const analysisText =
      [item.problem ? `解决痛点：${item.problem}` : "", nonEchoExplanation]
        .filter(Boolean)
        .join(" ") || inferred.transferRule;

    const bestRule =
      dedupedSteps[0]
      || (item.conditions && !item.conditions.includes("基于本地规则扫描提取") ? item.conditions : "")
      || inferred.transferRule;

    cards.push({
      id: `know-${sectionOrdinal}-${item.id}`,
      chapterNumber: ev?.chapter ?? sectionOrdinal,
      ...(paragraphNumber ? { paragraphNumber } : {}),
      title: item.title,
      category: item.topic || (item.kind === "skill" ? "实操方法" : "核心洞见"),
      drillHint: inferred.drillHint,
      provenance: sourceKind,
      provenanceLabel,
      quote: located.matchedSubstring || rawQuote,
      analysis: analysisText,
      ...(dedupedSteps.length > 0 ? { steps: dedupedSteps } : {}),
      ...(limitsParts.length > 0 ? { conditionsAndLimits: limitsParts.join(" ｜ ") } : {}),
      transferRule: bestRule,
    });
  }

  if (cards.length === 0 && paragraphs.length > 0) {
    cards.push({
      id: `know-fallback-${sectionOrdinal}`,
      chapterNumber: sectionOrdinal,
      paragraphNumber: 1,
      title: knowledgeAnalysis?.purpose || `第 ${sectionOrdinal} 节核心论点`,
      category: "方法论要点",
      drillHint: "冲突加码",
      provenance: "knowledge-local",
      provenanceLabel: "本节原文提要",
      quote: paragraphs[0]!,
      analysis: knowledgeAnalysis?.purpose || "研读本节核心写作方法论，提炼可迁移到具体场景的判断标准。",
      transferRule: "将抽象写作原则转化为一处可观察的人物动作、对话博弈或代价选择。",
    });
  }

  return cards;
}

/** 基于真实题目约束与当前选定技法的本地即时规则反馈（零外发、不打总分、无硬编码样书设定）。 */
export function evaluateRealPracticeDraft(
  draft: string,
  options: {
    readonly constraints?: string | null;
    readonly technique?: string | null;
    readonly referenceQuote?: string | null;
  },
): PracticeFeedbackCheck[] {
  const trimmed = draft.trim();
  const charCount = trimmed.replace(/\s+/gu, "").length;
  const constraints = options.constraints ?? "";
  const technique = `${options.technique ?? ""} ${constraints}`;
  const checks: PracticeFeedbackCheck[] = [];

  // 1. 篇幅区间核验（从真实 constraints 解析如「300–500 字」，否则按短场景 120–600 字引导）
  const rangeMatch = /(\d{2,4})\s*[–~—-]\s*(\d{2,4})\s*字/u.exec(constraints);
  const minChars = rangeMatch ? Number(rangeMatch[1]) : 120;
  const maxChars = rangeMatch ? Number(rangeMatch[2]) : 650;
  const lengthOk = charCount >= minChars && charCount <= maxChars;
  checks.push({
    id: "chk-length",
    label: rangeMatch ? `篇幅约束（目标 ${minChars}–${maxChars} 字）` : `短场景聚焦（建议 ${minChars}–${maxChars} 字）`,
    passed: lengthOk,
    severity: lengthOk ? "ok" : "warn",
    detail:
      charCount === 0
        ? `尚未落笔。本题目标篇幅为 ${minChars}–${maxChars} 字，聚焦单一场景即可。`
        : charCount < minChars
          ? `当前 ${charCount} 字，距目标下限还差 ${minChars - charCount} 字，可补足具体动作与场面细节。`
          : charCount > maxChars
            ? `当前 ${charCount} 字，超出上限 ${charCount - maxChars} 字，建议删去解释性铺垫。`
            : `当前 ${charCount} 字，处在 ${minChars}–${maxChars} 字训练区间内。`,
  });

  // 2. 技法专项核验（根据真实题目类型动态匹配对白占比 / 句长节奏 / 结尾禁问句 / 动作感官锚点）
  const dialogueRangeMatch = /(\d{1,3})%\s*[–~—-]\s*(\d{1,3})%/u.exec(constraints);
  if (dialogueRangeMatch || /对白|对话/u.test(technique)) {
    const quotes = [...trimmed.matchAll(/“[^”]*”|「[^」]*」/gu)];
    const dialogueChars = quotes.reduce((sum, m) => sum + m[0].replace(/\s+/gu, "").length, 0);
    const ratioPct = charCount > 0 ? Math.round((dialogueChars / charCount) * 100) : 0;
    const low = dialogueRangeMatch ? Number(dialogueRangeMatch[1]) : 30;
    const high = dialogueRangeMatch ? Number(dialogueRangeMatch[2]) : 80;
    const ok = charCount > 0 && ratioPct >= low && ratioPct <= high;
    checks.push({
      id: "chk-technique-dialogue",
      label: `对白推进比例（目标 ${low}%–${high}%）`,
      passed: ok,
      severity: ok ? "ok" : "warn",
      detail:
        charCount === 0
          ? "请在场景中用人物接话与改条件推进博弈，其余只写具体动作。"
          : `当前对白占比约 ${ratioPct}%（共 ${quotes.length} 处引号台词）${ok ? "，对白与动作配比恰当。" : `，建议调整至 ${low}%–${high}% 区间。`}`,
    });
  } else if (/短句|句长/u.test(technique)) {
    const sentences = trimmed
      .split(/[。！？；\n]+/u)
      .map((s) => s.replace(/\s+/gu, ""))
      .filter((s) => s.length > 0);
    const avgLen = sentences.length > 0 ? Math.round(charCount / sentences.length) : 0;
    let maxShortRun = 0;
    let curRun = 0;
    for (const s of sentences) {
      if (s.length <= 14) {
        curRun += 1;
        if (curRun > maxShortRun) maxShortRun = curRun;
      } else {
        curRun = 0;
      }
    }
    const needsThreeShort = /连续三个短句/u.test(constraints);
    const ok = sentences.length >= 3 && (!needsThreeShort || maxShortRun >= 3);
    checks.push({
      id: "chk-technique-tempo",
      label: needsThreeShort ? "句长与短句节拍（中段连续三个短句）" : "句长与呼吸节奏",
      passed: ok,
      severity: ok ? "ok" : "warn",
      detail:
        sentences.length === 0
          ? "利用长短句切换控制紧迫感。"
          : `当前共 ${sentences.length} 句，平均句长 ${avgLen} 字，最长连续短句 ${maxShortRun} 句。`,
    });
  } else if (/结尾不出现问句|章末|留扣/u.test(technique)) {
    const endsWithQuestion = /[？?][”」"'\s]*$/u.test(trimmed);
    const ok = charCount >= 30 && !endsWithQuestion;
    checks.push({
      id: "chk-technique-hook",
      label: "章末留扣（落点动作化、禁反问收尾）",
      passed: ok,
      severity: ok ? "ok" : "warn",
      detail:
        charCount < 30
          ? "结尾避免用反问句硬造悬念，改用最后一个动作暴露新代价。"
          : endsWithQuestion
            ? "检测到末尾以问号收束，建议改写为具体动作或新露出的异常细节。"
            : "结尾未使用问句硬钩，保持了动作或细节落点。",
    });
  } else {
    const sentences = trimmed.split(/[。！？\n]+/u).filter((s) => s.trim().length > 0);
    const openingText = sentences.slice(0, 3).join(" ");
    const hasConcreteAction = /[手眼步指门灯桌杯声影风冷热推按握抬停转落]/u.test(openingText);
    const ok = charCount >= 30 && hasConcreteAction;
    checks.push({
      id: "chk-technique-grounding",
      label: "具体感官与动作落点",
      passed: ok,
      severity: ok ? "ok" : "warn",
      detail:
        charCount < 30
          ? "前几句优先给出人物手头动作或可感知的场景异常。"
          : hasConcreteAction
            ? "开场已建立可感知的动作或物象细节。"
            : "开场偏重概括叙述，建议在前三句补入具体动作或感官线索。",
    });
  }

  // 3. 克制留白（避免主题说教或直接替读者下结论）
  const foundPreaching = PREACHING_PHRASES.filter((phrase) => trimmed.includes(phrase));
  const restraintOk = foundPreaching.length === 0;
  checks.push({
    id: "chk-restraint",
    label: "克制留白（避免抽象说教）",
    passed: restraintOk,
    severity: restraintOk ? "ok" : "warn",
    detail: restraintOk
      ? "未出现抽象总结套话，把判断空间留给了读者。"
      : `检测到总结式套话（${foundPreaching.join("、")}），建议删去说教，改用人物动作或短对话落点。`,
  });

  // 4. 脱敏迁移核验（学结构与手法，不直接照抄参考书原句）
  const refClean = (options.referenceQuote ?? "").replace(/[\s“”「」，。！？；：、—…]/gu, "");
  let copiedSlice: string | null = null;
  if (refClean.length >= 10 && trimmed.length >= 10) {
    const draftClean = trimmed.replace(/[\s“”「」，。！？；：、—…]/gu, "");
    for (let i = 0; i <= refClean.length - 10; i += 2) {
      const sub = refClean.slice(i, i + 10);
      if (draftClean.includes(sub)) {
        copiedSlice = sub;
        break;
      }
    }
  }
  checks.push({
    id: "chk-originality",
    label: "技法脱敏迁移（换血不抄句）",
    passed: copiedSlice === null,
    severity: copiedSlice === null ? "ok" : "warn",
    detail:
      copiedSlice === null
        ? "未照搬参考书原句，符合「只迁移结构手法、自创人物与情境」原则。"
        : `检测到与参考书引用高度重合的连续字句（“${copiedSlice}…”），请换用全新的角色与物件重写。`,
  });

  return checks;
}

// ─── 阅读位置与某书章序记忆（按作用域隔离） ─────────────────────────────────

export function getSafeWebStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null {
  if (typeof window === "undefined") return null;
  try {
    if (
      window.localStorage
      && typeof window.localStorage.getItem === "function"
      && typeof window.localStorage.setItem === "function"
      && typeof window.localStorage.removeItem === "function"
    ) {
      return window.localStorage;
    }
  } catch {
    // ignore broken Node --localstorage-file stub
  }
  try {
    if (
      window.sessionStorage
      && typeof window.sessionStorage.getItem === "function"
      && typeof window.sessionStorage.setItem === "function"
      && typeof window.sessionStorage.removeItem === "function"
    ) {
      return window.sessionStorage;
    }
  } catch {
    // ignore
  }
  return null;
}

function activeBookmarkKey(scopeKey: string): string {
  return `novelfork:b4-active-reading:${scopeKey}`;
}

function perBookChapterKey(scopeKey: string, kind: DissectBookKind, slug: string): string {
  return `novelfork:b4-book-ordinal:${scopeKey}:${kind}:${slug}`;
}

export function readDissectBookmark(scopeKey: string): DissectReadingBookmark | null {
  const storage = getSafeWebStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(activeBookmarkKey(scopeKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DissectReadingBookmark>;
    if (
      typeof parsed?.slug === "string"
      && parsed.slug.trim()
      && (parsed.kind === "novel" || parsed.kind === "knowledge")
      && typeof parsed.ordinal === "number"
      && Number.isSafeInteger(parsed.ordinal)
      && parsed.ordinal >= 1
    ) {
      return {
        slug: parsed.slug,
        kind: parsed.kind,
        ordinal: parsed.ordinal,
        activeInDesk: parsed.activeInDesk === true,
      };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

export function readSavedBookOrdinal(scopeKey: string, kind: DissectBookKind, slug: string): number | null {
  const storage = getSafeWebStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(perBookChapterKey(scopeKey, kind, slug));
    const num = raw ? Number.parseInt(raw, 10) : NaN;
    return Number.isSafeInteger(num) && num >= 1 ? num : null;
  } catch {
    return null;
  }
}

export function saveDissectBookmark(scopeKey: string, bookmark: DissectReadingBookmark): void {
  const storage = getSafeWebStorage();
  if (!storage) return;
  try {
    storage.setItem(activeBookmarkKey(scopeKey), JSON.stringify(bookmark));
    storage.setItem(
      perBookChapterKey(scopeKey, bookmark.kind, bookmark.slug),
      String(bookmark.ordinal),
    );
  } catch {
    // ignore storage errors
  }
}

export function markDissectReturnedToShelf(scopeKey: string): void {
  const current = readDissectBookmark(scopeKey);
  const storage = getSafeWebStorage();
  if (!current || !storage) return;
  try {
    storage.setItem(
      activeBookmarkKey(scopeKey),
      JSON.stringify({ ...current, activeInDesk: false }),
    );
  } catch {
    // ignore
  }
}
