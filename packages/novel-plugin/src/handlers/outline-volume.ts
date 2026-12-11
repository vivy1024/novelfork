/**
 * outline.volume — 卷级大纲（volume outline）读写与建议。
 *
 * 结构化真相存经纬 outline 条目的 fields_json.volumes；volume_outline.md 只是作者可读导出物。
 * 不写 lore canon；suggest 只出草案，需 action=set 才落盘。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { getStorageDatabase } from "@vivy1024/novelfork-core";

import { upsertLedgerEntry } from "./jingwei-ledger-store.js";
import {
  checkOverdraft,
  parseEndgameReserve,
  type EndgameReserve,
  type OverdraftReport,
} from "./endgame-reserve.js";
import { DEFAULT_VOLUME_DIRECTORY, volumeDirectoryName } from "../engine/writing-resource/chapter-layout.js";
import { DEFAULT_TARGET_CHAPTERS } from "../engine/pacing-profile/profile.js";
import { loadPacingProfile } from "../engine/pacing-profile/resolve.js";
import type { PacingProfile } from "../engine/pacing-profile/types.js";
import { volumeStageIndex, volumeStageLayout } from "../engine/writing-methods/pacing.js";
import { getJingweiCategoryAliases, sqlInPlaceholders } from "../engine/jingwei/category-compat.js";
import { recordSavedBookCreationEdits, type SavedBookCreationEditResult } from "../engine/book-creation/state.js";
import {
  recallMechanismCardsForPlanning,
  type PlanningMechanismReference,
} from "../engine/writing-layers/mechanism-cards.js";

export type VolumeStatus = "planned" | "active" | "done";
export type MainlineBeatStatus = "planned" | "active" | "done";

export interface VolumeMainlineBeat {
  readonly id: string;
  readonly title: string;
  readonly status: MainlineBeatStatus;
  readonly notes?: string;
}

/** 卷纲在经纬中的条目标题（唯一权威承载）。 */
const VOLUME_ENTRY_TITLE = "卷纲";

/**
 * 卷内四段支点。四段分界不写死比例：按本书节奏档案推出（第一段到阶段摘要切分、第四段从收敛期起点开始，
 * 见 engine/writing-methods/pacing.ts 的 volumeStageLayout），随写作法与作者覆写变化。
 */
export interface VolumeStageCheckpoints {
  /** 第一段末·第一灾难/第一情节点：逼主角做出不可回头的新决定。 */
  readonly setupTurn?: string;
  /** 中点·第二次灾难：旧认知或道德前提代价爆发，主角由被动转主动。 */
  readonly midpointReversal?: string;
  /** 第三段末·唯一一次看似落败/第三灾难：切忌多次重复以免冲击力钝化。 */
  readonly darkNight?: string;
  /** 第四段·终局压力锅对决与价值兑现。 */
  readonly climaxShowdown?: string;
}

export interface VolumeEntry {
  readonly id: string;
  readonly title: string;
  readonly chapterRange: { readonly from: number; readonly to: number };
  readonly goal: string;
  readonly status: VolumeStatus;
  /** 本卷目标章数/字数：用于进度展示，不直接替代 chapterRange 硬门。 */
  readonly targetChapters?: number;
  readonly targetWords?: number;
  /** 本卷主控思想（「价值+原因」完整陈述，作为整卷删改取舍的唯一筛子）。 */
  readonly controllingIdea?: string;
  /** 本卷设计原则与主角「弱点 W × 首要行动 A = 转变 C」对立关系。 */
  readonly designPrinciple?: string;
  /** 本卷冰山对手/四角对立网络与中段递增揭露清单（打破中盘停滞）。 */
  readonly antagonistWeb?: string;
  /** 本卷四段结构支点（布局转折 / 中点翻转 / 看似落败 / 终局对决）。 */
  readonly stageCheckpoints?: VolumeStageCheckpoints;
  /** 本卷必须推进的主线节点；完成状态用于上下文和驾驶舱展示。 */
  readonly mainlineBeats?: readonly VolumeMainlineBeat[];
  readonly notes?: string;
}

export interface VolumeOutline {
  readonly bookId: string;
  readonly volumes: readonly VolumeEntry[];
  readonly updatedAt: string;
  /**
   * 终局储备：全书级的底牌与升级台阶账，不属于任何单卷。
   * 用于回答「牌还剩多少」，防止中盘把宿敌/真相/境界一次打光。
   */
  readonly endgameReserve?: EndgameReserve | null;
}

export type OutlineVolumeAction = "get" | "set" | "suggest";

export interface OutlineVolumeInput {
  readonly bookId: string;
  readonly bookRoot: string;
  readonly action?: string;
  readonly volumes?: readonly unknown[];
  /** suggest 用：目标卷数（默认 3） */
  readonly volumeCount?: number;
  /** suggest 用：全书目标章数（默认读 book.json targetChapters） */
  readonly targetChapters?: number;
  /** set 用：终局储备账（底牌与升级台阶）。不传则保留已有。 */
  readonly endgameReserve?: unknown;
  readonly storage?: StorageDatabase;
  readonly now?: () => Date;
  readonly generateText?: (input: {
    messages: Array<{ role: "system" | "user"; content: string }>;
    temperature?: number;
    maxTokens?: number;
  }) => Promise<{ text: string }>;
}

export interface OutlineVolumeResult {
  readonly ok: boolean;
  readonly bookId: string;
  readonly action: OutlineVolumeAction;
  readonly outline: VolumeOutline | null;
  readonly currentVolume: VolumeEntry | null;
  /** suggest 结果（未落盘） */
  readonly suggestion?: readonly VolumeEntry[];
  readonly writtenFiles: readonly string[];
  readonly summary: string;
  readonly error?: string;
  readonly bookCreationEdit?: SavedBookCreationEditResult;
  /** 透支两问的结果；get/set 都会给，便于写卷纲时立刻看到风险。 */
  readonly overdraft?: OverdraftReport;
  /** 规划期中观机制卡参考（仅供卷纲规划构思，不进正文 style 通道）。 */
  readonly planningMechanisms?: readonly PlanningMechanismReference[];
}

const VOLUME_JSON = "volume_outline.json";
const VOLUME_MD = "volume_outline.md";

function trimText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseAction(value: unknown): OutlineVolumeAction {
  const action = trimText(value).toLowerCase();
  return action === "set" || action === "suggest" ? action : "get";
}

function parseStatus(value: unknown): VolumeStatus {
  const status = trimText(value).toLowerCase();
  return status === "active" || status === "done" ? status : "planned";
}

function positiveInt(value: unknown, fallback: number): number {
  const num = Math.trunc(Number(value));
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

function optionalPositiveInt(value: unknown): number | undefined {
  const num = Math.trunc(Number(value));
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

function parseMainlineBeatStatus(value: unknown): MainlineBeatStatus {
  const status = trimText(value).toLowerCase();
  return status === "active" || status === "done" ? status : "planned";
}

function normalizeMainlineBeats(value: unknown): VolumeMainlineBeat[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    if (!item || typeof item !== "object") return [];
    const record = item as Record<string, unknown>;
    const title = trimText(record.title ?? record.name);
    if (!title) return [];
    return [{
      id: trimText(record.id) || `beat-${index + 1}`,
      title,
      status: parseMainlineBeatStatus(record.status),
      ...(trimText(record.notes) ? { notes: trimText(record.notes) } : {}),
    }];
  });
}

function normalizeStageCheckpoints(value: unknown): VolumeStageCheckpoints | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const rec = value as Record<string, unknown>;
  const setupTurn = trimText(rec.setupTurn);
  const midpointReversal = trimText(rec.midpointReversal);
  const darkNight = trimText(rec.darkNight);
  const climaxShowdown = trimText(rec.climaxShowdown);
  if (!setupTurn && !midpointReversal && !darkNight && !climaxShowdown) return undefined;
  return {
    ...(setupTurn ? { setupTurn } : {}),
    ...(midpointReversal ? { midpointReversal } : {}),
    ...(darkNight ? { darkNight } : {}),
    ...(climaxShowdown ? { climaxShowdown } : {}),
  };
}

/** 归一化外部传入的 volumes；非法条目被丢弃。 */
export function normalizeVolumes(input: readonly unknown[] | undefined): VolumeEntry[] {
  if (!Array.isArray(input)) return [];
  const out: VolumeEntry[] = [];
  for (const [index, item] of input.entries()) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const title = trimText(record.title);
    if (!title) continue;
    const range = (record.chapterRange ?? {}) as Record<string, unknown>;
    const from = positiveInt(range.from ?? record.startChapter, 1);
    const toRaw = positiveInt(range.to ?? record.endChapter, from);
    const targetChapters = optionalPositiveInt(record.targetChapters);
    const targetWords = optionalPositiveInt(record.targetWords);
    const controllingIdea = trimText(record.controllingIdea);
    const designPrinciple = trimText(record.designPrinciple);
    const antagonistWeb = trimText(record.antagonistWeb);
    const stageCheckpoints = normalizeStageCheckpoints(record.stageCheckpoints);
    const mainlineBeats = normalizeMainlineBeats(record.mainlineBeats);
    out.push({
      id: trimText(record.id) || `vol-${index + 1}`,
      title,
      chapterRange: { from, to: Math.max(from, toRaw) },
      goal: trimText(record.goal),
      status: parseStatus(record.status),
      ...(targetChapters ? { targetChapters } : {}),
      ...(targetWords ? { targetWords } : {}),
      ...(controllingIdea ? { controllingIdea } : {}),
      ...(designPrinciple ? { designPrinciple } : {}),
      ...(antagonistWeb ? { antagonistWeb } : {}),
      ...(stageCheckpoints ? { stageCheckpoints } : {}),
      ...(mainlineBeats.length > 0 ? { mainlineBeats } : {}),
      ...(trimText(record.notes) ? { notes: trimText(record.notes) } : {}),
    });
  }
  return out.sort((left, right) => left.chapterRange.from - right.chapterRange.from);
}

/** 当前卷：优先 status=active；否则按最新已写章号落点；再否则第一卷。 */
export function pickCurrentVolume(
  volumes: readonly VolumeEntry[],
  latestChapter?: number,
): VolumeEntry | null {
  if (volumes.length === 0) return null;
  const active = volumes.find((volume) => volume.status === "active");
  if (active) return active;
  if (typeof latestChapter === "number" && latestChapter > 0) {
    const hit = volumes.find(
      (volume) => latestChapter >= volume.chapterRange.from && latestChapter <= volume.chapterRange.to,
    );
    if (hit) return hit;
  }
  return volumes[0] ?? null;
}

/**
 * 当前卷上下文。写作链路读取卷纲的唯一入口：
 * 此前 write-preflight 与 pipeline.write 各自实现一遍「当前卷」推导，
 * 结果卷目标只进了 preflight 结果、没进生成上下文。
 */
export interface CurrentVolumeContext {
  readonly volumes: readonly VolumeEntry[];
  readonly current: VolumeEntry | null;
  /** 当前卷在 volumes 中的序号（1 基）。无卷纲时为 0。 */
  readonly index: number;
  /** 目标章号是否落在当前卷区间内。无卷纲时为 null，表示不作判定。 */
  readonly inRange: boolean | null;
}

export function loadCurrentVolumeContext(
  storage: StorageDatabase,
  bookId: string,
  chapterNumber?: number,
): CurrentVolumeContext {
  const outline = readOutlineFromLedger(storage, bookId);
  const volumes = outline?.volumes ?? [];
  if (volumes.length === 0) {
    return { volumes: [], current: null, index: 0, inRange: null };
  }
  const current = pickCurrentVolume(volumes, chapterNumber);
  if (!current) return { volumes, current: null, index: 0, inRange: null };
  const inRange = typeof chapterNumber === "number" && chapterNumber > 0
    ? chapterNumber >= current.chapterRange.from && chapterNumber <= current.chapterRange.to
    : null;
  return {
    volumes,
    current,
    index: volumes.findIndex((volume) => volume.id === current.id) + 1,
    inRange,
  };
}

const VOLUME_STAGE_LABELS = [
  "第一段·布局（建前提与利害，逼向第一灾难）",
  "第二段·反应（置身危机按旧认知试错，逼向中点翻转）",
  "第三段·进攻（切换策略主动反击，借递增揭露提速至唯一一次看似落败）",
  "第四段·解决（压力锅终局对决与主控价值兑现）",
] as const;

/**
 * 渲染「本卷目标」这一层写作上下文。全书意图与近 1-3 章焦点之间原本是空的，
 * 卷目标缺位正是长篇章节与卷主线脱节的直接原因。
 * 四段分界按本书节奏档案（profile）推出；不传时按规则默认。
 */
export function renderCurrentVolumeFocus(
  context: CurrentVolumeContext,
  chapterNumber?: number,
  profile?: PacingProfile,
): string {
  const volume = context.current;
  if (!volume) return "";
  const { from, to } = volume.chapterRange;
  const total = Math.max(0, to - from + 1);
  const lines = [
    `第 ${context.index} 卷《${volume.title}》（第 ${from}-${to} 章，共 ${total} 章，状态 ${volume.status}）`,
    volume.targetChapters ? `本卷目标章数：${volume.targetChapters}` : "",
    volume.targetWords ? `本卷目标字数：${volume.targetWords}` : "",
    volume.goal ? `本卷剧情目标：${volume.goal}` : "本卷剧情目标：未填写（卷纲缺目标，无法据此约束本章走向）",
    volume.controllingIdea ? `本卷主控思想（价值+原因）：${volume.controllingIdea}` : "",
    volume.designPrinciple ? `本卷设计原则（W×A=C）：${volume.designPrinciple}` : "",
    volume.antagonistWeb ? `对手网络与递增揭露：${volume.antagonistWeb}` : "",
    volume.mainlineBeats?.length
      ? `本卷主线节点：${volume.mainlineBeats.map((beat) => `${beat.status === "done" ? "✓" : beat.status === "active" ? "→" : "○"}${beat.title}`).join("；")}`
      : "本卷主线节点：未结构化填写（可在 outline.volume 中补充 mainlineBeats）",
  ].filter(Boolean);
  if (typeof chapterNumber === "number" && chapterNumber > 0 && total > 0) {
    const offset = chapterNumber - from + 1;
    if (offset >= 1 && offset <= total) {
      const ratio = offset / total;
      const layout = volumeStageLayout(profile);
      const stage = volumeStageIndex(ratio, layout);
      lines.push(`本章位置：本卷第 ${offset}/${total} 章（约 ${Math.round(ratio * 100)}%，处于「${VOLUME_STAGE_LABELS[stage - 1]}」），剩余 ${total - offset} 章收束本卷目标。`);
      lines.push(`四段分界（本书节奏档案）：${layout.basis}。`);
      if (volume.stageCheckpoints) {
        const cp = volume.stageCheckpoints;
        const activeCp = stage === 1
          ? cp.setupTurn && `本段支点（第一灾难）：${cp.setupTurn}`
          : stage === 2
            ? cp.midpointReversal && `本段支点（中点翻转）：${cp.midpointReversal}`
            : stage === 3
              ? cp.darkNight && `本段支点（看似落败）：${cp.darkNight}`
              : cp.climaxShowdown && `本段支点（终局对决）：${cp.climaxShowdown}`;
        if (activeCp) lines.push(activeCp);
      }
    }
  }
  if (context.inRange === false) {
    lines.push(`注意：第 ${chapterNumber} 章不在本卷区间内，卷纲与实际进度已脱节。`);
  }
  if (volume.notes) lines.push(`卷备注：${volume.notes}`);
  return lines.join("\n");
}

/**
 * 检查卷区间是否连续无重叠。volumes 已按 from 升序（normalizeVolumes 保证）。
 * 返回三段式说明；无问题返回 null。
 */
export function findVolumeRangeIssue(volumes: readonly VolumeEntry[]): string | null {
  for (let index = 1; index < volumes.length; index += 1) {
    const previous = volumes[index - 1];
    const current = volumes[index];
    if (!previous || !current) continue;
    if (current.chapterRange.from <= previous.chapterRange.to) {
      return [
        `发生了什么：《${previous.title}》（第 ${previous.chapterRange.from}-${previous.chapterRange.to} 章）与《${current.title}》（第 ${current.chapterRange.from}-${current.chapterRange.to} 章）的章号区间重叠。`,
        "为什么要看：重叠区间里的章会同时属于两卷，当前卷的推导结果取决于遍历顺序，写作时可能带着另一卷的目标走，卷末收束对不上。",
        `建议怎么做：把《${current.title}》的起始章改为 ${previous.chapterRange.to + 1}，或收窄《${previous.title}》的结束章。`,
      ].join("\n");
    }
    if (current.chapterRange.from > previous.chapterRange.to + 1) {
      const gapFrom = previous.chapterRange.to + 1;
      const gapTo = current.chapterRange.from - 1;
      return [
        `发生了什么：第 ${gapFrom}-${gapTo} 章不属于任何卷（《${previous.title}》与《${current.title}》之间有空洞）。`,
        "为什么要看：落在空洞里的章不受任何卷目标约束，写出来无法归属任何主线；写到那里时会被 volume-range-violation 直接拦下。",
        `建议怎么做：把《${previous.title}》的结束章延到 ${gapTo}，或把《${current.title}》的起始章提前到 ${gapFrom}，也可以在中间补一卷。`,
      ].join("\n");
    }
  }
  return null;
}

export function renderVolumeMarkdown(outline: VolumeOutline): string {
  const lines = ["# 卷纲", ""];
  for (const volume of outline.volumes) {
    const flag = volume.status === "active" ? "（当前）" : volume.status === "done" ? "（已完成）" : "";
    lines.push(`## ${volume.title}${flag}`);
    lines.push(`- 章节范围：第 ${volume.chapterRange.from}-${volume.chapterRange.to} 章`);
    if (volume.targetChapters) lines.push(`- 目标章数：${volume.targetChapters}`);
    if (volume.targetWords) lines.push(`- 目标字数：${volume.targetWords}`);
    if (volume.goal) lines.push(`- 本卷目标：${volume.goal}`);
    if (volume.controllingIdea) lines.push(`- 主控思想（价值+原因）：${volume.controllingIdea}`);
    if (volume.designPrinciple) lines.push(`- 设计原则（W×A=C）：${volume.designPrinciple}`);
    if (volume.antagonistWeb) lines.push(`- 对手网络与递增揭露：${volume.antagonistWeb}`);
    if (volume.stageCheckpoints) {
      const cp = volume.stageCheckpoints;
      // 导出物只记支点内容，不写比例：比例随写作法与作者覆写变化，写进导出物会过期（写作时按节奏档案换算）。
      const parts = [
        cp.setupTurn ? `布局转折：${cp.setupTurn}` : "",
        cp.midpointReversal ? `中点翻转：${cp.midpointReversal}` : "",
        cp.darkNight ? `看似落败：${cp.darkNight}` : "",
        cp.climaxShowdown ? `终局对决：${cp.climaxShowdown}` : "",
      ].filter(Boolean);
      if (parts.length > 0) {
        lines.push("- 四段支点：");
        for (const p of parts) lines.push(`  - ${p}`);
      }
    }
    if (volume.mainlineBeats?.length) {
      lines.push("- 主线节点：");
      for (const beat of volume.mainlineBeats) {
        const status = beat.status === "done" ? "已完成" : beat.status === "active" ? "进行中" : "待推进";
        lines.push(`  - [${status}] ${beat.title}${beat.notes ? `：${beat.notes}` : ""}`);
      }
    }
    if (volume.notes) lines.push(`- 备注：${volume.notes}`);
    lines.push("");
  }
  lines.push(`<!-- updatedAt: ${outline.updatedAt} -->`);
  return `${lines.join("\n").trimEnd()}\n`;
}

export interface VolumeOutlineCandidate {
  readonly id: string;
  readonly status: string;
  readonly updatedAt: number;
  readonly fields: Record<string, unknown>;
}

export interface VolumeOutlineSelection {
  readonly entry: VolumeOutlineCandidate | null;
  /** 参与比较的「卷纲」条目数（未删除）；>1 说明有重复，作者应合并。 */
  readonly candidates: number;
  readonly rule: string;
}

export const VOLUME_OUTLINE_SELECTION_RULE =
  "只认标题为「卷纲」且未删除的经纬 outline 条目；跳过没有有效卷的；已确认优先于待确认，同状态取最近更新，再按条目 id 升序。";

/**
 * 从多条「卷纲」条目里选出权威的一条（纯函数，便于测试）。
 * 历史库里同一本书会有多条「卷纲」（重复导入、机器草稿与作者确认版并存）；
 * 此前按查询返回顺序取第一条，结果取决于库里的行序。规则见 VOLUME_OUTLINE_SELECTION_RULE。
 */
export function selectAuthoritativeVolumeOutline(candidates: readonly VolumeOutlineCandidate[]): VolumeOutlineSelection {
  const usable = candidates.filter((entry) => normalizeVolumes(entry.fields.volumes as readonly unknown[] | undefined).length > 0);
  const sorted = [...usable].sort((left, right) => {
    const confirmed = Number(right.status === "confirmed") - Number(left.status === "confirmed");
    if (confirmed !== 0) return confirmed;
    if (right.updatedAt !== left.updatedAt) return right.updatedAt - left.updatedAt;
    return left.id.localeCompare(right.id);
  });
  return { entry: sorted[0] ?? null, candidates: candidates.length, rule: VOLUME_OUTLINE_SELECTION_RULE };
}

function parseJsonObject(raw: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** 读本书全部未删除的「卷纲」条目（按标题；entry_key 两种历史写法也算）。 */
function listVolumeOutlineCandidates(storage: StorageDatabase, bookId: string): VolumeOutlineCandidate[] {
  try {
    const columns = new Set((storage.sqlite.prepare(`PRAGMA table_info("story_jingwei_entry")`).all() as Array<{ name: string }>).map((row) => row.name));
    const keyClause = columns.has("entry_key") ? ` OR entry_key IN ('outline:${VOLUME_ENTRY_TITLE}', 'outline/${VOLUME_ENTRY_TITLE}')` : "";
    const categories = getJingweiCategoryAliases("outline");
    const rows = storage.sqlite.prepare(`
      SELECT id, status, updated_at AS updatedAt, fields_json AS fieldsJson
      FROM story_jingwei_entry
      WHERE book_id = ? AND deleted_at IS NULL AND category IN (${sqlInPlaceholders(categories)})
        AND (title = ?${keyClause})
    `).all(bookId, ...categories, VOLUME_ENTRY_TITLE) as Array<{ id: string; status: string | null; updatedAt: number | null; fieldsJson: string | null }>;
    return rows.map((row) => ({
      id: row.id,
      status: row.status ?? "confirmed",
      updatedAt: row.updatedAt ?? 0,
      fields: parseJsonObject(row.fieldsJson),
    }));
  } catch {
    return [];
  }
}

/** 本书权威卷纲条目的选择结果（含重复条目数），供诊断展示。 */
export function selectVolumeOutlineEntry(storage: StorageDatabase, bookId: string): VolumeOutlineSelection {
  return selectAuthoritativeVolumeOutline(listVolumeOutlineCandidates(storage, bookId));
}

/** 章纲依赖卷纲结构与节拍内容，不依赖 ID、完成进度、时间戳或 Markdown 导出。 */
export function bookCreationVolumeContent(fields: { readonly volumes?: unknown; readonly endgameReserve?: unknown } | null | undefined) {
  const volumes = normalizeVolumes(Array.isArray(fields?.volumes) ? fields.volumes : undefined);
  if (volumes.length === 0) return null;
  return {
    volumes: volumes.map(({ id: _id, status: _status, mainlineBeats, ...volume }) => ({
      ...volume,
      mainlineBeats: (mainlineBeats ?? []).map(({ id: _beatId, status: _beatStatus, ...beat }) => beat),
    })),
    endgameReserve: parseEndgameReserve(fields?.endgameReserve),
  };
}

/** 从经纬账本读卷纲（权威源）；有多条「卷纲」时按 selectAuthoritativeVolumeOutline 的规则确定取哪条。 */
function readOutlineFromLedger(
  storage: StorageDatabase,
  bookId: string,
): VolumeOutline | null {
  const entry = selectVolumeOutlineEntry(storage, bookId).entry;
  if (!entry) return null;
  const volumes = normalizeVolumes(entry.fields.volumes as readonly unknown[] | undefined);
  if (volumes.length === 0) return null;
  return {
    bookId,
    volumes,
    updatedAt: new Date(entry.updatedAt || Date.now()).toISOString(),
    endgameReserve: parseEndgameReserve(entry.fields.endgameReserve),
  };
}

/**
 * 根据经纬 outline 的 chapterRange 解析章节所在的真实卷目录。
 * 没有卷纲时使用卷01；区间空洞与末尾越界使用下一个确定的卷序号，
 * 具体的越界写作拦截仍由写前硬门负责。
 */
export function resolveChapterVolumeDirectory(
  storage: StorageDatabase,
  bookId: string,
  chapterNumber: number,
): string {
  const outline = readOutlineFromLedger(storage, bookId);
  if (!outline || outline.volumes.length === 0) return DEFAULT_VOLUME_DIRECTORY;

  const hit = outline.volumes.findIndex((volume) => (
    chapterNumber >= volume.chapterRange.from && chapterNumber <= volume.chapterRange.to
  ));
  if (hit >= 0) return volumeDirectoryName(hit + 1);

  const next = outline.volumes.findIndex((volume) => chapterNumber < volume.chapterRange.from);
  return volumeDirectoryName(next >= 0 ? next + 1 : outline.volumes.length + 1);
}

/**
 * 一次性迁移：把历史 story/volume_outline.json 读进经纬账本。
 * 迁移后 JSON 文件保留为备份，但不再作为读取来源。
 */
async function migrateLegacyVolumeJson(
  storage: StorageDatabase,
  bookId: string,
  bookRoot: string,
  now: () => Date,
): Promise<VolumeOutline | null> {
  try {
    const raw = await readFile(join(bookRoot, "story", VOLUME_JSON), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const volumes = normalizeVolumes(parsed.volumes as readonly unknown[] | undefined);
    if (volumes.length === 0) return null;
    const outline: VolumeOutline = {
      bookId,
      volumes,
      updatedAt: trimText(parsed.updatedAt) || now().toISOString(),
    };
    upsertLedgerEntry(storage, {
      bookId,
      category: "outline",
      title: VOLUME_ENTRY_TITLE,
      contentMd: renderVolumeMarkdown(outline),
      fields: { volumes, migratedFrom: `story/${VOLUME_JSON}` },
      status: "confirmed",
      now,
    });
    return outline;
  } catch {
    return null;
  }
}

/** 读卷纲：经纬优先；仅当经纬为空时尝试从历史 JSON 迁移一次。 */
async function readOutline(
  storage: StorageDatabase,
  bookId: string,
  bookRoot: string,
  now: () => Date,
): Promise<VolumeOutline | null> {
  return readOutlineFromLedger(storage, bookId)
    ?? await migrateLegacyVolumeJson(storage, bookId, bookRoot, now);
}

async function readLatestChapter(bookRoot: string): Promise<number | undefined> {
  try {
    const raw = await readFile(join(bookRoot, "chapters", "index.json"), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    const numbers = Array.isArray(parsed)
      ? parsed.map((entry) => Number((entry as { number?: unknown }).number)).filter((n) => Number.isFinite(n) && n > 0)
      : [];
    return numbers.length > 0 ? Math.max(...numbers) : undefined;
  } catch {
    return undefined;
  }
}

async function readTargetChapters(bookRoot: string): Promise<number> {
  try {
    const raw = await readFile(join(bookRoot, "book.json"), "utf8");
    const parsed = JSON.parse(raw) as { targetChapters?: unknown };
    return positiveInt(parsed.targetChapters, DEFAULT_TARGET_CHAPTERS);
  } catch {
    return DEFAULT_TARGET_CHAPTERS;
  }
}

/** 规则建议：把目标章数均分成 N 卷；有正文时把当前所在卷标 active。 */
export function buildRuleVolumeSuggestion(input: {
  readonly targetChapters: number;
  readonly volumeCount: number;
  readonly latestChapter?: number;
}): VolumeEntry[] {
  const volumeCount = Math.min(Math.max(1, input.volumeCount), 12);
  const target = Math.max(volumeCount, input.targetChapters);
  const perVolume = Math.ceil(target / volumeCount);
  const volumes: VolumeEntry[] = [];
  for (let index = 0; index < volumeCount; index += 1) {
    const from = index * perVolume + 1;
    const to = index === volumeCount - 1 ? target : Math.min(target, (index + 1) * perVolume);
    const inRange = typeof input.latestChapter === "number"
      && input.latestChapter >= from
      && input.latestChapter <= to;
    volumes.push({
      id: `vol-${index + 1}`,
      title: `第${index + 1}卷`,
      chapterRange: { from, to },
      goal: "",
      status: inRange ? "active" : (typeof input.latestChapter === "number" && input.latestChapter > to ? "done" : "planned"),
    });
  }
  return volumes;
}

function parseJsonArray(text: string): unknown[] {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  const candidate = (fenced ?? text).match(/\[[\s\S]*\]/u)?.[0];
  if (!candidate) return [];
  try {
    const parsed = JSON.parse(candidate) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function handleOutlineVolume(input: OutlineVolumeInput): Promise<OutlineVolumeResult> {
  const bookId = trimText(input.bookId);
  const action = parseAction(input.action);
  const base = { bookId, action, outline: null, currentVolume: null, writtenFiles: [] as string[] };

  if (!bookId) return { ...base, ok: false, summary: "缺少 bookId。", error: "missing-book-id" };
  if (!trimText(input.bookRoot)) {
    return { ...base, ok: false, summary: "缺少可信 bookRoot。", error: "missing-book-root" };
  }

  const bookRoot = input.bookRoot;
  const now = input.now ?? (() => new Date());
  const storage = input.storage ?? getStorageDatabase();
  const latestChapter = await readLatestChapter(bookRoot);
  const existing = await readOutline(storage, bookId, bookRoot, now);

  if (action === "get") {
    const currentVolume = existing ? pickCurrentVolume(existing.volumes, latestChapter) : null;
    const overdraft = checkOverdraft(
      existing?.endgameReserve ?? null,
      volumeIndexOf(existing?.volumes ?? [], currentVolume),
    );
    return {
      ok: true,
      bookId,
      action,
      outline: existing,
      currentVolume,
      writtenFiles: [],
      overdraft,
      summary: existing
        ? `共 ${existing.volumes.length} 卷；当前卷「${currentVolume?.title ?? "未确定"}」（权威源：经纬 outline）。${overdraft.summary}`
        : "尚未设置卷纲；可用 action=suggest 生成草案后 action=set 写入经纬。",
    };
  }

  if (action === "suggest") {
    const targetChapters = positiveInt(input.targetChapters, await readTargetChapters(bookRoot));
    const volumeCount = positiveInt(input.volumeCount, 3);
    let suggestion = buildRuleVolumeSuggestion({ targetChapters, volumeCount, latestChapter });
    const queryText = existing?.volumes.map((v) => `${v.title} ${v.goal}`).join(" ") ?? "";
    const planningMechanisms = await recallMechanismCardsForPlanning(bookRoot, queryText, 4).catch(() => []);

    if (input.generateText) {
      // 四段支点位置按本书写作法与节奏档案换算；读不出档案时按规则默认。
      const profile = await loadPacingProfile({
        bookId,
        bookRoot,
        storage,
        ...(latestChapter !== undefined ? { currentChapter: latestChapter } : {}),
      }).catch(() => undefined);
      const layout = volumeStageLayout(profile);
      const pct = (ratio: number) => `${Math.round(ratio * 100)}%`;
      try {
        const generated = await input.generateText({
          messages: [
            {
              role: "system",
              content:
                `你按给定章数与卷数规划卷纲。只输出 JSON 数组，每项 {id,title,chapterRange:{from,to},goal,controllingIdea,designPrinciple,antagonistWeb,stageCheckpoints:{setupTurn,midpointReversal,darkNight,climaxShowdown},status}。goal 写本卷要达成的剧情结果，controllingIdea 用「价值+原因」概括，stageCheckpoints 按本书写作法落四段支点（约 ${pct(layout.setupEnd)} 第一灾难/约 ${pct(layout.midpoint)} 中点翻转/约 ${pct(layout.convergence)} 唯一一次看似落败/终局压力锅对决，比例按各卷章号区间换算），禁止写作理论说教。`,
            },
            {
              role: "user",
              content: [
                `全书目标章数：${targetChapters}`,
                `期望卷数：${volumeCount}`,
                latestChapter ? `已写到第 ${latestChapter} 章` : "尚无正文",
                existing ? `已有卷纲：${JSON.stringify(existing.volumes)}` : "无既有卷纲",
                ...(planningMechanisms.length > 0
                  ? [`可迁移中观机制参考（仅借冲突/兑现骨架，禁止照搬外书设定）：${JSON.stringify(planningMechanisms.map((m) => ({ name: m.name, triggerAndPayoff: m.triggerAndPayoff })))}`]
                  : []),
                `规则草案（可修正）：${JSON.stringify(suggestion)}`,
              ].join("\n"),
            },
          ],
          temperature: 0.3,
          maxTokens: 1600,
        });
        const parsed = normalizeVolumes(parseJsonArray(generated.text));
        if (parsed.length > 0) suggestion = parsed;
      } catch {
        // 保留规则草案
      }
    }

    return {
      ok: true,
      bookId,
      action,
      outline: existing,
      currentVolume: existing ? pickCurrentVolume(existing.volumes, latestChapter) : null,
      suggestion,
      ...(planningMechanisms.length > 0 ? { planningMechanisms } : {}),
      writtenFiles: [],
      summary: `已生成 ${suggestion.length} 卷草案（未落盘）；确认后用 action=set 提交 volumes。`,
    };
  }

  // action === "set"
  const volumes = normalizeVolumes(input.volumes);
  if (volumes.length === 0) {
    return { ...base, ok: false, summary: "action=set 需要至少 1 个有效 volume（含 title）。", error: "invalid-volumes" };
  }

  // 区间连续性是卷纲能当约束用的前提：重叠会让同一章同时属于两卷（当前卷推导
  // 结果取决于遍历顺序），空洞会让洞里的章不受任何卷目标约束，两者都会让
  // pipeline.write 的 volume-range-violation 拦在错误的位置上。
  const rangeIssue = findVolumeRangeIssue(volumes);
  if (rangeIssue) {
    return { ...base, ok: false, summary: rangeIssue, error: "volume-range-invalid" };
  }

  const updatedAt = now().toISOString();
  // 旧 JSON 迁移可能等过 I/O；紧邻本次写入重新读取权威内容，避免把并发保存当成这次的修改。
  const beforeSave = readOutlineFromLedger(storage, bookId);
  // 显式传入的储备优先；未传时保留已有的，避免每次 set 卷纲把储备账清掉。
  const endgameReserve = parseEndgameReserve(input.endgameReserve) ?? beforeSave?.endgameReserve ?? null;
  const outline: VolumeOutline = { bookId, volumes, updatedAt, endgameReserve };

  // 权威写入：经纬 outline 账本条目。
  upsertLedgerEntry(storage, {
    bookId,
    category: "outline",
    title: VOLUME_ENTRY_TITLE,
    contentMd: renderVolumeMarkdown(outline),
    fields: { volumes, ...(endgameReserve ? { endgameReserve } : {}) },
    status: "confirmed",
    now,
  });
  const afterSave = readOutlineFromLedger(storage, bookId);
  const edits = !isDeepStrictEqual(bookCreationVolumeContent(beforeSave), bookCreationVolumeContent(afterSave))
    ? [{ step: "volume-beats", note: "已更新经纬中的卷纲结构或节拍" } as const]
    : [];
  const bookCreationEdit = await recordSavedBookCreationEdits(bookId, () => bookRoot, edits);

  // 导出物：作者可读 md（不再作为读取来源；不写 JSON）。
  const writtenFiles = ["jingwei:outline/卷纲"];
  try {
    const storyDir = join(bookRoot, "story");
    await mkdir(storyDir, { recursive: true });
    await writeFile(join(storyDir, VOLUME_MD), renderVolumeMarkdown(outline), "utf8");
    writtenFiles.push(`story/${VOLUME_MD}（导出）`);
  } catch {
    // 导出失败不影响权威写入
  }

  const currentVolume = pickCurrentVolume(volumes, latestChapter);
  const overdraft = checkOverdraft(endgameReserve, volumeIndexOf(volumes, currentVolume));
  return {
    ok: true,
    bookId,
    action,
    outline,
    currentVolume,
    writtenFiles,
    overdraft,
    ...(bookCreationEdit ? { bookCreationEdit } : {}),
    summary: `已保存 ${volumes.length} 卷卷纲到经纬 outline；当前卷「${currentVolume?.title ?? "未确定"}」。${overdraft.summary}${bookCreationEdit?.ok === false ? bookCreationEdit.explanation : ""}`,
  };
}

/** 当前卷在卷序列中的序号（1 起）；找不到时按第 1 卷处理。 */
function volumeIndexOf(
  volumes: readonly VolumeEntry[],
  current: VolumeEntry | null,
): number {
  if (!current) return 1;
  const index = volumes.findIndex((item) => item.id === current.id);
  return index >= 0 ? index + 1 : 1;
}
