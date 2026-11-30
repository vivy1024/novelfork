import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";

import {
  buildLengthSpec,
  countChapterLength,
  StateManager,
  type LengthSpec,
  type StorageDatabase,
} from "@vivy1024/novelfork-core";
import { handleWritingSkillsCheckCompliance } from "./writing-skill-handlers.js";
import { checkHighRiskPendingBeforeWrite } from "./high-risk-pending-gate.js";
import { createWritingResourceFileStore } from "../engine/writing-resource/file-store.js";
import { applyChapterContentChange } from "../engine/writing-resource/chapter-change-effects.js";
import { resolveChapterVolumeDirectory } from "./outline-volume.js";
import { saveChapterAiDraft } from "../engine/writing-layers/style-vault.js";
import { digestProse } from "../engine/writing-resource/prose-digest.js";

export interface ChapterWriteInput {
  bookId: string;
  chapterNumber: number;
  content: string;
  expectedHash?: string;
}

export type TrustedChapterWritePurpose = "complete-chapter" | "revision";

export interface TrustedChapterWriteOptions {
  /** Absolute root supplied by the trusted Runtime resource binding. */
  bookRoot: string;
  /**
   * 本书的存储句柄。**所有调用方都必须传**（T-13 / T-29 起）。
   *
   * 它不再只是「技能合规读 SKILL.md」的旧参数：高风险待确认闸门要经它查
   * `narrative_event`。省略时闸门无法确认是否存在未处理的高风险事件，按 fail-closed
   * 阻断写入——也就是说省略 storage 会让写章一律失败，而不是「少一层检查」。
   * 两个生产调用点（`runtime-contribution.ts` 的 chapter.write 分发、
   * `routes/chapter-revision.ts` 的整章采用）都已传 `getStorageDatabase()`。
   */
  storage: StorageDatabase;
  /**
   * Internal-only write intent. Runtime tool input never exposes this field:
   * direct chapter.write defaults to a complete-chapter commit, while targeted
   * rewrite tools opt into revision semantics.
   */
  purpose?: TrustedChapterWritePurpose;
}

type ChapterLengthData = {
  actual: number;
  target: number;
  hardMin: number;
  hardMax: number;
  countingMode: LengthSpec["countingMode"];
};

type WritingSkillViolation = {
  skillId: string;
  skillName: string;
  checkId: string;
  rule: string;
  violation: string;
  severity: "warning" | "error";
  explanation: string;
};

export type ChapterWriteResult =
  | {
      ok: true;
      summary: string;
      data: {
        bookId: string;
        chapterNumber: number;
        fileName: string;
        /** 章节文件在书目录下的相对路径（chapters/…）。 */
        path: string;
        wordCount: number;
        updatedAt: string;
        /** 落盘正文的 sha256（UTF-8 原样字节），即下次写入的 expectedHash。 */
        hash: string;
        /** 与 hash 相同；统一命名，便于和 pipeline.write / chapter.read 对齐。 */
        sha256: string;
        bytes: number;
        chars: number;
        /** 首尾摘录（合计 ≤120 字）。结果不回显整章正文，需要全文时用 chapter.read。 */
        excerpt: { head: string; tail: string };
        length: ChapterLengthData;
        writingSkillWarnings: WritingSkillViolation[];
      };
    }
  | {
      ok: false;
      error: string;
      summary: string;
      explanation?: string;
      data?: {
        length?: ChapterLengthData;
        writingSkillViolations?: WritingSkillViolation[];
        currentHash?: string;
        expectedHash?: string;
        /** 高风险门禁 fail-closed 阻断时置 true，kind 为 "check-failed"。 */
        blocked?: boolean;
        soft?: boolean;
        kind?: "events-pending" | "check-failed";
        explanation?: string;
      };
    };

const MAX_CONTENT_LENGTH = 2_000_000;

async function loadBookLengthSpec(
  bookId: string,
  bookRoot: string,
): Promise<LengthSpec> {
  const parsed = JSON.parse(await readFile(join(bookRoot, "book.json"), "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("book.json 不是有效对象。");
  }
  const config = parsed as { id?: unknown; chapterWordCount?: unknown; language?: unknown };
  if (typeof config.id === "string" && config.id !== bookId) {
    throw new Error("book.json 与可信书籍绑定不匹配。");
  }
  if (typeof config.chapterWordCount !== "number" || !Number.isSafeInteger(config.chapterWordCount) || config.chapterWordCount < 1) {
    throw new Error("book.json 缺少有效的 chapterWordCount 设置。");
  }
  return buildLengthSpec(config.chapterWordCount, config.language === "en" ? "en" : "zh");
}

function toLengthData(actual: number, spec: LengthSpec): ChapterLengthData {
  return {
    actual,
    target: spec.target,
    hardMin: spec.hardMin,
    hardMax: spec.hardMax,
    countingMode: spec.countingMode,
  };
}

function writingSkillViolations(value: unknown): WritingSkillViolation[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is WritingSkillViolation => (
    Boolean(item)
    && typeof item === "object"
    && ((item as { severity?: unknown }).severity === "warning" || (item as { severity?: unknown }).severity === "error")
    && typeof (item as { skillId?: unknown }).skillId === "string"
    && typeof (item as { skillName?: unknown }).skillName === "string"
    && typeof (item as { rule?: unknown }).rule === "string"
    && typeof (item as { violation?: unknown }).violation === "string"
  ));
}

async function validateCompleteChapterWrite(
  input: ChapterWriteInput,
  options: TrustedChapterWriteOptions,
  length: ChapterLengthData,
  _spec: LengthSpec,
): Promise<ChapterWriteResult | WritingSkillViolation[]> {
  if (options.purpose === "revision") return [];

  const compliance = await handleWritingSkillsCheckCompliance(
    { bookId: input.bookId, chapterNumber: input.chapterNumber, content: input.content },
    { bookRoot: options.bookRoot },
  );
  if (!compliance.ok) {
    return {
      ok: false,
      error: compliance.error ?? "writing-skills-check-failed",
      summary: `${compliance.summary} 正文和章节索引均未修改。`,
    };
  }
  const violations = writingSkillViolations((compliance.data as { violations?: unknown } | undefined)?.violations);
  const errors = violations.filter((violation) => violation.severity === "error");
  if (errors.length > 0) {
    return {
      ok: false,
      error: "writing-skill-compliance-failed",
      summary: `第 ${input.chapterNumber} 章触发 ${errors.length} 条写作技能硬性违规；正文和章节索引均未修改。${errors.map((violation) => ` ${violation.skillName}：${violation.violation}`).join("")}`,
      data: { length, writingSkillViolations: violations },
    };
  }
  return violations;
}

/**
 * Write one existing chapter selected by its numeric resource identity.
 * The caller supplies a trusted root, and this function selects a directory entry
 * itself rather than accepting a client/model path.
 */
export async function handleChapterWrite(
  input: ChapterWriteInput,
  options: TrustedChapterWriteOptions,
): Promise<ChapterWriteResult> {
  if (!Number.isSafeInteger(input.chapterNumber) || input.chapterNumber < 1) {
    return { ok: false, error: "invalid-input", summary: "chapterNumber 必须是正整数。" };
  }
  if (typeof input.content !== "string" || input.content.length > MAX_CONTENT_LENGTH) {
    return { ok: false, error: "invalid-input", summary: `章节正文必须是长度不超过 ${MAX_CONTENT_LENGTH} 的字符串。` };
  }

  const stateManager = new StateManager("", { resolveBookDir: () => options.bookRoot });
  let releaseLock: (() => Promise<void>) | undefined;
  try {
    releaseLock = await stateManager.acquireBookLock(input.bookId);
  } catch (lockError) {
    return {
      ok: false,
      error: "chapter-write-locked",
      summary: `章节写入已被加锁：${lockError instanceof Error ? lockError.message : String(lockError)}`,
      explanation: "当前书籍正在进行另一个写入操作，加锁冲突。请稍后重试。",
    };
  }

  try {
    const fileStore = createWritingResourceFileStore(() => options.bookRoot, {
      resolveChapterVolumeDirectory: options.storage
        ? (requestedBookId, requestedChapterNumber) => resolveChapterVolumeDirectory(
            options.storage!,
            requestedBookId,
            requestedChapterNumber,
          )
        : undefined,
    });

    if (typeof input.expectedHash === "string") {
      const existingResource = await fileStore.findAcceptedChapter(input.bookId, input.chapterNumber);
      const currentContent = existingResource ? existingResource.content : "";
      const currentHash = createHash("sha256").update(currentContent, "utf8").digest("hex");
      if (currentHash !== input.expectedHash) {
        return {
          ok: false,
          error: "chapter-concurrent-modification",
          summary: `第 ${input.chapterNumber} 章正文在写入前已被并发修改（预期 Hash: ${input.expectedHash}，实际 Hash: ${currentHash}）。`,
          explanation: "检测到章节正文在读取与本次写入之间已被其它并发任务更新，已取消写入以防止覆盖最新正文。请获取最新章节内容后再试。",
          data: {
            currentHash,
            expectedHash: input.expectedHash,
          },
        };
      }
    }

    const lengthSpec = await loadBookLengthSpec(input.bookId, options.bookRoot);
    const wordCount = countChapterLength(input.content, lengthSpec.countingMode);
    const length = toLengthData(wordCount, lengthSpec);
    const validation = await validateCompleteChapterWrite(input, options, length, lengthSpec);
    if (!Array.isArray(validation)) return validation;

    // 高风险待确认事件门禁（与 pipeline.write 共用 high-risk-pending-gate）：
    // - events-pending：确有未处理的高风险事件，按当前产品决策软提醒、不阻断落盘；
    //   提醒措辞只说「有事件待处理」，不拼「本章没有落盘」——正文明明写成功了。
    // - check-failed：存储打不开或查询异常，fail-closed 阻断写入并返回明确错误；
    //   此时一个字节都还没动（闸门在 fileStore.update 之前）。
    const blocker = checkHighRiskPendingBeforeWrite(input.bookId, {
      storage: options.storage,
      chapterNumber: input.chapterNumber,
      action: "写入",
    });
    if (blocker?.kind === "check-failed") {
      return {
        ok: false,
        error: blocker.code,
        summary: blocker.summary,
        data: {
          blocked: true,
          soft: false,
          kind: blocker.kind,
          explanation: blocker.explanation,
        },
      };
    }
    const highRiskWarning = blocker?.kind === "events-pending" ? blocker : undefined;

    const previous = await fileStore.findAcceptedChapter(input.bookId, input.chapterNumber);
    const updatedAt = new Date().toISOString();
    const updated = await fileStore.update(input.bookId, `chapter:${input.chapterNumber}`, {
      content: input.content,
      wordCount,
      updatedAt: Date.parse(updatedAt),
    });
    if (!updated) {
      return { ok: false, error: "chapter-not-found", summary: `章节 ${input.chapterNumber} 不存在，拒绝写入。` };
    }
    if (options.storage) {
      // 与写作台保存同一套附带动作：字数增量记入写作日志、审计记录按新正文标记过期。
      await applyChapterContentChange(options.storage, input.bookId, {
        chapterNumber: input.chapterNumber,
        previousWordCount: previous?.wordCount ?? 0,
        wordCount,
        content: input.content,
        changedAt: new Date(updated.updatedAt).toISOString(),
      });
    }

    // 文风金库：叙述者写入的正文是 AI 产出，留一份原稿供人工占比比对；失败不影响写入结果。
    const vaultWarning = await saveChapterAiDraft(options.bookRoot, {
      chapterNumber: input.chapterNumber,
      text: input.content,
      source: "chapter.write",
    }).then(() => null, (error: unknown) => `AI 原稿未保存，本章人工占比将无法计算：${error instanceof Error ? error.message : String(error)}`);

    const prose = digestProse(input.content);
    const fileName = typeof updated.metadata.fileName === "string" ? updated.metadata.fileName : `${updated.id}.md`;

    return {
      ok: true,
      summary: highRiskWarning
        ? `已写入第 ${input.chapterNumber} 章（提醒：${highRiskWarning.summary}）。`
        : `已写入第 ${input.chapterNumber} 章。`,
      data: {
        bookId: input.bookId,
        chapterNumber: input.chapterNumber,
        fileName,
        path: typeof updated.metadata.chapterPath === "string" ? updated.metadata.chapterPath : `chapters/${fileName}`,
        wordCount,
        updatedAt,
        hash: prose.sha256,
        sha256: prose.sha256,
        bytes: prose.bytes,
        chars: prose.chars,
        excerpt: { head: prose.head, tail: prose.tail },
        length,
        writingSkillWarnings: validation.filter((violation) => violation.severity === "warning"),
        ...(vaultWarning ? { vaultWarning } : {}),
        ...(highRiskWarning ? { highRiskWarning: highRiskWarning.summary } : {}),
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: "chapter-write-failed",
      summary: `章节写入失败：${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    if (releaseLock) {
      await releaseLock().catch(() => undefined);
    }
  }
}
