import type { SceneSpec } from "../../../handlers/scene-spec-handler.js";
import { estimateTokens } from "../../jingwei/context/token-budget.js";
import { composeStyleGuide, type StylePreset } from "../../writing-layers/style-preset.js";
import type { NarrativeRetrievalChannel } from "../channels.js";
import { styleTextToContextCard } from "../context-card.js";
import type { NarrativeScene } from "../scene-store.js";
import {
  formatStyleExplanation,
  resolveActiveRegisterOverlays,
  resolveStyleSceneTypes,
  selectStyleSamples,
  STYLE_SAMPLE_ANCHOR_HEADER,
  type SelectedStyleSample,
} from "../style-samples.js";
import type { NarrativeContextCard } from "../types.js";

export interface StyleSnippet {
  readonly id: string;
  readonly title: string;
  readonly text: string;
  readonly tags?: readonly string[];
}

export interface StyleChannelInput {
  readonly bookId: string;
  readonly styleGuideText?: string;
  readonly complianceRules?: readonly string[];
  readonly bookDesignText?: string;
  /** 本书文风预设（story/style_preset.json）；范文从这里按场景类型检索。 */
  readonly stylePreset?: StylePreset | null;
  readonly chapterNumber?: number;
  /** 本章 narrative_scene，场景类型的第一来源。 */
  readonly chapterScenes?: readonly NarrativeScene[];
  readonly sceneSpec?: SceneSpec;
  /** 章节规划文字，场景类型的最后来源。 */
  readonly planText?: string;
  /** 文风通道的 token 预算；缺省不限（仍受 4 段上限约束）。 */
  readonly budgetTokens?: number;
  /** 作者显式点选优先注入的范文 ID 列表（兼容 `sourceId:sampleId` 或 `sampleId`）。 */
  readonly pinnedSampleIds?: readonly string[];
  /**
   * 角色声线约束的接缝：由调用方传入已成文的约束文本，本通道只负责注入与计入预算，
   * 不做任何声线推断。
   */
  readonly voiceConstraints?: string;
  /**
   * 与 voiceConstraints 同一份声线的结构化摘要（角色 + 已确认字段），只进诊断不进卡片；
   * 「写作注入」视图据此逐角色列出这次注入了哪些声线字段。
   */
  readonly voiceProfiles?: readonly { readonly name: string; readonly confirmedFields: readonly string[] }[];
}

function nonEmpty(value?: string): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

function lowPriority(card: NarrativeContextCard): NarrativeContextCard {
  return {
    ...card,
    priority: Math.min(card.priority, 45),
    importance: Math.min(card.importance, 55),
  };
}

export const STYLE_SAMPLE_RESERVED_BUDGET_TOKENS = 900;

/**
 * 范文整段注入或整段不注入：截断的范文会示范出残句。
 * 因此各档位内容都等于全文，预算打包器降档省不出 token，只会整张裁掉；
 * 预算反转铁律：priority 设为 54 - sample.rank（高于文风指南的 45），
 * 全局打包超预算时优先保住 1~2 段真原文锚点。
 */
function sampleCard(bookId: string, sample: SelectedStyleSample): NarrativeContextCard {
  const anchoredText = `${STYLE_SAMPLE_ANCHOR_HEADER}\n${sample.text}`;
  const estimatedTokens = Math.max(1, estimateTokens(`${sample.title}\n${anchoredText}`));
  const base = styleTextToContextCard({
    bookId,
    id: `sample:${sample.key}`,
    title: sample.title,
    text: anchoredText,
    tags: ["style-sample", `scene-type:${sample.sceneType}`, `transfer:${sample.transfer}`],
    reason: sample.reason,
  });
  return {
    ...base,
    normal: anchoredText,
    summary: anchoredText,
    brief: anchoredText,
    priority: 54 - sample.rank,
    importance: Math.max(0, 55 - sample.rank),
    estimatedTokens,
  };
}

export function createStyleChannel(): NarrativeRetrievalChannel<StyleChannelInput> {
  return {
    name: "style",
    run(input) {
      const cards: NarrativeContextCard[] = [];
      const warnings: string[] = [];
      const overlays = resolveActiveRegisterOverlays(input.stylePreset, {
        chapterScenes: input.chapterScenes,
        sceneSpec: input.sceneSpec,
        planText: input.planText,
      });
      // 无论是否触发局部语域插件，只要存在结构化 StylePreset 就始终走紧凑的 composeStyleGuide（≤1200/1800 字），
      // 绝不把未压缩的旧版百条长评 styleGuideText 直接灌爆 14,000+ tokens。
      const derivedGuide = input.stylePreset
        ? composeStyleGuide(input.stylePreset, {
          activeOverlayIds: overlays.activeIds,
          maxChars: input.stylePreset.consolidatedRules?.length ? 1_200 : 1_800,
        })
        : undefined;
      const rawFallbackGuide = nonEmpty(input.styleGuideText);
      const boundedFallbackGuide = rawFallbackGuide && rawFallbackGuide.length > 1_800
        ? `${rawFallbackGuide.slice(0, 1_800)}…`
        : rawFallbackGuide;
      const styleGuide = nonEmpty(derivedGuide) ?? boundedFallbackGuide;
      if (styleGuide) {
        cards.push(lowPriority(styleTextToContextCard({
          bookId: input.bookId,
          id: "style-guide",
          title: "文风指南",
          text: styleGuide,
          tags: ["style-guide"],
          reason: "style channel 注入本书已采纳的文风指南，不迁移来源作品的专属设定。",
        })));
      }

      const voice = nonEmpty(input.voiceConstraints);
      if (voice) {
        cards.push(lowPriority(styleTextToContextCard({
          bookId: input.bookId,
          id: "voice-constraints",
          title: "角色声线",
          text: voice,
          tags: ["voice"],
          reason: "style channel 注入调用方提供的角色声线约束，保证出场角色说话各有其声。",
        })));
      }

      // Writing Skills 不从这里注入：启用即物化到作品 .novelfork/skills/，
      // 由 Runtime 的 Skill 机制交给正在调用工具的 agent，写前另有确认硬门。
      if (input.complianceRules && input.complianceRules.length > 0) {
        cards.push(lowPriority(styleTextToContextCard({
          bookId: input.bookId,
          id: "style-compliance-rules",
          title: "合规/发布风格约束",
          text: input.complianceRules.map((rule) => `- ${rule}`).join("\n"),
          tags: ["compliance", "style"],
          reason: "style channel 注入合规/发布风格提示，作为低预算写作约束参考。",
        })));
      }

      let bookDesignCard: NarrativeContextCard | undefined;
      const bookDesign = nonEmpty(input.bookDesignText);
      if (bookDesign) {
        bookDesignCard = lowPriority(styleTextToContextCard({
          bookId: input.bookId,
          id: "book-design",
          title: "本书设计",
          text: bookDesign,
          tags: ["book-design"],
          reason: "style channel 注入本书立项/大纲/当前聚焦。",
        }));
      }

      // 预算反转铁律：先为范文预留保底预算（约 800~1000 tokens，保底 2~3 段连续原文锚点），
      // 废除“指南先占满、剩下才给范文”的倒挂逻辑。
      const fixedTokens = cards.reduce((sum, card) => sum + card.estimatedTokens, 0)
        + (bookDesignCard ? Math.max(1, estimateTokens(bookDesignCard.brief)) : 0);
      const availableTokens = input.budgetTokens === undefined
        ? undefined
        : Math.max(
          Math.min(input.budgetTokens, STYLE_SAMPLE_RESERVED_BUDGET_TOKENS),
          input.budgetTokens - fixedTokens,
        );
      const sceneTypes = resolveStyleSceneTypes({
        chapterNumber: input.chapterNumber,
        chapterScenes: input.chapterScenes,
        sceneSpec: input.sceneSpec,
        planText: input.planText,
      });
      const selection = selectStyleSamples({
        preset: input.stylePreset,
        sceneTypes,
        activeOverlayIds: overlays.activeIds,
        ...(input.pinnedSampleIds?.length ? { pinnedSampleIds: input.pinnedSampleIds } : {}),
        availableTokens,
      });
      const reservedTokens = selection.diagnostics.budget.usedTokens;
      // 非范文卡片（文风指南/角色声线/合规/本书设计）的注入清单：记 id 与体量，
      // 查询侧与 droppedCardIds 对照即可知道这张卡是否在全局打包时被裁。
      const fixedCards = [...cards, ...(bookDesignCard ? [bookDesignCard] : [])]
        .map((card) => ({ id: card.id, title: card.title, estimatedTokens: card.estimatedTokens }));
      cards.push(...selection.selected.map((sample) => sampleCard(input.bookId, sample)));
      if (bookDesignCard) cards.push(bookDesignCard);
      warnings.push(...selection.explanations.map((item) => `文风范文：${formatStyleExplanation(item)}`));

      const diagnostics = {
        styleSamples: {
          ...selection.diagnostics,
          activeOverlayIds: [...overlays.activeIds],
          overlayMatches: overlays.matchedBySource,
          budget: {
            ...selection.diagnostics.budget,
            channelBudgetTokens: input.budgetTokens ?? null,
            reservedTokens,
            fixedTokens,
          },
          voiceConstraintsProvided: Boolean(voice),
          explanations: selection.explanations,
        },
        fixedCards,
        voices: {
          provided: Boolean(voice),
          characters: (input.voiceProfiles ?? []).map((profile) => ({
            name: profile.name,
            confirmedFields: [...profile.confirmedFields],
          })),
        },
      };

      if (cards.length === 0) {
        return {
          status: "skipped",
          cards: [],
          warnings: ["style channel 为空：未提供 style guide 或合规提示。", ...warnings],
          diagnostics,
        };
      }
      return { cards, warnings, diagnostics };
    },
  };
}
