/**
 * 书籍独立 Git 仓库自动提交记录（章节入库 / 改稿 / 工作流落盘留痕）。
 *
 * 安全边界：
 * 1. 只在书根自身就是独立 Git 仓库顶层（realpath(show-toplevel) === realpath(bookRoot)）时提交，
 *    绝不向外部父仓库或宿主项目仓库误提交；
 * 2. 清除 GIT_DIR / GIT_COMMON_DIR / GIT_WORK_TREE / GIT_INDEX_FILE 并禁用终端提示，避免串库或阻塞；
 * 3. 只暂存本次章节入库明确涉及的相对路径（目标章文件 + chapters/index.json），绝不 git add -A；
 * 4. 任何 git 不可用 / 非独立仓库 / 无变更 / 提交失败都不影响已落盘的正文，如实返回状态给调用方。
 */

import { execFile } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";

import { writeFileAtomic } from "./atomic-write.js";

const execFileAsync = promisify(execFile);

const BOOK_GIT_COMMIT_TIMEOUT_MS = 10_000;
const BOOK_GIT_MAX_BUFFER = 16 * 1024 * 1024;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{4,40}$/iu;

const FALLBACK_GIT_IDENTITY: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: "NovelFork",
  GIT_AUTHOR_EMAIL: "novelfork@novelfork.local",
  GIT_COMMITTER_NAME: "NovelFork",
  GIT_COMMITTER_EMAIL: "novelfork@novelfork.local",
};

export interface AutoCommitBookChapterInput {
  readonly bookRoot: string;
  readonly chapterNumber: number;
  readonly title: string;
  readonly wordCount?: number;
  readonly mode: "new" | "revision";
  readonly fromWorkflowRun?: boolean;
  /** 相对于书根的路径列表（如 chapters/卷01/0001_开篇.md、chapters/index.json）。 */
  readonly relativePaths: readonly string[];
}

export interface AutoCommitBookChapterResult {
  readonly ok: boolean;
  readonly status: "committed" | "skipped" | "failed";
  readonly commitSha?: string;
  readonly commitMessage?: string;
  readonly reason?: string;
}

function buildGitEnv(identity?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...identity, GIT_TERMINAL_PROMPT: "0" };
  delete env.GIT_DIR;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

async function runGit(
  bookRoot: string,
  args: readonly string[],
  identity?: Readonly<Record<string, string>>,
): Promise<{ readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly detail: string }> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", bookRoot, ...args], {
      env: buildGitEnv(identity),
      timeout: BOOK_GIT_COMMIT_TIMEOUT_MS,
      maxBuffer: BOOK_GIT_MAX_BUFFER,
      windowsHide: true,
    });
    return { ok: true, stdout: String(stdout ?? "").trim() };
  } catch (error) {
    const err = error as { stderr?: unknown; stdout?: unknown; message?: unknown; code?: unknown };
    const detail = String(err.stderr || err.stdout || err.message || err.code || "git 执行失败").trim();
    return { ok: false, detail };
  }
}

async function runGitRaw(
  bookRoot: string,
  args: readonly string[],
  identity?: Readonly<Record<string, string>>,
): Promise<{ readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly detail: string }> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", bookRoot, ...args], {
      env: buildGitEnv(identity),
      timeout: BOOK_GIT_COMMIT_TIMEOUT_MS,
      maxBuffer: BOOK_GIT_MAX_BUFFER,
      windowsHide: true,
    });
    return { ok: true, stdout: String(stdout ?? "") };
  } catch (error) {
    const err = error as { stderr?: unknown; stdout?: unknown; message?: unknown; code?: unknown };
    const detail = String(err.stderr || err.stdout || err.message || err.code || "git 执行失败").trim();
    return { ok: false, detail };
  }
}

async function isDedicatedBookGitRepo(bookRoot: string): Promise<boolean> {
  const top = await runGit(bookRoot, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.stdout) return false;
  const [resolvedTop, resolvedRoot] = await Promise.all([
    realpath(top.stdout).catch(() => null),
    realpath(bookRoot).catch(() => null),
  ]);
  if (!resolvedTop || !resolvedRoot) return false;
  // resolve() 归一化分隔符与尾部分隔符差异；Windows 盘符/路径大小写不敏感，
  // 「D:\Books\x」与「d:\books\X」是同一目录，直接全等比对会误判成非独立仓库而静默跳过提交。
  const normalize = (path: string): string => {
    const normalized = resolve(path);
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  };
  return normalize(resolvedTop) === normalize(resolvedRoot);
}

function sanitizeBookRelativePaths(bookRoot: string, paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of paths) {
    const trimmed = raw.trim().replaceAll("\\", "/").replace(/^\/+/u, "");
    if (!trimmed) continue;
    const abs = resolve(bookRoot, trimmed);
    const rel = relative(bookRoot, abs).replaceAll("\\", "/");
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
    if (seen.has(rel)) continue;
    seen.add(rel);
    result.push(rel);
  }
  return result;
}

/** 提交标题上限：超长的章节标题不能把命令行单行消息撑爆（也避免 git for-each-ref 等工具的行宽异常）。 */
const MAX_COMMIT_MESSAGE_LENGTH = 200;

function truncateCommitMessage(message: string): string {
  if (message.length <= MAX_COMMIT_MESSAGE_LENGTH) return message;
  return `${message.slice(0, MAX_COMMIT_MESSAGE_LENGTH - 1)}…`;
}

function buildCommitMessage(input: AutoCommitBookChapterInput): string {
  const padNum = String(input.chapterNumber).padStart(4, "0");
  const cleanTitle = input.title.replace(/[\r\n]+/gu, " ").trim() || `第${input.chapterNumber}章`;
  const wordsSuffix = typeof input.wordCount === "number" && input.wordCount > 0 ? `（${input.wordCount}字）` : "";
  if (input.mode === "revision") {
    return truncateCommitMessage(`fix(ch${padNum}): 修订第${input.chapterNumber}章「${cleanTitle}」${wordsSuffix}`);
  }
  const actionLabel = input.fromWorkflowRun ? "工作流入库" : "入库";
  return truncateCommitMessage(`feat(ch${padNum}): ${actionLabel}第${input.chapterNumber}章「${cleanTitle}」${wordsSuffix}`);
}

/**
 * 在章节正式入库后自动在书根独立 Git 仓库中创建一条章节提交记录。
 */
export async function autoCommitBookChapter(
  input: AutoCommitBookChapterInput,
): Promise<AutoCommitBookChapterResult> {
  const bookRoot = input.bookRoot.trim();
  if (!bookRoot) {
    return { ok: true, status: "skipped", reason: "book-root-empty" };
  }
  const dedicated = await isDedicatedBookGitRepo(bookRoot);
  if (!dedicated) {
    return { ok: true, status: "skipped", reason: "not-a-dedicated-book-git-repo" };
  }

  const stagePaths = sanitizeBookRelativePaths(bookRoot, input.relativePaths);
  if (stagePaths.length === 0) {
    return { ok: true, status: "skipped", reason: "no-paths-to-stage" };
  }

  const staged = await runGit(bookRoot, ["add", "--", ...stagePaths]);
  if (!staged.ok) {
    return { ok: false, status: "failed", reason: `git add 失败：${staged.detail}` };
  }

  // 若指定文件相比 HEAD 无变化则不产生空提交
  const diffCheck = await runGit(bookRoot, ["diff", "--cached", "--quiet", "--", ...stagePaths]);
  if (diffCheck.ok) {
    return { ok: true, status: "skipped", reason: "no-changes" };
  }

  const message = buildCommitMessage(input);
  const commitArgs = ["commit", "--no-gpg-sign", "--no-verify", "-m", message, "--", ...stagePaths];
  let committed = await runGit(bookRoot, commitArgs);
  if (!committed.ok) {
    committed = await runGit(bookRoot, commitArgs, FALLBACK_GIT_IDENTITY);
  }
  if (!committed.ok) {
    // 提交失败时必须重置暂存区，避免这些文件被意外包含进用户后续的手动提交或其他自动提交中。
    await runGit(bookRoot, ["reset", "--", ...stagePaths]);
    return { ok: false, status: "failed", commitMessage: message, reason: committed.detail };
  }

  const rev = await runGit(bookRoot, ["rev-parse", "--short", "HEAD"]);
  return {
    ok: true,
    status: "committed",
    ...(rev.ok && rev.stdout ? { commitSha: rev.stdout } : {}),
    commitMessage: message,
  };
}

export interface BookChapterCommitEntry {
  readonly sha: string;
  readonly shortSha: string;
  readonly message: string;
  readonly committedAt: string;
  readonly author: string;
}

export interface ListBookChapterCommitsResult {
  readonly ok: boolean;
  readonly isGitRepo: boolean;
  readonly commits: readonly BookChapterCommitEntry[];
  readonly reason?: string;
}

/**
 * 列出单个章节文件在书根独立 Git 仓库中的提交历史（最新在前）。
 * 仅读取，不修改仓库；非独立仓库时如实返回空列表。
 */
export async function listBookChapterCommits(
  bookRoot: string,
  relativePath: string,
  limit = 20,
): Promise<ListBookChapterCommitsResult> {
  const root = bookRoot.trim();
  if (!root) return { ok: true, isGitRepo: false, commits: [], reason: "book-root-empty" };
  const dedicated = await isDedicatedBookGitRepo(root);
  if (!dedicated) return { ok: true, isGitRepo: false, commits: [], reason: "not-a-dedicated-book-git-repo" };

  const [safeRel] = sanitizeBookRelativePaths(root, [relativePath]);
  if (!safeRel) return { ok: false, isGitRepo: true, commits: [], reason: "invalid-relative-path" };

  const cappedLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 20));
  const sep = "\u001f";
  const format = `%H${sep}%h${sep}%aI${sep}%an${sep}%s`;
  const log = await runGit(root, ["log", "-n", String(cappedLimit), `--format=${format}`, "--", safeRel]);
  if (!log.ok) {
    // 刚初始化尚无提交的仓库视为历史为空
    if (/does not have any commits yet|unknown revision/iu.test(log.detail)) {
      return { ok: true, isGitRepo: true, commits: [] };
    }
    return { ok: false, isGitRepo: true, commits: [], reason: log.detail };
  }
  if (!log.stdout) return { ok: true, isGitRepo: true, commits: [] };

  const commits: BookChapterCommitEntry[] = [];
  for (const line of log.stdout.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const [sha, shortSha, committedAt, author, ...rest] = line.split(sep);
    if (!sha || !shortSha) continue;
    commits.push({
      sha,
      shortSha,
      committedAt: committedAt ?? "",
      author: author ?? "",
      message: rest.join(sep),
    });
  }
  return { ok: true, isGitRepo: true, commits };
}

export interface ReadBookChapterAtCommitResult {
  readonly ok: boolean;
  readonly content?: string;
  readonly shortSha?: string;
  readonly reason?: string;
}

/**
 * 从书根独立 Git 仓库读取指定 commit 中某个章节文件的完整内容。
 */
export async function readBookChapterAtCommit(
  bookRoot: string,
  relativePath: string,
  commitSha: string,
): Promise<ReadBookChapterAtCommitResult> {
  const root = bookRoot.trim();
  const sha = commitSha.trim();
  if (!root) return { ok: false, reason: "book-root-empty" };
  if (!COMMIT_SHA_PATTERN.test(sha)) return { ok: false, reason: "invalid-commit-sha" };
  const dedicated = await isDedicatedBookGitRepo(root);
  if (!dedicated) return { ok: false, reason: "not-a-dedicated-book-git-repo" };

  const [safeRel] = sanitizeBookRelativePaths(root, [relativePath]);
  if (!safeRel) return { ok: false, reason: "invalid-relative-path" };

  const resolved = await runGit(root, ["rev-parse", "--short", `${sha}^{commit}`]);
  if (!resolved.ok || !resolved.stdout) {
    return { ok: false, reason: `找不到目标提交 ${sha}：${resolved.ok ? "无效提交" : resolved.detail}` };
  }

  const shown = await runGitRaw(root, ["show", `${sha}:${safeRel}`]);
  if (!shown.ok) {
    return { ok: false, reason: `读取提交 ${resolved.stdout} 中的章节内容失败：${shown.detail}` };
  }
  return { ok: true, content: shown.stdout, shortSha: resolved.stdout };
}

export interface RestoreBookChapterFromCommitInput {
  readonly bookRoot: string;
  readonly chapterNumber: number;
  readonly title: string;
  readonly relativePath: string;
  readonly commitSha: string;
  /** 除章节正文外需一并暂存的辅助路径（如 chapters/index.json）。 */
  readonly extraStagePaths?: readonly string[];
  /**
   * true 时只读取目标 commit 内容 + 暂存/提交，不写章节正文文件。
   * 调用方（chapter-revision 恢复接口）已由 fileStore.update 原子落盘正文并更新索引，
   * 这里再写一遍同一份内容是无意义的双重写入（且绕过索引的原子性）。
   */
  readonly skipFileWrite?: boolean;
}

export interface RestoreBookChapterFromCommitResult {
  readonly ok: boolean;
  readonly content?: string;
  readonly restoredFromSha?: string;
  readonly newCommitSha?: string;
  readonly commitMessage?: string;
  /**
   * git 提交是否真实成功。false（含 no-changes / add 失败 / commit 失败）时
   * reason 解释原因；调用方必须把它透传成 gitWarning，不得当作完全成功上报。
   */
  readonly committed?: boolean;
  readonly reason?: string;
}

/**
 * 将单个章节文件恢复到书根 Git 仓库中某次提交的内容，并生成一条新的 revert 提交。
 * 绝不执行 git reset --hard / checkout .，保障其他文件与历史完整可逆。
 */
export async function restoreBookChapterFromCommit(
  input: RestoreBookChapterFromCommitInput,
): Promise<RestoreBookChapterFromCommitResult> {
  const read = await readBookChapterAtCommit(input.bookRoot, input.relativePath, input.commitSha);
  if (!read.ok || read.content === undefined) {
    return { ok: false, reason: read.reason ?? "read-commit-failed" };
  }

  const [safeRel] = sanitizeBookRelativePaths(input.bookRoot, [input.relativePath]);
  if (!safeRel) return { ok: false, reason: "invalid-relative-path" };

  if (!input.skipFileWrite) {
    const targetAbs = resolve(input.bookRoot, safeRel);
    await mkdir(dirname(targetAbs), { recursive: true });
    await writeFileAtomic(targetAbs, read.content);
  }

  const stagePaths = sanitizeBookRelativePaths(input.bookRoot, [safeRel, ...(input.extraStagePaths ?? [])]);
  const staged = await runGit(input.bookRoot, ["add", "--", ...stagePaths]);
  if (!staged.ok) {
    return {
      ok: true,
      content: read.content,
      restoredFromSha: read.shortSha,
      committed: false,
      reason: `正文已恢复，但 git add 失败：${staged.detail}`,
    };
  }

  const diffCheck = await runGit(input.bookRoot, ["diff", "--cached", "--quiet", "--", ...stagePaths]);
  if (diffCheck.ok) {
    return {
      ok: true,
      content: read.content,
      restoredFromSha: read.shortSha,
      committed: false,
      reason: "no-changes",
    };
  }

  const padNum = String(input.chapterNumber).padStart(4, "0");
  const cleanTitle = input.title.replace(/[\r\n]+/gu, " ").trim() || `第${input.chapterNumber}章`;
  const commitMessage = truncateCommitMessage(`revert(ch${padNum}): 恢复第${input.chapterNumber}章「${cleanTitle}」至 ${read.shortSha}`);
  const commitArgs = ["commit", "--no-gpg-sign", "--no-verify", "-m", commitMessage, "--", ...stagePaths];
  let committed = await runGit(input.bookRoot, commitArgs);
  if (!committed.ok) {
    committed = await runGit(input.bookRoot, commitArgs, FALLBACK_GIT_IDENTITY);
  }
  if (!committed.ok) {
    return {
      ok: true,
      content: read.content,
      restoredFromSha: read.shortSha,
      commitMessage,
      committed: false,
      reason: `正文已恢复，但创建恢复提交失败：${committed.detail}`,
    };
  }

  const rev = await runGit(input.bookRoot, ["rev-parse", "--short", "HEAD"]);
  return {
    ok: true,
    content: read.content,
    restoredFromSha: read.shortSha,
    ...(rev.ok && rev.stdout ? { newCommitSha: rev.stdout } : {}),
    commitMessage,
    committed: true,
  };
}
