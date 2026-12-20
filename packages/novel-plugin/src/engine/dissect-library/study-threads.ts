import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { z } from "zod";
import { DissectLibraryError } from "./dissect-library.js";
import { studyComparisonSchema, type StudyComparison } from "./study-context.js";

const MAX_THREADS = 100;
const MAX_MESSAGES = 200;
const MAX_BYTES = 1024 * 1024;
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
export const studyThreadTitle = z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/u);
const text = z.string().trim().min(1).max(16_000);
// 笔记仅保留个人拆书库中的相对引用，不存材料、模型提示词或系统路径。
const notePath = z.string().max(400).regex(/^story\/dissect-library\/(?:(?:小说|知识书)\/(?!\.{1,2}\/)[^/:\\\x00-\x1f]+\/)?研究笔记\/[^/:\\\x00-\x1f]+\.md$/u);
const record = z.object({
  id: z.string().regex(idPattern),
  title: studyThreadTitle.optional(),
  version: z.number().int().positive().safe(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  messages: z.array(z.object({
    role: z.enum(["user", "assistant"]), content: text,
    notePath: notePath.optional(), comparison: studyComparisonSchema.optional(),
  }).strict())
    .max(MAX_MESSAGES).refine((messages) => messages.length % 2 === 0 && messages.every((m, i) =>
      i % 2 === 0 ? m.role === "user" && !m.notePath && !m.comparison : m.role === "assistant")),
}).strict();
type ThreadRecord = z.infer<typeof record>;

export class StudyThreadError extends DissectLibraryError {
  constructor(readonly code: string, message: string, status: 400 | 404 | 409 | 413 | 422 = 400) {
    super(message, status);
  }
}

function missing(): never {
  throw new StudyThreadError("study-thread-not-found", "研究会话不存在或已删除，请刷新列表。", 404);
}
function conflict(): never {
  throw new StudyThreadError("study-thread-conflict", "研究会话已有更新，本次操作未保存，请重新打开后重试。", 409);
}
function unsafe(): never {
  throw new StudyThreadError("unsafe-study-thread", "无法安全访问研究会话，请检查个人库中的链接和目录设置。");
}
function full(): never {
  throw new StudyThreadError("study-thread-full", "单个会话最多保存 100 轮、1 MiB 内容，请新建会话继续。", 413);
}
function checkSignal(signal?: AbortSignal) {
  if (signal?.aborted) throw new StudyThreadError("study-thread-cancelled", "请求已取消，未写入研究会话。请按需重试。");
}
function summary({ messages, ...meta }: ThreadRecord) {
  const question = messages[0]?.content.replace(/[\s\x00-\x1f\x7f]+/gu, " ").trim();
  const title = meta.title ?? (question ? [...question].slice(0, 32).join("") : "新会话");
  return { ...meta, title, messageCount: messages.length };
}
function detail(thread: ThreadRecord) {
  return { ...summary(thread), messages: thread.messages };
}
export type StudyThread = ReturnType<typeof detail>;

// 与个人拆书库相同，按认证根串行执行短写事务；模型生成不占锁。
const writers = new Map<string, Promise<unknown>>();
async function exclusive<T>(root: string, work: () => Promise<T>): Promise<T> {
  const key = resolve(root);
  const pending = (writers.get(key) ?? Promise.resolve()).then(work, work);
  writers.set(key, pending);
  try {
    return await pending;
  } finally {
    if (writers.get(key) === pending) writers.delete(key);
  }
}

function statIfPresent(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

// 仅使用可信个人根下一级固定目录。拒绝目录联接点、软链接和多硬链接文件。
async function directory(root: string, create = false) {
  if (!(await lstat(root)).isDirectory()) unsafe();
  const dir = join(await realpath(root), "threads");
  if (create) await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const info = await statIfPresent(dir);
  if (info && (!info.isDirectory() || relative(dir, await realpath(dir)))) unsafe();
  return dir;
}

function filename(dir: string, id: string) {
  if (!idPattern.test(id)) throw new StudyThreadError("invalid-study-thread", "会话编号无效，请从列表重新选择。");
  return join(dir, `${id}.json`);
}

async function fileInfo(path: string) {
  const info = await statIfPresent(path);
  if (info && (!info.isFile() || info.nlink !== 1)) unsafe();
  return info;
}

function checkFile(current: Stats | undefined, previous?: Stats) {
  if (!previous) {
    if (current) conflict();
    return;
  }
  if (!current) missing();
  if (current.ino !== previous.ino || current.dev !== previous.dev || current.mtimeMs !== previous.mtimeMs || current.size !== previous.size) conflict();
}

async function load(root: string, id: string, version?: number) {
  const path = filename(await directory(root), id);
  const info = await fileInfo(path) ?? missing();
  if (info.size > MAX_BYTES) full();
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") missing();
    throw error;
  });
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.nlink !== 1) unsafe();
    checkFile(opened, info);
    const raw = await file.readFile("utf8");
    const parsed = record.safeParse(parseJson(raw));
    if (!parsed.success || parsed.data.id !== id) {
      throw new StudyThreadError("invalid-study-record", "无法读取此会话，原记录仍保留，请检查个人库备份。", 422);
    }
    if (version !== undefined && parsed.data.version !== version) conflict();
    return { thread: parsed.data, info };
  } finally {
    await file.close();
  }
}

function parseJson(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return null; }
}

async function save(root: string, thread: ThreadRecord, previous?: Stats, signal?: AbortSignal) {
  const json = JSON.stringify(thread);
  if (Buffer.byteLength(json) > MAX_BYTES) full();
  const dir = await directory(root);
  const path = filename(dir, thread.id);
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  checkSignal(signal);
  const file = await open(tmp, "wx", 0o600);
  try {
    try {
      await file.writeFile(json);
    } finally {
      await file.close();
    }
    // 删除或替换过的会话不得被迟到的模型响应重建。改名失败也绝不能先删原件。
    if (await directory(root) !== dir) unsafe();
    checkFile(await fileInfo(path), previous);
    checkSignal(signal);
    await rename(tmp, path);
  } catch (error) {
    if (await directory(root) === dir) await unlink(tmp).catch(() => {});
    throw error;
  }
  return detail(thread);
}

async function ids(dir: string) {
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  return names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)).filter((id) => idPattern.test(id));
}

export async function listStudyThreads(root: string, offset: number, limit: number) {
  const dir = await directory(root);
  // 只对本页加载正文，不建立与会话源文件可能失步的第二份索引。
  const rows = await Promise.all((await ids(dir)).map(async (id) => ({ id, info: await fileInfo(filename(dir, id)) })));
  const sorted = rows.filter((row) => row.info).sort((a, b) => b.info!.mtimeMs - a.info!.mtimeMs || a.id.localeCompare(b.id));
  const threads = [];
  for (const { id } of sorted.slice(offset, offset + limit)) {
    try {
      threads.push(summary((await load(root, id)).thread));
    } catch (error) {
      if (!(error instanceof StudyThreadError) || ![404, 413, 422].includes(error.status)) throw error;
    }
  }
  return { threads, total: sorted.length, offset, limit };
}

export function createStudyThread(root: string, title?: string) {
  return exclusive(root, async () => {
    const dir = await directory(root, true);
    if ((await ids(dir)).length >= MAX_THREADS) {
      throw new StudyThreadError("study-threads-full", `最多保存 ${MAX_THREADS} 个研究会话，请删除不再需要的会话后重试。`, 413);
    }
    const now = new Date().toISOString();
    return save(root, { id: randomUUID(), title, version: 1, createdAt: now, updatedAt: now, messages: [] });
  });
}

function withTurn(thread: ThreadRecord, question: string, reply: string): ThreadRecord {
  if (thread.messages.length >= MAX_MESSAGES) full();
  const q = text.safeParse(question);
  const a = text.safeParse(reply);
  if (!q.success || !a.success) throw new StudyThreadError("invalid-study-turn", "请提交完整问答，每条不超过 16000 字。");
  return {
    ...thread,
    version: thread.version + 1,
    updatedAt: new Date().toISOString(),
    messages: [...thread.messages, { role: "user", content: q.data }, { role: "assistant", content: a.data }],
  };
}

export async function readStudyThread(root: string, id: string, expectedVersion?: number, question?: string) {
  const { thread } = await load(root, id, expectedVersion);
  // 生成前只预检已知的下限（问题及至少一个字节的回答），提交时以真实答复为准。
  if (question !== undefined && Buffer.byteLength(JSON.stringify(withTurn(thread, question, "?"))) > MAX_BYTES) full();
  return detail(thread);
}

export function deleteStudyThread(root: string, id: string, version?: number) {
  return exclusive(root, async () => {
    const { info } = await load(root, id, version);
    const path = filename(await directory(root), id);
    checkFile(await fileInfo(path), info);
    await unlink(path);
  });
}

export function renameStudyThread(root: string, id: string, title: string, version: number) {
  return exclusive(root, async () => {
    const { thread, info } = await load(root, id, version);
    return save(root, { ...thread, title, version: version + 1, updatedAt: new Date().toISOString() }, info);
  });
}

export function appendStudyTurn(root: string, id: string, turn: {
  expectedVersion: number;
  question: string;
  reply: string;
  comparison?: StudyComparison;
  signal?: AbortSignal;
  saveNote?: (reply: string) => Promise<string>;
}) {
  return exclusive(root, async () => {
    checkSignal(turn.signal);
    const current = await load(root, id, turn.expectedVersion);
    const next = withTurn(current.thread, turn.question, turn.reply);
    const answer = next.messages.at(-1)!;
    if (turn.comparison) answer.comparison = studyComparisonSchema.parse(turn.comparison);
    if (turn.saveNote) {
      // 先为笔记相对路径留足空间，避免会话满额时仍写入精读进度。
      if (Buffer.byteLength(JSON.stringify(next)) + 2048 > MAX_BYTES) full();
      checkSignal(turn.signal);
      answer.notePath = notePath.parse(await turn.saveNote(answer.content));
    }
    return save(root, next, current.info, turn.signal);
  });
}
