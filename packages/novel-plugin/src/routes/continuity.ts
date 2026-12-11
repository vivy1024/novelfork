/**
 * 全书级连续性路由（11 类零 AI 检查 + 单条知情豁免 + 立书五步标脏）：
 *
 * - GET  /api/books/:bookId/continuity/check
 *        跑 11 类连续性检查（毫秒级、不调 AI），返回未豁免告警 + 已豁免列表。
 *        query.completed 可临时按完结书口径评估；book.json 里 completed=true 或 status="完结" 持久生效。
 * - GET  /api/books/:bookId/continuity/exemptions
 *        已豁免列表（含豁免原因与标题快照）。
 * - POST /api/books/:bookId/continuity/exemptions
 *        按稳定 fingerprint 豁免单条：{ fingerprint, kind, reason, titleSnapshot? }，reason 必填。
 * - POST /api/books/:bookId/continuity/exemptions/remove
 *        取消豁免：{ fingerprint }。
 * - GET  /api/books/:bookId/book-creation
 *        立书五步状态 + 对齐提醒单（stale 步骤的温和提醒，绝不自动调 AI 覆写下游手稿）。
 * - POST /api/books/:bookId/book-creation/steps/:step/edits
 *        记录某步实质修改：{ note? }，自动把下游步骤标脏。
 * - POST /api/books/:bookId/book-creation/steps/:step/confirm
 *        作者把该步定稿确认。
 * - POST /api/books/:bookId/book-creation/steps/:step/mark-aligned
 *        一键「标记已对齐」，清除 stale。
 * - GET  /api/books/:bookId/craft-capsules
 *        规律胶囊库（14 条大纲铁律 + 立书五步 + quiet-chapter 保护），query.stage 过滤。
 * - POST /api/books/:bookId/craft-capsules/quiet-chapter/inspect
 *        反套路保护检查：{ intent, evaluationText }，判定评估是否误伤舒缓章。
 *
 * 书根只走服务端可信解析（resolveBookRoot），bookId 先过 isSafeBookId；
 * 与 pacing-profile / narrative-memory 同层鉴权，挂载在产品 Runtime 的 book 路由守卫之下。
 */
import { Hono } from "hono";
import { getStorageDatabase, isSafeBookId, type StorageDatabase } from "@vivy1024/novelfork-core";

import {
  readBookConfigFile,
  BookConfigUnreadableError,
} from "../engine/book-config/book-config-lock.js";
import {
  BOOK_CREATION_STEP_LABEL,
  BOOK_CREATION_STEP_ORDER,
  bookCreationReminders,
  confirmBookCreationStep,
  isBookCreationStep,
  markBookCreationAligned,
  readBookCreationState,
  recordBookCreationStepEdit,
} from "../engine/book-creation/state.js";
import {
  addContinuityExemption,
  listContinuityExemptions,
  removeContinuityExemption,
} from "../engine/continuity/exemptions.js";
import { previewChapterEditRipple } from "../engine/book-creation/chapter-ripple.js";
import { loadContinuityInput } from "../engine/continuity/loader.js";
import { runContinuityChecks } from "../engine/continuity/run.js";
import type { ContinuityIssueKind } from "../engine/continuity/types.js";
import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import {
  ALL_CRAFT_CAPSULES,
  CAPSULE_STAGE_LABEL,
  capsuleStats,
  detectQuietChapterViolation,
  resolveQuietIntent,
} from "../engine/storycraft-capsules/index.js";

export interface CreateContinuityRouterOptions {
  readonly storage?: StorageDatabase;
  /** 服务端可信的书根解析（必选：书目录读写只走这条路）。 */
  readonly resolveBookRoot: (bookId: string) => string;
}

const CONTINUITY_KINDS: readonly ContinuityIssueKind[] = [
  "dead-return",
  "premature-familiar",
  "bilocation",
  "realm-continuity",
  "item-ownership",
  "relation-contradiction",
  "knowledge-leak",
  "foreshadow-dormant",
  "foreshadow-overdue",
  "completed-unresolved",
  "synonym-slot-conflict",
];

function failure(code: string, explanation: string) {
  return { code, summary: explanation, explanation };
}

function completedFlagOf(bookConfig: Record<string, unknown> | null): boolean {
  if (!bookConfig) return false;
  if (bookConfig.completed === true) return true;
  const status = bookConfig.status;
  return typeof status === "string" && /完结|completed|finished/iu.test(status);
}

export function createContinuityRouter(options: CreateContinuityRouterOptions): Hono {
  const app = new Hono();
  const bookRootOf = (bookId: string) => options.resolveBookRoot(bookId);
  const storageOf = () => {
    try {
      return options.storage ?? getStorageDatabase();
    } catch {
      return undefined;
    }
  };
  const validBookId = (bookId: string): boolean => isSafeBookId(bookId);

  // ─── 11 类连续性检查 ──────────────────────────────────────────────────────
  app.get("/api/books/:bookId/continuity/check", async (c) => {
    const bookId = c.req.param("bookId");
    if (!validBookId(bookId)) return c.json(failure("invalid-book-id", "书籍 ID 不合法，连续性检查没有执行。"), 400);
    const storage = storageOf();
    if (!storage) return c.json(failure("storage-unavailable", "存储不可用，连续性检查没有执行。"), 503);
    const bookRoot = bookRootOf(bookId);
    const bookConfig = await readBookConfigFile(bookRoot).catch(() => null);
    const completedOverride = c.req.query("completed");
    const completed = completedOverride !== undefined
      ? completedOverride === "true" || completedOverride === "1"
      : completedFlagOf(bookConfig);
    const input = await loadContinuityInput(storage, createStoryJingweiEntryRepository(storage), {
      bookId,
      bookRoot,
      completed,
    });
    const exemptions = await listContinuityExemptions(bookRoot);
    const report = runContinuityChecks(input, exemptions);
    return c.json({ ...report, completed });
  });

  // 只读预览：客户端不传书根，正文及章纲均不修改。
  app.post("/api/books/:bookId/continuity/ripple-preview", async (c) => {
    const bookId = c.req.param("bookId");
    if (!validBookId(bookId)) return c.json(failure("invalid-book-id", "书籍 ID 不合法，未检查后续章纲。"), 400);
    const body: unknown = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(failure("invalid-json", "需要提供修改的章号和正文。"), 400);
    }
    const { editedChapter, previousText, updatedText } = body as Record<string, unknown>;
    if (typeof editedChapter !== "number" || !Number.isSafeInteger(editedChapter) || editedChapter < 1
      || typeof updatedText !== "string" || (previousText !== undefined && typeof previousText !== "string")) {
      return c.json(failure("invalid-ripple-input", "章号须为正整数，修改前后的正文须为文本。"), 400);
    }
    try {
      const storage = storageOf();
      const result = await previewChapterEditRipple({
        bookRoot: bookRootOf(bookId), bookId, editedChapter, updatedText,
        ...(previousText !== undefined ? { previousText } : {}),
        ...(storage ? { storage } : {}),
      });
      return c.json(result);
    } catch {
      return c.json(failure("ripple-preview-unavailable", "暂时无法读取正文或章纲，未修改任何内容。"), 422);
    }
  });

  // ─── 单条知情豁免 ─────────────────────────────────────────────────────────
  app.get("/api/books/:bookId/continuity/exemptions", async (c) => {
    const bookId = c.req.param("bookId");
    if (!validBookId(bookId)) return c.json(failure("invalid-book-id", "书籍 ID 不合法。"), 400);
    const exemptions = await listContinuityExemptions(bookRootOf(bookId));
    return c.json({ exemptions, summary: exemptions.length > 0 ? `共 ${exemptions.length} 条已豁免。` : "没有已豁免的告警。" });
  });

  app.post("/api/books/:bookId/continuity/exemptions", async (c) => {
    const bookId = c.req.param("bookId");
    if (!validBookId(bookId)) return c.json(failure("invalid-book-id", "书籍 ID 不合法，豁免没有保存。"), 400);
    let body: Record<string, unknown>;
    try {
      body = await c.req.json() as Record<string, unknown>;
    } catch {
      return c.json(failure("invalid-json", "请求体不是合法 JSON，豁免没有保存。"), 400);
    }
    const fingerprint = typeof body.fingerprint === "string" ? body.fingerprint.trim() : "";
    const kind = typeof body.kind === "string" ? body.kind.trim() : "";
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!fingerprint || fingerprint.length > 120) {
      return c.json(failure("invalid-fingerprint", "豁免需要告警的稳定指纹 fingerprint（不超过 120 字符），前端从告警条目原样回传，不自己拼。"), 400);
    }
    if (!CONTINUITY_KINDS.includes(kind as ContinuityIssueKind)) {
      return c.json(failure("invalid-kind", `kind 必须是 11 类检查类型之一：${CONTINUITY_KINDS.join(" / ")}。`), 400);
    }
    if (!reason) {
      return c.json(failure("reason-required", "豁免必须写明原因（如「假死伏笔，第 80 章揭晓」）——没有理由的豁免等于把告警灯关掉。"), 400);
    }
    try {
      const record = await addContinuityExemption(bookRootOf(bookId), {
        fingerprint,
        kind: kind as ContinuityIssueKind,
        reason,
        ...(typeof body.titleSnapshot === "string" && body.titleSnapshot.trim() ? { titleSnapshot: body.titleSnapshot.trim() } : {}),
      });
      return c.json({ exemption: record, summary: "已豁免这一条；它会在「已豁免列表」里保留，随时可以取消。" });
    } catch (error) {
      return c.json(failure("exemption-failed", error instanceof Error ? error.message : "豁免没有保存。"), 422);
    }
  });

  app.post("/api/books/:bookId/continuity/exemptions/remove", async (c) => {
    const bookId = c.req.param("bookId");
    if (!validBookId(bookId)) return c.json(failure("invalid-book-id", "书籍 ID 不合法。"), 400);
    let body: Record<string, unknown>;
    try {
      body = await c.req.json() as Record<string, unknown>;
    } catch {
      return c.json(failure("invalid-json", "请求体不是合法 JSON。"), 400);
    }
    const fingerprint = typeof body.fingerprint === "string" ? body.fingerprint.trim() : "";
    if (!fingerprint) return c.json(failure("invalid-fingerprint", "需要提供要取消的豁免指纹 fingerprint。"), 400);
    const removed = await removeContinuityExemption(bookRootOf(bookId), fingerprint);
    return c.json({ removed, summary: removed ? "已取消豁免，这一条会重新出现在检查里。" : "这条本来就没有被豁免。" });
  });

  // ─── 立书五步 bookCreationState ───────────────────────────────────────────
  app.get("/api/books/:bookId/book-creation", async (c) => {
    const bookId = c.req.param("bookId");
    if (!validBookId(bookId)) return c.json(failure("invalid-book-id", "书籍 ID 不合法。"), 400);
    try {
      const state = await readBookCreationState(bookRootOf(bookId));
      return c.json({
        state,
        stepOrder: BOOK_CREATION_STEP_ORDER,
        stepLabels: BOOK_CREATION_STEP_LABEL,
        reminders: bookCreationReminders(state),
      });
    } catch (error) {
      if (error instanceof BookConfigUnreadableError) {
        return c.json(failure(error.code, error.message), 422);
      }
      throw error;
    }
  });

  const stepParam = (c: { req: { param: (name: string) => string } }) => c.req.param("step");

  app.post("/api/books/:bookId/book-creation/steps/:step/edits", async (c) => {
    const bookId = c.req.param("bookId");
    if (!validBookId(bookId)) return c.json(failure("invalid-book-id", "书籍 ID 不合法。"), 400);
    const step = stepParam(c);
    if (!isBookCreationStep(step)) {
      return c.json(failure("invalid-step", `step 必须是立书五步之一：${BOOK_CREATION_STEP_ORDER.join(" / ")}。`), 400);
    }
    let body: Record<string, unknown> = {};
    try {
      body = await c.req.json() as Record<string, unknown>;
    } catch {
      // 无 body 也算合法（note 可选）。
    }
    const note = typeof body.note === "string" ? body.note.trim() : undefined;
    try {
      const state = await recordBookCreationStepEdit(bookRootOf(bookId), step, { ...(note ? { note } : {}) });
      return c.json({
        state,
        reminders: bookCreationReminders(state),
        summary: "已记录本次修改；下游相关步骤已标注「待核对」，核对后点「标记已对齐」即可。",
      });
    } catch (error) {
      if (error instanceof BookConfigUnreadableError) return c.json(failure(error.code, error.message), 422);
      throw error;
    }
  });

  app.post("/api/books/:bookId/book-creation/steps/:step/confirm", async (c) => {
    const bookId = c.req.param("bookId");
    if (!validBookId(bookId)) return c.json(failure("invalid-book-id", "书籍 ID 不合法。"), 400);
    const step = stepParam(c);
    if (!isBookCreationStep(step)) {
      return c.json(failure("invalid-step", `step 必须是立书五步之一：${BOOK_CREATION_STEP_ORDER.join(" / ")}。`), 400);
    }
    const state = await confirmBookCreationStep(bookRootOf(bookId), step);
    return c.json({ state, reminders: bookCreationReminders(state), summary: `「${BOOK_CREATION_STEP_LABEL[step]}」已确认定稿。` });
  });

  app.post("/api/books/:bookId/book-creation/steps/:step/mark-aligned", async (c) => {
    const bookId = c.req.param("bookId");
    if (!validBookId(bookId)) return c.json(failure("invalid-book-id", "书籍 ID 不合法。"), 400);
    const step = stepParam(c);
    if (!isBookCreationStep(step)) {
      return c.json(failure("invalid-step", `step 必须是立书五步之一：${BOOK_CREATION_STEP_ORDER.join(" / ")}。`), 400);
    }
    const state = await markBookCreationAligned(bookRootOf(bookId), step);
    return c.json({ state, reminders: bookCreationReminders(state), summary: "已标记对齐，这条提醒不会再出现。" });
  });

  // ─── 规律胶囊库 ───────────────────────────────────────────────────────────
  app.get("/api/books/:bookId/craft-capsules", (c) => {
    const bookId = c.req.param("bookId");
    if (!validBookId(bookId)) return c.json(failure("invalid-book-id", "书籍 ID 不合法。"), 400);
    const stage = c.req.query("stage");
    const capsules = stage ? ALL_CRAFT_CAPSULES.filter((capsule) => capsule.stage === stage) : ALL_CRAFT_CAPSULES;
    return c.json({
      capsules,
      stageLabels: CAPSULE_STAGE_LABEL,
      stats: capsuleStats(),
      summary: "规律胶囊是手写固定的跨题材要求，运行时绝不重新蒸馏；默认只露标题行，展开看为什么和自查三问。",
    });
  });

  app.post("/api/books/:bookId/craft-capsules/quiet-chapter/inspect", async (c) => {
    const bookId = c.req.param("bookId");
    if (!validBookId(bookId)) return c.json(failure("invalid-book-id", "书籍 ID 不合法。"), 400);
    let body: Record<string, unknown>;
    try {
      body = await c.req.json() as Record<string, unknown>;
    } catch {
      return c.json(failure("invalid-json", "请求体不是合法 JSON。"), 400);
    }
    const intent = typeof body.intent === "string" ? body.intent : "";
    const evaluationText = typeof body.evaluationText === "string" ? body.evaluationText : "";
    const violation = detectQuietChapterViolation(intent, evaluationText);
    return c.json({
      quiet: resolveQuietIntent(intent) !== null,
      violation: violation ?? null,
      summary: violation
        ? violation.reason
        : resolveQuietIntent(intent)
          ? "本章是舒缓章，这份评估没有套用冲突章的硬尺子。"
          : "本章不是舒缓章，按常规冲突章标准评估。",
    });
  });

  return app;
}
