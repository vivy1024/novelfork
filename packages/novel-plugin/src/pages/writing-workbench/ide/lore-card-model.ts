/**
 * 设定卡派生模型（纯函数，零组件依赖）。
 *
 * 卡面纪律：每张卡只放 1. 名称；2. 唯一角标（角色取「角色定位」，设定取分类）；
 * 3. 一行状态；4. 关键进度（声线确认数、最近出场章、久未出场标「冷」）。
 * 只用已有结构化数据，缺哪项就不显示哪项；正文碎句、别名、长标签不上卡面。
 *
 * 这里是「设定与地图」统一浏览器与旧作品基础侧栏共用的唯一推导源。
 */

import type { WorkbenchResourceNode } from "../useWorkbenchResources";
import type { CharacterKernelSummary } from "../character-kernel-client";
import { pacingChapters } from "../../../engine/pacing-profile/profile";
import type { PacingProfile } from "../../../engine/pacing-profile/types";
import { CATEGORY_META, normalizeCategory, type JingweiCategory } from "../../../engine/jingwei/unified-categories";
import type { NarrativeEntityInfo } from "../../../engine/narrative-taxonomy/narrative-structure";
import {
  CHARACTER_VOICE_FIELD_KEYS,
  parseCharacterVoice,
  type CharacterVoiceFieldStatus,
} from "../../../engine/writing-layers/character-voice";
import {
  AFFILIATION_SLOT,
  DEPARTURE_LEFT,
  DEPARTURE_SLOT,
  LIFE_DEAD,
  LIFE_SLOT,
  LOCATION_SLOT,
  REALM_SLOT,
  canonicalizeStatePredicate,
} from "../../../engine/narrative-memory/state-predicate";

/** `/narrative-memory/facts` 当前台账里的一条事实；只声明卡面用到的字段。 */
export interface EntityFactLite {
  id?: string;
  subject: string;
  predicate: string;
  object: string;
  category?: string;
  evidenceText?: string;
  sourceId?: string;
  /** 事实来源章节；结算产生的事实可作为「出场」证据。 */
  sourceChapter?: number;
  /** 结算回填的经纬条目 id（实体身份链），比按名字匹配可靠。 */
  subjectEntryId?: string;
  validFromChapter?: number;
  validUntilChapter?: number | null;
  /** event=章后结算 / 事件归约；manual=作者手填（不算出场证据）。 */
  sourceType?: string;
}

export function entryCategoryOf(node: WorkbenchResourceNode): JingweiCategory {
  return normalizeCategory(String(node.metadata?.category ?? "unclassified")).category;
}

/** 条目在服务端的主键（`jingwei-entry:<id>` 里的 id）。 */
export function entryNodeIdOf(node: WorkbenchResourceNode): string | undefined {
  const explicit = node.metadata?.entryId;
  if (typeof explicit === "string" && explicit) return explicit;
  const prefix = "jingwei-entry:";
  return node.id.startsWith(prefix) ? node.id.slice(prefix.length) : undefined;
}

export function nodeAliasesOf(node: WorkbenchResourceNode): string[] {
  return Array.isArray(node.metadata?.aliases)
    ? node.metadata.aliases.filter((alias): alias is string => typeof alias === "string" && alias.trim().length > 0)
    : [];
}

function pushTo<T>(map: Map<string, T[]>, key: string, value: T): void {
  const bucket = map.get(key);
  if (bucket) bucket.push(value);
  else map.set(key, [value]);
}

/** 按实体身份链 + 标题 + 别名把事实索引到条目节点（去重）。 */
export function factsForNodeOf(
  node: WorkbenchResourceNode,
  entryId: string | undefined,
  index: { readonly byEntryId: ReadonlyMap<string, readonly EntityFactLite[]>; readonly bySubject: ReadonlyMap<string, readonly EntityFactLite[]> },
): readonly EntityFactLite[] {
  const seen = new Set<EntityFactLite>();
  const add = (list: readonly EntityFactLite[] | undefined) => {
    for (const fact of list ?? []) seen.add(fact);
  };
  if (entryId) add(index.byEntryId.get(entryId));
  add(index.bySubject.get(node.title.trim()));
  for (const alias of nodeAliasesOf(node)) add(index.bySubject.get(alias.trim()));
  return [...seen];
}

/** 事实索引：按条目 id 与主体名两路。 */
export function indexFacts(facts: readonly EntityFactLite[]): {
  readonly byEntryId: ReadonlyMap<string, readonly EntityFactLite[]>;
  readonly bySubject: ReadonlyMap<string, readonly EntityFactLite[]>;
} {
  const byEntryId = new Map<string, EntityFactLite[]>();
  const bySubject = new Map<string, EntityFactLite[]>();
  for (const fact of facts) {
    if (fact.subjectEntryId) pushTo(byEntryId, fact.subjectEntryId, fact);
    if (fact.subject) pushTo(bySubject, fact.subject.trim(), fact);
  }
  return { byEntryId, bySubject };
}

function bracketsBalanced(text: string): boolean {
  for (const [open, close] of BRACKET_PAIRS) {
    let depth = 0;
    for (const char of text) {
      if (char === open) depth += 1;
      else if (char === close) depth -= 1;
      if (depth < 0) return false;
    }
    if (depth !== 0) return false;
  }
  return true;
}

/**
 * 能独立读懂的一行短文本才上卡面；从正文截下来的半句（括号不配对、以标点或省略号起止、
 * 一格里塞了几句话）和超长文本返回 null，留给详情页。
 */
export function cardReadableText(raw: unknown, maxChars: number): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.replace(/\s+/gu, " ").trim().replace(/[。.]$/u, "");
  if (!text) return null;
  if (Array.from(text).length > maxChars) return null;
  if (/[。！？；!?;]/u.test(text)) return null;
  if (/^[，、。；：,.;:！？!?）)\]】」』》”’…—\-·]/u.test(text)) return null;
  if (/(?:[，、,：:；;（(【[「『《“‘—\-]|…|\.\.)$/u.test(text)) return null;
  if (!bracketsBalanced(text)) return null;
  return text;
}

function factChapter(fact: EntityFactLite): number {
  return fact.validFromChapter ?? fact.sourceChapter ?? 0;
}

/** 状态值超过这个长度就不是「状态」而是一句话，留给详情页。 */
const STATUS_VALUE_MAX_CHARS = 24;
/** 角标只放短词（主角 / 反派 / 师尊）；写成一句话的定位不上卡面。 */
const BADGE_MAX_CHARS = 6;
const PREDICATE_LABEL_MAX_CHARS = 6;
const CAST_CELL_MAX_CHARS = 16;

/** 状态类谓词的先后：当前状态 → 位置 → 伤势 → 境界；数字越小越靠前。 */
const STATUS_PREDICATE_RANK = new Map<string, number>([
  ["状态", 0],
  ["当前状态", 0],
  ["处境", 0],
  ["位置", 1],
  ["所在", 1],
  ["所在地", 1],
  ["地点", 1],
  ["伤势", 2],
  ["伤情", 2],
  ["境界", 3],
]);
/** 结算归约出的状态 / 位置槽位；谓词不在上表时排在最后。 */
const STATUS_FACT_CATEGORIES = new Set(["character_state", "location"]);
/** 这些来源不代表角色在那一章出场（作者手填、设定导入）。 */
const NON_APPEARANCE_SOURCE_TYPES = new Set(["manual", "jingwei", "import", "runtime-state"]);

const BRACKET_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["（", "）"], ["(", ")"], ["【", "】"], ["[", "]"], ["「", "」"], ["『", "』"], ["《", "》"], ["“", "”"], ["‘", "’"],
];

/** 久未出场的阈值（章）：读者记忆窗口 readerMemoryWords 按本书每章字数换算（默认 6 万字 ÷ 3000 = 20 章）。 */
export function coldChapterGap(profile?: PacingProfile): number {
  return pacingChapters(profile, "readerMemoryWords");
}

export interface LoreCardFace {
  /** 唯一角标：角色的「角色定位」，设定的分类名。 */
  readonly badge?: string;
  /** 一行状态。 */
  readonly status?: { readonly label: string; readonly value: string };
  /** 声线逐项状态，按字段定义顺序。 */
  readonly voice?: { readonly confirmed: number; readonly total: number; readonly statuses: readonly CharacterVoiceFieldStatus[] };
  readonly lastChapter?: number;
  /** 距当前章的未出场章数；只在达到阈值时给。 */
  readonly coldGap?: number;
}

function statusFromFacts(facts: readonly EntityFactLite[]): LoreCardFace["status"] {
  let best: { rank: number; chapter: number; label: string; value: string } | null = null;
  for (const fact of facts) {
    const predicate = fact.predicate.trim();
    const rank = STATUS_PREDICATE_RANK.get(predicate)
      ?? (fact.category && STATUS_FACT_CATEGORIES.has(fact.category) ? STATUS_PREDICATE_RANK.size : undefined);
    if (rank === undefined) continue;
    const value = cardReadableText(fact.object, STATUS_VALUE_MAX_CHARS);
    if (!value) continue;
    const label = cardReadableText(predicate, PREDICATE_LABEL_MAX_CHARS) ?? (fact.category === "location" ? "位置" : "状态");
    const chapter = factChapter(fact);
    if (!best || rank < best.rank || (rank === best.rank && chapter > best.chapter)) {
      best = { rank, chapter, label, value };
    }
  }
  return best ? { label: best.label, value: best.value } : undefined;
}

function kernelText(kernel: CharacterKernelSummary | undefined, key: string): string | null {
  const value = kernel?.fields[key];
  return typeof value === "string" ? cardReadableText(value, STATUS_VALUE_MAX_CHARS) : null;
}

/** 声线权威源是角色条目 fields.voice；没有声线记录或数据损坏时不显示进度。 */
function voiceProgress(fields: unknown): LoreCardFace["voice"] {
  if (!fields || typeof fields !== "object") return undefined;
  const raw = (fields as Record<string, unknown>).voice;
  if (raw === undefined || raw === null) return undefined;
  try {
    const voice = parseCharacterVoice(raw);
    const statuses = CHARACTER_VOICE_FIELD_KEYS.map((key) => voice.fields[key].status);
    return { confirmed: statuses.filter((status) => status === "confirmed").length, total: statuses.length, statuses };
  } catch {
    return undefined;
  }
}

export function lastAppearanceOf(entity: NarrativeEntityInfo | undefined, facts: readonly EntityFactLite[]): number | undefined {
  let last = entity?.lastChapter ?? 0;
  for (const fact of facts) {
    if (fact.sourceType && NON_APPEARANCE_SOURCE_TYPES.has(fact.sourceType)) continue;
    if (typeof fact.sourceChapter === "number" && fact.sourceChapter > last) last = fact.sourceChapter;
  }
  return last > 0 ? last : undefined;
}

export function deriveLoreCardFace(input: {
  readonly node: WorkbenchResourceNode;
  readonly isCharacter: boolean;
  readonly facts: readonly EntityFactLite[];
  readonly kernel?: CharacterKernelSummary;
  readonly entity?: NarrativeEntityInfo;
  readonly currentChapter?: number;
  /** 本书节奏档案（冷场阈值）；缺省用规则默认。 */
  readonly pacingProfile?: PacingProfile;
}): LoreCardFace {
  const { node, isCharacter, facts, kernel, entity, currentChapter } = input;
  const fields = node.metadata?.fields && typeof node.metadata.fields === "object"
    ? node.metadata.fields as Record<string, unknown>
    : undefined;

  const badge = isCharacter
    ? cardReadableText(fields?.roleType, BADGE_MAX_CHARS) ?? undefined
    : CATEGORY_META.find((meta) => meta.id === entryCategoryOf(node))?.name;

  let status = statusFromFacts(facts);
  if (!status && isCharacter) {
    const summary = kernelText(kernel, "stateSummary");
    const mood = kernelText(kernel, "emotionalCenter");
    if (summary) status = { label: "状态", value: summary };
    else if (mood) status = { label: "心境", value: mood };
  }
  if (!status && !isCharacter) {
    // 设定条目自己的状态字段；只认中文短语，内部状态码（confirmed 之类）不上界面
    const raw = cardReadableText(fields?.state, STATUS_VALUE_MAX_CHARS) ?? cardReadableText(fields?.status, STATUS_VALUE_MAX_CHARS);
    if (raw && /\p{Script=Han}/u.test(raw)) status = { label: "状态", value: raw };
  }

  const lastChapter = lastAppearanceOf(entity, facts);
  const gap = isCharacter && lastChapter !== undefined && currentChapter !== undefined ? currentChapter - lastChapter : undefined;

  return {
    ...(badge ? { badge } : {}),
    ...(status ? { status } : {}),
    ...(isCharacter ? { voice: voiceProgress(fields) } : {}),
    ...(lastChapter !== undefined ? { lastChapter } : {}),
    ...(gap !== undefined && gap >= coldChapterGap(input.pacingProfile) ? { coldGap: gap } : {}),
  };
}

const VOICE_STATUS_LABEL: Record<CharacterVoiceFieldStatus, string> = {
  confirmed: "已确认",
  "needs-review": "待审",
  missing: "待补充",
};

export function voiceTitleOf(voice: NonNullable<LoreCardFace["voice"]>): string {
  const count = (status: CharacterVoiceFieldStatus) => voice.statuses.filter((item) => item === status).length;
  return `声线 ${voice.total} 项：${VOICE_STATUS_LABEL.confirmed} ${count("confirmed")}，${VOICE_STATUS_LABEL["needs-review"]} ${count("needs-review")}，${VOICE_STATUS_LABEL.missing} ${count("missing")}`;
}

export interface CastRow {
  readonly realm?: string;
  readonly location?: string;
  readonly stance?: string;
  readonly lastChapter?: number;
  /** 存亡：生死槽的归一取值（存活 / 死亡 / 复活），或去向槽的「离场」。 */
  readonly life?: string;
}

export function deriveCastRow(input: {
  readonly facts: readonly EntityFactLite[];
  readonly entity?: NarrativeEntityInfo;
}): CastRow {
  const best = new Map<string, { chapter: number; value: string }>();
  const consider = (slot: string, value: string, chapter: number) => {
    const previous = best.get(slot);
    if (!previous || chapter >= previous.chapter) best.set(slot, { chapter, value });
  };
  for (const fact of input.facts) {
    const canonical = canonicalizeStatePredicate({
      // 没写类别或旧的通用 state 类按人物状态归一；位置类谓词在两类下都能命中
      category: !fact.category || fact.category === "state" ? "character_state" : fact.category,
      predicate: fact.predicate,
      object: fact.object,
    });
    if (!canonical) continue;
    const value = cardReadableText(canonical.value, CAST_CELL_MAX_CHARS);
    if (!value) continue;
    consider(canonical.slot, value, factChapter(fact));
  }
  const life = best.get(LIFE_SLOT);
  const departure = best.get(DEPARTURE_SLOT);
  // 死亡优先于离场；离场晚于最近一次生死记录时显示「离场」
  const lifeValue = life?.value === LIFE_DEAD
    ? LIFE_DEAD
    : departure?.value === DEPARTURE_LEFT && (!life || departure.chapter >= life.chapter)
      ? DEPARTURE_LEFT
      : life?.value;
  const lastChapter = lastAppearanceOf(input.entity, input.facts);
  return {
    ...(best.get(REALM_SLOT) ? { realm: best.get(REALM_SLOT)!.value } : {}),
    ...(best.get(LOCATION_SLOT) ? { location: best.get(LOCATION_SLOT)!.value } : {}),
    ...(best.get(AFFILIATION_SLOT) ? { stance: best.get(AFFILIATION_SLOT)!.value } : {}),
    ...(lastChapter !== undefined ? { lastChapter } : {}),
    ...(lifeValue ? { life: lifeValue } : {}),
  };
}

/** 按最近出场排序；没有出场记录的始终排在最后，同章按名字。 */
export function sortCastRows<T extends { readonly node: WorkbenchResourceNode; readonly row: CastRow }>(
  rows: readonly T[],
  direction: "desc" | "asc",
): T[] {
  return [...rows].sort((left, right) => {
    const a = left.row.lastChapter;
    const b = right.row.lastChapter;
    if (a === undefined && b !== undefined) return 1;
    if (b === undefined && a !== undefined) return -1;
    if (a !== undefined && b !== undefined && a !== b) return direction === "desc" ? b - a : a - b;
    return left.node.title.localeCompare(right.node.title, "zh-CN");
  });
}
