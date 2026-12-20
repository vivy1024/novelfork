/**
 * 练笔记录持久化（纯文件，零迁移）：
 * - 存储位置固定 `<bookRoot>/practice/sessions/<id>.json`，无索引文件——目录扫描即列表；
 * - 写入走「临时文件 + rename」原子替换，损坏文件不静默删除，只跳过并计入列表告警；
 * - 每次练笔完整保留：题目、作者初稿、两段看稿、那一件事、作者第二稿，支持前后稿对照。
 */

import { lstat, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { DissectBookKind } from "../dissect-library/dissect-library.js";
import type { DualReviewResult } from "./review.js";

export interface PracticePrompt {
  readonly id: string;
  readonly prompt: string;
  readonly technique: string;
  readonly constraints: string;
  /** 指定参考书开题时的结构依据及章号快照。 */
  readonly source?: string;
  readonly ordinal?: number;
  /** 出题时附的安全素材卡（已脱敏）。 */
  readonly referenceCard?: string;
  /** 素材卡来源书（拆书库书名）。 */
  readonly referenceBookTitle?: string;
  /** 旧记录没有书种，不能用当前书架反推历史题源。 */
  readonly referenceBookKind?: DissectBookKind;
}

export interface PracticeSession {
  readonly version: 1;
  readonly id: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly prompt: PracticePrompt;
  /** 作者初稿（原文）。 */
  readonly draft1?: string;
  readonly draft1At?: string;
  /** 双视角看稿结果（宿主校验通过后落盘）。 */
  readonly review?: DualReviewResult;
  /** 看稿命中的学院派黑话提示（只提示不打回）。 */
  readonly reviewJargon?: readonly string[];
  readonly reviewAt?: string;
  /** 最新看稿对应哪一稿，避免第二稿复检失败时把初稿意见当作本轮结果。 */
  readonly reviewRound?: 1 | 2;
  /** 作者第二稿。 */
  readonly draft2?: string;
  readonly draft2At?: string;
}

/** 列表用摘要（不携带稿子与看稿正文）。 */
export interface PracticeSessionSummary {
  readonly id: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly technique: string;
  readonly prompt: string;
  readonly hasDraft1: boolean;
  readonly hasReview: boolean;
  readonly hasDraft2: boolean;
  readonly referenceBookTitle?: string;
  readonly referenceBookKind?: DissectBookKind;
}

const SESSION_ID_RE = /^p-\d{8}t\d{6}-[a-z0-9]{4,12}$/u;

export function isValidSessionId(id: string): boolean {
  return SESSION_ID_RE.test(id);
}

function newSessionId(now: Date, random: () => string): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}t${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `p-${stamp}-${random().toLowerCase().replace(/[^a-z0-9]/gu, "").slice(0, 6) || "000000"}`;
}

function practiceDir(bookRoot: string): string {
  return join(bookRoot, "practice");
}

function sessionsDir(bookRoot: string): string {
  return join(practiceDir(bookRoot), "sessions");
}

function sessionPath(bookRoot: string, id: string): string {
  return join(sessionsDir(bookRoot), `${id}.json`);
}

function parseSession(raw: string): PracticeSession | null {
  try {
    const parsed = JSON.parse(raw) as PracticeSession;
    if (!parsed || parsed.version !== 1 || typeof parsed.id !== "string" || !parsed.prompt) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 列出练笔历史（新的在前）；损坏文件跳过并计数，绝不静默删除。 */
export async function listPracticeSessions(bookRoot: string): Promise<{ sessions: PracticeSessionSummary[]; corruptFiles: string[] }> {
  let entries: import("node:fs").Dirent[] = [];
  try {
    entries = await readdir(sessionsDir(bookRoot), { withFileTypes: true });
  } catch {
    return { sessions: [], corruptFiles: [] };
  }
  const sessions: PracticeSessionSummary[] = [];
  const corruptFiles: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const parsed = await loadPracticeSession(bookRoot, entry.name.slice(0, -5));
    if (!parsed) {
      corruptFiles.push(entry.name);
      continue;
    }
    sessions.push({
      id: parsed.id,
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
      technique: parsed.prompt.technique,
      prompt: parsed.prompt.prompt,
      hasDraft1: Boolean(parsed.draft1?.trim()),
      hasReview: Boolean(parsed.review),
      hasDraft2: Boolean(parsed.draft2?.trim()),
      ...(parsed.prompt.referenceBookTitle ? { referenceBookTitle: parsed.prompt.referenceBookTitle } : {}),
      ...(parsed.prompt.referenceBookKind ? { referenceBookKind: parsed.prompt.referenceBookKind } : {}),
    });
  }
  sessions.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { sessions, corruptFiles };
}

/** 读一次练笔的完整记录；id 不合法或文件缺失返回 null。 */
export async function loadPracticeSession(bookRoot: string, id: string): Promise<PracticeSession | null> {
  if (!isValidSessionId(id)) return null;
  try {
    const file = sessionPath(bookRoot, id);
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1) return null;
    const session = parseSession(await readFile(file, "utf8"));
    return session?.id === id ? session : null;
  } catch {
    return null;
  }
}

/** 原子写入：先写临时文件再 rename；Windows 上 rename 可能因目标存在而失败，退化先删后换。 */
async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  const content = `${JSON.stringify(value, null, 2)}\n`;
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  await writeFile(tmp, content, "utf8");
  try {
    await rename(tmp, path);
  } catch {
    const { rm } = await import("node:fs/promises");
    await rm(path, { force: true }).catch(() => {});
    await rename(tmp, path);
  }
}

export interface CreatePracticeSessionInput {
  readonly prompt: PracticePrompt;
  readonly now?: Date;
  readonly randomSuffix?: () => string;
}

/** 开题落盘：返回新建会话（id 冲突时追加随机后缀重试一次）。 */
export async function createPracticeSession(bookRoot: string, input: CreatePracticeSessionInput): Promise<PracticeSession> {
  const now = input.now ?? new Date();
  const random = input.randomSuffix ?? (() => Math.random().toString(36).slice(2));
  await mkdir(sessionsDir(bookRoot), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const id = newSessionId(new Date(now.getTime() + attempt), random);
    const session: PracticeSession = {
      version: 1,
      id,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      prompt: input.prompt,
    };
    const existing = await loadPracticeSession(bookRoot, id);
    if (existing) continue;
    await atomicWriteJson(sessionPath(bookRoot, id), session);
    return session;
  }
  throw new Error("练笔会话编号分配失败，请重试。");
}

/** 更新已存在的会话（不存在返回 null）。 */
export async function updatePracticeSession(
  bookRoot: string,
  id: string,
  mutate: (session: PracticeSession) => PracticeSession,
): Promise<PracticeSession | null> {
  const existing = await loadPracticeSession(bookRoot, id);
  if (!existing) return null;
  const next = { ...mutate(existing), updatedAt: new Date().toISOString() };
  await mkdir(sessionsDir(bookRoot), { recursive: true });
  await atomicWriteJson(sessionPath(bookRoot, id), next);
  return next;
}

/** 前后稿对照视图：任一稿缺失时对应侧为 null。 */
export function comparePracticeDrafts(session: PracticeSession): {
  readonly draft1: string | null;
  readonly draft2: string | null;
  readonly oneThingToChange: string | null;
} {
  return {
    draft1: session.draft1?.trim() ? session.draft1 : null,
    draft2: session.draft2?.trim() ? session.draft2 : null,
    oneThingToChange: session.review?.oneThingToChange ?? null,
  };
}

/** 删除单次练笔记录（不存在或 id 非法返回 false）。 */
export async function deletePracticeSession(bookRoot: string, id: string): Promise<boolean> {
  if (!isValidSessionId(id)) return false;
  const existing = await loadPracticeSession(bookRoot, id);
  if (!existing) return false;
  const { rm } = await import("node:fs/promises");
  await rm(sessionPath(bookRoot, id), { force: true });
  return true;
}

/** 统计本会话数量（供确定性抽题的轮换 offset 使用）。 */
export async function countPracticeSessions(bookRoot: string): Promise<number> {
  const { sessions } = await listPracticeSessions(bookRoot);
  return sessions.length;
}
