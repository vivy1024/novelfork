import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  autoCommitBookChapter,
  listBookChapterCommits,
  readBookChapterAtCommit,
  restoreBookChapterFromCommit,
} from "./book-git-commit.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]) {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "TestAuthor",
    GIT_AUTHOR_EMAIL: "author@test.local",
    GIT_COMMITTER_NAME: "TestAuthor",
    GIT_COMMITTER_EMAIL: "author@test.local",
    GIT_TERMINAL_PROMPT: "0",
  };
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], { env, windowsHide: true });
  return stdout.trim();
}

describe("autoCommitBookChapter（章节入库自动 Git Commit）", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "novelfork-book-git-commit-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("独立书根 git 仓库在章节入库后自动提交并只暂存指定章节与索引，不打包无关文件", async () => {
    await git(root, ["init", "-b", "main"]);
    await mkdir(join(root, "chapters", "卷01"), { recursive: true });
    await writeFile(join(root, "book.json"), JSON.stringify({ id: "b1", title: "测试书" }), "utf8");
    await git(root, ["add", "book.json"]);
    await git(root, ["commit", "--no-gpg-sign", "-m", "init book"]);

    await writeFile(join(root, "chapters", "卷01", "0001_雨夜.md"), "# 第1章 雨夜\n\n正文内容。", "utf8");
    await writeFile(join(root, "chapters", "index.json"), JSON.stringify([{ number: 1, title: "雨夜" }]), "utf8");
    await writeFile(join(root, "scratch.tmp"), "无关草稿不应被自动提交", "utf8");
    // 写章记录磁盘缓存是本机派生物，绝不能进书仓库提交历史。
    await mkdir(join(root, "story"), { recursive: true });
    await writeFile(join(root, "story", ".writing-session-record.json"), JSON.stringify({ version: 2, entries: {} }), "utf8");

    const res = await autoCommitBookChapter({
      bookRoot: root,
      chapterNumber: 1,
      title: "雨夜",
      wordCount: 3120,
      mode: "new",
      fromWorkflowRun: true,
      relativePaths: ["chapters/卷01/0001_雨夜.md", "chapters/index.json"],
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe("committed");
    expect(res.commitSha).toBeTruthy();
    expect(res.commitMessage).toBe("feat(ch0001): 工作流入库第1章「雨夜」（3120字）");

    const committedFiles = await git(root, ["show", "--name-only", "--pretty=format:", "HEAD"]);
    expect(committedFiles).toContain("0001_");
    expect(committedFiles).toContain("chapters/index.json");
    expect(committedFiles).not.toContain("scratch.tmp");
    // 写章记录缓存与整棵 story/ 都不应出现在提交里（autoCommit 只暂存显式 relativePaths）。
    expect(committedFiles).not.toContain(".writing-session-record.json");
    expect(committedFiles).not.toContain("story/");

    // 同一内容重复调用自动跳过，不产生空提交
    const second = await autoCommitBookChapter({
      bookRoot: root,
      chapterNumber: 1,
      title: "雨夜",
      wordCount: 3120,
      mode: "revision",
      relativePaths: ["chapters/卷01/0001_雨夜.md", "chapters/index.json"],
    });
    expect(second).toMatchObject({ ok: true, status: "skipped", reason: "no-changes" });
  });

  it("非 git 书根或嵌套在父仓库子目录时安全跳过，不向父仓库误提交", async () => {
    // 1. 纯普通目录
    const plain = await autoCommitBookChapter({
      bookRoot: root,
      chapterNumber: 1,
      title: "普通目录",
      mode: "new",
      relativePaths: ["chapters/index.json"],
    });
    expect(plain).toMatchObject({ ok: true, status: "skipped", reason: "not-a-dedicated-book-git-repo" });

    // 2. 父目录是 git 仓库、书根只是子目录
    await git(root, ["init", "-b", "main"]);
    const nestedBook = join(root, "sub-book");
    await mkdir(join(nestedBook, "chapters"), { recursive: true });
    await writeFile(join(nestedBook, "chapters", "index.json"), "[]", "utf8");

    const nested = await autoCommitBookChapter({
      bookRoot: nestedBook,
      chapterNumber: 1,
      title: "子目录",
      mode: "new",
      relativePaths: ["chapters/index.json"],
    });
    expect(nested).toMatchObject({ ok: true, status: "skipped", reason: "not-a-dedicated-book-git-repo" });
  });

  it("支持列出章节历史提交、预览指定提交内容并一键恢复且生成新 revert 提交", async () => {
    await git(root, ["init", "-b", "main"]);
    await mkdir(join(root, "chapters", "卷01"), { recursive: true });
    await writeFile(join(root, "book.json"), JSON.stringify({ id: "b1", title: "测试书" }), "utf8");
    await git(root, ["add", "book.json"]);
    await git(root, ["commit", "--no-gpg-sign", "-m", "init book"]);

    const relPath = "chapters/卷01/0001_雨夜.md";
    await writeFile(join(root, relPath), "# 第1章 雨夜\n\n第一版正文。", "utf8");
    await writeFile(join(root, "chapters", "index.json"), JSON.stringify([{ number: 1, title: "雨夜" }]), "utf8");
    const first = await autoCommitBookChapter({
      bookRoot: root,
      chapterNumber: 1,
      title: "雨夜",
      mode: "new",
      relativePaths: [relPath, "chapters/index.json"],
    });
    expect(first.status).toBe("committed");

    await writeFile(join(root, relPath), "# 第1章 雨夜\n\n第二版大改正文。", "utf8");
    const second = await autoCommitBookChapter({
      bookRoot: root,
      chapterNumber: 1,
      title: "雨夜",
      mode: "revision",
      relativePaths: [relPath, "chapters/index.json"],
    });
    expect(second.status).toBe("committed");

    const history = await listBookChapterCommits(root, relPath, 10);
    expect(history.ok).toBe(true);
    expect(history.isGitRepo).toBe(true);
    expect(history.commits.length).toBe(2);

    const firstSha = history.commits[1]!.sha;
    const preview = await readBookChapterAtCommit(root, relPath, firstSha);
    expect(preview.ok).toBe(true);
    expect(preview.content).toContain("第一版正文");

    const restored = await restoreBookChapterFromCommit({
      bookRoot: root,
      chapterNumber: 1,
      title: "雨夜",
      relativePath: relPath,
      commitSha: firstSha,
      extraStagePaths: ["chapters/index.json"],
    });
    expect(restored.ok).toBe(true);
    expect(restored.committed).toBe(true);
    expect(restored.content).toContain("第一版正文");
    expect(restored.newCommitSha).toBeTruthy();
    expect(restored.commitMessage).toContain("revert(ch0001)");

    const afterHistory = await listBookChapterCommits(root, relPath, 10);
    expect(afterHistory.commits.length).toBe(3);
  });

  it("超长章节标题的提交标题被截断到 200 字符以内（入库与 revert 同规则）", async () => {
    await git(root, ["init", "-b", "main"]);
    await mkdir(join(root, "chapters", "卷01"), { recursive: true });
    await writeFile(join(root, "book.json"), JSON.stringify({ id: "b1", title: "测试书" }), "utf8");
    await git(root, ["add", "book.json"]);
    await git(root, ["commit", "--no-gpg-sign", "-m", "init book"]);

    // 300 字的标题：不截断的话单行提交信息会接近 400 字符。
    const longTitle = "长".repeat(300);
    const relPath = "chapters/卷01/0001_长标题.md";
    await writeFile(join(root, relPath), "正文。", "utf8");
    await writeFile(join(root, "chapters", "index.json"), JSON.stringify([{ number: 1, title: longTitle }]), "utf8");

    const committed = await autoCommitBookChapter({
      bookRoot: root,
      chapterNumber: 1,
      title: longTitle,
      mode: "new",
      relativePaths: [relPath, "chapters/index.json"],
    });
    expect(committed.status).toBe("committed");
    expect(committed.commitMessage).toBeTruthy();
    expect(committed.commitMessage!.length).toBeLessThanOrEqual(200);
    expect(committed.commitMessage).toContain("feat(ch0001)");

    // 正文改动后 revert：恢复提交标题同样受 200 字符约束。
    await writeFile(join(root, relPath), "第二版正文。", "utf8");
    await autoCommitBookChapter({
      bookRoot: root,
      chapterNumber: 1,
      title: longTitle,
      mode: "revision",
      relativePaths: [relPath, "chapters/index.json"],
    });
    const history = await listBookChapterCommits(root, relPath, 10);
    const firstSha = history.commits[history.commits.length - 1]!.sha;
    const restored = await restoreBookChapterFromCommit({
      bookRoot: root,
      chapterNumber: 1,
      title: longTitle,
      relativePath: relPath,
      commitSha: firstSha,
    });
    expect(restored.ok).toBe(true);
    expect(restored.commitMessage).toBeTruthy();
    expect(restored.commitMessage!.length).toBeLessThanOrEqual(200);
    expect(restored.commitMessage).toContain("revert(ch0001)");
  });

  it("skipFileWrite 时 restore 只暂存提交不重写正文文件，committed 如实反映提交结果", async () => {
    await git(root, ["init", "-b", "main"]);
    await mkdir(join(root, "chapters", "卷01"), { recursive: true });
    await writeFile(join(root, "book.json"), JSON.stringify({ id: "b1", title: "测试书" }), "utf8");
    await git(root, ["add", "book.json"]);
    await git(root, ["commit", "--no-gpg-sign", "-m", "init book"]);

    const relPath = "chapters/卷01/0001_雨夜.md";
    await writeFile(join(root, relPath), "第一版正文。", "utf8");
    await writeFile(join(root, "chapters", "index.json"), JSON.stringify([{ number: 1, title: "雨夜" }]), "utf8");
    await autoCommitBookChapter({
      bookRoot: root,
      chapterNumber: 1,
      title: "雨夜",
      mode: "new",
      relativePaths: [relPath, "chapters/index.json"],
    });
    await writeFile(join(root, relPath), "第二版正文。", "utf8");
    await autoCommitBookChapter({
      bookRoot: root,
      chapterNumber: 1,
      title: "雨夜",
      mode: "revision",
      relativePaths: [relPath, "chapters/index.json"],
    });

    const history = await listBookChapterCommits(root, relPath, 10);
    const firstSha = history.commits[history.commits.length - 1]!.sha;

    const { readFile } = await import("node:fs/promises");

    // A. 磁盘正文是调用方原子落盘的内容（与 HEAD 不同）：restore 只负责 git 侧，
    //    绝不能把这份已落盘正文再写一遍或改掉；staged 内容与 HEAD 不同 → 正常产生 revert 提交。
    const callerContent = "调用方已原子落盘的正文。";
    await writeFile(join(root, relPath), callerContent, "utf8");
    const restored = await restoreBookChapterFromCommit({
      bookRoot: root,
      chapterNumber: 1,
      title: "雨夜",
      relativePath: relPath,
      commitSha: firstSha,
      skipFileWrite: true,
    });
    expect(restored.ok).toBe(true);
    expect(restored.committed).toBe(true);
    expect(restored.content).toBe("第一版正文。");
    expect(await readFile(join(root, relPath), "utf8")).toBe(callerContent);

    // B. 磁盘内容与 HEAD 一致时 git diff --cached --quiet 为空 → 无新提交，
    //    committed 必须为 false，调用方据此如实上报 gitWarning，不得包装成完全成功。
    const headContent = await git(root, ["show", `HEAD:${relPath}`]);
    await writeFile(join(root, relPath), headContent, "utf8");
    const noop = await restoreBookChapterFromCommit({
      bookRoot: root,
      chapterNumber: 1,
      title: "雨夜",
      relativePath: relPath,
      commitSha: firstSha,
      skipFileWrite: true,
    });
    expect(noop.ok).toBe(true);
    expect(noop.committed).toBe(false);
    expect(noop.reason).toBe("no-changes");
  });
});
