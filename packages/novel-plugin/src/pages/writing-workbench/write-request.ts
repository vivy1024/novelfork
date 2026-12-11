/**
 * 把「生成蓝图 / 写章」按钮翻译成给叙述者的明确指令。
 *
 * 纪律：
 * - 当服务端已返回 writingState 时，统一复用 renderNarratorDispatchMessage（与服务端 readyPrompt 同源），
 *   按 intent（new / continue / revise）与 commitMode（new / revision）派单，绝不把已有成稿硬编码为 mode=new。
 * - 无 writingState（旧快照或离线回退）时保持兼容的新章派单格式。
 */

import type { BeatBudgetItem } from "../../handlers/beat-budget";
import {
  renderNarratorDispatchMessage,
  type ChapterWritingState,
} from "../../handlers/writing-state-shared";
import { toWireToolName } from "../../engine/workflows/run-brief";

export interface WriteRequestPayload {
  readonly mode: "blueprint" | "chapter";
  readonly chapterNumber: number;
  readonly directive: string;
  readonly acceptFocusDefault: boolean;
  /** 服务端推导的权威写章状态；传入后自动分流新写 / 续写 / 修订。 */
  readonly writingState?: ChapterWritingState | null;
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

function structuredPrepLines(payload: WriteRequestPayload): string[] {
  const pinnedMechanismIds = normalizeStringList(payload.pinnedMechanismIds);
  const pinnedSampleIds = normalizeStringList(payload.pinnedSampleIds);
  const infoAnchors = normalizeStringList(payload.infoAnchors);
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

/** 生成发给叙述者的消息文本。 */
export function buildWriteRequestMessage(payload: WriteRequestPayload): string {
  if (payload.writingState && payload.writingState.chapterNumber === payload.chapterNumber) {
    return renderNarratorDispatchMessage(payload.writingState, {
      mode: payload.mode,
      directive: payload.directive,
      acceptFocusDefault: payload.acceptFocusDefault,
      ...(payload.beatBudget ? { beatBudget: payload.beatBudget } : {}),
      ...(payload.pinnedMechanismIds ? { pinnedMechanismIds: payload.pinnedMechanismIds } : {}),
      ...(payload.pinnedSampleIds ? { pinnedSampleIds: payload.pinnedSampleIds } : {}),
      ...(payload.infoAnchors ? { infoAnchors: payload.infoAnchors } : {}),
    });
  }

  const chapter = payload.chapterNumber > 0 ? `第 ${payload.chapterNumber} 章` : "下一章";
  const directive = payload.directive.trim();
  const accept = payload.acceptFocusDefault ? "（已确认采用当前焦点的默认目标）" : "";
  const beats = beatBudgetLines(payload.beatBudget);
  const prep = structuredPrepLines(payload);

  if (payload.mode === "blueprint") {
    return [
      `请为${chapter}生成场景蓝图，先不要写正文。`,
      `本章目标：${directive}${accept}`,
      `流程：${toWireToolName("chapter.preflight")} 通过后调用 ${toWireToolName("chapter.blueprint")}；蓝图给我确认后再写正文。`,
      ...beats,
      ...prep,
    ].join("\n");
  }

  return [
    `请写${chapter}的正文。`,
    `本章目标：${directive}${accept}`,
    `流程：${toWireToolName("chapter.preflight")} → ${toWireToolName("chapter.blueprint")} → 原生 Write 按预检返回的 targetChapterPath 写入章节文件 → ${toWireToolName("chapter.commit")}（mode=new，filePath 为刚写入的章节相对路径）。预检不通过就停下告诉我缺什么，不要先写。`,
    ...beats,
    ...prep,
  ].join("\n");
}
