/**
 * 世界地图协作台账（对齐 engine/canvas-collab 契约）。
 *
 * 地图文件本身仍以 sha256 内容指纹做路由层乐观并发（作者面板的 expectedRevision）；
 * 这里另记一条叙述者可见的协作台账：
 * - `revision`：每次成功保存单调加一（从 0 = 尚无地图文件 开始）；
 * - `updatedBy`：最近一次是作者手改（user）、AI 写入（agent）还是恢复（restore）；
 * - `versions`：只在 AI 写入与恢复时追加，记录增改删计数、改动 id 与写入前快照 id（writeBeforeRevisionId），
 *   聊天卡的「撤销这次修改」据此恢复；作者连续手改不刷版本。
 *
 * 台账文件 `story/.world-map-collab.json`（不放进 .history/world-map，避免被快照滚动清理误删）。
 * 台账与地图文件对不上（地图被台账之外的途径改过）时，按作者手改补记一次 revision。
 * 读写都在 withWorldMapWrite 锁内由 store 调用；台账写失败只告警、不阻断地图保存。
 */

import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  CANVAS_MAX_CHANGED_IDS,
  CANVAS_MAX_VERSIONS,
  capChangeSet,
  countChangeSet,
  createCanvasSelectionStore,
  EMPTY_CHANGE_SET,
  type CanvasChangeSet,
  type CanvasCollabState,
  type CanvasUpdatedBy,
  type CanvasVersionSummary,
} from "../canvas-collab/index.js";
import { writeFileAtomic } from "../writing-resource/atomic-write.js";
import { diffWorldMapDocuments } from "./map-diff.js";
import type { WorldMapDocument } from "./types.js";

export { diffWorldMapDocuments };

export const WORLD_MAP_COLLAB_RELATIVE_PATH = join("story", ".world-map-collab.json");

export interface WorldMapCollabVersion extends CanvasVersionSummary {
  /** 写入后的地图内容指纹（sha256）。 */
  readonly contentHash: string;
  /** 本次改动的 id（超过上限时省略，计数仍准确）。 */
  readonly changes: CanvasChangeSet;
  readonly changesTruncated?: boolean;
  readonly reason?: string;
  readonly toolUseId?: string;
}

export interface WorldMapCollabLedger extends CanvasCollabState {
  readonly schemaVersion: 1;
  /** 台账记录时地图文件的内容指纹；null 表示尚无地图文件。 */
  readonly contentHash: string | null;
  readonly versions: readonly WorldMapCollabVersion[];
}

export interface WorldMapCollabWrite {
  readonly updatedBy: CanvasUpdatedBy;
  /** 追加版本（AI 写入与恢复）；作者手改不传。 */
  readonly appendVersion?: {
    readonly label?: string;
    readonly reason?: string;
    readonly toolUseId?: string;
  };
}

export interface WorldMapCollabCommit {
  readonly state: CanvasCollabState;
  readonly changes: CanvasChangeSet;
  readonly changesTruncated: boolean;
  readonly version?: WorldMapCollabVersion;
}

function hashOf(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

function emptyLedger(): WorldMapCollabLedger {
  return { schemaVersion: 1, revision: 0, updatedBy: "user", updatedAt: 0, contentHash: null, versions: [] };
}

function isUpdatedBy(value: unknown): value is CanvasUpdatedBy {
  return value === "agent" || value === "user" || value === "restore";
}

async function readLedgerFile(bookRoot: string): Promise<WorldMapCollabLedger> {
  const raw = await readFile(join(bookRoot, WORLD_MAP_COLLAB_RELATIVE_PATH), "utf8").catch(() => null);
  if (raw === null) return emptyLedger();
  try {
    const parsed = JSON.parse(raw) as Partial<WorldMapCollabLedger>;
    if (parsed.schemaVersion !== 1 || typeof parsed.revision !== "number" || !Number.isSafeInteger(parsed.revision)) {
      return emptyLedger();
    }
    return {
      schemaVersion: 1,
      revision: Math.max(0, parsed.revision),
      updatedBy: isUpdatedBy(parsed.updatedBy) ? parsed.updatedBy : "user",
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      contentHash: typeof parsed.contentHash === "string" ? parsed.contentHash : null,
      versions: Array.isArray(parsed.versions) ? parsed.versions.filter((v): v is WorldMapCollabVersion =>
        Boolean(v) && typeof v.id === "string" && typeof v.revision === "number" && typeof v.contentHash === "string") : [],
    };
  } catch {
    // 台账损坏不影响地图本身：从头记，下次写入覆盖。
    return emptyLedger();
  }
}

/**
 * 读取台账并与当前地图指纹对齐：对不上时视为台账之外的作者手改，补记一次 revision（不落盘，下次写入时一并持久化）。
 * @param currentHash 当前地图文件的 sha256（无文件为 null）。
 */
export async function readWorldMapCollab(bookRoot: string, currentHash: string | null): Promise<WorldMapCollabLedger> {
  const ledger = await readLedgerFile(bookRoot);
  if (ledger.contentHash === currentHash) return ledger;
  if (ledger.contentHash === null && currentHash !== null && ledger.revision === 0) {
    // 台账出现之前就已有的地图：作为基线修订 1。
    return { ...ledger, revision: 1, updatedBy: "user", contentHash: currentHash };
  }
  return { ...ledger, revision: ledger.revision + 1, updatedBy: "user", updatedAt: Date.now(), contentHash: currentHash };
}

/**
 * 地图保存后记账（调用方已持有 withWorldMapWrite 锁）。
 * @param previousRaw 保存前磁盘原文（无文件为 null）
 * @param payload 本次写入的原文
 * @param writeBeforeRevisionId 写入前快照 id（history 快照文件名，不含 .json）
 */
export async function commitWorldMapCollab(
  bookRoot: string,
  input: {
    readonly previousRaw: string | null;
    readonly previousDoc: WorldMapDocument | null;
    readonly payload: string;
    readonly nextDoc: WorldMapDocument;
    readonly writeBeforeRevisionId?: string;
    readonly collab?: WorldMapCollabWrite;
    readonly now?: number;
  },
): Promise<WorldMapCollabCommit> {
  const now = input.now ?? Date.now();
  const previousHash = input.previousRaw === null ? null : hashOf(input.previousRaw);
  const base = await readWorldMapCollab(bookRoot, previousHash);
  const nextHash = hashOf(input.payload);
  const fullChanges = diffWorldMapDocuments(input.previousDoc, input.nextDoc);
  const { changes, truncated } = capChangeSet(fullChanges, CANVAS_MAX_CHANGED_IDS);
  // 内容没变（重复保存）不刷 revision。
  if (previousHash === nextHash) {
    return { state: { revision: base.revision, updatedBy: base.updatedBy, updatedAt: base.updatedAt }, changes: EMPTY_CHANGE_SET, changesTruncated: false };
  }
  const updatedBy = input.collab?.updatedBy ?? "user";
  const revision = base.revision + 1;
  if (input.previousRaw === null && updatedBy === "user" && !input.collab?.appendVersion && base.revision === 0 && base.versions.length === 0) {
    // 作者首次建图：不落台账文件（读取时会把无台账的现有地图当作基线修订 1，结果等价），保持 story/ 目录干净。
    return { state: { revision, updatedBy, updatedAt: now }, changes, changesTruncated: truncated };
  }
  let version: WorldMapCollabVersion | undefined;
  if (input.collab?.appendVersion) {
    const counts = countChangeSet(fullChanges);
    const meta = input.collab.appendVersion;
    version = {
      id: `wmv_${now.toString(36)}_${randomUUID().slice(0, 6)}`,
      revision,
      at: now,
      author: updatedBy,
      ...(meta.label ? { label: meta.label.slice(0, 200) } : {}),
      ...counts,
      ...(input.writeBeforeRevisionId ? { writeBeforeRevisionId: input.writeBeforeRevisionId } : {}),
      contentHash: nextHash,
      changes,
      ...(truncated ? { changesTruncated: true } : {}),
      ...(meta.reason ? { reason: meta.reason.slice(0, 400) } : {}),
      ...(meta.toolUseId ? { toolUseId: meta.toolUseId } : {}),
    };
  }
  const ledger: WorldMapCollabLedger = {
    schemaVersion: 1,
    revision,
    updatedBy,
    updatedAt: now,
    contentHash: nextHash,
    versions: version ? [version, ...base.versions].slice(0, CANVAS_MAX_VERSIONS) : base.versions,
  };
  try {
    await writeFileAtomic(join(bookRoot, WORLD_MAP_COLLAB_RELATIVE_PATH), `${JSON.stringify(ledger, null, 2)}\n`);
  } catch (error) {
    // 台账是协作提示层：写失败不回滚地图（地图已原子落盘），但必须留痕。
    console.warn("[world-map] collab ledger write failed:", error);
  }
  return { state: { revision, updatedBy, updatedAt: now }, changes, changesTruncated: truncated, ...(version ? { version } : {}) };
}

/** 作者在地图面板上的当前选区（进程内，5 分钟有效）。键为 bookId。 */
export const worldMapSelectionStore = createCanvasSelectionStore();
