/**
 * writing.method 工具：写作法查询、切换、按层给方向（suggest）与按进度给灵感（inspire）。
 *
 * 作者主导：suggest / inspire 只返回建议，绝不写入；叙述者用 AskUserQuestion 让作者挑，
 * 作者选定后再用对应写入工具（jingwei.write / outline.volume / hooks.manage）落库。
 * set 只改 book.json writingMethodId；pace 只改本书节奏配置；两者都仅在作者确认后调用。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { RuntimeTextGenerator } from "@vivy1024/novelfork-core/plugins";
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { BookConfigUnreadableError, updateBookConfig, withBookConfigLock } from "../engine/book-config/book-config-lock.js";
import { loadDueForeshadows } from "../engine/narrative-memory/foreshadow-due.js";
import { foreshadowPhase, selectDormantHooks } from "../engine/narrative-memory/foreshadow-phase.js";
import { loadForeshadowStates } from "../engine/narrative-taxonomy/foreshadow-states.js";
import {
  CUSTOM_PACING_PRESET_DESCRIPTION,
  PACING_PRESETS,
  PACING_PRESET_IDS,
  RESTORE_CUSTOM_PACING_DESCRIPTION,
  isPacingPresetSelection,
  pacingPresetLabel,
  type PacingPresetSelection,
} from "../engine/pacing-profile/presets.js";
import { pacingChapters } from "../engine/pacing-profile/profile.js";
import { loadPacingProfile } from "../engine/pacing-profile/resolve.js";
import { savePacingPreset } from "../engine/pacing-profile/save.js";
import type { PacingProfile, PacingRuleId } from "../engine/pacing-profile/types.js";
import {
  describeWritingMethodPacingChanges,
  getBookWritingMethod,
  getWritingMethod,
  listWritingMethods,
  nextWritingMethodAnchor,
  resolveWritingMethodStage,
  volumeStageLayout,
  writingMethodPacingChanges,
  type WritingMethod,
  type WritingMethodLayer,
  type WritingMethodStageInfo,
} from "../engine/writing-methods/index.js";

export const WRITING_METHOD_ACTIONS = ["list", "get", "set", "pace", "suggest", "inspire"] as const;
export type WritingMethodAction = (typeof WRITING_METHOD_ACTIONS)[number];

export interface WritingMethodToolDeps {
  readonly bookId: string;
  readonly bookRoot: string;
  readonly storage?: StorageDatabase;
  /** 当前会话模型；没有时 suggest / inspire 退回规则化引导。 */
  readonly generateText?: RuntimeTextGenerator;
  /** 叙述者会话 id：写作法阶段判断「本章是否已有蓝图」时只看本会话写章记录。 */
  readonly sessionId?: string;
}

export type WritingMethodToolResult =
  | { readonly ok: true; readonly renderer: "generic"; readonly summary: string; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly renderer: "generic"; readonly error: string; readonly summary: string; readonly data?: Record<string, unknown> };

const SUGGESTION_NOTE = "以上只是建议，没有写入任何内容：用 AskUserQuestion 让作者挑或改，作者确认后再用对应工具写入。";

function ok(summary: string, data: Record<string, unknown>): WritingMethodToolResult {
  return { ok: true, renderer: "generic", summary, data };
}

function fail(error: string, summary: string, data?: Record<string, unknown>): WritingMethodToolResult {
  return { ok: false, renderer: "generic", error, summary, ...(data ? { data } : {}) };
}

function text(value: unknown, max = 2_000): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** 已写到的最大章号（chapters/index.json）；读不出为 0。 */
async function latestChapter(bookRoot: string): Promise<number> {
  try {
    const parsed = JSON.parse(await readFile(join(bookRoot, "chapters", "index.json"), "utf8")) as unknown;
    if (!Array.isArray(parsed)) return 0;
    return parsed.reduce<number>((max, entry) => {
      const number = entry && typeof entry === "object" ? (entry as { number?: unknown }).number : undefined;
      return typeof number === "number" && Number.isInteger(number) && number > max ? number : max;
    }, 0);
  } catch {
    return 0;
  }
}

function briefMethod(method: WritingMethod, currentId?: string) {
  return {
    id: method.id,
    name: method.name,
    summary: method.summary,
    fit: method.fit,
    confidence: method.confidence,
    origin: method.origin ?? "builtin",
    layerCount: method.layers.length,
    anchorCount: method.pacingAnchors.length,
    ...(currentId !== undefined ? { current: method.id === currentId } : {}),
  };
}

interface BookContext {
  readonly method: WritingMethod;
  readonly fallback: boolean;
  readonly requestedId: string;
  readonly currentChapter: number;
  readonly profile: PacingProfile;
  readonly stage: WritingMethodStageInfo;
}

async function loadBookContext(input: Readonly<Record<string, unknown>>, deps: WritingMethodToolDeps): Promise<BookContext> {
  const { method, fallback, requestedId } = await getBookWritingMethod(deps.bookRoot);
  const currentChapter = positiveInt(input.chapterNumber) ?? (await latestChapter(deps.bookRoot)) + 1;
  const profile = await loadPacingProfile({
    bookId: deps.bookId,
    bookRoot: deps.bookRoot,
    currentChapter,
    ...(deps.storage ? { storage: deps.storage } : {}),
  });
  const stage = await resolveWritingMethodStage({
    method,
    bookRoot: deps.bookRoot,
    bookId: deps.bookId,
    ...(deps.storage ? { storage: deps.storage } : {}),
    currentChapter,
    profile,
    ...(deps.sessionId ? { sessionId: deps.sessionId } : {}),
  });
  return { method, fallback, requestedId, currentChapter, profile, stage };
}

/** get 里给叙述者看的节奏间隔：技能文案按这些规则名引用，章数按本书每章字数换算。 */
const PACING_GLANCE_RULES: readonly PacingRuleId[] = [
  "climaxSmallWords",
  "climaxMidWords",
  "climaxMidLargeWords",
  "oppressionMaxWords",
  "outlineBatchMaxChapters",
];

const ORIGIN_NOTE = { author: "作者设定", preset: "本书节奏档位", method: "写作法", default: "默认" } as const;

/** 本书节奏档位：给叙述者看档位名与一句话说明，不报阈值数字。 */
function pacingPresetGlance(profile: PacingProfile) {
  const current = profile.pacingPreset;
  const ids: readonly PacingPresetSelection[] = current === "custom" || profile.hasInactiveCustomPacing
    ? [...PACING_PRESET_IDS, "custom"]
    : PACING_PRESET_IDS;
  const options = ids.map((id) => ({
    id,
    label: pacingPresetLabel(id),
    description: id === "custom"
      ? (current === "custom" ? CUSTOM_PACING_PRESET_DESCRIPTION : RESTORE_CUSTOM_PACING_DESCRIPTION)
      : PACING_PRESETS[id].description,
    current: id === current,
  }));
  const description = current === "custom" ? CUSTOM_PACING_PRESET_DESCRIPTION : PACING_PRESETS[current].description;
  const restoreNote = profile.hasInactiveCustomPacing ? RESTORE_CUSTOM_PACING_DESCRIPTION : "";
  return { current, options, text: `本书节奏档位：${pacingPresetLabel(current)}（${description}）${restoreNote}` };
}

function pacingGlance(profile: PacingProfile) {
  const intervals = PACING_GLANCE_RULES.map((id) => {
    const entry = profile.values[id];
    return { id, label: entry.rule.label, value: entry.value, chapters: pacingChapters(profile, id), origin: entry.origin };
  });
  const layout = volumeStageLayout(profile);
  const text = [
    `本书节奏间隔（每章 ${profile.chapterWordCount} 字）：`,
    intervals.map((item) => `${item.label}约 ${item.chapters} 章${item.origin === "default" ? "" : `（${ORIGIN_NOTE[item.origin]}）`}`).join("、"),
    `；卷内四段：${layout.basis}。`,
  ].join("");
  return { intervals, layout, text };
}

/** 写作法相对规则默认的节奏差异（数据 + 一句话）。 */
function pacingChangesOf(method: WritingMethod, profile?: PacingProfile) {
  const changes = writingMethodPacingChanges(method, profile);
  return { changes, text: describeWritingMethodPacingChanges(method, changes, profile?.chapterWordCount) };
}

function layerStatus(method: WritingMethod, stage: WritingMethodStageInfo) {
  const done = new Set(stage.completedLayerIds);
  return method.layers.map((layer) => ({
    id: layer.id,
    title: layer.title,
    target: layer.output.target,
    status: done.has(layer.id) ? "done" : layer.id === stage.currentLayerId ? "current" : "todo",
    questions: layer.questions,
    assist: layer.assist,
    ...(layer.selfChecks ? { selfChecks: layer.selfChecks } : {}),
    ...(layer.source ? { source: layer.source } : {}),
  }));
}

async function actionList(deps: WritingMethodToolDeps): Promise<WritingMethodToolResult> {
  const [{ methods, errors }, current] = await Promise.all([listWritingMethods(deps.bookRoot), getBookWritingMethod(deps.bookRoot)]);
  const lines = methods.map((method) => `${method.id === current.method.id ? "★" : "·"} ${method.name}（${method.id}）：${method.summary}`);
  const errorNote = errors.length > 0 ? `\n有 ${errors.length} 个自定义写作法文件没通过校验：${errors.map((error) => error.file).join("、")}。` : "";
  return ok(`共 ${methods.length} 种写作法，当前「${current.method.name}」。\n${lines.join("\n")}${errorNote}`, {
    currentMethodId: current.method.id,
    methods: methods.map((method) => briefMethod(method, current.method.id)),
    errors,
  });
}

async function actionGet(input: Readonly<Record<string, unknown>>, deps: WritingMethodToolDeps): Promise<WritingMethodToolResult> {
  const context = await loadBookContext(input, deps);
  const { method, stage, currentChapter } = context;
  const layers = layerStatus(method, stage);
  const currentLayer = layers.find((layer) => layer.status === "current");
  const next = nextWritingMethodAnchor(stage, currentChapter);
  const pacing = pacingChangesOf(method, context.profile);
  const glance = pacingGlance(context.profile);
  const preset = pacingPresetGlance(context.profile);
  const parts = [
    `当前写作法「${method.name}」${context.fallback ? `（book.json 指定的「${context.requestedId}」找不到，已按默认方法）` : ""}。`,
    currentLayer ? `正在推进「${currentLayer.title}」：${currentLayer.questions.join(" ")}` : "各层都已有产出。",
    next ? `下一个节奏锚点「${next.label}」在第 ${next.chapter} 章（还有 ${next.chaptersAway} 章）：${next.expectation}` : "",
    `第 ${currentChapter} 章三问：${stage.chapterQuestions.join(" ")}`,
    pacing.text,
    glance.text,
    preset.text,
  ].filter(Boolean);
  return ok(parts.join("\n"), {
    method: briefMethod(method),
    fallback: context.fallback,
    currentChapter,
    targetChapters: context.profile.targetChapters,
    chapterWordCount: context.profile.chapterWordCount,
    ...(context.profile.currentVolume ? { currentVolume: context.profile.currentVolume } : {}),
    layers,
    currentLayerId: stage.currentLayerId ?? null,
    anchors: stage.anchors,
    nextAnchor: next ?? null,
    chapterQuestions: stage.chapterQuestions,
    pacingChanges: pacing.changes,
    pacingIntervals: glance.intervals,
    volumeStageLayout: glance.layout,
    pacingPreset: preset.current,
    pacingPresetOptions: preset.options,
    selfChecks: method.selfChecks ?? [],
    sources: method.sources,
  });
}

async function actionSet(input: Readonly<Record<string, unknown>>, deps: WritingMethodToolDeps): Promise<WritingMethodToolResult> {
  const methodId = text(input.methodId, 64);
  if (!methodId) return fail("method-id-required", "set 需要 methodId；先用 list 看可选写作法。");
  const method = await getWritingMethod(methodId, deps.bookRoot);
  if (!method) return fail("unknown-writing-method", `没有 id 为「${methodId}」的写作法；先用 list 看可选写作法。`);
  // 读取切换前的方法与写入使用同一把可重入锁，避免结果卡记录到另一笔操作的前值。
  const previous = await getBookWritingMethod(deps.bookRoot);
  if (input.expectedMethodId !== undefined && input.expectedMethodId !== previous.method.id) {
    return fail("writing-method-conflict", "本书写作法已变更。为免覆盖后续选择，本次未切换，请重新打开写作法核对。");
  }
  try {
    const written = await updateBookConfig(deps.bookRoot, (current) => {
      if (!current) return null;
      return { ...current, writingMethodId: method.id, updatedAt: new Date().toISOString() };
    });
    if (!written) return fail("book-not-found", "找不到这本书的 book.json，没有切换。");
  } catch (error) {
    if (error instanceof BookConfigUnreadableError) return fail(error.code, error.message);
    throw error;
  }
  const pacing = pacingChangesOf(method);
  return ok(`已切换为「${method.name}」。此操作仅在作者确认后调用；之后层问题、本章三问与节奏锚点都按新写作法换算。\n${pacing.text}`, {
    action: "set",
    method: briefMethod(method),
    previousMethodId: previous.method.id,
    previousMethodName: previous.method.name,
    pacingChanges: pacing.changes,
  });
}

async function actionPace(input: Readonly<Record<string, unknown>>, deps: WritingMethodToolDeps): Promise<WritingMethodToolResult> {
  const pace = typeof input.pace === "string" ? input.pace.trim().toLowerCase() : "";
  const names = PACING_PRESET_IDS.map((id) => `${id}（${PACING_PRESETS[id].label}）`).join(" | ");
  if (!isPacingPresetSelection(pace)) return fail("invalid-pacing-preset", `pace 需要档位：${names}；有保留设置时用 custom 恢复。`);
  const saved = await savePacingPreset(deps.bookRoot, pace);
  if (!saved.ok) return fail(saved.code, saved.explanation);
  const label = pacingPresetLabel(saved.selection);
  const description = pace === "custom"
    ? (saved.selection === "custom" ? "原有手调设置正在生效。" : "已恢复原有设置；没有生效的手调数值，提醒按原档位换算。")
    : PACING_PRESETS[pace].description;
  const restoreNote = saved.hasInactiveCustomPacing ? RESTORE_CUSTOM_PACING_DESCRIPTION : "";
  return ok(
    `本书节奏当前为「${label}」：${description}此操作仅在作者确认后调用。${restoreNote}`,
    {
      action: "pace",
      pacingPreset: saved.selection,
      label,
      previousPacingPreset: saved.previous,
      previousLabel: pacingPresetLabel(saved.previous),
      hasInactiveCustomPacing: saved.hasInactiveCustomPacing,
    },
  );
}

function pickLayer(method: WritingMethod, layerId: string | undefined, stage: WritingMethodStageInfo): WritingMethodLayer | undefined {
  if (layerId) return method.layers.find((layer) => layer.id === layerId);
  return method.layers.find((layer) => layer.id === stage.currentLayerId) ?? method.layers[0];
}

interface Direction {
  readonly title: string;
  readonly direction: string;
  readonly question: string;
}

/** 从模型输出里取 JSON 数组；取不到返回 undefined。 */
export function parseDirections(raw: string, max = 4): Direction[] | undefined {
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    const items = parsed.flatMap((item): Direction[] => {
      if (!item || typeof item !== "object") return [];
      const record = item as Record<string, unknown>;
      const title = text(record.title, 60);
      const direction = text(record.direction, 300);
      if (!title || !direction) return [];
      return [{ title, direction, question: text(record.question, 200) ?? "" }];
    });
    return items.length > 0 ? items.slice(0, max) : undefined;
  } catch {
    return undefined;
  }
}

const COACH_RULES = [
  "你是网文写作教练，只给方向、提问，不代写正文、不替作者拍板。",
  "故事怎么走由作者决定；每个方向都要以一个问题收尾，让作者自己补全。",
  "只输出 JSON 数组，每项 {\"title\":\"短标题\",\"direction\":\"一两句方向\",\"question\":\"问作者的一个问题\"}，不要其他文字。",
].join("\n");

async function actionSuggest(input: Readonly<Record<string, unknown>>, deps: WritingMethodToolDeps): Promise<WritingMethodToolResult> {
  const context = await loadBookContext(input, deps);
  const layerId = text(input.layerId, 64);
  const layer = pickLayer(context.method, layerId, context.stage);
  if (!layer) return fail("unknown-layer", `「${context.method.name}」没有 id 为「${layerId}」的层；用 get 查看层列表。`);
  const authorNote = text(input.note, 1_500);
  const pacing = pacingChangesOf(context.method, context.profile);
  const base = {
    method: briefMethod(context.method),
    layer: { id: layer.id, title: layer.title, target: layer.output.target, questions: layer.questions, assist: layer.assist },
    pacingChanges: pacing.changes,
    writes: "none",
  };
  if (deps.generateText) {
    try {
      const { text: raw } = await deps.generateText({
        messages: [
          { role: "system", content: COACH_RULES },
          {
            role: "user",
            content: [
              `写作法：${context.method.name}；当前层：${layer.title}（产出写到 ${layer.output.target}）。`,
              `这一层要作者回答：${layer.questions.join(" ")}`,
              authorNote ? `作者目前的想法：${authorNote}` : "作者还没给出想法。",
              "给 3 个彼此不同的方向。",
            ].join("\n"),
          },
        ],
        temperature: 0.9,
        maxTokens: 1_200,
      });
      const directions = parseDirections(raw, 3);
      if (directions) {
        return ok(
          `「${layer.title}」的 ${directions.length} 个方向：\n${directions.map((item, index) => `${index + 1}. ${item.title}：${item.direction}${item.question ? `（${item.question}）` : ""}`).join("\n")}\n${pacing.text}\n${SUGGESTION_NOTE}`,
          { ...base, mode: "model", directions },
        );
      }
    } catch {
      // 模型不可用时退回规则化引导
    }
  }
  const guide = [
    ...layer.questions,
    ...(authorNote ? ["你刚才的想法里，哪一点最不能丢？"] : []),
    ...(layer.selfChecks ?? []),
  ];
  return ok(
    `「${layer.title}」先请作者回答这几个问题：\n${guide.map((item, index) => `${index + 1}. ${item}`).join("\n")}\n${pacing.text}\n${SUGGESTION_NOTE}`,
    { ...base, mode: "rules", guideQuestions: guide },
  );
}

interface InspireSignal {
  readonly kind: "anchor" | "phase" | "due-foreshadow" | "dormant-foreshadow" | "stalled-line";
  readonly title: string;
  readonly detail: string;
  readonly question: string;
}

async function stalledLineWarnings(deps: WritingMethodToolDeps): Promise<string[]> {
  if (!deps.storage) return [];
  try {
    const { createNarrativeLineService } = await import("./narrative-line-service.js");
    const service = createNarrativeLineService({
      storage: deps.storage,
      state: {
        bookDir: () => deps.bookRoot,
        loadChapterIndex: async () => {
          try {
            const parsed = JSON.parse(await readFile(join(deps.bookRoot, "chapters", "index.json"), "utf8")) as unknown;
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        },
      },
    });
    const snapshot = await service.getSnapshot({ bookId: deps.bookId });
    return snapshot.warnings.filter((warning) => warning.type === "stalled-conflict").map((warning) => warning.summary);
  } catch {
    return [];
  }
}

async function collectInspireSignals(context: BookContext, deps: WritingMethodToolDeps): Promise<InspireSignal[]> {
  const signals: InspireSignal[] = [];
  const { currentChapter, profile } = context;
  const next = nextWritingMethodAnchor(context.stage, currentChapter);
  if (next) {
    signals.push({
      kind: "anchor",
      title: `离「${next.label}」还有 ${next.chaptersAway} 章`,
      detail: `第 ${next.chapter} 章：${next.expectation}`,
      question: next.chaptersAway <= 1 ? "这个节点打算怎么落？" : "接下来几章要为它铺什么？",
    });
  }
  const phase = foreshadowPhase(currentChapter, profile.targetChapters, profile);
  if (phase !== "development") {
    signals.push({
      kind: "phase",
      title: phase === "finale" ? "已进入终局" : "已进入收敛期",
      detail: phase === "finale" ? "该集中回收伏笔、兑现承诺了。" : "新开大坑要谨慎，优先收已有的线。",
      question: "哪条旧线最该在这里收？",
    });
  }
  const limit = pacingChapters(profile, "remindLimit");
  if (deps.storage) {
    const due = loadDueForeshadows(deps.storage, deps.bookId, currentChapter, { limit, profile });
    for (const hook of due) {
      signals.push({
        kind: "due-foreshadow",
        title: `伏笔「${hook.title}」到回收窗口`,
        detail: hook.status === "overdue" ? `已超出 ${hook.overdueBy} 章。` : "本章附近应推进或回收。",
        question: "这次是回收、推进一步，还是先跟读者再提一次？",
      });
    }
    try {
      const states = loadForeshadowStates(deps.storage, deps.bookId, { beforeChapter: currentChapter });
      const dormant = selectDormantHooks(states.map((state) => ({
        title: state.label,
        status: state.phase,
        ...(state.setupChapter !== undefined ? { setupChapter: state.setupChapter } : {}),
        ...(state.lastProgressChapter !== undefined ? { lastProgressChapter: state.lastProgressChapter } : {}),
      })), currentChapter, { profile, limit });
      for (const hook of dormant) {
        signals.push({
          kind: "dormant-foreshadow",
          title: `伏笔「${hook.title}」${hook.idleChapters} 章没动`,
          detail: "读者可能快忘了。",
          question: "要不要让它在这里露个面？",
        });
      }
    } catch {
      // 读不出伏笔阶段就跳过休眠提醒
    }
  }
  for (const summary of (await stalledLineWarnings(deps)).slice(0, limit)) {
    signals.push({ kind: "stalled-line", title: "剧情线断档", detail: summary, question: "这条线是该推一步，还是暂时收起？" });
  }
  return signals;
}

async function actionInspire(input: Readonly<Record<string, unknown>>, deps: WritingMethodToolDeps): Promise<WritingMethodToolResult> {
  const context = await loadBookContext(input, deps);
  const signals = await collectInspireSignals(context, deps);
  const authorNote = text(input.note, 1_500);
  const base = { method: briefMethod(context.method), currentChapter: context.currentChapter, signals, writes: "none" };
  if (deps.generateText && signals.length > 0) {
    try {
      const { text: raw } = await deps.generateText({
        messages: [
          { role: "system", content: COACH_RULES },
          {
            role: "user",
            content: [
              `写作法：${context.method.name}；马上要写第 ${context.currentChapter} 章。`,
              "当前进度信号：",
              ...signals.map((signal) => `- ${signal.title}：${signal.detail}`),
              authorNote ? `作者说卡在：${authorNote}` : "",
              "结合这些信号给 2 到 4 个具体可写的灵感方向。",
            ].filter(Boolean).join("\n"),
          },
        ],
        temperature: 0.9,
        maxTokens: 1_200,
      });
      const directions = parseDirections(raw, 4);
      if (directions) {
        return ok(
          `第 ${context.currentChapter} 章的灵感方向：\n${directions.map((item, index) => `${index + 1}. ${item.title}：${item.direction}${item.question ? `（${item.question}）` : ""}`).join("\n")}\n${SUGGESTION_NOTE}`,
          { ...base, mode: "model", directions },
        );
      }
    } catch {
      // 退回规则化灵感
    }
  }
  const ideas = signals.slice(0, 4);
  const fallbackIdeas = ideas.length > 0
    ? ideas
    : context.stage.chapterQuestions.map((question) => ({ kind: "anchor" as const, title: "本章三问", detail: question, question }));
  return ok(
    `第 ${context.currentChapter} 章可以从这些地方找灵感：\n${fallbackIdeas.map((item, index) => `${index + 1}. ${item.title}：${item.detail}（${item.question}）`).join("\n")}\n${SUGGESTION_NOTE}`,
    { ...base, mode: "rules", ideas: fallbackIdeas },
  );
}

export async function handleWritingMethod(
  input: Readonly<Record<string, unknown>>,
  deps: WritingMethodToolDeps,
): Promise<WritingMethodToolResult> {
  const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
  switch (action) {
    case "list":
      return actionList(deps);
    case "get":
      return actionGet(input, deps);
    case "set":
      return withBookConfigLock(deps.bookRoot, () => actionSet(input, deps));
    case "pace":
      return actionPace(input, deps);
    case "suggest":
      return actionSuggest(input, deps);
    case "inspire":
      return actionInspire(input, deps);
    default:
      return fail("invalid-action", `未知的 writing.method action：${String(input.action ?? "")}。支持 ${WRITING_METHOD_ACTIONS.join(" | ")}。`);
  }
}
