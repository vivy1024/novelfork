import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import type { DiagnosticExplanation } from "../../handlers/diagnostic-explanation.js";
import { explainDisclosureLeak } from "../disclosure/disclosure-state.js";
import { disclosureAtChapter } from "../jingwei/context/visibility-filter.js";
import type { StoryJingweiEntryRecord } from "../jingwei/types.js";
import { createStoryJingweiEntryRepository } from "../jingwei/repositories/entry-repo.js";
import { stripParentheticalSuffix } from "./entity-dictionary.js";
import { queryCurrentNarrativeLedger } from "./ledger.js";
import {
  ignoreKeyString,
  listConsistencyIgnores,
  runSceneChecks,
  SCENE_DEAD_ACTS,
  SCENE_LOCATION_JUMP,
  type ConsistencyIgnoreKey,
  type SceneCheckFinding,
} from "./scene-check.js";
import { readStoryTimeline, type StoryTimeConflict, type StoryTimeConflictKind } from "./story-time.js";
import {
  detectNumericLedgerFindings,
  type NumericLedgerFinding,
  type NumericLedgerFindingKind,
} from "./numeric-ledger-check.js";
import { loadWorldMap } from "../world-map/store.js";
import { resolveWorldProjection } from "../world-map/world-projection.js";
import type { SpatialContinuityIssue } from "../world-map/spatial-query.js";

/**
 * 经纬 × 叙事记忆 一致性检测（纰漏检测 v1）。
 *
 * 只读两边，不写任何一边：把「设定（经纬 canon）应然」与「现状（叙事记忆
 * 实然）」的分歧摆给作者看。检测器是确定性的纯规则对照，不调用 LLM。
 *
 * 经纬读取走 entry-repo（引擎内正统读法，方向正确）。经纬表存在两套结构
 * （core 完整表 vs 历史简化表），entry-repo 只兼容完整表；检测器对外层
 * try/catch 兜底，旧表结构下静默降级为「无检测结果」，不阻断软提醒。
 */

export type SpatialConsistencyFindingKind =
  | "spatial-unreachable"
  | "spatial-impossible-speed"
  | "spatial-hostile-entry"
  | "spatial-voyage-mismatch";

export type ConsistencyFindingKind =
  | "realm-drift"
  | "orphan-location"
  | "disclosure-leak"
  | SpatialConsistencyFindingKind
  | NumericLedgerFindingKind
  | typeof SCENE_DEAD_ACTS
  | typeof SCENE_LOCATION_JUMP
  | StoryTimeConflictKind;

export interface ConsistencyFinding {
  readonly kind: ConsistencyFindingKind;
  readonly severity: "warning" | "info";
  readonly title: string;
  readonly detail: string;
  readonly entity: string;
  /** 经纬侧的说法。 */
  readonly jingweiValue?: string;
  /** 叙事记忆侧的说法。 */
  readonly memoryValue?: string;
  readonly jingweiEntryId?: string;
  readonly factId?: string;
  /** 叙事记忆侧那条事实的谓词（纠正时要沿用，不能让前端猜）。 */
  readonly memoryPredicate?: string;
  /** 叙事记忆侧那条事实的生效章号，供「看第 X 章」跳转用。 */
  readonly memoryChapter?: number;
  /** 实体索引 id（场景校验给出；忽略键的一部分）。 */
  readonly entityId?: string;
  /** 矛盾出现的章（场景校验：被检查的那一章）。 */
  readonly chapterNumber?: number;
  /** 正文原文句子（场景校验的证据）。 */
  readonly evidenceText?: string;
  /** 地点跳变：本章的地点（蓝图场景的地点，或没有场景时本章首个「所在」）。 */
  readonly sceneLocation?: string;
  /** 空间连续性证据是否完备（用于章后 H8 硬门：路径不可达，或超速且两章均有显式故事时间）。 */
  readonly evidenceComplete?: boolean;
  /**
   * 作者「忽略此条」用的裁决键（检测类型 + 实体 id + 章号 + 记忆事实 id）。
   * 前端原样回传，不自己拼。
   */
  readonly ignoreKey?: ConsistencyIgnoreKey;
  /**
   * 人话层：发生了什么 / 为什么要看 / 建议怎么做。
   *
   * 纪律：前端与叙述者一律转述这三段，不得按 kind 自造文案。
   */
  readonly explanation: DiagnosticExplanation;
}

export interface ConsistencyCheckInput {
  readonly bookId: string;
  readonly asOfChapter?: number;
  /** 场景校验只查这些章（结算后自动检测传本章）；缺省查截至 asOfChapter 的全部章。 */
  readonly sceneChapters?: readonly number[];
  /** 场景校验读正文（证据核对与人物首句）；缺省时地点跳变不报。 */
  readonly loadChapterText?: (chapterNumber: number) => Promise<string | undefined> | string | undefined;
  /** 可信书籍目录（存在时启用世界地图空间连续性检测）。 */
  readonly bookRoot?: string;
  /**
   * 只跑这些检测组；缺省全跑。空间 / 数值 / 故事时间读的是章后结算写入的数据，
   * 写章管线在结算前跳过它们、结算后再补跑，避免读到旧稿或空数据。
   */
  readonly detectors?: readonly ConsistencyDetectorGroup[];
}

export type ConsistencyDetectorGroup = "jingwei" | "scene" | "time" | "disclosure" | "spatial" | "numeric";

/** 依赖章后结算数据（状态流水、角色地图锚点、故事时间锚）的检测组。 */
export const SETTLEMENT_DEPENDENT_DETECTORS: readonly ConsistencyDetectorGroup[] = ["time", "spatial", "numeric"];

export interface ConsistencyCheckResult {
  readonly bookId: string;
  /** 未被作者忽略的检出项。 */
  readonly findings: readonly ConsistencyFinding[];
  /** 作者已标「忽略此条」、本次仍检出的项（供撤销忽略）。 */
  readonly ignored: readonly ConsistencyFinding[];
  readonly summary: string;
}

const REALM_PREDICATES = ["境界", "修为", "职级", "realm", "等级", "修为境界", "实力"];

function normalize(text: string): string {
  return text.trim().replace(/\s+/gu, " ").toLowerCase();
}

function isRealmPredicate(predicate: string): boolean {
  const normalized = normalize(predicate);
  return REALM_PREDICATES.some((keyword) => normalized.includes(normalize(keyword)));
}

function realmValueFrom(fields: Record<string, unknown>): string | undefined {
  const realm = fields.realm ?? fields["realm"] ?? fields.roleType ?? fields["roleType"];
  if (typeof realm === "string" && realm.trim()) return realm.trim();
  return undefined;
}

function statusText(fields: Record<string, unknown>): string {
  const value = fields.status ?? fields["status"];
  return typeof value === "string" ? value : "";
}

function descriptionText(fields: Record<string, unknown>): string {
  const value = fields.description ?? fields["description"];
  return typeof value === "string" ? value : "";
}

/** 检测经纬 characters 的 realm/roleType 设定与叙事记忆 character_state 现状是否一致。 */
export async function detectRealmDrift(storage: StorageDatabase, input: ConsistencyCheckInput): Promise<ConsistencyFinding[]> {
  const entries = (await createStoryJingweiEntryRepository(storage).listByBook(input.bookId))
    .filter((entry) => entry.category === "characters" && entry.status === "confirmed" && entry.lifecycle === "active");
  const ledger = queryCurrentNarrativeLedger(storage, {
    bookId: input.bookId,
    asOfChapter: input.asOfChapter,
    categories: ["character_state"],
    limit: 500,
  });

  const findings: ConsistencyFinding[] = [];
  for (const entry of entries) {
    const realm = realmValueFrom(entry.fields);
    if (!realm) continue;
    const names = new Set([entry.title, ...entry.aliases].map(normalize).filter(Boolean));
    const memoryFacts = ledger.items.filter((fact) =>
      names.has(normalize(fact.subject)) && isRealmPredicate(fact.predicate),
    );
    for (const fact of memoryFacts) {
      if (normalize(fact.object) === normalize(realm)) continue;
      const chapter = fact.validFromChapter ?? fact.sourceChapter;
      const chapterText = chapter !== undefined ? `第 ${chapter} 章` : "近期章节";
      findings.push({
        kind: "realm-drift",
        severity: "warning",
        title: `设定与现状不一致：${entry.title} 的境界/职级`,
        detail: `经纬设定为「${realm}」，叙事记忆当前为「${fact.object}」。需要作者确认改哪一边。`,
        entity: entry.title,
        jingweiValue: realm,
        memoryValue: fact.object,
        jingweiEntryId: entry.id,
        factId: fact.id,
        memoryPredicate: fact.predicate,
        ...(chapter !== undefined ? { memoryChapter: chapter } : {}),
        explanation: {
          whatHappened: `设定里 ${entry.title} 的${fact.predicate}写着「${realm}」，${chapterText}结算出的叙事记忆写着「${fact.object}」，两边对不上。`,
          whyItMatters: "续写时写手读的是叙事记忆的现状。设定与现状分岔后，同一个人物的实力会在不同章节忽高忽低，读者会当成崩设定。",
          suggestedAction: `确认哪一边是对的：正文没写过跌落就把这条记忆纠正为「${realm}」；如果正文真的写了变化，就去经纬把 ${entry.title} 的设定改成「${fact.object}」。抽错人物时可直接作废这条记忆。`,
        },
      });
    }
  }
  return findings;
}

/** 检测叙事记忆 location 事实指向的经纬 locations 是否已废弃/销毁。 */
export async function detectOrphanLocation(storage: StorageDatabase, input: ConsistencyCheckInput): Promise<ConsistencyFinding[]> {
  const locations = (await createStoryJingweiEntryRepository(storage).listByBook(input.bookId))
    .filter((entry) => entry.category === "locations");
  const destroyedNames = new Map<string, string>();
  for (const entry of locations) {
    const haystack = normalize([statusText(entry.fields), descriptionText(entry.fields)].join(" "));
    if (/(毁|废|灭|消失|坍塌|荒废|废弃)/u.test(haystack)) {
      const names = [entry.title, ...entry.aliases].map(normalize).filter(Boolean);
      for (const name of names) destroyedNames.set(name, entry.id);
    }
  }
  if (destroyedNames.size === 0) return [];

  const ledger = queryCurrentNarrativeLedger(storage, {
    bookId: input.bookId,
    asOfChapter: input.asOfChapter,
    categories: ["location"],
    limit: 500,
  });

  const findings: ConsistencyFinding[] = [];
  for (const fact of ledger.items) {
    const objectName = normalize(fact.object);
    const entryId = destroyedNames.get(objectName);
    if (!entryId) continue;
    const chapter = fact.validFromChapter ?? fact.sourceChapter;
    const chapterText = chapter !== undefined ? `第 ${chapter} 章` : "近期章节";
    findings.push({
      kind: "orphan-location",
      severity: "warning",
      title: `当前位置指向已废弃地点：${fact.object}`,
      detail: "叙事记忆里当前位置仍指向经纬中已标记为废弃/销毁的地点，可能存在时间线或地点引用错误。",
      entity: fact.subject,
      memoryValue: fact.object,
      jingweiEntryId: entryId,
      factId: fact.id,
      memoryPredicate: fact.predicate,
      ...(chapter !== undefined ? { memoryChapter: chapter } : {}),
      explanation: {
        whatHappened: `${chapterText}结算出「${fact.subject} ${fact.predicate} ${fact.object}」，但设定里的 ${fact.object} 已标记为废弃/销毁。`,
        whyItMatters: "人物当前位置停在一个按设定已经不存在的地方。续写会继续在这个地点安排场景，时间线和地理关系会一起错下去。",
        suggestedAction: `核对正文：如果人物早已离开，把这条位置纠正为实际所在地；如果这个地点其实还在，就去经纬改掉 ${fact.object} 的废弃状态。地点抽错时直接作废这条记忆。`,
      },
    });
  }
  return findings;
}

function extractEvidenceSnippet(content: string, hitIndex: number, hitLength: number): string {
  const start = Math.max(0, hitIndex - 24);
  const end = Math.min(content.length, hitIndex + hitLength + 36);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < content.length ? "…" : "";
  return `${prefix}${content.slice(start, end).replace(/\s+/gu, " ").trim()}${suffix}`;
}

function collectChapterNumbersForDisclosureScan(storage: StorageDatabase, input: ConsistencyCheckInput): number[] {
  if (input.sceneChapters && input.sceneChapters.length > 0) {
    return [...new Set(input.sceneChapters.filter((ch) => Number.isInteger(ch) && ch >= 1))].sort((a, b) => a - b);
  }
  const chapters = new Set<number>();
  try {
    const rows = storage.sqlite.prepare<{ chapter_number: number }>(`
      SELECT DISTINCT chapter_number FROM narrative_event WHERE book_id = ? AND chapter_number >= 1
      UNION
      SELECT DISTINCT source_chapter AS chapter_number FROM narrative_fact WHERE book_id = ? AND source_chapter >= 1
    `).all(input.bookId, input.bookId);
    for (const row of rows) {
      if (typeof row.chapter_number === "number" && Number.isInteger(row.chapter_number) && row.chapter_number >= 1) {
        if (input.asOfChapter === undefined || row.chapter_number <= input.asOfChapter) {
          chapters.add(row.chapter_number);
        }
      }
    }
  } catch {
    // 无事件/事实表时兜底用 asOfChapter
  }
  if (chapters.size === 0 && input.asOfChapter !== undefined && input.asOfChapter >= 1) {
    chapters.add(Math.trunc(input.asOfChapter));
  }
  return [...chapters].sort((a, b) => a - b);
}

/**
 * 两字常用称谓/泛称停用表：这类词在仙侠/玄幻正文里几乎每章都出现，
 * 作为隐藏设定的标题或别名时单独命中不构成越界证据，直接不参与扫描。
 */
export const DISCLOSURE_COMMON_TWO_CHAR_TERMS: ReadonlySet<string> = new Set([
  "天道", "魔尊", "宗门", "师尊", "陛下", "大人", "长老", "掌门", "仙人", "魔族", "妖族", "皇帝", "太子", "公主",
  "少爷", "小姐", "师父", "师傅", "师兄", "师姐", "师妹", "师弟", "宗主", "城主", "家主", "族长", "道友", "前辈",
  "晚辈", "老祖", "仙尊", "神尊", "魔王", "妖王", "天帝", "神明", "仙界", "魔界", "人间", "天庭", "皇宫", "朝廷",
  "江湖", "门派", "弟子", "圣女", "圣子", "殿下", "娘娘", "王爷", "将军", "先生", "夫人", "老爷", "公子", "天地",
]);

/** 弱词（两字词）命中时，在命中处前后这么多字内找条目的其他特征词作为佐证。 */
const DISCLOSURE_CONTEXT_WINDOW = 40;

type DisclosureTermStrength = "strong" | "weak";

interface DisclosureTermHit {
  readonly term: string;
  readonly index: number;
  readonly severity: "warning" | "info";
}

/** 三字及以上为强词；两字且不在停用表为弱词；其余不参与。 */
function classifyDisclosureTerm(term: string): DisclosureTermStrength | undefined {
  const length = [...term].length;
  if (length >= 3) return "strong";
  if (length === 2 && !DISCLOSURE_COMMON_TWO_CHAR_TERMS.has(term)) return "weak";
  return undefined;
}

function indexesOf(content: string, term: string): number[] {
  const result: number[] = [];
  let from = 0;
  while (from <= content.length) {
    const index = content.indexOf(term, from);
    if (index === -1) break;
    result.push(index);
    from = index + term.length;
  }
  return result;
}

/**
 * 在正文中找隐藏设定的命中：
 * - 强词（≥3 字）命中即 warning；
 * - 弱词（两字、非常用词）命中处附近出现该条目其他特征词（其他标题/别名/关键词）时 warning，否则 info；
 * - 停用表里的两字词与单字词不参与。
 * 强词优先；都没有时返回 undefined。
 */
function findDisclosureHit(
  content: string,
  terms: readonly string[],
  featureWords: readonly string[],
): DisclosureTermHit | undefined {
  const strong: string[] = [];
  const weak: string[] = [];
  for (const term of terms) {
    const strength = classifyDisclosureTerm(term);
    if (strength === "strong") strong.push(term);
    else if (strength === "weak") weak.push(term);
  }
  for (const term of strong) {
    const index = content.indexOf(term);
    if (index !== -1) return { term, index, severity: "warning" };
  }
  let infoHit: DisclosureTermHit | undefined;
  for (const term of weak) {
    const others = featureWords.filter((word) => word !== term && [...word].length >= 2 && !word.includes(term));
    for (const index of indexesOf(content, term)) {
      const windowText = content.slice(
        Math.max(0, index - DISCLOSURE_CONTEXT_WINDOW),
        Math.min(content.length, index + term.length + DISCLOSURE_CONTEXT_WINDOW),
      );
      if (others.some((word) => windowText.includes(word))) return { term, index, severity: "warning" };
      infoHit ??= { term, index, severity: "info" };
    }
  }
  return infoHit;
}

/**
 * 确定性未披露设定越界扫描（disclosure-leak）：
 * 仅扫描作者显式设了可见窗口且在对应章处于 hidden 态的经纬条目，按标题（去括号）与别名做字面匹配：
 * 三字及以上直接报 warning；两字词须不在常用词停用表里，且命中处附近有条目其他特征词才报 warning，否则降为 info。
 * 传闻期（rumored）与已揭示（revealed）均不报；无 loadChapterText 时直接跳过。
 */
export async function detectDisclosureLeaks(
  storage: StorageDatabase,
  input: {
    readonly bookId: string;
    readonly chapters: readonly number[];
    readonly loadChapterText?: (chapterNumber: number) => Promise<string | undefined> | string | undefined;
    readonly bookRoot?: string;
  },
): Promise<Omit<ConsistencyFinding, "ignoreKey">[]> {
  if (!input.loadChapterText || input.chapters.length === 0) return [];
  let entries: StoryJingweiEntryRecord[] = [];
  try {
    entries = (await createStoryJingweiEntryRepository(storage).listByBook(input.bookId))
      .filter((entry) => entry.lifecycle === "active" && entry.status === "confirmed");
  } catch {
    entries = [];
  }
  let mapLocationsWithOverride: Array<{
    readonly id: string;
    readonly name: string;
    readonly rumoredFromChapter?: number;
    readonly revealedFromChapter?: number;
  }> = [];
  if (input.bookRoot?.trim()) {
    try {
      const loaded = await loadWorldMap(input.bookRoot);
      mapLocationsWithOverride = loaded.map.locations
        .filter((loc) => !loc.jingweiEntryId && loc.disclosure !== undefined)
        .map((loc) => ({
          id: loc.id,
          name: loc.name,
          ...(loc.disclosure!.rumoredFromChapter !== undefined ? { rumoredFromChapter: loc.disclosure!.rumoredFromChapter } : {}),
          ...(loc.disclosure!.revealedFromChapter !== undefined ? { revealedFromChapter: loc.disclosure!.revealedFromChapter } : {}),
        }));
    } catch {
      mapLocationsWithOverride = [];
    }
  }
  if (entries.length === 0 && mapLocationsWithOverride.length === 0) return [];

  const findings: Omit<ConsistencyFinding, "ignoreKey">[] = [];
  for (const chapter of input.chapters) {
    if (!Number.isInteger(chapter) || chapter < 1) continue;
    const hiddenEntries = entries.filter((entry) => {
      const res = disclosureAtChapter(entry, chapter);
      return res.source === "override" && !res.retired && res.state === "hidden";
    });
    const hiddenMapLocs = mapLocationsWithOverride.filter((loc) => {
      const res = disclosureAtChapter({
        visibilityRule: {
          type: "tracked",
          ...(loc.rumoredFromChapter !== undefined ? { rumoredFromChapter: loc.rumoredFromChapter } : {}),
          ...(loc.revealedFromChapter !== undefined ? { visibleAfterChapter: loc.revealedFromChapter } : {}),
        },
      }, chapter);
      return res.source === "override" && !res.retired && res.state === "hidden";
    });
    if (hiddenEntries.length === 0 && hiddenMapLocs.length === 0) continue;
    const content = await input.loadChapterText(chapter);
    if (!content || !content.trim()) continue;

    for (const entry of hiddenEntries) {
      const disclosure = disclosureAtChapter(entry, chapter);
      const baseTitle = (stripParentheticalSuffix(entry.title) || entry.title).trim();
      const candidates = [...new Set([baseTitle, ...entry.aliases.map((a) => a.trim())])].filter(Boolean);
      const featureWords = [
        ...candidates,
        ...(entry.visibilityRule.keywords ?? []).map((keyword) => keyword.trim()).filter(Boolean),
      ];
      const hit = findDisclosureHit(content, candidates, featureWords);
      if (!hit) continue;
      findings.push({
        kind: "disclosure-leak",
        severity: hit.severity,
        title: `未披露设定提前出现：${entry.title}`,
        detail: hit.severity === "warning"
          ? `第 ${chapter} 章正文命中了作者设为隐藏状态的设定「${entry.title}」（命中「${hit.term}」）。`
          : `第 ${chapter} 章正文出现了「${hit.term}」，与隐藏设定「${entry.title}」同名，但附近没有该设定的其他特征词，可能只是同字面的普通用法。`,
        entity: entry.title,
        jingweiEntryId: entry.id,
        entityId: entry.id,
        chapterNumber: chapter,
        evidenceText: extractEvidenceSnippet(content, hit.index, hit.term.length),
        explanation: explainDisclosureLeak({
          title: entry.title,
          chapter,
          ...(disclosure.visibleAfterChapter !== undefined ? { visibleAfterChapter: disclosure.visibleAfterChapter } : {}),
          ...(disclosure.rumoredFromChapter !== undefined ? { rumoredFromChapter: disclosure.rumoredFromChapter } : {}),
          hitText: hit.term,
        }),
      });
    }

    for (const loc of hiddenMapLocs) {
      const hit = findDisclosureHit(content, [loc.name.trim()], []);
      if (!hit) continue;
      const term = hit.term;
      const hitIndex = hit.index;
      findings.push({
        kind: "disclosure-leak",
        severity: hit.severity,
        title: `未披露地图地点提前出现：${loc.name}`,
        detail: `第 ${chapter} 章正文命中了地图中设为隐藏状态的地点「${loc.name}」。`,
        entity: loc.name,
        entityId: `maploc:${loc.id}`,
        chapterNumber: chapter,
        evidenceText: extractEvidenceSnippet(content, hitIndex, term.length),
        explanation: explainDisclosureLeak({
          title: loc.name,
          chapter,
          ...(loc.revealedFromChapter !== undefined ? { visibleAfterChapter: loc.revealedFromChapter } : {}),
          ...(loc.rumoredFromChapter !== undefined ? { rumoredFromChapter: loc.rumoredFromChapter } : {}),
          hitText: term,
        }),
      });
    }
  }
  return findings;
}

/** 忽略键：检测类型 + 实体 id + 章号 + 记忆事实 id。旧检测器没有实体 id 时退回经纬条目 / 名字。 */
export function consistencyIgnoreKeyOf(finding: Omit<ConsistencyFinding, "ignoreKey">): ConsistencyIgnoreKey {
  return {
    kind: finding.kind,
    entityId: finding.entityId ?? (finding.jingweiEntryId ? `entry:${finding.jingweiEntryId}` : `name:${finding.entity}`),
    chapterNumber: finding.chapterNumber ?? finding.memoryChapter ?? 0,
    factId: finding.factId ?? "",
  };
}

function fromSceneFinding(finding: SceneCheckFinding): Omit<ConsistencyFinding, "ignoreKey"> {
  return {
    kind: finding.kind,
    severity: finding.severity,
    title: finding.title,
    detail: finding.detail,
    entity: finding.entity,
    entityId: finding.entityId,
    ...(finding.jingweiEntryId ? { jingweiEntryId: finding.jingweiEntryId } : {}),
    chapterNumber: finding.chapterNumber,
    evidenceText: finding.evidenceText,
    factId: finding.factId,
    memoryChapter: finding.memoryChapter,
    memoryPredicate: finding.memoryPredicate,
    memoryValue: finding.memoryValue,
    ...(finding.sceneLocation ? { sceneLocation: finding.sceneLocation } : {}),
    explanation: finding.explanation,
  };
}

function mapSpatialIssueKind(kind: SpatialContinuityIssue["kind"]): SpatialConsistencyFindingKind {
  switch (kind) {
    case "unreachable-travel":
      return "spatial-unreachable";
    case "impossible-travel-speed":
      return "spatial-impossible-speed";
    case "hostile-territory-entry":
      return "spatial-hostile-entry";
    case "spatial-voyage-mismatch":
      return "spatial-voyage-mismatch";
  }
}

export function explainSpatialIssue(issue: SpatialContinuityIssue): DiagnosticExplanation {
  if (issue.kind === "unreachable-travel") {
    return {
      whatHappened: `「${issue.characterName}」第 ${issue.fromChapter} 章在「${issue.fromLocationName}」，第 ${issue.toChapter} 章出现在「${issue.toLocationName}」，但两地之间在世界地图上没有可通行路线。${issue.detail}`,
      whyItMatters: "角色跨过了地图上被封锁或完全断开的地理阻隔，读者会感到明显的空间穿帮。",
      suggestedAction: "在正文补足借道/传送/突破封锁的交代，或在世界地图中补全两地间的通行路线；若属于特殊剧情可点「忽略此条」。",
    };
  }
  if (issue.kind === "impossible-travel-speed") {
    const hoursInfo = issue.shortestPathHours !== undefined
      ? `（地图最短通行约需 ${issue.shortestPathHours} 小时${issue.storyDeltaHours !== undefined ? `，剧情间隔仅约 ${issue.storyDeltaHours} 小时` : ""}）`
      : "";
    return {
      whatHappened: `「${issue.characterName}」从第 ${issue.fromChapter} 章的「${issue.fromLocationName}」抵达第 ${issue.toChapter} 章的「${issue.toLocationName}」耗时不足${hoursInfo}：${issue.detail}`,
      whyItMatters: "行程时间与地图里程不匹配，会形成「跨章瞬移」观感，破坏世界尺度感。",
      suggestedAction: `在正文拉长旅途时间过渡（建议至少预留 ${issue.suggestedMinHours ?? issue.shortestPathHours ?? "合理"} 小时）或交代高速交通/传送手段，或在地图里校正路段里程与速度。`,
    };
  }
  return {
    whatHappened: `「${issue.characterName}」在第 ${issue.toChapter} 章进入敌对势力控制区「${issue.toLocationName}」：${issue.detail}`,
    whyItMatters: "角色踏入交战或敌对势力的领地却没有潜行/停战/乔装等前提交代，容易让势力格局显得儿戏。",
    suggestedAction: "核对正文是否已交代潜入、伪装或势力关系缓和；若已有合理铺垫，可点「忽略此条」。",
  };
}

/** 世界地图空间连续性体检 → ConsistencyFinding（只读，不修改地图）。 */
export async function detectSpatialFindings(
  storage: StorageDatabase,
  input: ConsistencyCheckInput,
): Promise<Omit<ConsistencyFinding, "ignoreKey">[]> {
  if (!input.bookRoot?.trim()) return [];
  const loaded = await loadWorldMap(input.bookRoot);
  if (loaded.revision === null || loaded.map.locations.length === 0) return [];
  const projection = await resolveWorldProjection({
    map: loaded.map,
    storage,
    bookId: input.bookId,
    ...(input.asOfChapter !== undefined ? { asOfChapter: input.asOfChapter } : {}),
  });
  const targetChapters = input.sceneChapters && input.sceneChapters.length > 0 ? new Set(input.sceneChapters) : null;
  const findings: Omit<ConsistencyFinding, "ignoreKey">[] = [];
  for (const issue of projection.continuity.issues) {
    if (targetChapters && !targetChapters.has(issue.toChapter)) continue;
    const mappedKind = mapSpatialIssueKind(issue.kind);
    // 证据完备判定（H8 硬门前置）：unreachable-travel 始终完备；impossible-travel-speed 仅在有明确剧情时间差（storyDeltaHours）时完备。
    const evidenceComplete = issue.kind === "unreachable-travel"
      || (issue.kind === "impossible-travel-speed" && issue.storyDeltaHours !== undefined);
    findings.push({
      kind: mappedKind,
      severity: issue.kind === "hostile-territory-entry" ? "info" : "warning",
      title: `空间连续性异常：${issue.characterName}（${issue.fromLocationName} → ${issue.toLocationName}）`,
      detail: issue.detail,
      entity: issue.characterName,
      entityId: `spatial:${issue.characterName}:${issue.fromLocationId}->${issue.toLocationId}`,
      chapterNumber: issue.toChapter,
      memoryChapter: issue.fromChapter,
      sceneLocation: issue.toLocationName,
      evidenceComplete,
      explanation: explainSpatialIssue(issue),
    });
  }
  return findings;
}

function fromNumericLedgerFinding(finding: NumericLedgerFinding): Omit<ConsistencyFinding, "ignoreKey"> {
  return {
    kind: finding.kind,
    severity: finding.severity,
    title: finding.title,
    detail: finding.detail,
    entity: finding.entity,
    entityId: finding.entityId,
    chapterNumber: finding.chapterNumber,
    memoryPredicate: finding.memoryPredicate,
    memoryValue: finding.memoryValue,
    ...(finding.evidenceText ? { evidenceText: finding.evidenceText } : {}),
    explanation: finding.explanation,
  };
}

/** 故事时间矛盾 → 体检项（忽略键：实体 id 用 time:<人物>，记忆事实 id 用时间锚 id）。 */
export function fromStoryTimeConflict(conflict: StoryTimeConflict): Omit<ConsistencyFinding, "ignoreKey"> {
  return {
    kind: conflict.kind,
    severity: conflict.severity,
    title: conflict.title,
    detail: conflict.detail,
    entity: conflict.entity,
    entityId: `time:${conflict.entity}`,
    chapterNumber: conflict.chapterNumber,
    evidenceText: conflict.evidenceText,
    factId: conflict.anchorId,
    memoryChapter: conflict.otherChapter,
    explanation: conflict.explanation,
  };
}

export async function runConsistencyCheck(storage: StorageDatabase, input: ConsistencyCheckInput): Promise<ConsistencyCheckResult> {
  const enabled = (group: ConsistencyDetectorGroup): boolean => !input.detectors || input.detectors.includes(group);
  let jingweiFindings: ConsistencyFinding[] = [];
  if (enabled("jingwei")) try {
    jingweiFindings = [
      ...(await detectRealmDrift(storage, input)),
      ...(await detectOrphanLocation(storage, input)),
    ];
  } catch {
    // 经纬旧表结构缺列时 entry-repo 会失败；一致性检测是软提醒，静默降级。
    jingweiFindings = [];
  }
  let sceneFindings: Omit<ConsistencyFinding, "ignoreKey">[] = [];
  if (enabled("scene")) try {
    sceneFindings = (await runSceneChecks(storage, {
      bookId: input.bookId,
      ...(input.asOfChapter !== undefined ? { asOfChapter: input.asOfChapter } : {}),
      ...(input.sceneChapters ? { chapters: input.sceneChapters } : {}),
      ...(input.loadChapterText ? { loadChapterText: input.loadChapterText } : {}),
    })).map(fromSceneFinding);
  } catch {
    // 场景校验只提示不拦截；读失败时按「未检出」降级，不影响经纬侧检测。
    sceneFindings = [];
  }
  let timeFindings: Omit<ConsistencyFinding, "ignoreKey">[] = [];
  if (enabled("time")) try {
    timeFindings = readStoryTimeline(storage, input.bookId, input.asOfChapter).conflicts
      .filter((conflict) => !input.sceneChapters || input.sceneChapters.includes(conflict.chapterNumber))
      .map(fromStoryTimeConflict);
  } catch {
    // 时间线读失败按「未检出」降级。
    timeFindings = [];
  }
  let disclosureFindings: Omit<ConsistencyFinding, "ignoreKey">[] = [];
  if (enabled("disclosure")) try {
    const scanChapters = collectChapterNumbersForDisclosureScan(storage, input);
    disclosureFindings = await detectDisclosureLeaks(storage, {
      bookId: input.bookId,
      chapters: scanChapters,
      loadChapterText: input.loadChapterText,
      ...(input.bookRoot ? { bookRoot: input.bookRoot } : {}),
    });
  } catch {
    disclosureFindings = [];
  }
  let spatialFindings: Omit<ConsistencyFinding, "ignoreKey">[] = [];
  if (enabled("spatial")) try {
    spatialFindings = await detectSpatialFindings(storage, input);
  } catch {
    spatialFindings = [];
  }
  let numericFindings: Omit<ConsistencyFinding, "ignoreKey">[] = [];
  if (enabled("numeric")) try {
    numericFindings = detectNumericLedgerFindings(storage, {
      bookId: input.bookId,
      ...(input.asOfChapter !== undefined ? { asOfChapter: input.asOfChapter } : {}),
      ...(input.sceneChapters ? { chapters: input.sceneChapters } : {}),
    }).map(fromNumericLedgerFinding);
  } catch {
    numericFindings = [];
  }
  let ignoredKeys: Set<string>;
  try {
    ignoredKeys = new Set(listConsistencyIgnores(storage, input.bookId).map(ignoreKeyString));
  } catch {
    ignoredKeys = new Set();
  }
  const findings: ConsistencyFinding[] = [];
  const ignored: ConsistencyFinding[] = [];
  for (const raw of [...jingweiFindings, ...sceneFindings, ...timeFindings, ...disclosureFindings, ...spatialFindings, ...numericFindings]) {
    const finding: ConsistencyFinding = { ...raw, ignoreKey: consistencyIgnoreKeyOf(raw) };
    (ignoredKeys.has(ignoreKeyString(finding.ignoreKey!)) ? ignored : findings).push(finding);
  }
  const ignoredNote = ignored.length > 0 ? `另有 ${ignored.length} 处已被你标为忽略。` : "";
  return {
    bookId: input.bookId,
    findings,
    ignored,
    summary: findings.length === 0
      ? `经纬设定、叙事记忆现状、场景衔接与故事时间未发现纰漏。${ignoredNote}`
      : `发现 ${findings.length} 处设定、现状、场景衔接或故事时间上的可能矛盾。${ignoredNote}`,
  };
}

export interface ChapterSceneCheckInput {
  readonly bookId: string;
  readonly chapterNumber: number;
  /** 本章正文（结算时手上就有）。 */
  readonly content: string;
  /** 可信书籍目录（存在时同时检查世界地图里隐藏地点的越界）。 */
  readonly bookRoot?: string;
}

export interface ChapterSceneCheckResult {
  /** 未被作者忽略的检出项数。 */
  readonly found: number;
  /** 作者已忽略、本次仍检出的项数。 */
  readonly ignored: number;
  /** 结算结果里展示的一行摘要。 */
  readonly summary: string;
}

/**
 * 结算后自动检测：只查本章，用本章新状态对照截至上一章的状态。
 * 只读、只提示；结果不落盘，作者在叙事体检面板里查看与处置。
 */
export async function runChapterSceneCheck(storage: StorageDatabase, input: ChapterSceneCheckInput): Promise<ChapterSceneCheckResult> {
  const sceneRaw = (await runSceneChecks(storage, {
    bookId: input.bookId,
    chapters: [input.chapterNumber],
    loadChapterText: (chapter) => (chapter === input.chapterNumber ? input.content : undefined),
  })).map(fromSceneFinding);
  let disclosureRaw: Omit<ConsistencyFinding, "ignoreKey">[] = [];
  try {
    disclosureRaw = await detectDisclosureLeaks(storage, {
      bookId: input.bookId,
      chapters: [input.chapterNumber],
      loadChapterText: (chapter) => (chapter === input.chapterNumber ? input.content : undefined),
      ...(input.bookRoot?.trim() ? { bookRoot: input.bookRoot } : {}),
    });
  } catch {
    disclosureRaw = [];
  }
  // 弱词（两字别名）无佐证的 info 级越界只留在叙事体检面板里，不进结算告警，避免每章刷屏。
  const raw = [...sceneRaw, ...disclosureRaw.filter((finding) => finding.severity === "warning")];
  const ignoredKeys = new Set(listConsistencyIgnores(storage, input.bookId).map(ignoreKeyString));
  const ignored = raw.filter((finding) => ignoredKeys.has(ignoreKeyString(consistencyIgnoreKeyOf(finding)))).length;
  const found = raw.length - ignored;
  return {
    found,
    ignored,
    summary: found > 0
      ? `场景校验：发现 ${found} 处可能矛盾，详见叙事体检。`
      : "场景校验：未发现死亡后行动、地点跳变或未披露设定越界。",
  };
}
