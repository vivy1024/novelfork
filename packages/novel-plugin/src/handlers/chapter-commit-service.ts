/**
 * 章节入库服务（chapter.commit 的唯一实现）。
 *
 * 正文由叙述者写好后提交，本服务只检查与保存，不生成正文、不另装配上下文。
 * new 与 revision 两种模式共用同一条流水线：
 *   书锁 → 指纹基线 → 提交前三项廉价复核（commit-gates）→ 来源专名泄漏 → 确定性审计 → 蓝图兑现（仅新章）
 *   → 写作技能合规 → 发布轻检 → 章节索引锁内重读比对并保存（applyChapterContentChange 由资源服务执行）
 *   → AI 原稿 → 章后结算（显式工具调用）→ 结算后连续性体检 → 审计落盘 → Git 记录。
 * 区别只有：new 必须有本会话本章的写章记录（预检通过 + 蓝图），并把蓝图场景落盘、卷区间硬拦、做蓝图兑现验收；
 * revision 只改已有章节，不要蓝图。
 * 写作门禁按「进行中工作流的工序开关 > 本书设置 > 默认」解析（engine/workflows/writing-gates.ts）：
 * 严格验收下触犯蓝图禁区拒绝入库，其余 critical 问题按 requireFactCheckPass 拒存；
 * 「没写到也拦」打开时蓝图「未兑现」也拒绝入库，关闭时只是建议修订。
 */

import type { Logger } from "@vivy1024/novelfork-core";
import { StateManager, buildLengthSpec, countChapterLength } from "@vivy1024/novelfork-core";
import type { BookConfig } from "@vivy1024/novelfork-core";
import type { RuntimeLoadedSkill, RuntimeTextGenerator } from "@vivy1024/novelfork-core/plugins";
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { createHash } from "node:crypto";
import type { AuditResult } from "../engine/agents/continuity.js";
import {
  BLUEPRINT_FULFILLMENT_CATEGORY,
  checkBlueprintFulfillment,
  type BlueprintFulfillmentReport,
} from "../engine/agents/blueprint-fulfillment.js";
import { evaluateGate, selectFactContinuityIssues } from "../engine/agents/severity-gate.js";
import { findActiveWritingGateRun, resolveWritingGates, type BookWritingGateConfig, type WritingGateSource } from "../engine/workflows/writing-gates.js";
import { parseCustomSensitiveWords } from "../engine/agents/sensitive-words.js";
import { createWritingResourceService } from "../engine/writing-resource/service.js";
import { withChapterIndexLock } from "../engine/writing-resource/chapter-index-lock.js";
import { autoCommitBookChapter, type AutoCommitBookChapterResult } from "../engine/writing-resource/book-git-commit.js";
import { CHAPTERS_DIRECTORY, normalizeChapterRelativePath } from "../engine/writing-resource/chapter-layout.js";
import { clearWritingSessionRecord, requireCommitReadyRecord } from "./writing-session-record.js";
import { resolveChapterVolumeDirectory } from "./outline-volume.js";
import type { SceneSpec } from "./scene-spec-handler.js";
import { checkBeatBudget } from "./beat-budget.js";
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
import { findHardOverflowWarning, hardOverflowExplanation } from "../engine/narrative-memory/overflow-guard.js";
import { saveChapterAiDraft } from "../engine/writing-layers/style-vault.js";
import { digestProse, type ProseDigest } from "../engine/writing-resource/prose-digest.js";
import type { NarrativeContextPackage } from "../engine/narrative-memory/types.js";
import { persistChapterAuditLog } from "../engine/tools/health/audit-log-persist.js";
import { replaceChapterScenes, sceneFromSpec } from "../engine/narrative-memory/scene-store.js";
import type { ChapterSettlementResult } from "../engine/narrative-memory/settlement-risk-gate.js";
import { formatAuthorExplanation, isAuthorFacingDetail } from "./diagnostic-explanation.js";
import { isBookJsonUnreadable } from "./book-config-readable.js";
import { runCommitPrechecks, type CommitGateItem } from "./commit-gates.js";
import { runBookRegisterGuardrail, type RegisterGuardrailReport } from "../engine/compliance/register-guardrail.js";
import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import { loadStylePreset } from "../engine/writing-layers/style-preset-store.js";
import { loadMechanismCards } from "../engine/writing-layers/mechanism-cards.js";

export type ChapterCommitMode = "new" | "revision";

export interface ChapterCommitInput {
  /** new：新章入库（要本会话写章记录里的蓝图）；revision：已有章节改稿提交。缺省 new。 */
  readonly mode?: ChapterCommitMode;
  readonly bookId: string;
  /** revision 必填；new 缺省取蓝图章号。 */
  readonly chapterNumber?: number;
  /** new 必填：本会话写章记录里的蓝图（由调用方从记录取出，不接受模型另传）。 */
  readonly sceneSpec?: SceneSpec;
  /** 叙述者已经写好的整章正文。 */
  readonly content: string;
  /** 章节标题；new 缺省取蓝图标题，revision 缺省保留原标题（只用于展示与 Git 记录，不改文件名）。 */
  readonly title?: string;
  /** 仅测试/迁移：豁免写章记录（三项廉价复核照常跑）。 */
  readonly skipContextGate?: boolean;
  /** 仍有 critical 事实/连续性问题时拒绝保存；默认 false，只标人工复核。 */
  readonly requireFactCheckPass?: boolean;
  /**
   * 严格验收：触犯蓝图禁区（S1）拒绝入库，并等价于 requireFactCheckPass。
   * 缺省按「进行中工作流的工序开关 > book.json strictAcceptance > 默认」解析（engine/workflows/writing-gates.ts）。
   * 显式给出时以它为准（仅测试/迁移）。
   */
  readonly strictAcceptance?: boolean;
  /** 没写到也拦：蓝图要求的内容未兑现也拒绝入库。缺省与 strictAcceptance 同一套解析；显式给出时以它为准。 */
  readonly blockUnfulfilledBlueprint?: boolean;
  /** 当前叙述者已读取的技能证据，只用于出口合规的依赖加载提醒。 */
  readonly loadedSkills?: readonly RuntimeLoadedSkill[];
  /** 已有章节正文指纹；给出时开头就要与之相符。 */
  readonly expectedHash?: string;
  /** 已有章节版本号；给出时开头就要与之相符。 */
  readonly expectedVersion?: number;
  /** 工作流落盘工序提交（只影响 Git 记录说明）。 */
  readonly fromWorkflowRun?: boolean;
}

/**
 * 宿主提供的工具调用发起能力。返回值沿用领域工具的 { ok, summary, data } 形态。
 * 它只被用来发起产品自己注册的领域工具，不构成第二套 Agent 循环。
 */
export type ChapterToolCallDispatcher = (call: {
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
}) => Promise<{
  readonly ok: boolean;
  readonly summary?: string;
  readonly error?: string;
  readonly data?: unknown;
}>;

export interface ChapterCommitOptions {
  /** 项目根（StateManager 用）。 */
  readonly root: string;
  /** 可信绑定的书目录；外部工作区绑定必填。 */
  readonly bookRoot?: string;
  /** 叙述者会话 id（宿主可信传入，模型无法伪造）；new 据此查写章记录。 */
  readonly sessionId?: string;
  /** 存储句柄；缺省取进程级存储。 */
  readonly storage?: StorageDatabase;
  readonly logger?: Logger;
  /**
   * 章后结算的发起器：结算作为一次显式 memory.settle 工具调用发出，在叙述者面板可见、失败可重试。
   * 没有进程内回退：缺了它就无法结算，调用方必须提供。
   */
  readonly dispatchToolCall: ChapterToolCallDispatcher;
  /** 入库后是否给书目录记一次 Git 提交；缺省 true。 */
  readonly autoGitCommit?: boolean;
  /** 会话自带的文本生成，用于蓝图兑现的模型层；缺省时只跑确定性层并在结果里注明。 */
  readonly generateText?: RuntimeTextGenerator;
}

export interface ChapterAuditIssueCategories {
  readonly critical: number;
  readonly warning: number;
  readonly info: number;
  readonly byType: Readonly<Record<string, number>>;
}

export interface ChapterCanvasArtifact {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly resourceRef?: {
    readonly kind: string;
    readonly id: string;
    readonly bookId?: string;
    readonly title?: string;
    readonly chapterNumber?: number;
  };
  readonly openInCanvas?: boolean;
  readonly metadata?: Record<string, unknown>;
}

/** 章后结算这一步工具调用的结果，供叙述者与作者判断是否需要重试。 */
export interface ChapterSettlementDispatch {
  readonly toolName: string;
  readonly ok: boolean;
  readonly summary: string;
  readonly error?: string;
  readonly settlement?: ChapterSettlementResult;
}

export interface ChapterCommitStage {
  readonly stage: string;
  readonly status: "ok" | "skipped" | "warning" | "failed";
  readonly detail?: string;
}

export interface ChapterLengthData {
  readonly actual: number;
  readonly target: number;
  readonly hardMin: number;
  readonly hardMax: number;
  readonly countingMode: "zh_chars" | "en_words";
}

export interface ChapterCommitOutput {
  readonly ok: true;
  readonly mode: ChapterCommitMode;
  readonly bookId: string;
  /** 落盘正文摘要（sha256 / 字节 / 字数 / 首尾摘录）；不回显整章正文。 */
  readonly prose: ProseDigest;
  /** 章节文件在书目录下的相对路径（chapters/…）；取不到时缺省。 */
  readonly path?: string;
  readonly title: string;
  readonly wordCount: number;
  readonly length: ChapterLengthData;
  readonly chapterNumber: number;
  readonly chapterId: string;
  readonly auditResult: AuditResult;
  readonly auditIssueCategories: ChapterAuditIssueCategories;
  readonly artifact: ChapterCanvasArtifact;
  readonly needsHumanReview?: boolean;
  readonly narrativeSettlement?: ChapterSettlementResult;
  readonly publishHint: {
    readonly status: "ready" | "has-warnings" | "needs-review" | "skipped";
    readonly warnings: readonly string[];
    readonly platform?: string;
  };
  readonly settlementDispatch: ChapterSettlementDispatch;
  /** 章后结算失败时给作者看的说明；正文已保存。 */
  readonly settlementError?: string;
  /** 写这一章时实际注入的写前召回来源（来自本会话写章记录，即 chapter.preflight 交给叙述者的那一份）。 */
  readonly contextSources?: readonly { readonly source: string; readonly reason: string; readonly chars: number }[];
  /** 本次入库门禁逐项结果（commit-gates 的唯一输出）。 */
  readonly commitGates: readonly CommitGateItem[];
  /** 蓝图兑现验收（只对新章）：逐项结论、计数与模型层是否运行；问题已并入 auditResult。 */
  readonly blueprintFulfillment?: Omit<BlueprintFulfillmentReport, "issues">;
  /** 本次是否按严格验收入库（触犯蓝图禁区拒存、事实过检）。 */
  readonly strictAcceptance: boolean;
  /** 本次是否打开「没写到也拦」（蓝图未兑现拒存）。 */
  readonly blockUnfulfilledBlueprint: boolean;
  readonly pipelineStages: readonly ChapterCommitStage[];
  readonly gitCommit?: AutoCommitBookChapterResult;
}

export type ChapterCommitErrorCode =
  | "invalid-input"
  | "book-not-found"
  | "book-config-unreadable"
  | "chapter-not-found"
  | "spec-invalid"
  | "scene-spec-required"
  | "generation-failed"
  | "high-risk-pending"
  | "writing-skill-compliance-failed"
  | "context-not-ready"
  | "fact-check-failed"
  | "volume-range-violation"
  | "chapter-conflict"
  | "memory-budget-overflow"
  | "recall-required"
  /** 写作期间前文结算有变化（旧章被改稿或重新结算），写前召回已过期，要求重新预检。 */
  | "recall-outdated"
  | "source-term-leak"
  /** 严格验收下正文触犯蓝图禁区（S1）。 */
  | "blueprint-forbid-violated"
  /** 「没写到也拦」打开时，蓝图要求的内容没写到。 */
  | "blueprint-unfulfilled"
  | "book-locked";

export interface ChapterCommitError {
  readonly ok: false;
  readonly code: ChapterCommitErrorCode;
  readonly error: string;
  readonly summary?: string;
  readonly explanation?: string;
  /** 已跑过的入库门禁（被拦在哪一项）。 */
  readonly commitGates?: readonly CommitGateItem[];
}

export type ChapterCommitResult = ChapterCommitOutput | ChapterCommitError;

const MAX_CONTENT_LENGTH = 2_000_000;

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

export function summarizeAuditIssueCategories(issues: readonly { severity?: string; type?: string; category?: string; ruleId?: string }[]): ChapterAuditIssueCategories {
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

const RECALL_SECTION_REASONS: Record<keyof NarrativeContextPackage["sections"], string> = {
  hard: "硬规则与场景约束。",
  state: "当前角色、地点、组织和正在发生的事。",
  timeline: "最近几章与时间线。",
  hooks: "还没收回的伏笔。",
  facts: "已经记下的叙事事实。",
  style: "文风指南与按场景选出的范文。",
  semantic: "按语义召回的相关记忆。",
  "character-kernel": "出场角色此刻的动机、情绪和矛盾。",
  "recent-summary": "最近几章的剧情摘要。",
  knowledge: "出场角色的知情边界。",
  "prose-evidence": "较早章节里的相关原文段落。",
};

/** 写前召回包 → 来源清单（只给来源/理由/字符数，不回传摘录）。 */
function recallContextSources(pack: NarrativeContextPackage | undefined): ChapterCommitOutput["contextSources"] {
  if (!pack) return undefined;
  const sources = (Object.entries(pack.sections) as [keyof NarrativeContextPackage["sections"], string][])
    .filter(([, excerpt]) => excerpt.trim().length > 0)
    .map(([section, excerpt]) => ({
      source: `narrative-memory/${section}`,
      reason: RECALL_SECTION_REASONS[section] ?? "",
      chars: excerpt.length,
    }));
  return sources.length > 0 ? sources : undefined;
}

function composeAuthorSettlementError(dispatch: ChapterSettlementDispatch): string {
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
 * 正文落盘后发起章后结算：一次显式 memory.settle 工具调用（面板可见、失败可重试）。
 * 结算只读已落盘正文，「保存先于结算」由数据依赖保证；结算失败不影响已保存的正文。
 */
async function dispatchChapterSettlement(input: {
  readonly chapterNumber: number;
  readonly title: string;
  readonly dispatchToolCall: ChapterToolCallDispatcher;
  readonly logger?: Logger;
}): Promise<ChapterSettlementDispatch> {
  const { SETTLE_CHAPTER_TOOL_NAME } = await import("./memory-settle-chapter.js");
  // 模型不可见字段（bookId/bookRoot）由可信绑定注入，这里只传领域参数。
  const toolInput = { chapterNumber: input.chapterNumber, title: input.title };
  try {
    const result = await input.dispatchToolCall({ toolName: SETTLE_CHAPTER_TOOL_NAME, input: toolInput });
    const settlement = readSettlementFromToolData(result.data);
    if (!result.ok) {
      input.logger?.warn(`[chapter.commit] ${SETTLE_CHAPTER_TOOL_NAME} failed: ${result.error ?? result.summary ?? "unknown"}`);
    }
    return {
      toolName: SETTLE_CHAPTER_TOOL_NAME,
      ok: result.ok,
      summary: result.summary ?? (result.ok ? "章后结算完成。" : "章后结算失败。"),
      ...(result.error ? { error: result.error } : {}),
      ...(settlement ? { settlement } : {}),
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    input.logger?.warn(`[chapter.commit] ${SETTLE_CHAPTER_TOOL_NAME} dispatch threw: ${detail}`);
    return {
      toolName: SETTLE_CHAPTER_TOOL_NAME,
      ok: false,
      summary: "章后记忆没写上：结算这一步没跑完。",
      error: detail,
    };
  }
}

/** 可信绑定下这本书的目录只由 bookRoot 决定（外部工作区不在 <root>/books 下）。 */
function createCommitState(options: ChapterCommitOptions, bookId: string): StateManager {
  return new StateManager(options.root, options.bookRoot
    ? {
        resolveBookDir: (requestedBookId) => {
          if (requestedBookId !== bookId) {
            throw new Error("The requested book does not match the trusted commit binding.");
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

/**
 * 正式稿指纹：正文 sha256 + 标题 + 版本号。没有正式稿时返回 null（「原本没有这一章」本身也是基线）。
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
 * - stale：正式稿已不是开头读到的那一版；
 * - missing：开头有正式稿，现在没了（被删）；
 * - appeared：开头还没有这一章，提交期间有人新建了同号章。
 */
type ChapterConflictKind = "stale" | "missing" | "appeared";

function chapterConflictError(chapterNumber: number, kind: ChapterConflictKind): ChapterCommitError {
  const reason = kind === "missing"
    ? "你要覆盖的这一章已经不在正式稿里（可能被删或尚未保存成功）。"
    : kind === "appeared"
      ? "写这一章的过程中，同号章已经被另一处新建并保存了。"
      : "这一章的正式稿在本次提交开始后又被改过，当前提交基于的是旧稿。";
  const what = kind === "missing"
    ? `第${chapterNumber}章当前没有正式稿可覆盖。`
    : kind === "appeared"
      ? `第${chapterNumber}章开始写时还没有正式稿，保存前发现已经有了一份。`
      : `第${chapterNumber}章的正式稿已不是本次提交开始时读到的那一版。`;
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

function validateSceneSpec(sceneSpec: SceneSpec | undefined): ChapterCommitError | null {
  if (!sceneSpec) {
    return {
      ok: false,
      code: "scene-spec-required",
      error: "新章入库需要本会话本章的蓝图；先调用 chapter.blueprint 提交真实蓝图。已有章节改稿请用 mode=\"revision\"。",
    };
  }
  if (!sceneSpec.scenes || sceneSpec.scenes.length === 0) {
    return { ok: false, code: "spec-invalid", error: "Scene spec must have at least one scene." };
  }
  for (const scene of sceneSpec.scenes) {
    if (!scene.characters?.length || !scene.location || !scene.conflict || !scene.outcome) {
      return { ok: false, code: "spec-invalid", error: "Each scene must have characters, location, conflict, and outcome." };
    }
  }
  return null;
}

/** 拦截说明里「这道门为什么开着」的一句话：讲清是工序开关、本书设置还是工作流默认。 */
function describeGateSource(label: string, source: WritingGateSource, explicit: boolean): string {
  if (explicit) return `本次提交显式要求${label}`;
  switch (source) {
    case "workflow-step": return `当前工作流的工序打开了${label}（工序开关优先于本书设置）`;
    case "workflow-default": return `本书没设过严格验收，工作流落盘按默认开启${label}`;
    case "book": return `本书设置打开了${label}`;
    default: return `${label}已打开`;
  }
}

async function resolveStorage(options: ChapterCommitOptions): Promise<StorageDatabase> {
  if (options.storage) return options.storage;
  const { getStorageDatabase } = await import("@vivy1024/novelfork-core");
  return getStorageDatabase();
}

/** 卷区间硬拦（只对新章）：章号不在当前卷区间就拒写；查不到卷纲不阻断。 */
async function checkVolumeRange(
  storage: StorageDatabase,
  bookId: string,
  chapterNumber: number,
  logger?: Logger,
): Promise<ChapterCommitError | null> {
  try {
    const { loadCurrentVolumeContext } = await import("./outline-volume.js");
    const volumeContext = loadCurrentVolumeContext(storage, bookId, chapterNumber);
    if (volumeContext.inRange !== false || !volumeContext.current) return null;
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
          : "为什么要看：该章号不属于任何已规划的卷，写下去这一章不受任何卷目标约束，卷纲与正文会彻底脱节。",
        owner
          ? `建议怎么做：用 outline.volume 把《${owner.title}》的 status 设为 active，或修正卷区间后重写本章。`
          : `建议怎么做：用 outline.volume 扩展卷区间覆盖第 ${chapterNumber} 章，或先补一卷再写。`,
      ].join("\n"),
    };
  } catch (err) {
    logger?.warn(`[chapter.commit] Failed to load volume range: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

async function commitChapterUnlocked(
  input: ChapterCommitInput,
  options: ChapterCommitOptions,
): Promise<ChapterCommitResult> {
  const mode: ChapterCommitMode = input.mode ?? "new";
  const { bookId, skipContextGate = false, requireFactCheckPass = false } = input;
  const { logger } = options;
  const sceneSpec = mode === "new" ? input.sceneSpec : undefined;

  if (mode === "new") {
    const specError = validateSceneSpec(sceneSpec);
    if (specError) return specError;
  }
  const requestedChapter = input.chapterNumber ?? (mode === "new" ? sceneSpec?.chapter : undefined);
  if (mode === "revision" && (!Number.isSafeInteger(requestedChapter) || (requestedChapter ?? 0) < 1)) {
    return { ok: false, code: "invalid-input", error: "mode=revision 需要有效的 chapterNumber。" };
  }
  if (typeof input.content !== "string" || input.content.length > MAX_CONTENT_LENGTH) {
    return { ok: false, code: "invalid-input", error: `章节正文必须是长度不超过 ${MAX_CONTENT_LENGTH} 的字符串。` };
  }
  const content = input.content.trim();
  if (!content) {
    return { ok: false, code: "generation-failed", error: "chapter.commit 读到的正文为空；请先用 Write 把本章正文写进目标章节文件再提交。" };
  }

  try {
    const state = createCommitState(options, bookId);
    let book: BookConfig;
    try {
      book = await state.loadBookConfig(bookId);
    } catch {
      // 文件存在却无法解析时，不能说成「书籍不存在」。
      if (await isBookJsonUnreadable(state.bookDir(bookId))) {
        return {
          ok: false,
          code: "book-config-unreadable",
          error: `Book "${bookId}" 的 book.json 无法解析。`,
          summary: "本书的配置文件损坏，无法确认写作设置，已阻止入库。",
          explanation: [
            "发生了什么：本书的 book.json 存在，但内容无法解析为配置。",
            "为什么要看：写作依赖书籍配置（字数目标、平台、门禁开关）；在配置不可读时继续写会绕过这些门禁。",
            "建议怎么做：检查 book.json 是否为合法 JSON（可从备份恢复），修复后重试。",
          ].join("\n"),
        };
      }
      return { ok: false, code: "book-not-found", error: `Book "${bookId}" not found` };
    }

    const bookDir = state.bookDir(bookId);
    const storage = await resolveStorage(options);
    // 写作门禁：调用方显式给出时以它为准；否则「本运行工序开关 > 本书设置 > 默认」（没有进行中的工作流就只看本书设置）。
    const writingGates = resolveWritingGates({
      book: book as BookWritingGateConfig,
      run: findActiveWritingGateRun(storage, options.sessionId, bookId),
    });
    const strictAcceptance = input.strictAcceptance ?? writingGates.strictAcceptance.value;
    const blockUnfulfilledBlueprint = input.blockUnfulfilledBlueprint ?? writingGates.blockUnfulfilledBlueprint.value;
    const chapterNumber = requestedChapter ?? await state.getNextChapterNumber(bookId);

    // 并发保护基线：开头读到的正式稿（含「本来没有这一章」）就是本次写入的前提。
    const resourceService = createWritingResourceService({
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
    const baselineChapter = await resourceService.findAcceptedChapter(bookId, chapterNumber);
    const baseline = chapterFingerprint(baselineChapter);
    if (mode === "revision" && !baselineChapter) {
      return {
        ok: false,
        code: "chapter-not-found",
        error: `第${chapterNumber}章还没有正式稿，不能按改稿提交。新章请用 mode="new"（先预检、提交蓝图）。`,
      };
    }

    const expectedHash = nonEmpty(input.expectedHash);
    const expectedVersion = input.expectedVersion;
    if (expectedHash !== undefined || expectedVersion !== undefined) {
      const versionMismatch = expectedVersion !== undefined && baselineChapter?.version !== expectedVersion;
      const hashMismatch = expectedHash !== undefined && baseline?.hash !== expectedHash;
      if (!baselineChapter || versionMismatch || hashMismatch) {
        return chapterConflictError(chapterNumber, baselineChapter ? "stale" : "missing");
      }
    }

    // 一章只预检一次：新章只验本会话本章的写章记录（预检阻断码快照、召回包），不重跑预检；
    // 再由 commit-gates 复核三项廉价条件。改稿没有写章记录，只跑 book.json 与高风险门。
    const recordVerdict = mode === "new" && !skipContextGate
      ? requireCommitReadyRecord({
          sessionId: options.sessionId,
          bookId,
          chapterNumber,
          bookRoot: bookDir,
          requireBlueprint: false,
          action: "新章入库",
        })
      : undefined;
    const prechecks = await runCommitPrechecks({
      storage,
      bookId,
      bookRoot: bookDir,
      chapterNumber,
      ...(recordVerdict?.ok ? { record: recordVerdict.record } : {}),
      ...(logger ? { logger } : {}),
    });
    if (!prechecks.ok) {
      logger?.warn(`[chapter.commit] commit precheck failed: ${prechecks.code}`);
      return {
        ok: false,
        code: prechecks.code,
        error: prechecks.error,
        summary: prechecks.summary,
        explanation: prechecks.explanation,
        commitGates: prechecks.gates,
      };
    }
    if (recordVerdict && !recordVerdict.ok) {
      logger?.warn(`[chapter.commit] writing session record rejected: ${recordVerdict.reason}`);
      const blocked = recordVerdict.code === "context-not-ready";
      return {
        ok: false,
        code: blocked ? "context-not-ready" : "recall-required",
        error: `第${chapterNumber}章没有保存：${recordVerdict.message}\n${formatAuthorExplanation(recordVerdict.explanation)}`,
        summary: blocked ? "本章最近一次预检未通过，未保存。" : "本章还没有本会话的写前预检记录，未保存。",
        explanation: formatAuthorExplanation(recordVerdict.explanation),
        commitGates: prechecks.gates,
      };
    }
    const recallPack = recordVerdict?.ok ? recordVerdict.record.recall?.pack : undefined;
    const highRiskSoftWarning = prechecks.highRiskWarning ? `提示（不阻断）：${prechecks.highRiskWarning}` : undefined;
    const commitGates = prechecks.gates;

    // 写前召回包超出硬核保护预算时停下报错，不许静默降级。
    const hardOverflow = recallPack ? findHardOverflowWarning(recallPack.diagnostics.warnings) : null;
    if (hardOverflow) {
      logger?.warn(`[chapter.commit] ${hardOverflow}`);
      return {
        ok: false,
        code: "memory-budget-overflow",
        error: hardOverflowExplanation(hardOverflow, "pipeline-write"),
        summary: "写作资料超出召回硬上限，本章未保存。",
      };
    }

    if (mode === "new") {
      const volumeError = await checkVolumeRange(storage, bookId, chapterNumber, logger);
      if (volumeError) return volumeError;
    }

    // 书籍设置是权威字数目标；蓝图是模型产出的规划输入，不能降低或替换它。
    const lengthSpec = buildLengthSpec(book.chapterWordCount, book.language === "en" ? "en" : "zh");

    // 情节点预算仅作节奏参考，不阻断入库。
    let beatBudgetWarning: string | undefined;
    if (sceneSpec?.beatBudget && sceneSpec.beatBudget.length > 0) {
      const budget = checkBeatBudget({ chapterTarget: book.chapterWordCount, beats: sceneSpec.beatBudget });
      if (budget.findings.length > 0) {
        beatBudgetWarning = `情节点预算参考提示（不阻断）：${budget.findings.map((finding) => finding.whatHappened).join(" ")}`;
      }
    }

    const title = nonEmpty(input.title)
      ?? (mode === "new" ? nonEmpty(sceneSpec?.title) : nonEmpty(baselineChapter?.title))
      ?? `第${chapterNumber}章`;
    logger?.info(`[chapter.commit] ${mode} book=${bookId} chapter=${chapterNumber} title="${title}"`);

    // 确定性审计（H2 canon + H7 POV + 软约束）。H2 取数失败只告警（H2 本身只出 soft 提醒，不拒存）。
    let canonEntries: AuditCanonEntry[] = [];
    let registerGuardrail: Parameters<typeof handleChapterAuditV2>[0]["registerGuardrail"] | undefined;
    let registerReport: RegisterGuardrailReport | undefined;
    try {
      canonEntries = await loadChapterCanonEntries(
        storage,
        bookId,
        content,
        sceneSpec?.scenes.flatMap((scene) => scene.characters) ?? [],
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
      registerReport = await runBookRegisterGuardrail({ bookRoot: bookDir, bookId, content, storage });
    } catch (err) {
      logger?.warn(`[chapter.commit] 本章 canon 条目读取失败，设定一致性检查（H2）本次未运行：${err instanceof Error ? err.message : String(err)}`);
    }
    if (!registerReport) {
      registerReport = await runBookRegisterGuardrail({ bookRoot: bookDir, bookId, content, storage: null }).catch(() => undefined);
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
        commitGates,
      };
    }
    // 结算前只跑不依赖章后结算数据的未披露越界；空间 / 数值 / 故事时间改到结算成功后补跑。
    let continuityFindings: AuditContinuityFindingInput[] = [];
    try {
      continuityFindings = await collectContinuityFindings(storage, {
        bookId,
        chapterNumber,
        bookRoot: bookDir,
        content,
        detectors: ["disclosure"],
      });
    } catch (err) {
      logger?.warn(`[chapter.commit] 第 ${chapterNumber} 章未披露设定越界检测失败（不影响保存）：${err instanceof Error ? err.message : String(err)}`);
    }
    // 本书禁用词（本书设置 › 写作参数 › 敏感词）：命中记为 critical 审计问题，
    // 严格验收（或 requireFactCheckPass）拒存；宽松时照常入库并在审计结果里给出修改建议。
    const customSensitiveWords = parseCustomSensitiveWords(book.customSensitiveWords);
    const auditV2 = handleChapterAuditV2({
      bookId,
      chapterNumber,
      content,
      ...(sceneSpec ? { sceneSpec } : {}),
      wordTarget: book.chapterWordCount,
      canonEntries,
      ...(registerGuardrail ? { registerGuardrail } : {}),
      ...(continuityFindings.length > 0 ? { continuityFindings } : {}),
      ...(customSensitiveWords.length > 0 ? { customSensitiveWords } : {}),
    });
    let auditResult: AuditResult = {
      passed: auditV2.passed,
      issues: [...auditV2.hardViolations, ...auditV2.softViolations].map((issue) => ({
        severity: issue.severity === "hard" ? "critical" : "warning",
        category: issue.ruleId,
        description: issue.description,
        suggestion: issue.suggestion ?? "请由当前叙述者根据审计结果修订后重新提交。",
      })),
      summary: auditV2.summary,
    };

    // 蓝图兑现验收（只对新章）：确定性层 + 会话模型逐场判定，结果并入审计，不改正文。
    let blueprintFulfillment: BlueprintFulfillmentReport | undefined;
    if (mode === "new" && sceneSpec) {
      try {
        blueprintFulfillment = await checkBlueprintFulfillment({
          sceneSpec,
          content,
          ...(options.generateText ? { generateText: options.generateText } : {}),
        });
      } catch (err) {
        logger?.warn(`[chapter.commit] 第 ${chapterNumber} 章蓝图兑现验收失败（不影响保存）：${err instanceof Error ? err.message : String(err)}`);
      }
      if (blueprintFulfillment && blueprintFulfillment.issues.length > 0) {
        auditResult = {
          ...auditResult,
          passed: auditResult.passed && !blueprintFulfillment.issues.some((issue) => issue.severity === "critical"),
          issues: [...auditResult.issues, ...blueprintFulfillment.issues],
        };
      }
    }
    // 不自动修订、不做字数硬校验：只统计真实字数用于索引记录。
    const wordCount = countChapterLength(content, lengthSpec.countingMode);
    const length: ChapterLengthData = {
      actual: wordCount,
      target: lengthSpec.target,
      hardMin: lengthSpec.hardMin,
      hardMax: lengthSpec.hardMax,
      countingMode: lengthSpec.countingMode,
    };

    let finalGate = evaluateGate(auditResult.issues);
    let auditIssueCategories = summarizeAuditIssueCategories(auditResult.issues);
    // H2 命中只是关键词级粗筛：按 warning 记、不拒存，但一律送人工复核。
    const canonReviewHits = auditV2.softViolations.filter((issue) => issue.ruleId === "H2");
    let needsHumanReview = finalGate.hasRevisable || canonReviewHits.length > 0;
    // 严格验收（工序开关 > 本书设置；本书没设过时工作流落盘默认打开）：触犯蓝图禁区（S1）拒绝入库，并等价于 requireFactCheckPass。
    if (strictAcceptance && blueprintFulfillment && blueprintFulfillment.counts.violated > 0) {
      const violated = blueprintFulfillment.items.filter((item) => item.verdict === "violated");
      const explanation = [
        `发生了什么：第${chapterNumber}章触犯了 ${violated.length} 条蓝图禁区：${violated.map((item) => `「${item.target}」${item.evidence ? `（正文：「${item.evidence}」）` : ""}`).join("、")}。`,
        `为什么要看：${describeGateSource("严格验收", writingGates.strictAcceptance.source, input.strictAcceptance !== undefined)}，触犯禁区属于必须先改的问题，正文不会保存成正式章节。`,
        "建议怎么做：改掉触犯禁区的段落后重新提交；若作者决定放开这条禁区，先重新提交蓝图（chapter.blueprint）。",
      ].join("\n");
      return {
        ok: false,
        code: "blueprint-forbid-violated",
        error: `第${chapterNumber}章没有保存：触犯蓝图禁区（严格验收）。\n${explanation}`,
        summary: "正文触犯了蓝图禁区，严格验收下未保存。",
        explanation,
        commitGates,
      };
    }
    // 没写到也拦（工序开关 > 本书设置，默认关）：蓝图要求的内容未兑现也拒绝入库；关闭时「未兑现」只是建议修订（S2）。
    if (blockUnfulfilledBlueprint && blueprintFulfillment && blueprintFulfillment.counts.unfulfilled > 0) {
      const unfulfilled = blueprintFulfillment.items.filter((item) => item.verdict === "unfulfilled");
      const explanation = [
        `发生了什么：第${chapterNumber}章有 ${unfulfilled.length} 条蓝图要求没写到：${unfulfilled.map((item) => `${item.sceneIndex > 0 ? `第${item.sceneIndex}场` : "全章"}「${item.target}」${item.reason ? `（${item.reason}）` : ""}`).join("、")}。`,
        `为什么要看：${describeGateSource("「没写到也拦」", writingGates.blockUnfulfilledBlueprint.source, input.blockUnfulfilledBlueprint !== undefined)}，蓝图里定好的内容没落到正文上，正文不会保存成正式章节。`,
        "建议怎么做：按上面逐条把缺的内容补进正文后重新提交；若作者决定这一章改走向，先重新提交蓝图（chapter.blueprint），或请作者在本书设置 / 工作流工序里关掉「没写到也拦」。",
      ].join("\n");
      return {
        ok: false,
        code: "blueprint-unfulfilled",
        error: `第${chapterNumber}章没有保存：蓝图要求的内容没写到（没写到也拦）。\n${explanation}`,
        summary: "正文没写到蓝图要求的内容，已按「没写到也拦」拦下未保存。",
        explanation,
        commitGates,
      };
    }
    // 事实过检：蓝图「未兑现」由上面的「没写到也拦」决定，不在这里拒存。
    const blockingCritical = auditResult.issues.filter((issue) => issue.severity === "critical" && issue.category !== BLUEPRINT_FULFILLMENT_CATEGORY);
    if ((requireFactCheckPass || strictAcceptance) && blockingCritical.length > 0) {
      const remainingFactIssues = selectFactContinuityIssues(blockingCritical).length;
      const blockingCategories = summarizeAuditIssueCategories(blockingCritical);
      return {
        ok: false,
        code: "fact-check-failed",
        error: `${strictAcceptance ? "严格验收" : "requireFactCheckPass"}：仍有 ${blockingCritical.length} 条 critical 问题（其中事实/连续性 ${remainingFactIssues} 条）未清，拒绝保存正式章。类别：${JSON.stringify(blockingCategories.byType)}`,
        commitGates,
      };
    }

    // Writing Skills 门禁只在出口：按启用技能声明的 checks 校验成品，硬性违规拒存。
    let writingSkillWarnings: WritingSkillComplianceWarning[] = [];
    try {
      const compliance = await handleWritingSkillsCheckCompliance(
        {
          bookId,
          chapterNumber,
          content,
          ...(input.loadedSkills ? { loadedSkills: input.loadedSkills } : {}),
        },
        { bookRoot: bookDir },
      );
      if (!compliance.ok) {
        return { ok: false, code: "writing-skill-compliance-failed", error: compliance.summary, commitGates };
      }
      const violations = readWritingSkillViolations(compliance.data);
      const errors = violations.filter((violation) => violation.severity === "error");
      if (errors.length > 0) {
        return {
          ok: false,
          code: "writing-skill-compliance-failed",
          error: `第${chapterNumber}章触发 ${errors.length} 条写作技能硬性违规；未保存正式章节。${errors.map((violation) => ` ${violation.skillName}：${violation.violation}`).join("")}`,
          commitGates,
        };
      }
      writingSkillWarnings = violations.filter((violation) => violation.severity === "warning");
    } catch (error) {
      return {
        ok: false,
        code: "writing-skill-compliance-failed",
        error: `写作技能合规检查失败，拒绝保存正式章节：${error instanceof Error ? error.message : String(error)}`,
        commitGates,
      };
    }

    // 平台发布向单章轻检：默认只提醒。
    const publishWarnings: string[] = [];
    if (finalGate.hasRevisable) publishWarnings.push("审计仍有必须先改或建议修订的问题，建议人工复核后再发布。");
    if (canonReviewHits.length > 0) {
      publishWarnings.push(`正文可能与经纬设定冲突（${canonReviewHits.length} 处，关键词级提示，请人工核对）：`);
      publishWarnings.push(...canonReviewHits.map((issue) => `${issue.location ?? "Canon"}：${issue.description}`));
    }
    for (const violation of writingSkillWarnings) {
      publishWarnings.push(`写作技能「${violation.skillName}」：${violation.violation}`);
    }
    let publishStatus: "ready" | "has-warnings" | "needs-review" | "skipped" = "ready";
    let publishPlatform: string | undefined;
    try {
      const { handlePublishCheck } = await import("./publish-check.js");
      const publishResult = await handlePublishCheck({ bookId, bookRoot: bookDir, chapterNumber, content, storage });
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
      logger?.debug(`[chapter.commit] Publish check skipped: ${publishError instanceof Error ? publishError.message : String(publishError)}`);
    }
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

    // 保存正式章节。
    const chapterId = `chapter:${chapterNumber}`;
    const source = "chapter.commit";
    // 资源行的 source 沿用 pipeline.*：isAiGenerated 据此把叙述者提交的正文标为 AI 产出。
    const resourceSource = "pipeline.write";
    let savedResource: { readonly metadata: Record<string, unknown> } | null | undefined;
    const prose = digestProse(content);
    const metadata = {
      ...(sceneSpec ? { sceneSpec } : {}),
      ...(recallPack ? { narrativeMemoryDiagnostics: recallPack.diagnostics } : {}),
      commitMode: mode,
      auditResult: { passed: auditResult.passed, issueCount: auditResult.issues.length },
      gateResult: { counts: finalGate.counts, hasBlocking: finalGate.hasBlocking, hasRevisable: finalGate.hasRevisable },
      ...(needsHumanReview ? { needsHumanReview: true } : {}),
      length,
      ...(writingSkillWarnings.length > 0 ? { writingSkillWarnings } : {}),
      publishHint,
      generatedAt: new Date().toISOString(),
    };
    try {
      // 「重读 → 比对 → 写入」整段持章节索引锁：作者侧保存同样要拿这把锁。锁可重入。
      // 资源服务的 create/update 内部执行 applyChapterContentChange（写作日志字数增量、审计标记过期）。
      const conflict = await withChapterIndexLock(bookDir, async () => {
        const existing = await resourceService.findAcceptedChapter(bookId, chapterNumber);
        const current = chapterFingerprint(existing);
        if (!sameChapterFingerprint(baseline, current)) {
          return baseline ? (current ? "stale" as const : "missing" as const) : "appeared" as const;
        }
        if (existing) {
          // 改稿不改文件名：只在显式给了新标题时才改标题。
          const titlePatch = mode === "new" || nonEmpty(input.title) ? { title } : {};
          savedResource = await resourceService.update(bookId, existing.id, { ...titlePatch, content, metadata });
        } else {
          savedResource = await resourceService.create(bookId, {
            id: chapterId,
            type: "chapter",
            status: "accepted",
            title,
            content,
            chapterNumber,
            source: resourceSource,
            metadata,
          });
        }
        return null;
      });
      if (conflict) {
        logger?.warn(`[chapter.commit] 第 ${chapterNumber} 章在提交期间被改动（${conflict}），拒绝覆盖。`);
        return chapterConflictError(chapterNumber, conflict);
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      logger?.error(`[chapter.commit] Failed to save formal chapter: ${detail}`);
      return {
        ok: false,
        code: "generation-failed",
        error: `正式章节落盘失败，未返回成功：${detail}`,
        summary: "正式章节保存失败。",
        explanation: "正文未能可靠写入正式章节文件/索引；请修复存储后重试，不能把未落盘结果当作成功。",
      };
    }

    // 提交成功：本会话本章的写章记录作废，同一章下一次写作必须重新预检。
    if (mode === "new") {
      clearWritingSessionRecord({ sessionId: options.sessionId, bookId, chapterNumber, bookRoot: bookDir });
    }

    // 文风金库：留一份 AI 原稿，作者之后的修改与它逐句比对得出人工占比。失败不影响已落盘正文。
    await saveChapterAiDraft(bookDir, { chapterNumber, text: content, source: mode === "new" ? "pipeline.write" : "chapter.write" }).catch((vaultErr: unknown) => {
      logger?.warn?.(`[chapter.commit] 第 ${chapterNumber} 章 AI 原稿未保存（人工占比将无法计算）: ${vaultErr instanceof Error ? vaultErr.message : String(vaultErr)}`);
    });

    // 场景落盘（只对新章）：蓝图转成持久化 narrative_scene；重写同一章只刷新机器产出且作者没动过的场景。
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
        if (!sceneResult.ok) logger?.warn?.(`[chapter.commit] 第 ${chapterNumber} 章场景落盘失败: ${sceneResult.summary}`);
      } catch (sceneErr) {
        logger?.warn?.(`[chapter.commit] 第 ${chapterNumber} 章场景落盘失败: ${sceneErr instanceof Error ? sceneErr.message : String(sceneErr)}`);
      }
    }

    // 章后结算：显式 memory.settle 工具调用。
    const settlementDispatch = await dispatchChapterSettlement({
      chapterNumber,
      title,
      dispatchToolCall: options.dispatchToolCall,
      ...(logger ? { logger } : {}),
    });
    const narrativeSettlement = settlementDispatch.settlement;

    // 结算成功后补跑依赖结算数据的连续性检测；正文已落盘，这里只标人工复核，不拒存。
    let postSettlementContinuity: { readonly status: "ok"; readonly count: number } | { readonly status: "failed"; readonly detail: string } | undefined;
    if (settlementDispatch.ok) {
      try {
        const postFindings = await collectContinuityFindings(storage, {
          bookId,
          chapterNumber,
          bookRoot: bookDir,
          content,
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
                suggestion: issue.suggestion ?? "请由当前叙述者根据审计结果修订后重新提交。",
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
        logger?.warn(`[chapter.commit] 第 ${chapterNumber} 章结算后连续性检测失败（不影响章节）：${detail}`);
      }
    }

    // 审计落盘：明细 + 正文指纹写入 chapter_audit_log。
    try {
      persistChapterAuditLog(storage, { bookId, chapterNumber, auditResult, content });
    } catch (err) {
      logger?.warn(`[chapter.commit] 审计日志落盘失败（不影响章节）：${err instanceof Error ? err.message : String(err)}`);
    }

    const savedPath = typeof savedResource?.metadata.chapterPath === "string" ? savedResource.metadata.chapterPath : undefined;

    // Git 记录：书目录是 Git 仓库时提交本章文件与索引；不是仓库时跳过，失败不影响已保存的正文。
    let gitCommit: AutoCommitBookChapterResult | undefined;
    if (options.autoGitCommit !== false) {
      const relativePaths: string[] = [`${CHAPTERS_DIRECTORY}/index.json`];
      if (savedPath) {
        const normalizedPath = normalizeChapterRelativePath(savedPath);
        relativePaths.unshift(normalizedPath.startsWith(`${CHAPTERS_DIRECTORY}/`) ? normalizedPath : `${CHAPTERS_DIRECTORY}/${normalizedPath}`);
      }
      gitCommit = await autoCommitBookChapter({
        bookRoot: bookDir,
        chapterNumber,
        title,
        wordCount,
        mode,
        ...(input.fromWorkflowRun ? { fromWorkflowRun: true } : {}),
        relativePaths,
      }).catch((error: unknown) => ({
        ok: false,
        status: "failed" as const,
        reason: error instanceof Error ? error.message : String(error),
      }));
    }

    // 入库阶段：逐项由上面真实算出的状态推导，没有依据的阶段不输出。
    const pipelineStages: ChapterCommitStage[] = [
      mode === "revision"
        ? { stage: "写章记录", status: "skipped", detail: "改稿提交不需要预检记录" }
        : skipContextGate
          ? { stage: "写章记录", status: "skipped", detail: "这次按调用方要求跳过了写章记录核验" }
          : { stage: "写章记录", status: "ok", detail: "本会话预检通过、蓝图已提交" },
      ...(sceneSpec
        ? [beatBudgetWarning
            ? { stage: "情节点预算", status: "warning" as const, detail: beatBudgetWarning }
            : { stage: "情节点预算", status: "ok" as const, ...(sceneSpec.beatBudget ? { detail: `${sceneSpec.beatBudget.length} 个情节点` } : {}) }]
        : []),
      { stage: "正文接收", status: "ok", detail: `${wordCount}${lengthSpec.countingMode === "en_words" ? " words" : "字"}（目标 ${lengthSpec.target}）` },
      {
        stage: "一致性审计",
        status: auditResult.passed ? "ok" : "warning",
        detail: `严重 ${auditIssueCategories.critical} / 提醒 ${auditIssueCategories.warning} / 备忘 ${auditIssueCategories.info}`,
      },
      ...(blueprintFulfillment
        ? [{
            stage: "蓝图兑现",
            status: (blueprintFulfillment.counts.violated > 0 || blueprintFulfillment.counts.unfulfilled > 0
              ? "warning"
              : blueprintFulfillment.modelLayer.status === "ran" ? "ok" : "warning") as ChapterCommitStage["status"],
            detail: [blueprintFulfillment.summary, blueprintFulfillment.modelLayer.note].filter(Boolean).join("；"),
          }]
        : []),
      {
        stage: "严重度门禁",
        status: needsHumanReview ? "warning" : "ok",
        detail: `必须先改 ${finalGate.counts.S1} / 建议修订 ${finalGate.counts.S2}`,
      },
      writingSkillWarnings.length > 0
        ? { stage: "技能合规", status: "warning", detail: `${writingSkillWarnings.length} 条技能提醒` }
        : { stage: "技能合规", status: "ok" },
      {
        stage: "发布检查",
        status: publishHint.status === "skipped" ? "skipped" : publishHint.status === "ready" ? "ok" : "warning",
        detail: [
          publishHint.platform ? `平台 ${publishHint.platform}` : undefined,
          publishHint.status === "ready" ? "可以发布"
            : publishHint.status === "has-warnings" ? "有提醒"
            : publishHint.status === "needs-review" ? "需要复核"
            : "本次未检查",
        ].filter(Boolean).join(" · "),
      },
      { stage: "正文落盘", status: "ok", detail: `第${chapterNumber}章已保存` },
      {
        stage: "章后结算",
        status: settlementDispatch.ok ? "ok" : "failed",
        detail: settlementDispatch.ok
          ? "本章记忆已跟上"
          : (isAuthorFacingDetail(settlementDispatch.summary) ? settlementDispatch.summary : "章后记忆没写上"),
      },
      postSettlementContinuity
        ? postSettlementContinuity.status === "ok"
          ? {
              stage: "结算后连续性体检",
              status: postSettlementContinuity.count > 0 ? "warning" : "ok",
              detail: postSettlementContinuity.count > 0
                ? `空间 / 数值 / 故事时间发现 ${postSettlementContinuity.count} 处可能矛盾，已并入审计`
                : "空间 / 数值 / 故事时间未发现矛盾",
            }
          : { stage: "结算后连续性体检", status: "failed", detail: "这次没跑完，可在「叙事体检」里手动再查" }
        : { stage: "结算后连续性体检", status: "skipped", detail: "章后结算未成功，空间 / 数值 / 故事时间这次没查" },
    ];

    const contextSources = recallContextSources(recallPack);
    return {
      ok: true,
      mode,
      bookId,
      prose,
      ...(savedPath ? { path: savedPath } : {}),
      title,
      wordCount,
      length,
      chapterNumber,
      chapterId,
      auditResult,
      auditIssueCategories,
      publishHint,
      ...(contextSources ? { contextSources } : {}),
      commitGates,
      ...(blueprintFulfillment
        ? {
            blueprintFulfillment: {
              items: blueprintFulfillment.items,
              counts: blueprintFulfillment.counts,
              modelLayer: blueprintFulfillment.modelLayer,
              summary: blueprintFulfillment.summary,
            },
          }
        : {}),
      strictAcceptance,
      blockUnfulfilledBlueprint,
      pipelineStages,
      ...(needsHumanReview ? { needsHumanReview: true } : {}),
      ...(narrativeSettlement ? { narrativeSettlement } : {}),
      settlementDispatch,
      ...(settlementDispatch.ok ? {} : { settlementError: composeAuthorSettlementError(settlementDispatch) }),
      ...(gitCommit ? { gitCommit } : {}),
      artifact: {
        id: chapterId,
        kind: "chapter",
        title,
        openInCanvas: true,
        resourceRef: { kind: "chapter", id: chapterId, bookId, chapterNumber, title },
        metadata: { bookId, chapterNumber, source, mode, auditIssueCategories, publishHint },
      },
    };
  } catch (err) {
    return { ok: false, code: "generation-failed", error: `章节入库失败: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * 书级写锁包住从取章号到正式章节保存、章后结算派发的完整临界区。
 * 锁竞争/获取失败返回机器可判断的 book-locked。
 */
export async function commitChapter(
  input: ChapterCommitInput,
  options: ChapterCommitOptions,
): Promise<ChapterCommitResult> {
  const state = createCommitState(options, input.bookId);
  let release: (() => Promise<void>) | undefined;
  try {
    release = await state.acquireBookLock(input.bookId);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    options.logger?.warn(`[chapter.commit] book lock acquisition failed: ${detail}`);
    return {
      ok: false,
      code: "book-locked",
      error: detail,
      summary: "本书正在被另一写入任务使用，未保存章节。",
    };
  }

  try {
    return await commitChapterUnlocked(input, options);
  } finally {
    if (release) {
      try {
        await release();
      } catch (error) {
        options.logger?.warn(`[chapter.commit] book lock release failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
