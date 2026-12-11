/**
 * 节奏档案的接口载荷（GET /api/books/:bookId/pacing-profile）与前端还原。纯函数，无 Node 依赖。
 *
 * 前端拿到载荷后用 `pacingProfileFromPayload` 还原成 PacingProfile，再交给各纯函数
 * （pacingChapters 等）——组件里不写任何节奏数字，加载前用 DEFAULT_PACING_PROFILE。
 */
import { wordsToChapters } from "./convert.js";
import { isPacingPresetId, type PacingPresetId, type PacingPresetSelection } from "./presets.js";
import { DEFAULT_PACING_PROFILE, resolvePacingProfile } from "./profile.js";
import { PACING_RULE_IDS, isPacingRuleId } from "./rules.js";
import type {
  PacingProfile,
  PacingRuleGroup,
  PacingRuleId,
  PacingRuleSource,
  PacingRuleUnit,
  PacingValueOrigin,
  PacingVolumeRange,
} from "./types.js";

export interface PacingProfileItemPayload {
  readonly id: PacingRuleId;
  readonly label: string;
  readonly description: string;
  readonly group: PacingRuleGroup;
  readonly unit: PacingRuleUnit;
  readonly value: number;
  readonly defaultValue: number;
  /** words 单位时按每章字数换算后的章数。 */
  readonly chapters?: number;
  readonly origin: PacingValueOrigin;
  readonly source?: PacingRuleSource;
  readonly methodId?: string;
  readonly methodSource?: PacingRuleSource;
  readonly presetId?: PacingPresetId;
  readonly min: number;
  readonly max: number;
}

export interface PacingProfilePayload {
  readonly ok: true;
  readonly bookId: string;
  readonly chapterWordCount: number;
  readonly targetChapters: number;
  readonly writingMethodId: string;
  /** 本书节奏档位（brisk / standard / slow-burn），手调数值生效时为 custom。 */
  readonly pacingPreset: PacingPresetSelection;
  readonly hasInactiveCustomPacing: boolean;
  readonly currentVolume?: PacingVolumeRange;
  readonly items: readonly PacingProfileItemPayload[];
}

export function pacingProfileToPayload(profile: PacingProfile): PacingProfilePayload {
  const items = PACING_RULE_IDS.map((id): PacingProfileItemPayload => {
    const entry = profile.values[id];
    const rule = entry.rule;
    return {
      id,
      label: rule.label,
      description: rule.description,
      group: rule.group,
      unit: rule.unit,
      value: entry.value,
      defaultValue: rule.defaultValue,
      ...(rule.unit === "words" ? { chapters: wordsToChapters(entry.value, profile.chapterWordCount) } : {}),
      origin: entry.origin,
      ...(rule.source ? { source: rule.source } : {}),
      ...(entry.methodId ? { methodId: entry.methodId } : {}),
      ...(entry.methodSource ? { methodSource: entry.methodSource } : {}),
      ...(entry.presetId ? { presetId: entry.presetId } : {}),
      min: rule.min,
      max: rule.max,
    };
  });
  return {
    ok: true,
    bookId: profile.bookId,
    chapterWordCount: profile.chapterWordCount,
    targetChapters: profile.targetChapters,
    writingMethodId: profile.writingMethodId,
    pacingPreset: profile.pacingPreset,
    hasInactiveCustomPacing: profile.hasInactiveCustomPacing,
    ...(profile.currentVolume ? { currentVolume: profile.currentVolume } : {}),
    items,
  };
}

/**
 * 载荷还原成档案（前端用）：值与来源层级以服务端为准，规则元数据取本地注册表。
 * 载荷缺失或残缺时回到规则默认，不抛错。
 */
export function pacingProfileFromPayload(payload: Partial<PacingProfilePayload> | null | undefined): PacingProfile {
  if (!payload || !Array.isArray(payload.items)) return DEFAULT_PACING_PROFILE;
  const base = resolvePacingProfile({
    bookId: typeof payload.bookId === "string" ? payload.bookId : "",
    bookConfig: {
      ...(typeof payload.chapterWordCount === "number" ? { chapterWordCount: payload.chapterWordCount } : {}),
      ...(typeof payload.targetChapters === "number" ? { targetChapters: payload.targetChapters } : {}),
      ...(typeof payload.writingMethodId === "string" ? { writingMethodId: payload.writingMethodId } : {}),
    },
    ...(payload.currentVolume ? { currentVolume: payload.currentVolume } : {}),
  });
  const values = { ...base.values };
  for (const item of payload.items) {
    const id: string | undefined = item && typeof item.id === "string" ? item.id : undefined;
    if (!id || !isPacingRuleId(id)) continue;
    if (typeof item.value !== "number" || !Number.isFinite(item.value)) continue;
    const rule = base.values[id].rule;
    values[id] = {
      id,
      value: item.value,
      origin: item.origin === "author" || item.origin === "preset" || item.origin === "method" ? item.origin : "default",
      rule,
      ...(item.methodId ? { methodId: item.methodId } : {}),
      ...(item.methodSource ? { methodSource: item.methodSource } : {}),
      ...(isPacingPresetId(item.presetId) ? { presetId: item.presetId } : {}),
    };
  }
  const pacingPreset: PacingPresetSelection = payload.pacingPreset === "custom" || isPacingPresetId(payload.pacingPreset)
    ? payload.pacingPreset
    : base.pacingPreset;
  return { ...base, pacingPreset, hasInactiveCustomPacing: payload.hasInactiveCustomPacing === true, values };
}
