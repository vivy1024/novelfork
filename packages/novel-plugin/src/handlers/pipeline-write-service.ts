/**
 * Pipeline Write Service (v2) — 精简管线：SceneSpec → Writer → AuditRevise
 *
 * 与旧 executePipelineGenerate 的区别：
 * - 不再内部调用 Planner/Composer（由外部 scene.spec 工具完成）
 * - 接受结构化 SceneSpec 作为输入
 * - Auditor+Reviser 合并为一步
 * - 从 5 次 LLM 调用降到 2 次（Writer + AuditRevise）
 */

import type { Logger, ContextPackage } from "@vivy1024/novelfork-core";
import { StateManager, buildLengthSpec, countChapterLength, loadRuntimeStateSnapshot, findKnowledgeViolations, findTimelineConflicts } from "@vivy1024/novelfork-core";
import type { BookConfig } from "@vivy1024/novelfork-core";
import type { RuntimeLoadedSkill } from "@vivy1024/novelfork-core/plugins";
import type { AuditResult } from "../engine/agents/continuity.js";
import { evaluateGate, selectFactContinuityIssues } from "../engine/agents/severity-gate.js";
import { createWritingResourceService } from "../engine/writing-resource/service.js";
import { withChapterIndexLock } from "../engine/writing-resource/chapter-index-lock.js";
import { verifyWriteRecall } from "./recall-token.js";
import { buildWriteChapterRecall } from "./write-recall.js";
import { resolveChapterVolumeDirectory } from "./outline-volume.js";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type { SceneSpec } from "./scene-spec-handler.js";
import { renderBeatBudget, checkBeatBudget } from "./beat-budget.js";
import {
  handleChapterAuditV2,
  loadChapterCanonEntries,
  mapContinuityFindingsToViolations,
  type AuditCanonEntry,
  type AuditContinuityFindingInput,
} from "./chapter-audit-v2.js";
import {
  runConsistencyCheck,
  SETTLEMENT_DEPENDENT_DETECTORS,
  type ConsistencyDetectorGroup,
} from "../engine/narrative-memory/consistency-detect.js";
import { handleWritingSkillsCheckCompliance } from "./writing-skill-handlers.js";
import type { WritingSkillAcknowledgement } from "./writing-skill-acknowledgement.js";
import { PIPELINE_RECALL_TAGS, wrapRecallData } from "../engine/narrative-memory/diagnostics.js";
import { findHardOverflowWarning, hardOverflowExplanation } from "../engine/narrative-memory/overflow-guard.js";
import { preserveLatestWritingInjection } from "../engine/narrative-memory/writing-injection-preserve.js";
import { loadNarrativeMemoryConfig } from "../engine/narrative-memory/config.js";
import { saveChapterAiDraft } from "../engine/writing-layers/style-vault.js";
import { digestProse, type ProseDigest } from "../engine/writing-resource/prose-digest.js";
import { runtimeDeltaToNarrativeEvents } from "../engine/narrative-memory/runtime-delta-events.js";
import type { NarrativeContextPackage, NarrativeEvent, NarrativeRetrievalDiagnostics } from "../engine/narrative-memory/types.js";
import { persistChapterAuditLog } from "../engine/tools/health/audit-log-persist.js";
import { replaceChapterScenes, sceneFromSpec } from "../engine/narrative-memory/scene-store.js";
import { describeDueForeshadow, loadDueForeshadows } from "../engine/narrative-memory/foreshadow-due.js";
import type { PacingProfile } from "../engine/pacing-profile/types.js";
import { loadForeshadowStates } from "../engine/narrative-taxonomy/foreshadow-states.js";
import { readCurrentFocusDocFromStorage } from "../engine/jingwei/current-focus.js";
import { ensureLayerAuthorityMigrated } from "../engine/writing-layers/layer-authority.js";
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import type { ChapterSettlementResult } from "../engine/narrative-memory/settlement-risk-gate.js";
import type { ChapterEventExtractorInput } from "../engine/narrative-memory/chapter-event-extractor.js";
import type { StyleSnippet } from "../engine/narrative-memory/channels/style-channel.js";
import type { ParsedWritingSkill } from "../engine/writing-skills/types.js";
import { formatAuthorExplanation, isAuthorFacingDetail } from "./diagnostic-explanation.js";
import { isBookJsonUnreadable } from "./book-config-readable.js";
import { checkHighRiskPendingBeforeWrite } from "./high-risk-pending-gate.js";
import { runBookRegisterGuardrail, type RegisterGuardrailReport } from "../engine/compliance/register-guardrail.js";
import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import { loadStylePreset } from "../engine/writing-layers/style-preset-store.js";
import { loadMechanismCards } from "../engine/writing-layers/mechanism-cards.js";

export interface PipelineCanvasArtifact {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly summary?: string;
  readonly resourceRef?: {
    readonly kind: string;
    readonly id: string;
    readonly bookId?: string;
    readonly title?: string;
    readonly chapterNumber?: number;
    readonly path?: string;
  };
  readonly payloadRef?: string;
  readonly renderer?: string;
  readonly openInCanvas?: boolean;
  readonly createdAt?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface PipelineWriteInput {
  readonly bookId: string;
  readonly sceneSpec: SceneSpec;
  /** 当前 Runtime Agent 已完成的章节正文；pipeline.write 不再负责生成正文。 */
  readonly content: string;
  readonly narrativeContext?: NarrativeContextPackage;
  readonly jingweiContext?: string;
  readonly previousChapterTail?: string;
  readonly autoRevise?: boolean;
  // T-13（D1）：已删除 continueWithHighRiskPending——模型自己传继续参数等于自我放行。
  // 2026-12 起残留高风险待确认事件只作软提醒、不停写；只有存储读不出来时 fail-closed（见 high-risk-pending-gate.ts）。
  /** 对抗式审查：3 视角独立审查 + 交叉合成（默认 false，回退单 agent） */
  readonly adversarialAudit?: boolean;
  /** 多轮自愈：审查→修订最多 N 轮（默认 1） */
  readonly maxReviseRounds?: number;
  /** 仅测试/迁移：跳过 empty-recent-progress 写前硬门 */
  readonly skipContextGate?: boolean;
  /**
   * 若仍有 critical 事实/连续性类 issue 未清，则拒绝保存正式章。
   * 默认 false：只标 needsHumanReview。
   */
  readonly requireFactCheckPass?: boolean;
  /**
   * 普通审修轮结束后，若仍有 critical 事实/连续性问题，触发一次事实专项 spot-fix + 复审。
   * 独立于 maxReviseRounds，默认 false。
   */
  readonly factCheckAutoRevise?: boolean;
  /** 兼容旧客户端；不再要求提交原文引用，也不参与任何门禁。 */
  readonly acknowledgedSkills?: readonly WritingSkillAcknowledgement[];
  /**
   * 当前 Runtime narrator 已成功读取的 Skill 证据（Runtime 实测的强证据）。
   * 仅用于出口合规检查里的依赖加载完整性提醒，不作为写章前的阻断条件。
   */
  readonly loadedSkills?: readonly RuntimeLoadedSkill[];
  /** 已有章节的内容指纹；提供时仅在指纹仍匹配时允许覆盖。缺省保持旧调用方兼容。 */
  readonly expectedHash?: string;
  /** 已有章节版本号；提供时仅在版本仍匹配时允许覆盖。 */
  readonly expectedVersion?: number;
  /** 更明确的兼容别名；与 expectedHash/expectedVersion 二选一即可。 */
  readonly expectedChapterHash?: string;
  readonly expectedChapterVersion?: number;
  }

export interface PipelineAuditIssueCategories {
  readonly critical: number;
  readonly warning: number;
  readonly info: number;
  readonly byType: Readonly<Record<string, number>>;
}

export interface PipelineWriteOutput {
  readonly ok: true;
  readonly bookId: string;
  /**
   * 落盘正文的摘要（sha256 / 字节 / 字数 / 首尾摘录）。不回显整章正文：结果会被存进会话库，
   * 回显就多一份全文副本；需要全文时按 path 或章号读章节文件。
   */
  readonly prose: ProseDigest;
  /** 章节文件在书目录下的相对路径（chapters/…）；取不到时缺省。 */
  readonly path?: string;
  readonly title: string;
  readonly wordCount: number;
  readonly chapterNumber: number;
  readonly auditResult: AuditResult;
  readonly auditIssueCategories: PipelineAuditIssueCategories;
  readonly revised: boolean;
  readonly chapterId: string;
  readonly artifact: PipelineCanvasArtifact;
  /** 长度归一化过程的诊断警告；hard 区间最终越界会直接拒绝保存。 */
  readonly lengthWarning?: string;
  /** 多轮自愈达上限仍有 critical → 需人工复核（Human Review Gate） */
  readonly needsHumanReview?: boolean;
  /** 实际执行的修订轮数 */
  readonly reviseRounds?: number;
  /** 正式章节确认后的 Narrative Memory 自动结算摘要 */
  readonly narrativeSettlement?: ChapterSettlementResult;
  /** 轻量投稿风险提示：只提供本地线索与人工复核建议，不阻断保存。 */
  readonly publishHint?: {
    readonly status: "ready" | "has-warnings" | "needs-review" | "skipped";
    readonly warnings: readonly string[];
    readonly platform?: string;
  };
  /** 是否执行过事实专项修订 */
  readonly factCheckRevised?: boolean;
  /** 事实专项修订轮数（0 或 1） */
  readonly factCheckRound?: number;
  /** 章后结算这一步工具调用的发起结果（工具名、是否成功、是否走了宿主工具调用路径）。 */
  readonly settlementDispatch?: PipelineSettlementDispatch;
  /**
   * 章后状态结算失败原因。正文已保存，但叙事记忆未更新；
   * 让叙述者再结算这一章即可（正文已在库，重试不丢稿）。
   */
  readonly settlementError?: string;
  /**
   * 本章实际注入的上下文来源。
   *
   * 直接来自 buildPipelineContextPackage 的 selectedContext：只回传来源、入选理由与
   * 字符数，不回传正文摘录本身（摘录已经进过 prompt，再回传一遍会撑爆结果体积）。
   * 作者据此能核对「这一章到底读了什么」，而不是只看到一个黑箱结果。
   */
  readonly contextSources?: readonly {
    readonly source: string;
    readonly reason: string;
    readonly chars: number;
  }[];
  /**
   * 本次管线真实走过的阶段。
   *
   * 每一项都由函数内已经算出的真实状态推导（预检是否跳过、审计计数、门禁计数、
   * 发布检查状态、结算派发结果等），不是一条硬编码的理想流程。
   */
  readonly pipelineStages?: readonly {
    readonly stage: string;
    readonly status: "ok" | "skipped" | "warning" | "failed";
    readonly detail?: string;
  }[];
}

export interface PipelineWriteError {
  readonly ok: false;
  /**
   * `skills-not-acknowledged` 已从失败码移除：入口不再因「未提交技能引用」拒绝写章。
   * Writing Skills 的硬门只在出口按成品判定（`writing-skill-compliance-failed`）。
   */
  readonly code:
    | "book-not-found"
    | "book-config-unreadable"
    | "spec-invalid"
    | "beat-budget-invalid"
    | "generation-failed"
    | "timeout"
    | "high-risk-pending"
    | "length-out-of-range"
    | "writing-skill-compliance-failed"
    | "context-not-ready"
    | "preflight-execution-failed"
    | "skill-verification-failed"
    | "fact-check-failed"
    | "volume-range-violation"
    | "chapter-conflict"
    | "memory-budget-overflow"
    | "recall-required"
    | "source-term-leak"
    | "book-locked";
  readonly error: string;
  readonly summary?: string;
  readonly explanation?: string;
}

/**
 * 本章连续性检测（只查本章；已剔除作者「忽略此条」的项）→ 审计输入。
 * detectors 决定跑哪几组：结算前只跑未披露越界，结算后补跑空间 / 数值 / 故事时间。
 */
export async function collectContinuityFindings(
  storage: StorageDatabase,
  input: {
    readonly bookId: string;
    readonly chapterNumber: number;
    readonly bookRoot: string;
    readonly content: string;
    readonly detectors: readonly ConsistencyDetectorGroup[];
  },
): Promise<AuditContinuityFindingInput[]> {
  const consistency = await runConsistencyCheck(storage, {
    bookId: input.bookId,
    asOfChapter: input.chapterNumber,
    sceneChapters: [input.chapterNumber],
    bookRoot: input.bookRoot,
    detectors: input.detectors,
    loadChapterText: (ch) => (ch === input.chapterNumber ? input.content : undefined),
  });
  return consistency.findings
    .filter((f) => f.kind.startsWith("spatial-") || f.kind.startsWith("numeric-") || f.kind === "disclosure-leak" || f.kind.includes("time"))
    .map((f) => ({
      kind: f.kind,
      severity: f.severity,
      explanation: f.explanation,
      ...(f.evidenceComplete !== undefined ? { evidenceComplete: f.evidenceComplete } : {}),
      ...(f.sceneLocation ? { location: f.sceneLocation } : {}),
    }));
}

export function summarizeAuditIssueCategories(issues: readonly { severity?: string; type?: string; category?: string; ruleId?: string }[]): PipelineAuditIssueCategories {
  const byType: Record<string, number> = {};
  let critical = 0;
  let warning = 0;
  let info = 0;
  for (const issue of issues) {
    const severity = String(issue.severity ?? "info").toLowerCase();
    if (severity === "critical" || severity === "error" || severity === "s1") critical += 1;
    else if (severity === "warning" || severity === "s2") warning += 1;
    else info += 1;
    const type = String(issue.type ?? issue.category ?? issue.ruleId ?? "unknown");
    byType[type] = (byType[type] ?? 0) + 1;
  }
  return { critical, warning, info, byType };
}

export type PipelineWriteResult = PipelineWriteOutput | PipelineWriteError;

export interface PipelineWriteOptions {
  /** Project root used for state and storage resolution. */
  readonly root: string;
  /** Trusted bound book root; required for external workspace bindings. */
  readonly bookRoot?: string;
  /**
   * 叙述者会话 id（宿主可信传入）。保存前按「会话 + 书 + 章」查 write.preflight 记下的写前召回记录；
   * 放在 options 而不是 input，模型无法伪造。
   */
  readonly sessionId?: string;
  readonly onStream?: (chunk: string) => void;
  readonly logger?: Logger;
  /** LLM 章后事件抽取器；由 Runtime host 的 generateText 能力构造，缺省时回退规则兜底。 */
  readonly llmExtractor?: ChapterEventExtractorInput["llmExtractor"];
  /**
   * 角色内核重算的文本生成能力；与 llmExtractor 同源（Runtime host generateText）。
   * 缺省时若 config.characterKernel.enabled，结算 warnings 会提示内核未重算。
   */
  readonly kernelGenerateText?: (request: {
    messages: ReadonlyArray<{ role: "system" | "user" | "assistant"; content: string }>;
    temperature?: number;
    maxTokens?: number;
  }) => Promise<{ text: string }>;
  /** 结算派发（工具调用路径）携带的同一能力，透传给 memory.settle_chapter。 */
  readonly dispatchKernelGenerateText?: (request: {
    messages: ReadonlyArray<{ role: "system" | "user" | "assistant"; content: string }>;
    temperature?: number;
    maxTokens?: number;
  }) => Promise<{ text: string }>;
  /**
   * 由宿主注入的工具调用发起器：管线用它把章后结算作为一次**显式工具调用**发出，
   * 从而在叙述者面板可见、可重试。缺省时退化为直接调用同一 handler（结算仍然发生，
   * 只是不产生独立的面板记录），保证 CLI / 测试等无宿主环境下写章闭环不断。
   */
  readonly dispatchToolCall?: PipelineToolCallDispatcher;
}

/** 章后结算这一步工具调用的结果，供 Agent 与作者判断是否需要重试。 */
export interface PipelineSettlementDispatch {
  readonly toolName: string;
  /** 该次结算工具调用是否成功。 */
  readonly ok: boolean;
  /** 结算是否作为独立工具调用发出（宿主可见），还是回退为进程内直接调用。 */
  readonly dispatched: "tool-call" | "inline-fallback";
  readonly summary: string;
  readonly error?: string;
  readonly settlement?: ChapterSettlementResult;
}

/**
 * 宿主提供的工具调用发起能力。返回值沿用领域工具的 { ok, summary, data } 形态。
 * 它只被用来发起产品自己注册的领域工具，不构成第二套 Agent 循环。
 */
export type PipelineToolCallDispatcher = (call: {
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
}) => Promise<{
  readonly ok: boolean;
  readonly summary?: string;
  readonly error?: string;
  readonly data?: unknown;
}>;

function composeAuthorSettlementError(dispatch: PipelineSettlementDispatch): string {
  const explanation = dispatch.settlement?.explanation;
  const lines = [
    explanation
      ? formatAuthorExplanation(explanation)
      : (isAuthorFacingDetail(dispatch.summary) ? dispatch.summary : undefined),
    "正文已经保存，不会丢稿。叙事记忆（谁在哪、伏笔状态）还没跟上这一章。",
    "建议：让叙述者再结算这一章；如果前后几章也空着，就按范围补结算。",
  ].filter((line): line is string => Boolean(line));
  return [...new Set(lines)].join("\n");
}

/** 从工具调用返回的 data 里取回结算摘要；宿主可能已把它 JSON 序列化过一轮。 */
function readSettlementFromToolData(data: unknown): ChapterSettlementResult | undefined {
  if (!data || typeof data !== "object") return undefined;
  const settlement = (data as { settlement?: unknown }).settlement;
  if (!settlement || typeof settlement !== "object") return undefined;
  const candidate = settlement as ChapterSettlementResult;
  return typeof candidate.status === "string" && typeof candidate.chapterNumber === "number"
    ? candidate
    : undefined;
}

/**
 * 正文落盘后发起章后结算。
 *
 * 结算被表达为一次 memory.settle_chapter 工具调用：
 * - 有宿主 dispatcher 时走真正的工具调用路径，面板可见、失败可被 agent 重试；
 * - 无宿主（CLI / 测试）时退化为进程内直接调用同一个 handler，行为一致，只是没有面板记录。
 *
 * 两条路径都不接受调用方传入正文：结算只读已落盘正文，因此「保存先于结算」是硬约束。
 * 结算失败一律不影响已保存的正文，只把失败如实报告出去。
 */
async function dispatchChapterSettlement(input: {
  readonly bookId: string;
  readonly bookRoot: string;
  readonly chapterNumber: number;
  readonly title: string;
  readonly storage: unknown;
  readonly llmExtractor?: ChapterEventExtractorInput["llmExtractor"];
  readonly kernelGenerateText?: PipelineWriteOptions["kernelGenerateText"];
  readonly dispatchToolCall?: PipelineToolCallDispatcher;
  readonly logger?: Logger;
}): Promise<PipelineSettlementDispatch> {
  const { SETTLE_CHAPTER_TOOL_NAME } = await import("./memory-settle-chapter.js");
  // 模型不可见字段（bookId/bookRoot）由可信绑定注入，这里只传领域参数。
  const toolInput = { chapterNumber: input.chapterNumber, title: input.title };

  if (input.dispatchToolCall) {
    try {
      const result = await input.dispatchToolCall({ toolName: SETTLE_CHAPTER_TOOL_NAME, input: toolInput });
      const settlement = readSettlementFromToolData(result.data);
      if (!result.ok) {
        input.logger?.warn(`[pipeline.write] ${SETTLE_CHAPTER_TOOL_NAME} failed: ${result.error ?? result.summary ?? "unknown"}`);
      }
      return {
        toolName: SETTLE_CHAPTER_TOOL_NAME,
        ok: result.ok,
        dispatched: "tool-call",
        summary: result.summary ?? (result.ok ? "章后结算完成。" : "章后结算失败。"),
        ...(result.error ? { error: result.error } : {}),
        ...(settlement ? { settlement } : {}),
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      input.logger?.warn(`[pipeline.write] ${SETTLE_CHAPTER_TOOL_NAME} dispatch threw: ${detail}`);
      return {
        toolName: SETTLE_CHAPTER_TOOL_NAME,
        ok: false,
        dispatched: "tool-call",
        summary: "章后记忆没写上：结算这一步没跑完。",
        error: detail,
      };
    }
  }

  try {
    const { handleMemorySettleChapter } = await import("./memory-settle-chapter.js");
    const result = await handleMemorySettleChapter({
      bookId: input.bookId,
      bookRoot: input.bookRoot,
      chapterNumber: input.chapterNumber,
      title: input.title,
      storage: input.storage as never,
      ...(input.llmExtractor ? { llmExtractor: input.llmExtractor } : {}),
      ...(input.kernelGenerateText ? { kernelGenerateText: input.kernelGenerateText } : {}),
    });
    if (!result.ok) {
      input.logger?.warn(`[pipeline.write] ${SETTLE_CHAPTER_TOOL_NAME} (inline) failed: ${result.error ?? result.summary}`);
    }
    return {
      toolName: SETTLE_CHAPTER_TOOL_NAME,
      ok: result.ok,
      dispatched: "inline-fallback",
      summary: result.summary,
      ...(result.error ? { error: result.error } : {}),
      ...(result.settlement ? { settlement: result.settlement } : {}),
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    input.logger?.warn(`[pipeline.write] ${SETTLE_CHAPTER_TOOL_NAME} (inline) threw: ${detail}`);
    return {
      toolName: SETTLE_CHAPTER_TOOL_NAME,
      ok: false,
      dispatched: "inline-fallback",
      summary: "章后结算未能完成。",
      error: detail,
    };
  }
}

/**
 * 可信绑定下，这本书的目录只由 bookRoot 决定（外部工作区不在 <root>/books 下）。
 * root 仅用于 StateManager 需要项目级路径的少数场景。
 */
function createPipelineState(options: PipelineWriteOptions, bookId: string): StateManager {
  return new StateManager(options.root, options.bookRoot
    ? {
        resolveBookDir: (requestedBookId) => {
          if (requestedBookId !== bookId) {
            throw new Error("The requested book does not match the trusted pipeline binding.");
          }
          return options.bookRoot!;
        },
      }
    : undefined);
}

type WritingSkillComplianceWarning = Readonly<{
  skillId: string;
  skillName: string;
  checkId: string;
  rule: string;
  violation: string;
  severity: "warning" | "error";
  explanation: string;
}>;

function readWritingSkillViolations(data: unknown): WritingSkillComplianceWarning[] {
  if (!data || typeof data !== "object" || !Array.isArray((data as { violations?: unknown }).violations)) return [];
  return (data as { violations: unknown[] }).violations.filter((item): item is WritingSkillComplianceWarning => (
    Boolean(item)
    && typeof item === "object"
    && ((item as { severity?: unknown }).severity === "warning" || (item as { severity?: unknown }).severity === "error")
    && typeof (item as { skillId?: unknown }).skillId === "string"
    && typeof (item as { skillName?: unknown }).skillName === "string"
    && typeof (item as { rule?: unknown }).rule === "string"
    && typeof (item as { violation?: unknown }).violation === "string"
  ));
}

function nonEmpty(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

async function createPipelineResourceService(bookId: string, bookDir: string) {
  const { getStorageDatabase } = await import("@vivy1024/novelfork-core");
  const storage = getStorageDatabase();
  return createWritingResourceService({
    storage,
    resolveBookDir: (requestedBookId: string) => {
      if (requestedBookId !== bookId) throw new Error("Writing resource book binding mismatch");
      return bookDir;
    },
    resolveChapterVolumeDirectory: (requestedBookId, requestedChapterNumber) => resolveChapterVolumeDirectory(
      storage,
      requestedBookId,
      requestedChapterNumber,
    ),
  });
}

/**
 * 正式稿指纹：正文 sha256 + 标题 + 版本号。
 * 文件权威源的 version 恒为 1，不能单靠它判断改没改，所以以正文 hash 为主，标题、版本同时参与。
 * 没有正式稿时返回 null（「原本没有这一章」本身也是基线）。
 */
type ChapterFingerprint = { readonly hash: string; readonly title: string; readonly version: number } | null;

function chapterFingerprint(chapter: { readonly content: string; readonly title: string; readonly version: number } | null): ChapterFingerprint {
  if (!chapter) return null;
  return {
    hash: createHash("sha256").update(chapter.content, "utf8").digest("hex"),
    title: chapter.title,
    version: chapter.version,
  };
}

function sameChapterFingerprint(left: ChapterFingerprint, right: ChapterFingerprint): boolean {
  if (!left || !right) return left === right;
  return left.hash === right.hash && left.title === right.title && left.version === right.version;
}

/**
 * - stale：正式稿已不是开头读到的那一版（被保存过 / 调用方的 expected 已过期）；
 * - missing：开头有正式稿，现在没了（被删）；
 * - appeared：开头还没有这一章，生成期间有人新建了同号章。
 */
type ChapterConflictKind = "stale" | "missing" | "appeared";

function chapterConflictError(chapterNumber: number, kind: ChapterConflictKind): PipelineWriteError {
  const reason = kind === "missing"
    ? "你要覆盖的这一章已经不在正式稿里（可能被删或尚未保存成功）。"
    : kind === "appeared"
      ? "写这一章的过程中，同号章已经被另一处新建并保存了。"
      : "这一章的正式稿在本次生成开始后又被改过，当前提交基于的是旧稿。";
  const what = kind === "missing"
    ? `第${chapterNumber}章当前没有正式稿可覆盖。`
    : kind === "appeared"
      ? `第${chapterNumber}章开始写时还没有正式稿，保存前发现已经有了一份。`
      : `第${chapterNumber}章的正式稿已不是本次生成开始时读到的那一版。`;
  return {
    ok: false,
    code: "chapter-conflict",
    error: `第${chapterNumber}章没有保存。${reason}重新打开这一章看最新正文，确认后再提交。`,
    summary: "章节已被更新，未覆盖保存。",
    explanation: [
      `发生了什么：${what}`,
      "为什么要看：直接覆盖会丢掉作者或别处刚改的句子，或把已删除的章节写回去。",
      "建议怎么做：重新读取这一章，核对最新正文后再决定是否重写；作者正在写作台编辑时先等作者保存。",
    ].join("\n"),
  };
}

/**
 * Writing Skills 正文不由管线注入上下文：启用即物化到作品 `.novelfork/skills/`，
 * 由 Runtime 的 Skill 机制交给正在调用工具的 agent 自主选择读取。
 *
 * 管线只传结构化的「硬性约束摘要」（scene.spec 已把它并入 sceneSpec.constraints），
 * 摘要与出口 `skills.check_compliance` 读同一份 checks，保证不出现
 * 「按摘要写却被出口拦」的分叉。
 */

/** 截断控制文档到合理预算（~800 字），避免长视野文档占用过多上下文 */
function truncateDoc(text: string, maxChars = 800): string {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return "";
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(0, maxChars).trimEnd() + "…";
}

type BuildPipelineContextPackageInput = Readonly<{
  chapterNumber: number;
  sceneSpec: SceneSpec;
  authorIntentDoc?: string;
  volumeFocusDoc?: string;
  currentFocusDoc?: string;
  narrativeContext?: NarrativeContextPackage;
  jingweiContext?: string;
  previousChapterTail?: string;
  /** T2 到期窗口伏笔（已由 collectDueHooks 筛选排序），激活 runtime/hook_debt 死管道。 */
  dueHooks?: ReadonlyArray<{ title: string; excerpt: string; dueChapter: number; armed?: boolean }>;
}>;

const NARRATIVE_SECTION_REASONS: Record<keyof NarrativeContextPackage["sections"], string> = {
  hard: "硬规则与场景约束，写的时候不能直接丢掉。",
  state: "当前角色、地点、组织和正在发生的事。",
  timeline: "最近几章与时间线，用来接上前情。",
    hooks: "还没收回的伏笔；已触发未兑现的必须本章推进。",
  facts: "已经记下的叙事事实。",
  style: "文风指南，以及按本章场景类型选出的已确认范文（只学写法）。",
  semantic: "按语义召回的相关记忆。",
  "character-kernel": "出场角色此刻的动机、情绪和矛盾。",
  "recent-summary": "最近几章的剧情摘要，用来保持前情连续。",
  knowledge: "出场角色此刻知道什么、不知道什么（知情边界），防止知识越界。",
  "prose-evidence": "从较早章节正文里找到的相关原文段落，用来核对旧细节（物件、誓言、伤痕等）。",
};

/**
 * 把召回原文（伏笔摘录、旧经纬文本、前章末尾）声明为数据区。标签只能取 PIPELINE_RECALL_TAGS 里登记的名字，
 * 内容经 wrapRecallData 统一中和定界标签（T-05c），原文里写 `</prev_chapter_tail>` 之类也逃不出数据区。
 */
function declareAsRecallData(tag: (typeof PIPELINE_RECALL_TAGS)[number], excerpt: string): string {
  return wrapRecallData(tag, excerpt);
}

function narrativeSectionContext(narrativeContext?: NarrativeContextPackage): ContextPackage["selectedContext"] {
  if (!narrativeContext) return [];
  return (Object.entries(narrativeContext.sections) as [keyof NarrativeContextPackage["sections"], string][])
    .filter(([, excerpt]) => excerpt.trim().length > 0)
    .map(([section, excerpt]) => ({ source: `narrative-memory/${section}`, reason: NARRATIVE_SECTION_REASONS[section], excerpt }));
}

/**
 * 到期伏笔取数：与 write.preflight「本章到期伏笔」同一口径（foreshadow-due：预定回收区间 targetRange /
 * 旧 targetChapter 覆盖、已过或临近本章，且未回收）；已触发未兑现的伏笔排在最前（枪已上膛）。
 * 字典式失败容错：查不到返回空。提前量与条数按本书节奏档案（缺省规则默认）。
 */
function collectDueHooks(
  storage: StorageDatabase,
  bookId: string,
  currentChapter: number,
  profile?: PacingProfile,
): Array<{ title: string; excerpt: string; dueChapter: number; armed?: boolean }> {
  try {
    const due = loadDueForeshadows(storage, bookId, currentChapter, profile ? { profile } : {}).map((hook) => ({
      title: hook.title,
      excerpt: describeDueForeshadow(hook),
      dueChapter: hook.range.to,
    }));
    // 已触发未兑现：阶段由经纬伏笔条目 + 关联的已应用 hook 事件派生（见 foreshadow-states）
    const triggered = loadForeshadowStates(storage, bookId, { beforeChapter: currentChapter })
      .filter((state) => state.phase === "triggered")
      .map((state) => ({
        title: state.label,
        excerpt: state.triggerCondition || state.evidenceText || "触发条件已满足，尚未兑现",
        dueChapter: state.triggerChapter ?? currentChapter,
        armed: true,
      }));
    const seen = new Set(triggered.map((hook) => hook.title));
    return [...triggered, ...due.filter((hook) => !seen.has(hook.title))];
  } catch {
    return [];
  }
}

export function buildPipelineContextPackage(input: BuildPipelineContextPackageInput): ContextPackage {
  return {
    chapter: input.chapterNumber,
    selectedContext: [
      ...(input.authorIntentDoc ? [{ source: "story/author_intent.md", reason: "全书长视野创作意图（最高锚点，避免长篇跑偏主题）", excerpt: input.authorIntentDoc }] : []),
      // 卷目标这一层此前是空的：卷纲只进 preflight 结果与 UI 标签，从不进生成上下文，
      // 于是章节内容与本卷主线脱节。锚点顺序必须是 全书 → 本卷 → 近 1-3 章 → 本章。
      ...(input.volumeFocusDoc ? [{ source: "outline/volume", reason: "本卷目标与章号区间（本章必须服务于本卷主线，不得提前收束或越卷取材）", excerpt: input.volumeFocusDoc }] : []),
      ...(input.currentFocusDoc ? [{ source: "jingwei:current-focus", reason: "创作罗盘：本章目标 / 必须守住 / 必须避开（近 1-3 章焦点）", excerpt: input.currentFocusDoc }] : []),
      { source: "scene.spec", reason: "本章结构化写作蓝图", excerpt: JSON.stringify(input.sceneSpec) },
      // 预算单独给一段可读文本：JSON 里的数字模型容易忽略，
      // 显式列出「哪一拍该展开、哪一拍带过」才能真正约束章内节奏。
      ...(input.sceneSpec.beatBudget && input.sceneSpec.beatBudget.length > 0
        ? [{
            source: "scene.spec/beatBudget",
            reason: "章内节奏预算：密点必须展开到指定字数，疏点必须带过，不要平均用力",
            excerpt: renderBeatBudget(input.sceneSpec.beatBudget),
          }]
        : []),
      ...narrativeSectionContext(input.narrativeContext),
      ...(input.dueHooks && input.dueHooks.length > 0
        ? input.dueHooks.map((hook) => ({
            source: `runtime/hook_debt#${hook.title}`,
            reason: hook.armed
              ? "已触发未兑现的伏笔（枪已上膛，本章必须推进或兑现）"
              : "本章到期伏笔（预定回收区间已到本章附近，强制关注）",
            excerpt: declareAsRecallData("hook_debt", hook.armed
              ? `[已触发] ${hook.title} — ${hook.excerpt}`
              : `[本章到期] ${hook.title} — ${hook.excerpt}`),
          }))
        : []),
      ...(input.jingweiContext ? [{ source: "jingwei", reason: "补充经纬上下文：人物、设定、伏笔与前情", excerpt: declareAsRecallData("jingwei_context", input.jingweiContext) }] : []),
      ...(input.previousChapterTail ? [{ source: "prev_chapter_tail", reason: "前章末尾，保持开篇连贯", excerpt: declareAsRecallData("prev_chapter_tail", input.previousChapterTail) }] : []),
    ],
  };
}

export function buildPipelineChapterResultMetadata(input: { readonly narrativeContext?: NarrativeContextPackage }): NarrativeRetrievalDiagnostics | undefined {
  return input.narrativeContext?.diagnostics;
}

async function executePipelineWriteUnlocked(
  input: PipelineWriteInput,
  options: PipelineWriteOptions,
): Promise<PipelineWriteResult> {
  // 产品口径：章后结算默认自动；残留的高风险待确认事件只作软提醒、不阻断写章，
  // 唯一硬阻断是读不出叙事记忆存储时的 fail-closed（见 high-risk-pending-gate.ts 与下方门禁分流）。
  const {
    bookId,
    sceneSpec,
    jingweiContext,
    previousChapterTail,
    adversarialAudit = false,
    skipContextGate = false,
    requireFactCheckPass = false,
    factCheckAutoRevise = false,
  } = input;
  let narrativeContext = input.narrativeContext;
  const { root, logger } = options;

  // Validate scene spec (H4)
  if (!sceneSpec.scenes || sceneSpec.scenes.length === 0) {
    return { ok: false, code: "spec-invalid", error: "Scene spec must have at least one scene." };
  }
  for (const scene of sceneSpec.scenes) {
    if (!scene.characters?.length || !scene.location || !scene.conflict || !scene.outcome) {
      return { ok: false, code: "spec-invalid", error: "Each scene must have characters, location, conflict, and outcome." };
    }
  }

  try {
    // 1. Load book config
    const state = createPipelineState(options, bookId);
    let book: BookConfig;
    try {
      book = await state.loadBookConfig(bookId);
    } catch {
      // T-13②：文件存在却无法解析时，不能说成「书籍不存在」。按文件真实状态给出阻断理由。
      if (await isBookJsonUnreadable(state.bookDir(bookId))) {
        return {
          ok: false,
          code: "book-config-unreadable",
          error: `Book "${bookId}" 的 book.json 无法解析。`,
          summary: "本书的配置文件损坏，无法确认写作设置，已阻止生成。",
          explanation: [
            "发生了什么：本书的 book.json 存在，但内容无法解析为配置。",
            "为什么要看：写作依赖书籍配置（字数目标、平台、门禁开关）；在配置不可读时继续写会绕过这些门禁。",
            "建议怎么做：检查 book.json 是否为合法 JSON（可从备份恢复），修复后重试写章。",
          ].join("\n"),
        };
      }
      return { ok: false, code: "book-not-found", error: `Book "${bookId}" not found` };
    }

    const bookDir = state.bookDir(bookId);
    const memoryConfig = await loadNarrativeMemoryConfig(bookId, bookDir).catch(() => null);
    const chapterNumber = sceneSpec.chapter ?? await state.getNextChapterNumber(bookId);

    // 并发保护基线：开头读到的正式稿（含「本来没有这一章」）就是本次写入的前提。
    // 写入点在章节索引锁内重读再比，任何变化（作者在生成期间保存、新建同号章、删章）都拒写。
    const resourceService = await createPipelineResourceService(bookId, bookDir);
    const baselineChapter = await resourceService.findAcceptedChapter(bookId, chapterNumber);
    const baseline = chapterFingerprint(baselineChapter);

    // 调用方显式给了 expectedHash/expectedVersion：保持原语义，开头就要与之相符。
    const expectedHash = nonEmpty(input.expectedHash) ?? nonEmpty(input.expectedChapterHash);
    const expectedVersion = input.expectedVersion ?? input.expectedChapterVersion;
    if (expectedHash !== undefined || expectedVersion !== undefined) {
      const versionMismatch = expectedVersion !== undefined && baselineChapter?.version !== expectedVersion;
      const hashMismatch = expectedHash !== undefined && baseline?.hash !== expectedHash;
      if (!baselineChapter || versionMismatch || hashMismatch) {
        return chapterConflictError(chapterNumber, baselineChapter ? "stale" : "missing");
      }
    }

    // 写前召回核验结果在 skipContextGate 之外也可见：命中的记录携带 preflight 装配的召回包，
    // 后面装配上下文时优先复用（一章只装配一次）。
    let recallPack: NarrativeContextPackage | undefined;
    // 写前硬门：已有正式章但近章记忆/摘要为空时禁止继续硬写（软质量不在此拦）。
    if (!skipContextGate) {
      try {
        const { handleWritePreflight } = await import("./write-preflight.js");
        const preflight = await handleWritePreflight({
          bookId,
          chapterNumber,
          userDirectives: sceneSpec.constraints?.find((item) => item.startsWith("用户指示："))?.slice("用户指示：".length)
            ?? sceneSpec.title
            ?? "按场景蓝图推进本章",
          acceptFocusDefault: true,
          ...(input.acknowledgedSkills ? { acknowledgedSkills: input.acknowledgedSkills } : {}),
          ...(input.loadedSkills ? { loadedSkills: input.loadedSkills } : {}),
          taskText: sceneSpec.title ?? sceneSpec.constraints?.join(" ") ?? "",
          bookRoot: bookDir,
          cockpitState: {
            loadBookConfig: (id) => state.loadBookConfig(id),
            loadChapterIndex: (id) => state.loadChapterIndex(id),
            bookDir: (id) => state.bookDir(id),
          },
        });
        const hard = preflight.blockers.filter((item) => (
          item.code === "empty-recent-progress"
          || item.code === "book-not-found"
          // book.json 存在却读不出或内容损坏：必须与其它硬门同级阻断。
          || item.code === "book-config-unreadable"
        ));
        if (hard.length > 0) {
          const summaryMsg = hard.map((item) => item.message).join("；");
          // book.json 读不出单独返回 book-config-unreadable，与上面「loadBookConfig 抛错」那条路径
          // 用同一个返回码：同一种故障不该因为被哪条内部路径抓到而报出两个码。
          // 它排在 high-risk-pending 之前：配置读不出时，连字数目标/门禁开关都无从判定，
          // 是更靠前的根因；先修它能避免作者解决完待确认事件后仍然写不下去。
          const unreadableBlocker = hard.find((item) => item.code === "book-config-unreadable");
          if (unreadableBlocker) {
            const explanation = hard
              .flatMap((item) => (item.explanation ? [formatAuthorExplanation(item.explanation)] : []))
              .join("\n\n");
            return {
              ok: false,
              code: "book-config-unreadable",
              error: `${summaryMsg}\n${explanation}`,
              summary: summaryMsg,
              explanation,
            };
          }
          const firstBlocker = hard[0];
          const explanationText = firstBlocker?.explanation
            ? `\n${firstBlocker.explanation.whatHappened}\n${firstBlocker.explanation.whyItMatters}\n${firstBlocker.explanation.suggestedAction}`
            : "";
          return {
            ok: false,
            code: "context-not-ready",
            error: summaryMsg + explanationText,
            summary: summaryMsg,
            explanation: explanationText.trim(),
          };
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        logger?.error(`[pipeline.write] Context gate failed closed: ${detail}`);
        return {
          ok: false,
          code: "preflight-execution-failed",
          error: `写前上下文预检执行失败：${detail}`,
          summary: "写前上下文预检失败，已阻止生成。",
          explanation: "预检依赖未能可靠读取，继续写作可能导致章节脱离当前正史上下文；请修复存储或上下文后重试。",
        };
      }

      // 写前召回：正文必须在 write.preflight 拿到召回包之后生成。服务端按「会话 + 书 + 章」查 preflight 记下的记录，
      // 模型不传任何凭证。排在上面的硬门之后：高风险待确认、book.json 损坏这类更靠前的根因先报。
      // skipContextGate（只给测试/迁移）同时豁免。
      // 传 bookDir：进程重启后内存记录已丢时，从每书磁盘缓存（story/.write-recall-cache.json）恢复。
      const recall = verifyWriteRecall({ sessionId: options.sessionId, bookId, chapterNumber, bookRoot: bookDir });
      if (!recall.ok) {
        logger?.warn(`[pipeline.write] write recall missing: ${recall.reason}`);
        return {
          ok: false,
          code: "recall-required",
          error: `第${chapterNumber}章没有保存：${recall.message}`,
          summary: "本章还没有做写前召回，未保存。",
          explanation: formatAuthorExplanation(recall.explanation),
        };
      }
      recallPack = recall.record.pack;
    }
    // Writing Skills 门禁只在出口：本函数末尾按启用技能声明的 checks 校验成品，
    // 硬性违规以 writing-skill-compliance-failed 拒绝保存。入口既不要求原文引用，
    // 也不因 loadedSkills 缺失阻断——「读过」不等于「写得合规」，能判定的只有成品。
    // loadedSkills 仍会传给出口检查，用于依赖加载完整性的 warning 级提醒。


    // The persisted book setting is authoritative. SceneSpec is model-generated
    // planning input and must not lower or replace the book's hard target.
    const lengthSpec = buildLengthSpec(book.chapterWordCount, book.language === "en" ? "en" : "zh");

    // 情节点预算仅作节奏参考，不阻断写章或入库（字数服从剧情自然展开）。
    let beatBudgetWarning: string | undefined;
    if (sceneSpec.beatBudget && sceneSpec.beatBudget.length > 0) {
      const budget = checkBeatBudget({
        chapterTarget: book.chapterWordCount,
        beats: sceneSpec.beatBudget,
      });
      if (budget.findings.length > 0) {
        beatBudgetWarning = `情节点预算参考提示（不阻断）：${budget.findings.map((finding) => finding.whatHappened).join(" ")}`;
        logger?.info(`[pipeline.write] ${beatBudgetWarning}`);
      }
    }

    logger?.info(`[pipeline.write] Starting for book=${bookId} chapter=${chapterNumber}`);

    // 高风险门禁按 kind 分流：
    // - events-pending：确有未处理的高风险事件，降级为软提醒（提示，不阻断写章落盘）；
    // - check-failed：存储打不开/查询异常，fail-closed 阻断生成——此时本章一个字节都没写，
    //   直接返回明确错误，让作者去修存储。
    let highRiskSoftWarning: string | undefined;
    try {
      const { getStorageDatabase } = await import("@vivy1024/novelfork-core");
      const highRisk = checkHighRiskPendingBeforeWrite(bookId, {
        storage: getStorageDatabase(),
        chapterNumber,
        action: "生成",
        logger,
      });
      if (highRisk?.kind === "check-failed") {
        return {
          ok: false,
          code: "high-risk-pending",
          error: `${highRisk.summary}\n${highRisk.explanation}`,
          summary: highRisk.summary,
          explanation: highRisk.explanation,
        };
      }
      if (highRisk?.kind === "events-pending") {
        highRiskSoftWarning = `提示（不阻断）：${highRisk.summary}`;
        logger?.info(`[pipeline.write] ${highRiskSoftWarning}`);
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      logger?.warn(`[pipeline.write] High-risk pending check itself threw, treating as advisory only: ${detail}`);
    }

    // 批次 2：一章只装配一次召回。preflight 已把召回包随记录保存（内存 + 每书磁盘缓存），
    // 核验命中后这里直接复用——不再二次调用 buildWriteChapterRecall，也就不再重复写
    // narrative_retrieval_log、不再二次推动休眠伏笔轮转。写入正文用的上下文与 Agent 在
    // preflight 看到的那份是同一份，这本身就是召回凭证想证明的事。
    let reusedPreflightPack = false;
    if (!narrativeContext && recallPack) {
      narrativeContext = recallPack;
      reusedPreflightPack = true;
      logger?.info(`[pipeline.write] 复用 chapter.preflight 的写前召回包（chapter=${chapterNumber}），不再重复装配。`);
    }
    if (!narrativeContext) {
      try {
        const { getStorageDatabase } = await import("@vivy1024/novelfork-core");
        // 与 write.preflight 的写前召回同一份口径（write-recall.ts），保证 Agent 看到的召回包与这里判定的一致。
        // 回退路径（skipContextGate 测试/迁移，或升级前写入的旧记录没有 pack）显式 persistRetrievalLog: false：
        // 它补的是上下文缺口，不是一次新的写前召回，不该再写一条检索日志或推动伏笔轮转。
        narrativeContext = await buildWriteChapterRecall({
          storage: getStorageDatabase(),
          bookId,
          bookRoot: bookDir,
          chapterNumber,
          sceneSpec,
          previousChapterTail,
          memoryConfig,
          persistRetrievalLog: false,
          logger,
          logPrefix: "[pipeline.write]",
        });
      } catch (err) {
        logger?.warn(`[pipeline.write] Failed to build NarrativeContextPackage, falling back to legacy context: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // T4.7：硬核保护资料降档到顶仍超预算时停下报错，不许静默降级继续写。
    // 对最终 narrativeContext 统一判定（复用的 preflight 包与调用方传入的包同样生效）；上面 build 的 catch 不能
    // 承担此判定——溢出若被它折叠成 legacy 回退，正是要消灭的静默路径。
    const hardOverflow = narrativeContext ? findHardOverflowWarning(narrativeContext.diagnostics.warnings) : null;
    if (hardOverflow && narrativeContext) {
      logger?.warn(`[pipeline.write] ${hardOverflow}`);
      return {
        ok: false,
        code: "memory-budget-overflow",
        error: hardOverflowExplanation(hardOverflow, "pipeline-write"),
        summary: "写作资料超出召回硬上限，本章未写。",
      };
    }

    // T4.7 尾巴：通过保护预算的装配原文保留一份快照（会话压缩后模型仍见原件）。
    // 失败不阻断写作，只告警——原文权威在库，索引卡仍能指路重取。
    // 复用 preflight 包时跳过：preflight 记召回记录时已把同一份快照落盘，再写一遍只是无意义覆写。
    if (narrativeContext && bookDir && !reusedPreflightPack) {
      try {
        await preserveLatestWritingInjection(bookDir, narrativeContext);
      } catch (err: unknown) {
        logger?.warn(`[pipeline.write] 写作注入保留件写盘失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // P0-2: 加载控制文档（全书长视野意图 + 近 1-3 章焦点），注入写作上下文。
    // 此前 author_intent 只被 planner 消化成 goal，原文不进 writer 上下文 → 长篇易跑偏。
    let authorIntentDoc = "";
    let currentFocusDoc = "";
    let volumeRanges: ReadonlyArray<{ readonly from: number; readonly to: number }> | undefined;
    // 当前聚焦只认经纬创作罗盘（与 write.preflight / 驾驶舱同源）；旧 story/current_focus.md 先迁移再读，不再回退。
    try {
      const { getStorageDatabase } = await import("@vivy1024/novelfork-core");
      const storage = getStorageDatabase();
      await ensureLayerAuthorityMigrated({ storage, bookId, bookRoot: bookDir });
      const compass = readCurrentFocusDocFromStorage(storage, bookId);
      if (compass) currentFocusDoc = truncateDoc(compass);
    } catch (err) {
      logger?.warn(`[pipeline.write] Failed to load jingwei current-focus: ${err}`);
    }
    try {
      const ctrl = await state.loadControlDocuments(bookId);
      authorIntentDoc = truncateDoc(ctrl.authorIntent);
    } catch (err) {
      logger?.warn(`[pipeline.write] Failed to load control documents: ${err}`);
    }

    // 本书节奏档案：卷内分段（卷目标层）与到期伏笔（提前量 / 条数）共用；读不到按规则默认，不阻断写章。
    let pacingProfile: PacingProfile | undefined;
    try {
      const { getStorageDatabase } = await import("@vivy1024/novelfork-core");
      const { loadPacingProfile } = await import("../engine/pacing-profile/resolve.js");
      pacingProfile = await loadPacingProfile({ bookId, bookRoot: bookDir, currentChapter: chapterNumber, storage: getStorageDatabase() });
    } catch {
      pacingProfile = undefined;
    }

    // 卷目标层：卷纲此前只出现在 preflight 结果与 UI 标签里，从不进生成上下文。
    // 章号越界是客观可判定的，直接硬拦；卷目标本身作为上下文交给模型理解。
    let volumeFocusDoc = "";
    try {
      const { getStorageDatabase } = await import("@vivy1024/novelfork-core");
      const { loadCurrentVolumeContext, renderCurrentVolumeFocus } = await import("./outline-volume.js");
      const volumeContext = loadCurrentVolumeContext(getStorageDatabase(), bookId, chapterNumber);
      const ranges = volumeContext.volumes.map((volume) => volume.chapterRange);
      volumeRanges = ranges.length > 0 ? ranges : undefined;
      volumeFocusDoc = renderCurrentVolumeFocus(volumeContext, chapterNumber, pacingProfile);
      if (volumeContext.inRange === false && volumeContext.current) {
        const { from, to } = volumeContext.current.chapterRange;
        const owner = volumeContext.volumes.find(
          (volume) => chapterNumber >= volume.chapterRange.from && chapterNumber <= volume.chapterRange.to,
        );
        return {
          ok: false,
          code: "volume-range-violation",
          error: [
            `发生了什么：第 ${chapterNumber} 章不在当前卷《${volumeContext.current.title}》的区间（第 ${from}-${to} 章）内。`,
            owner
              ? `为什么要看：该章号属于《${owner.title}》（第 ${owner.chapterRange.from}-${owner.chapterRange.to} 章）。带着错卷的目标写下去，本章会服务于错误的主线，卷末收束时必然对不上。`
              : `为什么要看：该章号不属于任何已规划的卷，写下去这一章不受任何卷目标约束，卷纲与正文会彻底脱节。`,
            owner
              ? `建议怎么做：用 outline.volume 把《${owner.title}》的 status 设为 active，或修正卷区间后重写本章。`
              : `建议怎么做：用 outline.volume 扩展卷区间覆盖第 ${chapterNumber} 章，或先补一卷再写。`,
          ].join("\n"),
        };
      }
    } catch (err) {
      logger?.warn(`[pipeline.write] Failed to load volume focus: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Build structured ContextPackage (优先 Narrative Memory，保留 legacy jingweiContext 兼容路径)
    // T2：到期窗口伏笔注入——激活 runtime/hook_debt 渲染管道（writer/reviser 的 Hook Debt 简报）。
    let dueHooks: ReadonlyArray<{ title: string; excerpt: string; dueChapter: number }> = [];
    try {
      const { getStorageDatabase } = await import("@vivy1024/novelfork-core");
      dueHooks = collectDueHooks(getStorageDatabase(), bookId, chapterNumber, pacingProfile);
      if (dueHooks.length > 0) {
        logger?.info(`[pipeline.write] Due hooks in window: ${dueHooks.map((hook) => `${hook.title}@${hook.dueChapter}`).join(", ")}`);
      }
    } catch (err) {
      logger?.warn(`[pipeline.write] Due hooks lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    const contextPackage = buildPipelineContextPackage({
      chapterNumber,
      sceneSpec,
      authorIntentDoc,
      volumeFocusDoc,
      currentFocusDoc,
      narrativeContext,
      jingweiContext,
      previousChapterTail,
      dueHooks,
    });

    const governedContent = input.content.trim();
    if (!governedContent) {
      return { ok: false, code: "generation-failed", error: "chapter.commit 读到的正文为空；请先用 Write 把本章正文写进目标章节文件再提交。" };
    }
    const writeOutput = {
      content: governedContent,
      title: sceneSpec.title?.trim() || `第${chapterNumber}章`,
      runtimeStateDelta: undefined,
    };
    const lengthWarning: string | undefined = undefined;
    logger?.info(`[pipeline.write] Runtime Agent content received: "${writeOutput.title}"`);

    // 3. 确定性审计（H2 canon + H7 POV + 软约束）：同一 Runtime Agent 已提交正文，工具只检查，
    // 不另开 Auditor/Reviser 模型。此前这里先跑一次参数完全相同的 preAudit 再跑一次，已合并为一次。
    // H2 需要本章相关的 canon/规则条目；取数失败只告警（H2 本身只出 soft 提醒，不拒存）。
    let canonEntries: AuditCanonEntry[] = [];
    let registerGuardrail: Parameters<typeof handleChapterAuditV2>[0]["registerGuardrail"] | undefined;
    let registerReport: RegisterGuardrailReport | undefined;
    try {
      const { getStorageDatabase } = await import("@vivy1024/novelfork-core");
      const storage = getStorageDatabase();
      canonEntries = await loadChapterCanonEntries(
        storage,
        bookId,
        governedContent,
        sceneSpec.scenes.flatMap((scene) => scene.characters),
      );
      const [loadedPreset, loadedMechanisms, allBookEntries] = await Promise.all([
        loadStylePreset(bookDir).catch(() => null),
        loadMechanismCards(bookDir).catch(() => ({ cards: [], revision: null })),
        createStoryJingweiEntryRepository(storage).listByBook(bookId).catch(() => []),
      ]);
      registerGuardrail = {
        stylePreset: loadedPreset?.preset ?? null,
        mechanismCards: loadedMechanisms.cards,
        confirmedEntries: allBookEntries,
      };
      registerReport = await runBookRegisterGuardrail({
        bookRoot: bookDir,
        bookId,
        content: governedContent,
        storage,
      });
    } catch (err) {
      logger?.warn(`[pipeline.write] 本章 canon 条目读取失败，设定一致性检查（H2）本次未运行：${err instanceof Error ? err.message : String(err)}`);
    }
    if (!registerReport) {
      registerReport = await runBookRegisterGuardrail({
        bookRoot: bookDir,
        bookId,
        content: governedContent,
        storage: null,
      }).catch(() => undefined);
    }
    if (registerReport && registerReport.sourceTermHits.length > 0) {
      const hitSummary = registerReport.sourceTermHits
        .map((hit) => `「${hit.matched}」（来自《${hit.sourceTitle ?? "参考书"}》，第 ${hit.paragraphIndex} 段）`)
        .join("、");
      const explanation = registerReport.sourceTermHits
        .map((hit) => [
          `发生了什么：${hit.explanation.whatHappened}`,
          `为什么要看：${hit.explanation.whyItMatters}`,
          `建议怎么做：${hit.explanation.suggestedAction}`,
        ].join("\n"))
        .join("\n\n");
      return {
        ok: false,
        code: "source-term-leak",
        error: `第${chapterNumber}章检测到参考书原著专名泄漏：${hitSummary}；已拦截落盘，请全部改写为本书原创内生词后再提交。\n${explanation}`,
        summary: `检测到参考书专名泄漏（${hitSummary}），未保存正式章节。`,
        explanation,
      };
    }
    // 结算前只跑不依赖章后结算数据的未披露越界；空间 / 数值 / 故事时间读的是结算写入的
    // 状态流水、角色地图锚点与时间锚，结算前跑只会读到旧稿或空数据，改到结算成功后补跑。
    let continuityFindings: AuditContinuityFindingInput[] = [];
    try {
      const { getStorageDatabase } = await import("@vivy1024/novelfork-core");
      continuityFindings = await collectContinuityFindings(getStorageDatabase(), {
        bookId,
        chapterNumber,
        bookRoot: bookDir,
        content: governedContent,
        detectors: ["disclosure"],
      });
    } catch (err) {
      logger?.warn(`[pipeline.write] 第 ${chapterNumber} 章未披露设定越界检测失败（不影响保存）：${err instanceof Error ? err.message : String(err)}`);
      continuityFindings = [];
    }
    const auditV2 = handleChapterAuditV2({
      bookId,
      chapterNumber,
      content: governedContent,
      sceneSpec,
      wordTarget: book.chapterWordCount,
      canonEntries,
      ...(registerGuardrail ? { registerGuardrail } : {}),
      ...(continuityFindings.length > 0 ? { continuityFindings } : {}),
    });
    let auditResult: AuditResult = {
      passed: auditV2.passed,
      issues: [...auditV2.hardViolations, ...auditV2.softViolations].map((issue) => ({
        severity: issue.severity === "hard" ? "critical" : "warning",
        category: issue.ruleId,
        description: issue.description,
        suggestion: issue.suggestion ?? "请由当前 Runtime Agent 根据审计结果修订后重新提交。",
      })),
      summary: auditV2.summary,
    };
    let finalContent = governedContent;
    // 本管线不自动修订正文（正文由叙述者写好后提交，审计问题回给叙述者改），
    // 返回结构里的 revised / reviseRounds 固定为「未修订」，保留字段只为兼容旧结果卡与调用方。
    const revised = false;
    const reviseRounds = 0;
    // 不做字数硬校验：只统计真实字数用于索引记录，字数服从剧情自然展开。
    const finalLengthCount = countChapterLength(finalContent, lengthSpec.countingMode);

    // 门禁：剩余 S1（致命）→ 阻断采纳送人工复核；S2 也未清完同样需复核
    let finalGate = evaluateGate(auditResult.issues);
    let auditIssueCategories = summarizeAuditIssueCategories(auditResult.issues);
    // H2（canon 设定一致性）命中只是关键词级粗筛：按 warning 记、不拒存，但一律送人工复核。
    const canonReviewHits = auditV2.softViolations.filter((issue) => issue.ruleId === "H2");
    let needsHumanReview = finalGate.hasRevisable || canonReviewHits.length > 0;
    if (needsHumanReview) {
      logger?.warn(`[pipeline.write] audit issues remain (no auto-revise), S1=${finalGate.counts.S1} S2=${finalGate.counts.S2} remain → needs human review`);
    }
    if (requireFactCheckPass && auditIssueCategories.critical > 0) {
      const remainingFactIssues = selectFactContinuityIssues(auditResult.issues).length;
      return {
        ok: false,
        code: "fact-check-failed",
        error: `requireFactCheckPass：仍有 ${auditIssueCategories.critical} 条 critical 问题（其中事实/连续性 ${remainingFactIssues} 条）未清，拒绝保存正式章。类别：${JSON.stringify(auditIssueCategories.byType)}`,
      };
    }

    let writingSkillWarnings: WritingSkillComplianceWarning[] = [];
    try {
      const compliance = await handleWritingSkillsCheckCompliance(
        {
          bookId,
          chapterNumber,
          content: finalContent,
          ...(input.loadedSkills ? { loadedSkills: input.loadedSkills } : {}),
        },
        { bookRoot: bookDir },
      );
      if (!compliance.ok) {
        return { ok: false, code: "writing-skill-compliance-failed", error: compliance.summary };
      }
      const violations = readWritingSkillViolations(compliance.data);
      const errors = violations.filter((violation) => violation.severity === "error");
      if (errors.length > 0) {
        return {
          ok: false,
          code: "writing-skill-compliance-failed",
          error: `第${chapterNumber}章触发 ${errors.length} 条写作技能硬性违规；未保存正式章节。${errors.map((violation) => ` ${violation.skillName}：${violation.violation}`).join("")}`,
        };
      }
      writingSkillWarnings = violations.filter((violation) => violation.severity === "warning");
    } catch (error) {
      return {
        ok: false,
        code: "writing-skill-compliance-failed",
        error: `写作技能合规检查失败，拒绝保存正式章节：${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const narrativeEvents: NarrativeEvent[] = writeOutput.runtimeStateDelta
      ? runtimeDeltaToNarrativeEvents({
          bookId,
          delta: writeOutput.runtimeStateDelta,
          evidenceText: finalContent.slice(0, 1200),
        })
      : [];

    // 4.0. Knowledge boundary & timeline conflict checks (P2-2 / P3-1)
    let knowledgeWarnings: string[] = [];
    let timelineWarnings: string[] = [];
    try {
      const runtimeSnapshot = await loadRuntimeStateSnapshot(bookDir);
      // POV character: derive from first scene's first character (SceneSpec has no explicit pov field)
      const povCharacterId = sceneSpec.scenes[0]?.characters?.[0] ?? "";
      if (povCharacterId && runtimeSnapshot.knowledge.events.length > 0) {
        const violations = findKnowledgeViolations(runtimeSnapshot.knowledge, povCharacterId, chapterNumber);
        if (violations.length > 0) {
          knowledgeWarnings = violations.map((v) => `${povCharacterId} 在第${chapterNumber}章已经用到「${v.fact}」，但这件事要到第${v.learnedAtChapter}章才学到。`);
          logger?.warn(`[pipeline.write] Knowledge violations: ${knowledgeWarnings.length} found for POV="${povCharacterId}"`);
        }
      }
      if (runtimeSnapshot.timeline.entries.length > 0) {
        const conflicts = findTimelineConflicts(runtimeSnapshot.timeline);
        if (conflicts.length > 0) {
          timelineWarnings = conflicts.map((c) => c.issue);
          logger?.warn(`[pipeline.write] Timeline conflicts: ${timelineWarnings.length} found`);
        }
      }
    } catch (err) {
      // 旧书可能没有 runtime state — 跳过，不阻断
      logger?.debug(`[pipeline.write] Runtime state check skipped: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 4.1. 平台发布向单章轻检（保存前）：默认只 warn；仅当 profile 要求且存在 block 级敏感命中时拒绝保存。
    const publishWarnings: string[] = [];
    if (finalGate.hasRevisable) publishWarnings.push("审计仍有必须先改或建议修订的问题，建议人工复核后再发布。");
    if (canonReviewHits.length > 0) {
      publishWarnings.push(`正文可能与经纬设定冲突（${canonReviewHits.length} 处，关键词级提示，请人工核对）：`);
      publishWarnings.push(...canonReviewHits.map((issue) => `${issue.location ?? "Canon"}：${issue.description}`));
    }
    if (writingSkillWarnings.length > 0) {
      // 逐条列出违反了哪个技能的哪条要求：只报数量作者无法据此改稿。
      for (const violation of writingSkillWarnings) {
        publishWarnings.push(`写作技能「${violation.skillName}」：${violation.violation}`);
      }
    }
    if (knowledgeWarnings.length > 0) {
      publishWarnings.push(`人物不该提前知道的事（${knowledgeWarnings.length} 条）：`);
      publishWarnings.push(...knowledgeWarnings);
    }
    if (timelineWarnings.length > 0) {
      publishWarnings.push(`故事时间对不上（${timelineWarnings.length} 条）：`);
      publishWarnings.push(...timelineWarnings);
    }

    let publishStatus: "ready" | "has-warnings" | "needs-review" | "skipped" = "ready";
    let publishPlatform: string | undefined;
    try {
      const { handlePublishCheck } = await import("./publish-check.js");
      const { getStorageDatabase } = await import("@vivy1024/novelfork-core");
      const publishResult = await handlePublishCheck({
        bookId,
        bookRoot: bookDir,
        chapterNumber,
        content: finalContent,
        storage: getStorageDatabase(),
      });
      publishPlatform = publishResult.platform;
      if (publishResult.ok && publishResult.report) {
        publishStatus = publishResult.status;
        if (publishResult.blockCount > 0) {
          publishWarnings.push(`${publishResult.platformLabel}：发现 ${publishResult.blockCount} 条高风险线索，建议人工复核。`);
        }
        if (publishResult.warnCount > 0) {
          publishWarnings.push(`${publishResult.platformLabel}：发现 ${publishResult.warnCount} 条投稿风险提醒。`);
        }
        if (publishResult.chapterTarget?.message) publishWarnings.push(publishResult.chapterTarget.message);
      } else {
        publishStatus = "skipped";
      }
    } catch (publishError) {
      publishStatus = "skipped";
      logger?.debug(`[pipeline.write] Publish check skipped: ${publishError instanceof Error ? publishError.message : String(publishError)}`);
    }

    // 章后结算发生在正文落盘之后，因此保存前的 publishHint 不可能包含结算结果。
    // 结算失败通过返回值的 settlementError / narrativeSettlement 字段如实报告。
    const hintWarnings = [
      ...publishWarnings,
      ...(beatBudgetWarning ? [beatBudgetWarning] : []),
      ...(highRiskSoftWarning ? [highRiskSoftWarning] : []),
    ];
    const publishHint = {
      status: (hintWarnings.length > 0 && publishStatus === "ready" ? "has-warnings" : publishStatus) as "ready" | "has-warnings" | "needs-review" | "skipped",
      warnings: hintWarnings,
      ...(publishPlatform ? { platform: publishPlatform } : {}),
    };

    // 4. Save as formal chapter result
    const chapterId = `chapter:${chapterNumber}`;
    let narrativeSettlement: ChapterSettlementResult | undefined;
    let settlementDispatch: PipelineSettlementDispatch | undefined;
    let postSettlementContinuity: { readonly status: "ok"; readonly count: number } | { readonly status: "failed"; readonly detail: string } | undefined;
    let savedResource: { readonly metadata: Record<string, unknown> } | null | undefined;
    // 落盘正文指纹：随工具结果返回，会话库里留下的是指纹而不是全文；后续可按它识别过期副本。
    const prose = digestProse(finalContent);
    try {
      const { getStorageDatabase } = await import("@vivy1024/novelfork-core");
      const storage = getStorageDatabase();
      const metadata = {
        sceneSpec,
        ...(buildPipelineChapterResultMetadata({ narrativeContext }) ? { narrativeMemoryDiagnostics: buildPipelineChapterResultMetadata({ narrativeContext }) } : {}),
        auditResult: { passed: auditResult.passed, issueCount: auditResult.issues.length },
        gateResult: { counts: finalGate.counts, hasBlocking: finalGate.hasBlocking, hasRevisable: finalGate.hasRevisable },
        revised,
        reviseRounds,
        ...(needsHumanReview ? { needsHumanReview: true } : {}),
        ...(adversarialAudit ? { adversarialAudit: true } : {}),
        length: {
          actual: finalLengthCount,
          target: lengthSpec.target,
          hardMin: lengthSpec.hardMin,
          hardMax: lengthSpec.hardMax,
          countingMode: lengthSpec.countingMode,
        },
        ...(lengthWarning ? { lengthWarning } : {}),
        ...(writingSkillWarnings.length > 0 ? { writingSkillWarnings } : {}),
        ...(knowledgeWarnings.length > 0 ? { knowledgeWarnings } : {}),
        ...(timelineWarnings.length > 0 ? { timelineWarnings } : {}),
        publishHint,
        ...(narrativeEvents.length > 0 ? { narrativeEvents } : {}),
        generatedAt: new Date().toISOString(),
      };
      // 「重读 → 比对 → 写入」整段持章节索引锁：作者侧保存/新建章（file-store 的 create/update）
      // 同样要拿这把锁，于是比对通过后到写完之间不会插进别的写入。锁可重入，内部 create/update 不会自锁。
      const conflict = await withChapterIndexLock(bookDir, async () => {
        const existing = await resourceService.findAcceptedChapter(bookId, chapterNumber);
        const current = chapterFingerprint(existing);
        if (!sameChapterFingerprint(baseline, current)) {
          return baseline ? (current ? "stale" as const : "missing" as const) : "appeared" as const;
        }
        if (existing) {
          savedResource = await resourceService.update(bookId, existing.id, { title: writeOutput.title, content: finalContent, metadata });
        } else {
          savedResource = await resourceService.create(bookId, {
            id: chapterId,
            type: "chapter",
            status: "accepted",
            title: writeOutput.title,
            content: finalContent,
            chapterNumber,
            source: "pipeline.write",
            metadata,
          });
        }
        return null;
      });
      if (conflict) {
        logger?.warn(`[pipeline.write] 第 ${chapterNumber} 章在生成期间被改动（${conflict}），拒绝覆盖。`);
        return chapterConflictError(chapterNumber, conflict);
      }

      // 文风金库：留一份 AI 原稿，作者之后的修改与它逐句比对得出人工占比。失败不影响已落盘正文。
      await saveChapterAiDraft(bookDir, { chapterNumber, text: finalContent, source: "pipeline.write" }).catch((vaultErr: unknown) => {
        logger?.warn?.(`[pipeline.write] 第 ${chapterNumber} 章 AI 原稿未保存（人工占比将无法计算）: ${vaultErr instanceof Error ? vaultErr.message : String(vaultErr)}`);
      });

      // 场景落盘：写前蓝图 SceneSpec 转成持久化 narrative_scene，正文写完后场景进入承载树。
      // 重写同一章只刷新机器产出且作者没动过的场景，作者建的、确认过的、挂了线的都保留。
      // 场景是结构化附产物，失败不回滚已落盘的正文，但必须留下告警，不能静默丢掉。
      if (sceneSpec?.scenes && sceneSpec.scenes.length > 0) {
        try {
          const sceneInputs = sceneSpec.scenes.map((spec, index) =>
            sceneFromSpec(bookId, chapterNumber, index + 1, spec, {
              source: "workflow",
              layer: "dynamic",
              status: "needs-review",
            }),
          );
          const sceneResult = replaceChapterScenes(storage, bookId, chapterNumber, sceneInputs);
          if (!sceneResult.ok) {
            logger?.warn?.(`[pipeline.write] 第 ${chapterNumber} 章场景落盘失败: ${sceneResult.summary}`);
          }
        } catch (sceneErr) {
          logger?.warn?.(`[pipeline.write] 第 ${chapterNumber} 章场景落盘失败: ${sceneErr instanceof Error ? sceneErr.message : String(sceneErr)}`);
        }
      }

      // 章后结算不再是本函数内的隐式副作用：正文落盘成功后，由管线显式发起一次
      // memory.settle_chapter 工具调用。这样结算过程走工具调用路径，在叙述者面板
      // 可见（renderer: narrative-memory.settle），失败也是一次工具调用失败，agent
      // 天然会重试，而不是靠返回字段里一句人话提示。
      //
      // 顺序保证由数据依赖强制：settle_chapter 只结算已落盘正文，读不到就拒绝结算。
      // 保存成功了才可能结算成功，不存在「记忆更新了但正文没保存」。
      settlementDispatch = await dispatchChapterSettlement({
        bookId,
        bookRoot: bookDir,
        chapterNumber,
        title: writeOutput.title,
        storage,
        ...(options.llmExtractor ? { llmExtractor: options.llmExtractor } : {}),
        // 角色内核重算：优先走 dispatch 路径的宿主能力，否则退回管线直传的 kernelGenerateText。
        ...(options.kernelGenerateText ? { kernelGenerateText: options.kernelGenerateText } : {}),
        ...(options.dispatchToolCall ? { dispatchToolCall: options.dispatchToolCall } : {}),
        ...(logger ? { logger } : {}),
      });
      narrativeSettlement = settlementDispatch.settlement;

      // 结算成功后补跑依赖结算数据的连续性检测（空间 / 数值 / 故事时间），结果并入本章审计。
      // 正文已落盘，这里的 H8 不再拒存，只把本章标为需人工复核；结算失败时数据未更新，不跑。
      if (settlementDispatch.ok) {
        try {
          const postFindings = await collectContinuityFindings(storage, {
            bookId,
            chapterNumber,
            bookRoot: bookDir,
            content: finalContent,
            detectors: SETTLEMENT_DEPENDENT_DETECTORS,
          });
          postSettlementContinuity = { status: "ok", count: postFindings.length };
          if (postFindings.length > 0) {
            const { hard, soft } = mapContinuityFindingsToViolations(postFindings);
            auditResult = {
              ...auditResult,
              passed: auditResult.passed && hard.length === 0,
              issues: [
                ...auditResult.issues,
                ...[...hard, ...soft].map((issue) => ({
                  severity: (issue.severity === "hard" ? "critical" : "warning") as "critical" | "warning",
                  category: issue.ruleId,
                  description: issue.description,
                  suggestion: issue.suggestion ?? "请由当前 Runtime Agent 根据审计结果修订后重新提交。",
                })),
              ],
            };
            finalGate = evaluateGate(auditResult.issues);
            auditIssueCategories = summarizeAuditIssueCategories(auditResult.issues);
            needsHumanReview = needsHumanReview || finalGate.hasRevisable;
          }
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          postSettlementContinuity = { status: "failed", detail };
          logger?.warn(`[pipeline.write] 第 ${chapterNumber} 章结算后连续性检测失败（不影响章节）：${detail}`);
        }
      }

      // T4b：审计落盘——auditResult 明细+正文指纹随正式章保存写入 chapter_audit_log，
      // 激活审计 issue 生命周期（此前 persistChapterAuditLog 是死管道无人调用）。
      try {
        persistChapterAuditLog(storage, {
          bookId,
          chapterNumber,
          auditResult,
          content: finalContent,
        });
      } catch (err) {
        logger?.warn(`[pipeline.write] 审计日志落盘失败（不影响章节）：${err instanceof Error ? err.message : String(err)}`);
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      logger?.error(`[pipeline.write] Failed to save formal chapter: ${detail}`);
      return {
        ok: false,
        code: "generation-failed",
        error: `正式章节落盘失败，未返回成功：${detail}`,
        summary: "正式章节保存失败。",
        explanation: "正文未能可靠写入正式章节文件/索引；请修复存储后重试，不能把未落盘结果当作成功。",
      };
    }

    const wordCount = finalLengthCount;

    // 上下文来源：入库时按蓝图事后另建的召回包（只给来源/理由/字符数）。正文在提交前已由叙述者写完，
    // 这份不是写作时模型看到的原样上下文；写作时的召回包以 chapter.preflight 返回的 recall.text 为准。
    const contextSources = contextPackage.selectedContext.map((item) => ({
      source: item.source,
      reason: item.reason,
      chars: item.excerpt?.length ?? 0,
    }));

    // 管线阶段：逐项由上面真实算出的状态推导，没有依据的阶段不输出。
    const pipelineStages: {
      readonly stage: string;
      readonly status: "ok" | "skipped" | "warning" | "failed";
      readonly detail?: string;
    }[] = [
      skipContextGate
        ? { stage: "写前预检", status: "skipped", detail: "这次按调用方要求跳过了写前检查" }
        : { stage: "写前预检", status: "ok", detail: "硬门槛已经通过" },
      beatBudgetWarning
        ? { stage: "情节点预算", status: "warning", detail: beatBudgetWarning }
        : { stage: "情节点预算", status: "ok", detail: sceneSpec.beatBudget ? `${sceneSpec.beatBudget.length} 个情节点` : undefined },
      { stage: "正文接收", status: "ok", detail: `${finalLengthCount}${lengthSpec.countingMode === "en_words" ? " words" : "字"}（目标 ${lengthSpec.target}）` },
      {
        stage: "一致性审计",
        status: auditResult.passed ? "ok" : "warning",
        detail: `严重 ${auditIssueCategories.critical} / 提醒 ${auditIssueCategories.warning} / 备忘 ${auditIssueCategories.info}`,
      },
      {
        stage: "严重度门禁",
        status: needsHumanReview ? "warning" : "ok",
        detail: `必须先改 ${finalGate.counts.S1} / 建议修订 ${finalGate.counts.S2}`,
      },
      writingSkillWarnings.length > 0
        ? { stage: "技能合规", status: "warning", detail: `${writingSkillWarnings.length} 条技能提醒` }
        : { stage: "技能合规", status: "ok" },
      ...(knowledgeWarnings.length > 0 || timelineWarnings.length > 0
        ? [{
            stage: "人物知情 / 时间线",
            status: "warning" as const,
            detail: [
              ...(knowledgeWarnings.length > 0 ? [`有人提前知道了还不该知道的事（${knowledgeWarnings.length}）`] : []),
              ...(timelineWarnings.length > 0 ? [`后面章节的时间早于前面（${timelineWarnings.length}）`] : []),
            ].join("；"),
          }]
        : []),
      {
        stage: "发布检查",
        status: publishHint.status === "skipped"
          ? "skipped"
          : publishHint.status === "ready" ? "ok" : "warning",
        detail: [
          publishHint.platform ? `平台 ${publishHint.platform}` : undefined,
          publishHint.status === "ready" ? "可以发布"
            : publishHint.status === "has-warnings" ? "有提醒"
            : publishHint.status === "needs-review" ? "需要复核"
            : "本次未检查",
        ].filter(Boolean).join(" · "),
      },
      { stage: "正文落盘", status: "ok", detail: `第${chapterNumber}章已保存` },
      ...(settlementDispatch
        ? [{
            stage: "章后结算",
            status: (settlementDispatch.ok ? "ok" : "failed") as "ok" | "failed",
            detail: settlementDispatch.ok
              ? "本章记忆已跟上"
              : (isAuthorFacingDetail(settlementDispatch.summary)
                ? settlementDispatch.summary
                : "章后记忆没写上"),
          }]
        : [{ stage: "章后结算", status: "skipped" as const, detail: "本次未派发结算" }]),
      postSettlementContinuity
        ? postSettlementContinuity.status === "ok"
          ? {
              stage: "结算后连续性体检",
              status: postSettlementContinuity.count > 0 ? "warning" as const : "ok" as const,
              detail: postSettlementContinuity.count > 0
                ? `空间 / 数值 / 故事时间发现 ${postSettlementContinuity.count} 处可能矛盾，已并入审计`
                : "空间 / 数值 / 故事时间未发现矛盾",
            }
          : { stage: "结算后连续性体检", status: "failed" as const, detail: "这次没跑完，可在「叙事体检」里手动再查" }
        : { stage: "结算后连续性体检", status: "skipped" as const, detail: "章后结算未成功，空间 / 数值 / 故事时间这次没查" },
    ];

    const savedPath = typeof savedResource?.metadata.chapterPath === "string" ? savedResource.metadata.chapterPath : undefined;
    return {
      ok: true,
      bookId,
      prose,
      ...(savedPath ? { path: savedPath } : {}),
      title: writeOutput.title,
      wordCount,
      chapterNumber,
      auditResult,
      auditIssueCategories,
      revised,
      chapterId,
      reviseRounds,
      publishHint,
      contextSources,
      pipelineStages,
      ...(needsHumanReview ? { needsHumanReview: true } : {}),
      ...(lengthWarning ? { lengthWarning } : {}),
      ...(narrativeSettlement ? { narrativeSettlement } : {}),
      ...(settlementDispatch ? { settlementDispatch } : {}),
      ...(settlementDispatch && !settlementDispatch.ok
        ? {
            settlementError: composeAuthorSettlementError(settlementDispatch),
          }
        : {}),
      artifact: {
        id: chapterId,
        kind: "chapter",
        title: writeOutput.title,
        openInCanvas: true,
        resourceRef: { kind: "chapter", id: chapterId, bookId, chapterNumber, title: writeOutput.title },
        metadata: {
          bookId,
          chapterNumber,
          source: "pipeline.write",
          auditIssueCategories,
          publishHint,
        },
      },
    };
  } catch (err) {
    return { ok: false, code: "generation-failed", error: `写作管线执行失败: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * 书级写锁包住从取章号到正式章节保存、章后结算 dispatch 的完整临界区。
 * 旧调用方无需显式传 lock；锁竞争/获取失败返回机器可判断的 book-locked。
 */
export async function executePipelineWrite(
  input: PipelineWriteInput,
  options: PipelineWriteOptions,
): Promise<PipelineWriteResult> {
  const state = createPipelineState(options, input.bookId);
  let release: (() => Promise<void>) | undefined;
  try {
    release = await state.acquireBookLock(input.bookId);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    options.logger?.warn(`[pipeline.write] book lock acquisition failed: ${detail}`);
    return {
      ok: false,
      code: "book-locked",
      error: detail,
      summary: "本书正在被另一写入任务使用，未保存章节。",
    };
  }

  try {
    return await executePipelineWriteUnlocked(input, options);
  } finally {
    if (release) {
      try {
        await release();
      } catch (error) {
        options.logger?.warn(`[pipeline.write] book lock release failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
