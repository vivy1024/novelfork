/**
 * 整章改动「采用」接口（T5.3）与章节 Git 历史 / 回滚接口。
 *
 * revision-apply 由 Studio 的整章改动候选卡（ChapterRevisionCard，artifact 带 originalHash
 * 与新正文）点「采用」时调用：用 handleChapterWrite 的 expectedHash 乐观锁校验
 * 「采用那一刻的正文，确实还是候选生成时看到的那一版」，不一致就 409 告知原因，绝不悄悄覆盖。
 *
 * 现状：当前叙述者工具里没有产整章候选的工具（旧的整章候选工具已下线）。叙述者改旧章走原生
 * Read/Edit/Write + chapter.commit（mode=revision），划词改写走 chapter.propose_selection；
 * 这条接口只服务历史会话里留下的整章候选卡。采用后走 chapter-change-effects 的改稿副作用，不自动重结算。
 */

import { Hono } from "hono";
import { createHash } from "node:crypto";
import { countChapterLength, getStorageDatabase, isSafeBookId, StateManager } from "@vivy1024/novelfork-core";

import { handleChapterWrite } from "../handlers/chapter-write.js";
import {
  listBookChapterCommits,
  readBookChapterAtCommit,
  restoreBookChapterFromCommit,
} from "../engine/writing-resource/book-git-commit.js";
import { applyChapterContentChange } from "../engine/writing-resource/chapter-change-effects.js";
import { createWritingResourceFileStore } from "../engine/writing-resource/file-store.js";
import { CHAPTERS_DIRECTORY } from "../engine/writing-resource/chapter-layout.js";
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

  app.post("/api/books/:bookId/chapters/:chapterNumber/revision-apply", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) {
      return c.json({ ok: false, error: "invalid-book-id", summary: "书籍 ID 不合法" }, 400);
    }
    const bookRoot = options.resolveBookRoot?.(bookId);
    if (!bookRoot) {
      return c.json({ ok: false, error: "book-root-unavailable", summary: "找不到这本书的可信目录，无法落盘。" }, 404);
    }
    const chapterNumber = Number(c.req.param("chapterNumber"));
    if (!Number.isSafeInteger(chapterNumber) || chapterNumber < 1) {
      return c.json({ ok: false, error: "invalid-chapter-number", summary: "章号必须是正整数" }, 400);
    }

    const body = await readBody(c);
    const originalHash = typeof body.originalHash === "string" ? body.originalHash.trim() : "";
    const content = typeof body.content === "string" ? body.content : "";
    if (!HEX_64.test(originalHash)) {
      return c.json({
        ok: false,
        error: "invalid-original-hash",
        summary: "originalHash 缺失或不是 64 位小写十六进制。请从叙述者结果卡的候选里点「采用」，不要手工拼请求。",
      }, 400);
    }
    if (!content.trim()) {
      return c.json({ ok: false, error: "empty-content", summary: "新正文不能为空。" }, 400);
    }

    const result = await handleChapterWrite(
      { bookId, chapterNumber, content, expectedHash: originalHash },
      { bookRoot, storage: getStorageDatabase(), purpose: "revision" },
    );
    if (!result.ok) {
      const status = result.error === "chapter-concurrent-modification" ? 409 : 422;
      return c.json({
        ok: false,
        error: result.error,
        summary: result.summary,
        ...(result.explanation ? { explanation: result.explanation } : {}),
        ...(result.data !== undefined ? { data: result.data } : {}),
      }, status);
    }
    return c.json({
      ok: true,
      kind: "chapter-revision-applied",
      newHash: createHash("sha256").update(content, "utf8").digest("hex"),
      summary: result.summary,
      data: result.data,
    });
  });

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
    const fileStore = createWritingResourceFileStore(() => bookRoot);
    const existing = await fileStore.findAcceptedChapter(bookId, chapterNumber);
    if (!existing) {
      return c.json({ ok: false, error: "chapter-not-found", summary: `第 ${chapterNumber} 章不存在。` }, 404);
    }
    const fileName = String((existing.metadata as { fileName?: unknown } | undefined)?.fileName ?? "").trim();
    const relativePath = resolveChapterRelativePath(bookRoot, fileName);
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

    const stateManager = new StateManager("", { resolveBookDir: () => bookRoot });
    let releaseLock: (() => Promise<void>) | undefined;
    try {
      releaseLock = await stateManager.acquireBookLock(bookId);
    } catch (error) {
      return c.json({
        ok: false,
        error: "chapter-write-locked",
        summary: `当前书籍正在写入，请稍后重试：${error instanceof Error ? error.message : String(error)}`,
      }, 409);
    }

    try {
      const fileStore = createWritingResourceFileStore(() => bookRoot);
      const existing = await fileStore.findAcceptedChapter(bookId, chapterNumber);
      if (!existing) {
        return c.json({ ok: false, error: "chapter-not-found", summary: `第 ${chapterNumber} 章不存在。` }, 404);
      }
      const fileName = String((existing.metadata as { fileName?: unknown } | undefined)?.fileName ?? "").trim();
      const relativePath = resolveChapterRelativePath(bookRoot, fileName);
      if (!relativePath) {
        return c.json({
          ok: false,
          error: "chapter-index-corrupted",
          summary: `第 ${chapterNumber} 章在索引中的文件名不合法（含越界路径），已拒绝按它恢复；请检查 chapters/index.json。`,
        }, 422);
      }
      const previousWordCount = existing.wordCount ?? 0;

      const snapshot = await readBookChapterAtCommit(bookRoot, relativePath, commitSha);
      if (!snapshot.ok || snapshot.content === undefined) {
        return c.json({ ok: false, error: "restore-failed", summary: snapshot.reason ?? "读取目标历史版本失败。" }, 404);
      }
      const restoredContent = snapshot.content;
      const wordCount = countChapterLength(restoredContent, "zh_chars");
      const updated = await fileStore.update(bookId, existing.id, { content: restoredContent, wordCount });
      if (!updated) {
        return c.json({ ok: false, error: "restore-update-failed", summary: "写回章节索引失败。" }, 500);
      }

      // fileStore.update 已把正文原子落盘并更新索引；git 侧只负责暂存与 revert 提交，
      // 不再重写一遍正文文件（skipFileWrite）。git 失败不影响已落盘正文，
      // 但必须如实以 committed: false + gitWarning 返回，不得包装成完全成功。
      const gitRes = await restoreBookChapterFromCommit({
        bookRoot,
        chapterNumber,
        title: existing.title,
        relativePath,
        commitSha,
        extraStagePaths: ["chapters/index.json"],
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
        relativePath,
        content: restoredContent,
        wordCount,
        restoredFromSha: gitRes.restoredFromSha ?? snapshot.shortSha ?? commitSha,
        committed: gitRes.committed === true,
        ...(gitRes.newCommitSha ? { newCommitSha: gitRes.newCommitSha } : {}),
        ...(gitRes.commitMessage ? { commitMessage: gitRes.commitMessage } : {}),
        ...(gitWarning ? { gitWarning } : {}),
        summary: `已将第 ${chapterNumber} 章恢复至历史版本 ${gitRes.restoredFromSha ?? snapshot.shortSha ?? commitSha}${gitWarning ? "（正文已落盘，但 git 恢复提交未成功，详见 gitWarning）" : ""}。`,
      });
    } finally {
      if (releaseLock) await releaseLock().catch(() => {});
    }
  });

  return app;
}
