import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { createStoryJingweiEntryRepository } from "../jingwei/repositories/entry-repo.js";
import { toToolSafeAssetReceipt } from "../media-assets/index.js";
import type { MediaJobManager } from "../media-jobs/index.js";
import { MediaProviderError, type MediaCapability } from "../media-providers/index.js";
import { explainEndpointRejection, type HostResolver } from "../net-guard.js";
import { checkUserOutboundUrl, fetchWithManualRedirects, OutboundRedirectError } from "../outbound-fetch.js";
import { readChapterIndex } from "../writing-resource/chapter-layout.js";
import type { WorkflowRunnerNode } from "./workflow-graph.js";
import type {
  WorkflowRunnerExecutionInput,
  WorkflowRunnerExecutionResult,
  WorkflowRunnerExecutor,
} from "./server-driver.js";

export interface CreateWorkflowRunnerExecutorOptions {
  readonly storage: () => StorageDatabase;
  readonly mediaJobManager: MediaJobManager;
  /** 可选文本模型生成回调（供 prompt-distill 把文学描写蒸馏为英文/中文画面分镜提示词）。 */
  readonly generateText?: (prompt: string) => Promise<string | null>;
  /** 测试注入点：Webhook 执行器使用的 fetch，默认为全局 fetch。 */
  readonly fetchImpl?: typeof fetch;
  /** 测试注入点：域名解析，默认为 node:dns 的 lookup(host, { all: true })。 */
  readonly resolveHost?: HostResolver;
  /** 是否允许 Webhook 执行器访问内网；缺省读取环境变量 NOVELFORK_ALLOW_PRIVATE_OUTBOUND。 */
  readonly allowPrivateOutbound?: boolean;
}

interface StoryboardFrame {
  readonly shotId: string;
  readonly shotNumber: number;
  readonly sceneHeading: string;
  readonly camera: string;
  readonly visualPrompt: string;
  readonly negativePrompt?: string;
  readonly dialogue?: string;
  readonly characterAnchors: string[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function findRunnerNode(input: WorkflowRunnerExecutionInput): WorkflowRunnerNode | null {
  const node = input.run.recipe.nodes.find((n) => n.id === input.step.stepId);
  return node && node.type === "runner" ? node : null;
}

async function readChapterProse(bookRoot: string, chapterNumber: number): Promise<{ title: string; content: string }> {
  const index = await readChapterIndex(bookRoot).catch(() => []);
  const entry = index.find((item) => item.number === chapterNumber);
  if (!entry?.fileName) {
    return { title: `第 ${chapterNumber} 章`, content: "" };
  }
  const fullPath = join(bookRoot, "chapters", entry.fileName);
  const content = await readFile(fullPath, "utf8").catch(() => "");
  return { title: entry.title || `第 ${chapterNumber} 章`, content };
}

async function extractVisualAnchorsFromJingwei(storage: StorageDatabase, bookId: string): Promise<Array<{ id: string; name: string; category: string; visualSummary: string }>> {
  try {
    const repo = createStoryJingweiEntryRepository(storage);
    const entries = await repo.listByBook(bookId);
    const out: Array<{ id: string; name: string; category: string; visualSummary: string }> = [];
    for (const entry of entries) {
      if (entry.lifecycle === "archived") continue;
      if (entry.category !== "characters" && entry.category !== "locations" && entry.category !== "items") continue;
      const body = (entry.summaryMd || entry.contentMd || "").trim();
      if (!body) continue;
      out.push({
        id: entry.id,
        name: entry.title,
        category: entry.category,
        visualSummary: body.slice(0, 260),
      });
      if (out.length >= 24) break;
    }
    return out;
  } catch {
    return [];
  }
}

function findUpstreamFrames(input: WorkflowRunnerExecutionInput): StoryboardFrame[] {
  const candidates = Object.values(input.candidatesByStep).reverse();
  for (const cand of candidates) {
    const payload = asRecord(cand.payload);
    if (!payload) continue;
    if (Array.isArray(payload.frames) && payload.frames.length > 0) {
      return payload.frames
        .map((item, idx) => {
          const rec = asRecord(item);
          if (!rec) return null;
          const visualPrompt = typeof rec.visualPrompt === "string"
            ? rec.visualPrompt.trim()
            : typeof rec.prompt === "string"
              ? rec.prompt.trim()
              : "";
          if (!visualPrompt) return null;
          return {
            shotId: typeof rec.shotId === "string" && rec.shotId.trim() ? rec.shotId.trim() : `shot-${idx + 1}`,
            shotNumber: typeof rec.shotNumber === "number" ? rec.shotNumber : idx + 1,
            sceneHeading: typeof rec.sceneHeading === "string" ? rec.sceneHeading : `镜头 ${idx + 1}`,
            camera: typeof rec.camera === "string" ? rec.camera : "中景",
            visualPrompt,
            ...(typeof rec.negativePrompt === "string" ? { negativePrompt: rec.negativePrompt } : {}),
            ...(typeof rec.dialogue === "string" ? { dialogue: rec.dialogue } : {}),
            characterAnchors: Array.isArray(rec.characterAnchors)
              ? rec.characterAnchors.filter((x): x is string => typeof x === "string")
              : [],
          } satisfies StoryboardFrame;
        })
        .filter((x): x is StoryboardFrame => x !== null);
    }
  }
  return [];
}

function findUpstreamMediaAssetId(input: WorkflowRunnerExecutionInput): string | undefined {
  const candidates = Object.values(input.candidatesByStep).reverse();
  for (const cand of candidates) {
    const payload = asRecord(cand.payload);
    if (!payload) continue;
    if (typeof payload.assetId === "string" && payload.assetId.trim()) {
      return payload.assetId.trim();
    }
    const meta = asRecord(payload.metadata);
    const receipt = asRecord(meta?.receipt);
    if (typeof receipt?.assetId === "string" && receipt.assetId.trim()) {
      return receipt.assetId.trim();
    }
  }
  return undefined;
}

function findUpstreamContext(input: WorkflowRunnerExecutionInput): {
  title: string;
  prose: string;
  anchors: Array<{ name: string; category: string; visualSummary: string }>;
} {
  const candidates = Object.values(input.candidatesByStep).reverse();
  for (const cand of candidates) {
    const payload = asRecord(cand.payload);
    const meta = asRecord(payload?.metadata);
    if (meta && typeof meta.chapterProse === "string") {
      const anchors = Array.isArray(meta.visualAnchors)
        ? meta.visualAnchors
            .map((a) => asRecord(a))
            .filter((a): a is Record<string, unknown> => a !== null)
            .map((a) => ({
              name: String(a.name ?? ""),
              category: String(a.category ?? "characters"),
              visualSummary: String(a.visualSummary ?? ""),
            }))
        : [];
      return {
        title: typeof meta.chapterTitle === "string" ? meta.chapterTitle : `第 ${input.run.chapterNumber} 章`,
        prose: meta.chapterProse,
        anchors,
      };
    }
  }
  return { title: `第 ${input.run.chapterNumber} 章`, prose: "", anchors: [] };
}

function distillFramesDeterministic(
  chapterTitle: string,
  prose: string,
  anchors: ReadonlyArray<{ name: string; category: string; visualSummary: string }>,
  styleHint: string,
  reviewNote?: string,
): StoryboardFrame[] {
  const paragraphs = prose
    .split(/\n{2,}/u)
    .map((p) => p.replace(/\s+/gu, " ").trim())
    .filter((p) => p.length >= 12);
  const selected = paragraphs.length > 0 ? paragraphs.slice(0, 4) : [`${chapterTitle} 核心开场画面`];
  const cameras = ["远景建立镜头", "中景人物对峙", "特写情绪聚焦", "纵深全景收束"];

  return selected.map((para, idx) => {
    const matchedAnchors = anchors
      .filter((a) => a.name && para.includes(a.name))
      .slice(0, 3);
    const anchorClause = matchedAnchors.length > 0
      ? `角色与场景锁定：${matchedAnchors.map((a) => `${a.name}（${a.visualSummary.slice(0, 60)}）`).join("；")}。`
      : "";
    const noteClause = reviewNote ? `修订要求：${reviewNote}。` : "";
    const dialogueMatch = para.match(/[「“"]([^「」“”"]{2,60})[」”"]/u);
    return {
      shotId: `shot-${idx + 1}`,
      shotNumber: idx + 1,
      sceneHeading: `${chapterTitle} · 镜头 ${idx + 1}`,
      camera: cameras[idx % cameras.length]!,
      visualPrompt: `${styleHint}，${cameras[idx % cameras.length]}，电影级构图与光影。${anchorClause}${noteClause}画面内容：${para.slice(0, 180)}`,
      negativePrompt: "lowres, blurry, watermark, text, deformed hands, extra fingers",
      ...(dialogueMatch?.[1] ? { dialogue: dialogueMatch[1] } : {}),
      characterAnchors: matchedAnchors.map((a) => a.name),
    };
  });
}

async function runToolKind(
  input: WorkflowRunnerExecutionInput,
  storage: StorageDatabase,
): Promise<WorkflowRunnerExecutionResult> {
  const command = (input.step.commandOrTool || "chapter.visual_context").trim();
  if (command !== "chapter.visual_context") {
    throw new MediaProviderError(
      "UNSUPPORTED_RUNNER_TOOL",
      `不支持的服务端工具执行器命令：${command}`,
      false,
      {
        whatHappened: `执行器「${input.step.label}」请求调用未注册的内置工具「${command}」。`,
        whyItMatters: "服务端只执行受控白名单工具，防止任意操作越界。",
        suggestedAction: "在节点检查器中将命令设为 chapter.visual_context。",
      },
    );
  }
  const { title, content } = await readChapterProse(input.bookRoot, input.run.chapterNumber);
  const anchors = await extractVisualAnchorsFromJingwei(storage, input.bookId);
  const excerpt = content.slice(0, 16_000);
  return {
    mode: "sync",
    payload: {
      summary: `已读取「${title}」（${content.length} 字）及 ${anchors.length} 条角色/场景视觉锚点。`,
      content: excerpt || `（第 ${input.run.chapterNumber} 章暂无已落盘正文，将基于章节标题与设定锚点推演）`,
      metadata: {
        chapterNumber: input.run.chapterNumber,
        chapterTitle: title,
        chapterProse: excerpt,
        charCount: content.length,
        visualAnchors: anchors,
      },
    },
  };
}

const ALLOWED_SCRIPT_TRANSFORMS = new Set([
  "storyboard.to_markdown",
  "storyboard.extract_prompts",
  "media.manifest_export",
]);

function runScriptKind(input: WorkflowRunnerExecutionInput): WorkflowRunnerExecutionResult {
  const scriptId = (input.step.commandOrTool || "").trim();
  if (!ALLOWED_SCRIPT_TRANSFORMS.has(scriptId)) {
    throw new MediaProviderError(
      "UNSUPPORTED_RUNNER_SCRIPT",
      `拒绝执行未在白名单内的脚本转换器「${scriptId || "(空)"}」。`,
      false,
      {
        whatHappened: `节点「${input.step.label}」声明的脚本「${scriptId || "(空)"}」不在声明式内置转换器白名单中。`,
        whyItMatters: "为保障本地安全，工作流 script 执行器绝不执行任意 Shell 或 eval 代码。",
        suggestedAction: "请使用内置转换器之一：storyboard.to_markdown / storyboard.extract_prompts / media.manifest_export。",
      },
    );
  }

  if (scriptId === "storyboard.to_markdown") {
    const frames = findUpstreamFrames(input);
    const md = frames.length > 0
      ? frames.map((f) => [
          `### 镜头 ${f.shotNumber} · ${f.sceneHeading}（${f.camera}）`,
          `- **画面提示词**：${f.visualPrompt}`,
          ...(f.characterAnchors.length > 0 ? [`- **视觉锚点**：${f.characterAnchors.join("、")}`] : []),
          ...(f.dialogue ? [`- **台词**：${f.dialogue}`] : []),
        ].join("\n")).join("\n\n")
      : "暂无分镜镜头。";
    return {
      mode: "sync",
      payload: {
        summary: `已导出 ${frames.length} 个镜头的 Markdown 分镜稿。`,
        content: md,
        mediaType: "markdown",
        frames,
      },
    };
  }

  if (scriptId === "storyboard.extract_prompts") {
    const frames = findUpstreamFrames(input);
    const prompts = frames.map((f) => ({ shotId: f.shotId, prompt: f.visualPrompt, negativePrompt: f.negativePrompt }));
    return {
      mode: "sync",
      payload: {
        summary: `已提取 ${prompts.length} 条画面提示词。`,
        content: prompts.map((p, i) => `${i + 1}. ${p.prompt}`).join("\n"),
        metadata: { prompts },
      },
    };
  }

  // media.manifest_export
  const receipts: unknown[] = [];
  for (const cand of Object.values(input.candidatesByStep)) {
    const payload = asRecord(cand.payload);
    const meta = asRecord(payload?.metadata);
    if (meta?.receipt) receipts.push(meta.receipt);
  }
  return {
    mode: "sync",
    payload: {
      summary: `已汇总 ${receipts.length} 份媒体产物清单。`,
      content: JSON.stringify({ runId: input.run.id, chapterNumber: input.run.chapterNumber, assets: receipts }, null, 2),
      mediaType: "json",
      metadata: { assets: receipts },
    },
  };
}

async function runMultimodalKind(
  input: WorkflowRunnerExecutionInput,
  options: CreateWorkflowRunnerExecutorOptions,
): Promise<WorkflowRunnerExecutionResult> {
  const node = findRunnerNode(input);
  const config = asRecord(node?.config) ?? {};
  const action = (input.step.commandOrTool || String(config.action ?? "text-to-image")).trim();
  const providerId = typeof config.providerId === "string" && config.providerId.trim() ? config.providerId.trim() : undefined;
  const styleHint = typeof config.style === "string" && config.style.trim()
    ? config.style.trim()
    : "国风电影质感、精细光影、高细节插画";

  if (action === "prompt-distill") {
    const upstream = findUpstreamContext(input);
    const prose = upstream.prose || (await readChapterProse(input.bookRoot, input.run.chapterNumber)).content;
    const anchors = upstream.anchors.length > 0
      ? upstream.anchors
      : await extractVisualAnchorsFromJingwei(options.storage(), input.bookId);
    const reviewNote = input.step.note
      ? [input.step.note.why, input.step.note.action, input.step.note.what]
          .map((s) => s?.trim())
          .filter(Boolean)
          .join("；")
      : undefined;

    let frames = distillFramesDeterministic(upstream.title, prose, anchors, styleHint, reviewNote);
    if (options.generateText && prose.trim().length > 0) {
      try {
        const llmPrompt = [
          "你是视觉分镜提示词蒸馏师。请把下面小说片段蒸馏为 JSON 数组（最多 4 镜），每项包含：",
          "{ shotId, shotNumber, sceneHeading, camera, visualPrompt, negativePrompt, dialogue, characterAnchors }。",
          "要求：只输出纯 JSON 数组，visualPrompt 具象描写光影、构图、服饰与动作，不含抽象情绪词。",
          reviewNote ? `作者打回修改意见：${reviewNote}` : "",
          `视觉锚点：${JSON.stringify(anchors.slice(0, 8))}`,
          `章节正文片段：\n${prose.slice(0, 3500)}`,
        ].filter(Boolean).join("\n\n");
        const raw = await options.generateText(llmPrompt);
        if (raw) {
          const match = raw.match(/\[[\s\S]*\]/u);
          if (match) {
            const parsed = JSON.parse(match[0]) as unknown[];
            const normalized = parsed
              .map((item, idx) => {
                const rec = asRecord(item);
                if (!rec || typeof rec.visualPrompt !== "string" || !rec.visualPrompt.trim()) return null;
                return {
                  shotId: typeof rec.shotId === "string" && rec.shotId.trim() ? rec.shotId.trim() : `shot-${idx + 1}`,
                  shotNumber: idx + 1,
                  sceneHeading: typeof rec.sceneHeading === "string" ? rec.sceneHeading : `镜头 ${idx + 1}`,
                  camera: typeof rec.camera === "string" ? rec.camera : "中景",
                  visualPrompt: rec.visualPrompt.trim(),
                  ...(typeof rec.negativePrompt === "string" ? { negativePrompt: rec.negativePrompt.trim() } : {}),
                  ...(typeof rec.dialogue === "string" ? { dialogue: rec.dialogue.trim() } : {}),
                  characterAnchors: Array.isArray(rec.characterAnchors)
                    ? rec.characterAnchors.filter((x): x is string => typeof x === "string")
                    : [],
                } satisfies StoryboardFrame;
              })
              .filter((x): x is StoryboardFrame => x !== null);
            if (normalized.length > 0) frames = normalized;
          }
        }
      } catch {
        // LLM 解析失败时安全回退到确定性蒸馏结果
      }
    }

    return {
      mode: "sync",
      payload: {
        summary: `已为「${upstream.title}」蒸馏 ${frames.length} 个视觉分镜镜头提示词。`,
        content: frames.map((f) => `【镜头 ${f.shotNumber} · ${f.camera}】${f.visualPrompt}`).join("\n\n"),
        frames,
        mediaType: "storyboard",
        metadata: {
          chapterTitle: upstream.title,
          style: styleHint,
          frameCount: frames.length,
          ...(reviewNote ? { appliedReviewNote: reviewNote } : {}),
        },
      },
    };
  }

  if (action === "image-to-video" || action === "text-to-video") {
    const frames = findUpstreamFrames(input);
    const firstFrame = frames[0];
    const refAssetId = action === "image-to-video" ? findUpstreamMediaAssetId(input) : undefined;
    const prompt = typeof config.prompt === "string" && config.prompt.trim()
      ? config.prompt.trim()
      : firstFrame?.visualPrompt || `第 ${input.run.chapterNumber} 章分镜动态镜头，平滑运镜`;
    const { job, asset } = await options.mediaJobManager.submitJob({
      bookId: input.bookId,
      kind: "video",
      capability: action as MediaCapability,
      title: `${input.step.label}（第 ${input.run.chapterNumber} 章）`,
      prompt,
      ...(firstFrame?.negativePrompt ? { negativePrompt: firstFrame.negativePrompt } : {}),
      ...(providerId ? { providerId } : {}),
      ...(typeof config.aspectRatio === "string" ? { aspectRatio: config.aspectRatio } : {}),
      ...(refAssetId ? { referenceAssetId: refAssetId } : {}),
      boundEntityRef: {
        scope: "workflow-step",
        entityId: input.run.id,
        subId: input.step.stepId,
      },
      sourceKind: "workflow-runner",
      sourceRunId: input.run.id,
      sourceStepId: input.step.stepId,
      attempt: input.step.attempt,
    });
    return {
      mode: "async-dispatched",
      jobId: job.id,
      assetId: asset.assetId,
      summary: `已派发视频生成任务 ${job.id}（资产 ${asset.assetId}）`,
    };
  }

  // 默认图像生成：text-to-image / image-to-image / storyboard-batch-image
  const frames = findUpstreamFrames(input);
  const firstFrame = frames[0];
  const capability: MediaCapability = action === "image-to-image" ? "image-to-image" : "text-to-image";
  const refAssetId = capability === "image-to-image" ? findUpstreamMediaAssetId(input) : undefined;
  const prompt = typeof config.prompt === "string" && config.prompt.trim()
    ? config.prompt.trim()
    : firstFrame?.visualPrompt || `${styleHint}，第 ${input.run.chapterNumber} 章关键场景分镜图`;

  const { job, asset } = await options.mediaJobManager.submitJob({
    bookId: input.bookId,
    kind: action === "storyboard-batch-image" ? "storyboard-frame" : "image",
    capability,
    title: firstFrame?.sceneHeading || `${input.step.label}（第 ${input.run.chapterNumber} 章）`,
    prompt,
    ...(firstFrame?.negativePrompt ? { negativePrompt: firstFrame.negativePrompt } : {}),
    style: styleHint,
    ...(providerId ? { providerId } : {}),
    ...(typeof config.size === "string" ? { size: config.size } : {}),
    ...(typeof config.aspectRatio === "string" ? { aspectRatio: config.aspectRatio } : {}),
    ...(typeof config.quality === "string" ? { quality: config.quality } : {}),
    ...(refAssetId ? { referenceAssetId: refAssetId } : {}),
    boundEntityRef: {
      scope: "workflow-step",
      entityId: input.run.id,
      subId: input.step.stepId,
    },
    sourceKind: "workflow-runner",
    sourceRunId: input.run.id,
    sourceStepId: input.step.stepId,
    attempt: input.step.attempt,
  });

  return {
    mode: "async-dispatched",
    jobId: job.id,
    assetId: asset.assetId,
    summary: `已派发图像生成任务 ${job.id}（资产 ${asset.assetId}）`,
  };
}

/**
 * Webhook 执行器：配方由书籍用户编写（PUT /api/books/:bookId/workflow-recipes），目标地址不可信。
 * - 发请求前做公网校验：协议白名单、字面内网地址、DNS 解析结果逐个核对（防 SSRF 打本机/内网/云元数据）。
 *   本机自建自动化服务可通过 NOVELFORK_ALLOW_PRIVATE_OUTBOUND=1 放行，默认关闭。
 * - 不跟随重定向（redirect: "manual"）：POST 带载荷，跟随等于把请求转发到未经校验的地址，3xx 一律失败。
 * - 错误信息不回显目标地址与解析结果。
 */
async function runWebhookKind(
  input: WorkflowRunnerExecutionInput,
  options: CreateWorkflowRunnerExecutorOptions,
): Promise<WorkflowRunnerExecutionResult> {
  const url = (input.step.commandOrTool || "").trim();
  const check = await checkUserOutboundUrl(url, {
    ...(options.resolveHost ? { resolveHost: options.resolveHost } : {}),
    ...(options.allowPrivateOutbound !== undefined ? { allowPrivate: options.allowPrivateOutbound } : {}),
  });
  if (!check.ok) {
    const explanation = explainEndpointRejection(check.reason, `执行器「${input.step.label}」的 Webhook `);
    throw new MediaProviderError(
      "INVALID_WEBHOOK_RUNNER_URL",
      `Webhook 执行器地址未通过安全校验（${check.reason}）。`,
      check.reason === "unresolvable",
      {
        ...explanation,
        suggestedAction: check.reason === "internal" || check.reason === "resolves-internal"
          ? `${explanation.suggestedAction}若确需调用本机自建服务，由管理员设置环境变量 NOVELFORK_ALLOW_PRIVATE_OUTBOUND=1 后重启。`
          : explanation.suggestedAction,
      },
    );
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    let res: Response;
    try {
      res = await fetchWithManualRedirects(
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            runId: input.run.id,
            bookId: input.bookId,
            chapterNumber: input.run.chapterNumber,
            stepId: input.step.stepId,
            stepLabel: input.step.label,
          }),
          signal: controller.signal,
        },
        { maxRedirects: 0, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) },
      );
    } catch (error) {
      if (error instanceof OutboundRedirectError) {
        throw new MediaProviderError("WEBHOOK_RUNNER_REDIRECT", "Webhook 返回了重定向，已按失败处理。", false, {
          whatHappened: `执行器「${input.step.label}」的 Webhook 返回了 3xx 重定向，系统没有跟随。`,
          whyItMatters: "跟随重定向会把运行数据转发到未经地址校验的目标。",
          suggestedAction: "把节点里的 Webhook 地址改成重定向后的最终公网地址后重试。",
        });
      }
      throw error;
    }
    const text = await res.text().catch(() => "");
    if (!res.ok) {
      throw new MediaProviderError(`WEBHOOK_RUNNER_HTTP_${res.status}`, `Webhook 返回 HTTP ${res.status}：${text.slice(0, 200)}`, res.status >= 500, {
        whatHappened: `调用外部 Webhook 返回 HTTP ${res.status}。`,
        whyItMatters: "外部自动化步骤执行未成功。",
        suggestedAction: "检查外部 Webhook 服务状态后点击重试。",
      });
    }
    let parsed: Record<string, unknown> = {};
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) parsed = obj as Record<string, unknown>;
    } catch {
      // plain text response
    }
    return {
      mode: "sync",
      payload: {
        summary: typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim()
          : `外部 Webhook 调用成功（HTTP ${res.status}）`,
        content: text.slice(0, 10_000),
        metadata: parsed,
      },
      ...(typeof parsed.outcome === "string" ? { outcome: parsed.outcome } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function createWorkflowRunnerExecutor(options: CreateWorkflowRunnerExecutorOptions): WorkflowRunnerExecutor {
  return async (input: WorkflowRunnerExecutionInput): Promise<WorkflowRunnerExecutionResult> => {
    const kind = input.step.runnerKind ?? "tool";
    switch (kind) {
      case "tool":
        return runToolKind(input, options.storage());
      case "script":
        return runScriptKind(input);
      case "multimodal":
        return runMultimodalKind(input, options);
      case "webhook":
        return runWebhookKind(input, options);
      default:
        throw new MediaProviderError("UNSUPPORTED_RUNNER_KIND", `不支持的执行器类别：${String(kind)}`, false, {
          whatHappened: `节点「${input.step.label}」声明的执行器类型不受支持。`,
          whyItMatters: "服务端仅支持 tool / script / multimodal / webhook 四种执行器。",
          suggestedAction: "在画布检查器中调整执行器类型。",
        });
    }
  };
}

export { toToolSafeAssetReceipt };
