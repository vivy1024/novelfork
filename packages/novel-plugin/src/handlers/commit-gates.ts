/**
 * 入库门禁（commit-gates）：chapter.commit 两种模式共用的一处门禁。
 *
 * 一章只跑一次完整预检（chapter.preflight，结果存进写章记录）。提交时不再重跑预检，
 * 只重新检查三个廉价、可能在写作期间变化的条件：
 * 1. book.json 仍可读（被占用 / 损坏时连字数目标与门禁开关都无从判定）；
 * 2. 高风险待确认门：确有未处理的高风险事件只作软提醒；存储读不出 fail-closed 阻断；
 * 3. 本章召回依赖的结算是否被改稿作废（只对带写章记录的新章）：预检时记下的结算基线与现在不一致，
 *    说明写作期间有旧章被改稿或重新结算，召回包已过期，要求重新预检。
 *
 * 高风险门禁此前在 pipeline 与 chapter-write 各写一遍，现在只在这里调用 high-risk-pending-gate。
 * 每项结果都进 gates 列表，作为结果卡「本次门禁」一栏的唯一来源。
 */
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import {
  checkBookConfigReadability,
  explainUnreadableBookConfig,
  isUnreadableBookConfig,
} from "./book-config-readable.js";
import { formatAuthorExplanation, type DiagnosticExplanation } from "./diagnostic-explanation.js";
import { checkHighRiskPendingBeforeWrite } from "./high-risk-pending-gate.js";
import { computeSettlementBasis, fingerprintBookConfig, type WritingSessionRecord } from "./writing-session-record.js";
import { readInvalidSettlementChapters } from "../engine/narrative-memory/settlement-freshness.js";

export type CommitGateId = "session-record" | "book-config" | "high-risk" | "settlement-freshness";

export interface CommitGateItem {
  readonly id: CommitGateId;
  readonly label: string;
  readonly status: "ok" | "warning" | "failed" | "skipped";
  readonly detail?: string;
}

export type CommitPrecheckResult =
  | {
      readonly ok: true;
      readonly gates: readonly CommitGateItem[];
      /** 高风险待确认事件的软提醒（不阻断）。 */
      readonly highRiskWarning?: string;
      /** 书籍配置在预检后改过（只提醒）。 */
      readonly bookConfigChanged?: boolean;
    }
  | {
      readonly ok: false;
      readonly gates: readonly CommitGateItem[];
      readonly code: "book-config-unreadable" | "high-risk-pending" | "recall-outdated";
      readonly error: string;
      readonly summary: string;
      /** 三段式说明（已格式化为作者可读文本）。 */
      readonly explanation: string;
      readonly explanationParts?: DiagnosticExplanation;
    };

export const COMMIT_GATE_LABELS: Readonly<Record<CommitGateId, string>> = {
  "session-record": "写章记录",
  "book-config": "书籍配置可读",
  "high-risk": "高风险待确认",
  "settlement-freshness": "召回依赖的结算",
};

function gate(id: CommitGateId, status: CommitGateItem["status"], detail?: string): CommitGateItem {
  return { id, label: COMMIT_GATE_LABELS[id], status, ...(detail ? { detail } : {}) };
}

/**
 * 提交前三项廉价复核。record 只在新章（mode=new）传入：它带预检时的书籍配置指纹与结算基线；
 * 改旧章没有写章记录，不做结算基线复核。
 */
export async function runCommitPrechecks(input: {
  readonly storage: StorageDatabase;
  readonly bookId: string;
  readonly bookRoot: string;
  readonly chapterNumber: number;
  readonly record?: WritingSessionRecord;
  readonly logger?: { warn(message: string, meta?: unknown): void; error(message: string, meta?: unknown): void };
}): Promise<CommitPrecheckResult> {
  const gates: CommitGateItem[] = [];
  if (input.record) {
    gates.push(gate("session-record", "ok", `预检于 ${new Date(input.record.preflightAt).toLocaleTimeString("zh-CN", { hour12: false })}，蓝图 v${input.record.blueprintVersion}`));
  }

  // 1. book.json 可读
  const readability = await checkBookConfigReadability(input.bookRoot);
  if (isUnreadableBookConfig(readability)) {
    const parts = explainUnreadableBookConfig(readability);
    const explanation = formatAuthorExplanation(parts);
    gates.push(gate("book-config", "failed", readability.status === "busy" ? "被占用或无权限" : "内容损坏"));
    return {
      ok: false,
      gates,
      code: "book-config-unreadable",
      error: `book.json 读不出，未保存第${input.chapterNumber}章。\n${explanation}`,
      summary: "本书的配置文件读不出，无法确认写作设置，已阻止入库。",
      explanation,
      explanationParts: parts,
    };
  }
  let bookConfigChanged = false;
  if (input.record?.bookConfigFingerprint) {
    const current = await fingerprintBookConfig(input.bookRoot);
    bookConfigChanged = current !== null && current !== input.record.bookConfigFingerprint;
  }
  gates.push(gate("book-config", bookConfigChanged ? "warning" : "ok", bookConfigChanged ? "预检后书籍配置有改动（不阻断）" : undefined));

  // 2. 高风险待确认门（唯一调用点）
  let highRiskWarning: string | undefined;
  const highRisk = checkHighRiskPendingBeforeWrite(input.bookId, {
    storage: input.storage,
    chapterNumber: input.chapterNumber,
    ...(input.logger ? { logger: input.logger } : {}),
  });
  if (highRisk?.kind === "check-failed") {
    gates.push(gate("high-risk", "failed", "叙事记忆存储读不出"));
    return {
      ok: false,
      gates,
      code: "high-risk-pending",
      error: `${highRisk.summary}\n${highRisk.explanation}`,
      summary: highRisk.summary,
      explanation: highRisk.explanation,
    };
  }
  if (highRisk?.kind === "events-pending") {
    highRiskWarning = highRisk.summary;
    gates.push(gate("high-risk", "warning", highRisk.summary));
  } else {
    gates.push(gate("high-risk", "ok"));
  }

  // 3. 召回依赖的结算（只对带写章记录的新章）
  const basis = input.record?.settlementBasis;
  if (!input.record) {
    gates.push(gate("settlement-freshness", "skipped", "改旧章不依赖写前召回"));
  } else if (!basis) {
    gates.push(gate("settlement-freshness", "skipped", "写章记录没有结算基线"));
  } else {
    let invalid: readonly number[] = [];
    try {
      invalid = await readInvalidSettlementChapters(input.storage, input.bookId, input.bookRoot);
    } catch (error) {
      input.logger?.warn("[commit-gates] 结算新鲜度读取失败，按基线变化处理", { detail: error instanceof Error ? error.message : String(error) });
      invalid = [...basis.invalidChapters, -1];
    }
    const current = computeSettlementBasis(input.storage, input.bookId, input.chapterNumber, invalid);
    if (current.fingerprint !== basis.fingerprint) {
      const before = new Set(basis.invalidChapters);
      const newlyInvalid = current.invalidChapters.filter((chapter) => chapter > 0 && !before.has(chapter));
      const what = newlyInvalid.length > 0
        ? `写第${input.chapterNumber}章期间，第 ${newlyInvalid.join("、")} 章的正文被改过，原先的章后结算已作废。`
        : `写第${input.chapterNumber}章期间，本章之前有章节被改稿提交或重新结算，叙事记忆已与预检时不同。`;
      const parts: DiagnosticExplanation = {
        whatHappened: what,
        whyItMatters: "本章正文是按预检时的召回包写的；前文记忆变了，召回包里的人物状态、伏笔与前情可能已经过期，直接入库容易写出与改稿后前文矛盾的内容。",
        suggestedAction: `${newlyInvalid.length > 0 ? `先结算改过的章节（memory.settle），再` : ""}重新调用 chapter.preflight（chapterNumber=${input.chapterNumber}）拿新的召回包核对正文，必要时修改后再提交；已提交的蓝图会保留，不必重审。`,
      };
      const explanation = formatAuthorExplanation(parts);
      gates.push(gate("settlement-freshness", "failed", newlyInvalid.length > 0 ? `第 ${newlyInvalid.join("、")} 章结算已作废` : "前文结算有变化"));
      return {
        ok: false,
        gates,
        code: "recall-outdated",
        error: `第${input.chapterNumber}章没有保存：写前召回已过期。\n${explanation}`,
        summary: "写作期间前文记忆有变化，召回已过期，请重新预检。",
        explanation,
        explanationParts: parts,
      };
    }
    gates.push(gate("settlement-freshness", "ok"));
  }

  return {
    ok: true,
    gates,
    ...(highRiskWarning ? { highRiskWarning } : {}),
    ...(bookConfigChanged ? { bookConfigChanged } : {}),
  };
}
