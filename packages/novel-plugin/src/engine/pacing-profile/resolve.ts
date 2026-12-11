/**
 * 节奏档案解析：作者覆写 > 本书节奏档位 > 写作法锚点 > 规则默认。
 * 伏笔约定回收章、当前卷章号区间这类「对象自身数据」由各判定处直接使用，优先于档案里的通用阈值。
 */
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { readBookConfigFile } from "../book-config/book-config-lock.js";
import { resolvePacingProfile } from "./profile.js";
import type { PacingMethodOverride, PacingProfile, PacingVolumeRange } from "./types.js";

export {
  DEFAULT_PACING_PROFILE,
  DEFAULT_TARGET_CHAPTERS,
  pacingChapters,
  pacingRatioChapter,
  pacingValue,
  resolvePacingProfile,
} from "./profile.js";
export { ratioToChapter, wordsToChapters } from "./convert.js";

/** 当前章所在卷的章号区间（读卷纲账本）；没有卷纲或读取失败返回 undefined。 */
async function readCurrentVolume(
  storage: StorageDatabase | undefined,
  bookId: string,
  currentChapter: number | undefined,
): Promise<PacingVolumeRange | undefined> {
  if (!storage) return undefined;
  try {
    const { loadCurrentVolumeContext } = await import("../../handlers/outline-volume.js");
    const context = loadCurrentVolumeContext(storage, bookId, currentChapter);
    const range = context.current?.chapterRange;
    if (!range || !Number.isInteger(range.from) || !Number.isInteger(range.to) || range.to < range.from) return undefined;
    return { from: range.from, to: range.to };
  } catch {
    return undefined;
  }
}

/** 读取写作法锚点覆写；写作法模块缺失或出错时返回 undefined，不阻断节奏档案。 */
async function readMethodOverride(bookRoot: string, methodId: string): Promise<PacingMethodOverride | undefined> {
  try {
    const mod = (await import("../writing-methods/index.js")) as {
      getWritingMethodPacingOverride?: (bookRoot: string, methodId?: string) => Promise<PacingMethodOverride | undefined> | PacingMethodOverride | undefined;
    };
    if (typeof mod.getWritingMethodPacingOverride !== "function") return undefined;
    return (await mod.getWritingMethodPacingOverride(bookRoot, methodId)) ?? undefined;
  } catch {
    return undefined;
  }
}

export interface LoadPacingProfileInput {
  readonly bookId: string;
  readonly bookRoot: string;
  readonly currentChapter?: number;
  readonly storage?: StorageDatabase;
  /** 测试注入：跳过 book.json 读取。 */
  readonly bookConfig?: Record<string, unknown> | null;
  /** 测试注入：直接给写作法覆写。 */
  readonly method?: PacingMethodOverride;
}

/** 读 book.json + 当前卷 + 写作法锚点，解析出本书节奏档案。book.json 读不出时按默认值。 */
export async function loadPacingProfile(input: LoadPacingProfileInput): Promise<PacingProfile> {
  let bookConfig: Record<string, unknown> | null = input.bookConfig ?? null;
  if (input.bookConfig === undefined) {
    try {
      bookConfig = await readBookConfigFile(input.bookRoot);
    } catch {
      bookConfig = null;
    }
  }
  const draft = resolvePacingProfile({ bookId: input.bookId, bookConfig });
  const [currentVolume, method] = await Promise.all([
    readCurrentVolume(input.storage, input.bookId, input.currentChapter),
    input.method !== undefined ? Promise.resolve(input.method) : readMethodOverride(input.bookRoot, draft.writingMethodId),
  ]);
  return resolvePacingProfile({
    bookId: input.bookId,
    bookConfig,
    ...(currentVolume ? { currentVolume } : {}),
    ...(method ? { method } : {}),
  });
}
