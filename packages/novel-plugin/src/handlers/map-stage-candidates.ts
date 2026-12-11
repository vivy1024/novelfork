/**
 * 拆书式「换地图候选」引擎（返工计划 §7 + §11）。
 *
 * 两路候选来源：
 * 1. 规则初筛（确定性、零 LLM 成本）：扫描已写章节、角色位置流水、力量体系大境界、
 *    活跃势力集合与卷边界，按 5 类信号打分，严格遵守「拿不准不合并」；
 * 2. 卷纲推导（针对尚未写到的远期章节）：扫描经纬 `outline` 卷纲的标题、起止章、目标与关键节点，
 *    识别与现有舞台不同的新舞台词与空间量级词，给出推荐图种（绑定 `ALLOWED_KINDS_BY_SCALE`），
 *    并显式注明「依据卷纲推导，非正文证据」；
 * 3. 否决记忆过滤：接入 `author-rejections.ts` 的 `stage-shift-candidate` 种类，
 *    作者或系统标记为「不是换图」的候选不会再重复产出。
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import {
  loadRejectedKeys,
  normalizeRejectionKey,
  stageShiftCandidateRejectionKey,
} from "../engine/narrative-memory/author-rejections.js";
import {
  ALLOWED_KINDS_BY_SCALE,
  getLocationAncestors,
  loadWorldMap,
  type MapKind,
  type MapScaleTier,
  type StageCard,
  type WorldAtlasDocument,
  type WorldLocationNode,
} from "../engine/world-map/index.js";
import { handleChapterRead } from "./chapter-read.js";
import { loadCurrentVolumeContext, type VolumeEntry } from "./outline-volume.js";

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

export type StageShiftSignalKind =
  | "location-subtree-jump"
  | "new-locations-burst"
  | "realm-tier-advance"
  | "faction-turnover"
  | "volume-boundary";

export interface StageShiftSignal {
  readonly kind: StageShiftSignalKind;
  readonly weight: number;
  readonly summary: string;
  readonly chapter: number;
  readonly evidence?: string;
}

export interface SuggestedMapSpec {
  readonly name: string;
  readonly scaleTier: MapScaleTier;
  readonly kind: MapKind;
  readonly reason: string;
}

export interface StageShiftEvidence {
  readonly chapter: number;
  readonly quote: string;
}

export interface StageShiftCandidate {
  readonly id: string;
  /** 写入 author-rejections（kind=stage-shift-candidate）的稳定规范化键。 */
  readonly rejectionKey: string;
  readonly source: "dissect" | "outline";
  readonly name: string;
  readonly chapterRange: { readonly from: number; readonly to?: number };
  readonly fromStage?: string;
  readonly toStage: string;
  readonly score: number;
  readonly confidence: number;
  readonly signals: readonly StageShiftSignal[];
  readonly newLocations: readonly string[];
  readonly newFactions: readonly string[];
  readonly protagonistStage?: string;
  readonly evidence: readonly StageShiftEvidence[];
  readonly suggestedMap?: SuggestedMapSpec;
  /** 明确标明推导依据；outline 候选必含「依据卷纲推导，非正文证据」。 */
  readonly basisNote: string;
  /** 可直接用于建卡或编辑的 StageCard 草案（status 默认 candidate）。 */
  readonly stageDraft: StageCard;
}

export interface StageShiftChapterInput {
  readonly number: number;
  readonly title?: string;
  readonly content?: string;
  /** 显式提供的本章提及地点（名称或 ID），会与正文抽取结果合并。 */
  readonly locations?: readonly string[];
  /** 显式提供的本章活跃势力（名称），会与正文抽取结果合并。 */
  readonly factions?: readonly string[];
  /** 显式提供的主角本章所在地点 ID。 */
  readonly protagonistLocationId?: string;
  /** 显式提供的主角本章所在地点名。 */
  readonly protagonistLocationName?: string;
  /** 显式提供的主角本章已达/突破的大境界名。 */
  readonly protagonistRealms?: readonly string[];
}

export interface StageShiftLocationEvent {
  readonly chapterNumber: number;
  readonly characterName: string;
  readonly locationId?: string;
  readonly locationName: string;
  readonly evidenceText?: string;
}

export interface StageShiftRealmEvent {
  readonly chapterNumber: number;
  readonly characterName: string;
  readonly realm: string;
  readonly evidenceText?: string;
}

export interface StageShiftScreeningInput {
  readonly map?: WorldAtlasDocument;
  readonly chapters: readonly StageShiftChapterInput[];
  readonly protagonistName?: string;
  readonly locationEvents?: readonly StageShiftLocationEvent[];
  readonly realmEvents?: readonly StageShiftRealmEvent[];
  /** 力量体系大境界词表（按由低到高或出现顺序，缺省合并内置常见修仙/玄幻/科幻大境界词库）。 */
  readonly realmTiers?: readonly string[];
  /** 卷纲列表（用于信号 5：卷边界）。 */
  readonly volumes?: readonly Pick<VolumeEntry, "id" | "title" | "chapterRange">[];
  /** 滑动窗口章数（默认 3，用于统计新地点爆发与活跃势力更换）。 */
  readonly windowSize?: number;
  /** 作者已否决的 stage-shift-candidate 键集合（可选）。 */
  readonly rejectedKeys?: ReadonlySet<string>;
}

export interface OutlineStageDerivationInput {
  readonly volumes: readonly VolumeEntry[];
  readonly map?: Pick<WorldAtlasDocument, "maps" | "stages" | "locations">;
  readonly rejectedKeys?: ReadonlySet<string>;
}

export interface StageCandidateDetectionOutput {
  readonly candidates: readonly StageShiftCandidate[];
  readonly outlineCandidates: readonly StageShiftCandidate[];
  readonly rejectedCount: number;
}

// ---------------------------------------------------------------------------
// 常量与规则词典
// ---------------------------------------------------------------------------

/** 默认大境界词表：力量体系条目未显式提供时作为兜底，亦与书级境界表合并去重。 */
const DEFAULT_REALM_TIERS: readonly string[] = [
  "凡人",
  "胎息",
  "练气",
  "炼气",
  "筑基",
  "金丹",
  "结丹",
  "元婴",
  "化神",
  "炼虚",
  "合体",
  "大乘",
  "渡劫",
  "道胎",
  "真仙",
  "金仙",
  "准圣",
  "圣人",
  "武徒",
  "武师",
  "大武师",
  "宗师",
  "大宗师",
  "先天",
  "超凡",
  "行星级",
  "恒星级",
  "星系级",
  "宇宙级",
];

const REALM_ADVANCE_VERBS = /(?:突破|踏入|晋升|晋阶|晋级|迈入|步入|成就|证道|凝结|结成|化出|达到|跻身|进阶)/u;

const LOCATION_MOVE_PATTERN = /(?:来到|抵达|进入|回到|离开了?|返回|前往|到达|登陆|驶入|降落(?:在|于)?)([\u4e00-\u9fff]{2,8})/gu;
const LOCATION_SUFFIX_PATTERN = /([\u4e00-\u9fff]{1,6}(?:山|峰|阁|府|宗|殿|城|镇|村|国|界|谷|洞|岛|林|海|塔|院|园|坊|营|港|州|域|市|区|星|站|舰|带))/gu;
const FACTION_SUFFIX_PATTERN = /([\u4e00-\u9fff]{2,6}(?:门|派|宗|会|盟|帮|族|军|团|阁|殿|司|堂|局|院|舰队|财团|集团|联合|联邦|帝国|王朝))/gu;

/** 常见非地名/非势力噪声词，防止正文规则把副词/动词抓成地点。 */
const LOCATION_STOPWORDS = new Set([
  "这里", "那里", "哪里", "此地", "此处", "地方", "心中", "眼前", "身边", "背后", "前方", "远方",
  "一切", "什么", "如今", "时候", "今天", "明天", "昨天", "大家", "自己", "我们", "你们", "他们",
  "其中", "之后", "之前", "里面", "外面", "上面", "下面", "中间", "旁边", "四周", "周围",
  "世界", "天下", "人间", "宇宙", "虚空", "空间", "时间", "方向", "道路", "门外", "门内",
  "房间", "屋外", "屋内", "地上", "天上", "空中", "水中", "心中", "脑海",
]);

interface ScaleRule {
  readonly scaleTier: MapScaleTier;
  readonly defaultKind: MapKind;
  readonly patterns: readonly RegExp[];
  readonly canonicalName?: string;
  readonly reason: string;
}

/**
 * 空间量级词 → 尺度 + 推荐图种映射表（所有 kind 严格落在 ALLOWED_KINDS_BY_SCALE 内）。
 * 顺序即优先级：先匹配最大尺度（银河 → 太阳系 → 单星球 → 大陆/区域 → 城镇 → 场所）。
 */
const OUTLINE_SCALE_RULES: readonly ScaleRule[] = [
  {
    scaleTier: "galaxy",
    defaultKind: ALLOWED_KINDS_BY_SCALE.galaxy[0]!,
    patterns: [
      /银河系?/u,
      /星河/u,
      /星海/u,
      /跨星系/u,
      /恒星开拓/u,
      /([\u4e00-\u9fff]{1,5}星域)/u,
      /([\u4e00-\u9fff]{1,5}悬臂)/u,
      /河外星系/u,
    ],
    reason: "卷纲出现银河/跨星系量级词，适合建 3D 星图（单位 ly）",
  },
  {
    scaleTier: "star-system",
    defaultKind: ALLOWED_KINDS_BY_SCALE["star-system"][0]!,
    patterns: [
      /太阳系/u,
      /([\u4e00-\u9fff]{1,5}星系)/u,
      /恒星系/u,
      /拉格朗日点/u,
      /小行星带/u,
      /地月系/u,
      /地火航线/u,
      /木星系/u,
    ],
    reason: "卷纲出现恒星系/深空轨道量级词，适合建 3D 星图（单位 AU）",
  },
  {
    scaleTier: "planet",
    defaultKind: ALLOWED_KINDS_BY_SCALE.planet[0]!,
    patterns: [
      /火星/u,
      /月球/u,
      /木卫二/u,
      /谷神星/u,
      /地球/u,
      /蓝星/u,
      /水蓝星/u,
      /([\u4e00-\u9fff]{1,5}(?:星球|行星|母星|殖民星))/u,
    ],
    reason: "卷纲出现行星/星球量级词，适合建 3D 星球图",
  },
  {
    scaleTier: "continent",
    defaultKind: ALLOWED_KINDS_BY_SCALE.continent[0]!,
    patterns: [
      /([\u4e00-\u9fff]{1,5}(?:大陆|大洲|仙界|灵界|上界|魔界|修真界|神域|九州|中原))/u,
      /(?:东域|西域|南域|北域|中州|北境|南疆|西漠|东海)/u,
    ],
    reason: "卷纲出现大陆/大域量级词，适合建 2D 区域/地形图",
  },
  {
    scaleTier: "region",
    defaultKind: ALLOWED_KINDS_BY_SCALE.region[0]!,
    patterns: [
      /(北方港口|南方港口|东方港口|西方港口|[\u4e00-\u9fff]{1,5}港口)/u,
      /(公海(?:医疗母舰)?)/u,
      /([\u4e00-\u9fff]{1,4}(?:海域|群岛|海峡|平原|盆地|高原|荒原|边疆|边塞|矿区|省|州|道|关中))/u,
      /港口/u,
    ],
    reason: "卷纲出现区域/港口/海域级舞台词，适合建 2D 图片地图",
  },
  {
    scaleTier: "city",
    defaultKind: "picture-2d",
    patterns: [
      /([\u4e00-\u9fff]{2,5}(?:市|城|镇|都|府|郡|区))/u,
      /西京/u,
    ],
    reason: "卷纲出现城镇/都市级舞台词，适合建 2D 平面/图片地图",
  },
  {
    scaleTier: "site",
    defaultKind: ALLOWED_KINDS_BY_SCALE.site[0]!,
    patterns: [
      /([\u4e00-\u9fff]{1,6}(?:秘境|洞天|遗迹|禁地|矿井|母舰|空间站|前哨站|广播站|工业大学|大学|学院|宗门))/u,
    ],
    reason: "卷纲出现具体场所/秘境级舞台词，适合建 2D 平面图或叠层",
  },
];

// ---------------------------------------------------------------------------
// 通用工具函数
// ---------------------------------------------------------------------------

function stableCandidateId(prefix: string, seed: string): string {
  return `${prefix}-${createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 10)}`;
}

function uniqueStrings(values: readonly string[], limit = 30): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= limit) break;
  }
  return out;
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[。！？!?])|\r?\n/u)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4);
}

function extractProseLocations(text: string): string[] {
  const out: string[] = [];
  for (const pattern of [LOCATION_MOVE_PATTERN, LOCATION_SUFFIX_PATTERN]) {
    for (const match of text.matchAll(pattern)) {
      const value = (match[1] ?? "").trim();
      if (value.length < 2 || LOCATION_STOPWORDS.has(value)) continue;
      out.push(value);
    }
  }
  return uniqueStrings(out, 40);
}

function extractProseFactions(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(FACTION_SUFFIX_PATTERN)) {
    const value = (match[1] ?? "").trim();
    if (value.length < 2 || LOCATION_STOPWORDS.has(value)) continue;
    out.push(value);
  }
  return uniqueStrings(out, 30);
}

function findQuoteForTerm(text: string | undefined, term: string): string | null {
  if (!text || !term) return null;
  for (const sentence of splitSentences(text)) {
    if (sentence.includes(term)) return sentence.slice(0, 120);
  }
  return null;
}

/**
 * 计算两地点在地点包含树中从 `fromLoc` 上移到最近公共祖先（LCA）的层数。
 * 例子：
 * - `关中 → 樊川 → 樊川四高` 到 `关中 → 西京 → 西京工大`：公共前缀 `[关中]`，上移 2 层（樊川四高→樊川→关中）；
 * - `樊川 → 樊川四高` 到 `樊川 → 浅灵公园`：公共前缀 `[樊川]`，上移 1 层（同城移动不触发）；
 * - 跨地图树也作等价回退（若地点无 parentLocationId 但分别落在不同层级的图上）。
 */
export function computeSubtreeClimbDepth(
  map: WorldAtlasDocument | undefined,
  fromLocationId: string,
  toLocationId: string,
): { readonly climbDepth: number; readonly commonAncestorName?: string } {
  if (!map || !fromLocationId || !toLocationId || fromLocationId === toLocationId) {
    return { climbDepth: 0 };
  }
  const fromLoc = map.locations.find((loc) => loc.id === fromLocationId);
  const toLoc = map.locations.find((loc) => loc.id === toLocationId);
  if (!fromLoc || !toLoc) return { climbDepth: 0 };

  const fromChain = [...getLocationAncestors(map, fromLocationId).reverse(), fromLoc];
  const toChain = [...getLocationAncestors(map, toLocationId).reverse(), toLoc];

  let commonLen = 0;
  const maxCommon = Math.min(fromChain.length, toChain.length);
  while (commonLen < maxCommon && fromChain[commonLen]!.id === toChain[commonLen]!.id) {
    commonLen += 1;
  }

  const locationClimb = fromChain.length - commonLen;
  const commonAncestorName = commonLen > 0 ? fromChain[commonLen - 1]!.name : undefined;

  // 若地点包含树深度不足 2，但两者分别落在不同地图上，补充按地图树计算上移层数取较大值。
  let mapClimb = 0;
  if (fromLoc.placement?.mapId && toLoc.placement?.mapId && fromLoc.placement.mapId !== toLoc.placement.mapId) {
    const mapById = new Map(map.maps.map((m) => [m.id, m]));
    const chainOfMap = (startId: string): string[] => {
      const ids: string[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined = startId;
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        ids.push(cursor);
        cursor = mapById.get(cursor)?.parentMapId;
      }
      return ids.reverse();
    };
    const mFrom = chainOfMap(fromLoc.placement.mapId);
    const mTo = chainOfMap(toLoc.placement.mapId);
    let mCommon = 0;
    while (mCommon < Math.min(mFrom.length, mTo.length) && mFrom[mCommon] === mTo[mCommon]) {
      mCommon += 1;
    }
    mapClimb = mFrom.length - mCommon;
  }

  return {
    climbDepth: Math.max(locationClimb, mapClimb),
    ...(commonAncestorName ? { commonAncestorName } : {}),
  };
}

function resolveLocationNode(
  map: WorldAtlasDocument | undefined,
  idOrName: string | undefined,
): WorldLocationNode | undefined {
  if (!map || !idOrName?.trim()) return undefined;
  const needle = idOrName.trim();
  return map.locations.find((loc) => loc.id === needle || loc.name === needle);
}

/** 构造用于写入或比对的否决键集合判断：匹配完整 key、去章号 key、纯舞台名或目标舞台词。 */
export function isStageCandidateRejected(
  candidate: Pick<StageShiftCandidate, "rejectionKey" | "name" | "toStage" | "source">,
  rejectedKeys: ReadonlySet<string> | undefined,
): boolean {
  if (!rejectedKeys || rejectedKeys.size === 0) return false;
  const probes = [
    candidate.rejectionKey,
    stageShiftCandidateRejectionKey(candidate.name, { source: candidate.source }),
    stageShiftCandidateRejectionKey(candidate.name),
    normalizeRejectionKey(candidate.name),
    normalizeRejectionKey(candidate.toStage),
  ].filter(Boolean);
  return probes.some((probe) => rejectedKeys.has(probe));
}

function inferSuggestedMapFromText(text: string, fallbackName: string): SuggestedMapSpec | undefined {
  // 多颗太阳系天体同卷共现时，优先归到太阳系 3D 星图（例如「月球、火星、木星系」）。
  const solarBodies = ["月球", "火星", "木星", "土星", "金星", "水星", "谷神星", "木卫二", "小行星带", "拉格朗日点"];
  const solarHits = solarBodies.filter((body) => text.includes(body));
  if (!/银河|星海|星河|跨星系|恒星开拓/u.test(text) && (text.includes("太阳系") || solarHits.length >= 2)) {
    return {
      name: "太阳系",
      scaleTier: "star-system",
      kind: ALLOWED_KINDS_BY_SCALE["star-system"][0]!,
      reason: `识别到多处深空天体/太阳系词（${solarHits.slice(0, 4).join("、") || "太阳系"}），建议建 3D 星图（单位 AU）`,
    };
  }

  for (const rule of OUTLINE_SCALE_RULES) {
    for (const pattern of rule.patterns) {
      const match = text.match(pattern);
      if (!match) continue;
      const rawName = (match[1] ?? match[0] ?? "").trim();
      const mapName = rule.canonicalName
        ?? (rawName.length >= 2 ? rawName : fallbackName);
      return {
        name: mapName,
        scaleTier: rule.scaleTier,
        kind: rule.defaultKind,
        reason: rule.reason,
      };
    }
  }
  return undefined;
}

function cleanVolumeTitle(raw: string): string {
  return raw
    .replace(/^第[零一二三四五六七八九十百千万\d]+卷[\s：:·\-—]*/u, "")
    .replace(/^卷[零一二三四五六七八九十百千万\d]+[\s：:·\-—]*/u, "")
    .trim() || raw.trim();
}

function buildStageDraftFromCandidate(input: {
  readonly id: string;
  readonly source: "dissect" | "outline";
  readonly name: string;
  readonly chapterRange: { readonly from: number; readonly to?: number };
  readonly protagonistStage?: string;
  readonly factions: readonly string[];
  readonly evidenceChapters: readonly number[];
  readonly coreEvents?: readonly string[];
}): StageCard {
  return {
    id: input.id,
    name: input.name,
    status: "confirmed",
    source: input.source,
    mapIds: [],
    role: "main",
    chapterRange: {
      from: input.chapterRange.from,
      ...(input.chapterRange.to !== undefined ? { to: input.chapterRange.to } : {}),
    },
    ...(input.protagonistStage ? { protagonistStage: input.protagonistStage } : {}),
    factions: input.factions.slice(0, 12).map((name) => ({ name })),
    resources: [],
    rivals: [],
    coreEvents: [...(input.coreEvents ?? [])].slice(0, 12),
    evidenceChapters: [...new Set(input.evidenceChapters)].sort((a, b) => a - b).slice(0, 40),
  };
}

// ---------------------------------------------------------------------------
// 1. 规则初筛（确定性、零 LLM 成本，5 类信号）
// ---------------------------------------------------------------------------

/**
 * 确定性规则初筛：按 5 类换图信号对章节窗口打分并产出候选，遵守「拿不准不合并」。
 *
 * 5 类信号：
 * 1. 主角位置流水切换到不同地点子树（最近公共祖先上移 ≥ 2 层）；
 * 2. 窗口内集中出现 ≥ 3 个新地点；
 * 3. 力量体系大境界名首次在主角身上出现（境界跨档）；
 * 4. 活跃势力集合更换 ≥ 50%；
 * 5. 卷边界。
 */
export function screenStageShiftCandidates(
  input: StageShiftScreeningInput,
): { readonly candidates: readonly StageShiftCandidate[]; readonly rejectedCount: number } {
  const chapters = [...input.chapters]
    .filter((ch) => Number.isInteger(ch.number) && ch.number >= 1)
    .sort((a, b) => a.number - b.number);
  if (chapters.length === 0) {
    return { candidates: [], rejectedCount: 0 };
  }

  const windowSize = Math.max(1, Math.min(20, input.windowSize ?? 3));
  const realmTiers = uniqueStrings([...(input.realmTiers ?? []), ...DEFAULT_REALM_TIERS], 80);
  const protagonistName = input.protagonistName?.trim();

  // 索引位置事件与境界事件（按章）
  const locationEventsByChapter = new Map<number, StageShiftLocationEvent[]>();
  for (const ev of input.locationEvents ?? []) {
    if (protagonistName && ev.characterName.trim() !== protagonistName) continue;
    const list = locationEventsByChapter.get(ev.chapterNumber) ?? [];
    list.push(ev);
    locationEventsByChapter.set(ev.chapterNumber, list);
  }
  const realmEventsByChapter = new Map<number, StageShiftRealmEvent[]>();
  for (const ev of input.realmEvents ?? []) {
    if (protagonistName && ev.characterName.trim() !== protagonistName) continue;
    const list = realmEventsByChapter.get(ev.chapterNumber) ?? [];
    list.push(ev);
    realmEventsByChapter.set(ev.chapterNumber, list);
  }

  // 卷边界索引（忽略第 1 章全书开卷）
  const volumeStartByChapter = new Map<number, Pick<VolumeEntry, "id" | "title" | "chapterRange">>();
  for (const vol of input.volumes ?? []) {
    if (vol.chapterRange.from > 1) {
      volumeStartByChapter.set(vol.chapterRange.from, vol);
    }
  }

  // 逐章抽取原始观测
  interface ChapterObservation {
    readonly chapter: StageShiftChapterInput;
    readonly locations: readonly string[];
    readonly factions: readonly string[];
    readonly protagonistLoc?: { readonly id?: string; readonly name: string; readonly evidence?: string };
    readonly protagonistRealms: readonly { readonly realm: string; readonly evidence?: string }[];
  }

  const observations: ChapterObservation[] = chapters.map((ch) => {
    const text = ch.content ?? "";
    const proseLocations = text ? extractProseLocations(text) : [];
    const proseFactions = text ? extractProseFactions(text) : [];
    const mapLocNamesInProse = input.map && text
      ? input.map.locations.filter((loc) => loc.name.length >= 2 && text.includes(loc.name)).map((loc) => loc.name)
      : [];
    const mapFactionNamesInProse = input.map && text
      ? input.map.factions.filter((fac) => fac.name.length >= 2 && text.includes(fac.name)).map((fac) => fac.name)
      : [];

    const locations = uniqueStrings([
      ...(ch.locations ?? []),
      ...mapLocNamesInProse,
      ...proseLocations,
    ], 40);
    const factions = uniqueStrings([
      ...(ch.factions ?? []),
      ...mapFactionNamesInProse,
      ...proseFactions,
    ], 30);

    // 主角本章最终位置（事件优先，其次显式字段，再其次地图锚点）
    let protagonistLoc: ChapterObservation["protagonistLoc"];
    const chEvents = locationEventsByChapter.get(ch.number);
    if (chEvents && chEvents.length > 0) {
      const lastEv = chEvents.at(-1)!;
      const node = resolveLocationNode(input.map, lastEv.locationId ?? lastEv.locationName);
      protagonistLoc = {
        ...(node?.id ?? lastEv.locationId ? { id: node?.id ?? lastEv.locationId } : {}),
        name: node?.name ?? lastEv.locationName,
        ...(lastEv.evidenceText ? { evidence: lastEv.evidenceText } : {}),
      };
    } else if (ch.protagonistLocationId || ch.protagonistLocationName) {
      const node = resolveLocationNode(input.map, ch.protagonistLocationId ?? ch.protagonistLocationName);
      protagonistLoc = {
        ...(node?.id ?? ch.protagonistLocationId ? { id: node?.id ?? ch.protagonistLocationId } : {}),
        name: node?.name ?? ch.protagonistLocationName ?? ch.protagonistLocationId!,
      };
    } else if (input.map && protagonistName) {
      const pin = input.map.characterPins.find((p) => p.characterName === protagonistName && p.chapterNumber === ch.number);
      if (pin) {
        const node = resolveLocationNode(input.map, pin.locationId);
        protagonistLoc = {
          id: pin.locationId,
          name: node?.name ?? pin.locationId,
          ...(pin.note ? { evidence: pin.note } : {}),
        };
      }
    }

    // 主角境界观测（显式字段 + 境界事件 + 正文跨档句）
    const protagonistRealms: Array<{ realm: string; evidence?: string }> = [];
    const seenRealmThisCh = new Set<string>();
    const addRealm = (realm: string, evidence?: string) => {
      const clean = realm.trim();
      if (!clean || seenRealmThisCh.has(clean)) return;
      seenRealmThisCh.add(clean);
      protagonistRealms.push({ realm: clean, ...(evidence ? { evidence } : {}) });
    };
    for (const r of ch.protagonistRealms ?? []) {
      addRealm(r, findQuoteForTerm(text, r) ?? `第 ${ch.number} 章主角境界：${r}`);
    }
    for (const ev of realmEventsByChapter.get(ch.number) ?? []) {
      addRealm(ev.realm, ev.evidenceText ?? `第 ${ch.number} 章${ev.characterName}境界变更为「${ev.realm}」`);
    }
    if (text) {
      for (const sentence of splitSentences(text)) {
        const mentionsProtagonist = !protagonistName || sentence.includes(protagonistName) || /他|她|自己|丹田|周身/u.test(sentence);
        if (!mentionsProtagonist) continue;
        for (const tier of realmTiers) {
          if (!sentence.includes(tier)) continue;
          if (REALM_ADVANCE_VERBS.test(sentence) || ch.number === chapters[0]!.number) {
            addRealm(tier, sentence.slice(0, 120));
          }
        }
      }
    }

    return { chapter: ch, locations, factions, protagonistLoc, protagonistRealms };
  });

  // 按章顺序评估 5 类信号
  const seenLocationsBefore = new Set<string>();
  const newLocationChapterByWindow: Array<{ chapter: number; names: string[] }> = [];
  const seenProtagonistRealms = new Set<string>();
  let prevProtagonistLoc: { readonly id?: string; readonly name: string } | undefined;
  let lastNewLocBurstChapter = -999;
  let lastFactionTurnoverChapter = -999;

  interface RawCandidateTrigger {
    readonly chapter: number;
    readonly fromStage?: string;
    readonly toStage: string;
    readonly signals: StageShiftSignal[];
    readonly newLocations: string[];
    readonly newFactions: string[];
    readonly protagonistStage?: string;
    readonly evidence: StageShiftEvidence[];
    readonly volume?: Pick<VolumeEntry, "id" | "title" | "chapterRange">;
    readonly suggestedMap?: SuggestedMapSpec;
  }

  const triggers: RawCandidateTrigger[] = [];

  for (let idx = 0; idx < observations.length; idx += 1) {
    const obs = observations[idx]!;
    const chNum = obs.chapter.number;
    const chSignals: StageShiftSignal[] = [];
    const chEvidence: StageShiftEvidence[] = [];
    let fromStage: string | undefined;
    let toStageHint: string | undefined;
    let protagonistStageHit: string | undefined;

    // ---- 信号 1：主角位置流水切换到不同地点子树（最近公共祖先上移 ≥ 2 层） ----
    if (obs.protagonistLoc) {
      if (prevProtagonistLoc && prevProtagonistLoc.name !== obs.protagonistLoc.name) {
        const fromId = prevProtagonistLoc.id ?? resolveLocationNode(input.map, prevProtagonistLoc.name)?.id;
        const toId = obs.protagonistLoc.id ?? resolveLocationNode(input.map, obs.protagonistLoc.name)?.id;
        const climb = fromId && toId ? computeSubtreeClimbDepth(input.map, fromId, toId) : { climbDepth: 0 };
        if (climb.climbDepth >= 2) {
          fromStage = prevProtagonistLoc.name;
          toStageHint = obs.protagonistLoc.name;
          const quote = obs.protagonistLoc.evidence
            ?? findQuoteForTerm(obs.chapter.content, obs.protagonistLoc.name)
            ?? `主角从「${prevProtagonistLoc.name}」移动至「${obs.protagonistLoc.name}」`;
          chSignals.push({
            kind: "location-subtree-jump",
            weight: 3.0,
            chapter: chNum,
            summary: `主角位置跨子树切换：「${prevProtagonistLoc.name}」→「${obs.protagonistLoc.name}」（最近公共祖先上移 ${climb.climbDepth} 层${climb.commonAncestorName ? `，经「${climb.commonAncestorName}」` : ""}）`,
            evidence: quote,
          });
          chEvidence.push({ chapter: chNum, quote });
        }
      }
      prevProtagonistLoc = { id: obs.protagonistLoc.id, name: obs.protagonistLoc.name };
    }

    // ---- 信号 2：窗口内集中出现 ≥ 3 个新地点 ----
    const newlyAppearedThisCh = obs.locations.filter((loc) => !seenLocationsBefore.has(loc));
    if (idx === 0) {
      // 首章作为初始舞台基线，不把开篇前 1 章本身误判为「换图爆发」
      for (const loc of obs.locations) seenLocationsBefore.add(loc);
    } else {
      for (const loc of newlyAppearedThisCh) seenLocationsBefore.add(loc);
      newLocationChapterByWindow.push({ chapter: chNum, names: newlyAppearedThisCh });
      const recentWindow = newLocationChapterByWindow.filter((item) => item.chapter > chNum - windowSize);
      const windowNewLocations = uniqueStrings(recentWindow.flatMap((item) => item.names), 20);
      if (windowNewLocations.length >= 3 && chNum - lastNewLocBurstChapter >= windowSize) {
        lastNewLocBurstChapter = chNum;
        toStageHint ??= windowNewLocations[0];
        const quote = findQuoteForTerm(obs.chapter.content, windowNewLocations[0]!)
          ?? `第 ${recentWindow[0]!.chapter}–${chNum} 章集中新出现 ${windowNewLocations.length} 个地点：${windowNewLocations.slice(0, 5).join("、")}`;
        chSignals.push({
          kind: "new-locations-burst",
          weight: 2.5,
          chapter: chNum,
          summary: `近 ${windowSize} 章窗口内集中出现 ${windowNewLocations.length} 个新地点（${windowNewLocations.slice(0, 4).join("、")}）`,
          evidence: quote,
        });
        chEvidence.push({ chapter: chNum, quote });
      }
    }

    // ---- 信号 3：力量体系大境界名首次在主角身上出现（境界跨档） ----
    if (obs.protagonistRealms.length > 0) {
      if (seenProtagonistRealms.size === 0 && idx === 0) {
        // 第 1 章出现的境界作为初始境界基线
        for (const item of obs.protagonistRealms) seenProtagonistRealms.add(item.realm);
      } else {
        for (const item of obs.protagonistRealms) {
          if (seenProtagonistRealms.has(item.realm)) continue;
          const prevRealms = [...seenProtagonistRealms];
          seenProtagonistRealms.add(item.realm);
          // 已有基线，或非首章首次出现明确大境界跨档
          if (prevRealms.length > 0 || idx > 0) {
            protagonistStageHit = prevRealms.length > 0
              ? `${prevRealms.at(-1)} → ${item.realm}`
              : item.realm;
            const quote = item.evidence ?? `主角境界首次进入「${item.realm}」`;
            chSignals.push({
              kind: "realm-tier-advance",
              weight: 2.5,
              chapter: chNum,
              summary: `主角境界跨档：首次出现大境界「${item.realm}」${prevRealms.length > 0 ? `（此前为「${prevRealms.at(-1)}」）` : ""}`,
              evidence: quote,
            });
            chEvidence.push({ chapter: chNum, quote });
          }
        }
      }
    }

    // ---- 信号 4：活跃势力集合更换 ≥ 50% ----
    let newlyActiveFactions: string[] = [];
    if (idx >= windowSize) {
      const prevSlice = observations.slice(Math.max(0, idx - windowSize * 2 + 1), idx - windowSize + 1);
      const currSlice = observations.slice(idx - windowSize + 1, idx + 1);
      const prevFactions = new Set(prevSlice.flatMap((item) => item.factions));
      const currFactions = new Set(currSlice.flatMap((item) => item.factions));
      if (prevFactions.size > 0 && currFactions.size > 0 && chNum - lastFactionTurnoverChapter >= windowSize) {
        const retained = [...currFactions].filter((f) => prevFactions.has(f));
        newlyActiveFactions = [...currFactions].filter((f) => !prevFactions.has(f));
        const turnoverRatio = newlyActiveFactions.length / currFactions.size;
        const departedCount = prevFactions.size - retained.length;
        if (turnoverRatio >= 0.5 && departedCount > 0) {
          lastFactionTurnoverChapter = chNum;
          const pct = Math.round(turnoverRatio * 100);
          const quote = findQuoteForTerm(obs.chapter.content, newlyActiveFactions[0]!)
            ?? `活跃势力更换 ${pct}%：新势力 ${newlyActiveFactions.slice(0, 4).join("、")}`;
          chSignals.push({
            kind: "faction-turnover",
            weight: 2.0,
            chapter: chNum,
            summary: `活跃势力集合更换 ${pct}%（新出场：${newlyActiveFactions.slice(0, 4).join("、")}）`,
            evidence: quote,
          });
          chEvidence.push({ chapter: chNum, quote });
        }
      }
    } else if (idx > 0 && observations.length < windowSize * 2) {
      // 短样本（章节少于 2*windowSize）时用前一章 vs 当前章作兜底检测，确保精简输入可检出势力大换血
      const prevFactions = new Set(observations.slice(0, idx).flatMap((item) => item.factions));
      const currFactions = new Set(obs.factions);
      if (prevFactions.size > 0 && currFactions.size > 0 && chNum - lastFactionTurnoverChapter >= 1) {
        const retained = [...currFactions].filter((f) => prevFactions.has(f));
        newlyActiveFactions = [...currFactions].filter((f) => !prevFactions.has(f));
        const turnoverRatio = newlyActiveFactions.length / currFactions.size;
        const departedCount = prevFactions.size - retained.length;
        if (turnoverRatio >= 0.5 && departedCount > 0) {
          lastFactionTurnoverChapter = chNum;
          const pct = Math.round(turnoverRatio * 100);
          const quote = findQuoteForTerm(obs.chapter.content, newlyActiveFactions[0]!)
            ?? `活跃势力更换 ${pct}%：新势力 ${newlyActiveFactions.slice(0, 4).join("、")}`;
          chSignals.push({
            kind: "faction-turnover",
            weight: 2.0,
            chapter: chNum,
            summary: `活跃势力集合更换 ${pct}%（新出场：${newlyActiveFactions.slice(0, 4).join("、")}）`,
            evidence: quote,
          });
          chEvidence.push({ chapter: chNum, quote });
        }
      }
    }

    // ---- 信号 5：卷边界 ----
    const volumeBoundary = volumeStartByChapter.get(chNum);
    if (volumeBoundary) {
      const cleanTitle = cleanVolumeTitle(volumeBoundary.title);
      toStageHint ??= cleanTitle;
      const quote = `进入卷纲《${volumeBoundary.title}》（第 ${volumeBoundary.chapterRange.from}–${volumeBoundary.chapterRange.to} 章）`;
      chSignals.push({
        kind: "volume-boundary",
        weight: 1.5,
        chapter: chNum,
        summary: `卷边界：进入《${volumeBoundary.title}》`,
        evidence: quote,
      });
      chEvidence.push({ chapter: chNum, quote });
    }

    if (chSignals.length === 0) continue;

    const toStage = toStageHint
      ?? obs.protagonistLoc?.name
      ?? newlyAppearedThisCh[0]
      ?? newlyActiveFactions[0]
      ?? (protagonistStageHit ? `${protagonistStageHit}新阶段` : `第${chNum}章新舞台`);

    const suggestedMap = inferSuggestedMapFromText(
      [volumeBoundary?.title ?? "", toStage, ...newlyAppearedThisCh, obs.chapter.title ?? ""].join(" "),
      toStage,
    );

    triggers.push({
      chapter: chNum,
      ...(fromStage ? { fromStage } : {}),
      toStage,
      signals: chSignals,
      newLocations: uniqueStrings(newlyAppearedThisCh, 12),
      newFactions: uniqueStrings(newlyActiveFactions, 12),
      ...(protagonistStageHit ? { protagonistStage: protagonistStageHit } : {}),
      evidence: chEvidence,
      ...(volumeBoundary ? { volume: volumeBoundary } : {}),
      ...(suggestedMap ? { suggestedMap } : {}),
    });
  }

  // 遵守「拿不准不合并」：只有相邻 1 章内且指向同一个目标舞台词时才合并，其余一律分别列为独立候选。
  const mergedTriggers: RawCandidateTrigger[] = [];
  for (const trigger of triggers) {
    const prev = mergedTriggers.at(-1);
    if (
      prev
      && trigger.chapter - prev.chapter <= 1
      && normalizeRejectionKey(prev.toStage) === normalizeRejectionKey(trigger.toStage)
    ) {
      prev.signals.push(...trigger.signals);
      prev.newLocations.push(...trigger.newLocations.filter((l) => !prev.newLocations.includes(l)));
      prev.newFactions.push(...trigger.newFactions.filter((f) => !prev.newFactions.includes(f)));
      prev.evidence.push(...trigger.evidence);
    } else {
      mergedTriggers.push({
        ...trigger,
        signals: [...trigger.signals],
        newLocations: [...trigger.newLocations],
        newFactions: [...trigger.newFactions],
        evidence: [...trigger.evidence],
      });
    }
  }

  const allCandidates: StageShiftCandidate[] = mergedTriggers.map((item) => {
    const score = Number(item.signals.reduce((sum, s) => sum + s.weight, 0).toFixed(2));
    const confidence = Number(Math.min(0.95, 0.35 + score * 0.1).toFixed(2));
    const cleanVol = item.volume ? cleanVolumeTitle(item.volume.title) : "";
    const name = cleanVol && item.toStage && !cleanVol.includes(item.toStage)
      ? `${cleanVol} · ${item.toStage}`
      : (cleanVol || item.toStage);
    const id = stableCandidateId("cand-prose", `${item.chapter}:${name}`);
    const rejectionKey = stageShiftCandidateRejectionKey(name, { source: "dissect", chapter: item.chapter });
    const chapterRange = item.volume
      ? { from: item.chapter, to: item.volume.chapterRange.to }
      : { from: item.chapter };
    const evidenceChapters = uniqueStrings(item.evidence.map((e) => String(e.chapter)), 20).map(Number);

    return {
      id,
      rejectionKey,
      source: "dissect",
      name,
      chapterRange,
      ...(item.fromStage ? { fromStage: item.fromStage } : {}),
      toStage: item.toStage,
      score,
      confidence,
      signals: item.signals,
      newLocations: item.newLocations,
      newFactions: item.newFactions,
      ...(item.protagonistStage ? { protagonistStage: item.protagonistStage } : {}),
      evidence: item.evidence.slice(0, 6),
      ...(item.suggestedMap ? { suggestedMap: item.suggestedMap } : {}),
      basisNote: `依据第 ${item.chapter} 章正文/事件规则初筛（命中 ${item.signals.length} 类信号，总分 ${score}）。`,
      stageDraft: buildStageDraftFromCandidate({
        id,
        source: "dissect",
        name,
        chapterRange,
        protagonistStage: item.protagonistStage,
        factions: item.newFactions,
        evidenceChapters,
      }),
    };
  });

  let rejectedCount = 0;
  const filtered = allCandidates.filter((cand) => {
    if (isStageCandidateRejected(cand, input.rejectedKeys)) {
      rejectedCount += 1;
      return false;
    }
    return true;
  });

  return { candidates: filtered, rejectedCount };
}

// ---------------------------------------------------------------------------
// 2. 卷纲推导（针对尚未写到的章节，标明「依据卷纲推导，非正文证据」）
// ---------------------------------------------------------------------------

function volumeTextForStageInference(volume: VolumeEntry): string {
  const cp = volume.stageCheckpoints;
  const beats = (volume.mainlineBeats ?? []).map((b) => `${b.title} ${b.notes ?? ""}`).join(" ");
  return [
    volume.title,
    volume.goal,
    volume.controllingIdea ?? "",
    volume.designPrinciple ?? "",
    volume.antagonistWeb ?? "",
    cp?.setupTurn ?? "",
    cp?.midpointReversal ?? "",
    cp?.darkNight ?? "",
    cp?.climaxShowdown ?? "",
    beats,
    volume.notes ?? "",
  ].filter(Boolean).join("\n");
}

function stageAlreadyCoversVolume(
  stages: readonly StageCard[],
  maps: readonly { readonly id: string; readonly name: string }[],
  volume: VolumeEntry,
  suggestedMapName: string,
): boolean {
  const volSpan = Math.max(1, volume.chapterRange.to - volume.chapterRange.from + 1);
  const normSuggested = normalizeRejectionKey(suggestedMapName);
  const mapNameById = new Map(maps.map((m) => [m.id, normalizeRejectionKey(m.name)]));
  for (const stage of stages) {
    if (stage.status !== "confirmed") continue;
    const overlapFrom = Math.max(stage.chapterRange.from, volume.chapterRange.from);
    const overlapTo = Math.min(stage.chapterRange.to ?? volume.chapterRange.to, volume.chapterRange.to);
    const overlap = Math.max(0, overlapTo - overlapFrom + 1);
    if (overlap / volSpan < 0.75) continue;
    // 卷纲章节范围已有 confirmed 舞台高度覆盖（≥75%），且卷名或推荐地名匹配时视为已覆盖；
    // 即使卷内目标提到下属地标（如「矿区」），只要本卷已由同名卷舞台或已绑定地图覆盖，也不重复推。
    const stageNorm = normalizeRejectionKey(stage.name);
    const cleanVolTitleNorm = normalizeRejectionKey(cleanVolumeTitle(volume.title));
    const boundMapMatch = stage.mapIds.some((id) => {
      const mName = mapNameById.get(id);
      return Boolean(mName && normSuggested && (mName.includes(normSuggested) || normSuggested.includes(mName)));
    });
    const titleMatch = Boolean(cleanVolTitleNorm && (stageNorm.includes(cleanVolTitleNorm) || cleanVolTitleNorm.includes(stageNorm)));
    if (boundMapMatch || titleMatch || (normSuggested && stageNorm.includes(normSuggested))) {
      return true;
    }
  }
  return false;
}

/**
 * 从经纬卷纲推导远期换地图候选（`source: "outline"`）。
 * - 扫描每卷的标题、起止章、目标、支点与主线节点；
 * - 识别新舞台词与空间量级词，匹配允许图种，构造 `suggestedMap`；
 * - 跳过已由 confirmed 舞台与同舞台地图完整覆盖的卷；
 * - 跳过已被 author-rejections（`stage-shift-candidate`）否决的候选。
 */
export function deriveStageCandidatesFromOutline(
  input: OutlineStageDerivationInput,
): { readonly candidates: readonly StageShiftCandidate[]; readonly rejectedCount: number } {
  const volumes = [...input.volumes]
    .filter((v) => v.title.trim() && v.chapterRange.from >= 1 && v.chapterRange.to >= v.chapterRange.from)
    .sort((a, b) => a.chapterRange.from - b.chapterRange.from);
  if (volumes.length === 0) {
    return { candidates: [], rejectedCount: 0 };
  }

  const existingStages = input.map?.stages ?? [];
  const existingMaps = input.map?.maps ?? [];
  const results: StageShiftCandidate[] = [];
  let rejectedCount = 0;

  let prevStageName: string | undefined;

  for (let i = 0; i < volumes.length; i += 1) {
    const volume = volumes[i]!;
    const text = volumeTextForStageInference(volume);
    const cleanTitle = cleanVolumeTitle(volume.title);
    const suggestedMap = inferSuggestedMapFromText(text, cleanTitle);

    // 若本卷识别不到任何具体舞台/空间量级词，且不是跨卷新阶段，则不硬凑
    if (!suggestedMap) {
      prevStageName = cleanTitle;
      continue;
    }

    // 已有 confirmed 舞台与对应图完整覆盖本卷 → 不再重复提议
    if (stageAlreadyCoversVolume(existingStages, existingMaps, volume, suggestedMap.name)) {
      prevStageName = suggestedMap.name;
      continue;
    }

    const stageName = cleanTitle && !cleanTitle.includes(suggestedMap.name)
      ? `${cleanTitle} · ${suggestedMap.name}`
      : (cleanTitle || suggestedMap.name);

    const id = stableCandidateId("cand-outline", `${volume.id}:${volume.chapterRange.from}:${stageName}`);
    const rejectionKey = stageShiftCandidateRejectionKey(stageName, {
      source: "outline",
      chapter: volume.chapterRange.from,
    });

    const quote = [volume.title, volume.goal].filter(Boolean).join("：").slice(0, 140);
    const extractedFactions = extractProseFactions(text);
    const extractedLocations = uniqueStrings([suggestedMap.name, ...extractProseLocations(text)], 12);
    const coreEvents = [
      ...(volume.goal ? [volume.goal.slice(0, 120)] : []),
      ...(volume.mainlineBeats ?? []).map((b) => b.title).slice(0, 5),
    ];

    const isScaleEscalation = suggestedMap.scaleTier === "galaxy"
      || suggestedMap.scaleTier === "star-system"
      || suggestedMap.scaleTier === "planet"
      || suggestedMap.scaleTier === "continent";
    const signals: StageShiftSignal[] = [
      {
        kind: "volume-boundary",
        weight: isScaleEscalation ? 2.5 : 2.0,
        chapter: volume.chapterRange.from,
        summary: `卷纲《${volume.title}》（第 ${volume.chapterRange.from}–${volume.chapterRange.to} 章）指向新舞台「${suggestedMap.name}」（建议：${suggestedMap.scaleTier} / ${suggestedMap.kind}）`,
        evidence: quote,
      },
    ];
    const score = Number(signals.reduce((sum, s) => sum + s.weight, 0).toFixed(2));
    const confidence = isScaleEscalation ? 0.72 : 0.6;

    const candidate: StageShiftCandidate = {
      id,
      rejectionKey,
      source: "outline",
      name: stageName,
      chapterRange: { from: volume.chapterRange.from, to: volume.chapterRange.to },
      ...(prevStageName ? { fromStage: prevStageName } : {}),
      toStage: suggestedMap.name,
      score,
      confidence,
      signals,
      newLocations: extractedLocations,
      newFactions: extractedFactions,
      evidence: [{ chapter: volume.chapterRange.from, quote: `【卷纲】${quote}` }],
      suggestedMap,
      basisNote: `依据卷纲推导，非正文证据：扫描《${volume.title}》（第 ${volume.chapterRange.from}–${volume.chapterRange.to} 章）识别到舞台「${suggestedMap.name}」，建议新建「${suggestedMap.name}」（${suggestedMap.scaleTier} / ${suggestedMap.kind}）。`,
      stageDraft: buildStageDraftFromCandidate({
        id,
        source: "outline",
        name: stageName,
        chapterRange: { from: volume.chapterRange.from, to: volume.chapterRange.to },
        factions: extractedFactions,
        evidenceChapters: [volume.chapterRange.from],
        coreEvents,
      }),
    };

    prevStageName = suggestedMap.name;

    if (isStageCandidateRejected(candidate, input.rejectedKeys)) {
      rejectedCount += 1;
      continue;
    }
    results.push(candidate);
  }

  return { candidates: results, rejectedCount };
}

// ---------------------------------------------------------------------------
// 3. 整书高层入口（供路由与 book-dissect 复用）
// ---------------------------------------------------------------------------

function tableExists(storage: StorageDatabase, name: string): boolean {
  try {
    return Boolean(storage.sqlite
      .prepare<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name));
  } catch {
    return false;
  }
}

const REALM_FLUENT_PATTERN = /境界|修为|等阶|等级|实力|realm|tier|stage/i;
const LOCATION_FLUENT_PATTERN = /位置|所在|位于|身处|抵达|前往|location|position|place/i;

async function readBookChapterNumbers(bookRoot: string): Promise<number[]> {
  try {
    const raw = await readFile(join(bookRoot, "chapters", "index.json"), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry) => Number((entry as { number?: unknown }).number))
      .filter((n) => Number.isInteger(n) && n > 0)
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
}

export interface DetectBookStageCandidatesInput {
  readonly bookId: string;
  readonly bookRoot: string;
  readonly storage?: StorageDatabase;
  readonly map?: WorldAtlasDocument;
  readonly fromChapter?: number;
  readonly toChapter?: number;
  readonly protagonistName?: string;
  readonly windowSize?: number;
}

/**
 * 扫描整本书（或指定章节范围）的已写正文 + 叙事位置/境界流 + 经纬卷纲，
 * 过滤掉作者已否决的 `stage-shift-candidate`，返回正文规则候选与卷纲推导候选。
 */
export async function detectBookStageCandidates(
  input: DetectBookStageCandidatesInput,
): Promise<StageCandidateDetectionOutput> {
  const map = input.map ?? (await loadWorldMap(input.bookRoot)).map;
  const rejectedKeys = input.storage
    ? loadRejectedKeys(input.storage, input.bookId, "stage-shift-candidate")
    : new Set<string>();

  // 1. 读取卷纲与经纬力量体系大境界词
  let volumes: readonly VolumeEntry[] = [];
  const powerSystemTerms: string[] = [];
  let inferredProtagonist = input.protagonistName?.trim();

  if (input.storage) {
    try {
      volumes = loadCurrentVolumeContext(input.storage, input.bookId).volumes;
    } catch {
      volumes = [];
    }
    try {
      const entries = await createStoryJingweiEntryRepository(input.storage).listByBook(input.bookId);
      for (const entry of entries) {
        if (entry.category === "power-system") {
          if (entry.title.trim()) powerSystemTerms.push(entry.title.trim());
          // 从正文里抽「境界：A → B → C」或「1. 胎息 / 2. 练气」式的境界名
          for (const match of entry.contentMd.matchAll(/([\u4e00-\u9fff]{2,4}(?:境|期|阶|层|级|尊|圣|仙|胎|丹|婴|基|息|气))/gu)) {
            if (match[1]) powerSystemTerms.push(match[1].replace(/[境期阶层]$/u, ""));
          }
        }
        if (!inferredProtagonist && entry.category === "characters") {
          const role = typeof entry.fields?.role === "string" ? entry.fields.role.toLowerCase() : "";
          if (role === "protagonist" || entry.tags.some((t) => /主角|主人公/u.test(t))) {
            inferredProtagonist = entry.title.trim();
          }
        }
      }
    } catch {
      // 经纬不可读时降级为默认词典
    }
  }

  // 2. 读取叙事记忆位置流与境界流（若有）
  const locationEvents: StageShiftLocationEvent[] = [];
  const realmEvents: StageShiftRealmEvent[] = [];
  if (input.storage && tableExists(input.storage, "narrative_state_change") && tableExists(input.storage, "narrative_entity")) {
    try {
      const rows = input.storage.sqlite.prepare<{
        entityName: string;
        fluent: string;
        newValue: string;
        chapterNumber: number;
        evidenceText: string | null;
      }>(`
        SELECT e.canonical_name AS entityName, sc.fluent AS fluent, sc.new_value AS newValue,
               sc.chapter_number AS chapterNumber, sc.evidence_text AS evidenceText
        FROM narrative_state_change sc
        JOIN narrative_entity e ON e.id = sc.entity_id
        WHERE sc.book_id = ?
        ORDER BY sc.chapter_number ASC, sc.recorded_at ASC
      `).all(input.bookId);

      for (const row of rows) {
        if (typeof input.fromChapter === "number" && row.chapterNumber < input.fromChapter) continue;
        if (typeof input.toChapter === "number" && row.chapterNumber > input.toChapter) continue;
        if (LOCATION_FLUENT_PATTERN.test(row.fluent) && row.newValue.trim()) {
          locationEvents.push({
            chapterNumber: row.chapterNumber,
            characterName: row.entityName,
            locationName: row.newValue.trim(),
            ...(row.evidenceText ? { evidenceText: row.evidenceText } : {}),
          });
        } else if (REALM_FLUENT_PATTERN.test(row.fluent) && row.newValue.trim()) {
          realmEvents.push({
            chapterNumber: row.chapterNumber,
            characterName: row.entityName,
            realm: row.newValue.trim(),
            ...(row.evidenceText ? { evidenceText: row.evidenceText } : {}),
          });
        }
      }
    } catch {
      // 状态流水读取失败时安全降级
    }
  }

  // 3. 读取范围内已写章节正文（最多 200 章）
  const allChapterNumbers = await readBookChapterNumbers(input.bookRoot);
  const rangedNumbers = allChapterNumbers.filter((n) => {
    if (typeof input.fromChapter === "number" && n < input.fromChapter) return false;
    if (typeof input.toChapter === "number" && n > input.toChapter) return false;
    return true;
  }).slice(-200);

  const chapterInputs: StageShiftChapterInput[] = [];
  for (const num of rangedNumbers) {
    const read = await handleChapterRead(
      { bookId: input.bookId, chapterNumber: num },
      undefined,
      { bookRoot: input.bookRoot, storage: input.storage },
    );
    if (!read.ok || !read.data?.content?.trim()) continue;
    chapterInputs.push({
      number: num,
      title: `第${num}章`,
      content: read.data.content,
    });
  }

  // 如果正文为空但有位置/境界流水或角色锚点，也构造章节外壳让信号 1/3/5 照常运转
  if (chapterInputs.length === 0) {
    const chSet = new Set<number>([
      ...locationEvents.map((e) => e.chapterNumber),
      ...realmEvents.map((e) => e.chapterNumber),
      ...map.characterPins.map((p) => p.chapterNumber),
    ]);
    for (const num of [...chSet].sort((a, b) => a - b)) {
      if (typeof input.fromChapter === "number" && num < input.fromChapter) continue;
      if (typeof input.toChapter === "number" && num > input.toChapter) continue;
      chapterInputs.push({ number: num, title: `第${num}章` });
    }
  }

  const proseResult = screenStageShiftCandidates({
    map,
    chapters: chapterInputs,
    ...(inferredProtagonist ? { protagonistName: inferredProtagonist } : {}),
    locationEvents,
    realmEvents,
    realmTiers: powerSystemTerms,
    volumes,
    ...(input.windowSize !== undefined ? { windowSize: input.windowSize } : {}),
    rejectedKeys,
  });

  const outlineResult = deriveStageCandidatesFromOutline({
    volumes,
    map,
    rejectedKeys,
  });

  return {
    candidates: proseResult.candidates,
    outlineCandidates: outlineResult.candidates,
    rejectedCount: proseResult.rejectedCount + outlineResult.rejectedCount,
  };
}
