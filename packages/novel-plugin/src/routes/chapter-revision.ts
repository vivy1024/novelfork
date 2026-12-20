/**
 * 章节 Git 历史 / 回滚接口。
 *
 * 叙述者改旧章走原生 Read/Edit/Write + chapter.commit（mode=revision），划词改写走 chapter.propose_selection；
 * 旧的整章候选卡与它的「采用」接口已随无生产者的历史结果卡一并删除。
 */

import { Hono } from "hono";
import { readFile } from "node:fs/promises";
import { withChapterIndexLock } from "../engine/writing-resource/chapter-index-lock.js";
import { readChapterManuscriptId } from "../engine/chapter-annotations/store.js";
import { proseSha256 } from "../engine/writing-resource/prose-digest.js";
import { countChapterLength, getStorageDatabase, isSafeBookId, StateManager } from "@vivy1024/novelfork-core";

import {
  listBookChapterCommits,
  readBookChapterAtCommit,
  restoreBookChapterFromCommit,
} from "../engine/writing-resource/book-git-commit.js";
import { applyChapterContentChange } from "../engine/writing-resource/chapter-change-effects.js";
import { createWritingResourceFileStore } from "../engine/writing-resource/file-store.js";
import { CHAPTERS_DIRECTORY, listChapterFiles } from "../engine/writing-resource/chapter-layout.js";
import { resolveChapterFile } from "../engine/writing-resource/chapter-path-guard.js";
import { join } from "node:path";

export interface CreateChapterRevisionRouterOptions {
  readonly resolveBookRoot?: (bookId: string) => string;
}

async function readBody(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  const body = await c.req.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

const HEX_64 = /^[0-9a-f]{64}$/u;

function restoreConflict(reason: "missing-baseline" | "changed" | "locked") {
  const explanation = {
    whatHappened: reason === "missing-baseline"
      ? "缺少打开章节时的版本基准，未恢复历史版本。"
      : reason === "locked" ? "当前书籍正在写入，未恢复历史版本。" : "章节正文已在别处变更或移出，未恢复历史版本。",
    whyItMatters: "直接恢复可能覆盖另一窗口或叙述者刚写入的正文。",
    suggestedAction: "保留当前草稿，重新读取章节并核对历史版本后再恢复。",
  };
  return {
    ok: false,
    error: reason === "locked" ? "chapter-write-locked" : "chapter-concurrent-modification",
    summary: Object.values(explanation).join("\n"),
    explanation,
  };
}

/**
 * 索引里的 fileName 不可信：先经章节路径守卫验证它严格落在 chapters/ 内
 * （拒绝含 ..、绝对路径、盘符、越界联接/软链的异常 fileName），再换算成书根相对路径。
 * 非法时返回 null，调用方按 chapter-index-corrupted 拒绝，绝不拿它去读写文件。
 */
function resolveChapterRelativePath(bookRoot: string, fileName: string): string | null {
  const trimmed = fileName.trim();
  if (!trimmed) return null;
  const chaptersDir = join(bookRoot, CHAPTERS_DIRECTORY);
  // fileName 可能带 chapters/ 前缀（旧格式）或不带（索引标准格式），统一剥掉再验证。
  const inner = trimmed.replaceAll("\\", "/").startsWith(`${CHAPTERS_DIRECTORY.replaceAll("\\", "/")}/`)
    ? trimmed.slice(CHAPTERS_DIRECTORY.length + 1)
    : trimmed;
  return resolveChapterFile(chaptersDir, inner) ? `${CHAPTERS_DIRECTORY.replaceAll("\\", "/")}/${inner.replaceAll("\\", "/")}` : null;
}

export function createChapterRevisionRouter(options: CreateChapterRevisionRouterOptions = {}): Hono {
  const app = new Hono();

  // 列出章节在书根 Git 仓库中的历史版本（支持返回指定 commit 的预览内容）
  app.get("/api/books/:bookId/chapters/:chapterNumber/history", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) {
      return c.json({ ok: false, error: "invalid-book-id", summary: "书籍 ID 不合法" }, 400);
    }
    const bookRoot = options.resolveBookRoot?.(bookId);
    if (!bookRoot) {
      return c.json({ ok: false, error: "book-root-unavailable", summary: "找不到这本书的可信目录。" }, 404);
    }
    const chapterNumber = Number(c.req.param("chapterNumber"));
    if (!Number.isSafeInteger(chapterNumber) || chapterNumber < 1) {
      return c.json({ ok: false, error: "invalid-chapter-number", summary: "章号必须是正整数" }, 400);
    }
    // 与恢复预检使用同一只读路径。浏览历史不能为旧书迁移文件或补写索引。
    const existing = (await listChapterFiles(bookRoot)).find((file) => file.number === chapterNumber);
    if (!existing) {
      return c.json({ ok: false, error: "chapter-not-found", summary: `第 ${chapterNumber} 章不存在。` }, 404);
    }
    const relativePath = resolveChapterRelativePath(bookRoot, existing.relativePath);
    if (!relativePath) {
      return c.json({
        ok: false,
        error: "chapter-index-corrupted",
        summary: `第 ${chapterNumber} 章在索引中的文件名不合法（含越界路径），已拒绝按它查找历史版本；请检查 chapters/index.json。`,
      }, 422);
    }
    const previewSha = c.req.query("commitSha")?.trim();
    if (previewSha) {
      const snap = await readBookChapterAtCommit(bookRoot, relativePath, previewSha);
      if (!snap.ok) {
        return c.json({ ok: false, error: "history-read-failed", summary: snap.reason ?? "无法读取目标历史版本。" }, 404);
      }
      return c.json({
        ok: true,
        chapterNumber,
        relativePath,
        commitSha: snap.shortSha ?? previewSha,
        content: snap.content ?? "",
      });
    }
    const limitRaw = Number(c.req.query("limit") ?? 20);
    const history = await listBookChapterCommits(bookRoot, relativePath, Number.isFinite(limitRaw) ? limitRaw : 20);
    return c.json({
      ok: history.ok,
      chapterNumber,
      title: existing.title,
      relativePath,
      isGitRepo: history.isGitRepo,
      commits: history.commits,
      ...(history.reason ? { reason: history.reason } : {}),
    });
  });

  // 一键将章节正文恢复到某次 Git 提交（生成新 revert 提交，绝不 reset --hard）
  app.post("/api/books/:bookId/chapters/:chapterNumber/restore", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) {
      return c.json({ ok: false, error: "invalid-book-id", summary: "书籍 ID 不合法" }, 400);
    }
    const bookRoot = options.resolveBookRoot?.(bookId);
    if (!bookRoot) {
      return c.json({ ok: false, error: "book-root-unavailable", summary: "找不到这本书的可信目录，无法恢复。" }, 404);
    }
    const chapterNumber = Number(c.req.param("chapterNumber"));
    if (!Number.isSafeInteger(chapterNumber) || chapterNumber < 1) {
      return c.json({ ok: false, error: "invalid-chapter-number", summary: "章号必须是正整数" }, 400);
    }
    const body = await readBody(c);
    const commitSha = typeof body.commitSha === "string" ? body.commitSha.trim() : "";
    if (!commitSha) {
      return c.json({ ok: false, error: "missing-commit-sha", summary: "请提供要恢复的 commitSha。" }, 400);
    }

    const expectedHash = body.expectedHash;
    if (expectedHash === undefined) return c.json(restoreConflict("missing-baseline"), 409);
    if (typeof expectedHash !== "string" || !HEX_64.test(expectedHash)) {
      return c.json({ ...restoreConflict("missing-baseline"), error: "invalid-expected-hash" }, 400);
    }

    const restoreLocked = async () => {
      if (body.expectedManuscriptId !== undefined && body.expectedManuscriptId !== await readChapterManuscriptId(bookRoot, chapterNumber)) {
        return c.json(restoreConflict("changed"), 409);
      }
      // 与工作区共用串行锁。先只读检查，过期请求绝不能触发 fileStore 的建索引与卷布局迁移。
      const target = (await listChapterFiles(bookRoot)).find((file) => file.number === chapterNumber);
      if (!target) return c.json(restoreConflict("changed"), 409);
      const relativePath = resolveChapterRelativePath(bookRoot, target.relativePath);
      if (!relativePath) {
        return c.json({
          ok: false,
          error: "chapter-index-corrupted",
          summary: `第 ${chapterNumber} 章在索引中的文件名不合法（含越界路径），已拒绝按它恢复；请检查 chapters/index.json。`,
        }, 422);
      }
      const current = await readFile(join(bookRoot, relativePath), "utf8").catch(() => null);
      if (current === null || proseSha256(current) !== expectedHash) return c.json(restoreConflict("changed"), 409);
      const snapshot = await readBookChapterAtCommit(bookRoot, relativePath, commitSha);
      if (!snapshot.ok || snapshot.content === undefined) {
        return c.json({ ok: false, error: "restore-failed", summary: snapshot.reason ?? "读取目标历史版本失败。" }, 404);
      }
      // Git 取快照期间外部编辑器仍可写盘，写回前复核实际索引选中的那一份。
      const fileStore = createWritingResourceFileStore(() => bookRoot);
      const existing = await fileStore.findAcceptedChapter(bookId, chapterNumber);
      if (!existing || proseSha256(existing.content) !== expectedHash) return c.json(restoreConflict("changed"), 409);
      const previousWordCount = existing.wordCount;
      const restoredContent = snapshot.content;
      const wordCount = countChapterLength(restoredContent, "zh_chars");
      const updated = await fileStore.update(bookId, existing.id, { content: restoredContent, wordCount });
      if (!updated) {
        return c.json({ ok: false, error: "restore-update-failed", summary: "写回章节索引失败。" }, 500);
      }

      // fileStore.update 已把正文原子落盘并更新索引；git 侧只负责暂存与 revert 提交，
      // 不再重写一遍正文文件（skipFileWrite）。git 失败不影响已落盘正文，
      // 但必须如实以 committed: false + gitWarning 返回，不得包装成完全成功。
      // 旧平铺章在确认写入时才可能迁入卷目录；历史快照沿用旧路径，新路径也需纳入这次恢复。
      const savedPath = typeof updated.metadata.chapterPath === "string" ? updated.metadata.chapterPath : relativePath;
      const gitRes = await restoreBookChapterFromCommit({
        bookRoot,
        chapterNumber,
        title: existing.title,
        relativePath,
        commitSha,
        extraStagePaths: ["chapters/index.json", savedPath],
        skipFileWrite: true,
      });
      const gitWarning = gitRes.committed === true
        ? undefined
        : (gitRes.reason && gitRes.reason !== "no-changes"
            ? gitRes.reason
            : undefined);

      const changedAt = new Date().toISOString();
      try {
        await applyChapterContentChange(getStorageDatabase(), bookId, {
          chapterNumber,
          previousWordCount,
          wordCount,
          content: restoredContent,
          changedAt,
        });
      } catch {
        // 附带索引刷新失败不阻断已完成的恢复。
      }

      return c.json({
        ok: true,
        chapterNumber,
        title: existing.title,
        relativePath: savedPath,
        content: updated.content,
        chapterContentHash: proseSha256(updated.content),
        wordCount,
        restoredFromSha: gitRes.restoredFromSha ?? snapshot.shortSha ?? commitSha,
        committed: gitRes.committed === true,
        ...(gitRes.newCommitSha ? { newCommitSha: gitRes.newCommitSha } : {}),
        ...(gitRes.commitMessage ? { commitMessage: gitRes.commitMessage } : {}),
        ...(gitWarning ? { gitWarning } : {}),
        summary: `已将第 ${chapterNumber} 章恢复至历史版本 ${gitRes.restoredFromSha ?? snapshot.shortSha ?? commitSha}${gitWarning ? "（正文已落盘，但 git 恢复提交未成功，详见 gitWarning）" : ""}。`,
      });
    };

    return withChapterIndexLock(bookRoot, async () => {
      const stateManager = new StateManager("", { resolveBookDir: () => bookRoot });
      let releaseLock: () => Promise<void>;
      try {
        releaseLock = await stateManager.acquireBookLock(bookId);
      } catch {
        return c.json(restoreConflict("locked"), 409);
      }
      try {
        return await restoreLocked();
      } finally {
        await releaseLock().catch(() => {});
      }
    });
  });

  return app;
}
