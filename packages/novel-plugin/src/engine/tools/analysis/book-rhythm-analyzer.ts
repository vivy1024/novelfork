/**
 * Rhythm Analyzer — 节奏分析核心逻辑
 * 实现 3+1 公式（3 章紧张 + 1 章过渡）和张弛度计算。
 *
 * 章数类阈值都来自节奏档案（engine/pacing-profile），按本书每章字数换算：
 * - 3+1 组长 = climaxSmallWords（默认 1 万字 → 4 章）；
 * - 连续高压上限 = oppressionMaxWords（默认 1 万字 → 4 章，「最惨不能惨过三章」）；
 * - 每组应有高潮 / 小高潮点间隔 = climaxMidWords（默认 3 万字 → 10 章）；
 * - 大高潮区间 = climaxLargeWords 换算章号的倍数前后一个中等高潮篇幅内（默认第 67 章附近）。
 * 张弛度权重 = rhythmWeightTension / Payoff / Hook（工程参数，默认 40 / 35 / 25，分别作用于冲突 / 情感 / 信息）。
 * 0–100 的张力分档（60 / 70 / 80 等）是评分口径，不是节奏规律，留在这里。
 */

import { pacingChapters, pacingValue } from "../../pacing-profile/profile.js";
import type { PacingProfile } from "../../pacing-profile/types.js";

export interface TensionMetrics {
  readonly conflictDensity: number; // 冲突密度 0-100
  readonly emotionalIntensity: number; // 情感强度 0-100
  readonly informationLoad: number; // 信息量 0-100
}

export interface ChapterTension {
  readonly chapterNumber: number;
  readonly tension: number; // 综合张弛度 0-100
  readonly type: "high" | "transition" | "climax";
  readonly metrics: TensionMetrics;
}

export interface RhythmPattern {
  readonly isValid: boolean; // 是否符合 3+1 模式
  readonly violations: ReadonlyArray<string>; // 违规描述
  readonly score: number; // 节奏评分 0-100
}

export interface RhythmWarning {
  readonly type: "consecutive-high" | "rhythm-cliff" | "missing-climax";
  readonly chapterRange: [number, number];
  readonly message: string;
  readonly severity: "low" | "medium" | "high";
}

export interface RhythmAnalysis {
  readonly chapters: ReadonlyArray<ChapterTension>;
  readonly pattern: RhythmPattern;
  readonly warnings: ReadonlyArray<RhythmWarning>;
  readonly climaxPoints: ReadonlyArray<number>; // 高潮章节号
}

/**
 * 分析章节文本的张弛度
 */
export function analyzeTension(chapterText: string, profile?: PacingProfile): number {
  const metrics = calculateMetrics(chapterText);
  // 加权平均：冲突 / 情感 / 信息，权重来自节奏档案（默认 40 / 35 / 25），按总和归一。
  const conflict = pacingValue(profile, "rhythmWeightTension");
  const emotion = pacingValue(profile, "rhythmWeightPayoff");
  const info = pacingValue(profile, "rhythmWeightHook");
  const total = conflict + emotion + info;
  if (total <= 0) return 0;
  return Math.round(
    (metrics.conflictDensity * conflict +
      metrics.emotionalIntensity * emotion +
      metrics.informationLoad * info) / total
  );
}

/**
 * 计算章节的三维指标
 */
function calculateMetrics(text: string): TensionMetrics {
  const words = text.length;
  if (words === 0) {
    return { conflictDensity: 0, emotionalIntensity: 0, informationLoad: 0 };
  }

  // 冲突密度：检测冲突关键词
  const conflictKeywords = [
    "打", "杀", "战", "斗", "争", "怒", "吼", "骂", "恨", "仇",
    "攻击", "防御", "反击", "逃", "追", "危险", "威胁", "对抗",
    "矛盾", "冲突", "对立", "敌", "血", "伤", "痛", "死"
  ];
  const conflictCount = conflictKeywords.reduce(
    (sum, kw) => sum + (text.match(new RegExp(kw, "g"))?.length || 0),
    0
  );
  const conflictDensity = Math.min(100, Math.round((conflictCount / words) * 10000));

  // 情感强度：检测情感关键词
  const emotionKeywords = [
    "！", "？", "…", "激动", "兴奋", "紧张", "恐惧", "愤怒", "悲伤",
    "喜悦", "震惊", "惊讶", "焦虑", "绝望", "希望", "爱", "恨",
    "心跳", "颤抖", "冷汗", "脸色", "眼神", "声音", "呼吸"
  ];
  const emotionCount = emotionKeywords.reduce(
    (sum, kw) => sum + (text.match(new RegExp(kw, "g"))?.length || 0),
    0
  );
  const emotionalIntensity = Math.min(100, Math.round((emotionCount / words) * 8000));

  // 信息量：对话、描写、新概念密度
  const dialogCount = (text.match(/["「『]/g)?.length || 0);
  const descCount = (text.match(/[，。、；：]/g)?.length || 0);
  const infoScore = Math.min(100, Math.round(((dialogCount + descCount) / words) * 5000));

  return {
    conflictDensity,
    emotionalIntensity,
    informationLoad: infoScore
  };
}

/**
 * 检测 3+1 节奏模式
 */
export function detectPattern(chapters: ReadonlyArray<ChapterTension>, profile?: PacingProfile): RhythmPattern {
  // 一组 = 一个小情节（climaxSmallWords 换算，至少 2 章）：前 n-1 章紧张 + 最后 1 章过渡。
  const groupSize = Math.max(2, pacingChapters(profile, "climaxSmallWords"));
  const tenseCount = groupSize - 1;
  if (chapters.length < groupSize) {
    return {
      isValid: false,
      violations: [`章节数不足 ${groupSize} 章，无法检测 ${tenseCount}+1 模式`],
      score: 0
    };
  }

  const violations: string[] = [];
  let validPatterns = 0;
  let totalPatterns = 0;

  for (let i = 0; i <= chapters.length - groupSize; i += groupSize) {
    const group = chapters.slice(i, i + groupSize);
    const tensions = group.map(c => c.tension);

    // 前 n-1 章应该是高张力（>60），最后一章应该是过渡（<60）；紧张章允许少一章不达标
    const highCount = tensions.slice(0, tenseCount).filter(t => t > 60).length;
    const isTransition = tensions[tenseCount]! < 60;

    totalPatterns++;
    if (highCount >= Math.max(1, tenseCount - 1) && isTransition) {
      validPatterns++;
    } else {
      violations.push(
        `第 ${i + 1}-${i + groupSize} 章：前 ${tenseCount} 章高张力不足（${highCount}/${tenseCount}），` +
        `第 ${groupSize} 章${isTransition ? "符合" : "不符合"}过渡要求`
      );
    }
  }

  const score = totalPatterns > 0 ? Math.round((validPatterns / totalPatterns) * 100) : 0;

  return {
    isValid: validPatterns === totalPatterns,
    violations,
    score
  };
}

/**
 * 检测节奏异常
 */
export function detectWarnings(chapters: ReadonlyArray<ChapterTension>, profile?: PacingProfile): ReadonlyArray<RhythmWarning> {
  const warnings: RhythmWarning[] = [];

  // 检测连续高压：张力 >70 连续超过 oppressionMaxWords 换算章数（默认 4 章）即提醒，超过两倍判 high。
  const streakLimit = pacingChapters(profile, "oppressionMaxWords");
  let highStreak = 0;
  let streakStart = 0;
  const pushStreak = (endIndex: number) => {
    if (highStreak <= streakLimit) return;
    warnings.push({
      type: "consecutive-high",
      chapterRange: [chapters[streakStart]!.chapterNumber, chapters[endIndex]!.chapterNumber],
      message: `连续 ${highStreak} 章高压（超过 ${streakLimit} 章），读者可能疲劳`,
      severity: highStreak > streakLimit * 2 ? "high" : "medium"
    });
  };

  for (let i = 0; i < chapters.length; i++) {
    if (chapters[i]!.tension > 70) {
      if (highStreak === 0) streakStart = i;
      highStreak++;
    } else {
      pushStreak(i - 1);
      highStreak = 0;
    }
  }

  // 处理结尾的连续高压
  pushStreak(chapters.length - 1);

  // 检测节奏断崖（相邻章节张力差 >40）
  for (let i = 0; i < chapters.length - 1; i++) {
    const diff = Math.abs(chapters[i].tension - chapters[i + 1].tension);
    if (diff > 40) {
      warnings.push({
        type: "rhythm-cliff",
        chapterRange: [chapters[i].chapterNumber, chapters[i + 1].chapterNumber],
        message: `张力骤变 ${diff} 分，过渡不自然`,
        severity: diff >= 60 ? "high" : "medium"
      });
    }
  }

  // 检测缺失高潮：每个中等高潮篇幅（climaxMidWords 换算，默认 10 章）应有至少 1 个 >80 的高潮
  const climaxWindow = pacingChapters(profile, "climaxMidWords");
  for (let i = 0; i < chapters.length; i += climaxWindow) {
    const group = chapters.slice(i, Math.min(i + climaxWindow, chapters.length));
    const hasClimax = group.some(c => c.tension > 80);
    if (!hasClimax && group.length >= climaxWindow) {
      warnings.push({
        type: "missing-climax",
        chapterRange: [chapters[i]!.chapterNumber, chapters[Math.min(i + climaxWindow - 1, chapters.length - 1)]!.chapterNumber],
        message: `第 ${i + 1}-${i + climaxWindow} 章缺少高潮点`,
        severity: "medium"
      });
    }
  }

  return warnings;
}

/**
 * 标记高潮点：
 * - 中等高潮节点：章号是 climaxMidWords 换算章数（默认 10）的倍数，且张力 >75；
 * - 大高潮区间：落在 climaxLargeWords 换算章号（默认 67）的倍数前后一个中等高潮篇幅内，且张力 >85。
 */
export function detectClimaxPoints(chapters: ReadonlyArray<ChapterTension>, profile?: PacingProfile): ReadonlyArray<number> {
  const climaxPoints: number[] = [];
  const midStep = pacingChapters(profile, "climaxMidWords");
  const largeStep = pacingChapters(profile, "climaxLargeWords");

  for (const chapter of chapters) {
    const num = chapter.chapterNumber;

    if (num % midStep === 0 && chapter.tension > 75) {
      climaxPoints.push(num);
      continue;
    }
    const nearestLarge = Math.round(num / largeStep) * largeStep;
    if (nearestLarge > 0 && Math.abs(num - nearestLarge) <= midStep && chapter.tension > 85) {
      climaxPoints.push(num);
    }
  }

  return climaxPoints;
}

/**
 * 完整节奏分析
 */
export function analyzeRhythm(
  chapters: ReadonlyArray<{ number: number; content: string }>,
  profile?: PacingProfile,
): RhythmAnalysis {
  const chapterTensions: ChapterTension[] = chapters.map(ch => {
    const metrics = calculateMetrics(ch.content);
    const tension = analyzeTension(ch.content, profile);

    let type: "high" | "transition" | "climax" = "transition";
    if (tension > 80) type = "climax";
    else if (tension > 60) type = "high";

    return {
      chapterNumber: ch.number,
      tension,
      type,
      metrics
    };
  });

  const pattern = detectPattern(chapterTensions, profile);
  const warnings = detectWarnings(chapterTensions, profile);
  const climaxPoints = detectClimaxPoints(chapterTensions, profile);

  return {
    chapters: chapterTensions,
    pattern,
    warnings,
    climaxPoints
  };
}
