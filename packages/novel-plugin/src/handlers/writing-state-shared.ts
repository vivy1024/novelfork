/**
 * 前后端共享的写章状态纯类型与叙述者提示词渲染器（零 Node 依赖，浏览器 Bundle 可直接安全引入）。
 */

import { toWireToolName } from "../engine/workflows/run-brief.js";
import type { BeatBudgetItem } from "./beat-budget.js";

export type ChapterWritingIntent = "new" | "continue" | "revise";
export type ChapterWritingCommitMode = "new" | "revision";
export type ChapterWritingStage =
  | "prep"
  | "blueprint-pending"
  | "blueprint-approved"
  | "draft-saved"
  | "committed"
  | "settling"
  | "settled"
  | "settle-failed";

export type ChapterSettlementViewStatus =
  | "settled"
  | "stale"
  | "never-settled"
  | "settling"
  | "settle-failed";

export interface ChapterSettlementErrorInfo {
  readonly step: string;
  readonly code: string;
  readonly message: string;
  readonly failedAt: string;
}

export interface ChapterWritingState {
  readonly chapterNumber: number;
  readonly title: string | null;
  readonly chapterPath: string | null;
  readonly suggestedChapterPath: string;
  readonly intent: ChapterWritingIntent;
  readonly commitMode: ChapterWritingCommitMode;
  readonly requiresConfirmation: boolean;
  readonly confirmationReasons: readonly string[];
  readonly existingWordCount: number;
  readonly targetWordCount: number;
  /** 已正式入库或结算；纯磁盘补登记不算。 */
  readonly isIndexed: boolean;
  readonly stage: ChapterWritingStage;
  readonly settlementStatus: ChapterSettlementViewStatus;
  readonly settledAt: string | null;
  readonly settlementError: ChapterSettlementErrorInfo | null;
  readonly auditStale: boolean;
  readonly readyPrompt: string;
  /**
   * 蓝图来自哪里：this-session = 本会话写章记录；some-session = 无会话视图（Studio）看到某个会话
   * 已有待提交蓝图，只作显示，不据此放行提交。没有蓝图时缺省。
   */
  readonly blueprintSource?: "this-session" | "some-session";
}

export interface ChapterWritingStateSummaryItem {
  readonly chapterNumber: number;
  readonly title: string;
  readonly chapterPath: string;
  readonly wordCount: number;
  /** 已正式入库或结算；纯磁盘补登记不算。 */
  readonly isIndexed: boolean;
  readonly intent: ChapterWritingIntent;
  readonly commitMode: ChapterWritingCommitMode;
  readonly stage: ChapterWritingStage;
  readonly settlementStatus: ChapterSettlementViewStatus;
  readonly settledAt: string | null;
  readonly settlementError: ChapterSettlementErrorInfo | null;
}

export interface BookWritingStateSummary {
  readonly bookId: string;
  readonly writtenChapterCount: number;
  readonly nextChapterNumber: number;
  readonly targetWordCount: number;
  readonly chapters: readonly ChapterWritingStateSummaryItem[];
}

export interface NarratorDispatchExtras {
  readonly mode?: "blueprint" | "chapter";
  readonly directive?: string;
  readonly acceptFocusDefault?: boolean;
  readonly beatBudget?: readonly BeatBudgetItem[];
  readonly pinnedMechanismIds?: readonly string[];
  readonly pinnedSampleIds?: readonly string[];
  readonly infoAnchors?: readonly string[];
}

function normalizeStringList(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  return [...new Set(values.map((item) => item.trim()).filter(Boolean))];
}

function beatBudgetLines(beats: readonly BeatBudgetItem[] | undefined): string[] {
  if (!beats || beats.length === 0) return [];
  return [
    "",
    `我已经排好本章 ${beats.length} 个情节点的字数预算，请原样传入 ${toWireToolName("chapter.blueprint")} 的 sceneSpec.beatBudget 参数，不要另拟一套：`,
    "```json",
    JSON.stringify(beats, null, 2),
    "```",
  ];
}

function structuredPrepLines(extras: NarratorDispatchExtras): string[] {
  const pinnedMechanismIds = normalizeStringList(extras.pinnedMechanismIds);
  const pinnedSampleIds = normalizeStringList(extras.pinnedSampleIds);
  const infoAnchors = normalizeStringList(extras.infoAnchors);
  if (pinnedMechanismIds.length === 0 && pinnedSampleIds.length === 0 && infoAnchors.length === 0) {
    return [];
  }

  const lines: string[] = [
    "",
    "【筹备台结构化直通参数（调用工具时请原样传入，并按高密度施工控制卡产出 microBeats + infoPayloads + reactionPairs）】",
  ];
  if (pinnedSampleIds.length > 0) {
    lines.push(
      `- 调用 ${toWireToolName("chapter.preflight")} 时原样传入 \`pinnedSampleIds\`：${JSON.stringify(pinnedSampleIds)}`,
    );
  }
  if (pinnedMechanismIds.length > 0) {
    lines.push(
      `- 调用 ${toWireToolName("chapter.blueprint")} 时原样传入 \`pinnedMechanismIds\`：${JSON.stringify(pinnedMechanismIds)}`,
    );
  }
  if (infoAnchors.length > 0) {
    lines.push(
      `- 调用 ${toWireToolName("chapter.blueprint")} 时原样传入 \`infoAnchors\`：${JSON.stringify(infoAnchors)}`,
    );
  }
  lines.push(
    `- 提交 ${toWireToolName("chapter.blueprint")} 的每个场景请包含 \`microBeats\`（因果小节拍）与 \`infoPayloads\`（具体信息增量/物证/规则细节），杜绝空洞大词与环境描写注水。`,
  );
  return lines;
}

/**
 * 统一拼装给叙述者的派单指令，按 intent / commitMode / requiresConfirmation 精准分流。
 */
export function renderNarratorDispatchMessage(
  state: Pick<
    ChapterWritingState,
    | "chapterNumber"
    | "chapterPath"
    | "suggestedChapterPath"
    | "intent"
    | "commitMode"
    | "requiresConfirmation"
    | "confirmationReasons"
    | "existingWordCount"
    | "targetWordCount"
  >,
  extras: NarratorDispatchExtras = {},
): string {
  const chapterLabel = state.chapterNumber > 0 ? `第 ${state.chapterNumber} 章` : "下一章";
  const directive = (extras.directive ?? "").trim();
  const accept = extras.acceptFocusDefault ? "（已确认采用当前焦点的默认目标）" : "";
  const goalLine = directive ? `本章目标/修改要求：${directive}${accept}` : `本章目标：按当前大纲焦点推进${accept}`;
  const beats = beatBudgetLines(extras.beatBudget);
  const prep = structuredPrepLines(extras);
  const targetPath = state.chapterPath ?? state.suggestedChapterPath;

  if (extras.mode === "blueprint") {
    return [
      `请为${chapterLabel}生成场景蓝图，先不要直接改动或落盘正文。`,
      goalLine,
      `流程：${toWireToolName("chapter.preflight")} 通过后调用 ${toWireToolName("chapter.blueprint")}；蓝图给我确认后再动笔。`,
      ...beats,
      ...prep,
    ].join("\n");
  }

  const confirmNote = state.requiresConfirmation
    ? `确认门禁：当前章节需作者确认（${state.confirmationReasons.join("；") || "关键节点确认"}），出完蓝图或修改方案后先向我确认再正式落盘。`
    : "确认门禁：无需中途停顿向我二次确认蓝图，校验通过后直接完成落盘与结算。";

  if (state.intent === "revise" && state.commitMode === "new") {
    return [
      `请检查${chapterLabel}的待提交初稿（当前磁盘已有 ${state.existingWordCount} 字，文件：\`${targetPath}\`）。`,
      goalLine,
      confirmNote,
      `流程：先读取 \`${targetPath}\` 现有全文，必要时用原生 Edit 定向调整，不重写已有正文 → 调用 ${toWireToolName("chapter.commit")}（\`mode=new\`，\`filePath="${targetPath}"\`）完成首次入库与章后结算。`,
      ...beats,
      ...prep,
    ].join("\n");
  }

  if (state.intent === "revise") {
    return [
      `请修订${chapterLabel}的已有正文（当前磁盘已有 ${state.existingWordCount} 字，文件：\`${targetPath}\`）。`,
      goalLine,
      confirmNote,
      `流程：先读取 \`${targetPath}\` 现有全文与 ${toWireToolName("chapter.preflight")} 上下文 → 用原生 Edit 定向修订（严禁无故丢弃未提及的已有段落或把整章当空白新章重写） → 调用 ${toWireToolName("chapter.commit")}（\`mode=revision\`，\`filePath="${targetPath}"\`）完成入库与章后重新结算。`,
      ...beats,
      ...prep,
    ].join("\n");
  }

  if (state.intent === "continue") {
    return [
      `请续写${chapterLabel}的已有残稿（当前磁盘已有 ${state.existingWordCount} 字，目标约 ${state.targetWordCount} 字，文件：\`${targetPath}\`）。`,
      goalLine,
      confirmNote,
      `流程：先完整读取 \`${targetPath}\` 已写段落与 ${toWireToolName("chapter.preflight")} 上下文（严禁推翻或覆盖已写前文） → 顺着现有末尾自然续写至目标篇幅 → 调用 ${toWireToolName("chapter.commit")}（\`mode=${state.commitMode}\`，\`filePath="${targetPath}"\`）完成入库与章后结算。`,
      ...beats,
      ...prep,
    ].join("\n");
  }

  return [
    `请新写${chapterLabel}的正文（目标约 ${state.targetWordCount} 字）。`,
    goalLine,
    confirmNote,
    `流程：${toWireToolName("chapter.preflight")} → ${toWireToolName("chapter.blueprint")} → 原生 Write 按预检返回的 \`${targetPath}\` 写入章节文件 → ${toWireToolName("chapter.commit")}（\`mode=new\`，\`filePath="${targetPath}"\`）。预检不通过就停下告诉我缺什么，不要先写。`,
    ...beats,
    ...prep,
  ].join("\n");
}

/** 从预检响应中安全提取服务端 writingState。 */
export function extractWritingStateFromPreflight(raw: unknown): ChapterWritingState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const root = obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)
    ? (obj.data as Record<string, unknown>)
    : obj;
  const ws = root.writingState;
  if (!ws || typeof ws !== "object" || Array.isArray(ws)) return null;
  const r = ws as Record<string, unknown>;
  if (typeof r.chapterNumber !== "number") return null;
  const intent = r.intent === "revise" || r.intent === "continue" ? r.intent : "new";
  const commitMode = r.commitMode === "revision" ? "revision" : "new";
  return {
    chapterNumber: r.chapterNumber,
    title: typeof r.title === "string" ? r.title : null,
    chapterPath: typeof r.chapterPath === "string" ? r.chapterPath : null,
    suggestedChapterPath: typeof r.suggestedChapterPath === "string"
      ? r.suggestedChapterPath
      : `chapters/${String(r.chapterNumber).padStart(4, "0")}_第${r.chapterNumber}章.md`,
    intent,
    commitMode,
    requiresConfirmation: Boolean(r.requiresConfirmation),
    confirmationReasons: Array.isArray(r.confirmationReasons)
      ? r.confirmationReasons.filter((item): item is string => typeof item === "string")
      : [],
    existingWordCount: typeof r.existingWordCount === "number" ? r.existingWordCount : 0,
    targetWordCount: typeof r.targetWordCount === "number" ? r.targetWordCount : 3000,
    isIndexed: Boolean(r.isIndexed),
    stage: (typeof r.stage === "string" ? r.stage : "prep") as ChapterWritingStage,
    settlementStatus: (typeof r.settlementStatus === "string" ? r.settlementStatus : "never-settled") as ChapterSettlementViewStatus,
    settledAt: typeof r.settledAt === "string" ? r.settledAt : null,
    settlementError: r.settlementError && typeof r.settlementError === "object"
      ? (r.settlementError as ChapterSettlementErrorInfo)
      : null,
    auditStale: Boolean(r.auditStale),
    readyPrompt: typeof r.readyPrompt === "string" ? r.readyPrompt : "",
  };
}
