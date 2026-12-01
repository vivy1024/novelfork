/**
 * 叙述者侧的三个工作流工具：取当前工序、提交工序产物、报告阻塞。
 *
 * 运行由「可信书籍绑定 + 宿主注入的会话 id（= narratorId）」定位，模型输入里
 * 不含运行 id、书籍或叙述者标识。模型只能交候选、报阻塞，不能推进或结束运行——
 * 那是状态机与作者的事。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { getStorageDatabase } from "@vivy1024/novelfork-core";
import type { RuntimeToolResult, ToolExecutionContext } from "@vivy1024/novelfork-core/plugins";
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { delegableTemplatesForStep, isNovelSubagentTemplateId, subagentTemplateNameZh } from "../engine/agents/roster.js";
import { readCustomSubagents } from "../engine/agents/custom-subagents.js";
import {
  CHAPTERS_DIRECTORY,
  chapterRelativePath,
  chapterTitleFromContent,
  listChapterFiles,
  normalizeChapterRelativePath,
  parseChapterFileName,
} from "../engine/writing-resource/chapter-layout.js";
import { createChapterFileResolver } from "../engine/writing-resource/chapter-path-guard.js";
import { resolveChapterVolumeDirectory } from "./outline-volume.js";
import type { ChapterLengthRule } from "./chapter-length-check.js";
import { loadPacingProfile } from "../engine/pacing-profile/resolve.js";
import { pacingChapters } from "../engine/pacing-profile/profile.js";
import { buildDelegatedStepBrief, buildWorkflowRunBrief } from "../engine/workflows/run-brief.js";
import { checkWorkflowDraftFilePath } from "../engine/workflows/draft-write-scope.js";
import {
  approveWorkflowStep,
  cancelWorkflowRun,
  getApprovedProse,
  jumpWorkflowStep,
  pauseWorkflowRun,
  rejectWorkflowStep,
  reportWorkflowBlocker,
  resumeWorkflowRun,
  retryWorkflowStep,
  submitWorkflowStepOutput,
} from "../engine/workflows/run-service.js";
import {
  getActiveWorkflowRunForNarrator,
  getLatestApprovedCandidate,
  getLatestCandidateOfKind,
  getWorkflowRun,
  listWorkflowRunCandidates,
  listWorkflowRunsForBook,
  type WorkflowCandidateRecord,
  type WorkflowRunRecord,
  type WorkflowStoreResult,
} from "../engine/workflows/run-store.js";
import { runningSteps, type WorkflowRunStatus, type WorkflowStepStatus } from "../engine/workflows/run-state-machine.js";
import type { TrustedRuntimeBookBinding } from "./runtime-domain-tools.js";

export const WORKFLOW_RUN_TOOL_NAMES = [
  "workflow.step",
] as const;

/** 进度卡（Studio `workflow` 渲染器）的状态口径。 */
const CARD_RUN_STATUS: Record<WorkflowRunStatus, string> = {
  running: "running",
  awaiting_approval: "approval-pending",
  paused: "paused",
  blocked: "failed",
  done: "completed",
  cancelled: "stopped",
};

/** 推算工作流当前章节的目标草稿相对路径（chapters/卷XX/XXXX_标题.md），优先复用磁盘已有章文件。 */
async function resolveWorkflowTargetChapterPath(
  storage: StorageDatabase,
  binding: TrustedRuntimeBookBinding,
  run: WorkflowRunRecord,
  preferredTitle?: string,
): Promise<string> {
  const existingFiles = await listChapterFiles(binding.root).catch(() => []);
  const existing = existingFiles.find((file) => file.number === run.chapterNumber);
  if (existing) return existing.relativePath;
  const approvedSpec = getLatestApprovedCandidate(storage, run.id, "scene-spec");
  const specObj = approvedSpec?.payload && typeof approvedSpec.payload === "object"
    ? (approvedSpec.payload as { sceneSpec?: { title?: unknown } }).sceneSpec
    : undefined;
  const specTitle = typeof specObj?.title === "string" ? specObj.title.trim() : "";
  const title = preferredTitle?.trim() || specTitle || `第${run.chapterNumber}章`;
  const volDir = resolveChapterVolumeDirectory(storage, run.bookId, run.chapterNumber);
  return `${CHAPTERS_DIRECTORY}/${chapterRelativePath(volDir, run.chapterNumber, title)}`;
}

/**
 * 方案 1（统一流式写盘）：
 * - 当 submit(kind="prose") 传入 filePath（不重复传 content）时，自动从磁盘读取草稿正文补齐 content，
 *   并保留 filePath 供下游审校与最终 chapter.commit 定位；
 * - 当 submit(kind="prose") 仅传入 content（兼容既有调用与旧测试）时，顺带镜像写入磁盘草稿文件，
 *   让编辑器立即呈现未入库草稿（uncommitted），作者可直接审阅与手改。
 */
async function hydrateOrMirrorWorkflowProsePayload(
  storage: StorageDatabase,
  binding: TrustedRuntimeBookBinding,
  run: WorkflowRunRecord,
  rawPayload: unknown,
): Promise<{ readonly ok: true; readonly payload: unknown } | { readonly ok: false; readonly result: RuntimeToolResult }> {
  if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
    return { ok: true, payload: rawPayload };
  }
  const body = rawPayload as Record<string, unknown>;
  const rawContent = typeof body.content === "string" ? body.content : "";
  const rawFilePath = typeof body.filePath === "string" ? body.filePath.trim() : "";
  const chaptersDir = join(binding.root, CHAPTERS_DIRECTORY);
  const resolveChapterFile = createChapterFileResolver(chaptersDir);

  // 交稿路径只能是本运行这一章的章节文件：不接受索引、废稿、其他章节或书内其他数据文件
  // （否则既能把任意书内文件当正文登记，也能借镜像落盘把 content 写进 chapters/index.json）。
  if (rawFilePath) {
    const pathCheck = checkWorkflowDraftFilePath(rawFilePath, run.chapterNumber);
    if (!pathCheck.ok) {
      const { what, why, action } = pathCheck.explanation;
      return { ok: false, result: fail("invalid-file-path", `${what}。${why}。${action}。`, { explanation: pathCheck.explanation }) };
    }
  }

  if (!rawContent.trim() && rawFilePath) {
    const normalizedRel = normalizeChapterRelativePath(rawFilePath);
    const chapterRel = normalizedRel.startsWith(`${CHAPTERS_DIRECTORY}/`)
      ? normalizedRel.slice(CHAPTERS_DIRECTORY.length + 1)
      : normalizedRel;
    const absPath = resolveChapterFile(chapterRel);
    if (!absPath) {
      return { ok: false, result: fail("invalid-file-path", `filePath 必须指向本书 chapters/ 目录内的章节文件（收到：${rawFilePath}）。`) };
    }
    try {
      const diskContent = await readFile(absPath, "utf8");
      const parsed = parseChapterFileName(basename(absPath));
      const title = (typeof body.title === "string" && body.title.trim())
        || (parsed ? chapterTitleFromContent(parsed, diskContent) : undefined);
      return {
        ok: true,
        payload: {
          ...body,
          ...(title ? { title } : {}),
          content: diskContent,
          filePath: `${CHAPTERS_DIRECTORY}/${chapterRel}`,
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return {
          ok: false,
          result: fail("draft-file-not-found", `找不到草稿文件 ${rawFilePath}，请先用原生 Write 写入章节草稿后再提交。`),
        };
      }
      throw error;
    }
  }

  // 若未传 filePath 但传了 content，尝试镜像到章节草稿路径（不改 chapters/index.json，保持 uncommitted 态）
  if (rawContent.trim()) {
    try {
      const targetRel = rawFilePath
        ? (() => {
            const norm = normalizeChapterRelativePath(rawFilePath);
            return norm.startsWith(`${CHAPTERS_DIRECTORY}/`) ? norm : `${CHAPTERS_DIRECTORY}/${norm}`;
          })()
        : await resolveWorkflowTargetChapterPath(
            storage,
            binding,
            run,
            typeof body.title === "string" ? body.title : undefined,
          );
      const chapterRel = targetRel.slice(CHAPTERS_DIRECTORY.length + 1);
      const absPath = resolveChapterFile(chapterRel);
      if (absPath) {
        await mkdir(dirname(absPath), { recursive: true });
        await writeFile(absPath, rawContent, "utf8");
        return { ok: true, payload: { ...body, filePath: targetRel } };
      }
    } catch {
      // 镜像落盘失败不影响候选提交本身
    }
  }
  return { ok: true, payload: rawPayload };
}

const CARD_STEP_STATUS: Record<WorkflowStepStatus, string> = {
  pending: "pending",
  running: "running",
  awaiting_approval: "approval-pending",
  done: "success",
  skipped: "skipped",
  // 没被选中的分支：进度卡里按「跳过」显示，摘要注明原因。
  bypassed: "skipped",
  failed: "failed",
};

const PROSE_WRITE_TOOLS = new Set(["chapter.commit"]);

function fail(error: string, summary: string, data?: unknown): RuntimeToolResult {
  return { ok: false, error, summary, ...(data === undefined ? {} : { data }) };
}

/** 工具结果数据：既是进度卡的输入，也带着模型需要的简报与版本号。 */
export function toWorkflowToolView(storage: StorageDatabase, run: WorkflowRunRecord): Record<string, unknown> {
  const needsProse = runningSteps(run.state).some((step) => step.tools.some((tool) => PROSE_WRITE_TOOLS.has(tool)));
  const approvedProse = needsProse ? getApprovedProse(storage, run) : null;
  return {
    title: `${run.recipe.name} · 第 ${run.chapterNumber} 章`,
    runId: run.id,
    runRevision: run.state.revision,
    runStatus: run.state.status,
    status: CARD_RUN_STATUS[run.state.status],
    currentStepId: run.state.currentStepId,
    steps: run.state.steps.map((step) => ({
      stepId: step.stepId,
      label: step.label,
      status: CARD_STEP_STATUS[step.status],
      ...(step.status === "bypassed" ? { summary: "所在分支没被选中" } : step.note ? { summary: step.note.what } : {}),
      ...(step.outcome ? { outcome: step.outcome } : {}),
    })),
    completedStepCount: run.state.steps.filter((step) => step.status === "done").length,
    totalStepCount: run.state.steps.length,
    brief: buildWorkflowRunBrief(run),
    // 落盘工序需要原样写入作者批准的正文；上下文被压缩后也能从这里取回。
    ...(approvedProse ? { approvedProse } : {}),
  };
}

/**
 * 运行里当前进行中、且期望由该模板完成的工序。
 * 名册模板之外，工序显式指定了 agentId 的（本书定制帮手、Runtime 全局子代理）同样认得出，
 * 由 delegableTemplatesForStep 统一收口（内置 general/explore/plan/review 不算委派模板）。
 */
export function delegatedStepIdsFor(run: WorkflowRunRecord, template: string): string[] {
  return runningSteps(run.state)
    .filter((step) => delegableTemplatesForStep(step).includes(template))
    .map((step) => step.stepId);
}

/** 委派简报的显示名：名册模板取名册 nameZh；本书定制帮手用工坊里的 nameZh，找不到回退模板 id。 */
async function delegatedTemplateDisplayName(binding: TrustedRuntimeBookBinding, template: string): Promise<string | undefined> {
  const rosterName = subagentTemplateNameZh(template);
  if (rosterName) return rosterName;
  if (!isNovelSubagentTemplateId(template)) {
    try {
      const custom = await readCustomSubagents(binding.root);
      return custom.find((agent) => agent.id === template)?.nameZh;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

const CANDIDATE_TEXT_LIMIT = 60_000;

function candidateMaterial(candidate: WorkflowCandidateRecord | null): Record<string, unknown> | null {
  if (!candidate) return null;
  const text = JSON.stringify(candidate.payload ?? null);
  return {
    candidateId: candidate.id,
    stepId: candidate.stepId,
    decision: candidate.decision,
    payload: text.length > CANDIDATE_TEXT_LIMIT ? { truncated: true, preview: text.slice(0, CANDIDATE_TEXT_LIMIT) } : candidate.payload,
  };
}

/** 每道工序只留最近一份候选（候选按提交时间升序）。 */
function latestPerStep(candidates: readonly WorkflowCandidateRecord[]): WorkflowCandidateRecord[] {
  const byStep = new Map<string, WorkflowCandidateRecord>();
  for (const candidate of candidates) byStep.set(candidate.stepId, candidate);
  return [...byStep.values()];
}

/**
 * 委派子代理看到的运行视图：只有分给它的工序简报，以及做这道工序要用的上游候选原文
 * （蓝图、最近一版正文、最近一份审校）。正文原文只在这里给子代理，领导者那边只见候选 id。
 */
export function toDelegatedWorkflowView(
  storage: StorageDatabase,
  run: WorkflowRunRecord,
  template: string,
  allowedStepIds: readonly string[],
  targetChapterPath?: string,
  displayName?: string,
): Record<string, unknown> {
  const steps = run.state.steps.filter((step) => allowedStepIds.includes(step.stepId));
  return {
    runId: run.id,
    runRevision: run.state.revision,
    runStatus: run.state.status,
    chapterNumber: run.chapterNumber,
    ...(targetChapterPath ? { targetChapterPath } : {}),
    template,
    // 显示名：本书定制帮手带工坊 nameZh，名册模板与全局名回退为模板 id。
    templateName: displayName ?? template,
    assignedSteps: steps.map((step) => ({
      stepId: step.stepId,
      label: step.label,
      kind: step.expectedOutput,
      ...(step.outcomes.length > 0 ? { outcomes: step.outcomes } : {}),
      ...(step.note ? { note: step.note } : {}),
    })),
    brief: buildDelegatedStepBrief(run, template, allowedStepIds, {
      ...(targetChapterPath ? { targetChapterPath } : {}),
      ...(displayName ? { displayName } : {}),
    }),
    upstream: {
      sceneSpec: candidateMaterial(getLatestApprovedCandidate(storage, run.id, "scene-spec")),
      deduction: candidateMaterial(getLatestApprovedCandidate(storage, run.id, "scene-deduction")),
      prose: candidateMaterial(getLatestCandidateOfKind(storage, run.id, "prose")),
      audit: candidateMaterial(getLatestCandidateOfKind(storage, run.id, "audit")),
      // 并行审校（如精修一章）：每道审校工序各取最近一份，返修要逐份落实。
      audits: latestPerStep(listWorkflowRunCandidates(storage, run.id).filter((candidate) => candidate.kind === "audit")).map(candidateMaterial),
      outline: candidateMaterial(getLatestCandidateOfKind(storage, run.id, "outline")),
      // 自定义工序的小结（如市场分析），供下游大纲推演参考。
      notes: latestPerStep(listWorkflowRunCandidates(storage, run.id).filter((candidate) => candidate.kind === "other")).map(candidateMaterial),
    },
  };
}

/** 子代理提交 / 报阻塞的结果：只回结论与候选 id，不回正文、不回领导者的整份简报。 */
function fromStoreDelegated(
  storage: StorageDatabase,
  result: WorkflowStoreResult<WorkflowRunRecord>,
  fallback: WorkflowRunRecord,
  template: string,
  candidateId: string | undefined,
  displayName?: string,
): RuntimeToolResult {
  if (!result.ok) {
    const { what, why, action } = result.explanation;
    return fail(result.code, `${what}。${why}。${action}。`, {
      explanation: result.explanation,
      ...toDelegatedWorkflowView(storage, fallback, template, delegatedStepIdsFor(fallback, template), undefined, displayName),
    });
  }
  const next = result.data;
  return {
    ok: true,
    summary: candidateId
      ? `已提交（候选 ${candidateId}）。把 3–6 行摘要和这个候选 id 交还领导者即可，不要贴正文。`
      : "已报告，交还领导者。",
    data: {
      runId: next.id,
      runRevision: next.state.revision,
      runStatus: next.state.status,
      ...(candidateId ? { candidateId } : {}),
    },
  };
}

function resolveNarratorId(context: ToolExecutionContext): string | null {
  const id = context.sessionId?.trim();
  return id ? id : null;
}

function activeRunFor(storage: StorageDatabase, binding: TrustedRuntimeBookBinding, narratorId: string): WorkflowRunRecord | null {
  const run = getActiveWorkflowRunForNarrator(storage, narratorId);
  // 运行必须属于当前可信绑定的书；对不上一律当作没有运行。
  return run && run.bookId === binding.bookId ? run : null;
}

/**
 * 本书的字数设置（book.json，pipeline.write 用的同一份）：目标字数与硬范围规则。
 * 读不到时两者都缺省——正文候选不做硬范围校验，落盘时 pipeline.write 仍会校验。
 */
async function readChapterLengthRule(bookRoot: string): Promise<ChapterLengthRule | undefined> {
  try {
    const config = JSON.parse(await readFile(join(bookRoot, "book.json"), "utf8")) as { chapterWordCount?: unknown; language?: unknown };
    if (typeof config.chapterWordCount !== "number" || !Number.isSafeInteger(config.chapterWordCount) || config.chapterWordCount < 1) return undefined;
    return { chapterWordCount: config.chapterWordCount, language: config.language === "en" ? "en" : "zh" };
  } catch {
    return undefined;
  }
}

/** 本书节奏档案里的大纲单次上限（作者覆写 > 写作法 > 规则默认）；读不到就缺省，由校验端回落规则默认。 */
async function readOutlineMaxChapters(binding: TrustedRuntimeBookBinding, storage: StorageDatabase): Promise<number | undefined> {
  try {
    const profile = await loadPacingProfile({ bookId: binding.bookId, bookRoot: binding.root, storage });
    const value = pacingChapters(profile, "outlineBatchMaxChapters");
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function fromStore(
  storage: StorageDatabase,
  result: WorkflowStoreResult<WorkflowRunRecord>,
  successSummary: (run: WorkflowRunRecord) => string,
  fallback: WorkflowRunRecord | null,
): RuntimeToolResult {
  if (result.ok) {
    return { ok: true, summary: successSummary(result.data), data: toWorkflowToolView(storage, result.data) };
  }
  const { what, why, action } = result.explanation;
  // 失败时附上当前运行的视图，模型据此重新对齐版本号与工序。
  return fail(result.code, `${what}。${why}。${action}。`, {
    explanation: result.explanation,
    ...(fallback ? toWorkflowToolView(storage, fallback) : {}),
  });
}

function nextStepSummary(run: WorkflowRunRecord): string {
  if (run.state.status === "done") return "工作流已完成。";
  if (run.state.status === "awaiting_approval") {
    const awaiting = run.state.steps.filter((step) => step.status === "awaiting_approval");
    const narratorOwned = awaiting.filter((step) => step.approver === "narrator");
    const authorOwned = awaiting.filter((step) => step.approver === "author");
    if (narratorOwned.length > 0 && authorOwned.length === 0) {
      return `已提交，待你（叙述者）复核工序：${narratorOwned.map((step) => `「${step.label}」(stepId="${step.stepId}")`).join("、")}。可直接调用 workflow_step(action="approve" 或 "reject", runRevision=${run.state.revision}, stepId="...") 放行或打回。`;
    }
    if (narratorOwned.length > 0 && authorOwned.length > 0) {
      return `已提交：${narratorOwned.map((step) => `「${step.label}」`).join("、")} 可由你直接 approve/reject；${authorOwned.map((step) => `「${step.label}」`).join("、")} 等待作者确认。`;
    }
    return "已提交，等待作者在「写作 › 工作流」或对话区确认；确认前暂停后续正文产出。";
  }
  const running = runningSteps(run.state);
  if (running.length === 0) return "已提交。";
  return `进行中的工序：${running.map((step) => `「${step.label}」`).join("、")}，按返回的 brief 继续。`;
}

const READ_INSPECT_ACTIONS = new Set(["list_runs", "inspect_run", "read_artifact"]);
const LEADER_CONTROL_ACTIONS = new Set(["pause", "resume", "cancel", "retry_step", "jump_to", "approve", "reject"]);
const ALL_STEP_ACTIONS = new Set(["current", "submit", "blocker", ...READ_INSPECT_ACTIONS, ...LEADER_CONTROL_ACTIONS]);

function serializeCandidateArtifactText(candidate: WorkflowCandidateRecord): string {
  const payload = candidate.payload;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    if (typeof record.content === "string" && record.content.length > 0) {
      return record.content;
    }
  }
  return typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
}

export async function executeWorkflowRunTool(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  binding: TrustedRuntimeBookBinding,
  context: ToolExecutionContext,
): Promise<RuntimeToolResult | null> {
  const wire = toolName.replace(/\./g, "_");
  if (wire !== "workflow_step") return null;

  const stepAction = typeof input.action === "string" ? input.action.trim().toLowerCase() : "current";
  if (!ALL_STEP_ACTIONS.has(stepAction)) {
    return fail(
      "invalid-action",
      `未知的 workflow.step action：${String(input.action ?? "")}。支持 current | list_runs | inspect_run | read_artifact | submit | blocker | pause | resume | cancel | retry_step | jump_to | approve | reject。`,
    );
  }

  const storage = getStorageDatabase();

  // ─── 只读查询：支持任意运行列表、运行详情与全量产物分页读取（脱离单会话绑定限制） ───
  if (stepAction === "list_runs") {
    const limit = typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit > 0
      ? Math.min(50, Math.trunc(input.limit))
      : 20;
    const runs = listWorkflowRunsForBook(storage, binding.bookId, limit);
    return {
      ok: true,
      summary: runs.length === 0
        ? "本书暂无工作流运行记录。"
        : `本书最近 ${runs.length} 条工作流运行（可用 inspect_run / read_artifact 查看任意运行详情与完整产物）。`,
      data: {
        bookId: binding.bookId,
        total: runs.length,
        runs: runs.map((item) => ({
          runId: item.id,
          recipeId: item.recipeId,
          recipeName: item.recipe.name,
          chapterNumber: item.chapterNumber,
          status: item.state.status,
          revision: item.state.revision,
          narratorId: item.narratorId,
          currentStepId: item.state.currentStepId,
          createdAt: new Date(item.createdAt).toISOString(),
          updatedAt: new Date(item.updatedAt).toISOString(),
          ...(item.finishedAt ? { finishedAt: new Date(item.finishedAt).toISOString() } : {}),
        })),
      },
    };
  }

  if (stepAction === "inspect_run") {
    const requestedRunId = typeof input.runId === "string" ? input.runId.trim() : "";
    const sessionIdForInspect = resolveNarratorId(context);
    const targetRun = requestedRunId
      ? getWorkflowRun(storage, requestedRunId)
      : sessionIdForInspect
        ? activeRunFor(storage, binding, context.delegatedBy?.narratorId ?? sessionIdForInspect)
        : listWorkflowRunsForBook(storage, binding.bookId, 1)[0] ?? null;
    if (!targetRun || targetRun.bookId !== binding.bookId) {
      return fail("run-not-found", requestedRunId ? `找不到本书的工作流运行 ${requestedRunId}。` : "当前没有可查看的工作流运行，请传 runId 或先用 list_runs 查看。");
    }
    const candidates = listWorkflowRunCandidates(storage, targetRun.id);
    return {
      ok: true,
      summary: `运行 ${targetRun.id}（${targetRun.recipe.name} · 第 ${targetRun.chapterNumber} 章，状态 ${targetRun.state.status}，共 ${candidates.length} 份候选产物）。可用 read_artifact 读任意候选完整原文。`,
      data: {
        runId: targetRun.id,
        recipeId: targetRun.recipeId,
        recipeName: targetRun.recipe.name,
        chapterNumber: targetRun.chapterNumber,
        status: targetRun.state.status,
        revision: targetRun.state.revision,
        narratorId: targetRun.narratorId,
        brief: buildWorkflowRunBrief(targetRun),
        steps: targetRun.state.steps.map((step) => ({
          stepId: step.stepId,
          ordinal: step.ordinal,
          label: step.label,
          kind: step.kind,
          status: step.status,
          approver: step.approver,
          requiresApproval: step.requiresApproval,
          attempt: step.attempt,
          ...(step.outcome ? { outcome: step.outcome } : {}),
          ...(step.note ? { note: step.note } : {}),
        })),
        candidates: candidates.map((c) => {
          const fullText = serializeCandidateArtifactText(c);
          return {
            candidateId: c.id,
            stepId: c.stepId,
            kind: c.kind,
            decision: c.decision,
            totalChars: fullText.length,
            preview: fullText.slice(0, 200),
            submittedAt: new Date(c.submittedAt).toISOString(),
            ...(c.reviewerNote ? { reviewerNote: c.reviewerNote } : {}),
          };
        }),
      },
    };
  }

  if (stepAction === "read_artifact") {
    const requestedRunId = typeof input.runId === "string" ? input.runId.trim() : "";
    const sessionIdForArtifact = resolveNarratorId(context);
    const targetRun = requestedRunId
      ? getWorkflowRun(storage, requestedRunId)
      : sessionIdForArtifact
        ? activeRunFor(storage, binding, context.delegatedBy?.narratorId ?? sessionIdForArtifact)
        : listWorkflowRunsForBook(storage, binding.bookId, 1)[0] ?? null;
    if (!targetRun || targetRun.bookId !== binding.bookId) {
      return fail("run-not-found", requestedRunId ? `找不到本书的工作流运行 ${requestedRunId}。` : "未找到工作流运行，请传 runId。");
    }
    const candidates = listWorkflowRunCandidates(storage, targetRun.id);
    const candidateId = typeof input.candidateId === "string" ? input.candidateId.trim() : "";
    const stepId = typeof input.stepId === "string" ? input.stepId.trim() : "";
    let candidate: WorkflowCandidateRecord | undefined;
    if (candidateId) {
      candidate = candidates.find((c) => c.id === candidateId);
    } else if (stepId) {
      candidate = [...candidates].reverse().find((c) => c.stepId === stepId);
    } else {
      candidate = candidates.at(-1);
    }
    if (!candidate) {
      return fail("artifact-not-found", "未找到匹配的候选产物，请先用 inspect_run 查看 candidateId 或 stepId。");
    }
    const fullText = serializeCandidateArtifactText(candidate);
    const offset = typeof input.offset === "number" && Number.isFinite(input.offset) && input.offset >= 0 ? Math.trunc(input.offset) : 0;
    const rawLimit = typeof input.limit === "number" && Number.isFinite(input.limit) ? Math.trunc(input.limit) : 40_000;
    const slice = rawLimit === 0 ? fullText.slice(offset) : fullText.slice(offset, offset + Math.max(1, rawLimit));
    const hasMore = offset + slice.length < fullText.length;
    return {
      ok: true,
      summary: hasMore
        ? `已读取候选 ${candidate.id}（${candidate.kind}）第 ${offset}–${offset + slice.length} / ${fullText.length} 字符；继续传 offset=${offset + slice.length} 可读完剩余内容。`
        : `已读取候选 ${candidate.id}（${candidate.kind}）完整内容（共 ${fullText.length} 字符）。`,
      data: {
        runId: targetRun.id,
        candidateId: candidate.id,
        stepId: candidate.stepId,
        kind: candidate.kind,
        decision: candidate.decision,
        totalChars: fullText.length,
        offset,
        returnedChars: slice.length,
        hasMore,
        nextOffset: hasMore ? offset + slice.length : null,
        text: slice,
        ...(offset === 0 && !hasMore ? { payload: candidate.payload } : {}),
      },
    };
  }

  const sessionId = resolveNarratorId(context);
  if (!sessionId) {
    return fail("missing-session", "缺少宿主注入的会话标识，无法定位工作流运行。");
  }
  // 委派子代理（宿主按自己的记录解析，不来自模型输入）：运行属于它的领导者，
  // 且它只能操作当前与自己模板对应的工序，不能执行领导者控制动作（pause/resume/cancel/jump_to/approve/reject）。
  const delegation = context.delegatedBy;
  if (delegation && LEADER_CONTROL_ACTIONS.has(stepAction)) {
    return fail("leader-only-action", `子代理不能执行 ${stepAction}，请汇报给领导者决定。`);
  }
  const narratorId = delegation?.narratorId ?? sessionId;
  const run = activeRunFor(storage, binding, narratorId);
  const allowedStepIds = delegation && run ? delegatedStepIdsFor(run, delegation.template) : undefined;
  const displayName = delegation ? await delegatedTemplateDisplayName(binding, delegation.template) : undefined;

  if (stepAction === "current") {
    if (!run) {
      return { ok: true, summary: "当前没有进行中的创作工作流，按作者的普通指令继续即可。", data: { runStatus: "none", brief: null } };
    }
    const targetChapterPath = await resolveWorkflowTargetChapterPath(storage, binding, run);
    if (delegation) {
      return {
        ok: true,
        summary: allowedStepIds && allowedStepIds.length > 0
          ? `第 ${run.chapterNumber} 章 · 分给你的工序：${allowedStepIds.join("、")}`
          : `第 ${run.chapterNumber} 章 · 现在没有分给你的工序`,
        data: toDelegatedWorkflowView(storage, run, delegation.template, allowedStepIds ?? [], targetChapterPath, displayName),
      };
    }
    return {
      ok: true,
      summary: `第 ${run.chapterNumber} 章 · ${run.recipe.name}：${run.state.status}`,
      data: { ...toWorkflowToolView(storage, run), targetChapterPath },
    };
  }

  if (!run) {
    return fail("no-active-run", "当前没有进行中的创作工作流。可以用 workflow_manage(action=\"start\") 启动，或按作者普通指令继续。");
  }

  // 领导者控制动作：支持显式传 runRevision，也允许省略时使用当前 run.state.revision（减少机械摩擦）。
  if (LEADER_CONTROL_ACTIONS.has(stepAction)) {
    const expectedRevision = typeof input.runRevision === "number" && Number.isInteger(input.runRevision)
      ? input.runRevision
      : run.state.revision;
    if (stepAction === "pause") {
      const res = pauseWorkflowRun({
        storage,
        runId: run.id,
        expectedRevision,
        ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
      });
      return fromStore(storage, res, () => "工作流已暂停：你现在可以自由修改设定、大纲或正文，完成后调用 workflow_step(action=\"resume\") 恢复。", run);
    }
    if (stepAction === "resume") {
      const res = resumeWorkflowRun({
        storage,
        runId: run.id,
        expectedRevision,
        ...(typeof input.resetFromStepId === "string" && input.resetFromStepId.trim() ? { resetFromStepId: input.resetFromStepId.trim() } : {}),
        ...(typeof input.note === "string" && input.note.trim() ? { note: input.note.trim() } : {}),
      });
      return fromStore(storage, res, (next) => `工作流已恢复：${nextStepSummary(next)}`, run);
    }
    if (stepAction === "cancel") {
      const res = cancelWorkflowRun({ storage, runId: run.id, expectedRevision });
      return fromStore(storage, res, () => "工作流已取消。", run);
    }
    if (stepAction === "retry_step") {
      const stepId = typeof input.stepId === "string" && input.stepId.trim() ? input.stepId.trim() : undefined;
      const res = retryWorkflowStep({ storage, runId: run.id, expectedRevision, ...(stepId ? { stepId } : {}) });
      return fromStore(storage, res, (next) => `已重试受阻工序：${nextStepSummary(next)}`, run);
    }
    if (stepAction === "jump_to") {
      const stepId = typeof input.stepId === "string" && input.stepId.trim() ? input.stepId.trim() : "";
      if (!stepId) return fail("step-id-required", "jump_to 必须传入目标 stepId。");
      const res = jumpWorkflowStep({
        storage,
        runId: run.id,
        expectedRevision,
        stepId,
        ...(typeof input.note === "string" && input.note.trim() ? { note: input.note.trim() } : {}),
      });
      return fromStore(storage, res, (next) => `已跳转到工序「${stepId}」，旧下游产物已标为过期：${nextStepSummary(next)}`, run);
    }
    if (stepAction === "approve" || stepAction === "reject") {
      const awaitingSteps = run.state.steps.filter((s) => s.status === "awaiting_approval");
      const stepId = typeof input.stepId === "string" && input.stepId.trim()
        ? input.stepId.trim()
        : awaitingSteps.length === 1 ? awaitingSteps[0]!.stepId : "";
      if (!stepId) return fail("step-id-required", `${stepAction} 需要指明待确认工序的 stepId。`);
      const targetStep = run.state.steps.find((s) => s.stepId === stepId);
      if (targetStep && targetStep.approver === "author") {
        return fail(
          "author-approval-required",
          `工序「${targetStep.label}」配置了由作者本人把关（approver="author"），叙述者不能代为批准或打回。请用 AskUserQuestion 询问作者，或提示作者在工作流面板确认。`,
        );
      }
      if (stepAction === "approve") {
        const res = approveWorkflowStep({
          storage,
          runId: run.id,
          expectedRevision,
          stepId,
          actor: "narrator",
          ...(typeof input.note === "string" ? { note: input.note } : {}),
        });
        return fromStore(storage, res, (next) => `已确认放行「${targetStep?.label ?? stepId}」：${nextStepSummary(next)}`, run);
      }
      const note = typeof input.note === "string" && input.note.trim()
        ? input.note.trim()
        : typeof input.reason === "string" ? input.reason.trim() : "";
      const res = rejectWorkflowStep({
        storage,
        runId: run.id,
        expectedRevision,
        stepId,
        note,
        actor: "narrator",
      });
      return fromStore(storage, res, (next) => `已打回「${targetStep?.label ?? stepId}」重做：${nextStepSummary(next)}`, run);
    }
  }

  const runRevision = typeof input.runRevision === "number" ? input.runRevision : Number.NaN;
  if (!Number.isInteger(runRevision)) {
    return fail("run-revision-required", "必须传入 runRevision（取自工序简报或 workflow_step action=current）。", toWorkflowToolView(storage, run));
  }

  if (stepAction === "submit") {
    const lengthRule = await readChapterLengthRule(binding.root);
    const wordTarget = lengthRule?.chapterWordCount;
    const outlineMaxChapters = await readOutlineMaxChapters(binding, storage);
    const capture: { candidateId?: string } = {};
    const kind = typeof input.kind === "string" ? input.kind : "";
    let submitPayload: unknown = input.payload;
    if (submitPayload === undefined && typeof input.payloadJson === "string" && input.payloadJson.trim()) {
      try {
        submitPayload = JSON.parse(input.payloadJson);
      } catch {
        return fail("invalid-payload-json", "payloadJson 不是合法的 JSON 字符串。");
      }
    }
    if (kind === "prose") {
      const prepared = await hydrateOrMirrorWorkflowProsePayload(storage, binding, run, submitPayload);
      if (!prepared.ok) return prepared.result;
      submitPayload = prepared.payload;
    }
    const result = submitWorkflowStepOutput({
      storage,
      narratorId,
      runRevision,
      kind,
      payload: submitPayload,
      ...(typeof input.stepId === "string" && input.stepId.trim() ? { stepId: input.stepId.trim() } : {}),
      ...(typeof input.outcome === "string" && input.outcome.trim() ? { outcome: input.outcome.trim() } : {}),
      ...(wordTarget ? { wordTarget } : {}),
      ...(lengthRule ? { lengthRule } : {}),
      ...(outlineMaxChapters ? { outlineMaxChapters } : {}),
      ...(allowedStepIds ? { allowedStepIds } : {}),
      capture,
    });
    if (delegation) return fromStoreDelegated(storage, result, run, delegation.template, capture.candidateId, displayName);
    const view = fromStore(storage, result, nextStepSummary, run);
    return result.ok && capture.candidateId
      ? { ...view, data: { ...(view.data as Record<string, unknown>), candidateId: capture.candidateId } }
      : view;
  }

  // action === "blocker"
  const blockerAction = typeof input.suggestion === "string" && input.suggestion.trim()
    ? input.suggestion
    : "";
  if (delegation) {
    const result = reportWorkflowBlocker({
      storage,
      narratorId,
      runRevision,
      allowedStepIds: allowedStepIds ?? [],
      ...(typeof input.stepId === "string" && input.stepId.trim() ? { stepId: input.stepId.trim() } : {}),
      explanation: {
        what: typeof input.what === "string" ? input.what : "",
        why: typeof input.why === "string" ? input.why : "",
        action: blockerAction,
      },
    });
    return fromStoreDelegated(storage, result, run, delegation.template, undefined, displayName);
  }

  const result = reportWorkflowBlocker({
    storage,
    narratorId,
    runRevision,
    ...(typeof input.stepId === "string" && input.stepId.trim() ? { stepId: input.stepId.trim() } : {}),
    explanation: {
      what: typeof input.what === "string" ? input.what : "",
      why: typeof input.why === "string" ? input.why : "",
      action: blockerAction,
    },
  });
  return fromStore(storage, result, (next) => next.state.status === "blocked"
    ? "已报告阻塞，等待作者选择重试、跳过或取消；期间不要调用写入工具。"
    : next.state.status === "running" && next.state.revision === run.state.revision + 1 && runningSteps(next.state).length === runningSteps(run.state).length
      ? "已报告阻塞，按方案自动重试本工序，请按 brief 里的说明调整后再做一次。"
      : nextStepSummary(next), run);
}
