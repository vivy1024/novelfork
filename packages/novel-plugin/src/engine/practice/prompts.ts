/**
 * 练笔出题：种子题轮换 + 作者自选主题改写 + 可选脱敏素材卡。
 *
 * 出题本身是纯逻辑（种子题库是人写的），AI 只在种子的结构上改写题面；
 * referenceBookTitle 命中拆书库时附安全素材卡，剥离原书专名后随题下发。
 */

import { pickSeedPrompt, SEED_PRACTICE_PROMPTS, topicizeSeedPrompt, type PracticeSeedPrompt } from "./prompt-seeds.js";
import { buildPracticeReferenceCard } from "./reference-card.js";
import type { PracticePrompt } from "./store.js";

export interface ComposePracticePromptOptions {
  /** 由服务端从当前作用域的题库中精确选出，不接受客户端题面。 */
  readonly selectedSeed?: PracticePrompt;
  /** 作者自选主题/情境（可空）。 */
  readonly topic?: string;
  /** 想练的技法提示（命中种子技法/题面/id 时优先轮换该组）。 */
  readonly techniqueHint?: string;
  /** 参照书（拆书库书名），命中且已精读时附安全素材卡。 */
  readonly referenceBookTitle?: string;
  /** 确定性轮换偏移（一般用本书已有练笔数）。 */
  readonly offset?: number;
}

export interface ComposePracticePromptResult {
  readonly prompt: PracticePrompt;
  readonly seed: PracticeSeedPrompt;
  /** 素材卡未附上时的原因说明（没配参照书、未精读、缺章节等）。 */
  readonly referenceCardNote: string | null;
}

/** 组一道练笔题。IO 只在素材卡构建，失败不阻塞出题——题永远出得来。 */
export async function composePracticePrompt(bookRoot: string, options: ComposePracticePromptOptions = {}): Promise<ComposePracticePromptResult> {
  if (options.selectedSeed) {
    const seed = options.selectedSeed;
    const { prompt } = topicizeSeedPrompt(seed, options.topic ?? "");
    // 个人库只保留结构依据；不能再走跨书发现及原文素材卡管线。
    return { prompt: { ...seed, prompt }, seed, referenceCardNote: null };
  }
  const seed = pickSeedPrompt({ techniqueHint: options.techniqueHint, offset: options.offset });
  const topicized = options.topic?.trim() ? topicizeSeedPrompt(seed, options.topic) : seed;

  let referenceCard: string | undefined;
  let referenceBookTitle: string | undefined;
  let referenceCardNote: string | null = null;

  if (options.referenceBookTitle?.trim()) {
    const card = await buildPracticeReferenceCard(bookRoot, options.referenceBookTitle, { technique: seed.technique });
    if (card.ok) {
      referenceCard = card.card.markdown;
      referenceBookTitle = card.card.bookTitle;
    } else {
      referenceCardNote = card.summary;
    }
  }

  const prompt: PracticePrompt = {
    id: topicized.id,
    prompt: topicized.prompt,
    technique: topicized.technique,
    constraints: topicized.constraints,
    ...(referenceCard ? { referenceCard } : {}),
    ...(referenceBookTitle ? { referenceBookTitle } : {}),
  };
  return { prompt, seed: topicized, referenceCardNote };
}
