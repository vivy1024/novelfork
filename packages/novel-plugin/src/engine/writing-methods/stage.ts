/**
 * 写作法阶段判定：按本书已有产出判断每一层是否完成，并把节奏锚点换算成章号。
 *
 * 只读、容错：任何仓储或文件读不出都当「该层未完成」，不抛错。
 * 层完成口径：
 * - premise：经纬故事基线（premise）有条目，或一句话核心（logline）已填；
 * - outline：经纬大纲分类里有「卷纲」与逐章章纲之外的条目（总纲）；
 * - volume：卷纲有卷；
 * - chapter-outline：当前章有蓝图缓存，或大纲分类里有当前章的章纲；
 * - foreshadow：伏笔台账有条目；
 * - character：有人物条目。
 *
 * 锚点换算只看本书节奏档案（PacingProfile）：每章字数、全书目标章数、当前卷区间都取自档案，
 * 不另读 book.json；比例锚点有卷纲时按当前卷套用（与 pacingRatioChapter 的 auto 口径一致）。
 */
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { getJingweiCategoryAliases, sqlInPlaceholders } from "../jingwei/category-compat.js";
import { ratioToChapter, wordsToChapters } from "../pacing-profile/convert.js";
import { alignVolumeAnchorRatio } from "./pacing.js";
import type { PacingProfile, PacingVolumeRange } from "../pacing-profile/types.js";
import type {
  WritingMethod,
  WritingMethodLayerTarget,
  WritingMethodPacingAnchor,
  WritingMethodStageInfo,
} from "./types.js";

export interface ResolveWritingMethodStageInput {
  readonly method: WritingMethod;
  readonly bookRoot: string;
  readonly bookId: string;
  readonly storage?: StorageDatabase;
  /** 当前（将要写的）章号；无章节时传 1。 */
  readonly currentChapter: number;
  /** 本书节奏档案：锚点按其中的每章字数、全书目标章数与当前卷换算。 */
  readonly profile: PacingProfile;
  /** 叙述者会话 id：给了只看本会话写章记录里的蓝图；不给时看任一会话（仅用于显示阶段）。 */
  readonly sessionId?: string;
}

/**
 * 锚点换算需要的档案字段（PacingProfile 结构上满足它）。
 * 带上 values 时，卷比例锚点按作者对阶段切分 / 收敛期起点的覆写挪位（见 alignVolumeAnchorRatio）。
 */
export type AnchorContext = Pick<PacingProfile, "targetChapters" | "chapterWordCount">
  & Partial<Pick<PacingProfile, "values">>
  & { readonly currentVolume?: PacingVolumeRange };

type AnchorChapter = WritingMethodStageInfo["anchors"][number];

const VOLUME_ENTRY_TITLE = "卷纲";
const CHAPTER_TITLE_PATTERN = /^第\s*(\d+)\s*章/u;

/**
 * 锚点 → 章号（纯函数）。
 * - 比例：卷锚点落在当前卷区间，全书锚点（或无卷纲时）落在 [1, targetChapters]；
 * - 字数：全书锚点从第 1 章起算，卷锚点从当前卷第一章起算。
 */
export function anchorToChapter(
  anchor: Pick<WritingMethodPacingAnchor, "ratio" | "words" | "scope">,
  context: AnchorContext,
): number {
  const volume = anchor.scope === "volume" ? context.currentVolume : undefined;
  if (typeof anchor.ratio === "number") {
    return ratioToChapter(anchor.ratio, volume ?? { targetChapters: context.targetChapters });
  }
  const chapters = wordsToChapters(anchor.words ?? 0, context.chapterWordCount);
  return volume ? Math.max(1, volume.from) - 1 + chapters : chapters;
}

export function resolveWritingMethodAnchors(method: WritingMethod, context: AnchorContext): AnchorChapter[] {
  return method.pacingAnchors
    .map((anchor) => {
      // 卷比例锚点随作者覆写的阶段切分 / 收敛期起点挪位；全书锚点与字数锚点不受这两条规则约束。
      const aligned = anchor.scope === "volume" && typeof anchor.ratio === "number"
        ? { ...anchor, ratio: alignVolumeAnchorRatio(anchor.ratio, method, context) }
        : anchor;
      return {
        anchorId: anchor.id,
        label: anchor.label,
        chapter: anchorToChapter(aligned, context),
        expectation: anchor.expectation,
        scope: anchor.scope,
      };
    })
    .sort((a, b) => a.chapter - b.chapter);
}

function countEntries(storage: StorageDatabase, bookId: string, category: string, extraWhere = "", params: readonly unknown[] = []): number {
  try {
    const categories = getJingweiCategoryAliases(category);
    const row = storage.sqlite.prepare(`
      SELECT COUNT(*) AS n FROM story_jingwei_entry
      WHERE book_id = ? AND deleted_at IS NULL AND category IN (${sqlInPlaceholders(categories)})${extraWhere}
    `).get(bookId, ...categories, ...params) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

function hasPremise(storage: StorageDatabase, bookId: string): boolean {
  if (countEntries(storage, bookId, "premise") > 0) return true;
  try {
    const row = storage.sqlite.prepare(`SELECT logline FROM jingwei_premise WHERE book_id = ? LIMIT 1`).get(bookId) as { logline?: string } | undefined;
    return typeof row?.logline === "string" && row.logline.trim().length > 0;
  } catch {
    return false;
  }
}

function outlineTitles(storage: StorageDatabase, bookId: string): Array<{ title: string; fields: string }> {
  try {
    const categories = getJingweiCategoryAliases("outline");
    return storage.sqlite.prepare(`
      SELECT title, fields_json AS fields FROM story_jingwei_entry
      WHERE book_id = ? AND deleted_at IS NULL AND category IN (${sqlInPlaceholders(categories)})
    `).all(bookId, ...categories) as Array<{ title: string; fields: string }>;
  } catch {
    return [];
  }
}

function chapterOfOutlineEntry(entry: { title: string; fields: string }): number | undefined {
  const match = CHAPTER_TITLE_PATTERN.exec(entry.title.trim());
  if (match) return Number(match[1]);
  try {
    const fields = JSON.parse(entry.fields || "{}") as Record<string, unknown>;
    const chapter = fields.chapter ?? fields.chapterNumber;
    return typeof chapter === "number" && Number.isInteger(chapter) ? chapter : undefined;
  } catch {
    return undefined;
  }
}

function hasMasterOutline(storage: StorageDatabase, bookId: string): boolean {
  return outlineTitles(storage, bookId).some((entry) => entry.title.trim() !== VOLUME_ENTRY_TITLE && chapterOfOutlineEntry(entry) === undefined);
}

async function hasVolumes(storage: StorageDatabase, bookId: string): Promise<boolean> {
  try {
    const { loadCurrentVolumeContext } = await import("../../handlers/outline-volume.js");
    return loadCurrentVolumeContext(storage, bookId).volumes.length > 0;
  } catch {
    return false;
  }
}

async function hasChapterOutline(input: ResolveWritingMethodStageInput, chapter: number): Promise<boolean> {
  const { storage, bookId, bookRoot } = input;
  try {
    const { hasBlueprintInAnySession, readWritingSessionRecord } = await import("../../handlers/writing-session-record.js");
    if (input.sessionId?.trim()) {
      const verdict = readWritingSessionRecord({ sessionId: input.sessionId, bookId, chapterNumber: chapter, bookRoot });
      if (verdict.ok && verdict.record.sceneSpec && verdict.record.blueprintVersion > 0) return true;
    } else if (hasBlueprintInAnySession({ bookId, chapterNumber: chapter, bookRoot })) {
      return true;
    }
  } catch {
    // 写章记录不可用时只看章纲条目
  }
  if (!storage) return false;
  return outlineTitles(storage, bookId).some((entry) => chapterOfOutlineEntry(entry) === chapter);
}

async function layerTargetDone(
  target: WritingMethodLayerTarget,
  input: ResolveWritingMethodStageInput,
): Promise<boolean> {
  const { storage, bookId } = input;
  if (target === "chapter-outline") return hasChapterOutline(input, input.currentChapter);
  if (!storage) return false;
  switch (target) {
    case "premise":
      return hasPremise(storage, bookId);
    case "outline":
      return hasMasterOutline(storage, bookId);
    case "volume":
      return hasVolumes(storage, bookId);
    case "foreshadow":
      return countEntries(storage, bookId, "foreshadowing") > 0;
    case "character":
      return countEntries(storage, bookId, "characters") > 0;
    default:
      return false;
  }
}

export async function resolveWritingMethodStage(input: ResolveWritingMethodStageInput): Promise<WritingMethodStageInfo> {
  const doneByTarget = new Map<WritingMethodLayerTarget, boolean>();
  const completedLayerIds: string[] = [];
  let currentLayerId: string | undefined;
  for (const layer of input.method.layers) {
    const target = layer.output.target;
    if (!doneByTarget.has(target)) doneByTarget.set(target, await layerTargetDone(target, input));
    if (doneByTarget.get(target)) completedLayerIds.push(layer.id);
    else if (currentLayerId === undefined) currentLayerId = layer.id;
  }
  return {
    methodId: input.method.id,
    ...(currentLayerId !== undefined ? { currentLayerId } : {}),
    completedLayerIds,
    anchors: resolveWritingMethodAnchors(input.method, input.profile),
    chapterQuestions: input.method.chapterQuestions,
  };
}

/** 当前章之后最近的一个锚点（含当前章）；没有时返回 undefined。 */
export function nextWritingMethodAnchor(stage: WritingMethodStageInfo, currentChapter: number): (AnchorChapter & { readonly chaptersAway: number }) | undefined {
  const next = stage.anchors.find((anchor) => anchor.chapter >= currentChapter);
  return next ? { ...next, chaptersAway: next.chapter - currentChapter } : undefined;
}
