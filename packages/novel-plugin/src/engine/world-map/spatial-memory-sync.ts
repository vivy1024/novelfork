/**
 * 空间记忆自愈同步（阶段 4）。
 *
 * 章后结算抽出的事件 → 世界地图角色锚点（pin）的确定性同步：
 * - 全部为幂等操作：同一事件流重复同步，结果逐字节一致；
 * - 绝不覆盖作者手标锚点（source === "author"）；
 * - 乐观锁冲突时安全返回，绝不抛出；
 * - 空书 / 无地图时无副作用返回，绝不为空书创建空地图文件。
 *
 * 写前摘要（buildPreflightSpatialSummary）同样是纯读取：只组装空间简报，不写任何东西。
 */

import { createHash } from "node:crypto";

import type { StorageDatabase } from "@vivy1024/novelfork-core";

import {
  buildLocationBreadcrumb,
  detectSpatialContinuityIssues,
  queryRegionAndFactionContext,
  type SpatialContinuityIssue,
  type SpatialContinuityReport,
} from "./spatial-query.js";
import { loadWorldMap, saveWorldMap, WorldMapError } from "./store.js";
import {
  buildLocationMemoryProjection,
  type LocationMemoryProjection,
} from "./location-memory-projection.js";
import { resolveWorldProjection, type ProjectedActiveVoyage } from "./world-projection.js";
import type { CharacterLocationPin, StageCard, WorldLocationNode, WorldMapDocument } from "./types.js";

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

/** 空间同步消费的叙事事件最小形状（避免引擎层反向依赖 narrative-memory 类型）。 */
export interface SpatialSyncEvent {
  readonly id?: string;
  readonly eventType?: string;
  readonly subject?: string;
  readonly predicate?: string;
  readonly object?: string;
  readonly chapterNumber?: number;
  readonly status?: string;
}

export interface UnresolvedSpatialLocation {
  readonly name: string;
  readonly chapter: number;
  readonly characterName: string;
  readonly eventId?: string;
}

export interface SpatialPinSyncResult {
  /** 是否对世界地图产生了实际写入。 */
  readonly updated: boolean;
  /** 本次新增或更新的自动锚点条数。 */
  readonly addedPins: number;
  /** 因作者手标锚点在场而跳过的角色数。 */
  readonly skippedManual: readonly string[];
  /** 乐观锁冲突（地图被别处同时更新）时为 true：本次未写入，且不视为错误。 */
  readonly revisionConflict?: boolean;
  /** 同步后按最新地图体检出的全部空间连续性问题（确定性排序）。 */
  readonly issues: readonly SpatialContinuityIssue[];
  /** 移动事件里地点名在当前地图上解析不到的列表（供提示 AI/作者补登地图地点）。 */
  readonly unresolvedLocations: readonly UnresolvedSpatialLocation[];
}

export interface PreflightCharacterLocation {
  readonly characterName: string;
  readonly locationId: string;
  readonly locationName: string;
  readonly sinceChapter: number;
  readonly regionName?: string;
  readonly controllingFactionName?: string;
  /** 1 跳相邻地标名（按步行耗时排序，最多 4 个）。 */
  readonly adjacentLandmarks: readonly string[];
  readonly pinSource: "author" | "derived" | "narrative-memory";
  /** v2：空间层级面包屑（地点包含树，如「关中 › 樊川区 › 樊川四高」）。 */
  readonly breadcrumb?: string;
  /** v2：本章命中且覆盖该地点落点图的 confirmed 舞台卡（§6.1）。 */
  readonly stage?: {
    readonly id: string;
    readonly name: string;
    readonly chapterRangeLabel: string;
    readonly powerRangeLabel?: string;
    readonly upgradePath?: string;
    readonly resourcesLabel?: string;
    readonly rivalsLabel?: string;
  };
  /** v2：该角色本章正在进行的航程（位置等于飞船）。 */
  readonly voyage?: {
    readonly voyageId: string;
    readonly vesselName?: string;
    readonly fromLocationName: string;
    readonly toLocationName: string;
    readonly progressLabel?: string;
  };
}

export interface PreflightSpatialSummary {
  readonly issues: readonly SpatialContinuityIssue[];
  readonly characterLocations: readonly PreflightCharacterLocation[];
  /** 与世界地图检查器共享同一投影的地点近期状态与未闭合变化。 */
  readonly locationMemories?: readonly LocationMemoryProjection[];
  /** 适合直接拼进写前提示的紧凑中文简报（≤800 字）。 */
  readonly briefingText: string;
}

// ---------------------------------------------------------------------------
// 事件 → 地点匹配
// ---------------------------------------------------------------------------

/** 位置变动谓词：抵达/前往/身处/驻扎/迁至/进入 等移动或驻留语义。 */
const LOCATION_PREDICATE_PATTERN = /位置|位于|抵达|来到|前往|身处|落脚|驻扎|迁至|进入/u;

/** 可以折算为角色位置变动的事件类型。 */
const LOCATION_EVENT_TYPES: ReadonlySet<string> = new Set([
  "location_changed",
  "character_state_changed",
]);

function stableHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

/**
 * 在地图中解析事件 object 指向的地点节点。
 * 优先级：精确 id > 精确名称 > 唯一包含匹配（事件文本含地点名，或地点名含事件文本）。
 * 多个包含匹配视为不确定，返回 null——宁可漏记也不把角色钉到错误地点。
 */
export function resolveLocationForObject(
  map: WorldMapDocument,
  rawObject: string | undefined,
): WorldLocationNode | null {
  const object = rawObject?.trim() ?? "";
  if (!object) return null;
  const exact = map.locations.find((loc) => loc.id === object || loc.name === object);
  if (exact) return exact;
  const contained = map.locations.filter((loc) => object.includes(loc.name) || loc.name.includes(object));
  const unique = [...new Map(contained.map((loc) => [loc.id, loc])).values()];
  return unique.length === 1 ? unique[0]! : null;
}

/**
 * 判断一条事件是否构成「角色位置变动」，并解析出（角色, 地点）。
 * 不匹配时返回 null。
 */
export function extractLocationMovement(
  map: WorldMapDocument,
  event: SpatialSyncEvent,
): { characterName: string; location: WorldLocationNode } | null {
  if (!event.eventType || !LOCATION_EVENT_TYPES.has(event.eventType)) return null;
  // 只有已生效事件才代表事实：pending（待作者裁决）与 rejected（已驳回）都不参与地图同步；
  // 省略 status 的事件视为默认已生效。
  if (event.status !== undefined && event.status !== "applied") return null;
  const predicate = event.predicate?.trim() ?? "";
  if (!LOCATION_PREDICATE_PATTERN.test(predicate)) return null;
  const characterName = event.subject?.trim() ?? "";
  if (!characterName) return null;
  const location = resolveLocationForObject(map, event.object);
  if (!location) return null;
  return { characterName, location };
}

// ---------------------------------------------------------------------------
// 章后同步
// ---------------------------------------------------------------------------

/**
 * 章后结算自愈：把本章事件里的角色位置变动同步成世界地图锚点。
 *
 * - 本书尚无世界地图（文件不存在）或地图无任何地点：直接返回空结果，绝不创建空地图；
 * - 同一（角色, 章, 地点）已有完全一致 pin：跳过（幂等）；
 * - 该角色该章已有作者手标（source=author）pin：保留作者锚点不覆盖；
 * - 否则写入/更新 `pin-auto-ch<N>-<hash>` 自动锚点，note 标注「[章后自动同步] 第N章」；
 *   同步会顺手回收同一（角色, 章）下被取代的旧自动 pin，保证幂等收敛。
 */
export async function syncCharacterPinsFromEvents(
  bookRoot: string,
  input: {
    readonly chapterNumber: number;
    readonly events: readonly SpatialSyncEvent[];
    /**
     * 为 true 时不再往 world-map.json 写入新的 source="derived" 锚点（收口角色位置双写，
     * 由 narrative_state_change → resolveWorldProjection 作为唯一实时投影源；只返回 issues 与 unresolvedLocations）。
     */
    readonly skipDerivedPinWrite?: boolean;
    readonly storage?: StorageDatabase;
    readonly bookId?: string;
  },
): Promise<SpatialPinSyncResult> {
  const empty: SpatialPinSyncResult = {
    updated: false,
    addedPins: 0,
    skippedManual: [],
    issues: [],
    unresolvedLocations: [],
  };
  const loaded = await loadWorldMap(bookRoot);
  // revision 为 null = 文件不存在：不为空书无故创建地图文件。
  if (loaded.revision === null || loaded.map.locations.length === 0) {
    return empty;
  }
  const map = loaded.map;

  interface Movement {
    readonly characterName: string;
    readonly locationId: string;
    readonly chapterNumber: number;
  }

  const movements: Movement[] = [];
  const unresolvedLocations: UnresolvedSpatialLocation[] = [];
  const unresolvedKeys = new Set<string>();

  for (const event of input.events) {
    const matched = extractLocationMovement(map, event);
    const chapterNumber = typeof event.chapterNumber === "number" && Number.isInteger(event.chapterNumber) && event.chapterNumber > 0
      ? event.chapterNumber
      : input.chapterNumber;
    if (matched) {
      movements.push({ characterName: matched.characterName, locationId: matched.location.id, chapterNumber });
      continue;
    }
    // 属于已生效位置变动事件，但地点名在地图上解析不到 → 收集到 unresolvedLocations，引导补登地图地点
    if (
      event.eventType
      && LOCATION_EVENT_TYPES.has(event.eventType)
      && (event.status === undefined || event.status === "applied")
      && LOCATION_PREDICATE_PATTERN.test(event.predicate?.trim() ?? "")
      && event.subject?.trim()
      && event.object?.trim()
    ) {
      const locName = event.object.trim();
      const key = `${locName}\0${chapterNumber}`;
      if (!unresolvedKeys.has(key)) {
        unresolvedKeys.add(key);
        unresolvedLocations.push({
          name: locName,
          chapter: chapterNumber,
          characterName: event.subject.trim(),
          ...(event.id ? { eventId: event.id } : {}),
        });
      }
    }
  }

  // 收口双写模式：不往 world-map.json 新写 derived 锚点，直接基于三源投影（narrative_state_change + author pins）体检连续性
  if (input.skipDerivedPinWrite) {
    const issues = input.storage && input.bookId
      ? (await resolveWorldProjection({ map, storage: input.storage, bookId: input.bookId })).continuity.issues
      : detectSpatialContinuityIssues(map).issues;
    return {
      ...empty,
      issues,
      unresolvedLocations,
    };
  }

  if (movements.length === 0) {
    return { ...empty, issues: detectSpatialContinuityIssues(map).issues, unresolvedLocations };
  }

  // 保持事件流的原始出场顺序：同一（角色, 章）键后出现的覆盖先出现的，
  // 锚点落在角色本章的最终位置；键内嵌不可碰撞分隔符防止「ab,12」与「a,b12」式拼接碰撞。
  const dedupedMovements = new Map<string, Movement>();
  for (const movement of movements) {
    dedupedMovements.set(`${movement.characterName}\0${movement.chapterNumber}`, movement);
  }
  // 写入前按确定性顺序排序结果列表，保证输出与写入顺序稳定可复现。
  const uniqueMovements = [...dedupedMovements.values()].sort((a, b) =>
    a.characterName.localeCompare(b.characterName)
    || a.chapterNumber - b.chapterNumber
    || a.locationId.localeCompare(b.locationId));

  const skippedManual: string[] = [];
  let addedPins = 0;
  let changed = false;

  // 拷贝既有 pin；回收被取代的旧自动 pin 后追加确定性 id 的新自动 pin。
  const pins = [...map.characterPins];

  for (const movement of uniqueMovements.values()) {
    const autoPinId = `pin-auto-ch${movement.chapterNumber}-${stableHash(`${movement.characterName}|${movement.chapterNumber}|${movement.locationId}`)}`;
    const autoNote = `[章后自动同步] 第${movement.chapterNumber}章`;
    const sameKeyPins = pins.filter((pin) =>
      pin.characterName === movement.characterName && pin.chapterNumber === movement.chapterNumber);

    // 幂等短路：已存在完全一致（同 id、同地点、同 note）的自动 pin 且没有冗余重复 pin → 不动。
    const derivedPins = sameKeyPins.filter((pin) => pin.source === "derived");
    const exact = derivedPins.find((pin) =>
      pin.id === autoPinId && pin.locationId === movement.locationId && pin.note === autoNote);
    if (exact && derivedPins.length === 1) {
      continue;
    }

    // 作者锚点优先：该角色该章已有 author pin 时保留，绝不覆盖。
    const manual = sameKeyPins.find((pin) => pin.source === "author");
    if (manual) {
      if (!skippedManual.includes(movement.characterName)) skippedManual.push(movement.characterName);
      continue;
    }

    // 回收该（角色, 章）下被取代的旧自动 pin（含非本次 id 的历史自动 pin），保证幂等收敛。
    for (let i = pins.length - 1; i >= 0; i -= 1) {
      const pin = pins[i]!;
      if (
        pin.characterName === movement.characterName
        && pin.chapterNumber === movement.chapterNumber
        && pin.source === "derived"
      ) {
        pins.splice(i, 1);
        changed = true;
      }
    }

    pins.push({
      id: autoPinId,
      characterName: movement.characterName,
      locationId: movement.locationId,
      chapterNumber: movement.chapterNumber,
      note: autoNote,
      source: "derived",
    });
    addedPins += 1;
    changed = true;
  }

  if (!changed) {
    return { ...empty, skippedManual, issues: detectSpatialContinuityIssues(map).issues, unresolvedLocations };
  }

  const nextMap: WorldMapDocument = { ...map, characterPins: pins };
  try {
    const saved = await saveWorldMap(bookRoot, {
      map: nextMap,
      expectedRevision: loaded.revision,
      enforceRevision: true,
    });
    return {
      updated: true,
      addedPins,
      skippedManual,
      issues: detectSpatialContinuityIssues(saved.map).issues,
      unresolvedLocations,
    };
  } catch (error) {
    if (error instanceof WorldMapError && error.code === "WORLD_MAP_REVISION_CONFLICT") {
      // 地图被别处同时更新：本次自愈安全放弃，不抛出、不算错误；下一次结算会基于最新地图再试。
      const latest = await loadWorldMap(bookRoot).catch(() => null);
      return {
        updated: false,
        addedPins: 0,
        skippedManual,
        revisionConflict: true,
        issues: latest ? detectSpatialContinuityIssues(latest.map).issues : [],
        unresolvedLocations,
      };
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// 写前空间摘要
// ---------------------------------------------------------------------------

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

const ISSUE_KIND_LABELS: Readonly<Record<SpatialContinuityIssue["kind"], string>> = {
  "unreachable-travel": "不可达",
  "impossible-travel-speed": "瞬移嫌疑",
  "hostile-territory-entry": "进入敌对势力领地",
  "spatial-voyage-mismatch": "航程对不上",
};

/**
 * 本章命中、且覆盖该地点落点图的舞台卡（AI 写入的舞台卡直接生效并注入写前上下文，作者修改后自动锁定）。
 * 匹配规则：chapterRange 覆盖本章，且 mapIds 含该地点落点图（无落点的托盘地点不参与舞台匹配）。
 */
function matchStageForLocation(
  map: WorldMapDocument,
  locationId: string,
  chapterNumber: number,
): StageCard | null {
  const location = map.locations.find((loc) => loc.id === locationId);
  const mapId = location?.placement?.mapId;
  if (!mapId) return null;
  const candidates = map.stages.filter((stage) =>
    stage.chapterRange.from <= chapterNumber
    && (stage.chapterRange.to === undefined || stage.chapterRange.to >= chapterNumber)
    && stage.mapIds.includes(mapId));
  if (candidates.length === 0) return null;
  // 确定性：花芯舞台优先，其次按 id 排序的第一个。
  return [...candidates].sort((a, b) => {
    const hubScore = (stage: StageCard) => (stage.role === "hub" ? 0 : stage.role === "main" ? 1 : 2);
    return hubScore(a) - hubScore(b) || a.id.localeCompare(b.id);
  })[0]!;
}

/**
 * 写前校验用的空间摘要：截至本章的空间矛盾 + 各角色当前已记录位置 + 紧凑简报。
 * 无地图 / 空地图返回 null（调用方不注入噪声）。
 *
 * 传入 storage + bookId 时走三源合流投影（world-projection.ts）：写前自动吃上
 * 故事日历推算的剧情时间差、narrative_state_change 实时角色位置流与角色势力归属；
 * 未传时保持纯磁盘地图回退，行为与旧版完全一致。
 */
export async function buildPreflightSpatialSummary(
  bookRoot: string,
  input: {
    readonly chapterNumber: number;
    readonly activeCharacterNames?: readonly string[];
    /** 可选：注入后启用三源合流投影（故事时间轴 / 叙事位置流 / 角色势力归属）。 */
    readonly storage?: StorageDatabase;
    readonly bookId?: string;
  },
): Promise<PreflightSpatialSummary | null> {
  const loaded = await loadWorldMap(bookRoot);
  if (loaded.revision === null || loaded.map.locations.length === 0) return null;
  const chapterNumber = input.chapterNumber;

  let map = loaded.map;
  let continuityReport: SpatialContinuityReport;
  let projectionVoyages: readonly ProjectedActiveVoyage[] = [];
  if (input.storage && input.bookId) {
    try {
      const projection = await resolveWorldProjection({
        storage: input.storage,
        bookId: input.bookId,
        map: loaded.map,
        asOfChapter: chapterNumber,
      });
      map = projection.map;
      continuityReport = projection.continuity;
      projectionVoyages = projection.activeVoyages;
    } catch {
      continuityReport = detectSpatialContinuityIssues(map);
    }
  } else {
    continuityReport = detectSpatialContinuityIssues(map);
  }
  // 无投影时直接从磁盘地图现算进行中的航程（不依赖叙事记忆三源）。
  if (projectionVoyages.length === 0) {
    projectionVoyages = map.voyages
      .filter((voyage) =>
        voyage.departChapter <= chapterNumber
        && (voyage.arriveChapter === undefined || voyage.arriveChapter >= chapterNumber))
      .map((voyage) => ({
        voyageId: voyage.id,
        ...(voyage.name ? { name: voyage.name } : {}),
        ...(voyage.vesselLocationId ? { vesselLocationId: voyage.vesselLocationId } : {}),
        passengers: voyage.passengers,
        fromLocationId: voyage.fromLocationId,
        toLocationId: voyage.toLocationId,
        departChapter: voyage.departChapter,
        ...(voyage.arriveChapter !== undefined ? { arriveChapter: voyage.arriveChapter } : {}),
        ...(voyage.durationHours !== undefined ? { durationHours: voyage.durationHours } : {}),
      }));
  }
  const report = continuityReport;
  const issues = report.issues.filter((issue) =>
    issue.fromChapter <= chapterNumber && issue.toChapter <= chapterNumber);

  // 每个角色取 chapterNumber 以内最新的一枚锚点。
  const latestPinByCharacter = new Map<string, CharacterLocationPin>();
  for (const pin of map.characterPins) {
    if (pin.chapterNumber > chapterNumber) continue;
    const existing = latestPinByCharacter.get(pin.characterName);
    if (!existing || pin.chapterNumber > existing.chapterNumber
      || (pin.chapterNumber === existing.chapterNumber && pin.id.localeCompare(existing.id) > 0)) {
      latestPinByCharacter.set(pin.characterName, pin);
    }
  }

  const activeFilter = input.activeCharacterNames && input.activeCharacterNames.length > 0
    ? new Set(input.activeCharacterNames.map((name) => name.trim()))
    : null;

  const characterLocations: PreflightCharacterLocation[] = [];
  for (const [characterName, pin] of [...latestPinByCharacter.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (activeFilter && !activeFilter.has(characterName)) continue;
    const context = queryRegionAndFactionContext(map, pin.locationId);
    const locationName = map.locations.find((loc) => loc.id === pin.locationId)?.name ?? pin.locationId;
    const adjacentLandmarks = (context?.adjacentLocations ?? [])
      .filter((adj) => !adj.blocked && adj.hours !== null)
      .sort((a, b) => (a.hours ?? Number.MAX_SAFE_INTEGER) - (b.hours ?? Number.MAX_SAFE_INTEGER) || a.name.localeCompare(b.name))
      .slice(0, 4)
      .map((adj) => adj.name);
    // v2：面包屑（地点包含树）；舞台卡（confirmed + 本章 + 覆盖落点图）；航程中（位置等于飞船）。
    const breadcrumbParts = buildLocationBreadcrumb(map, pin.locationId);
    const breadcrumb = breadcrumbParts.length > 0 ? breadcrumbParts.join(" › ") : undefined;
    const stage = matchStageForLocation(map, pin.locationId, chapterNumber);
    const activeVoyage = projectionVoyages.find((voyage) => voyage.passengers.includes(characterName));
    const vesselName = activeVoyage?.vesselLocationId
      ? map.locations.find((loc) => loc.id === activeVoyage.vesselLocationId)?.name
      : undefined;
    characterLocations.push({
      characterName,
      locationId: pin.locationId,
      locationName,
      sinceChapter: pin.chapterNumber,
      ...(context?.region ? { regionName: context.region.name } : {}),
      ...(context?.controllingFaction ? { controllingFactionName: context.controllingFaction.name } : {}),
      adjacentLandmarks,
      pinSource: pin.source,
      ...(breadcrumb ? { breadcrumb } : {}),
      ...(stage ? {
        stage: {
          id: stage.id,
          name: stage.name,
          chapterRangeLabel: `第 ${stage.chapterRange.from}${stage.chapterRange.to !== undefined ? `–${stage.chapterRange.to}` : ""} 章`,
          ...(stage.powerRange ? { powerRangeLabel: `${stage.powerRange.low}–${stage.powerRange.high}${stage.powerRange.topCount ? `（高端战力 ${stage.powerRange.topCount}）` : ""}` } : {}),
          ...(stage.upgradePath ? { upgradePath: stage.upgradePath } : {}),
          ...(stage.resources.length > 0 ? { resourcesLabel: stage.resources.slice(0, 3).join("、") } : {}),
          ...(stage.rivals.length > 0 ? { rivalsLabel: stage.rivals.slice(0, 3).map((r) => r.name).join("、") } : {}),
        },
      } : {}),
      ...(activeVoyage ? {
        voyage: {
          voyageId: activeVoyage.voyageId,
          ...((vesselName ?? activeVoyage.name) !== undefined ? { vesselName: (vesselName ?? activeVoyage.name)! } : {}),
          fromLocationName: map.locations.find((loc) => loc.id === activeVoyage.fromLocationId)?.name ?? activeVoyage.fromLocationId,
          toLocationName: map.locations.find((loc) => loc.id === activeVoyage.toLocationId)?.name ?? activeVoyage.toLocationId,
          ...(activeVoyage.progressLabel ? { progressLabel: activeVoyage.progressLabel } : {}),
        },
      } : {}),
    });
  }

  const locationMemories = input.storage && input.bookId
    ? buildLocationMemoryProjection({
      storage: input.storage,
      bookId: input.bookId,
      map,
      asOfChapter: chapterNumber,
    })
    : [];

  if (issues.length === 0 && characterLocations.length === 0 && locationMemories.length === 0) return null;

  const lines: string[] = [];
  if (issues.length > 0) {
    lines.push(`【空间连续性预警】截至本章共 ${issues.length} 处：`);
    for (const issue of issues.slice(0, 5)) {
      lines.push(`- [${ISSUE_KIND_LABELS[issue.kind]}]「${issue.characterName}」第${issue.fromChapter}章在「${issue.fromLocationName}」，第${issue.toChapter}章出现在「${issue.toLocationName}」。`);
    }
    if (issues.length > 5) lines.push(`- ……另有 ${issues.length - 5} 处，详见世界地图体检。`);
  }
  if (characterLocations.length > 0) {
    lines.push("【角色当前位置】");
    for (const entry of characterLocations.slice(0, 10)) {
      // §6.1：角色在航程中，位置输出改成「在启明号上，地球→火星，第 12/45 天」。
      if (entry.voyage) {
        const vessel = entry.voyage.vesselName ? `在${entry.voyage.vesselName}上` : "在航程中";
        const progress = entry.voyage.progressLabel ? `，${entry.voyage.progressLabel}` : "";
        lines.push(`- 「${entry.characterName}」${vessel}，${entry.voyage.fromLocationName}→${entry.voyage.toLocationName}${progress}`);
        continue;
      }
      const displayName = entry.breadcrumb ?? entry.locationName;
      const parts = [`「${entry.characterName}」在「${displayName}」（第${entry.sinceChapter}章起）`];
      const extras: string[] = [];
      if (entry.regionName) extras.push(`属${entry.regionName}`);
      if (entry.controllingFactionName) extras.push(`${entry.controllingFactionName}控制`);
      if (extras.length > 0) parts.push(`——${extras.join("，")}`);
      // 舞台卡排在附近地标之前（§6.1）：战力范围是硬约束提示，防止写出越级内容。
      if (entry.stage) {
        const stageBits = [`舞台：${entry.stage.name}（${entry.stage.chapterRangeLabel}）`];
        if (entry.stage.powerRangeLabel) stageBits.push(`战力 ${entry.stage.powerRangeLabel}`);
        if (entry.stage.rivalsLabel) stageBits.push(`对手 ${entry.stage.rivalsLabel}`);
        if (entry.stage.resourcesLabel) stageBits.push(`资源 ${entry.stage.resourcesLabel}`);
        parts.push(`；${stageBits.join("，")}`);
      }
      if (entry.adjacentLandmarks.length > 0) parts.push(`；邻近：${entry.adjacentLandmarks.join("、")}`);
      lines.push(`- ${parts.join("")}`);
    }
    if (characterLocations.length > 10) lines.push(`- ……另有 ${characterLocations.length - 10} 名角色。`);
  }
  const notableLocations = locationMemories.filter((item) => item.latestStateSummary || item.openChanges.length > 0);
  if (notableLocations.length > 0) {
    lines.push("【相关地点近期状态】");
    for (const loc of notableLocations.slice(0, 6)) {
      const bits: string[] = [];
      if (loc.latestStateSummary) bits.push(loc.latestStateSummary);
      if (loc.openChanges.length > 0) bits.push(loc.openChanges[0]!);
      lines.push(`- 「${loc.locationName}」：${bits.join("；")}`);
    }
  }

  return {
    issues,
    characterLocations,
    ...(locationMemories.length > 0 ? { locationMemories } : {}),
    briefingText: truncate(lines.join("\n"), 800),
  };
}
