/**
 * 世界地图持久化层（阶段 3A）。
 *
 * - 权威文件：`<bookRoot>/story/world-map.json`，writeFileAtomic 原子写；
 * - 覆盖前把旧文件滚动快照进 `story/.history/world-map/`，保留最近 10 份，
 *   支持 listWorldMapHistory / restoreWorldMapFromHistory（延续阶段 1 安全撤回网）；
 * - 整份文档一个 sha256 revision，路由层用它做 expectedRevision 乐观并发；
 * - 同进程内按书串行化写入（withWorldMapWrite），避免快照/写盘交错。
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

import { writeFileAtomic } from "../writing-resource/atomic-write.js";
import { geoToCanvas, geoToFrame } from "./earth-data.js";
import {
  createDefaultWorldMapBasemap,
  createDefaultWorldMapScale,
  createEmptyWorldMap,
  WorldMapDocumentSchema,
  type WorldMapDocument,
} from "./types.js";

export const WORLD_MAP_RELATIVE_PATH = join("story", "world-map.json");
const WORLD_MAP_HISTORY_DIR = join("story", ".history", "world-map");
const MAX_WORLD_MAP_HISTORY = 10;
const WORLD_MAP_HISTORY_ID_PATTERN = /^[a-zA-Z0-9._-]+$/u;

export type WorldMapErrorCode =
  | "WORLD_MAP_INVALID_INPUT"
  | "WORLD_MAP_NOT_FOUND"
  | "WORLD_MAP_CORRUPTED"
  | "WORLD_MAP_REVISION_CONFLICT"
  | "WORLD_MAP_PAYLOAD_TOO_LARGE"
  | "BOOK_NOT_FOUND";

export class WorldMapError extends Error {
  constructor(
    message: string,
    readonly code: WorldMapErrorCode,
    readonly explanation?: {
      readonly what: string;
      readonly why: string;
      readonly next: string;
    },
  ) {
    super(message);
    this.name = "WorldMapError";
  }
}

export interface LoadedWorldMap {
  readonly map: WorldMapDocument;
  /** sha256 内容指纹；文件不存在时为 null。 */
  readonly revision: string | null;
}

function revisionOf(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

const writes = new Map<string, Promise<void>>();

/** 按书串行化写入，保证「读旧文件 → 快照 → 覆盖」这一串动作不被同进程并发打断。 */
export async function withWorldMapWrite<T>(bookRoot: string, task: () => Promise<T>): Promise<T> {
  const absolute = resolve(bookRoot);
  const key = process.platform === "win32" ? absolute.toLowerCase() : absolute;
  const previous = writes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const tail = previous.then(() => gate);
  writes.set(key, tail);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (writes.get(key) === tail) writes.delete(key);
  }
}

/**
 * 坐标单一权威源归一化（Slice 1D，确定性且幂等）：
 * - 顶层 earth 模式下带 geo 的地点，x/y 由 geoToCanvas 派生；
 * - 带 geoBounds 子图下带 geo 的地点，x/y 由 geoToFrame 派生；
 * - 其余模式（fantasy / free / custom-image）保持原 x/y 不变。
 */
function normalizeGeoDerivedPositions(doc: WorldMapDocument): WorldMapDocument {
  const basemap = doc.basemap ?? createDefaultWorldMapBasemap();
  const locById = new Map(doc.locations.map((loc) => [loc.id, loc]));
  let changed = false;
  const locations = doc.locations.map((loc) => {
    if (!loc.geo) return loc;
    if (!loc.parentLocationId) {
      if (basemap.mode !== "earth") return loc;
      const pt = geoToCanvas(loc.geo, basemap.worldWidth, basemap.worldHeight);
      const rx = Math.round(pt.x * 1000) / 1000;
      const ry = Math.round(pt.y * 1000) / 1000;
      if (loc.x === rx && loc.y === ry) return loc;
      changed = true;
      return { ...loc, x: rx, y: ry };
    }
    const parent = locById.get(loc.parentLocationId);
    if (!parent?.submap?.geoBounds) return loc;
    const pt = geoToFrame(loc.geo, parent.submap.geoBounds, {
      width: parent.submap.frameWidth,
      height: parent.submap.frameHeight,
    });
    const rx = Math.round(pt.x * 1000) / 1000;
    const ry = Math.round(pt.y * 1000) / 1000;
    if (loc.x === rx && loc.y === ry) return loc;
    changed = true;
    return { ...loc, x: rx, y: ry };
  });
  return changed ? { ...doc, locations } : doc;
}

function normalizeWorldMap(rawText: string): WorldMapDocument {
  const parsed = JSON.parse(rawText) as unknown;
  return normalizeGeoDerivedPositions(WorldMapDocumentSchema.parse(parsed));
}

/** 读取世界地图；文件不存在时返回带默认比例尺的空地图（不视为错误）。 */
export async function loadWorldMap(bookRoot: string): Promise<LoadedWorldMap> {
  const path = join(bookRoot, WORLD_MAP_RELATIVE_PATH);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { map: createEmptyWorldMap(), revision: null };
    }
    throw error;
  }
  try {
    return { map: normalizeWorldMap(raw), revision: revisionOf(raw) };
  } catch {
    throw new WorldMapError(
      "世界地图文件损坏，已保留原文件；请修复或从历史快照恢复后重试。",
      "WORLD_MAP_CORRUPTED",
      {
        what: "story/world-map.json 无法按 schemaVersion=1 解析。",
        why: "损坏的地图会让寻路与连续性检测算出错误结论；为保证可追溯，引擎拒绝静默丢弃原文件。",
        next: "查看 world-map/history 历史快照，用 restore 恢复到最近一次完好版本。",
      },
    );
  }
}

async function snapshotExistingWorldMap(bookRoot: string, existingRaw: string): Promise<void> {
  const historyDir = join(bookRoot, WORLD_MAP_HISTORY_DIR);
  await mkdir(historyDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  const shortRev = revisionOf(existingRaw).slice(0, 8);
  // 同毫秒连写时时间戳相同：追加短随机后缀防止文件名碰撞导致快照被互相覆盖丢失。
  const suffix = randomUUID().slice(0, 6);
  await writeFileAtomic(join(historyDir, `${stamp}_${shortRev}_${suffix}.json`), existingRaw);
  const files = (await readdir(historyDir).catch(() => []))
    .filter((name) => name.endsWith(".json"))
    .sort()
    .reverse();
  for (const stale of files.slice(MAX_WORLD_MAP_HISTORY)) {
    await unlink(join(historyDir, stale)).catch(() => {});
  }
}

async function saveWorldMapLocked(
  bookRoot: string,
  normalized: WorldMapDocument,
  input: {
    readonly expectedRevision?: string | null;
    readonly enforceRevision?: boolean;
  },
): Promise<LoadedWorldMap> {
  await mkdir(join(bookRoot, "story"), { recursive: true });
  const targetPath = join(bookRoot, WORLD_MAP_RELATIVE_PATH);
  const payload = `${JSON.stringify(normalized, null, 2)}\n`;
  const previousRaw = await readFile(targetPath, "utf8").catch(() => null);

  if (input.enforceRevision) {
    const currentRevision = previousRaw === null ? null : revisionOf(previousRaw);
    if (currentRevision !== (input.expectedRevision ?? null)) {
      throw new WorldMapError(
        `世界地图已在别处更新：提交时的修订是 ${input.expectedRevision ?? "（无）"}，当前修订是 ${currentRevision ?? "（无）"}。`,
        "WORLD_MAP_REVISION_CONFLICT",
        {
          what: "你手里的地图版本落后了，保存被拦截。",
          why: "多人或多窗口同时编辑同一份地图时，直接覆盖会丢掉对方的坐标与连线调整。",
          next: "重新读取最新世界地图，在新版本上重做你的修改后再保存。",
        },
      );
    }
  }

  if (previousRaw !== null && previousRaw !== payload) {
    // 快照失败不阻断保存（地图本身是可追溯的权威文件，快照是撤回网），
    // 但绝不静默吞掉：留 warn 便于发现撤回网破洞。
    await snapshotExistingWorldMap(bookRoot, previousRaw).catch((err: unknown) => {
      console.warn("[world-map] snapshot write failed:", err);
    });
  }
  await writeFileAtomic(targetPath, payload);
  return { map: normalized, revision: revisionOf(payload) };
}

/**
 * 保存世界地图（内部公共入口，供路由与 sync-jingwei 复用）。
 * - expectedRevision：调用方读到的 revision；与当前文件不符时报 WORLD_MAP_REVISION_CONFLICT（路由映射 409）。
 *   注意"无文件"对应 revision null：expectedRevision 传 null/undefined 且文件已存在时同样冲突（文件被他人先建出来了）。
 * - alreadyLocked：仅当调用方已持有 withWorldMapWrite 锁时传 true，避免同书锁重入死锁。
 */
export async function saveWorldMap(
  bookRoot: string,
  input: {
    readonly map: unknown;
    readonly expectedRevision?: string | null;
    readonly enforceRevision?: boolean;
    readonly alreadyLocked?: boolean;
  },
): Promise<LoadedWorldMap> {
  let normalized: WorldMapDocument;
  try {
    normalized = normalizeGeoDerivedPositions(WorldMapDocumentSchema.parse(input.map));
  } catch (error) {
    throw new WorldMapError(
      `世界地图数据未通过结构校验：${error instanceof Error ? error.message : String(error)}`,
      "WORLD_MAP_INVALID_INPUT",
      {
        what: "提交的世界地图不符合 schemaVersion=1 的实体结构。",
        why: "地图是全书空间设定的唯一权威源，结构不完整会污染下游寻路与写作注入。",
        next: "按错误信息修正字段后重试；schema 定义见 engine/world-map/types.ts。",
      },
    );
  }

  if (input.alreadyLocked) {
    return saveWorldMapLocked(bookRoot, normalized, input);
  }
  return withWorldMapWrite(bookRoot, () => saveWorldMapLocked(bookRoot, normalized, input));
}

export interface WorldMapHistoryEntry {
  readonly id: string;
  readonly savedAt: string;
  readonly revision: string;
  readonly locationCount: number;
  readonly edgeCount: number;
  readonly factionCount: number;
}

export async function listWorldMapHistory(bookRoot: string): Promise<WorldMapHistoryEntry[]> {
  const historyDir = join(bookRoot, WORLD_MAP_HISTORY_DIR);
  const files = (await readdir(historyDir).catch(() => []))
    .filter((name) => name.endsWith(".json"))
    .sort()
    .reverse();
  const entries: WorldMapHistoryEntry[] = [];
  for (const file of files) {
    const raw = await readFile(join(historyDir, file), "utf8").catch(() => null);
    if (raw === null) continue;
    const id = file.slice(0, -".json".length);
    const stampMatch = id.match(/^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)/u);
    const savedAt = stampMatch
      ? stampMatch[1]!.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/u, "T$1:$2:$3.$4Z")
      : "";
    let counts = { locationCount: 0, edgeCount: 0, factionCount: 0 };
    try {
      const parsed = JSON.parse(raw) as {
        locations?: unknown[];
        edges?: unknown[];
        factions?: unknown[];
      };
      counts = {
        locationCount: Array.isArray(parsed.locations) ? parsed.locations.length : 0,
        edgeCount: Array.isArray(parsed.edges) ? parsed.edges.length : 0,
        factionCount: Array.isArray(parsed.factions) ? parsed.factions.length : 0,
      };
    } catch {
      // 计数失败不影响列表
    }
    entries.push({ id, savedAt, revision: revisionOf(raw), ...counts });
  }
  return entries;
}

/** 一键从历史快照恢复：恢复本身也走正常保存流程（当前版本先入历史，可再撤回）。 */
export async function restoreWorldMapFromHistory(
  bookRoot: string,
  historyId: string,
): Promise<LoadedWorldMap> {
  const cleanId = historyId.trim();
  if (!cleanId || !WORLD_MAP_HISTORY_ID_PATTERN.test(cleanId)) {
    throw new WorldMapError("历史快照 ID 不合法。", "WORLD_MAP_INVALID_INPUT");
  }
  const raw = await readFile(join(bookRoot, WORLD_MAP_HISTORY_DIR, `${cleanId}.json`), "utf8").catch(() => null);
  if (raw === null) {
    throw new WorldMapError(`找不到世界地图历史快照「${cleanId}」。`, "WORLD_MAP_NOT_FOUND");
  }
  let normalized: WorldMapDocument;
  try {
    normalized = normalizeWorldMap(raw);
  } catch {
    throw new WorldMapError("目标世界地图历史快照损坏，无法恢复。", "WORLD_MAP_CORRUPTED");
  }
  // 恢复不带 optimistic 检查：这本身就是一次显式的「回到过去」操作。
  return saveWorldMap(bookRoot, { map: normalized });
}

// ---------------------------------------------------------------------------
// 经纬同步（纯函数，绝不覆盖作者手工摆放）
// ---------------------------------------------------------------------------

/** 经纬条目里与同步相关的最小形状（引擎层不反向依赖 jingwei 模块类型）。 */
export interface JingweiSyncEntry {
  readonly id: string;
  readonly title: string;
  readonly category: string;
  readonly fields?: Record<string, unknown>;
  readonly summaryMd?: string | null;
  readonly contentMd?: string;
}

export interface JingweiSyncResult {
  readonly map: WorldMapDocument;
  readonly addedLocations: readonly string[];
  readonly addedFactions: readonly string[];
  /** 本次为已入图实体补齐空缺 summary 的条数（即使无新增也可能产生变更，调用方必须据此落盘）。 */
  readonly updatedSummaries: number;
}

/** 分类归一：经纬的 category 直接是 locations / factions；兼容中文分区名与复数形态。 */
function isLocationCategory(category: string): boolean {
  const normalized = category.trim().toLowerCase();
  return normalized === "locations" || normalized === "location" || normalized === "地点";
}

function isFactionCategory(category: string): boolean {
  const normalized = category.trim().toLowerCase();
  return normalized === "factions" || normalized === "faction" || normalized === "势力";
}

function locationKindFromFields(fields: Record<string, unknown> | undefined): WorldMapDocument["locations"][number]["kind"] {
  const raw = typeof fields?.kind === "string" ? fields.kind.trim().toLowerCase()
    : typeof fields?.type === "string" ? fields.type.trim().toLowerCase()
      : "";
  if (raw === "capital" || raw === "京城" || raw === "都城" || raw === "王城") return "capital";
  if (raw === "sect" || raw === "宗门" || raw === "门派") return "sect";
  if (raw === "dungeon" || raw === "秘境" || raw === "副本") return "dungeon";
  if (raw === "wilderness" || raw === "荒野" || raw === "野外") return "wilderness";
  if (raw === "port" || raw === "港口" || raw === "码头") return "port";
  if (raw === "landmark" || raw === "地标") return "landmark";
  if (raw === "city" || raw === "城市" || raw === "城镇") return "city";
  return "custom";
}

/**
 * 默认落位坐标：
 * - 地球模式下把未标注经纬度的中文网文地点错落撒在东亚/中原腹地（约 x: 1440..1700, y: 265..410，而非 x:160,y:160 的北美北极圈）；
 * - 非地球模式铺在画布中腹黄金角错落网格，避免一字横排撞字。
 */
function gridPosition(index: number, basemap?: WorldMapDocument["basemap"]): { x: number; y: number } {
  const mode = basemap?.mode ?? "earth";
  const w = basemap?.worldWidth ?? 2000;
  const h = basemap?.worldHeight ?? 1000;
  if (mode === "earth") {
    const col = index % 3;
    const row = Math.floor(index / 3);
    const staggerX = (row % 2) * 58;
    return {
      x: Math.round(w * 0.725 + col * 118 + staggerX),
      y: Math.round(h * 0.275 + row * 62),
    };
  }
  const col = index % 5;
  const row = Math.floor(index / 5);
  const staggerX = (row % 2) * 80;
  return {
    x: Math.round(w * 0.22 + col * 240 + staggerX),
    y: Math.round(h * 0.26 + row * 150),
  };
}

const FACTION_PALETTE = [
  "#c0392b", "#2980b9", "#27ae60", "#8e44ad", "#d35400",
  "#16a085", "#f39c12", "#7f8c8d", "#2c3e50", "#e84393",
];

function inferLocationCoordinates(fields: Record<string, unknown> | undefined): { x: number; y: number } | null {
  const x = fields?.x;
  const y = fields?.y;
  if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) {
    return { x, y };
  }
  return null;
}

/**
 * 从经纬条目同步地点与势力进地图草稿（纯函数）：
 * - 只增不改：已存在 jingweiEntryId 对应的节点/势力只补齐空缺的 summary，绝不覆盖作者已摆放的
 *   坐标、kind 与手工连线；也绝不删除作者手工添加的节点；
 * - 经纬字段里显式携带 x/y 坐标时尊重它（视为设定的一部分），否则铺防重叠网格；
 * - 同名条目（无 jingweiEntryId 但标题精确相同）视为同一实体，避免重复入图。
 */
export function syncLocationsAndFactionsFromJingwei(
  map: WorldMapDocument,
  entries: readonly JingweiSyncEntry[],
): JingweiSyncResult {
  const next: WorldMapDocument = {
    ...map,
    regions: [...map.regions],
    locations: [...map.locations],
    edges: [...map.edges],
    factions: [...map.factions],
    characterPins: [...map.characterPins],
  };

  const activeEntries = entries.filter((entry) => entry.id && entry.title?.trim());
  const locationEntries = activeEntries.filter((entry) => isLocationCategory(entry.category));
  const factionEntries = activeEntries.filter((entry) => isFactionCategory(entry.category));

  const pendingLocations = locationEntries.filter((entry) =>
    !next.locations.some((loc) => loc.jingweiEntryId === entry.id || loc.name === entry.title.trim()),
  );
  const pendingFactions = factionEntries.filter((entry) =>
    !next.factions.some((f) => f.jingweiEntryId === entry.id || f.name === entry.title.trim()),
  );

  const addedLocations: string[] = [];
  const addedFactions: string[] = [];

  let gridIndex = next.locations.length;
  const usedNames = new Set(next.locations.map((loc) => loc.name));
  for (const entry of pendingLocations) {
    const name = entry.title.trim();
    if (usedNames.has(name)) continue;
    const summary = entry.summaryMd?.trim() || entry.contentMd?.trim().slice(0, 400) || undefined;
    const coords = inferLocationCoordinates(entry.fields) ?? gridPosition(gridIndex, next.basemap);
    gridIndex += 1;
    next.locations.push({
      id: `loc-${randomUUID().slice(0, 8)}`,
      name,
      kind: locationKindFromFields(entry.fields),
      x: coords.x,
      y: coords.y,
      jingweiEntryId: entry.id,
      ...(summary ? { summary } : {}),
    });
    usedNames.add(name);
    addedLocations.push(name);
  }

  // 已入图的节点：只补空缺 summary（作者没写简介时从经纬带上），其余不动。
  let updatedSummaries = 0;
  for (const loc of next.locations) {
    if (!loc.jingweiEntryId || loc.summary) continue;
    const entry = locationEntries.find((candidate) => candidate.id === loc.jingweiEntryId);
    const summary = entry?.summaryMd?.trim() || entry?.contentMd?.trim().slice(0, 400);
    if (summary) {
      const index = next.locations.findIndex((candidate) => candidate.id === loc.id);
      next.locations[index] = { ...loc, summary };
      updatedSummaries += 1;
    }
  }

  let factionColorIndex = next.factions.length;
  const usedFactionNames = new Set(next.factions.map((f) => f.name));
  for (const entry of pendingFactions) {
    const name = entry.title.trim();
    if (usedFactionNames.has(name)) continue;
    const summary = entry.summaryMd?.trim() || entry.contentMd?.trim().slice(0, 400) || undefined;
    next.factions.push({
      id: `fac-${randomUUID().slice(0, 8)}`,
      name,
      jingweiEntryId: entry.id,
      color: FACTION_PALETTE[factionColorIndex % FACTION_PALETTE.length]!,
      controlledLocationIds: [],
      ...(summary ? { summary } : {}),
    });
    factionColorIndex += 1;
    usedFactionNames.add(name);
    addedFactions.push(name);
  }

  // 已入图的势力同样只补空缺 summary。
  for (const faction of next.factions) {
    if (!faction.jingweiEntryId || faction.summary) continue;
    const entry = factionEntries.find((candidate) => candidate.id === faction.jingweiEntryId);
    const summary = entry?.summaryMd?.trim() || entry?.contentMd?.trim().slice(0, 400);
    if (summary) {
      const index = next.factions.findIndex((candidate) => candidate.id === faction.id);
      next.factions[index] = { ...faction, summary };
      updatedSummaries += 1;
    }
  }

  return {
    map: next,
    addedLocations,
    addedFactions,
    updatedSummaries,
  };
}

/**
 * 预演版：只报告经纬里尚未入图的候选，不修改地图。
 * 供 GET ?syncJingwei=1 附带可同步清单。
 */
export function collectJingweiSyncCandidates(
  map: WorldMapDocument,
  entries: readonly JingweiSyncEntry[],
): { locations: JingweiSyncEntry[]; factions: JingweiSyncEntry[] } {
  const activeEntries = entries.filter((entry) => entry.id && entry.title?.trim());
  return {
    locations: activeEntries
      .filter((entry) => isLocationCategory(entry.category))
      .filter((entry) => !map.locations.some((loc) => loc.jingweiEntryId === entry.id || loc.name === entry.title.trim())),
    factions: activeEntries
      .filter((entry) => isFactionCategory(entry.category))
      .filter((entry) => !map.factions.some((f) => f.jingweiEntryId === entry.id || f.name === entry.title.trim())),
  };
}
