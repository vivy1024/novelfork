/**
 * 世界地图持久化层（v2，分层地图树）。
 *
 * - 权威文件：`<bookRoot>/story/world-map.json`，writeFileAtomic 原子写；
 * - 读时内存迁移：磁盘上是 v1（schemaVersion=1）时无损迁移成 v2 挂载，原文件绝不动；
 *   首次覆盖保存前把 v1 原文完整备份到 `story/.history/world-map/v1-before-migration-<timestamp>.json`，
 *   该备份永不参与滚动删除；
 * - 覆盖前旧版本滚动快照进 `story/.history/world-map/`（保留最近 10 份，v1 迁移备份除外）；
 * - 整份文档一个 sha256 revision，路由层用它做 expectedRevision 乐观并发；
 * - 同进程内按书串行化写入（withWorldMapWrite）；
 * - v1 时代的 normalizeGeoDerivedPositions / gridPosition 已删除：
 *   v2 里坐标只在所属那张图内有意义，引擎绝不把任何坐标硬塞进画布（§3.4 审阅补充）。
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

import { writeFileAtomic } from "../writing-resource/atomic-write.js";
import {
  commitWorldMapCollab,
  readWorldMapCollab,
  type WorldMapCollabCommit,
  type WorldMapCollabLedger,
  type WorldMapCollabWrite,
} from "./collab-ledger.js";
import { migrateV1ToV2, WorldMapV1DocumentSchema } from "./legacy-v1.js";
import { projectEarthPosition } from "./geo-registration.js";
import { assertKindAllowed, familyOfKind, migratePositions } from "./map-kinds.js";
import {
  createEmptyWorldMap,
  getChildMaps,
  getLocationsOnMap,
  getMapNodeById,
  WorldMapDocumentSchema,
  type AnchorExtent,
  type LocationPlacement,
  type MapFrame,
  type MapKind,
  type MapNode,
  type MapScaleTier,
  type Pos,
  type Pos2D,
  type WorldAtlasDocument,
  type WorldMapDocument,
} from "./types.js";

export const WORLD_MAP_RELATIVE_PATH = join("story", "world-map.json");
const WORLD_MAP_HISTORY_DIR = join("story", ".history", "world-map");
const MAX_WORLD_MAP_HISTORY = 10;
const WORLD_MAP_HISTORY_ID_PATTERN = /^[a-zA-Z0-9._-]+$/u;
/** v1 → v2 迁移备份文件名前缀：滚动清理永不删除它（§3.10 附录 B）。 */
export const V1_MIGRATION_BACKUP_PREFIX = "v1-before-migration-";

export type WorldMapErrorCode =
  | "WORLD_MAP_INVALID_INPUT"
  | "WORLD_MAP_NOT_FOUND"
  | "WORLD_MAP_CORRUPTED"
  | "WORLD_MAP_REVISION_CONFLICT"
  | "WORLD_MAP_KIND_LOCKED"
  | "WORLD_MAP_VERSION_IMMUTABLE"
  | "WORLD_MAP_V1_BACKUP_FAILED"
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
  /** sha256 内容指纹（磁盘原文的哈希；v1 文件未迁移时也是 v1 原文的哈希）。文件不存在时为 null。 */
  readonly revision: string | null;
  /** 仅保存结果带：本次写入的协作台账记账结果（revision 单调加一、updatedBy、增删改）。 */
  readonly collab?: WorldMapCollabCommit;
}

/** 读取地图并附带协作台账（叙述者可见的单调 revision、updatedBy 与 AI/恢复版本表）。 */
export async function loadWorldMapWithCollab(bookRoot: string): Promise<LoadedWorldMap & { readonly ledger: WorldMapCollabLedger }> {
  const loaded = await loadWorldMap(bookRoot);
  const ledger = await readWorldMapCollab(bookRoot, loaded.revision);
  return { ...loaded, ledger };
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

// ---------------------------------------------------------------------------
// 解析与 v1 内存迁移
// ---------------------------------------------------------------------------

function schemaVersionOf(parsed: unknown): number | undefined {
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const version = (parsed as Record<string, unknown>).schemaVersion;
    return typeof version === "number" ? version : undefined;
  }
  return undefined;
}

/** 解析未知 JSON 为 v2 文档：schemaVersion=1 走无损内存迁移，2 直接校验。 */
export function parseWorldMapDocument(parsed: unknown): WorldMapDocument {
  const version = schemaVersionOf(parsed);
  if (version === 1) {
    const v1 = WorldMapV1DocumentSchema.parse(parsed);
    return migrateV1ToV2(v1).atlas;
  }
  return WorldMapDocumentSchema.parse(parsed);
}

function normalizeWorldMap(rawText: string): WorldMapDocument {
  return parseWorldMapDocument(JSON.parse(rawText) as unknown);
}

function isV1RawText(rawText: string): boolean {
  try {
    return schemaVersionOf(JSON.parse(rawText) as unknown) === 1;
  } catch {
    return false;
  }
}

/** 读取世界地图；文件不存在时返回带默认根图的空图册（不视为错误）。v1 文件在内存中无损迁移为 v2。 */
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
        what: "story/world-map.json 无法按 schemaVersion=1/2 解析。",
        why: "损坏的地图会让寻路与连续性检测算出错误结论；为保证可追溯，引擎拒绝静默丢弃原文件。",
        next: "查看 world-map/history 历史快照，用 restore 恢复到最近一次完好版本。",
      },
    );
  }
}

// ---------------------------------------------------------------------------
// 历史快照（v1 迁移备份永不删除）
// ---------------------------------------------------------------------------

function isV1MigrationBackup(fileName: string): boolean {
  return fileName.startsWith(V1_MIGRATION_BACKUP_PREFIX);
}

async function snapshotExistingWorldMap(bookRoot: string, existingRaw: string): Promise<string> {
  const historyDir = join(bookRoot, WORLD_MAP_HISTORY_DIR);
  await mkdir(historyDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  const shortRev = revisionOf(existingRaw).slice(0, 8);
  // 同毫秒连写时时间戳相同：追加短随机后缀防止文件名碰撞导致快照被互相覆盖丢失。
  const suffix = randomUUID().slice(0, 6);
  const snapshotId = `${stamp}_${shortRev}_${suffix}`;
  await writeFileAtomic(join(historyDir, `${snapshotId}.json`), existingRaw);
  const files = (await readdir(historyDir).catch(() => []))
    .filter((name) => name.endsWith(".json") && !isV1MigrationBackup(name))
    .sort()
    .reverse();
  for (const stale of files.slice(MAX_WORLD_MAP_HISTORY)) {
    await unlink(join(historyDir, stale)).catch(() => {});
  }
  return snapshotId;
}

/**
 * 首次覆盖 v1 文件前，把 v1 原文完整备份为 `v1-before-migration-<timestamp>.json`。
 * 已存在任何一份迁移备份就不再重复写（v1 原文只有一个，备份一次即永久留档）。
 */
async function backupV1BeforeMigration(bookRoot: string, existingRaw: string): Promise<void> {
  if (!isV1RawText(existingRaw)) return;
  const historyDir = join(bookRoot, WORLD_MAP_HISTORY_DIR);
  await mkdir(historyDir, { recursive: true });
  const entries = await readdir(historyDir);
  const existing = entries.some((name) => isV1MigrationBackup(name) && name.endsWith(".json"));
  if (existing) return;
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  await writeFileAtomic(join(historyDir, `${V1_MIGRATION_BACKUP_PREFIX}${stamp}.json`), existingRaw);
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * 拒绝在既有地图上原地篡改图种/尺度，或原地覆盖既有版本的地形模板与生成参数。
 * - 要换图种/尺度：走 rebuildMapLayer（新 mapId，旧图进 archivedMaps 可一步撤销）；
 * - 要换地形模板/种子/海平面/补丁：追加新 MapVersion（新 versionId），旧版本保留可随时切回。
 */
function assertExistingMapsNotMutatedInPlace(previous: WorldMapDocument, next: WorldMapDocument): void {
  const prevById = new Map<string, MapNode>();
  for (const node of previous.archivedMaps) prevById.set(node.id, node);
  for (const node of previous.maps) prevById.set(node.id, node);

  for (const nextMap of next.maps) {
    const prevMap = prevById.get(nextMap.id);
    if (!prevMap) continue;

    if (prevMap.kind !== nextMap.kind || prevMap.scaleTier !== nextMap.scaleTier) {
      throw new WorldMapError(
        `地图「${nextMap.name}」（${nextMap.id}）的图种或尺度已锁定（${prevMap.scaleTier}/${prevMap.kind} → ${nextMap.scaleTier}/${nextMap.kind}），禁止原地修改。`,
        "WORLD_MAP_KIND_LOCKED",
        {
          what: `地图「${nextMap.name}」在建图时已定型为 ${prevMap.scaleTier} / ${prevMap.kind}，提交的数据试图将同 ID 地图改为 ${nextMap.scaleTier} / ${nextMap.kind}。`,
          why: "图种与尺度决定整张图的坐标系与比例尺；原地覆盖会让已落位的地点、路线与子图锚点失真，且无法可靠回退。",
          next: "请通过「重建这一层」（POST /world-map/rebuild 或 rebuild_layer）另建新图，旧图会自动归档并支持一步撤销。",
        },
      );
    }

    const prevVersions = prevMap.versions ?? [];
    if (prevVersions.length === 0) continue;

    const prevVersionIds = new Set(prevVersions.map((ver) => ver.versionId));
    const nextVersions = nextMap.versions ?? [];
    const nextVerById = new Map(nextVersions.map((ver) => [ver.versionId, ver]));
    const addedCount = nextVersions.filter((ver) => !prevVersionIds.has(ver.versionId)).length;
    const maxRollOff = Math.max(0, prevVersions.length + addedCount - 60);
    const missingCount = prevVersions.filter((ver) => !nextVerById.has(ver.versionId)).length;

    if (missingCount > maxRollOff) {
      throw new WorldMapError(
        `地图「${nextMap.name}」（${nextMap.id}）丢弃了既有版本，禁止用新版本直接替换旧版本。`,
        "WORLD_MAP_VERSION_IMMUTABLE",
        {
          what: `地图「${nextMap.name}」提交时移除了 ${missingCount} 个既有底图/地形版本。`,
          why: "保留既有版本才能在新建地形或底图不满意时随时一键切回，直接替换会永久丢失原版地形与参数。",
          next: "请保留原有 versions 列表，将新版本追加到列表头部并更新 activeVersionId。",
        },
      );
    }

    for (const prevVer of prevVersions) {
      const nextVer = nextVerById.get(prevVer.versionId);
      if (!nextVer) continue;
      if (
        prevVer.assetId !== nextVer.assetId
        || canonicalJson(prevVer.generationParams ?? null) !== canonicalJson(nextVer.generationParams ?? null)
      ) {
        throw new WorldMapError(
          `地图「${nextMap.name}」的既有版本「${prevVer.label}」（${prevVer.versionId}）禁止原地修改地形模板或生成参数。`,
          "WORLD_MAP_VERSION_IMMUTABLE",
          {
            what: `你试图原地覆盖版本「${prevVer.label}」的地形模板、种子、海平面、补丁或资产引用。`,
            why: "原地重算地形会改变海岸线与海拔分布，导致已摆放的城池落入海中、路线穿海失效，且原版参数不可恢复。",
            next: "请使用「另存为新地形版本」创建新的 versionId 并切换 activeVersionId，原版本会保留供随时切回。",
          },
        );
      }
    }
  }
}

async function saveWorldMapLocked(
  bookRoot: string,
  normalized: WorldMapDocument,
  input: {
    readonly expectedRevision?: string | null;
    readonly enforceRevision?: boolean;
    readonly allowHistoryRestore?: boolean;
    readonly collab?: WorldMapCollabWrite;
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

  let previousDoc: WorldMapDocument | null = null;
  if (previousRaw !== null && input.allowHistoryRestore) {
    try {
      previousDoc = normalizeWorldMap(previousRaw);
    } catch {
      previousDoc = null;
    }
  }
  if (previousRaw !== null && !input.allowHistoryRestore) {
    try {
      previousDoc = normalizeWorldMap(previousRaw);
    } catch {
      throw new WorldMapError(
        "磁盘上的世界地图文件已损坏，拒绝盲目覆盖；请先修复或从历史快照恢复。",
        "WORLD_MAP_CORRUPTED",
        {
          what: "当前磁盘上的 story/world-map.json 无法正常解析。",
          why: "在原文件损坏原因不明时直接覆盖会毁灭现场，导致原有落点无法追回。",
          next: "通过 world-map/restore 从历史快照恢复后再编辑保存。",
        },
      );
    }
    assertExistingMapsNotMutatedInPlace(previousDoc!, normalized);
  }

  let writeBeforeRevisionId: string | undefined;
  if (previousRaw !== null && previousRaw !== payload) {
    // v1 → v2 首次落盘前必须先成功写好永久原文备份；备份失败则拒绝覆盖，绝不抹掉最后一份 v1 原文。
    try {
      await backupV1BeforeMigration(bookRoot, previousRaw);
    } catch (err: unknown) {
      throw new WorldMapError(
        `v1 世界地图迁移备份写入失败，已中止覆盖保存以保护原文件：${err instanceof Error ? err.message : String(err)}`,
        "WORLD_MAP_V1_BACKUP_FAILED",
        {
          what: "首次将旧版（v1）世界地图升级保存为 v2 前，无法写入 v1 原文永久备份。",
          why: "一旦在无备份的情况下覆盖 story/world-map.json，旧版坐标与底图配置将不可逆丢失。",
          next: "检查磁盘空间及 story/.history/world-map 目录读写权限后重试保存。",
        },
      );
    }
    // 快照失败不阻断保存（地图本身是可追溯的权威文件，快照是撤回网），
    // 但绝不静默吞掉：留 warn 便于发现撤回网破洞。
    writeBeforeRevisionId = await snapshotExistingWorldMap(bookRoot, previousRaw).catch((err: unknown) => {
      console.warn("[world-map] snapshot write failed:", err);
      return undefined;
    });
  }
  await writeFileAtomic(targetPath, payload);
  const collab = await commitWorldMapCollab(bookRoot, {
    previousRaw,
    previousDoc,
    payload,
    nextDoc: normalized,
    ...(writeBeforeRevisionId ? { writeBeforeRevisionId } : {}),
    ...(input.collab ? { collab: input.collab } : {}),
  });
  return { map: normalized, revision: revisionOf(payload), collab };
}

/**
 * 保存世界地图（内部公共入口，供路由与 sync-jingwei 复用）。
 * - 输入接受 v1 或 v2 文档：v1 入参按无损迁移归一化成 v2 再校验落盘（旧客户端请求可读并归一化）。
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
    /** 协作台账：谁写的、是否追加版本。缺省按作者手改记（updatedBy=user，不追加版本）。 */
    readonly collab?: WorldMapCollabWrite;
  },
): Promise<LoadedWorldMap> {
  let normalized: WorldMapDocument;
  try {
    normalized = parseWorldMapDocument(input.map);
  } catch (error) {
    throw new WorldMapError(
      `世界地图数据未通过结构校验：${error instanceof Error ? error.message : String(error)}`,
      "WORLD_MAP_INVALID_INPUT",
      {
        what: "提交的世界地图不符合 schemaVersion=2 的实体结构（v1 文档会先自动无损迁移）。",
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
  /** v1 → v2 迁移前的原文备份（永不删除）。 */
  readonly isV1MigrationBackup?: boolean;
}

export async function listWorldMapHistory(bookRoot: string): Promise<WorldMapHistoryEntry[]> {
  const historyDir = join(bookRoot, WORLD_MAP_HISTORY_DIR);
  const files = (await readdir(historyDir).catch(() => []))
    .filter((name) => name.endsWith(".json"))
    // v1 迁移前的完整原文备份是永久存档，不属于滚动恢复列表（恢复它会再次触发迁移）。
    .filter((name) => !name.startsWith(V1_MIGRATION_BACKUP_PREFIX))
    .sort()
    .reverse();
  const entries: WorldMapHistoryEntry[] = [];
  for (const file of files) {
    const raw = await readFile(join(historyDir, file), "utf8").catch(() => null);
    if (raw === null) continue;
    const id = file.slice(0, -".json".length);
    const stampMatch = id.match(/(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)/u);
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
    entries.push({
      id,
      savedAt,
      revision: revisionOf(raw),
      ...counts,
      ...(isV1MigrationBackup(file) ? { isV1MigrationBackup: true } : {}),
    });
  }
  return entries;
}

/** 一键从历史快照恢复：恢复本身也走正常保存流程（当前版本先入历史，可再撤回）。v1 快照恢复时自动无损迁移。 */
export async function restoreWorldMapFromHistory(
  bookRoot: string,
  historyId: string,
  expectedRevision?: string | null,
  options: { readonly label?: string; readonly alreadyLocked?: boolean } = {},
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
  // 版本检查与恢复写入在同一把锁内。旧调用方仍可显式恢复损坏地图。
  // 恢复记为 restore 并追加版本（恢复前的当前状态已由保存流程落进历史快照，可再撤回）。
  const run = () =>
    saveWorldMapLocked(bookRoot, normalized, {
      allowHistoryRestore: true,
      expectedRevision,
      enforceRevision: expectedRevision !== undefined,
      collab: { updatedBy: "restore", appendVersion: { label: options.label ?? `恢复历史快照 ${cleanId}` } },
    });
  return options.alreadyLocked ? run() : withWorldMapWrite(bookRoot, run);
}

// ---------------------------------------------------------------------------
// 经纬同步（纯函数，绝不覆盖作者手工摆放；新地点一律进「待放置」托盘，无 placement）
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

const FACTION_PALETTE = [
  "#c0392b", "#2980b9", "#27ae60", "#8e44ad", "#d35400",
  "#16a085", "#f39c12", "#7f8c8d", "#2c3e50", "#e84393",
];

/**
 * 从经纬条目同步地点与势力进地图草稿（纯函数）：
 * - 只增不改：已存在 jingweiEntryId 对应的节点/势力只补齐空缺的 summary，绝不覆盖作者已摆放的
 *   落点、kind 与手工连线；也绝不删除作者手工添加的节点；
 * - 新地点一律没有 placement（进「待放置」托盘）：v2 起坐标只在所属那张图内有意义，
 *   同步器不知道该把地点放到哪张图，绝不编造坐标（v1 时代的 gridPosition 硬塞已删除）；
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

  const usedNames = new Set(next.locations.map((loc) => loc.name));
  for (const entry of pendingLocations) {
    const name = entry.title.trim();
    if (usedNames.has(name)) continue;
    const summary = entry.summaryMd?.trim() || entry.contentMd?.trim().slice(0, 400) || undefined;
    next.locations.push({
      id: `loc-${randomUUID().slice(0, 8)}`,
      name,
      kind: locationKindFromFields(entry.fields),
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

// ---------------------------------------------------------------------------
// 地图树结构操作（纯函数，全部可一步撤销：旧图进 archivedMaps 并携带落点快照）
// ---------------------------------------------------------------------------

function defaultFrameForKind(kind: MapKind, scaleTier: MapScaleTier): MapFrame {
  if (familyOfKind(kind) === "planet") {
    return { kind: "planet", radiusKm: 6371, textureKind: "procedural" };
  }
  if (familyOfKind(kind) === "space") {
    return scaleTier === "galaxy"
      ? { kind: "space", unit: "ly", extent: 50_000 }
      : { kind: "space", unit: "AU", extent: 60 };
  }
  return { kind: "2d", aspect: 2, northUp: true };
}

export interface WrapRootMapSpec {
  readonly id?: string;
  readonly name: string;
  readonly scaleTier: MapScaleTier;
  readonly kind: MapKind;
  readonly frame?: MapFrame;
}

/**
 * 在最顶层上方补一层：给当前根图加一张父图（§3.4 审阅补充，直接生效、写快照、可撤销）。
 * 原根图的 id、上面的全部落点、坐标与标注一律不变——它只是从「根」变成「新根的直接子图」。
 */
export function wrapRootMapAbove(doc: WorldAtlasDocument, newRootSpec: WrapRootMapSpec): WorldAtlasDocument {
  const isStack = false;
  assertKindAllowed(newRootSpec.scaleTier, newRootSpec.kind, isStack);
  const oldRoot = getMapNodeById(doc, doc.rootMapId);
  if (!oldRoot) {
    throw new WorldMapError(`根图「${doc.rootMapId}」不存在，文档结构已损坏。`, "WORLD_MAP_CORRUPTED");
  }
  const newRootId = newRootSpec.id?.trim() || `map-${randomUUID().slice(0, 8)}`;
  if (doc.maps.some((m) => m.id === newRootId) || doc.archivedMaps.some((m) => m.id === newRootId)) {
    throw new WorldMapError(`地图 id「${newRootId}」已存在。`, "WORLD_MAP_INVALID_INPUT", {
      what: "新父图需要一个唯一的 id。",
      why: "地图 id 是跨图引用（落点、叠层、重建链）的唯一锚点，重复会让撤销与寻路失去确定性。",
      next: "换一个 id，或不传 id 让系统自动生成。",
    });
  }
  const newRoot: MapNode = {
    id: newRootId,
    name: newRootSpec.name.trim() || "上层地图",
    scaleTier: newRootSpec.scaleTier,
    kind: newRootSpec.kind,
    frame: newRootSpec.frame ?? defaultFrameForKind(newRootSpec.kind, newRootSpec.scaleTier),
    versions: [],
    createdAt: Date.now(),
  };
  const maps = doc.maps.map((m) => (m.id === doc.rootMapId ? { ...m, parentMapId: newRootId } : m));
  return {
    ...doc,
    rootMapId: newRootId,
    maps: [newRoot, ...maps],
  };
}

export interface DeleteMapNodeResult {
  readonly doc: WorldAtlasDocument;
  /** 被提级（改挂到被删图的父图/根图）的子图 id。 */
  readonly reparentedChildMapIds: readonly string[];
  /** 因失去落点图而回到托盘的地点 id。 */
  readonly trayLocationIds: readonly string[];
}

/**
 * 删除一张图（不进回收站的只有结构引用：边/势力/角色锚点按 id 引用地点，不受影响）：
 * - 根图不可删除（书必须永远有且只有一张根图）；
 * - 它的直接子图提级挂到被删图的父图（被删图无父图时挂到根图）；
 * - 落在它上面的地点回到托盘（原落点快照存进归档元数据，可一步撤销）；
 * - 旧图本体进 archivedMaps；标注、势力范围等按 mapId 引用它的数据原样保留（撤销时完整还原）。
 */
export function deleteMapNode(doc: WorldAtlasDocument, mapId: string): DeleteMapNodeResult {
  if (mapId === doc.rootMapId) {
    throw new WorldMapError("根图不可删除。", "WORLD_MAP_INVALID_INPUT", {
      what: "你尝试删除的是这本书的根图。",
      why: "根图是地图树的最顶层，删掉它整棵树就无处挂载；这等价于删除整张世界地图。",
      next: "想换掉顶层结构请用「在最顶层上方补一层」或重建该层；想清空这本书的地图请直接删除文档。",
    });
  }
  const target = getMapNodeById(doc, mapId);
  if (!target) {
    throw new WorldMapError(`找不到地图「${mapId}」。`, "WORLD_MAP_NOT_FOUND");
  }

  const reparentTarget = target.parentMapId ?? doc.rootMapId;
  const children = getChildMaps(doc, mapId);
  const placedLocations = getLocationsOnMap(doc, mapId);
  const now = Date.now();

  const childReparentSnapshots: Record<string, string | undefined> = {};
  for (const child of children) {
    childReparentSnapshots[child.id] = child.parentMapId;
  }
  const placementSnapshots: Record<string, LocationPlacement | null> = {};
  for (const loc of placedLocations) {
    placementSnapshots[loc.id] = loc.placement ?? null;
  }

  const archivedNode: MapNode = {
    ...target,
    archiveMeta: {
      reason: "delete",
      archivedAt: now,
      placementSnapshots,
      childReparentSnapshots,
      originalParentMapId: target.parentMapId,
    },
  };

  const maps = doc.maps
    .filter((m) => m.id !== mapId)
    .map((m) => (m.parentMapId === mapId ? { ...m, parentMapId: reparentTarget } : m));
  const locations = doc.locations.map((loc) =>
    loc.placement?.mapId === mapId ? { ...loc, placement: undefined } : loc,
  );

  return {
    doc: {
      ...doc,
      maps,
      locations,
      archivedMaps: [...doc.archivedMaps, archivedNode],
    },
    reparentedChildMapIds: children.map((c) => c.id),
    trayLocationIds: placedLocations.map((l) => l.id),
  };
}

export interface RebuildMapLayerOptions {
  readonly scaleTier?: MapScaleTier;
  readonly name?: string;
  readonly frame?: MapFrame;
  /** 2D → 2D 画幅比例变化时：fit 等比放入（默认）或 crop 裁切直通。 */
  readonly aspectMode?: "fit" | "crop";
  readonly newMapId?: string;
  /** 落点坐标换算不出来（主要是涉及星图）时进托盘；显式传 false 可强制全部托盘。默认 true。 */
  readonly migratePlacements?: boolean;
}

export interface RebuildMapLayerResult {
  readonly doc: WorldAtlasDocument;
  readonly newMapId: string;
  /** 成功换算落到新图的地点数。 */
  readonly migratedPlacements: number;
  /** 换算不出来（或强制）回到托盘的地点数。 */
  readonly trayPlacements: number;
  /** 成功换算锚点范围的子图数。 */
  readonly migratedChildAnchors: number;
  /** 锚点范围无法换算被清空的子图数。 */
  readonly droppedChildAnchors: number;
}

function convertAnchorExtent(
  anchor: AnchorExtent,
  fromKind: MapKind,
  toKind: MapKind,
  aspectMode: "fit" | "crop",
  fromFrame: MapFrame,
  toFrame: MapFrame,
): AnchorExtent | undefined {
  const fromFamily = familyOfKind(fromKind);
  const toFamily = familyOfKind(toKind);

  if (anchor.shape === "polygon") {
    if (fromFamily !== "2d" || toFamily !== "2d") {
      // 2D 多边形 → 星球：逐点等距圆柱换算成经纬框（包络盒）。
      if (fromFamily === "2d" && toFamily === "planet") {
        const converted = migratePositions(fromKind, toKind, anchor.points.map((pt, i) => ({ refId: `p${i}`, pos: pt })), { aspectMode });
        if (converted.some((r) => !r.migrated || !r.pos || !("lat" in r.pos))) return undefined;
        const lats = converted.map((r) => (r.pos as { lat: number }).lat);
        const lons = converted.map((r) => (r.pos as { lon: number }).lon);
        return {
          shape: "latlon-box",
          west: Math.min(...lons),
          south: Math.min(...lats),
          east: Math.max(...lons),
          north: Math.max(...lats),
        };
      }
      return undefined;
    }
    const fromAspect = fromFrame.kind === "2d" ? fromFrame.aspect : undefined;
    const toAspect = toFrame.kind === "2d" ? toFrame.aspect : undefined;
    const converted = migratePositions(fromKind, toKind, anchor.points.map((pt, i) => ({ refId: `p${i}`, pos: pt })), {
      aspectMode,
      ...(fromAspect !== undefined ? { fromAspect } : {}),
      ...(toAspect !== undefined ? { toAspect } : {}),
    });
    if (converted.some((r) => !r.migrated || !r.pos || !("u" in r.pos))) return undefined;
    return { shape: "polygon", points: converted.map((r) => r.pos as Pos2D) };
  }

  if (anchor.shape === "latlon-box") {
    if (fromFamily === "planet" && toFamily === "planet") return anchor;
    if (fromFamily === "planet" && toFamily === "2d") {
      // 经纬框 → 2D：换算四角取包络多边形。
      const corners: Pos[] = [
        { lat: anchor.north, lon: anchor.west },
        { lat: anchor.north, lon: anchor.east },
        { lat: anchor.south, lon: anchor.east },
        { lat: anchor.south, lon: anchor.west },
      ];
      const converted = migratePositions(fromKind, toKind, corners.map((pos, i) => ({ refId: `c${i}`, pos })), { aspectMode });
      if (converted.some((r) => !r.migrated || !r.pos || !("u" in r.pos))) return undefined;
      return { shape: "polygon", points: converted.map((r) => r.pos as Pos2D) };
    }
    return undefined;
  }

  // sphere-radius：只有星图 → 星图才有意义，但跨星图重建一律不进（量级/单位可能变）。
  return undefined;
}

/**
 * 重建这一层（§3.5，直接生效、写快照、可撤销，不走 candidate 待审批）：
 * 换一个图种/尺度重新出这张图。旧图原样进 archivedMaps（含全部落点/锚点/挂载快照），
 * 新图继承它的嵌套位置（父图、代表地点、叠层、舞台关联）：
 * - 落点按 migratePositions 换算（2D↔2D 直通/fit，2D↔planet 等距圆柱，涉星图一律托盘）；
 * - 子图改挂到新图，锚点范围能换算则换算、不能则清空（原值在归档快照里）；
 * - 版本历史不随图种迁移（那是旧画布的产物），新图从空版本表重新开始；
 * - 被重建的是根图时，新图直接成为根图。
 */
export function rebuildMapLayer(
  doc: WorldAtlasDocument,
  mapId: string,
  nextKind: MapKind,
  options: RebuildMapLayerOptions = {},
): RebuildMapLayerResult {
  const target = getMapNodeById(doc, mapId);
  if (!target) {
    throw new WorldMapError(`找不到地图「${mapId}」。`, "WORLD_MAP_NOT_FOUND");
  }
  const nextScaleTier = options.scaleTier ?? target.scaleTier;
  assertKindAllowed(nextScaleTier, nextKind, target.stack !== undefined);

  const newMapId = options.newMapId?.trim() || `map-${randomUUID().slice(0, 8)}`;
  if (newMapId === mapId || doc.maps.some((m) => m.id === newMapId) || doc.archivedMaps.some((m) => m.id === newMapId)) {
    throw new WorldMapError(`重建后的新图 id「${newMapId}」与现有地图冲突。`, "WORLD_MAP_INVALID_INPUT", {
      what: "重建产生的新图需要一个与旧图不同的唯一 id。",
      why: "旧图要原样进归档回收站支撑一步撤销，同 id 会让「在用图」和「归档图」无法区分。",
      next: "换一个 id，或不传 newMapId 让系统自动生成。",
    });
  }

  const frame = options.frame ?? defaultFrameForKind(nextKind, nextScaleTier);
  const aspectMode = options.aspectMode ?? "fit";
  const now = Date.now();

  // 1. 落点迁移
  const placedLocations = getLocationsOnMap(doc, mapId);
  const migrationItems = placedLocations.map((loc) => ({ refId: loc.id, pos: loc.placement!.pos }));
  const shouldMigrate = options.migratePlacements !== false;
  const migrationResults = shouldMigrate
    ? migratePositions(target.kind, nextKind, migrationItems, {
      aspectMode,
      ...(target.frame.kind === "2d" ? { fromAspect: target.frame.aspect } : {}),
      ...(frame.kind === "2d" ? { toAspect: frame.aspect } : {}),
    })
    : migrationItems.map((item) => ({ refId: item.refId, migrated: false as const }));
  const migrationByRef = new Map(migrationResults.map((r) => [r.refId, r]));

  const placementSnapshots: Record<string, LocationPlacement | null> = {};
  let migratedPlacements = 0;
  let trayPlacements = 0;
  const locations = doc.locations.map((loc) => {
    if (loc.placement?.mapId !== mapId) return loc;
    placementSnapshots[loc.id] = loc.placement;
    const result = migrationByRef.get(loc.id);
    if (result?.migrated && result.pos) {
      // 已配准图不是全球等距圆柱图；重建星球要用原配准反算，不能让查证坐标漂移。
      const earth = target.geoRegistration && frame.kind === "planet" ? projectEarthPosition(target, loc.placement.pos) : null;
      if (target.geoRegistration && frame.kind === "planet" && (!earth || Math.abs(earth[1]) > 85)) {
        trayPlacements += 1;
        return { ...loc, placement: undefined };
      }
      migratedPlacements += 1;
      const pos = earth ? { lon: earth[0], lat: earth[1] } : result.pos;
      return { ...loc, placement: { ...loc.placement, mapId: newMapId, pos } };
    }
    trayPlacements += 1;
    return { ...loc, placement: undefined };
  });

  // 2. 子图改挂 + 锚点范围换算
  const children = getChildMaps(doc, mapId);
  const childReparentSnapshots: Record<string, string | undefined> = {};
  const anchorExtentSnapshots: Record<string, AnchorExtent | null> = {};
  let migratedChildAnchors = 0;
  let droppedChildAnchors = 0;
  const childIds = new Set(children.map((c) => c.id));
  const maps = doc.maps.map((m) => {
    if (!childIds.has(m.id)) return m;
    childReparentSnapshots[m.id] = m.parentMapId;
    let nextAnchor = m.anchorExtent;
    if (m.anchorExtent) {
      anchorExtentSnapshots[m.id] = m.anchorExtent;
      const converted = convertAnchorExtent(m.anchorExtent, target.kind, nextKind, aspectMode, target.frame, frame);
      if (converted) {
        migratedChildAnchors += 1;
        nextAnchor = converted;
      } else {
        droppedChildAnchors += 1;
        nextAnchor = undefined;
      }
    }
    return { ...m, parentMapId: newMapId, ...(nextAnchor ? { anchorExtent: nextAnchor } : { anchorExtent: undefined }) };
  });

  // 3. 新图继承嵌套位置；旧图原样归档
  const newNode: MapNode = {
    id: newMapId,
    name: options.name?.trim() || target.name,
    ...(target.parentMapId !== undefined ? { parentMapId: target.parentMapId } : {}),
    ...(target.representsLocationId !== undefined ? { representsLocationId: target.representsLocationId } : {}),
    scaleTier: nextScaleTier,
    kind: nextKind,
    ...(target.stack ? { stack: { ...target.stack } } : {}),
    frame,
    versions: [],
    ...(target.stageIds ? { stageIds: [...target.stageIds] } : {}),
    ...(target.provenance ? { provenance: { ...target.provenance } } : {}),
    createdAt: now,
    rebuiltFromMapId: target.id,
  };

  const archivedNode: MapNode = {
    ...target,
    archiveMeta: {
      reason: "rebuild",
      archivedAt: now,
      placementSnapshots,
      anchorExtentSnapshots,
      childReparentSnapshots,
      replacementMapId: newMapId,
    },
  };

  const nextDoc: WorldAtlasDocument = {
    ...doc,
    rootMapId: doc.rootMapId === mapId ? newMapId : doc.rootMapId,
    maps: [...maps.filter((m) => m.id !== mapId), newNode],
    archivedMaps: [...doc.archivedMaps, archivedNode],
    locations,
  };

  return {
    doc: nextDoc,
    newMapId,
    migratedPlacements,
    trayPlacements,
    migratedChildAnchors,
    droppedChildAnchors,
  };
}

/**
 * 一步撤销：把归档的图恢复原位（rebuild 撤销 = 移除重建产生的新图并把一切挂回原图；
 * delete 撤销 = 原图挂回原父图）。只保证「操作后立刻撤销」这一步的确定性——
 * 撤销后再次重建/删除会产生新的归档条目，互不干扰。
 */
export function restoreArchivedMap(doc: WorldAtlasDocument, archivedMapId: string): WorldAtlasDocument {
  const archived = doc.archivedMaps.find((m) => m.id === archivedMapId);
  if (!archived?.archiveMeta) {
    throw new WorldMapError(`找不到已归档的地图「${archivedMapId}」。`, "WORLD_MAP_NOT_FOUND");
  }
  const meta = archived.archiveMeta;
  const restoredNode: MapNode = { ...archived, archiveMeta: undefined };

  if (meta.reason === "rebuild") {
    const replacementId = meta.replacementMapId;
    if (!replacementId || !getMapNodeById(doc, replacementId)) {
      throw new WorldMapError("重建产生的新图已不存在，无法一步撤销（可手动从历史快照恢复）。", "WORLD_MAP_INVALID_INPUT");
    }
    // 当前仍落在新图上的地点：按快照回原图（快照外的地点 = 重建后新摆的，随新图移除回托盘）。
    const snapshotKeys = new Set(Object.keys(meta.placementSnapshots ?? {}));
    const locations = doc.locations.map((loc) => {
      if (snapshotKeys.has(loc.id)) {
        const original = meta.placementSnapshots![loc.id];
        return original ? { ...loc, placement: original } : { ...loc, placement: undefined };
      }
      if (loc.placement?.mapId === replacementId) {
        return { ...loc, placement: undefined };
      }
      return loc;
    });
    const maps = doc.maps
      .filter((m) => m.id !== replacementId)
      .map((m) => {
        const originalParent = meta.childReparentSnapshots?.[m.id];
        let next = m;
        if (originalParent !== undefined || (m.parentMapId === replacementId && m.id in (meta.childReparentSnapshots ?? {}))) {
          next = { ...next, parentMapId: originalParent };
        } else if (m.parentMapId === replacementId) {
          // 重建之后才挂到新图上的子图（快照里没有它）：新图即将移除，
          // 若不处理 parentMapId 会悬空导致整份文档过不了完整性校验。
          // 重建语义是「同一层换坐标架」，挂回被恢复的原图是唯一能保全
          // 层级关系与钻入历史的选项。
          next = { ...next, parentMapId: archived.id };
        }
        if (m.id in (meta.anchorExtentSnapshots ?? {})) {
          const originalAnchor = meta.anchorExtentSnapshots![m.id];
          next = { ...next, anchorExtent: originalAnchor ?? undefined };
        }
        return next;
      });
    // 级联安全解绑：新图被移除后，一切指向它的 zones / stages.mapIds / annotations 键
    // 都会悬空（regions 与路线只引用地点不受影响）。势力范围与标注都是 2D 归一化坐标，
    // 而重建新旧图代表同一地点，重挂回原图是唯一能保全作者劳动的选项——删除才是丢失。
    const zones = doc.zones.map((zone) =>
      zone.mapId === replacementId ? { ...zone, mapId: archived.id } : zone);
    const stages = doc.stages.map((stage) => (
      stage.mapIds.includes(replacementId)
        ? {
          ...stage,
          mapIds: stage.mapIds.map((id) => (id === replacementId ? archived.id : id)),
        }
        : stage
    ));
    const annotations = { ...doc.annotations };
    if (replacementId in annotations) {
      const moved = annotations[replacementId] ?? [];
      delete annotations[replacementId];
      if (moved.length > 0) {
        annotations[archived.id] = [...(annotations[archived.id] ?? []), ...moved];
      }
    }
    return {
      ...doc,
      rootMapId: doc.rootMapId === replacementId ? archived.id : doc.rootMapId,
      maps: [...maps, restoredNode],
      locations,
      zones,
      stages,
      annotations,
      archivedMaps: doc.archivedMaps.filter((m) => m.id !== archivedMapId),
    };
  }

  // delete 撤销：挂回原父图，恢复落点与子图挂载。
  const locations = doc.locations.map((loc) => {
    const original = meta.placementSnapshots?.[loc.id];
    if (original !== undefined) {
      return original ? { ...loc, placement: original } : { ...loc, placement: undefined };
    }
    return loc;
  });
  const maps = doc.maps.map((m) => {
    if (m.id in (meta.childReparentSnapshots ?? {})) {
      return { ...m, parentMapId: meta.childReparentSnapshots![m.id] };
    }
    return m;
  });
  const restoredWithParent: MapNode = meta.originalParentMapId !== undefined
    ? { ...restoredNode, parentMapId: meta.originalParentMapId }
    : { ...restoredNode, parentMapId: undefined };
  return {
    ...doc,
    maps: [...maps, restoredWithParent],
    locations,
    archivedMaps: doc.archivedMaps.filter((m) => m.id !== archivedMapId),
  };
}
