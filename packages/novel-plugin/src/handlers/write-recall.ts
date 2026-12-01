/**
 * 写章召回：write.preflight（写前，给 Agent 生成正文用）与 pipeline.write（保存前，审计/诊断用）
 * 共用的 buildNarrativeContext 调用口径。两边必须是同一份参数，否则 Agent 看到的召回包和
 * 管线据以判定超预算的召回包会不一致。
 */
import { loadRuntimeStateSnapshot } from "@vivy1024/novelfork-core";
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import type { Logger } from "@vivy1024/novelfork-core";

import { buildNarrativeContext } from "../engine/narrative-memory/build-narrative-context.js";
import { loadNarrativeMemoryConfig, type NarrativeMemoryConfig } from "../engine/narrative-memory/config.js";
import { createSiliconFlowEmbeddingProvider } from "../engine/narrative-memory/embedding-provider.js";
import { loadEmbeddingConfig } from "../engine/narrative-memory/embedding-settings.js";
import { readBookSettlementFreshness } from "../engine/narrative-memory/settlement-freshness.js";
import type { NarrativeContextPackage } from "../engine/narrative-memory/types.js";
import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import { normalizeCategory } from "../engine/jingwei/unified-categories.js";
import { loadSceneVoiceConstraints } from "../engine/writing-layers/character-voice-context.js";
import { composeCustomConstraintsSection } from "../engine/writing-layers/style-preset-custom-constraints.js";
import { resolveWritingLayers } from "../engine/writing-layers/layer-store.js";
import { loadPacingProfile } from "../engine/pacing-profile/resolve.js";
import type { PacingProfile } from "../engine/pacing-profile/types.js";
import type { SceneSpec } from "./scene-spec-handler.js";

/** 估算口径已 CJK 感知（budget 注释）：旧 16_000 英文口径 ≈ 新 24_000 真实容量。 */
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
}

function sceneSpecText(sceneSpec: SceneSpec): string {
  return sceneSpec.scenes.map((scene) => [scene.location, scene.conflict, scene.outcome, ...(scene.characters ?? [])].join(" ")).join("\n");
}

/** 手写蓝图常省略伏笔字段（write.preflight 收到的 sceneSpec 未经 scene.spec 归一），缺省按空数组。 */
function sceneSpecEntities(sceneSpec: SceneSpec): string[] {
  return sceneSpec.scenes.flatMap((scene) => [...(scene.characters ?? []), scene.location, ...(scene.hooks_used ?? []), ...(scene.hooks_planted ?? [])]);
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
  // 结算后又被改过的章：其摘要与机器事实注入时标注可能过期（现算，读失败不阻断写作）。
  const staleSettlementChapters = await readBookSettlementFreshness(storage, bookId, bookRoot)
    .then((freshness) => freshness.staleChapters)
    .catch(() => [] as readonly number[]);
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
  return buildNarrativeContext({
    storage,
    bookId,
    purpose: "write_chapter",
    chapterNumber: input.chapterNumber,
    ...(sceneSpec ? { sceneSpec } : {}),
    sceneText: sceneSpec ? sceneSpecText(sceneSpec) : (input.sceneText ?? ""),
    entities: sceneSpec ? sceneSpecEntities(sceneSpec) : characterNames,
    maxTokens: memoryConfig?.retrieval.maxTokens ?? DEFAULT_WRITE_RECALL_MAX_TOKENS,
    previousChapterTail: input.previousChapterTail,
    runtimeSnapshot,
    enabledChannels: memoryConfig?.retrieval.channels,
    waveConfig: { enabled: memoryConfig?.retrieval.waveEnabled ?? false },
    semanticConfig: { enabled: memoryConfig?.retrieval.semanticEnabled ?? false },
    ...(memoryConfig?.retrieval.semanticEnabled
      ? await (async () => {
        const embeddingConfig = await loadEmbeddingConfig(storage);
        return embeddingConfig ? { semanticProvider: createSiliconFlowEmbeddingProvider(embeddingConfig) } : {};
      })()
      : {}),
    ...(customConstraintsText ? { bookRulesText: customConstraintsText } : {}),
    ...(writingLayers?.styleGuideText ? { styleGuideText: writingLayers.styleGuideText } : {}),
    ...(writingLayers?.stylePreset ? { stylePreset: writingLayers.stylePreset } : {}),
    ...(input.pinnedSampleIds?.length ? { pinnedSampleIds: input.pinnedSampleIds } : {}),
    ...(input.persistRetrievalLog !== undefined ? { persistRetrievalLog: input.persistRetrievalLog } : {}),
    ...(sceneVoices?.text ? { voiceConstraints: sceneVoices.text } : {}),
    // 结构化声线摘要随文本一起下传：只进检索诊断日志，回答「这章注入了谁的哪些声线字段」。
    ...(sceneVoices?.profiles.length ? { voiceProfiles: sceneVoices.profiles } : {}),
    ...(staleSettlementChapters.length > 0 ? { staleSettlementChapters } : {}),
    ...(writingLayers?.bookDesignText ? { bookDesignText: writingLayers.bookDesignText } : {}),
    // 角色内核：config.characterKernel.enabled=false（默认）时通道内部直接跳过。
    ...(memoryConfig?.characterKernel ? { characterKernelConfig: memoryConfig.characterKernel } : {}),
    ...(memoryConfig?.retrieval.writeProfile ? { writeProfileCaps: memoryConfig.retrieval.writeProfile } : {}),
    // 原文证据：按可信书根读章节正文；段数 / 字数 / 近章窗口按本书配置。
    bookRoot,
    ...(memoryConfig?.retrieval.proseEvidence ? { proseEvidence: memoryConfig.retrieval.proseEvidence } : {}),
    // 休眠长线伏笔提醒：叙事记忆配置显式值优先，否则按本书节奏档案（读者记忆窗口 / 每次提醒条数）。
    // preflight 与 pipeline.write 都经这里，两边召回包同口径。
    dormantHooks: {
      ...(memoryConfig?.retrieval.dormantHookChapters !== undefined ? { thresholdChapters: memoryConfig.retrieval.dormantHookChapters } : {}),
      ...(memoryConfig?.retrieval.dormantHookLimit !== undefined ? { limit: memoryConfig.retrieval.dormantHookLimit } : {}),
      ...(pacingProfile ? { pacingProfile } : {}),
    },
  });
}
