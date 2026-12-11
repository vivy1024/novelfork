/**
 * 本书节奏档位：作者（或叙述者经作者确认）只选一个有名字的档位，不调任何数字。
 *
 * 每个档位是一组内置的字数规律覆写，只动「节奏快慢」相关的写作规律（剧情线断档、憋屈上限、局的篇幅、
 * 各级高潮间隔、伏笔留意 / 逾期线、低张力与角色弧停滞），不动比例锚点（归写作法）、读者记忆窗口、
 * 状态陈旧线与工程参数。「标准」不覆写任何规则，等于规则默认（rules.ts）。
 *
 * 取值层级：作者手调数值（pacingOverrides）> 本书节奏档位 > 写作法锚点 > 规则默认。
 * 档位存在 book.json 的 `pacingPreset`；数字只在这里，界面与工具结果只说档位名和一句大白话。
 * 纯数据，无 Node 依赖，前端可直接引用。
 */
import type { PacingRuleId } from "./types.js";

export const PACING_PRESET_IDS = ["brisk", "standard", "slow-burn"] as const;

export type PacingPresetId = (typeof PACING_PRESET_IDS)[number];

/** 当前档位：三个命名档位之一，或旧书留下手调数值时的「自定义（保持原样）」。 */
export type PacingPresetSelection = PacingPresetId | "custom";

export interface PacingPreset {
  readonly id: PacingPresetId;
  /** 给作者看的档位名。 */
  readonly label: string;
  /** 一句大白话说明，不出现任何章数 / 字数阈值。 */
  readonly description: string;
  /** 内置覆写（字数）；未列出的规则沿用写作法锚点或规则默认。 */
  readonly values: Partial<Readonly<Record<PacingRuleId, number>>>;
}

export const DEFAULT_PACING_PRESET_ID: PacingPresetId = "standard";

export const PACING_PRESETS: Readonly<Record<PacingPresetId, PacingPreset>> = {
  brisk: {
    id: "brisk",
    label: "快节奏爽文",
    description: "冲突来得快、爽点给得密，剧情线或伏笔稍一停顿就提醒你推进。适合追更快的爽文。",
    values: {
      localStallWords: 6_000,
      oppressionMaxWords: 6_000,
      arcLengthWords: 9_000,
      climaxSmallWords: 6_000,
      climaxMidWords: 20_000,
      climaxMidLargeWords: 45_000,
      climaxLargeWords: 150_000,
      foreshadowWatchWords: 6_000,
      foreshadowOverdueWords: 20_000,
      lowTensionStreakWords: 6_000,
      arcStallWords: 9_000,
    },
  },
  standard: {
    id: "standard",
    label: "标准",
    description: "大多数网文的常见节奏，起伏和伏笔回收都按常规篇幅来。拿不准就选它。",
    values: {},
  },
  "slow-burn": {
    id: "slow-burn",
    label: "慢热长线",
    description: "铺垫更从容，高潮间隔更长，伏笔可以埋得更久才提醒。适合世界观大、长线布局的作品。",
    values: {
      localStallWords: 18_000,
      oppressionMaxWords: 15_000,
      arcLengthWords: 15_000,
      climaxSmallWords: 15_000,
      climaxMidWords: 45_000,
      climaxMidLargeWords: 90_000,
      climaxLargeWords: 300_000,
      foreshadowWatchWords: 20_000,
      foreshadowOverdueWords: 60_000,
      lowTensionStreakWords: 15_000,
      arcStallWords: 24_000,
    },
  },
};

/** 不展示自定义的阈值。区分生效中与可恢复，避免暗示两套设置同时生效。 */
export const CUSTOM_PACING_PRESET_LABEL = "自定义（保持原样）";
export const CUSTOM_PACING_PRESET_DESCRIPTION = "原有手调设置正在生效。选择其他档位会暂时停用并保留这些设置。";
export const RESTORE_CUSTOM_PACING_DESCRIPTION = "原有手调设置已保留，当前不生效。选回自定义可原样恢复。";

export function isPacingPresetSelection(value: unknown): value is PacingPresetSelection {
  return value === "custom" || isPacingPresetId(value);
}

export function isPacingPresetId(value: unknown): value is PacingPresetId {
  return typeof value === "string" && (PACING_PRESET_IDS as readonly string[]).includes(value);
}

/** book.json 里存的档位；缺省或不认识的值按「标准」。 */
export function readStoredPacingPresetId(bookConfig: Record<string, unknown> | null | undefined): PacingPresetId {
  const stored = bookConfig?.pacingPreset;
  return isPacingPresetId(stored) ? stored : DEFAULT_PACING_PRESET_ID;
}

/** 档位或「自定义」给人看的名字。 */
export function pacingPresetLabel(selection: PacingPresetSelection): string {
  return selection === "custom" ? CUSTOM_PACING_PRESET_LABEL : PACING_PRESETS[selection].label;
}
