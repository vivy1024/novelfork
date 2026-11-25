/**
 * 工作流与子代理共用的版本账本原语（VersionLedger v2）。
 *
 * 设计要点：
 * - 单一不可变版本树：每次封存后修改、叙述者修改、回退或显式建版都会新增 rev，parentRev 指向来源形成树，不改写历史。
 * - 写时复制（Copy-on-Write）：出厂定义不存盘（虚拟 rev 0，天然封存）；第一次编辑即生成 rev 1（parentRev: 0），不换 id、不改名。
 * - 防抖保存不刷版本：当前 head 版本未封存（sealed=false）且由同一作者持续编辑时原地更新该 rev，仅递增 ledgerRevision 维持乐观并发。
 * - 运行封存：某版本一旦被工作流运行使用，立即标为 sealed=true；下一次编辑自动开 rev+1。
 */

import { createHash } from "node:crypto";

export const VERSION_LEDGER_SCHEMA_VERSION = 2;

export type VersionLedgerActor = "author" | "narrator" | "evolution";

export type VersionLedgerOrigin =
  | { readonly kind: "builtin"; readonly builtinId: string; readonly builtinFingerprint: string }
  | { readonly kind: "copy"; readonly fromId: string; readonly fromRev: number; readonly fromScope?: "book" | "builtin" | "global" | "external" }
  | { readonly kind: "blank" }
  | { readonly kind: "distilled"; readonly fromNarratorId: string; readonly fromMessageRange: readonly [string, string] };

/** 派生统计缓存（权威证据在运行记录与文风金库，可随时重算）。 */
export interface VersionStats {
  readonly runs?: number;
  readonly wins?: number;
  readonly losses?: number;
  readonly approvals?: number;
  readonly rejections?: number;
  readonly avgEditRatio?: number;
  readonly updatedAt?: number;
}

export interface VersionEntry<T> {
  readonly rev: number;
  readonly body: T;
  /** 回退 / 分叉 / 出厂派生（0）的来源版本；空白新建的首版为 null。 */
  readonly parentRev: number | null;
  readonly createdBy: VersionLedgerActor;
  readonly narratorId?: string;
  readonly note?: string;
  readonly label?: string;
  readonly createdAt: number;
  /** 被运行使用过即封存；封存版本不可原地修改。 */
  readonly sealed: boolean;
  readonly stats?: VersionStats;
}

export interface VersionLedger<T> {
  readonly schemaVersion: typeof VERSION_LEDGER_SCHEMA_VERSION;
  readonly id: string;
  readonly origin: VersionLedgerOrigin;
  /** 默认生效版本号（>= 1）。 */
  readonly head: number;
  /** 每次写盘递增的乐观并发修订号，与语义版本号 rev 解耦。 */
  readonly ledgerRevision: number;
  readonly versions: readonly VersionEntry<T>[];
}

export interface VersionSummary {
  readonly rev: number;
  readonly parentRev: number | null;
  readonly createdBy: VersionLedgerActor;
  readonly narratorId?: string;
  readonly note?: string;
  readonly label?: string;
  readonly createdAt: number;
  readonly sealed: boolean;
  readonly stats?: VersionStats;
}

export interface EditLedgerOptions {
  readonly createdBy: VersionLedgerActor;
  readonly narratorId?: string;
  readonly note?: string;
  readonly label?: string;
  /** 强制开启新版本，即使当前 head 尚未封存。 */
  readonly createNewVersion?: boolean;
  readonly now?: number;
}

export interface CreateLedgerOptions {
  readonly id: string;
  readonly origin: VersionLedgerOrigin;
  readonly createdBy: VersionLedgerActor;
  readonly narratorId?: string;
  readonly note?: string;
  readonly label?: string;
  readonly sealed?: boolean;
  readonly now?: number;
}

/** 字段顺序无关的稳定序列化，用于计算内置基线指纹与无损迁移比对。 */
export function stableJsonStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJsonStringify).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec)
      .filter((key) => rec[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJsonStringify(rec[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function computeBodyFingerprint(value: unknown): string {
  return createHash("sha256").update(stableJsonStringify(value)).digest("hex").slice(0, 16);
}

export function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function maxRevOf<T>(ledger: VersionLedger<T>): number {
  return ledger.versions.reduce((max, entry) => (entry.rev > max ? entry.rev : max), 0);
}

export function getLedgerEntry<T>(ledger: VersionLedger<T>, rev?: number): VersionEntry<T> | undefined {
  const target = rev ?? ledger.head;
  return ledger.versions.find((entry) => entry.rev === target);
}

export function getHeadEntry<T>(ledger: VersionLedger<T>): VersionEntry<T> {
  const found = getLedgerEntry(ledger, ledger.head);
  if (found) return found;
  const last = ledger.versions[ledger.versions.length - 1];
  if (!last) {
    throw new Error(`VersionLedger "${ledger.id}" has no versions`);
  }
  return last;
}

export function summarizeLedgerVersions<T>(ledger: VersionLedger<T>): VersionSummary[] {
  return ledger.versions.map((entry) => ({
    rev: entry.rev,
    parentRev: entry.parentRev,
    createdBy: entry.createdBy,
    ...(entry.narratorId ? { narratorId: entry.narratorId } : {}),
    ...(entry.note ? { note: entry.note } : {}),
    ...(entry.label ? { label: entry.label } : {}),
    createdAt: entry.createdAt,
    sealed: entry.sealed,
    ...(entry.stats ? { stats: entry.stats } : {}),
  }));
}

/** 创建一本全新的版本账本（rev 1）。 */
export function createLedger<T>(body: T, options: CreateLedgerOptions): VersionLedger<T> {
  const now = options.now ?? Date.now();
  const parentRev = options.origin.kind === "builtin" ? 0 : null;
  const first: VersionEntry<T> = {
    rev: 1,
    body: deepClone(body),
    parentRev,
    createdBy: options.createdBy,
    ...(options.narratorId ? { narratorId: options.narratorId } : {}),
    ...(options.note?.trim() ? { note: options.note.trim() } : {}),
    ...(options.label?.trim() ? { label: options.label.trim() } : {}),
    createdAt: now,
    sealed: options.sealed ?? false,
  };
  return {
    schemaVersion: VERSION_LEDGER_SCHEMA_VERSION,
    id: options.id,
    origin: options.origin,
    head: 1,
    ledgerRevision: 1,
    versions: [first],
  };
}

/**
 * 写时复制编辑：
 * - 若当前 head 未封存、未要求强制新建版本、且同为作者编辑（narrator/evolution 每次改动独立留版），原地更新 head；
 * - 否则自动开 maxRev + 1（parentRev 指向当前 head），不改写历史。
 */
export function editLedger<T>(
  ledger: VersionLedger<T>,
  nextBody: T,
  options: EditLedgerOptions,
): { readonly ledger: VersionLedger<T>; readonly rev: number; readonly createdNewVersion: boolean } {
  const now = options.now ?? Date.now();
  const headEntry = getHeadEntry(ledger);
  const mustFork =
    headEntry.sealed ||
    options.createNewVersion === true ||
    options.createdBy !== "author" ||
    headEntry.createdBy !== "author";

  if (!mustFork) {
    const updatedEntry: VersionEntry<T> = {
      ...headEntry,
      body: deepClone(nextBody),
      ...(options.note !== undefined ? (options.note.trim() ? { note: options.note.trim() } : {}) : {}),
      ...(options.label !== undefined ? (options.label.trim() ? { label: options.label.trim() } : {}) : {}),
      createdAt: now,
    };
    return {
      ledger: {
        ...ledger,
        ledgerRevision: ledger.ledgerRevision + 1,
        versions: ledger.versions.map((entry) => (entry.rev === headEntry.rev ? updatedEntry : entry)),
      },
      rev: headEntry.rev,
      createdNewVersion: false,
    };
  }

  const nextRev = maxRevOf(ledger) + 1;
  const nextEntry: VersionEntry<T> = {
    rev: nextRev,
    body: deepClone(nextBody),
    parentRev: headEntry.rev,
    createdBy: options.createdBy,
    ...(options.narratorId ? { narratorId: options.narratorId } : {}),
    ...(options.note?.trim() ? { note: options.note.trim() } : {}),
    ...(options.label?.trim() ? { label: options.label.trim() } : {}),
    createdAt: now,
    sealed: false,
  };
  return {
    ledger: {
      ...ledger,
      head: nextRev,
      ledgerRevision: ledger.ledgerRevision + 1,
      versions: [...ledger.versions, nextEntry],
    },
    rev: nextRev,
    createdNewVersion: true,
  };
}

/**
 * 回退到历史版本（含 rev 0 出厂基线）：以目标版本 body 为底开一个新版本，不改写历史。
 */
export function rollbackLedger<T>(
  ledger: VersionLedger<T>,
  targetRev: number,
  options: {
    readonly builtinBody?: T;
    readonly createdBy: VersionLedgerActor;
    readonly narratorId?: string;
    readonly note?: string;
    readonly now?: number;
  },
): { readonly ledger: VersionLedger<T>; readonly rev: number } | null {
  let sourceBody: T | undefined;
  if (targetRev === 0) {
    if (ledger.origin.kind !== "builtin" || options.builtinBody === undefined) return null;
    sourceBody = options.builtinBody;
  } else {
    sourceBody = getLedgerEntry(ledger, targetRev)?.body;
  }
  if (sourceBody === undefined) return null;

  const nextRev = maxRevOf(ledger) + 1;
  const defaultNote = targetRev === 0 ? "回退到出厂版本" : `回退到 v${targetRev}`;
  const nextEntry: VersionEntry<T> = {
    rev: nextRev,
    body: deepClone(sourceBody),
    parentRev: targetRev,
    createdBy: options.createdBy,
    ...(options.narratorId ? { narratorId: options.narratorId } : {}),
    note: options.note?.trim() || defaultNote,
    createdAt: options.now ?? Date.now(),
    sealed: false,
  };
  return {
    ledger: {
      ...ledger,
      head: nextRev,
      ledgerRevision: ledger.ledgerRevision + 1,
      versions: [...ledger.versions, nextEntry],
    },
    rev: nextRev,
  };
}

/** 封存指定版本（被运行用过之后即不可原地改写）；已是封存态时返回原对象不加写盘。 */
export function sealLedgerVersion<T>(
  ledger: VersionLedger<T>,
  rev: number,
): { readonly ledger: VersionLedger<T>; readonly changed: boolean } {
  const target = getLedgerEntry(ledger, rev);
  if (!target || target.sealed) return { ledger, changed: false };
  return {
    changed: true,
    ledger: {
      ...ledger,
      versions: ledger.versions.map((entry) => (entry.rev === rev ? { ...entry, sealed: true } : entry)),
    },
  };
}

/** 切换默认生效版本（head）。 */
export function setLedgerHead<T>(
  ledger: VersionLedger<T>,
  rev: number,
): VersionLedger<T> | null {
  if (!getLedgerEntry(ledger, rev)) return null;
  if (ledger.head === rev) return ledger;
  return {
    ...ledger,
    head: rev,
    ledgerRevision: ledger.ledgerRevision + 1,
  };
}

/** 给指定版本打标或清除里程碑名。 */
export function labelLedgerVersion<T>(
  ledger: VersionLedger<T>,
  rev: number,
  label: string | null,
): VersionLedger<T> | null {
  if (!getLedgerEntry(ledger, rev)) return null;
  const trimmed = label?.trim() || "";
  return {
    ...ledger,
    ledgerRevision: ledger.ledgerRevision + 1,
    versions: ledger.versions.map((entry) => {
      if (entry.rev !== rev) return entry;
      if (!trimmed) {
        const { label: _removed, ...rest } = entry;
        return rest;
      }
      return { ...entry, label: trimmed };
    }),
  };
}
