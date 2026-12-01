/**
 * 写前召回记录（服务端自记，模型不传任何参数）。
 *
 * chapter.preflight 通过时把本章召回包交给 Agent，同时在这里记一笔「这个会话、这本书、这一章已召回」；
 * chapter.commit（mode=new）入库前查这笔记录，证明这一章的正文是在拿到召回包之后生成的，而不是凭对话残留现编。
 *
 * 为什么不让模型回传凭证：凭证只是服务端自己发、自己验的一次性回执。会话身份（叙述者 id）由宿主
 * 可信传入，书和章号也由服务端确定，让模型抄写一串随机 token 再原样传回只是多一道会出错的手续，
 * 不增加任何保证。
 *
 * 存储分两层：
 * - 内存 Map（主索引，带 TTL）：进程内全部读写走它，既有同步调用方签名不变；
 * - 磁盘缓存（可选兜底）：调用方传入 bookRoot 时按书写到 `<bookRoot>/story/.write-recall-cache.json`（原子写），
 *   随记录保存召回包本体。进程重启后 commit 凭磁盘恢复记录与召回包，一章不必重新装配召回，
 *   也不再用「重启即失忆」换简洁。
 *
 * 磁盘缓存的纪律：
 * - 它是派生物不是权威：召回的权威证据仍是 narrative_retrieval_log 与写作注入保留件；
 *   缓存丢失的最坏后果只是要求重新 preflight，不会放过未召回的写入（fail-closed）；
 * - 不进书籍档案导出/导入（book-archive/registry.ts 排除）：记录绑定源机器的叙述者会话，
 *   换机后无意义，导入复活的缓存只会挡住正当的重新召回；
 * - 不复用 writing-injection-preserve 保留件：保留件每书只有一份、会被 memory.read 的任何写作召回
 *   覆盖，也不区分会话，用它当记录既会被无关调用顶掉，又挡不住别的会话借用；
 * - 读盘损坏 / JSON 解析失败 / 字段校验不通过一律按没召回处理，绝不抛未捕获异常。
 *
 * 记录在 TTL 内对同一章可重复使用（审计不过改稿后重提不必重新召回），只对记录时的会话、书和章号有效。
 */
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { DiagnosticExplanation } from "./diagnostic-explanation.js";
import { NarrativeContextPackageSchema, type NarrativeContextPackage } from "../engine/narrative-memory/types.js";

/** 30 分钟：覆盖一次正常的写章 + 一两轮审计改稿；超过就该重新召回，前情可能已变。 */
export const RECALL_RECORD_TTL_MS = 30 * 60 * 1000;

/** 每书一份的写前召回磁盘缓存文件名（story/ 目录下，含点前缀）。 */
export const WRITE_RECALL_CACHE_FILE = ".write-recall-cache.json";

/** 磁盘缓存结构版本与容量：只保留未过期的最近几章记录，每次写入整体覆盖。 */
const WRITE_RECALL_CACHE_VERSION = 1;
const WRITE_RECALL_CACHE_MAX_ENTRIES = 8;

/** 防止异常调用把 Map 撑爆；超出时按记录顺序淘汰最旧的。 */
const MAX_ACTIVE_RECORDS = 512;

/**
 * 没有会话身份时（测试、宿主未传 sessionId 的内部调用）共用的会话键。
 * 生产写章都经叙述者工具调用进来，宿主总会带上叙述者 id。
 */
const ANONYMOUS_SESSION = "__no-session__";

export interface RecallRecord {
  readonly sessionId: string;
  readonly bookId: string;
  readonly chapterNumber: number;
  /** 召回包指纹（sections 原文的 sha256），用于诊断「这章是按哪一份召回写的」。 */
  readonly packageFingerprint: string;
  readonly recordedAt: number;
  readonly expiresAt: number;
  /**
   * preflight 装配出的召回包本体（批次 2）：chapter.commit 核验命中后直接复用，
   * 一章只装配一次召回。升级前写入的旧记录没有该字段——核验仍放行，pipeline 回退重建上下文。
   */
  readonly pack?: NarrativeContextPackage;
}

const records = new Map<string, RecallRecord>();

function recordKey(sessionId: string | undefined, bookId: string, chapterNumber: number): string {
  return `${sessionId?.trim() || ANONYMOUS_SESSION}\u0000${bookId}\u0000${chapterNumber}`;
}

function normalizeSession(sessionId: string | undefined): string {
  return sessionId?.trim() || ANONYMOUS_SESSION;
}

function pruneExpired(now: number): void {
  for (const [key, record] of records) {
    if (record.expiresAt <= now) records.delete(key);
  }
  while (records.size > MAX_ACTIVE_RECORDS) {
    const oldest = records.keys().next().value;
    if (oldest === undefined) break;
    records.delete(oldest);
  }
}

/** 书的磁盘缓存路径：`<bookRoot>/story/.write-recall-cache.json`。 */
export function writeRecallCachePath(bookRoot: string): string {
  return join(bookRoot, "story", WRITE_RECALL_CACHE_FILE);
}

/** 磁盘缓存文件结构：版本号 + 以记录键索引的记录表。 */
interface WriteRecallCacheFileShape {
  readonly version: number;
  readonly entries: Record<string, unknown>;
}

/**
 * 校验并还原一条磁盘记录；任何字段不合格都返回 null（该条按没召回处理）。
 * pack 用与装配侧同一份 NarrativeContextPackageSchema 校验：装配产物本身经 schema.parse 产出，
 * round-trip 必然过检；过不了的就是被改坏或版本不对的旧文件——此时只丢 pack 不丢记录，
 * 核验仍可放行（pipeline 回退重建上下文），记录本体损坏才整条丢弃。
 */
function coerceDiskRecord(value: unknown): RecallRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.sessionId !== "string" || !raw.sessionId) return null;
  if (typeof raw.bookId !== "string" || !raw.bookId) return null;
  if (typeof raw.chapterNumber !== "number" || !Number.isInteger(raw.chapterNumber) || raw.chapterNumber < 1) return null;
  if (typeof raw.packageFingerprint !== "string" || !raw.packageFingerprint) return null;
  if (typeof raw.recordedAt !== "number" || !Number.isFinite(raw.recordedAt)) return null;
  if (typeof raw.expiresAt !== "number" || !Number.isFinite(raw.expiresAt)) return null;
  const base = {
    sessionId: raw.sessionId,
    bookId: raw.bookId,
    chapterNumber: raw.chapterNumber,
    packageFingerprint: raw.packageFingerprint,
    recordedAt: raw.recordedAt,
    expiresAt: raw.expiresAt,
  };
  if (raw.pack === undefined) return base;
  const pack = NarrativeContextPackageSchema.safeParse(raw.pack);
  return pack.success ? { ...base, pack: pack.data as NarrativeContextPackage } : base;
}

/** 读磁盘缓存；文件缺失/损坏/版本不符时返回空表（fail-closed，绝不抛）。 */
function readDiskCache(bookRoot: string): Map<string, RecallRecord> {
  const entries = new Map<string, RecallRecord>();
  let text: string;
  try {
    text = readFileSync(writeRecallCachePath(bookRoot), "utf8");
  } catch {
    return entries;
  }
  let parsed: WriteRecallCacheFileShape;
  try {
    parsed = JSON.parse(text) as WriteRecallCacheFileShape;
  } catch {
    return entries;
  }
  if (!parsed || typeof parsed !== "object" || parsed.version !== WRITE_RECALL_CACHE_VERSION) return entries;
  if (!parsed.entries || typeof parsed.entries !== "object" || Array.isArray(parsed.entries)) return entries;
  for (const [key, value] of Object.entries(parsed.entries)) {
    const record = coerceDiskRecord(value);
    if (record && recordKey(record.sessionId, record.bookId, record.chapterNumber) === key) {
      entries.set(key, record);
    }
  }
  return entries;
}

/**
 * 把缓存原子落盘（临时文件 + rename，rename 失败退化为整文件拷贝）。只保留未过期的最近
 * WRITE_RECALL_CACHE_MAX_ENTRIES 条。写盘失败（占用/权限/磁盘满）静默放弃：缓存写不上不等于
 * 召回失败，内存记录照常生效，最坏只是重启后需重新 preflight。
 */
function writeDiskCache(bookRoot: string, entries: Map<string, RecallRecord>, now: number): void {
  const fresh = [...entries.entries()]
    .filter(([, record]) => now < record.expiresAt)
    .sort((a, b) => b[1].recordedAt - a[1].recordedAt)
    .slice(0, WRITE_RECALL_CACHE_MAX_ENTRIES);
  const payload = `${JSON.stringify({
    version: WRITE_RECALL_CACHE_VERSION,
    entries: Object.fromEntries(fresh),
  }, null, 2)}\n`;
  const target = writeRecallCachePath(bookRoot);
  const dir = join(bookRoot, "story");
  const temporary = join(dir, `.${WRITE_RECALL_CACHE_FILE}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(temporary, payload, "utf8");
    try {
      renameSync(temporary, target);
    } catch {
      // Windows 上目标已存在或被瞬时占用时 rename 可能 EPERM：退化为整文件拷贝再清理临时文件。
      // 读者侧 fail-closed（半截文件解析失败按没召回处理），这个退化不破坏一致性底线。
      copyFileSync(temporary, target);
      rmSync(temporary, { force: true });
    }
  } catch {
    rmSync(temporary, { force: true });
  }
}

/** 召回包指纹：只取进上下文的 sections 原文，与诊断耗时等易变字段无关。 */
export function fingerprintRecallPackage(sections: Readonly<Record<string, string>>): string {
  const ordered = Object.keys(sections).sort().map((key) => `${key}\u0000${sections[key] ?? ""}`).join("\u0001");
  return createHash("sha256").update(ordered, "utf8").digest("hex");
}

/**
 * preflight 召回成功后记一笔；同一会话同一章再次召回会刷新记录与有效期。
 * 传 bookRoot 时同步写一份到该书磁盘缓存（含 pack 时随记录保存召回包本体）；
 * 写盘本身失败不影响内存记录——磁盘只是进程重启后的兜底。
 */
export function recordWriteRecall(input: {
  readonly sessionId?: string;
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly packageFingerprint: string;
  readonly bookRoot?: string;
  readonly pack?: NarrativeContextPackage;
  readonly now?: number;
  readonly ttlMs?: number;
}): RecallRecord {
  const now = input.now ?? Date.now();
  pruneExpired(now);
  const key = recordKey(input.sessionId, input.bookId, input.chapterNumber);
  const record: RecallRecord = {
    sessionId: normalizeSession(input.sessionId),
    bookId: input.bookId,
    chapterNumber: input.chapterNumber,
    packageFingerprint: input.packageFingerprint,
    recordedAt: now,
    expiresAt: now + (input.ttlMs ?? RECALL_RECORD_TTL_MS),
    ...(input.pack ? { pack: input.pack } : {}),
  };
  // 先删后插：刷新后排到最新，淘汰时不会被当成最旧的那条。
  records.delete(key);
  records.set(key, record);
  if (input.bookRoot) {
    try {
      const diskEntries = readDiskCache(input.bookRoot);
      diskEntries.set(key, record);
      writeDiskCache(input.bookRoot, diskEntries, now);
    } catch {
      // 缓存落盘的任何意外都不许反过来弄垮 preflight：内存记录已生效，磁盘层放弃即可。
    }
  }
  return record;
}

export type RecallVerdict =
  | { readonly ok: true; readonly record: RecallRecord }
  | {
      readonly ok: false;
      readonly reason: "missing" | "expired";
      /** 一句话原因，拼进 error。 */
      readonly message: string;
      readonly explanation: DiagnosticExplanation;
    };

const RECALL_WHY = "长篇写到后面，模型能看到的前情只来自写前召回：没先召回就写，人物状态、伏笔和设定全凭对话残留去猜，越往后越容易写崩。";

function recallAction(chapterNumber: number): string {
  return `先调用 chapter.preflight（chapterNumber=${chapterNumber}），按返回的 recall.text 召回包写好正文，再调用 chapter.commit 入库；不需要传任何凭证参数。`;
}

function missingVerdict(chapterNumber: number): Extract<RecallVerdict, { ok: false }> {
  return {
    ok: false,
    reason: "missing",
    message: `本会话还没有为第${chapterNumber}章做写前召回。`,
    explanation: {
      whatHappened: `保存第${chapterNumber}章之前，没有找到本会话对这一章的写前召回记录（chapter.preflight 没调用、调用的是别的章号，或服务重启后记录已失效）。`,
      whyItMatters: RECALL_WHY,
      suggestedAction: recallAction(chapterNumber),
    },
  };
}

function expiredVerdict(chapterNumber: number, record: RecallRecord): Extract<RecallVerdict, { ok: false }> {
  return {
    ok: false,
    reason: "expired",
    message: `第${chapterNumber}章的写前召回已过期。`,
    explanation: {
      whatHappened: `这一章的写前召回发生在 ${new Date(record.recordedAt).toISOString()}，已超过 ${Math.round(RECALL_RECORD_TTL_MS / 60000)} 分钟有效期。`,
      whyItMatters: "这期间前情、伏笔或设定可能已经变了，按旧召回包写出的正文可能与现状对不上。",
      suggestedAction: recallAction(chapterNumber),
    },
  };
}

/**
 * chapter.commit（mode=new）入库前查本会话本章的召回记录。
 * 先查进程内存；未命中且传入 bookRoot 时回读磁盘缓存（进程重启后的恢复路径），
 * 命中未过期记录后回填内存再放行。磁盘损坏/记录过期一律按没召回处理。
 */
export function verifyWriteRecall(expected: {
  readonly sessionId?: string;
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly bookRoot?: string;
  readonly now?: number;
}): RecallVerdict {
  const now = expected.now ?? Date.now();
  const key = recordKey(expected.sessionId, expected.bookId, expected.chapterNumber);
  let record = records.get(key);
  if (!record && expected.bookRoot) {
    const fromDisk = readDiskCache(expected.bookRoot).get(key);
    if (fromDisk) {
      if (fromDisk.expiresAt <= now) {
        return expiredVerdict(expected.chapterNumber, fromDisk);
      }
      // 磁盘恢复命中：回填内存，后续核验不再重复读盘。
      records.set(key, fromDisk);
      record = fromDisk;
    }
  }
  if (!record) {
    return missingVerdict(expected.chapterNumber);
  }
  if (record.expiresAt <= now) {
    records.delete(key);
    return expiredVerdict(expected.chapterNumber, record);
  }
  return { ok: true, record };
}

/** 仅测试用：清空召回记录的内存层（不动磁盘缓存——正好用来模拟进程重启后从磁盘恢复）。 */
export function resetWriteRecallsForTest(): void {
  records.clear();
}
