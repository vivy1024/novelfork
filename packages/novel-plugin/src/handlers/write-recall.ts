/**
 * 写章召回：write.preflight（写前，给 Agent 生成正文用）与 pipeline.write（保存前，审计/诊断用）
 * 共用的 buildNarrativeContext 调用口径。两边必须是同一份参数，否则 Agent 看到的召回包和
 * 管线据以判定超预算的召回包会不一致。
 */
import { loadRuntimeStateSnapshot } from "@vivy1024/novelfork-core";
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import type { Logger } from "@vivy1024/novelfork-core";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { formatCustomSensitiveWordsForInjection, parseCustomSensitiveWords } from "../engine/agents/sensitive-words.js";

import { buildNarrativeContext } from "../engine/narrative-memory/build-narrative-context.js";
import { loadNarrativeMemoryConfig, type NarrativeMemoryConfig } from "../engine/narrative-memory/config.js";
import { createSiliconFlowEmbeddingProvider } from "../engine/narrative-memory/embedding-provider.js";
import { loadEmbeddingConfig } from "../engine/narrative-memory/embedding-settings.js";
import { readInvalidSettlementChapters } from "../engine/narrative-memory/settlement-freshness.js";
import type { NarrativeContextPackage } from "../engine/narrative-memory/types.js";
import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import { normalizeCategory } from "../engine/jingwei/unified-categories.js";
import { loadSceneVoiceConstraints } from "../engine/writing-layers/character-voice-context.js";
import { composeCustomConstraintsSection } from "../engine/writing-layers/style-preset-custom-constraints.js";
import { resolveWritingLayers } from "../engine/writing-layers/layer-store.js";
import { loadPacingProfile } from "../engine/pacing-profile/resolve.js";
import type { PacingProfile } from "../engine/pacing-profile/types.js";
import { buildPreflightSpatialSummary, type PreflightSpatialSummary } from "../engine/world-map/spatial-memory-sync.js";
import type { SceneSpec } from "./scene-spec-handler.js";

/** 写作召回软预算：内置固定值（与 budget.ts 的 DEFAULT_TOTAL_NARRATIVE_BUDGET 同口径），不再可从配置或入参调整。 */
export const DEFAULT_WRITE_RECALL_MAX_TOKENS = 24_000;

export interface WriteChapterRecallInput {
  readonly storage: StorageDatabase;
  readonly bookId: string;
  readonly bookRoot: string;
  readonly chapterNumber: number;
  /** 有蓝图时按蓝图的角色/地点/伏笔召回；写前还没有蓝图时退回本章指示文本。 */
  readonly sceneSpec?: SceneSpec;
  /** 没有 sceneSpec 时用于召回排序的场景文本（通常是本章指示）。 */
  readonly sceneText?: string;
  readonly previousChapterTail?: string;
  /** 调用方已读过的配置；不传则现读。 */
  readonly memoryConfig?: NarrativeMemoryConfig | null;
  /** 作者显式点选优先注入的范文 ID 列表（兼容 `sourceId:sampleId` 或 `sampleId`）。 */
  readonly pinnedSampleIds?: readonly string[];
  /** 只读预览模式：为 false 时不落盘 narrative_retrieval_log 与伏笔提醒轮转。 */
  readonly persistRetrievalLog?: boolean;
  readonly logger?: Logger;
  readonly logPrefix?: string;
  /** 调用方已解析的节奏档案；不传则现读。 */
  readonly pacingProfile?: PacingProfile;
  /** 本章意图（来自 chapter.blueprint 的 userDirectives 或本章指示）；进必带档。 */
  readonly chapterIntent?: string;
  /** 本章规划留白文本；进必带档。 */
  readonly chapterSceneGapsText?: string;
  /** 调用方已算好的空间摘要；不传则由 write-recall 统一现算，确保与 chapter.commit 同口径且计入同一预算。 */
  readonly spatialSummary?: PreflightSpatialSummary | null;
  readonly staleSettlementChapters?: readonly number[];
}

function sceneSpecText(sceneSpec: SceneSpec): string {
  return sceneSpec.scenes.map((scene) => [scene.location, scene.conflict, scene.outcome, ...(scene.characters ?? [])].join(" ")).join("\n");
}

/** 手写蓝图常省略伏笔字段（write.preflight 收到的 sceneSpec 未经 scene.spec 归一），缺省按空数组。 */
function sceneSpecEntities(sceneSpec: SceneSpec): string[] {
  return sceneSpec.scenes.flatMap((scene) => [...(scene.characters ?? []), scene.location, ...(scene.hooks_used ?? []), ...(scene.hooks_planted ?? [])]);
}

/**
 * 读本书禁用词（本书设置 › 写作参数 › 敏感词）：按行去空白、忽略空行与重复，
 * 渲染成一段写前提示。读不出配置不阻断写作（无清单口径），写前读不出 book.json
 * 本身已由 write.preflight 的 book-config-unreadable 独立阻断兜底。
 */
async function loadBookBannedWordsRule(bookRoot: string): Promise<string | undefined> {
  try {
    const raw = await readFile(join(bookRoot, "book.json"), "utf8");
    const parsed = JSON.parse(raw) as { customSensitiveWords?: unknown };
    if (typeof parsed.customSensitiveWords !== "string") return undefined;
    const words = parseCustomSensitiveWords(parsed.customSensitiveWords);
    return words.length > 0 ? formatCustomSensitiveWordsForInjection(words) : undefined;
  } catch {
    return undefined;
  }
}

export async function buildWriteChapterRecall(input: WriteChapterRecallInput): Promise<NarrativeContextPackage> {
  const { storage, bookId, bookRoot, sceneSpec, logger } = input;
  const prefix = input.logPrefix ?? "[write.recall]";
  const memoryConfig = input.memoryConfig !== undefined
    ? input.memoryConfig
    : await loadNarrativeMemoryConfig(bookId, bookRoot).catch(() => null);
  const runtimeSnapshot = await loadRuntimeStateSnapshot(bookRoot).catch(() => undefined);
  // 本书节奏档案（休眠伏笔阈值等）；读失败时下游按规则默认。
  const pacingProfile = input.pacingProfile
    ?? await loadPacingProfile({ bookId, bookRoot, currentChapter: input.chapterNumber, storage }).catch(() => undefined);
  // 当前聚焦与本书规则只认经纬；本书规则由 hard 通道直接读经纬「写作规则」条目，这里不再另传一份。
  const writingLayers = await resolveWritingLayers({ bookRoot, storage, bookId }).catch(() => null);
  // 和写前地图共用同一份失效范围；直接提交没有预验结果时在这里计算一次。
  const staleSettlementChapters = input.staleSettlementChapters
    ?? await readInvalidSettlementChapters(storage, bookId, bookRoot);
  // 角色声线：只注入本章出场角色、作者已确认的字段；无 sceneSpec 时从本章指示 + 上一章末尾热切片匹配经纬角色名/别名，读取失败不阻断写作。
  let characterNames = sceneSpec ? sceneSpec.scenes.flatMap((scene) => scene.characters) : [];
  const autoMatchCorpus = [input.sceneText?.trim(), input.previousChapterTail?.trim()].filter(Boolean).join("\n");
  if (characterNames.length === 0 && autoMatchCorpus) {
    try {
      const entries = await createStoryJingweiEntryRepository(storage).listByBook(bookId);
      const matched: string[] = [];
      for (const entry of entries) {
        if (normalizeCategory(entry.category).category !== "characters") continue;
        const labels = [entry.title, ...(entry.aliases ?? [])].map((s) => (s ?? "").trim()).filter((s) => s.length >= 2);
        if (labels.some((label) => autoMatchCorpus.includes(label))) matched.push(entry.title);
      }
      characterNames = matched;
    } catch {
      characterNames = [];
    }
  }
  const sceneVoices = characterNames.length > 0
    ? await loadSceneVoiceConstraints({ storage, bookId, characterNames }).catch((err: unknown) => {
      logger?.warn(`${prefix} 角色声线读取失败，本章不注入声线：${err instanceof Error ? err.message : String(err)}`);
      return null;
    })
    : null;
  if (sceneVoices && sceneVoices.corruptedIds.length > 0) {
    logger?.warn(`${prefix} 角色声线数据损坏，未注入：${sceneVoices.corruptedIds.join(", ")}。请在角色卡的「声线」区块重新确认。`);
  }
  const hardConstraints = composeCustomConstraintsSection(writingLayers?.stylePreset?.customConstraints);
  const customConstraintsText = hardConstraints.length > 0 ? hardConstraints.join("\n") : "";
  const spatialSummary = input.spatialSummary !== undefined
    ? (input.spatialSummary ?? undefined)
    : await buildPreflightSpatialSummary(bookRoot, { chapterNumber: input.chapterNumber, storage, bookId, staleChapters: staleSettlementChapters }).catch(() => undefined) ?? undefined;
  const chapterIntent = input.chapterIntent?.trim()
    || (sceneSpec as { userDirectives?: string } | undefined)?.userDirectives?.trim()
    || input.sceneText?.trim()
    || "";
  const currentFocusText = writingLayers?.bookDesign?.currentFocus?.trim() || "";
  const authorIntentText = writingLayers?.bookDesign?.authorIntent?.trim() || "";

  // 本书禁用词走 compliance 通道（hard 卡，不可丢弃）：写前让 AI 避开，commit 审计再兜一次。
  const bannedWordsRule = await loadBookBannedWordsRule(bookRoot);
  // 语义召回不做本书开关：loadEmbeddingConfig 拿到可用配置就自动用，没配就不用。
  const embeddingConfig = await loadEmbeddingConfig(storage).catch(() => null);
  return buildNarrativeContext({
    storage,
    bookId,
    purpose: "write_chapter",
    chapterNumber: input.chapterNumber,
    ...(sceneSpec ? { sceneSpec } : {}),
    sceneText: sceneSpec ? sceneSpecText(sceneSpec) : (input.sceneText ?? ""),
    entities: sceneSpec ? sceneSpecEntities(sceneSpec) : characterNames,
    maxTokens: DEFAULT_WRITE_RECALL_MAX_TOKENS,
    previousChapterTail: input.previousChapterTail,
    runtimeSnapshot,
    waveConfig: { enabled: memoryConfig?.retrieval.waveEnabled ?? false },
    semanticConfig: { enabled: Boolean(embeddingConfig) },
    ...(embeddingConfig ? { semanticProvider: createSiliconFlowEmbeddingProvider(embeddingConfig) } : {}),
    ...(customConstraintsText ? { bookRulesText: customConstraintsText } : {}),
    ...(bannedWordsRule ? { complianceRules: [bannedWordsRule] } : {}),
    ...(writingLayers?.styleGuideText ? { styleGuideText: writingLayers.styleGuideText } : {}),
    ...(writingLayers?.stylePreset ? { stylePreset: writingLayers.stylePreset } : {}),
    ...(input.pinnedSampleIds?.length ? { pinnedSampleIds: input.pinnedSampleIds } : {}),
    ...(input.persistRetrievalLog !== undefined ? { persistRetrievalLog: input.persistRetrievalLog } : {}),
    ...(sceneVoices?.text ? { voiceConstraints: sceneVoices.text } : {}),
    // 结构化声线摘要随文本一起下传：只进检索诊断日志，回答「这章注入了谁的哪些声线字段」。
    ...(sceneVoices?.profiles.length ? { voiceProfiles: sceneVoices.profiles } : {}),
    ...(staleSettlementChapters.length > 0 ? { staleSettlementChapters } : {}),
    ...(writingLayers?.bookDesignText ? { bookDesignText: writingLayers.bookDesignText } : {}),
    // 作者意图三件套（进必带档）
    ...(chapterIntent ? { chapterIntent } : {}),
    ...(currentFocusText ? { currentFocusText } : {}),
    ...(authorIntentText ? { authorIntentText } : {}),
    // 本章规划留白（进必带档）
    ...(input.chapterSceneGapsText ? { chapterSceneGapsText: input.chapterSceneGapsText } : {}),
    // 本章空间上下文（必带部分进必带档，其余进候选池，计入同一预算）
    ...(spatialSummary ? { spatialSummary } : {}),
    // 角色内核：config.characterKernel.enabled=false（默认）时通道内部直接跳过。
    ...(memoryConfig?.characterKernel ? { characterKernelConfig: memoryConfig.characterKernel } : {}),
    // 原文证据：按可信书根读章节正文。
    bookRoot,
    // 休眠长线伏笔提醒：阈值/条数是内置默认（hooks-channel），有本书节奏档案时按档案收紧
    // （读者记忆窗口 / 每次提醒条数）。不再有本书配置项。
    // preflight 与 pipeline.write 都经这里，两边召回包同口径。
    dormantHooks: {
      ...(pacingProfile ? { pacingProfile } : {}),
    },
  });
}
