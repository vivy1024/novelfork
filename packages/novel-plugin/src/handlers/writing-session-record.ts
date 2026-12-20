/**
 * 写章记录（writing-session-record）：一章写作在服务端的唯一凭据。
 *
 * 取代此前两份口径不一致的进程状态：
 * - 写前召回记录（旧 recall-token，键「会话 + 书 + 章」）；
 * - 场景蓝图缓存（旧 validatedSceneSpecCache，键只有「书 + 章」，两个会话写同一章会互相覆盖蓝图）。
 *
 * 现在只有一条记录，键「会话 + 书 + 章」，内容：
 * - chapter.preflight 的结果：阻断码快照、预检时间、解析出的本章指示、召回包及其指纹、
 *   书籍配置指纹、召回依赖的结算基线；
 * - chapter.blueprint 写入的蓝图与蓝图版本号（同一记录内递增）。
 *
 * 规则：
 * - chapter.blueprint 必须找到本会话本章的预检记录，蓝图写进同一条记录；
 * - chapter.commit（mode=new）只认本会话记录里的蓝图，不再跨会话读取；
 * - 同一 TTL（30 分钟），写入蓝图时续期；
 * - 没有会话身份的生产调用直接拒绝（resolveWritingSessionId 返回 null）；匿名会话只给测试，
 *   且必须由测试显式打开 allowAnonymousWritingSessionForTest。
 *
 * 存储分两层：
 * - 内存 Map（主索引）：进程内全部读写走它；
 * - 每书磁盘缓存 `<bookRoot>/story/.writing-session-record.json`（原子写），进程重启后恢复记录、召回包与蓝图。
 *   它是派生物不是权威：缓存丢失最坏只是要求重新预检（fail-closed）。读盘损坏 / 版本不符 / 字段不合格
 *   一律按「没有记录」处理，绝不抛未捕获异常。旧文件 `.write-recall-cache.json`（版本 1）不再读取，按无记录处理。
 * - 不进书籍档案导出/导入（book-archive/registry.ts 排除新旧两个文件名）：记录绑定源机器的叙述者会话。
 */
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import type { DiagnosticExplanation } from "./diagnostic-explanation.js";
import type { SceneSpec } from "./scene-spec-handler.js";
import { NarrativeContextPackageSchema, type NarrativeContextPackage } from "../engine/narrative-memory/types.js";
import { readSettlementVersions } from "../engine/narrative-memory/settlement-idempotency.js";

/** 30 分钟：覆盖一次正常的写章 + 一两轮审计改稿；超过就该重新预检，前情可能已变。 */
export const WRITING_SESSION_RECORD_TTL_MS = 30 * 60 * 1000;

/** 每书一份的写章记录磁盘缓存文件名（story/ 目录下，含点前缀）。 */
export const WRITING_SESSION_RECORD_FILE = ".writing-session-record.json";

/** 旧版写前召回缓存文件名：不再读取（按无记录处理），只为档案导出排除保留名字。 */
export const LEGACY_WRITE_RECALL_CACHE_FILE = ".write-recall-cache.json";

/** 磁盘缓存结构版本：v1 是旧 recall-token 的 .write-recall-cache.json，本文件从 v2 起。 */
const WRITING_SESSION_RECORD_VERSION = 2;
const DISK_MAX_ENTRIES = 8;
const MAX_ACTIVE_RECORDS = 512;

/** 只有测试能打开的匿名会话键。 */
const ANONYMOUS_SESSION = "__test-anonymous-session__";
let anonymousAllowed = false;

/** 仅测试用：允许没有 sessionId 的调用落到同一个匿名会话。生产代码禁止调用。 */
export function allowAnonymousWritingSessionForTest(allow = true): void {
  anonymousAllowed = allow;
}

/** 解析会话身份：生产缺会话返回 null（调用方拒绝），测试显式打开后回落匿名会话。 */
export function resolveWritingSessionId(sessionId: string | undefined | null): string | null {
  const trimmed = typeof sessionId === "string" ? sessionId.trim() : "";
  if (trimmed) return trimmed;
  return anonymousAllowed ? ANONYMOUS_SESSION : null;
}

/** 召回依赖的结算基线：本章之前各章的结算版本摘要 + 预检时已失效的章号。 */
export interface SettlementBasis {
  readonly fingerprint: string;
  readonly invalidChapters: readonly number[];
}

export interface WritingSessionRecord {
  readonly sessionId: string;
  readonly bookId: string;
  readonly chapterNumber: number;
  /** 最近一次 chapter.preflight 的时间（毫秒）。 */
  readonly preflightAt: number;
  /** 预检阻断码快照；空数组表示预检通过。 */
  readonly blockerCodes: readonly string[];
  readonly resolvedDirective: string | null;
  readonly needsUserConfirm: boolean;
  /** 写前召回：指纹（sections 原文 sha256）与召回包本体。预检被拦时缺省。 */
  readonly recall?: {
    readonly fingerprint: string;
    readonly pack?: NarrativeContextPackage;
  };
  /** 预检时 book.json 原文的 sha256；文件不存在为 null。 */
  readonly bookConfigFingerprint: string | null;
  readonly settlementBasis?: SettlementBasis;
  /** chapter.blueprint 写入的蓝图。 */
  readonly sceneSpec?: SceneSpec;
  /** 蓝图版本号：0 表示还没有蓝图，每次 chapter.blueprint 成功写入加一。 */
  readonly blueprintVersion: number;
  readonly blueprintAt?: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
}

const records = new Map<string, WritingSessionRecord>();

function recordKey(sessionId: string, bookId: string, chapterNumber: number): string {
  return `${sessionId}\u0000${bookId}\u0000${chapterNumber}`;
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

/** 书的写章记录磁盘缓存路径：`<bookRoot>/story/.writing-session-record.json`。 */
export function writingSessionRecordPath(bookRoot: string): string {
  return join(bookRoot, "story", WRITING_SESSION_RECORD_FILE);
}

// ─── 指纹 ───────────────────────────────────────────────────────────────────

/** 召回包指纹：只取进上下文的 sections 原文，与诊断耗时等易变字段无关。 */
export function fingerprintRecallPackage(sections: Readonly<Record<string, string>>): string {
  const ordered = Object.keys(sections).sort().map((key) => `${key}\u0000${sections[key] ?? ""}`).join("\u0001");
  return createHash("sha256").update(ordered, "utf8").digest("hex");
}

/** book.json 原文指纹；文件不存在或读不出返回 null（可读性由 book-config-readable 单独判定）。 */
export async function fingerprintBookConfig(bookRoot: string | undefined): Promise<string | null> {
  if (!bookRoot?.trim()) return null;
  try {
    const raw = await readFile(join(bookRoot, "book.json"), "utf8");
    return createHash("sha256").update(raw, "utf8").digest("hex");
  } catch {
    return null;
  }
}

/**
 * 召回依赖的结算基线：本章之前所有章的结算版本（正文指纹 + 结算时间）与已失效章号一起取摘要。
 * 写作期间有人改旧章并重新结算、或旧章正文被改导致结算失效，摘要都会变。
 */
export function computeSettlementBasis(
  storage: StorageDatabase,
  bookId: string,
  chapterNumber: number,
  invalidChapters: readonly number[],
): SettlementBasis {
  const prior = [...readSettlementVersions(storage, bookId).values()]
    .filter((version) => version.chapterNumber < chapterNumber)
    .sort((a, b) => a.chapterNumber - b.chapterNumber)
    .map((version) => `${version.chapterNumber}:${version.contentFingerprint ?? ""}:${version.settledAt ?? ""}`);
  const invalid = [...new Set(invalidChapters.filter((chapter) => chapter < chapterNumber))].sort((a, b) => a - b);
  const fingerprint = createHash("sha256")
    .update(`${prior.join("\u0001")}\u0002${invalid.join(",")}`, "utf8")
    .digest("hex");
  return { fingerprint, invalidChapters: invalid };
}

// ─── 磁盘缓存 ───────────────────────────────────────────────────────────────

function isNumberList(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item) => typeof item === "number" && Number.isInteger(item));
}

function coerceSceneSpec(value: unknown, chapterNumber: number): SceneSpec | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as { chapter?: unknown; scenes?: unknown };
  if (raw.chapter !== chapterNumber || !Array.isArray(raw.scenes) || raw.scenes.length === 0) return undefined;
  return value as SceneSpec;
}

/** 校验并还原一条磁盘记录；记录本体不合格整条丢弃，pack / 蓝图坏了只丢那一部分。 */
function coerceDiskRecord(value: unknown): WritingSessionRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.sessionId !== "string" || !raw.sessionId) return null;
  if (typeof raw.bookId !== "string" || !raw.bookId) return null;
  if (typeof raw.chapterNumber !== "number" || !Number.isInteger(raw.chapterNumber) || raw.chapterNumber < 1) return null;
  if (typeof raw.preflightAt !== "number" || !Number.isFinite(raw.preflightAt)) return null;
  if (typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt)) return null;
  if (typeof raw.expiresAt !== "number" || !Number.isFinite(raw.expiresAt)) return null;
  if (!Array.isArray(raw.blockerCodes) || !raw.blockerCodes.every((code) => typeof code === "string")) return null;
  if (typeof raw.blueprintVersion !== "number" || !Number.isInteger(raw.blueprintVersion) || raw.blueprintVersion < 0) return null;
  const chapterNumber = raw.chapterNumber;
  let recall: WritingSessionRecord["recall"];
  if (raw.recall && typeof raw.recall === "object" && !Array.isArray(raw.recall)) {
    const rawRecall = raw.recall as { fingerprint?: unknown; pack?: unknown };
    if (typeof rawRecall.fingerprint === "string" && rawRecall.fingerprint) {
      const pack = rawRecall.pack === undefined ? undefined : NarrativeContextPackageSchema.safeParse(rawRecall.pack);
      recall = {
        fingerprint: rawRecall.fingerprint,
        ...(pack?.success ? { pack: pack.data as NarrativeContextPackage } : {}),
      };
    }
  }
  let settlementBasis: SettlementBasis | undefined;
  if (raw.settlementBasis && typeof raw.settlementBasis === "object") {
    const basis = raw.settlementBasis as { fingerprint?: unknown; invalidChapters?: unknown };
    if (typeof basis.fingerprint === "string" && isNumberList(basis.invalidChapters)) {
      settlementBasis = { fingerprint: basis.fingerprint, invalidChapters: basis.invalidChapters };
    }
  }
  const sceneSpec = coerceSceneSpec(raw.sceneSpec, chapterNumber);
  return {
    sessionId: raw.sessionId,
    bookId: raw.bookId,
    chapterNumber,
    preflightAt: raw.preflightAt,
    blockerCodes: raw.blockerCodes as string[],
    resolvedDirective: typeof raw.resolvedDirective === "string" ? raw.resolvedDirective : null,
    needsUserConfirm: raw.needsUserConfirm === true,
    ...(recall ? { recall } : {}),
    bookConfigFingerprint: typeof raw.bookConfigFingerprint === "string" ? raw.bookConfigFingerprint : null,
    ...(settlementBasis ? { settlementBasis } : {}),
    ...(sceneSpec ? { sceneSpec } : {}),
    // 蓝图丢了，版本号也归零：「有版本没蓝图」的记录不能放行提交。
    blueprintVersion: sceneSpec ? raw.blueprintVersion : 0,
    ...(sceneSpec && typeof raw.blueprintAt === "number" ? { blueprintAt: raw.blueprintAt } : {}),
    updatedAt: raw.updatedAt,
    expiresAt: raw.expiresAt,
  };
}

/** 读磁盘缓存；缺失/损坏/版本不符时返回空表（fail-closed，绝不抛）。 */
function readDiskCache(bookRoot: string): Map<string, WritingSessionRecord> {
  const entries = new Map<string, WritingSessionRecord>();
  let parsed: { version?: unknown; entries?: unknown };
  try {
    parsed = JSON.parse(readFileSync(writingSessionRecordPath(bookRoot), "utf8")) as typeof parsed;
  } catch {
    return entries;
  }
  if (!parsed || typeof parsed !== "object" || parsed.version !== WRITING_SESSION_RECORD_VERSION) return entries;
  if (!parsed.entries || typeof parsed.entries !== "object" || Array.isArray(parsed.entries)) return entries;
  for (const [key, value] of Object.entries(parsed.entries as Record<string, unknown>)) {
    const record = coerceDiskRecord(value);
    if (record && recordKey(record.sessionId, record.bookId, record.chapterNumber) === key) {
      entries.set(key, record);
    }
  }
  return entries;
}

/** 原子落盘（临时文件 + rename，失败退化为整文件拷贝）。写盘失败静默放弃：内存记录照常生效。 */
function writeDiskCache(bookRoot: string, entries: Map<string, WritingSessionRecord>, now: number): void {
  const fresh = [...entries.entries()]
    .filter(([, record]) => now < record.expiresAt)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, DISK_MAX_ENTRIES);
  const payload = `${JSON.stringify({ version: WRITING_SESSION_RECORD_VERSION, entries: Object.fromEntries(fresh) }, null, 2)}\n`;
  const dir = join(bookRoot, "story");
  const target = writingSessionRecordPath(bookRoot);
  const temporary = join(dir, `.${WRITING_SESSION_RECORD_FILE}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(temporary, payload, "utf8");
    try {
      renameSync(temporary, target);
    } catch {
      // Windows 上目标被瞬时占用时 rename 可能 EPERM：退化为整文件拷贝。读者侧 fail-closed，不破坏一致性底线。
      copyFileSync(temporary, target);
      rmSync(temporary, { force: true });
    }
  } catch {
    rmSync(temporary, { force: true });
  }
}

function persist(bookRoot: string | undefined, key: string, record: WritingSessionRecord, now: number): void {
  if (!bookRoot?.trim()) return;
  try {
    const disk = readDiskCache(bookRoot);
    disk.set(key, record);
    writeDiskCache(bookRoot, disk, now);
  } catch {
    // 缓存落盘的任何意外都不许反过来弄垮预检或蓝图：内存记录已生效。
  }
}

/** 先查内存，未命中且有 bookRoot 时回读磁盘（进程重启后的恢复路径），命中后回填内存。 */
function lookup(key: string, bookRoot: string | undefined): WritingSessionRecord | undefined {
  const inMemory = records.get(key);
  if (inMemory) return inMemory;
  if (!bookRoot?.trim()) return undefined;
  const fromDisk = readDiskCache(bookRoot).get(key);
  if (fromDisk) records.set(key, fromDisk);
  return fromDisk;
}

// ─── 写入 ───────────────────────────────────────────────────────────────────

export interface RecordPreflightInput {
  readonly sessionId: string | undefined;
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly bookRoot?: string;
  readonly blockerCodes: readonly string[];
  readonly resolvedDirective: string | null;
  readonly needsUserConfirm: boolean;
  readonly recall?: { readonly fingerprint: string; readonly pack?: NarrativeContextPackage };
  readonly bookConfigFingerprint: string | null;
  readonly settlementBasis?: SettlementBasis;
  readonly now?: number;
  readonly ttlMs?: number;
}

/**
 * chapter.preflight 结束后记下本次结果（通过或被拦都记，被拦时没有召回包）。
 * 同一会话同一章重新预检会刷新预检部分与有效期；已写入的蓝图与版本号保留——蓝图是作者审过的计划，
 * 召回作废后重新预检不必再审一遍蓝图。没有会话身份时返回 null（调用方据此拒绝）。
 */
export function recordWritingPreflight(input: RecordPreflightInput): WritingSessionRecord | null {
  const sessionId = resolveWritingSessionId(input.sessionId);
  if (!sessionId) return null;
  const now = input.now ?? Date.now();
  pruneExpired(now);
  const key = recordKey(sessionId, input.bookId, input.chapterNumber);
  const previous = lookup(key, input.bookRoot);
  const keepBlueprint = previous && previous.expiresAt > now && previous.sceneSpec ? previous : undefined;
  const record: WritingSessionRecord = {
    sessionId,
    bookId: input.bookId,
    chapterNumber: input.chapterNumber,
    preflightAt: now,
    blockerCodes: [...input.blockerCodes],
    resolvedDirective: input.resolvedDirective,
    needsUserConfirm: input.needsUserConfirm,
    ...(input.recall ? { recall: input.recall } : {}),
    bookConfigFingerprint: input.bookConfigFingerprint,
    ...(input.settlementBasis ? { settlementBasis: input.settlementBasis } : {}),
    ...(keepBlueprint?.sceneSpec ? { sceneSpec: keepBlueprint.sceneSpec } : {}),
    blueprintVersion: keepBlueprint ? keepBlueprint.blueprintVersion : 0,
    ...(keepBlueprint?.blueprintAt !== undefined ? { blueprintAt: keepBlueprint.blueprintAt } : {}),
    updatedAt: now,
    expiresAt: now + (input.ttlMs ?? WRITING_SESSION_RECORD_TTL_MS),
  };
  records.delete(key);
  records.set(key, record);
  persist(input.bookRoot, key, record, now);
  return record;
}

export type WritingSessionVerdict =
  | { readonly ok: true; readonly record: WritingSessionRecord }
  | {
      readonly ok: false;
      readonly reason: "session-required" | "missing" | "expired" | "blocked" | "blueprint-missing" | "recall-missing";
      /** 机器可判断的失败码，可直接作为工具 error。 */
      readonly code: "session-required" | "preflight-required" | "preflight-expired" | "context-not-ready" | "scene-spec-required" | "recall-required";
      readonly message: string;
      readonly explanation: DiagnosticExplanation;
      readonly record?: WritingSessionRecord;
    };

type Failure = Extract<WritingSessionVerdict, { ok: false }>;

const PREFLIGHT_WHY = "长篇写到后面，模型能看到的前情只来自写前召回：没先预检召回就写，人物状态、伏笔和设定全凭对话残留去猜，越往后越容易写崩。";

function preflightAction(chapterNumber: number): string {
  return `先调用 chapter.preflight（chapterNumber=${chapterNumber}），按返回的 recall.text 召回包与蓝图写好正文，再调用 chapter.commit 入库；不需要传任何凭证参数。`;
}

export function sessionRequiredVerdict(action: string): Failure {
  return {
    ok: false,
    reason: "session-required",
    code: "session-required",
    message: `${action}需要叙述者会话身份，本次调用没有。`,
    explanation: {
      whatHappened: `这次${action}没有带上叙述者会话身份（由宿主可信注入，模型无法提供）。`,
      whyItMatters: "写章记录按「会话 + 书 + 章」保存，没有会话身份就无法证明预检、蓝图与正文出自同一次写作，也挡不住别的会话借用蓝图。",
      suggestedAction: "在已绑定书籍的叙述者会话里调用写章工具；若是内部调用，补传 sessionId 后重试。",
    },
  };
}

function missingVerdict(chapterNumber: number): Failure {
  return {
    ok: false,
    reason: "missing",
    code: "preflight-required",
    message: `本会话还没有为第${chapterNumber}章做写前预检。`,
    explanation: {
      whatHappened: `没有找到本会话对第${chapterNumber}章的写章记录（chapter.preflight 没调用、调用的是别的章号，或记录已失效）。`,
      whyItMatters: PREFLIGHT_WHY,
      suggestedAction: preflightAction(chapterNumber),
    },
  };
}

function expiredVerdict(record: WritingSessionRecord): Failure {
  return {
    ok: false,
    reason: "expired",
    code: "preflight-expired",
    message: `第${record.chapterNumber}章的写前预检已过期。`,
    explanation: {
      whatHappened: `这一章的写章记录最后更新于 ${new Date(record.updatedAt).toISOString()}，已超过 ${Math.round(WRITING_SESSION_RECORD_TTL_MS / 60000)} 分钟有效期。`,
      whyItMatters: "这期间前情、伏笔或设定可能已经变了，按旧召回包写出的正文可能与现状对不上。",
      suggestedAction: preflightAction(record.chapterNumber),
    },
    record,
  };
}

function blockedVerdict(record: WritingSessionRecord): Failure {
  const codes = record.blockerCodes.join("、");
  return {
    ok: false,
    reason: "blocked",
    code: "context-not-ready",
    message: `第${record.chapterNumber}章最近一次预检未通过（${codes}）。`,
    explanation: {
      whatHappened: `本会话对第${record.chapterNumber}章最近一次 chapter.preflight 被拦下，阻断码：${codes}。`,
      whyItMatters: "预检没通过说明写这一章的前提还不成立（缺指示、近章记忆为空、召回失败等），在此基础上继续只会写偏。",
      suggestedAction: `按预检结果里各阻断项的说明处理后，重新调用 chapter.preflight（chapterNumber=${record.chapterNumber}）。`,
    },
    record,
  };
}

function blueprintMissingVerdict(record: WritingSessionRecord): Failure {
  return {
    ok: false,
    reason: "blueprint-missing",
    code: "scene-spec-required",
    message: `本会话还没有为第${record.chapterNumber}章提交蓝图。`,
    explanation: {
      whatHappened: `本会话第${record.chapterNumber}章的写章记录里没有蓝图（其他会话的蓝图不能借用）。`,
      whyItMatters: "新章必须按本次写作实际使用的蓝图校验与验收；借用别的会话的蓝图会让审计对照错误的计划。",
      suggestedAction: `若是新章，先调用 chapter.blueprint 提交本章蓝图，再用 chapter.commit 入库；若是已有手稿或旧章，使用 mode="revision"。`,
    },
    record,
  };
}

function recallMissingVerdict(record: WritingSessionRecord): Failure {
  return {
    ok: false,
    reason: "recall-missing",
    code: "recall-required",
    message: `第${record.chapterNumber}章的写章记录里没有写前召回包。`,
    explanation: {
      whatHappened: `本会话第${record.chapterNumber}章的写章记录缺少召回包（预检未装配召回，或缓存里的召回包已损坏）。`,
      whyItMatters: PREFLIGHT_WHY,
      suggestedAction: preflightAction(record.chapterNumber),
    },
    record,
  };
}

/** 读取本会话本章的写章记录（不判断阻断码、蓝图与召回）。 */
export function readWritingSessionRecord(input: {
  readonly sessionId: string | undefined;
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly bookRoot?: string;
  readonly now?: number;
  readonly action?: string;
}): WritingSessionVerdict {
  const sessionId = resolveWritingSessionId(input.sessionId);
  if (!sessionId) return sessionRequiredVerdict(input.action ?? "写章");
  const now = input.now ?? Date.now();
  const key = recordKey(sessionId, input.bookId, input.chapterNumber);
  const record = lookup(key, input.bookRoot);
  if (!record) return missingVerdict(input.chapterNumber);
  if (record.expiresAt <= now) {
    records.delete(key);
    return expiredVerdict(record);
  }
  return { ok: true, record };
}

/** 读取并要求预检通过（chapter.blueprint 用）。 */
export function requirePassedPreflight(input: Parameters<typeof readWritingSessionRecord>[0]): WritingSessionVerdict {
  const verdict = readWritingSessionRecord(input);
  if (!verdict.ok) return verdict;
  if (verdict.record.blockerCodes.length > 0) return blockedVerdict(verdict.record);
  return verdict;
}

/** 读取并要求预检通过、带召回包与蓝图（chapter.commit mode=new 用）。 */
export function requireCommitReadyRecord(input: Parameters<typeof readWritingSessionRecord>[0] & {
  readonly requireBlueprint?: boolean;
}): WritingSessionVerdict {
  const verdict = requirePassedPreflight(input);
  if (!verdict.ok) return verdict;
  if (!verdict.record.recall) return recallMissingVerdict(verdict.record);
  if (input.requireBlueprint !== false && (!verdict.record.sceneSpec || verdict.record.blueprintVersion < 1)) {
    return blueprintMissingVerdict(verdict.record);
  }
  return verdict;
}

/**
 * chapter.blueprint 通过校验后把蓝图写进本会话本章的记录：版本号加一、有效期续期。
 * 必须已有通过的预检记录，否则返回失败判定（蓝图不会凭空建记录）。
 */
export function attachWritingBlueprint(input: {
  readonly sessionId: string | undefined;
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly sceneSpec: SceneSpec;
  readonly bookRoot?: string;
  readonly now?: number;
  readonly ttlMs?: number;
}): WritingSessionVerdict {
  const verdict = requirePassedPreflight({ ...input, action: "提交蓝图" });
  if (!verdict.ok) return verdict;
  const now = input.now ?? Date.now();
  const previous = verdict.record;
  const record: WritingSessionRecord = {
    ...previous,
    sceneSpec: input.sceneSpec,
    blueprintVersion: previous.blueprintVersion + 1,
    blueprintAt: now,
    updatedAt: now,
    expiresAt: now + (input.ttlMs ?? WRITING_SESSION_RECORD_TTL_MS),
  };
  const key = recordKey(previous.sessionId, previous.bookId, previous.chapterNumber);
  records.delete(key);
  records.set(key, record);
  persist(input.bookRoot, key, record, now);
  return { ok: true, record };
}

/** 本会话本章提交成功后清除记录：同一章的下一次写作必须重新预检。 */
export function clearWritingSessionRecord(input: {
  readonly sessionId: string | undefined;
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly bookRoot?: string;
}): void {
  const sessionId = resolveWritingSessionId(input.sessionId);
  if (!sessionId) return;
  const key = recordKey(sessionId, input.bookId, input.chapterNumber);
  records.delete(key);
  if (!input.bookRoot?.trim()) return;
  try {
    const disk = readDiskCache(input.bookRoot);
    if (disk.delete(key)) writeDiskCache(input.bookRoot, disk, Date.now());
  } catch {
    // 清不掉磁盘只是让旧记录多活到 TTL；提交本身已成功。
  }
}

/**
 * 没有会话身份的只读视图（Studio 状态接口、写作法阶段）：是否有任一会话持有本章待提交蓝图。
 * 只用于显示，不据此放行提交。
 */
export function hasBlueprintInAnySession(input: {
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly bookRoot?: string;
  readonly now?: number;
}): boolean {
  const now = input.now ?? Date.now();
  const matches = (record: WritingSessionRecord) => record.bookId === input.bookId
    && record.chapterNumber === input.chapterNumber
    && record.expiresAt > now
    && record.blueprintVersion > 0
    && Boolean(record.sceneSpec);
  for (const record of records.values()) {
    if (matches(record)) return true;
  }
  if (!input.bookRoot?.trim()) return false;
  for (const record of readDiskCache(input.bookRoot).values()) {
    if (matches(record)) return true;
  }
  return false;
}

/**
 * 仅测试用：直接种一条通过的预检记录（可带蓝图），省去在每个测试里跑完整 chapter.preflight。
 * sessionId 缺省时要求测试已打开匿名会话。
 */
export function seedWritingSessionRecordForTest(input: {
  readonly sessionId?: string;
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly sceneSpec?: SceneSpec;
  readonly bookRoot?: string;
  readonly pack?: NarrativeContextPackage;
  readonly settlementBasis?: SettlementBasis;
}): WritingSessionRecord {
  const record = recordWritingPreflight({
    sessionId: input.sessionId,
    bookId: input.bookId,
    chapterNumber: input.chapterNumber,
    ...(input.bookRoot ? { bookRoot: input.bookRoot } : {}),
    blockerCodes: [],
    resolvedDirective: "测试：按蓝图推进本章剧情",
    needsUserConfirm: false,
    recall: { fingerprint: "test", ...(input.pack ? { pack: input.pack } : {}) },
    bookConfigFingerprint: null,
    ...(input.settlementBasis ? { settlementBasis: input.settlementBasis } : {}),
  });
  if (!record) throw new Error("seedWritingSessionRecordForTest：缺少 sessionId 且未打开匿名会话。");
  if (!input.sceneSpec) return record;
  const attached = attachWritingBlueprint({
    sessionId: record.sessionId,
    bookId: input.bookId,
    chapterNumber: input.chapterNumber,
    sceneSpec: input.sceneSpec,
    ...(input.bookRoot ? { bookRoot: input.bookRoot } : {}),
  });
  if (!attached.ok) throw new Error(attached.message);
  return attached.record;
}

/** 仅测试用：清空内存层（不动磁盘缓存——正好用来模拟进程重启后从磁盘恢复）。 */
export function resetWritingSessionRecordsForTest(): void {
  records.clear();
}
