/**
 * 创作工作流运行的编排：候选校验、按类别提交进既有权威源、驱动状态机。
 *
 * 候选表不是新的权威源。提交路径只有一条是真写入：
 *   scene-spec → replaceChapterScenes → narrative_scene（机器场景一律 dynamic + needs-review）
 * 其余类别只留在候选表：
 *   prose → 作为「已批准正文」钉住；之后的落盘工序调用 chapter.commit 时，
 *           产品适配器要求写入内容与它逐字一致（见 findApprovedProseMismatch）
 *   audit / outline / other → 仅供作者查看（outline 经作者确认后由叙述者自己落到卷纲，引擎不代写）
 * 任何提交之前，权威源零变化；提交与状态迁移在同一事务里，失败整体回滚。
 */

import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import type { ChapterLengthRule } from "../../handlers/chapter-length-check.js";
import { explainMissingDensityFields, findMissingDensityFields, parseSceneSpecValue } from "../../handlers/scene-spec-handler.js";
import { replaceChapterScenes, sceneFromSpec } from "../narrative-memory/scene-store.js";
import { loadWritingSkills } from "../writing-skills/loader.js";
import { syncProjectWritingSkills } from "../writing-skills/project-storage.js";
import { buildWorkflowRunBrief } from "./run-brief.js";
import {
  runningSteps,
  WORKFLOW_CANDIDATE_KINDS,
  type WorkflowAuditVerdict,
  type WorkflowCandidateKind,
  type WorkflowExplanation,
  type WorkflowRunState,
  type WorkflowStepState,
} from "./run-state-machine.js";
import {
  applyWorkflowAction,
  createWorkflowRun,
  decideWorkflowCandidate,
  getActiveWorkflowRunForNarrator,
  getLatestApprovedCandidate,
  getLatestCandidate,
  getLatestPendingCandidate,
  getWorkflowRun,
  insertWorkflowCandidate,
  listWorkflowRunCandidates,
  listWorkflowRunEvents,
  type WorkflowCandidateRecord,
  type WorkflowRunEvent,
  type WorkflowRunRecord,
  type WorkflowStoreResult,
} from "./run-store.js";
import { readWorkflowRecipes } from "./workflow-store.js";
import { getWorkflowRecipeView, sealWorkflowRecipeVersion } from "./workflow-ledger.js";
import { sealSubagentVersion } from "../agents/subagent-ledger.js";
import { forwardDescendants, stepNodes } from "./workflow-graph.js";
import { DEFAULT_PACING_PROFILE, pacingChapters } from "../pacing-profile/profile.js";
import { DEFAULT_CHAPTER_WORD_COUNT } from "../pacing-profile/convert.js";

const MAX_PROSE_CHARS = 200_000;
const MAX_SUMMARY_CHARS = 20_000;
/** 多模态候选的 content 字符上限（与正文候选同一量级，防止超大载荷写入候选表）。 */
const MAX_MEDIA_CONTENT_CHARS = 200_000;
/** 多模态候选的镜头条数上限。 */
const MAX_MEDIA_FRAMES = 500;
/** 大纲候选单次最多推演的章数的规则默认（节奏档案 outlineBatchMaxChapters）；作者覆写由调用方经 outlineMaxChapters 传入。 */
const MAX_OUTLINE_CHAPTERS = pacingChapters(DEFAULT_PACING_PROFILE, "outlineBatchMaxChapters");

export type WorkflowServiceResult<T> = WorkflowStoreResult<T>;

function invalid<T>(code: string, explanation: WorkflowExplanation): WorkflowServiceResult<T> {
  return { ok: false, code, status: 400, explanation };
}

/**
 * 模型要操作的工序：给了 stepId 就用它；没给时只有一道进行中的工序才能推断，
 * 有多道并行时必须指明，否则提交可能落到错误的分支上。
 */
function targetStepOf<T>(run: WorkflowRunRecord, stepId: string | undefined): { step: WorkflowStepState } | { error: WorkflowServiceResult<T> } {
  if (stepId) {
    const step = run.state.steps.find((candidate) => candidate.stepId === stepId);
    if (step) return { step };
    return { error: invalid("unknown-step", {
      what: `工作流里没有工序「${stepId}」`,
      why: "stepId 必须取自工序简报",
      action: "调用 workflow_step（action=\"current\"）重新读取进行中的工序",
    }) };
  }
  const running = runningSteps(run.state);
  if (running.length === 1) return { step: running[0]! };
  if (running.length === 0) {
    const waiting = run.state.steps.find((step) => step.status === "awaiting_approval" || step.status === "failed");
    return waiting ? { step: waiting } : { error: noActiveRun() };
  }
  return { error: invalid("step-id-required", {
    what: `现在有 ${running.length} 道工序同时进行：${running.map((step) => `${step.label}（${step.stepId}）`).join("、")}`,
    why: "并行分支各自提交，不指明就不知道这份产物属于哪一道",
    action: "带上 stepId 重新调用",
  }) };
}

// ─── 启动 ────────────────────────────────────────────────────────────────────

export interface StartWorkflowRunInput {
  readonly storage: StorageDatabase;
  readonly bookId: string;
  readonly bookRoot: string;
  readonly recipeId: string;
  /** 可选指定版本号（省略使用当前 head）。 */
  readonly recipeRev?: number;
  readonly chapterNumber: number;
  /** 已由调用方校验属于本书的叙述者。 */
  readonly narratorId: string;
}

export async function startWorkflowRun(input: StartWorkflowRunInput): Promise<WorkflowServiceResult<WorkflowRunRecord>> {
  let recipe: Awaited<ReturnType<typeof readWorkflowRecipes>>[number] | undefined;
  let resolvedRecipeRev = 0;

  if (input.recipeRev !== undefined) {
    const found = await getWorkflowRecipeView(input.bookRoot, input.recipeId, input.recipeRev);
    if (found) {
      recipe = found.body;
      resolvedRecipeRev = found.rev;
    }
  } else {
    const recipes = await readWorkflowRecipes(input.bookRoot);
    recipe = recipes.find((candidate) => candidate.id === input.recipeId || candidate.commandId === input.recipeId);
    if (recipe) {
      const found = await getWorkflowRecipeView(input.bookRoot, recipe.id);
      resolvedRecipeRev = found?.rev ?? 0;
    }
  }
  if (!recipe) {
    return { ok: false, code: "recipe-not-found", status: 404, explanation: {
      what: `找不到工作流方案「${input.recipeId}」`,
      why: "方案可能已被删除或改名",
      action: "刷新「工作流」页，从下拉框重新选择方案",
    } };
  }
  if (recipe.status !== "published") {
    return { ok: false, code: "recipe-not-published", status: 409, explanation: {
      what: `「${recipe.name}」还是草稿，不能运行`,
      why: recipe.createdBy === "narrator"
        ? "叙述者建的工作流要作者在画布上确认后才能运行"
        : "草稿可能还有没修好的结构问题",
      action: "在「写作 › 工作流」的画布上检查并发布它",
    } };
  }

  // 运行封存：记录本次运行实际使用的工作流版本与各工序子代理版本，并封存对应账本版本（下一次编辑自动开 rev+1）。
  const sealedRecipeRev = await sealWorkflowRecipeVersion(input.bookRoot, recipe.id, resolvedRecipeRev || undefined).catch(() => resolvedRecipeRev);
  const stepAgentRevs: Record<string, { readonly agentId: string; readonly rev: number }> = {};
  const declaredSkillRefs = new Set<string>();
  for (const step of stepNodes(recipe)) {
    for (const ref of step.skills ?? []) {
      const normalized = ref.trim();
      if (normalized) declaredSkillRefs.add(normalized);
    }
    const agentId = step.agentRef?.id ?? step.agentId;
    if (!agentId) continue;
    const pinnedRev = step.agentRef?.pin;
    const sealedAgentRev = await sealSubagentVersion(input.bookRoot, agentId, pinnedRev).catch(() => pinnedRev ?? 0);
    stepAgentRevs[step.id] = { agentId, rev: sealedAgentRev };
  }

  // 自动物化工作流节点声明的写作技能到本书 .novelfork/skills/：
  // 此前工序挂了 skills 但未物化到书目录，导致 Runtime <available_skills> 里根本没有、子代理全部加载失败。
  if (declaredSkillRefs.size > 0) {
    try {
      const catalog = await loadWritingSkills();
      const matchedIds: string[] = [];
      for (const ref of declaredSkillRefs) {
        const hit = catalog.find((item) => item.name === ref || item.slug === ref || item.id === ref);
        if (hit && !matchedIds.includes(hit.id)) matchedIds.push(hit.id);
      }
      if (matchedIds.length > 0) {
        await syncProjectWritingSkills(input.bookRoot, catalog, { addSkillIds: matchedIds });
      }
    } catch {
      // 物化失败不阻断工作流启动（如只读测试目录）。
    }
  }

  return createWorkflowRun(input.storage, {
    bookId: input.bookId,
    chapterNumber: input.chapterNumber,
    recipe,
    narratorId: input.narratorId,
    versionSnapshot: {
      workflowRev: sealedRecipeRev,
      stepAgentRevs,
    },
  });
}

// ─── 候选校验 ────────────────────────────────────────────────────────────────

export interface CandidateValidation {
  readonly payload: unknown;
  readonly validation: Record<string, unknown>;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function countChars(text: string): number {
  return text.replace(/\s+/g, "").length;
}

/** 按产物类别做确定性校验；不合格时说明缺什么，模型据此改后重交。 */
export function validateWorkflowCandidate(
  kind: WorkflowCandidateKind,
  payload: unknown,
  context: {
    readonly chapterNumber: number;
    readonly wordTarget?: number;
    /** 本书字数硬范围规则；给了就按与 chapter.commit 相同的口径校验正文。 */
    readonly lengthRule?: ChapterLengthRule;
    /** 大纲候选单次最多推演的章数；缺省取节奏档案规则默认。 */
    readonly outlineMaxChapters?: number;
  },
): { ok: true; value: CandidateValidation; code?: undefined } | { ok: false; explanation: WorkflowExplanation; code?: string } {
  const body = record(payload);
  if (!body) {
    return { ok: false, explanation: { what: "payload 必须是对象", why: "产物要按固定结构校验与展示", action: "按工序简报里的 payload 结构重新提交" } };
  }
  switch (kind) {
    case "scene-spec": {
      const spec = parseSceneSpecValue(body.sceneSpec, context.chapterNumber, context.wordTarget ?? DEFAULT_CHAPTER_WORD_COUNT);
      if (!spec) {
        return { ok: false, explanation: {
          what: "镜头蓝图结构不合格",
          why: "sceneSpec 缺失，或 scenes 为空——没有场景就没有可落盘的蓝图",
          action: "提交 { sceneSpec: { chapter, title, wordTarget, protagonistGoal: \"主角本章主动目标\"（必填，答不出这句就没有戏）, scenes: [...至少一个场景], constraints } }",
        } };
      }
      if (spec.chapter !== context.chapterNumber) {
        return { ok: false, explanation: {
          what: `蓝图写的是第 ${spec.chapter} 章，本次运行推进的是第 ${context.chapterNumber} 章`,
          why: "蓝图会落成该章的场景，章号不对会写到别的章上",
          action: `把 sceneSpec.chapter 改为 ${context.chapterNumber} 后重交`,
        } };
      }
      // 工作流落盘按严格验收处理：每场的因果小节拍、信息增量与价值翻转为必填。
      const densityGaps = findMissingDensityFields(spec);
      if (densityGaps.length > 0) {
        return { ok: false, code: "blueprint-density-required", explanation: explainMissingDensityFields(densityGaps, "workflow") };
      }
      return { ok: true, value: { payload: { sceneSpec: spec }, validation: { sceneCount: spec.scenes.length, wordTarget: spec.wordTarget } } };
    }
    case "prose": {
      const content = typeof body.content === "string" ? body.content : "";
      if (!content.trim()) {
        return { ok: false, explanation: { what: "正文为空", why: "本工序要交的是完整正文", action: "把全文放进 payload.content 后重交" } };
      }
      if (content.length > MAX_PROSE_CHARS) {
        return { ok: false, explanation: {
          what: `正文过长（${content.length} 字符）`,
          why: `单章上限 ${MAX_PROSE_CHARS} 字符，超出通常是把多章或上下文一起贴了进来`,
          action: "只提交本章正文",
        } };
      }
      const wordCount = countChars(content);
      const title = typeof body.title === "string" ? body.title.trim() : "";
      const filePath = typeof body.filePath === "string" ? body.filePath.trim() : "";
      return {
        ok: true,
        value: {
          payload: { ...(title ? { title } : {}), ...(filePath ? { filePath } : {}), content },
          validation: {
            wordCount,
            ...(filePath ? { filePath } : {}),
            ...(context.wordTarget ? { wordTarget: context.wordTarget, ratio: Math.round((wordCount / context.wordTarget) * 100) / 100 } : {}),
          },
        },
      };
    }
    case "audit": {
      if (typeof body.passed !== "boolean" || typeof body.summary !== "string" || !body.summary.trim()) {
        return { ok: false, explanation: {
          what: "审查结论缺字段",
          why: "作者靠 passed 与 summary 判断要不要放行",
          action: "提交 { passed: true|false, summary: \"结论\", issues: [...] }",
        } };
      }
      const issues = Array.isArray(body.issues) ? body.issues.filter((issue) => record(issue)) : [];
      const errors = issues.filter((issue) => (issue as Record<string, unknown>).severity === "error").length;
      return {
        ok: true,
        value: {
          payload: { passed: body.passed, summary: body.summary.trim().slice(0, MAX_SUMMARY_CHARS), issues },
          validation: { issueCount: issues.length, errorCount: errors },
        },
      };
    }
    case "scene-deduction": {
      const deduction = record(body.deduction);
      if (!deduction) {
        return { ok: false, explanation: {
          what: "演绎产物结构不合格",
          why: "deduction 字段缺失——蓝图工序要靠因果链与变体取舍写戏，缺了它就退回凭套路填空",
          action: "提交 { deduction: { premiseRef, causalChains: [...], variants: [...], survivorPick } }",
        } };
      }
      const premiseRef = typeof deduction.premiseRef === "string" ? deduction.premiseRef.trim() : "";
      const chains = Array.isArray(deduction.causalChains)
        ? deduction.causalChains.map(record).filter((item): item is Record<string, unknown> =>
            item !== null && typeof item.premise === "string" && item.premise.trim().length > 0 && typeof item.consequence === "string" && item.consequence.trim().length > 0)
        : [];
      const variants = Array.isArray(deduction.variants)
        ? deduction.variants.map(record).filter((item): item is Record<string, unknown> =>
            item !== null && typeof item.sceneGoal === "string" && item.sceneGoal.trim().length > 0
            && typeof item.skeleton === "string" && ["premise-derived", "borrowed", "hybrid"].includes(item.skeleton)
            && typeof item.premiseTrace === "string" && item.premiseTrace.trim().length > 0)
        : [];
      const survivorPick = typeof deduction.survivorPick === "string" ? deduction.survivorPick.trim() : "";
      const survivors = variants.filter((v) => v.rejected !== true);
      if (!premiseRef || chains.length === 0 || variants.length < 2 || survivors.length === 0 || !survivorPick) {
        return { ok: false, explanation: {
          what: `演绎不合格：${!premiseRef ? "缺 premiseRef；" : ""}${chains.length === 0 ? "无因果链（premise+consequence）；" : ""}${variants.length < 2 ? "变体不足 2 个；" : ""}${survivors.length === 0 ? "所有变体都被否决；" : ""}${!survivorPick ? "缺 survivorPick 理由" : ""}`,
          why: "演绎工序的意义是让戏从本书前提长出来并对照毙掉眼熟变体——缺这些字段就没有可交给蓝图的材料",
          action: "每个变体带 sceneGoal、skeleton（premise-derived|borrowed|hybrid）、premiseTrace；borrowed 补 borrowedFrom；被毙的写 rejectReason；至少留一个未否决变体并写 survivorPick",
        } };
      }
      const borrowedMissingSource = variants.filter((v) => v.skeleton === "borrowed" && (typeof v.borrowedFrom !== "string" || !v.borrowedFrom.trim()));
      if (borrowedMissingSource.length > 0) {
        return { ok: false, explanation: {
          what: `${borrowedMissingSource.length} 个借骨变体没写骨架来源`,
          why: "borrowed 变体必须注明借自哪本书/哪类桥段，否则无法判断是不是换皮不换骨",
          action: "给每个 skeleton=borrowed 的变体补 borrowedFrom 字段",
        } };
      }
      return {
        ok: true,
        value: {
          payload: { deduction: { premiseRef: premiseRef.slice(0, MAX_SUMMARY_CHARS), causalChains: chains, variants, survivorPick: survivorPick.slice(0, MAX_SUMMARY_CHARS) } },
          validation: { chainCount: chains.length, variantCount: variants.length, survivorCount: survivors.length },
        },
      };
    }
    case "outline": {
      const summary = typeof body.summary === "string" ? body.summary.trim() : "";
      const chapters = Array.isArray(body.chapters) ? body.chapters.map(record).filter((item): item is Record<string, unknown> => item !== null) : [];
      const numbered = chapters.filter((item) => typeof item.chapter === "number" && Number.isInteger(item.chapter) && item.chapter > 0);
      if (!summary || numbered.length === 0 || numbered.length !== chapters.length) {
        return { ok: false, explanation: {
          what: "大纲候选结构不合格",
          why: "作者要靠调整思路与逐章安排决定采不采纳；缺 summary、没有章，或某章缺正整数章号都没法核对",
          action: "提交 { summary: \"调整思路\", chapters: [{ chapter: 章号, goal, conflict, hooks }], risks: [...] }，每章都带章号",
        } };
      }
      const outlineMax = context.outlineMaxChapters ?? MAX_OUTLINE_CHAPTERS;
      if (numbered.length > outlineMax) {
        return { ok: false, explanation: {
          what: `大纲候选一次推演了 ${numbered.length} 章`,
          why: `单次上限 ${outlineMax} 章，推得太远多半要重推`,
          action: `只推演接下来最多 ${outlineMax} 章后重交`,
        } };
      }
      const sorted = [...numbered].sort((a, b) => (a.chapter as number) - (b.chapter as number));
      const risks = Array.isArray(body.risks) ? body.risks.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
      return {
        ok: true,
        value: {
          payload: { ...body, summary: summary.slice(0, MAX_SUMMARY_CHARS), chapters: sorted, risks },
          validation: { chapterCount: sorted.length, fromChapter: sorted[0]!.chapter, toChapter: sorted.at(-1)!.chapter },
        },
      };
    }
    case "other": {
      if (typeof body.summary !== "string" || !body.summary.trim()) {
        return { ok: false, explanation: { what: "工序小结为空", why: "作者要能看到这道工序做了什么", action: "提交 { summary: \"做了什么、结果如何\" }" } };
      }
      return { ok: true, value: { payload: { ...body, summary: body.summary.trim().slice(0, MAX_SUMMARY_CHARS) }, validation: {} } };
    }
    case "storyboard":
    case "script":
    case "media":
      return validateMediaCandidate(kind, body);
  }
}

const MEDIA_KIND_LABELS: Record<"storyboard" | "script" | "media", string> = {
  storyboard: "分镜产物",
  script: "剧本产物",
  media: "媒体产物",
};

/**
 * 多模态候选（分镜 / 剧本 / 媒体）：要求非空 summary 与一个产物载体（uri / content / frames / metadata 之一）。
 * mediaType / mimeType / uri / metadata 均为可选元数据，原样保留供作者与下游工序使用。
 */
function validateMediaCandidate(
  kind: "storyboard" | "script" | "media",
  body: Record<string, unknown>,
): { ok: true; value: CandidateValidation; code?: undefined } | { ok: false; explanation: WorkflowExplanation; code?: string } {
  const label = MEDIA_KIND_LABELS[kind];
  const summary = typeof body.summary === "string" ? body.summary.trim() : "";
  if (!summary) {
    return { ok: false, explanation: {
      what: `${label}缺少说明`,
      why: "作者要靠 summary 判断这个产物做了什么、结果如何",
      action: `提交 { summary: "${label}的用途与结果", uri 或 content 等产物载体，可选 mediaType / mimeType / metadata }`,
    } };
  }
  const uri = typeof body.uri === "string" ? body.uri.trim() : "";
  const content = typeof body.content === "string" ? body.content : "";
  const rawFrames = Array.isArray(body.frames) ? body.frames : [];
  const frames = rawFrames.filter((frame) => record(frame));
  const metadata = record(body.metadata);
  if (content.length > MAX_MEDIA_CONTENT_CHARS) {
    return { ok: false, explanation: {
      what: `${label}的 content 过长（${content.length} 字符）`,
      why: `单份多模态候选的内容上限 ${MAX_MEDIA_CONTENT_CHARS} 字符，超出通常是贴入了多份产物或整本书的上下文`,
      action: `只提交本工序的一份产物；确实是大文件时改用 uri 引用资源`,
    } };
  }
  if (rawFrames.length > MAX_MEDIA_FRAMES) {
    return { ok: false, explanation: {
      what: `${label}一次带了 ${rawFrames.length} 个镜头`,
      why: `单份候选的镜头上限 ${MAX_MEDIA_FRAMES} 个，超出无法有效审查`,
      action: `把产物拆成不超过 ${MAX_MEDIA_FRAMES} 个镜头后重交；更多镜头分多份产物`,
    } };
  }
  const hasCarrier = Boolean(uri) || Boolean(content.trim()) || frames.length > 0 || Boolean(metadata && Object.keys(metadata).length > 0);
  if (!hasCarrier) {
    return { ok: false, explanation: {
      what: `${label}没有任何产物载体`,
      why: "多模态产物至少要有一个可检查的内容：资源地址、正文内容、分镜镜头或元数据",
      action: "补上 uri（资源地址）、content（文本内容）、frames（分镜镜头）或 metadata（结构化信息）之一后重交",
    } };
  }
  if (kind === "media" && typeof body.mediaType === "string" && !["image", "audio", "video", "text", "markdown", "json", "storyboard", "script"].includes(body.mediaType)) {
    return { ok: false, explanation: {
      what: `mediaType「${body.mediaType}」不合法`,
      why: "媒体类型决定前端怎么展示这个产物",
      action: "mediaType 用 image / audio / video / text / markdown / json / storyboard / script 之一，或省略",
    } };
  }
  const payload: Record<string, unknown> = { ...body, summary: summary.slice(0, MAX_SUMMARY_CHARS) };
  if (frames.length > 0) payload.frames = frames;
  const validation: Record<string, unknown> = {
    hasUri: Boolean(uri),
    hasContent: Boolean(content.trim()),
    ...(frames.length > 0 ? { frameCount: frames.length } : {}),
    ...(typeof body.mediaType === "string" && body.mediaType.trim() ? { mediaType: body.mediaType.trim() } : {}),
    ...(typeof body.mimeType === "string" && body.mimeType.trim() ? { mimeType: body.mimeType.trim() } : {}),
  };
  return { ok: true, value: { payload, validation } };
}

/** 把已通过（无需确认或已被批准）的候选提交进既有权威源；返回提交引用。 */
function commitCandidate(storage: StorageDatabase, run: WorkflowRunRecord, candidate: { kind: WorkflowCandidateKind; payload: unknown }): string | undefined {
  if (candidate.kind !== "scene-spec") return undefined;
  const spec = record(record(candidate.payload)?.sceneSpec);
  const scenes = Array.isArray(spec?.scenes) ? spec.scenes : [];
  const inputs = scenes.map((scene, index) =>
    sceneFromSpec(run.bookId, run.chapterNumber, index + 1, scene as Parameters<typeof sceneFromSpec>[3], {
      source: "workflow",
      layer: "dynamic",
      status: "needs-review",
    }),
  );
  const result = replaceChapterScenes(storage, run.bookId, run.chapterNumber, inputs);
  if (!result.ok) throw new Error(result.summary);
  return `narrative_scene:chapter-${run.chapterNumber}:${result.data?.length ?? 0}`;
}

// ─── 模型侧动作（经工具调用） ────────────────────────────────────────────────

export interface SubmitStepOutputInput {
  readonly storage: StorageDatabase;
  readonly narratorId: string;
  readonly runRevision: number;
  readonly kind: string;
  readonly payload: unknown;
  /** 并行时必填；只有一道进行中的工序时可省略。 */
  readonly stepId?: string;
  /** 分支工序必填：取工序声明的结果之一。 */
  readonly outcome?: string;
  readonly wordTarget?: number;
  /** 本书字数硬范围规则（book.json）；正文候选按它校验，口径与 chapter.commit 一致。 */
  readonly lengthRule?: ChapterLengthRule;
  /** 大纲候选单次上限（本书节奏档案 outlineBatchMaxChapters）；缺省取规则默认。 */
  readonly outlineMaxChapters?: number;
  /** 提交成功时写入新候选的 id（返回给提交者，供领导者按 id 引用，不再转贴正文）。 */
  readonly capture?: { candidateId?: string };
  /** 委派子代理提交时：只允许提交这些工序（由调用方按模板与工序的对应关系算出）。 */
  readonly allowedStepIds?: readonly string[];
}

/**
 * 委派子代理只能操作分给它的工序：给了 stepId 就必须在名单里；没给时名单里恰好一道
 * 进行中的工序才能推断。名单为空表示当前没有它能做的工序。
 */
function delegatedStepOf<T>(
  run: WorkflowRunRecord,
  stepId: string | undefined,
  allowed: readonly string[],
): { step: WorkflowStepState } | { error: WorkflowServiceResult<T> } {
  const running = runningSteps(run.state).filter((step) => allowed.includes(step.stepId));
  const denied = (what: string): { error: WorkflowServiceResult<T> } => ({
    error: {
      ok: false,
      code: "step-not-delegated",
      status: 409,
      explanation: {
        what,
        why: "委派子代理只能提交分给它的那道工序，其余工序由领导者或对应的子代理负责",
        action: "调用 workflow_step（action=\"current\"）确认分给你的 stepId；不是你的工序就把情况写进摘要交还领导者",
      },
    },
  });
  if (stepId) {
    const step = running.find((candidate) => candidate.stepId === stepId);
    return step ? { step } : denied(`工序「${stepId}」不是分给你的进行中工序`);
  }
  if (running.length === 1) return { step: running[0]! };
  if (running.length === 0) return denied("现在没有分给你的进行中工序");
  return { error: invalid("step-id-required", {
    what: `有 ${running.length} 道分给你的工序同时进行`,
    why: "不指明就不知道这份产物属于哪一道",
    action: "带上 stepId 重新调用",
  }) };
}

/** 审校不通过时进入上游简报的打回意见：取审校结论与前几条问题。 */
function auditVerdictOf(payload: unknown): WorkflowAuditVerdict {
  const body = record(payload) ?? {};
  const passed = body.passed === true;
  const issues = Array.isArray(body.issues) ? body.issues.map(record).filter((issue): issue is Record<string, unknown> => issue !== null) : [];
  const listed = issues
    .slice(0, 5)
    .map((issue, index) => `${index + 1}. [${String(issue.severity ?? "info")}] ${String(issue.description ?? "").slice(0, 200)}`)
    .join("；");
  return {
    passed,
    note: {
      what: `审校未通过：${String(body.summary ?? "").slice(0, 300)}`,
      why: listed ? `问题：${listed}${issues.length > 5 ? `（另有 ${issues.length - 5} 条，见审校候选）` : ""}` : "审校认为本章正文需要修改",
      action: "按审校意见逐条修改正文后重新提交；只改被指出的问题",
    },
  };
}

/** 审校 / 门禁类工序：作者在这里批准时，一并批准它审过的那份待定正文。 */
const REVIEW_STEP_KINDS = new Set<WorkflowStepState["kind"]>(["audit", "adversarial-audit", "approval-gate"]);

function decidePendingProse(
  storage: StorageDatabase,
  runId: string,
  decision: "approved" | "rejected",
  note?: string,
): void {
  const pending = getLatestPendingCandidate(storage, runId, "prose");
  if (!pending) return;
  decideWorkflowCandidate(storage, { candidateId: pending.id, decision, ...(note ? { note } : {}) });
}

function stepOf(state: WorkflowRunState, stepId: string): WorkflowStepState | undefined {
  return state.steps.find((candidate) => candidate.stepId === stepId);
}

function noActiveRun<T>(): WorkflowServiceResult<T> {
  return { ok: false, code: "no-active-run", status: 404, explanation: {
    what: "当前没有进行中的创作工作流",
    why: "工作流由作者在「写作 › 工作流」启动，没有运行就没有工序可提交",
    action: "按作者的普通指令继续；需要工作流时请作者先启动",
  } };
}

export function submitWorkflowStepOutput(input: SubmitStepOutputInput): WorkflowServiceResult<WorkflowRunRecord> {
  const run = getActiveWorkflowRunForNarrator(input.storage, input.narratorId);
  if (!run) return noActiveRun();
  const target = input.allowedStepIds
    ? delegatedStepOf<WorkflowRunRecord>(run, input.stepId, input.allowedStepIds)
    : targetStepOf<WorkflowRunRecord>(run, input.stepId);
  if ("error" in target) return target.error;
  const { step } = target;
  if (!(WORKFLOW_CANDIDATE_KINDS as readonly string[]).includes(input.kind)) {
    return invalid("invalid-kind", { what: `产物类别「${input.kind}」无效`, why: `只接受 ${WORKFLOW_CANDIDATE_KINDS.join(" / ")}`, action: "按工序简报的 kind 重交" });
  }
  const kind = input.kind as WorkflowCandidateKind;
  if (step.expectedOutput === null) {
    return { ok: false, code: "gate-step", status: 409, explanation: {
      what: `「${step.label}」是人工门禁，不接收产物`,
      why: "门禁只等作者放行",
      action: "停止产出，等待作者确认",
    } };
  }
  if (kind !== step.expectedOutput) {
    return invalid("kind-mismatch", {
      what: `本工序要交的是 ${step.expectedOutput}，收到的是 ${kind}`,
      why: "每道工序的产物类别由方案决定，交错类别无法校验与展示",
      action: `改用 kind="${step.expectedOutput}" 重交`,
    });
  }
  const checked = validateWorkflowCandidate(kind, input.payload, {
    chapterNumber: run.chapterNumber,
    ...(input.wordTarget ? { wordTarget: input.wordTarget } : {}),
    ...(input.lengthRule ? { lengthRule: input.lengthRule } : {}),
    ...(input.outlineMaxChapters ? { outlineMaxChapters: input.outlineMaxChapters } : {}),
  });
  if (!checked.ok) return invalid(checked.code ?? "candidate-invalid", checked.explanation);

  const audit = kind === "audit" ? auditVerdictOf(checked.value.payload) : undefined;
  return applyWorkflowAction(input.storage, run.id, input.runRevision, {
    type: "submit",
    stepId: step.stepId,
    ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
    ...(audit ? { audit } : {}),
  }, {
    beforeCommit: ({ next }) => {
      const candidateId = insertWorkflowCandidate(input.storage, {
        runId: run.id,
        stepId: step.stepId,
        kind,
        payload: checked.value.payload,
        validation: checked.value.validation,
      });
      if (input.capture) input.capture.candidateId = candidateId;
      const nextStep = stepOf(next, step.stepId);
      // 审校不通过、自动打回上游：这份审校意见已被采纳去返修，被审的正文作废。
      if (audit && !audit.passed && nextStep?.status === "pending") {
        decideWorkflowCandidate(input.storage, { candidateId, decision: "approved", note: "审校未通过，已自动打回重写" });
        decidePendingProse(input.storage, run.id, "rejected", audit.note.what);
        return;
      }
      // 无需确认（或 approver="auto" 自动放行）的工序：提交即批准，立即写进权威源或标记为已通过；
      // 仅当正文下游仍有启用的审校/门禁节点时，才保持 pending 等审校一起放行或打回（避免未审正文抢先成 approved）。
      // 「下游」按封存方案的图可达性判定（沿有向边前向遍历），不靠序号排序——并行分支上的审校不在这条正文的下游，不能误卡它。
      if (nextStep?.status === "done") {
        const downstreamIds = forwardDescendants(run.recipe, step.stepId);
        const hasDownstreamReview =
          kind === "prose"
          && next.steps.some(
            (candidate) =>
              candidate.enabled
              && candidate.stepId !== step.stepId
              && downstreamIds.has(candidate.stepId)
              && REVIEW_STEP_KINDS.has(candidate.kind)
              && candidate.status !== "done"
              && candidate.status !== "skipped"
              && candidate.status !== "bypassed",
          );
        if (!hasDownstreamReview) {
          const committedRef = commitCandidate(input.storage, run, { kind, payload: checked.value.payload });
          decideWorkflowCandidate(input.storage, { candidateId, decision: "approved", ...(committedRef ? { committedRef } : {}) });
        }
        if (REVIEW_STEP_KINDS.has(step.kind)) {
          decidePendingProse(input.storage, run.id, "approved");
        }
      }
    },
  });
}

export interface ReportBlockerInput {
  readonly storage: StorageDatabase;
  readonly narratorId: string;
  readonly runRevision: number;
  readonly explanation: WorkflowExplanation;
  /** 并行时必填；只有一道进行中的工序时可省略。 */
  readonly stepId?: string;
  /** 委派子代理报告阻塞时：只允许这些工序。 */
  readonly allowedStepIds?: readonly string[];
}

export function reportWorkflowBlocker(input: ReportBlockerInput): WorkflowServiceResult<WorkflowRunRecord> {
  const run = getActiveWorkflowRunForNarrator(input.storage, input.narratorId);
  if (!run) return noActiveRun();
  const target = input.allowedStepIds
    ? delegatedStepOf<WorkflowRunRecord>(run, input.stepId, input.allowedStepIds)
    : targetStepOf<WorkflowRunRecord>(run, input.stepId);
  if ("error" in target) return target.error;
  const { step } = target;
  const { what, why, action } = input.explanation;
  if (![what, why, action].every((text) => typeof text === "string" && text.trim())) {
    return invalid("explanation-required", {
      what: "阻塞说明不完整",
      why: "作者要靠 what / why / action 三段决定重试、跳过还是取消",
      action: "三个字段都写清楚后重交",
    });
  }
  return applyWorkflowAction(input.storage, run.id, input.runRevision, {
    type: "block",
    stepId: step.stepId,
    explanation: { what: what.trim(), why: why.trim(), action: action.trim() },
  });
}

// ─── 作者侧动作（经 HTTP） ───────────────────────────────────────────────────

export interface AuthorActionInput {
  readonly storage: StorageDatabase;
  readonly runId: string;
  readonly expectedRevision: number;
}

export function approveWorkflowStep(input: AuthorActionInput & { readonly stepId: string; readonly note?: string; readonly actor?: "author" | "narrator"; readonly outcome?: string }): WorkflowServiceResult<WorkflowRunRecord> {
  const run = getWorkflowRun(input.storage, input.runId);
  const candidate = run ? getLatestCandidate(input.storage, run.id, input.stepId) : null;
  return applyWorkflowAction(input.storage, input.runId, input.expectedRevision, { type: "approve", stepId: input.stepId, ...(input.actor ? { actor: input.actor } : {}), ...(input.outcome !== undefined ? { outcome: input.outcome } : {}) }, {
    beforeCommit: ({ run: current }) => {
      const step = stepOf(current.state, input.stepId);
      // 在审校 / 门禁工序放行，等于认可了它审过的那份正文：一并批准，落盘工序才能引用它。
      if (step && REVIEW_STEP_KINDS.has(step.kind)) {
        decidePendingProse(input.storage, current.id, "approved", input.note);
      }
      if (!candidate || step?.executorKind === "manual-gate" || candidate.decision !== "pending") return;
      const committedRef = commitCandidate(input.storage, current, candidate);
      decideWorkflowCandidate(input.storage, {
        candidateId: candidate.id,
        decision: "approved",
        ...(input.note ? { note: input.note } : {}),
        ...(committedRef ? { committedRef } : {}),
      });
    },
  });
}

export function rejectWorkflowStep(
  input: AuthorActionInput & { readonly stepId: string; readonly note: string; readonly selection?: unknown; readonly actor?: "author" | "narrator" },
): WorkflowServiceResult<WorkflowRunRecord> {
  const note = input.note.trim();
  if (!note) {
    return invalid("note-required", {
      what: "打回需要写意见",
      why: "意见会原样进入叙述者下一次的工序简报，不写它就不知道改什么",
      action: "写明哪里不行、希望怎么改",
    });
  }
  const run = getWorkflowRun(input.storage, input.runId);
  const candidate = run ? getLatestCandidate(input.storage, run.id, input.stepId) : null;
  const selectionText = record(input.selection) && typeof (input.selection as Record<string, unknown>).text === "string"
    ? `（针对：「${String((input.selection as Record<string, unknown>).text).slice(0, 200)}」）`
    : "";
  const who = input.actor === "narrator" ? "叙述者" : "作者";
  return applyWorkflowAction(input.storage, input.runId, input.expectedRevision, {
    type: "reject",
    stepId: input.stepId,
    ...(input.actor ? { actor: input.actor } : {}),
    note: { what: `${who}打回了本工序的产物`, why: `${note}${selectionText}`, action: "按意见修改后重新提交" },
  }, {
    beforeCommit: ({ run: current, next }) => {
      // 打回让写正文的工序重做时，旧正文作废（不会再被当成待确认的版本）。
      const proseStepReset = current.state.steps.some((step) =>
        step.expectedOutput === "prose" && step.status !== "pending" && stepOf(next, step.stepId)?.status !== step.status,
      );
      if (proseStepReset) {
        decidePendingProse(input.storage, current.id, "rejected", note);
        // 受阻的落盘工序打回：作者已批准过的那份正文也作废，重写的正文要重新审校、确认后才能落盘。
        const failedStep = stepOf(current.state, input.stepId);
        if (failedStep?.status === "failed") {
          const approved = getLatestApprovedCandidate(input.storage, current.id, "prose");
          if (approved) decideWorkflowCandidate(input.storage, { candidateId: approved.id, decision: "rejected", note });
        }
      }
      // 受阻工序没有待确认的候选：本工序的候选（若有）保持原样。
      if (stepOf(current.state, input.stepId)?.status === "failed") return;
      if (!candidate || candidate.decision !== "pending") return;
      decideWorkflowCandidate(input.storage, {
        candidateId: candidate.id,
        decision: "rejected",
        note,
        ...(input.selection !== undefined ? { selection: input.selection } : {}),
      });
    },
  });
}

export function retryWorkflowStep(input: AuthorActionInput & { readonly stepId?: string }): WorkflowServiceResult<WorkflowRunRecord> {
  return applyWorkflowAction(input.storage, input.runId, input.expectedRevision, { type: "retry", ...(input.stepId ? { stepId: input.stepId } : {}) });
}

export function skipWorkflowStep(input: AuthorActionInput & { readonly stepId?: string }): WorkflowServiceResult<WorkflowRunRecord> {
  return applyWorkflowAction(input.storage, input.runId, input.expectedRevision, { type: "skip", ...(input.stepId ? { stepId: input.stepId } : {}) });
}

export function cancelWorkflowRun(input: AuthorActionInput): WorkflowServiceResult<WorkflowRunRecord> {
  return applyWorkflowAction(input.storage, input.runId, input.expectedRevision, { type: "cancel" });
}

export function pauseWorkflowRun(
  input: AuthorActionInput & { readonly reason?: string },
): WorkflowServiceResult<WorkflowRunRecord> {
  return applyWorkflowAction(input.storage, input.runId, input.expectedRevision, {
    type: "pause",
    ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
  });
}

/**
 * 恢复暂停中的运行。若暂停期间改动了设定或上游依赖并指定了 `resetFromStepId`，
 * 则把从该工序起的下游旧候选标为 rejected（备注 stale）并重置该工序及下游重跑。
 */
export function resumeWorkflowRun(
  input: AuthorActionInput & { readonly resetFromStepId?: string; readonly note?: string },
): WorkflowServiceResult<WorkflowRunRecord> {
  const resetFromStepId = input.resetFromStepId?.trim() || undefined;
  const noteText = input.note?.trim();
  return applyWorkflowAction(
    input.storage,
    input.runId,
    input.expectedRevision,
    {
      type: "resume",
      ...(resetFromStepId ? { resetFromStepId } : {}),
      ...(noteText
        ? {
            note: {
              what: "暂停期间上游依赖有变动，重新核对本工序",
              why: noteText,
              action: "按最新设定与上下文重做并提交",
            },
          }
        : {}),
    },
    {
      beforeCommit: ({ run: current, next }) => {
        if (!resetFromStepId) return;
        const candidates = listWorkflowRunCandidates(input.storage, current.id);
        const resetStepIds = new Set(
          next.steps
            .filter((step) => {
              const prev = stepOf(current.state, step.stepId);
              return prev && prev.status !== "pending" && (step.status === "pending" || step.status === "running");
            })
            .map((step) => step.stepId),
        );
        for (const candidate of candidates) {
          if (!resetStepIds.has(candidate.stepId) || candidate.decision === "rejected") continue;
          decideWorkflowCandidate(input.storage, {
            candidateId: candidate.id,
            decision: "rejected",
            note: `stale: ${noteText || "暂停期间上游设定或依赖已变更"}`,
          });
        }
      },
      extraEvents: resetFromStepId
        ? [{ type: "candidates_marked_stale", payload: { resetFromStepId, ...(noteText ? { note: noteText } : {}) } }]
        : [],
    },
  );
}

export function jumpWorkflowStep(
  input: AuthorActionInput & { readonly stepId: string; readonly note?: string },
): WorkflowServiceResult<WorkflowRunRecord> {
  const noteText = input.note?.trim();
  return applyWorkflowAction(
    input.storage,
    input.runId,
    input.expectedRevision,
    {
      type: "jump_to",
      stepId: input.stepId,
      ...(noteText
        ? {
            note: {
              what: `跳转到工序「${input.stepId}」重做`,
              why: noteText,
              action: "重新执行并提交",
            },
          }
        : {}),
    },
    {
      beforeCommit: ({ run: current, next }) => {
        const candidates = listWorkflowRunCandidates(input.storage, current.id);
        const resetStepIds = new Set(
          next.steps
            .filter((step) => {
              const prev = stepOf(current.state, step.stepId);
              return prev && prev.status !== "pending" && (step.status === "pending" || step.status === "running");
            })
            .map((step) => step.stepId),
        );
        for (const candidate of candidates) {
          if (!resetStepIds.has(candidate.stepId) || candidate.decision === "rejected") continue;
          decideWorkflowCandidate(input.storage, {
            candidateId: candidate.id,
            decision: "rejected",
            note: `stale: ${noteText || `跳转回工序 ${input.stepId}`}`,
          });
        }
      },
    },
  );
}

// ─── 视图 ────────────────────────────────────────────────────────────────────

export interface WorkflowRunDetail {
  readonly run: WorkflowRunRecord;
  readonly brief: string | null;
  readonly candidates: readonly WorkflowCandidateRecord[];
  readonly events: readonly WorkflowRunEvent[];
}

export function getWorkflowRunDetail(storage: StorageDatabase, runId: string, sinceSeq = 0): WorkflowRunDetail | null {
  const run = getWorkflowRun(storage, runId);
  if (!run) return null;
  return {
    run,
    brief: buildWorkflowRunBrief(run),
    candidates: listWorkflowRunCandidates(storage, runId),
    events: listWorkflowRunEvents(storage, runId, sinceSeq),
  };
}

// ─── 落盘守卫 ────────────────────────────────────────────────────────────────

const PROSE_WRITE_TOOLS = new Set(["chapter.commit"]);

function normalizeProse(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

/**
 * 运行里已有作者批准的正文时，落盘工具写入的 content 必须与它一致；
 * 否则作者审的是一份、落盘的是另一份。返回 null 表示放行。
 */
export function findApprovedProseMismatch(
  storage: StorageDatabase,
  run: WorkflowRunRecord,
  canonicalToolName: string,
  input: Readonly<Record<string, unknown>>,
): WorkflowExplanation | null {
  if (!PROSE_WRITE_TOOLS.has(canonicalToolName)) return null;
  const approved = getLatestApprovedCandidate(storage, run.id, "prose");
  const approvedContent = typeof record(approved?.payload)?.content === "string" ? String(record(approved?.payload)?.content) : null;
  if (approvedContent === null) {
    // 方案里有写正文的工序，正文却还没经作者确认：此时落盘就是「提交即落盘」。
    const proseOnPath = run.state.steps.some((step) =>
      step.expectedOutput === "prose" && step.enabled && step.status !== "bypassed" && step.status !== "skipped",
    );
    if (!proseOnPath) return null;
    return {
      what: `${canonicalToolName} 被拦下：本运行的正文还没有经作者确认`,
      why: "正文要先过审校与作者确认才能写进书里；现在落盘会让未审的内容成为正式章节",
      action: "等作者在「写作 › 工作流」确认正文后，再用 chapter_commit（fromWorkflowRun=true）落盘",
    };
  }
  // 引用已批准的候选：正文由工具自己从运行里取，不经模型转贴，天然一致。
  if (input.fromWorkflowRun === true && (typeof input.content !== "string" || !input.content.trim())) return null;
  const content = typeof input.content === "string" ? input.content : "";
  if (normalizeProse(content) === normalizeProse(approvedContent)) return null;
  return {
    what: `${canonicalToolName} 要写入的正文与作者批准的版本不一致`,
    why: "作者在「工作流」页批准的是另一份正文；落盘不同内容会让审过的和写进书里的对不上",
    action: "用 workflow_step（action=\"current\"）取回已批准的正文原样写入；若确需改动，先重新提交正文等作者确认",
  };
}

/** 本运行最近一份已落盘（已批准）的镜头蓝图。 */
export function getApprovedSceneSpec(storage: StorageDatabase, run: WorkflowRunRecord): Record<string, unknown> | null {
  const approved = getLatestApprovedCandidate(storage, run.id, "scene-spec");
  return record(record(approved?.payload)?.sceneSpec);
}

/** 本运行已批准的正文（供落盘工序原样写入）。 */
export function getApprovedProse(storage: StorageDatabase, run: WorkflowRunRecord): { title?: string; content: string } | null {
  const approved = getLatestApprovedCandidate(storage, run.id, "prose");
  const payload = record(approved?.payload);
  if (!payload || typeof payload.content !== "string") return null;
  return { ...(typeof payload.title === "string" ? { title: payload.title } : {}), content: payload.content };
}
