/**
 * 世界地图三源合流投影（阶段 4B）。
 *
 * 经纬（权威名/别名）+ 叙事记忆（narrative_state_change 动态位置流、narrative_relation
 * 角色势力归属与势力外交）+ 世界拓扑（磁盘 world-map.json 静态基线）的唯一现算合流层。
 *
 * 设计红线：
 * - 只读投影，绝不回写磁盘地图或任何数据库表；
 * - 严格不双写：角色位置以 narrative_state_change 现算流为准，作者手标（source=author）
 *   始终最高优先级，老的 derived pin 仅作兜底（兼容旧书）；
 * - 全部外部依赖（经纬条目库 / 故事时间轴 / 实体索引 / 关系图谱）缺表或读取失败时
 *   安全降级为纯磁盘地图投影，绝不抛出；
 * - 同一输入同一输出：不依赖当前时间、不依赖随机数。
 */

import type { StorageDatabase } from "@vivy1024/novelfork-core";

import { loadRelationGraphData } from "../narrative-entity/relation-graph.js";
import { readStoryTimeline } from "../narrative-memory/story-time.js";
import { createStoryJingweiEntryRepository } from "../jingwei/repositories/entry-repo.js";
import { loadLocationDerivedDisclosureInputs } from "../disclosure/derive-disclosure.js";
import {
  resolveDisclosureState,
  type DisclosureOverrideInput,
  type DisclosureResolution,
} from "../disclosure/disclosure-state.js";
import {
  detectSpatialContinuityIssues,
  type SpatialContinuityReport,
} from "./spatial-query.js";
import type {
  CharacterLocationPin,
  FactionStance,
  Pos,
  WorldMapDocument,
} from "./types.js";
import { getChildMaps, getLocationsOnMap } from "./types.js";

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

export interface ProjectedCharacterLocation {
  readonly characterName: string;
  readonly entityId?: string;
  readonly jingweiEntryId?: string;
  readonly locationId: string;
  readonly locationName: string;
  readonly chapterNumber: number;
  readonly storyDay?: number;
  readonly storyDateLabel?: string;
  readonly source: "author" | "narrative-memory" | "derived-pin";
  readonly evidenceText?: string;
  readonly factionId?: string;
  readonly factionName?: string;
  /** v2：该锚点地点的落点图与坐标（无 placement 的托盘地点缺省），供进度条轨迹回放。 */
  readonly mapId?: string;
  readonly pos?: Pos;
}

/**
 * v2 子图探索聚合（§6.3）：以读者视角披露三态统计一张图子树内的地点——
 * 有 revealed → "partial"（父图上的框显示为「部分已探索」）；
 * 全部 revealed 且非空 → "explored"；没有任何非 hidden 地点 → "hidden"（主角视角下不显示框）。
 */
export type MapExplorationState = "hidden" | "partial" | "explored";

export interface ProjectedMapChildFrame {
  readonly childMapId: string;
  readonly name: string;
  readonly representsLocationId?: string;
  readonly exploration: MapExplorationState;
  readonly anchorExtentPresent: boolean;
}

export interface ProjectedMapGroup {
  readonly mapId: string;
  readonly parentMapId?: string;
  readonly locations: ReadonlyArray<{
    readonly locationId: string;
    readonly name: string;
    readonly pos: Pos;
  }>;
  /** 托盘地点（无落点）数量：供 UI 决定托盘徽标，不重复列详情。 */
  readonly trayCount: number;
  readonly childMaps: readonly ProjectedMapChildFrame[];
}

/** 截至投影章正在进行的航程（§3.7：乘员在航程中的位置等于飞船）。 */
export interface ProjectedActiveVoyage {
  readonly voyageId: string;
  readonly name?: string;
  readonly vesselLocationId?: string;
  readonly passengers: readonly string[];
  readonly fromLocationId: string;
  readonly toLocationId: string;
  readonly departChapter: number;
  readonly arriveChapter?: number;
  readonly durationHours?: number;
  /** 0–1 进度（departStoryHours + durationHours 与故事日可推算时）。 */
  readonly progress?: number;
  readonly progressLabel?: string;
}

export interface ProjectedFactionRelation {
  readonly fromFactionId: string;
  readonly toFactionId: string;
  readonly stance: FactionStance;
  readonly note?: string;
  readonly validFromChapter?: number;
  readonly validUntilChapter?: number;
  readonly source: "map-baseline" | "narrative-relation";
  readonly evidenceText?: string;
}

export interface WorldTimelineChapterTick {
  readonly chapterNumber: number;
  readonly storyDay?: number;
  readonly calendarLabel?: string;
  readonly movementCount: number;
}

export interface WorldProjectionDisclosure {
  readonly reader: Readonly<Record<string, DisclosureResolution>>;
  readonly pov?: {
    readonly character: string;
    readonly byLocation: Readonly<Record<string, DisclosureResolution>>;
  };
}

export interface WorldProjectionResult {
  /** 合并了经纬最新名称/简介、叙事记忆动态锚点与动态势力关系后的现算地图快照。 */
  readonly map: WorldMapDocument;
  readonly asOfChapter?: number;
  readonly maxChapter: number;
  readonly currentStoryDay?: number;
  readonly currentCalendarLabel?: string;
  readonly characterPositions: readonly ProjectedCharacterLocation[];
  readonly characterTracks: Readonly<Record<string, readonly ProjectedCharacterLocation[]>>;
  readonly factionRelations: readonly ProjectedFactionRelation[];
  readonly timelineTicks: readonly WorldTimelineChapterTick[];
  readonly continuity: SpatialContinuityReport;
  /** 现算的地点披露三态（读者视角与可选主角视角）；只现算，绝不落盘。 */
  readonly disclosure: WorldProjectionDisclosure;
  /** v2：按图分组的落点与子图探索聚合（§6.3），供地图树/画布直接消费。 */
  readonly byMapId: Readonly<Record<string, ProjectedMapGroup>>;
  /** 截至投影章正在进行的航程。 */
  readonly activeVoyages: readonly ProjectedActiveVoyage[];
  /**
   * 体检输入的可序列化快照：带覆盖参数（角色过滤/容差/出行方式）重算体检时，
   * 用与投影完全一致的上下文重放 detectSpatialContinuityIssues，保证结论可复现。
   */
  readonly continuityContext: {
    readonly chapterStoryDays: Readonly<Record<string, number>>;
    readonly simultaneousChapterPairs: readonly string[];
    readonly characterFactions: Readonly<Record<string, string>>;
  };
  readonly sourcesUsed: {
    readonly jingwei: boolean;
    readonly narrativeState: boolean;
    readonly narrativeRelations: boolean;
    readonly storyTime: boolean;
  };
}

export interface ResolveWorldProjectionInput {
  readonly storage?: StorageDatabase;
  readonly bookId: string;
  readonly map: WorldMapDocument;
  readonly asOfChapter?: number;
  /** 可选：按该角色的知情账与移动流现算主角开荒视角（?pov=）。 */
  readonly povCharacter?: string;
}

// ---------------------------------------------------------------------------
// 匹配工具
// ---------------------------------------------------------------------------

/** 位置类状态流水谓词：所在/位置/抵达/前往 等语义。 */
const LOCATION_FLUENT_PATTERN = /位置|所在|位于|身处|抵达|前往|location|position|place/i;

/** 角色 → 势力隶属类谓词。 */
const MEMBERSHIP_PREDICATE_PATTERN = /隶属|属于|加入|效力|弟子|成员|首领|掌门|宗主|长老|member|belongs|subordinate/i;

const WAR_PATTERN = /enemy|敌|战|仇|宿怨|宣战/i;
const ALLY_PATTERN = /ally|盟|合作|友|结好|同盟/i;
const VASSAL_PATTERN = /vassal|附庸|臣服|臣属|称臣/i;

function tableExists(storage: StorageDatabase, name: string): boolean {
  try {
    return Boolean(storage.sqlite
      .prepare<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name));
  } catch {
    return false;
  }
}

/** 小写折叠比较键：中英文混排名称的稳定比较基础。 */
function keyOf(text: string): string {
  return text.trim().toLowerCase();
}

/**
 * 将一条自由文本地点描述解析为地图地点 id。
 * 优先级：精确 id/名称 > 经纬别名 > 唯一包含匹配。多义返回 null——宁可漏钉也不错钉。
 */
function resolveLocationIdByText(
  locations: readonly WorldMapDocument["locations"][number][],
  text: string,
  aliasIndex: ReadonlyMap<string, string>,
): string | null {
  const needle = text.trim();
  if (!needle) return null;
  const exact = locations.find((loc) => loc.id === needle || keyOf(loc.name) === keyOf(needle));
  if (exact) return exact.id;
  const aliasHit = aliasIndex.get(keyOf(needle));
  if (aliasHit) return aliasHit;
  const contained = locations.filter((loc) => needle.includes(loc.name) || loc.name.includes(needle));
  const unique = [...new Map(contained.map((loc) => [loc.id, loc])).values()];
  return unique.length === 1 ? unique[0]!.id : null;
}

function stanceFromRelationText(text: string): FactionStance | null {
  if (!text.trim()) return null;
  if (WAR_PATTERN.test(text)) return "war";
  if (ALLY_PATTERN.test(text)) return "ally";
  if (VASSAL_PATTERN.test(text)) return "vassal";
  return null;
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/**
 * 现算三源合流投影。任何一源不可用都降级为纯磁盘地图，绝不抛出——
 * 世界地图是写作链路上的增强层，不是硬依赖。
 */
export async function resolveWorldProjection(input: ResolveWorldProjectionInput): Promise<WorldProjectionResult> {
  const { map: baseMap, bookId, asOfChapter } = input;
  const storage = input.storage;

  const sourcesUsed = {
    jingwei: false,
    narrativeState: false,
    narrativeRelations: false,
    storyTime: false,
  };

  // ---- ① 经纬权威名同步（只读投影） -------------------------------------
  let locations = baseMap.locations.map((loc) => ({ ...loc }));
  let factions = baseMap.factions.map((faction) => ({ ...faction }));
  /** 经纬别名（小写）→ 地图地点 id，辅助叙事文本解析。 */
  const aliasIndex = new Map<string, string>();
  /** 经纬条目 id → { title, aliases }，供势力/实体按名映射。 */
  const entryTitleById = new Map<string, string>();
  /** 经纬条目 id → 可见窗口覆写，供现算地点披露三态使用。 */
  const entryOverrideById = new Map<string, DisclosureOverrideInput>();

  if (storage) {
    try {
      const entries = await createStoryJingweiEntryRepository(storage).listByBook(bookId);
      if (entries.length > 0) sourcesUsed.jingwei = true;
      const entryById = new Map(entries.map((entry) => [entry.id, entry]));
      for (const entry of entries) {
        entryTitleById.set(entry.id, entry.title);
        const vr = entry.visibilityRule;
        if (vr && (vr.rumoredFromChapter !== undefined || vr.visibleAfterChapter !== undefined || vr.visibleUntilChapter !== undefined)) {
          entryOverrideById.set(entry.id, {
            ...(vr.rumoredFromChapter !== undefined ? { rumoredFromChapter: vr.rumoredFromChapter } : {}),
            ...(vr.visibleAfterChapter !== undefined ? { visibleAfterChapter: vr.visibleAfterChapter } : {}),
            ...(vr.visibleUntilChapter !== undefined ? { visibleUntilChapter: vr.visibleUntilChapter } : {}),
          });
        }
      }
      const applyProjection = <T extends { id: string; name: string; jingweiEntryId?: string; summary?: string }>(node: T): T => {
        if (!node.jingweiEntryId) return node;
        const entry = entryById.get(node.jingweiEntryId);
        if (!entry) return node;
        const title = entry.title.trim();
        const summary = entry.summaryMd?.trim();
        return {
          ...node,
          ...(title ? { name: title } : {}),
          ...(!node.summary?.trim() && summary ? { summary } : {}),
        };
      };
      locations = locations.map(applyProjection);
      factions = factions.map(applyProjection);
      // 别名索引：挂了经纬条目的地点，其经纬别名（含正名）都能解析回本地点。
      for (const loc of locations) {
        if (!loc.jingweiEntryId) continue;
        const entry = entryById.get(loc.jingweiEntryId);
        if (!entry) continue;
        for (const alias of [entry.title, ...entry.aliases]) {
          const key = keyOf(alias);
          if (key && !aliasIndex.has(key)) aliasIndex.set(key, loc.id);
        }
      }
    } catch {
      // 经纬库不可用：降级为磁盘名，投影继续。
    }
  }

  // ---- ② 故事时间轴 -------------------------------------------------------
  let chapterStoryDays = new Map<number, number>();
  const calendarLabelByChapter = new Map<number, string>();
  const simultaneousChapterPairs = new Set<string>();
  let currentStoryDay: number | undefined;
  let currentCalendarLabel: string | undefined;
  let maxChapter = asOfChapter ?? 0;

  if (storage) {
    try {
      const timeline = readStoryTimeline(storage, bookId, asOfChapter);
      if (timeline.points.length > 0) sourcesUsed.storyTime = true;
      for (const point of timeline.points) {
        // 一章多个时间点时取最后一个（章内时间在章末最充分推进）。
        chapterStoryDays.set(point.chapterNumber, point.storyDay);
        if (point.calendarLabel) calendarLabelByChapter.set(point.chapterNumber, point.calendarLabel);
        maxChapter = Math.max(maxChapter, point.chapterNumber);
      }
      currentStoryDay = timeline.currentDay;
      currentCalendarLabel = timeline.currentLabel;
      // 「与此同时」：simultaneous 锚的章与其前一章同刻。
      for (const point of timeline.points) {
        if (point.kind !== "simultaneous" || point.chapterNumber <= 1) continue;
        const lo = Math.min(point.chapterNumber, point.chapterNumber - 1);
        const hi = Math.max(point.chapterNumber, point.chapterNumber - 1);
        simultaneousChapterPairs.add(`${lo}:${hi}`);
      }
    } catch {
      // 时间轴缺表/损坏：降级，瞬移判定退回仅手填 storyTimeHours 的老行为。
    }
  }

  // ---- ③ 角色位置投影：narrative_state_change 位置流 ----------------------
  interface NarrativeMovement {
    readonly characterName: string;
    readonly entityId: string;
    readonly entryId?: string;
    readonly locationId: string;
    readonly chapterNumber: number;
    readonly rowOrder: number;
    readonly evidenceText?: string;
  }

  /** (characterName\0chapterNumber) → 该章最后一条叙事位置。 */
  const narrativeMovementByKey = new Map<string, NarrativeMovement>();

  if (storage && tableExists(storage, "narrative_state_change")) {
    try {
      const rows = storage.sqlite.prepare<{
        row_order: number;
        entity_id: string;
        fluent: string;
        new_value: string | null;
        chapter_number: number | null;
        evidence_text: string | null;
        canonical_name: string;
        entry_id: string | null;
      }>(`
        SELECT sc.rowid AS row_order, sc.entity_id, sc.fluent, sc.new_value, sc.chapter_number, sc.evidence_text,
               e.canonical_name, e.entry_id
        FROM narrative_state_change sc
        JOIN narrative_entity e ON e.id = sc.entity_id AND e.book_id = sc.book_id
        WHERE sc.book_id = ?
        ORDER BY sc.chapter_number ASC, sc.rowid ASC
      `).all(bookId);
      for (const row of rows) {
        if (!LOCATION_FLUENT_PATTERN.test(row.fluent)) continue;
        const chapter = row.chapter_number;
        if (typeof chapter !== "number" || !Number.isInteger(chapter) || chapter < 1) continue;
        if (asOfChapter !== undefined && chapter > asOfChapter) continue;
        const value = row.new_value?.trim() ?? "";
        if (!value) continue;
        // 按投影后的地名（含经纬改名）与别名解析：叙事文本引用经纬新名也能命中。
        const locationId = resolveLocationIdByText(locations, value, aliasIndex);
        if (!locationId) continue;
        sourcesUsed.narrativeState = true;
        maxChapter = Math.max(maxChapter, chapter);
        const movement: NarrativeMovement = {
          characterName: row.canonical_name,
          entityId: row.entity_id,
          ...(row.entry_id ? { entryId: row.entry_id } : {}),
          locationId,
          chapterNumber: chapter,
          rowOrder: row.row_order,
          ...(row.evidence_text?.trim() ? { evidenceText: row.evidence_text.trim() } : {}),
        };
        narrativeMovementByKey.set(`${movement.characterName}\0${chapter}`, movement);
      }
    } catch {
      // 实体索引缺失/损坏：位置流降级为空，退回纯磁盘 pin。
    }
  }

  // ---- ④ 势力外交与角色归属合流 -------------------------------------------
  const characterFactions = new Map<string, string>();
  const narrativeFactionRelations: ProjectedFactionRelation[] = [];

  if (storage) {
    try {
      const graph = loadRelationGraphData(storage, bookId);
      if (!graph.schemaMissing && graph.relations.length > 0) {
        const entityById = new Map(graph.entities.map((entity) => [entity.id, entity]));
        /** 经纬条目 id 或名称 → 地图势力。 */
        const factionOfEntity = (entityId: string) => {
          const entity = entityById.get(entityId);
          if (!entity) return null;
          if (entity.entryId) {
            const byEntry = factions.find((faction) => faction.jingweiEntryId === entity.entryId);
            if (byEntry) return byEntry;
          }
          return factions.find((faction) => keyOf(faction.name) === keyOf(entity.name)) ?? null;
        };

        for (const relation of graph.relations) {
          const active = (relation.validFrom ?? 0) <= (asOfChapter ?? Number.MAX_SAFE_INTEGER)
            && (relation.validTo === null || relation.validTo > (asOfChapter ?? Number.MAX_SAFE_INTEGER));
          if (!active) continue;
          const subject = entityById.get(relation.subjectId);
          const object = entityById.get(relation.objectId);
          if (!subject || !object) continue;
          const objectFaction = factionOfEntity(relation.objectId);
          const subjectFaction = factionOfEntity(relation.subjectId);

          // 角色 → 势力：隶属类谓词记录角色归属（势力本身不算角色）。
          if (!subjectFaction && objectFaction && MEMBERSHIP_PREDICATE_PATTERN.test(relation.predicate)) {
            sourcesUsed.narrativeRelations = true;
            if (!characterFactions.has(subject.name)) {
              characterFactions.set(subject.name, objectFaction.id);
            }
            continue;
          }

          // 势力 ↔ 势力：外交关系覆盖静态基线。
          if (subjectFaction && objectFaction && subjectFaction.id !== objectFaction.id) {
            const stance = stanceFromRelationText(`${relation.relationKind} ${relation.predicate} ${relation.sentiment ?? ""}`);
            if (!stance) continue;
            sourcesUsed.narrativeRelations = true;
            const shared = {
              stance,
              ...(relation.evidence?.trim() ? { note: relation.evidence.trim().slice(0, 200) } : {}),
              ...(relation.validFrom !== null ? { validFromChapter: relation.validFrom } : {}),
              ...(relation.validTo !== null ? { validUntilChapter: relation.validTo } : {}),
              source: "narrative-relation" as const,
              ...(relation.evidence?.trim() ? { evidenceText: relation.evidence.trim() } : {}),
            };
            narrativeFactionRelations.push({ fromFactionId: subjectFaction.id, toFactionId: objectFaction.id, ...shared });
            // 交战/同盟是双边状态陈述：文本说「两宗结盟」描述的是双方关系本身，
            // 反向基线同样被覆盖，否则单边停战证据挡不住反向旧基线继续报敌对。
            // vassal（附庸/臣服）是严格单向关系，不做对称扩展。
            if (stance === "war" || stance === "ally") {
              narrativeFactionRelations.push({ fromFactionId: objectFaction.id, toFactionId: subjectFaction.id, ...shared });
            }
          }
        }
      }
    } catch {
      // 关系图谱不可用：外交与归属降级为纯静态基线。
    }
  }

  // ---- ⑤ 合并角色锚点：author > narrative-memory > derived-pin ------------
  /** (characterName\0chapterNumber) → 合并后的锚点。 */
  const mergedPinByKey = new Map<string, {
    pin: CharacterLocationPin;
    rank: number; // 3=author 2=narrative-memory 1=derived
    narrative?: NarrativeMovement;
  }>();

  for (const pin of baseMap.characterPins) {
    if (asOfChapter !== undefined && pin.chapterNumber > asOfChapter) {
      maxChapter = Math.max(maxChapter, pin.chapterNumber);
    }
    maxChapter = Math.max(maxChapter, pin.chapterNumber);
    const key = `${pin.characterName}\0${pin.chapterNumber}`;
    const rank = pin.source === "author" ? 3 : 1;
    const existing = mergedPinByKey.get(key);
    if (!existing || rank >= existing.rank) {
      // 同 rank 下保留磁盘先出现者（稳定）；更高 rank 直接覆盖。
      if (!existing || rank > existing.rank) mergedPinByKey.set(key, { pin, rank });
    }
  }

  for (const movement of narrativeMovementByKey.values()) {
    const key = `${movement.characterName}\0${movement.chapterNumber}`;
    const existing = mergedPinByKey.get(key);
    if (existing && existing.rank >= 2) continue; // author 手标或已有叙事流优先，绝不覆盖
    const pin: CharacterLocationPin = {
      id: `pin-nm-ch${movement.chapterNumber}-${movement.entityId.slice(-8)}`,
      characterName: movement.characterName,
      ...(movement.entryId ? { jingweiEntryId: movement.entryId } : {}),
      locationId: movement.locationId,
      chapterNumber: movement.chapterNumber,
      ...(movement.evidenceText ? { note: `[叙事记忆] ${movement.evidenceText.slice(0, 120)}` } : {}),
      // 投影层专用来源：只读现算，绝不落盘（落盘 schema 只允许 author/derived）。
      source: "narrative-memory" as unknown as CharacterLocationPin["source"],
    };
    mergedPinByKey.set(key, { pin, rank: 2, narrative: movement });
  }

  const mergedPins = [...mergedPinByKey.values()]
    .sort((a, b) =>
      a.pin.characterName.localeCompare(b.pin.characterName)
      || a.pin.chapterNumber - b.pin.chapterNumber
      || a.pin.id.localeCompare(b.pin.id))
    .map((entry) => entry.pin);

  const locationNameOf = (id: string) => locations.find((loc) => loc.id === id)?.name ?? id;

  const toProjected = (pin: CharacterLocationPin): ProjectedCharacterLocation => {
    const storyDay = chapterStoryDays.get(pin.chapterNumber);
    const factionId = characterFactions.get(pin.characterName);
    const faction = factionId ? factions.find((f) => f.id === factionId) : undefined;
    const pinnedLocation = locations.find((loc) => loc.id === pin.locationId);
    return {
      characterName: pin.characterName,
      ...(pin.jingweiEntryId ? { jingweiEntryId: pin.jingweiEntryId } : {}),
      locationId: pin.locationId,
      locationName: locationNameOf(pin.locationId),
      chapterNumber: pin.chapterNumber,
      ...(storyDay !== undefined ? { storyDay } : {}),
      ...(storyDay !== undefined && calendarLabelByChapter.has(pin.chapterNumber) ? { storyDateLabel: calendarLabelByChapter.get(pin.chapterNumber)! } : {}),
      source: pin.source === "author" ? "author" : (pin.source as string) === "narrative-memory" ? "narrative-memory" : "derived-pin",
      ...(pin.note?.startsWith("[叙事记忆] ") ? { evidenceText: pin.note.slice("[叙事记忆] ".length) } : {}),
      ...(factionId ? { factionId } : {}),
      ...(faction ? { factionName: faction.name } : {}),
      // v2 轨迹序列：落点图与坐标随锚点带出，进度条回放直接可用（托盘地点缺省）。
      ...(pinnedLocation?.placement ? { mapId: pinnedLocation.placement.mapId, pos: pinnedLocation.placement.pos } : {}),
    };
  };

  // 每角色跨章轨迹（按章序）。
  const tracksMutable = new Map<string, ProjectedCharacterLocation[]>();
  for (const pin of mergedPins) {
    const list = tracksMutable.get(pin.characterName) ?? [];
    list.push(toProjected(pin));
    tracksMutable.set(pin.characterName, list);
  }
  const characterTracks: Record<string, readonly ProjectedCharacterLocation[]> = {};
  for (const name of [...tracksMutable.keys()].sort()) {
    characterTracks[name] = tracksMutable.get(name)!;
  }

  // 截至 asOfChapter 的当前落点：每角色最新一章的合并锚点。
  const characterPositions: ProjectedCharacterLocation[] = [];
  for (const name of Object.keys(characterTracks)) {
    const track = characterTracks[name]!;
    if (track.length > 0) characterPositions.push(track[track.length - 1]!);
  }

  // ---- ⑥ 势力外交合并入投影地图 ------------------------------------------
  const baselineRelations: ProjectedFactionRelation[] = [];
  for (const faction of factions) {
    for (const relation of faction.relations ?? []) {
      baselineRelations.push({
        fromFactionId: faction.id,
        toFactionId: relation.targetFactionId,
        stance: relation.stance,
        ...(relation.note ? { note: relation.note } : {}),
        source: "map-baseline",
      });
    }
  }
  // 动态关系覆盖静态基线：同向同目标时叙事记忆为准（其在故事中带有效期）。
  // 对称扩展可能制造同向重复，按键去重保留先出现者（确定序）。
  const narrativeDeduped: ProjectedFactionRelation[] = [];
  const seenNarrativeKeys = new Set<string>();
  for (const relation of narrativeFactionRelations) {
    const key = `${relation.fromFactionId}\0${relation.toFactionId}`;
    if (seenNarrativeKeys.has(key)) continue;
    seenNarrativeKeys.add(key);
    narrativeDeduped.push(relation);
  }
  const narrativeKeys = new Set(narrativeDeduped.map((r) => `${r.fromFactionId}\0${r.toFactionId}`));
  const factionRelations: ProjectedFactionRelation[] = [
    ...baselineRelations.filter((r) => !narrativeKeys.has(`${r.fromFactionId}\0${r.toFactionId}`)),
    ...narrativeDeduped,
  ];

  const projectedFactions = factions.map((faction) => {
    const dynamicRels = factionRelations.filter((r) => r.fromFactionId === faction.id);
    if (dynamicRels.length === 0 && !faction.relations?.length) return faction;
    return {
      ...faction,
      relations: dynamicRels.map((r) => ({
        targetFactionId: r.toFactionId,
        stance: r.stance,
        ...(r.note ? { note: r.note } : {}),
      })),
    };
  });

  const projectedMap: WorldMapDocument = {
    ...baseMap,
    locations,
    factions: projectedFactions,
    characterPins: mergedPins,
  };

  // ---- ⑦ 时间轴刻度 -------------------------------------------------------
  const movementCountByChapter = new Map<number, number>();
  for (const movement of narrativeMovementByKey.values()) {
    movementCountByChapter.set(movement.chapterNumber, (movementCountByChapter.get(movement.chapterNumber) ?? 0) + 1);
  }
  const tickChapters = new Set<number>([...chapterStoryDays.keys(), ...movementCountByChapter.keys()]);
  const timelineTicks: WorldTimelineChapterTick[] = [...tickChapters]
    .sort((a, b) => a - b)
    .map((chapterNumber) => ({
      chapterNumber,
      ...(chapterStoryDays.has(chapterNumber) ? { storyDay: chapterStoryDays.get(chapterNumber)! } : {}),
      ...(calendarLabelByChapter.has(chapterNumber) ? { calendarLabel: calendarLabelByChapter.get(chapterNumber)! } : {}),
      movementCount: movementCountByChapter.get(chapterNumber) ?? 0,
    }));

  // ---- ⑧ 统一空间体检 -------------------------------------------------------
  const continuity = detectSpatialContinuityIssues(projectedMap, {
    chapterStoryDays,
    simultaneousChapters: simultaneousChapterPairs,
    characterFactions,
  });

  // ---- ⑨ 战争迷雾披露三态（只现算，绝不落盘） --------------------------------
  const effectiveChapter = asOfChapter ?? Math.max(1, maxChapter);
  const movementsByLocationId = new Map<string, Array<{ characterName: string; chapterNumber: number }>>();
  for (const pin of mergedPins) {
    const list = movementsByLocationId.get(pin.locationId) ?? [];
    list.push({ characterName: pin.characterName, chapterNumber: pin.chapterNumber });
    movementsByLocationId.set(pin.locationId, list);
  }
  const povName = input.povCharacter?.trim() || undefined;
  const derivedDisclosure = loadLocationDerivedDisclosureInputs(storage, {
    bookId,
    locations,
    aliasToLocationId: aliasIndex,
    movementsByLocationId,
    throughChapter: effectiveChapter,
    ...(povName ? { povCharacter: povName } : {}),
  });

  const readerDisclosure: Record<string, DisclosureResolution> = {};
  const povDisclosureByLoc: Record<string, DisclosureResolution> = {};
  for (const loc of locations) {
    const override: DisclosureOverrideInput | undefined = loc.jingweiEntryId
      ? entryOverrideById.get(loc.jingweiEntryId)
      : loc.disclosure
        ? {
            ...(loc.disclosure.rumoredFromChapter !== undefined ? { rumoredFromChapter: loc.disclosure.rumoredFromChapter } : {}),
            ...(loc.disclosure.revealedFromChapter !== undefined ? { visibleAfterChapter: loc.disclosure.revealedFromChapter } : {}),
          }
        : undefined;
    readerDisclosure[loc.id] = resolveDisclosureState({
      ...(override ? { override } : {}),
      derived: derivedDisclosure.readerByLocationId.get(loc.id) ?? { isLocation: true },
      chapter: effectiveChapter,
    });
    if (povName) {
      povDisclosureByLoc[loc.id] = resolveDisclosureState({
        ...(override ? { override } : {}),
        derived: derivedDisclosure.povByLocationId.get(loc.id) ?? { isLocation: true },
        chapter: effectiveChapter,
      });
    }
  }
  const disclosure: WorldProjectionDisclosure = {
    reader: readerDisclosure,
    ...(povName ? { pov: { character: povName, byLocation: povDisclosureByLoc } } : {}),
  };

  // ---- ⑩ v2 按图分组与子图探索聚合（§6.3） --------------------------------
  // 探索态统计沿地图树子树聚合：一张子图（含其全部后代图）里有 revealed → partial，
  // 全部 revealed → explored，没有任何非 hidden → hidden。
  const subtreeLocationIdsOf = (mapId: string): Set<string> => {
    const ids = new Set<string>();
    const collect = (nodeId: string) => {
      for (const loc of getLocationsOnMap(projectedMap, nodeId)) ids.add(loc.id);
      for (const child of getChildMaps(projectedMap, nodeId)) {
        // 子图的代表地点本身也是该子树的一部分（它决定父图上的框亮不亮）。
        if (child.representsLocationId) ids.add(child.representsLocationId);
        collect(child.id);
      }
    };
    collect(mapId);
    return ids;
  };

  const explorationOf = (mapId: string): MapExplorationState => {
    // 主角视角下子图探索态必须看主角的披露表：主角跟过/到过的地点在 POV 眼里至少 partial，
    // 只用 reader 全知表会把主角明明走过的子图框标成 hidden，与视角语义冲突（缺陷 1 同源）。
    const disclosureTable = povName ? povDisclosureByLoc : readerDisclosure;
    const ids = subtreeLocationIdsOf(mapId);
    let revealedCount = 0;
    let nonHiddenCount = 0;
    let totalWithState = 0;
    for (const id of ids) {
      const state = disclosureTable[id]?.state;
      if (!state) continue;
      totalWithState += 1;
      if (state !== "hidden") nonHiddenCount += 1;
      if (state === "revealed") revealedCount += 1;
    }
    if (nonHiddenCount === 0) return "hidden";
    if (totalWithState > 0 && revealedCount === totalWithState) return "explored";
    return "partial";
  };

  const byMapId: Record<string, ProjectedMapGroup> = {};
  const trayLocations = projectedMap.locations.filter((loc) => !loc.placement);
  for (const mapNode of projectedMap.maps) {
    const placedHere = getLocationsOnMap(projectedMap, mapNode.id);
    const childFrames: ProjectedMapChildFrame[] = getChildMaps(projectedMap, mapNode.id).map((child) => ({
      childMapId: child.id,
      name: child.name,
      ...(child.representsLocationId !== undefined ? { representsLocationId: child.representsLocationId } : {}),
      exploration: explorationOf(child.id),
      anchorExtentPresent: child.anchorExtent !== undefined,
    }));
    byMapId[mapNode.id] = {
      mapId: mapNode.id,
      ...(mapNode.parentMapId !== undefined ? { parentMapId: mapNode.parentMapId } : {}),
      locations: placedHere.map((loc) => ({
        locationId: loc.id,
        name: loc.name,
        pos: loc.placement!.pos,
      })),
      // 托盘计数只在根图上报（托盘是全书概念，不属于任何一张图）。
      trayCount: mapNode.id === projectedMap.rootMapId ? trayLocations.length : 0,
      childMaps: childFrames,
    };
  }

  // ---- ⑪ 截至投影章正在进行的航程 ------------------------------------------
  const activeVoyages: ProjectedActiveVoyage[] = projectedMap.voyages
    .filter((voyage) =>
      voyage.departChapter <= effectiveChapter
      && (voyage.arriveChapter === undefined || voyage.arriveChapter >= effectiveChapter))
    .map((voyage) => {
      let progress: number | undefined;
      let progressLabel: string | undefined;
      if (voyage.departStoryHours !== undefined && voyage.durationHours !== undefined && voyage.durationHours > 0) {
        const currentStoryDayAtChapter = chapterStoryDays.get(effectiveChapter);
        if (currentStoryDayAtChapter !== undefined) {
          const elapsed = Math.max(0, currentStoryDayAtChapter * 24 - voyage.departStoryHours);
          progress = Math.min(1, elapsed / voyage.durationHours);
          const elapsedDays = Math.floor(elapsed / 24);
          const totalDays = Math.max(1, Math.round(voyage.durationHours / 24));
          progressLabel = `第 ${elapsedDays}/${totalDays} 天`;
        }
      }
      return {
        voyageId: voyage.id,
        ...(voyage.name ? { name: voyage.name } : {}),
        ...(voyage.vesselLocationId ? { vesselLocationId: voyage.vesselLocationId } : {}),
        passengers: voyage.passengers,
        fromLocationId: voyage.fromLocationId,
        toLocationId: voyage.toLocationId,
        departChapter: voyage.departChapter,
        ...(voyage.arriveChapter !== undefined ? { arriveChapter: voyage.arriveChapter } : {}),
        ...(voyage.durationHours !== undefined ? { durationHours: voyage.durationHours } : {}),
        ...(progress !== undefined ? { progress } : {}),
        ...(progressLabel ? { progressLabel } : {}),
      };
    });

  return {
    map: projectedMap,
    ...(asOfChapter !== undefined ? { asOfChapter } : {}),
    maxChapter,
    ...(currentStoryDay !== undefined ? { currentStoryDay } : {}),
    ...(currentCalendarLabel !== undefined ? { currentCalendarLabel } : {}),
    characterPositions,
    characterTracks,
    factionRelations,
    timelineTicks,
    continuity,
    disclosure,
    byMapId,
    activeVoyages,
    continuityContext: {
      chapterStoryDays: Object.fromEntries(chapterStoryDays),
      simultaneousChapterPairs: [...simultaneousChapterPairs].sort(),
      characterFactions: Object.fromEntries([...characterFactions.entries()].sort((a, b) => a[0].localeCompare(b[0]))),
    },
    sourcesUsed,
  };
}
