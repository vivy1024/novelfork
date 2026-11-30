import type { DiagnosticExplanation } from "../../handlers/diagnostic-explanation.js";
import type { DisclosureState } from "../jingwei/context/visibility-filter.js";

export type { DisclosureState };

export interface DisclosureOverrideInput {
  readonly rumoredFromChapter?: number;
  readonly visibleAfterChapter?: number;
  readonly visibleUntilChapter?: number;
}

export interface DerivedDisclosureInput {
  readonly firstMentionChapter?: number;
  readonly firstVisitChapter?: number;
  readonly isLocation: boolean;
}

export interface DisclosureResolution {
  readonly state: DisclosureState;
  readonly source: "override" | "derived";
  /** 现算的已揭示起始章（仅用于展示/诊断，不落盘）。 */
  readonly revealedChapter?: number;
  /** 现算的传闻起始章（仅用于展示/诊断，不落盘）。 */
  readonly rumoredChapter?: number;
  /** 独立的退场标记（超过 visibleUntilChapter 时为 true）。 */
  readonly retired: boolean;
}

export interface ResolveDisclosureInput {
  readonly override?: DisclosureOverrideInput;
  readonly derived?: DerivedDisclosureInput;
  readonly chapter: number;
}

function validChapter(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.trunc(value) : undefined;
}

/**
 * 一阶披露状态机（纯函数、确定性）：
 * 1. 作者覆写优先（visibleAfterChapter / rumoredFromChapter 任一存在即走 override）：
 *    - N >= visibleAfterChapter → revealed
 *    - rumoredFromChapter <= N < visibleAfterChapter → rumored
 *    - 其余 → hidden
 * 2. 无覆写时按动态叙事记忆派生（仅用于读者视图、地图迷雾与统计，绝不拦截 AI 写前基础设定）：
 *    - 地点类：到访过（firstVisitChapter <= N）→ revealed；仅被提及（firstMentionChapter <= N）→ rumored；否则 hidden
 *    - 非地点类：已出场/提及（firstMentionChapter <= N）→ revealed；否则 hidden
 * 3. visibleUntilChapter 保留原有退场语义，单独记为 retired，不并入三态。
 */
export function resolveDisclosureState(input: ResolveDisclosureInput): DisclosureResolution {
  const chapter = Math.trunc(input.chapter);
  const rumoredOverride = validChapter(input.override?.rumoredFromChapter);
  const revealedOverride = validChapter(input.override?.visibleAfterChapter);
  const untilOverride = validChapter(input.override?.visibleUntilChapter);
  const retired = untilOverride !== undefined && chapter > untilOverride;

  if (rumoredOverride !== undefined || revealedOverride !== undefined) {
    let state: DisclosureState;
    if (revealedOverride !== undefined && chapter >= revealedOverride) {
      state = "revealed";
    } else if (rumoredOverride !== undefined && chapter >= rumoredOverride) {
      state = "rumored";
    } else {
      state = "hidden";
    }
    return {
      state,
      source: "override",
      ...(revealedOverride !== undefined ? { revealedChapter: revealedOverride } : {}),
      ...(rumoredOverride !== undefined ? { rumoredChapter: rumoredOverride } : {}),
      retired,
    };
  }

  const firstMention = validChapter(input.derived?.firstMentionChapter);
  const firstVisit = validChapter(input.derived?.firstVisitChapter);
  const isLocation = Boolean(input.derived?.isLocation);

  if (isLocation) {
    if (firstVisit !== undefined && chapter >= firstVisit) {
      return {
        state: "revealed",
        source: "derived",
        revealedChapter: firstVisit,
        ...(firstMention !== undefined ? { rumoredChapter: firstMention } : {}),
        retired,
      };
    }
    if (firstMention !== undefined && chapter >= firstMention) {
      return {
        state: "rumored",
        source: "derived",
        rumoredChapter: firstMention,
        ...(firstVisit !== undefined ? { revealedChapter: firstVisit } : {}),
        retired,
      };
    }
    return {
      state: "hidden",
      source: "derived",
      ...(firstMention !== undefined ? { rumoredChapter: firstMention } : {}),
      ...(firstVisit !== undefined ? { revealedChapter: firstVisit } : {}),
      retired,
    };
  }

  if (firstMention !== undefined && chapter >= firstMention) {
    return {
      state: "revealed",
      source: "derived",
      revealedChapter: firstMention,
      retired,
    };
  }

  return {
    state: "hidden",
    source: "derived",
    ...(firstMention !== undefined ? { revealedChapter: firstMention } : {}),
    retired,
  };
}

export function explainDisclosureLeak(input: {
  readonly title: string;
  readonly chapter: number;
  readonly visibleAfterChapter?: number;
  readonly rumoredFromChapter?: number;
  readonly hitText: string;
}): DiagnosticExplanation {
  const revealDesc = input.visibleAfterChapter !== undefined
    ? `第 ${input.visibleAfterChapter} 章才揭示`
    : input.rumoredFromChapter !== undefined
      ? `第 ${input.rumoredFromChapter} 章起才允许以传闻出现`
      : "尚未揭示";
  const hitSuffix = input.hitText !== input.title ? `（命中称呼「${input.hitText}」）` : "";
  return {
    whatHappened: `第 ${input.chapter} 章正文出现了「${input.title}」${hitSuffix}；作者已将其设为${revealDesc}，当前处于隐藏状态。`,
    whyItMatters: "读者会提前接触到尚未揭示的设定，原本埋下的悬念、力量体系解锁节奏或暗线伏笔会提前失效。",
    suggestedAction: `如果是有意提前揭示，请将该条目的「揭示起始章」调整到第 ${input.chapter} 章或更早；如果是误写剧透，请删改本章对应提及；若确认无碍，可在叙事体检里点击「忽略此条」。`,
  };
}
