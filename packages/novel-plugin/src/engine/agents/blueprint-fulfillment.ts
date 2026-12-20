/**
 * 蓝图兑现验收：对照本章蓝图逐场检查正文是否兑现了规划，结果作为审计问题交给叙述者（不改正文）。
 *
 * 检查项：场景 outcome、价值翻转 valueTurn、信息增量 infoPayloads、禁区 forbid、主角目标 protagonistGoal、章末钩子；
 * 另查主要出场人物是否出现。
 *
 * 两层：
 * 1. 确定性层（零 Token）：禁区词与专名命中、信息锚点是否出现、主要出场人物是否出现；
 * 2. 模型层：用会话自带的 generateText 一次判定每一项「兑现 / 部分兑现 / 未兑现」（禁区为「触犯 / 未触犯」），
 *    并附正文证据句。证据句必须真的出现在正文里，否则不采信该条判定（防模型编造证据）。
 *    没有模型、或模型调用失败时跳过，并在结果里注明。
 *
 * 严重度：未兑现 → 审计 critical（门禁 S2，建议修订）；触犯禁区 → 审计 critical 且类别属 S1（必须先改）；
 * 部分兑现 / 证据不足 → warning。确定性层与模型层对同一项都有结论时，触犯禁区取并集，其余以模型为准。
 */
import type { RuntimeTextGenerator } from "@vivy1024/novelfork-core/plugins";

import type { SceneSpec } from "../../handlers/scene-spec-handler.js";
import type { AuditIssue } from "./continuity.js";

/** 触犯禁区的审计类别：已登记为门禁 S1（见 severity-gate 的 S1 类别）。 */
export const BLUEPRINT_FORBID_CATEGORY = "蓝图禁区";
/** 蓝图未兑现的审计类别：门禁 S2（建议修订）。 */
export const BLUEPRINT_FULFILLMENT_CATEGORY = "蓝图兑现";

export type BlueprintCheckKind =
  | "outcome"
  | "valueTurn"
  | "infoPayload"
  | "forbid"
  | "protagonistGoal"
  | "chapterHook"
  | "character";

/** fulfilled 兑现 / partial 部分兑现 / unfulfilled 未兑现 / violated 触犯禁区 / clear 未触犯禁区 / unchecked 本次没判定。 */
export type BlueprintCheckVerdict = "fulfilled" | "partial" | "unfulfilled" | "violated" | "clear" | "unchecked";

export interface BlueprintCheckItem {
  /** 稳定 id：s<场次>.<检查项>[.<序号>]，章级为 chapter.<检查项>。 */
  readonly id: string;
  /** 场次（从 1 开始）；章级检查为 0。 */
  readonly sceneIndex: number;
  readonly kind: BlueprintCheckKind;
  /** 蓝图里写的那一条。 */
  readonly target: string;
  readonly verdict: BlueprintCheckVerdict;
  /** 结论来自哪一层。 */
  readonly layer: "deterministic" | "model" | "none";
  /** 正文证据句（确定性层为命中所在句，模型层为模型给出且经核实存在于正文的句子）。 */
  readonly evidence?: string;
  /** 模型给出的一句理由（可选）。 */
  readonly reason?: string;
}

export interface BlueprintFulfillmentReport {
  readonly items: readonly BlueprintCheckItem[];
  /** 并入审计的问题（未兑现 critical/S2、触犯禁区 critical/S1、部分兑现 warning）。 */
  readonly issues: readonly AuditIssue[];
  readonly counts: {
    readonly fulfilled: number;
    readonly partial: number;
    readonly unfulfilled: number;
    readonly violated: number;
    readonly unchecked: number;
  };
  readonly modelLayer: {
    readonly status: "ran" | "skipped" | "failed";
    /** skipped / failed 时说明原因（给作者看）。 */
    readonly note?: string;
  };
  /** 一句话结论。 */
  readonly summary: string;
}

const GENERIC_CHARACTER_NAMES = new Set(["主角", "配角", "反派", "众人", "路人", "群众", "旁人", "其他人", "某人", "对手", "敌人"]);
const FORBID_PREFIX = /^(?:严禁|禁止|不得|不能|不可|不许|不要|别|切勿|勿|避免|不准)(?:在本场|在本章|本场|本章)?/u;
const FORBID_VERB = /^(?:提前)?(?:提及|提到|出现|泄露|泄漏|透露|揭露|揭示|暴露|说出|写出|点破|交代|使用|让|用)/u;
const MAX_MODEL_CONTENT_CHARS = 24_000;

function normalize(text: string): string {
  return text.toLowerCase().replace(/[\s，。、；：！？,.;:!?'"“”‘’()（）[\]【】《》「」『』—…·-]/gu, "");
}

/** 正文切句（保留原句，用作证据）。 */
function splitSentences(content: string): string[] {
  return content
    .split(/(?<=[。！？!?…\n])/u)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

function sentenceContaining(sentences: readonly string[], term: string): string | undefined {
  const needle = normalize(term);
  if (!needle) return undefined;
  const hit = sentences.find((sentence) => normalize(sentence).includes(needle));
  return hit ? clip(hit) : undefined;
}

function clip(text: string, max = 120): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 引号 / 书名号括起来的词，以及带单位的数字。 */
function explicitAnchors(text: string): string[] {
  const quoted = [...text.matchAll(/[「『“"《【]([^」』”"》】]{1,30})[」』”"》】]/gu)].map((match) => match[1]!.trim());
  const numeric = [...text.matchAll(/\d+(?:\.\d+)?\s*[\u4e00-\u9fa5a-zA-Z%]{0,3}/gu)].map((match) => match[0].trim());
  return [...new Set([...quoted, ...numeric].filter((item) => normalize(item).length > 0))];
}

/** 禁区条目里可做字面命中的词：引号词；否则去掉「不得提及」之类前缀后剩下的短词。 */
export function forbidTerms(rule: string): string[] {
  const quoted = explicitAnchors(rule).filter((term) => !/^\d/u.test(term));
  if (quoted.length > 0) return quoted;
  const rest = rule.trim().replace(FORBID_PREFIX, "").replace(FORBID_VERB, "").replace(/[。.！!]+$/u, "").trim();
  // 去掉前缀后仍很长的，是行为谓词（「主角不得向反派求饶」），字面命中会误报，留给模型层。
  if (!rest || rest === rule.trim() || normalize(rest).length > 10 || /[，,；;]/u.test(rest)) return [];
  return [rest];
}

function bigrams(text: string): Set<string> {
  const value = normalize(text);
  const grams = new Set<string>();
  for (let i = 0; i + 1 < value.length; i += 1) grams.add(value.slice(i, i + 2));
  return grams;
}

/** 条目字面在正文里的二元组覆盖率（0–1）。 */
function bigramCoverage(target: string, contentGrams: ReadonlySet<string>): number {
  const grams = bigrams(target);
  if (grams.size === 0) return 0;
  let hit = 0;
  for (const gram of grams) if (contentGrams.has(gram)) hit += 1;
  return hit / grams.size;
}

interface DraftItem {
  readonly id: string;
  readonly sceneIndex: number;
  readonly kind: BlueprintCheckKind;
  readonly target: string;
}

/** 把蓝图展开成待验收清单。 */
export function listBlueprintChecks(sceneSpec: SceneSpec): DraftItem[] {
  const items: DraftItem[] = [];
  const goal = sceneSpec.protagonistGoal?.trim();
  if (goal) items.push({ id: "chapter.protagonistGoal", sceneIndex: 0, kind: "protagonistGoal", target: goal });
  sceneSpec.scenes.forEach((scene, index) => {
    const n = index + 1;
    if (scene.outcome?.trim()) items.push({ id: `s${n}.outcome`, sceneIndex: n, kind: "outcome", target: scene.outcome.trim() });
    if (scene.valueTurn) items.push({ id: `s${n}.valueTurn`, sceneIndex: n, kind: "valueTurn", target: `${scene.valueTurn.from} → ${scene.valueTurn.to}` });
    (scene.infoPayloads ?? []).forEach((payload, i) => {
      if (payload.trim()) items.push({ id: `s${n}.infoPayload.${i + 1}`, sceneIndex: n, kind: "infoPayload", target: payload.trim() });
    });
    (scene.forbid ?? []).forEach((rule, i) => {
      if (rule.trim()) items.push({ id: `s${n}.forbid.${i + 1}`, sceneIndex: n, kind: "forbid", target: rule.trim() });
    });
  });
  const last = sceneSpec.scenes[sceneSpec.scenes.length - 1];
  const planted = (last?.hooks_planted ?? []).map((hook) => hook.trim()).filter(Boolean);
  items.push({
    id: "chapter.hook",
    sceneIndex: 0,
    kind: "chapterHook",
    target: planted.length > 0 ? planted.join("；") : "章末留下让读者想读下一章的悬念或钩子",
  });
  return items;
}

type DeterministicVerdict = { readonly verdict: BlueprintCheckVerdict; readonly evidence?: string };

function deterministicCheck(item: DraftItem, sentences: readonly string[], contentGrams: ReadonlySet<string>): DeterministicVerdict {
  switch (item.kind) {
    case "forbid": {
      const terms = forbidTerms(item.target);
      if (terms.length === 0) return { verdict: "unchecked" };
      for (const term of terms) {
        const evidence = sentenceContaining(sentences, term);
        if (evidence) return { verdict: "violated", evidence };
      }
      return { verdict: "clear" };
    }
    case "infoPayload": {
      const anchors = explicitAnchors(item.target);
      if (anchors.length > 0) {
        const found = anchors.map((anchor) => sentenceContaining(sentences, anchor));
        const hits = found.filter((value): value is string => Boolean(value));
        if (hits.length === anchors.length) return { verdict: "fulfilled", evidence: hits[0] };
        if (hits.length > 0) return { verdict: "partial", evidence: hits[0] };
        return { verdict: "unfulfilled" };
      }
      const whole = sentenceContaining(sentences, item.target);
      if (whole) return { verdict: "fulfilled", evidence: whole };
      // 没有字面锚点时只能看字面覆盖；覆盖高算出现，低的交给模型（无模型时记部分兑现、提醒人工核对）。
      return bigramCoverage(item.target, contentGrams) >= 0.6 ? { verdict: "fulfilled" } : { verdict: "unchecked" };
    }
    case "character": {
      const evidence = sentenceContaining(sentences, item.target);
      return evidence ? { verdict: "fulfilled", evidence } : { verdict: "unfulfilled" };
    }
    default:
      return { verdict: "unchecked" };
  }
}

function characterChecks(sceneSpec: SceneSpec): DraftItem[] {
  const seen = new Set<string>();
  const items: DraftItem[] = [];
  sceneSpec.scenes.forEach((scene, index) => {
    for (const raw of scene.characters ?? []) {
      const name = raw.trim();
      if (!name || GENERIC_CHARACTER_NAMES.has(name) || seen.has(name) || normalize(name).length > 12) continue;
      seen.add(name);
      items.push({ id: `s${index + 1}.character.${items.length + 1}`, sceneIndex: index + 1, kind: "character", target: name });
    }
  });
  return items;
}

const KIND_LABEL: Readonly<Record<BlueprintCheckKind, string>> = {
  outcome: "场景结果",
  valueTurn: "价值翻转",
  infoPayload: "信息增量",
  forbid: "禁区",
  protagonistGoal: "主角目标",
  chapterHook: "章末钩子",
  character: "出场人物",
};

function buildModelMessages(sceneSpec: SceneSpec, content: string, items: readonly DraftItem[]) {
  const lines = items.map((item) => {
    const where = item.sceneIndex > 0 ? `第${item.sceneIndex}场` : "全章";
    return `- id=${item.id}｜${where}｜${KIND_LABEL[item.kind]}：${item.target}`;
  });
  const text = content.length > MAX_MODEL_CONTENT_CHARS ? content.slice(0, MAX_MODEL_CONTENT_CHARS) : content;
  return [
    {
      role: "system" as const,
      content: [
        "你是网文章节蓝图验收员。只做一件事：对照作者批准的本章蓝图，判断正文是否兑现了每一条规划。",
        "判定标准：",
        "- 场景结果 / 价值翻转 / 信息增量 / 主角目标 / 章末钩子：fulfilled=正文明确写出；partial=只写了一部分或只是暗示；unfulfilled=正文没有写到。",
        "- 禁区：violated=正文触犯了这条禁区（提前泄露、角色失真等）；clear=没有触犯。",
        "- evidence 必须是从正文原样摘出的一句话（不改字）；unfulfilled 与 clear 可以留空。",
        "- 只依据正文判断，不要评价文笔，不要给修改建议。",
        "只输出 JSON：{\"items\":[{\"id\":\"…\",\"verdict\":\"fulfilled|partial|unfulfilled|violated|clear\",\"evidence\":\"…\",\"reason\":\"一句话\"}]}",
      ].join("\n"),
    },
    {
      role: "user" as const,
      content: [
        `第${sceneSpec.chapter}章《${sceneSpec.title}》蓝图验收项：`,
        ...lines,
        "",
        `正文${text.length < content.length ? "（已截取前段）" : ""}：`,
        text,
      ].join("\n"),
    },
  ];
}

function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/iu)?.[1]?.trim();
  const candidate = fenced ?? text.trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as unknown;
  } catch {
    return undefined;
  }
}

const MODEL_VERDICTS = new Set<BlueprintCheckVerdict>(["fulfilled", "partial", "unfulfilled", "violated", "clear"]);

type ModelVerdict = { readonly verdict: BlueprintCheckVerdict; readonly evidence?: string; readonly reason?: string };

/** 解析模型判定；证据句不在正文里的判定降为「部分兑现」并去掉证据（禁区判定则不采信）。 */
export function parseModelVerdicts(raw: string, items: readonly DraftItem[], content: string): Map<string, ModelVerdict> | null {
  const parsed = extractJson(raw);
  const list = parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)
    ? (parsed as { items: unknown[] }).items
    : null;
  if (!list) return null;
  const known = new Map(items.map((item) => [item.id, item]));
  const normalizedContent = normalize(content);
  const result = new Map<string, ModelVerdict>();
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const item = known.get(id);
    const verdict = typeof rec.verdict === "string" ? rec.verdict.trim() as BlueprintCheckVerdict : undefined;
    if (!item || !verdict || !MODEL_VERDICTS.has(verdict)) continue;
    // 禁区只接受 violated / clear；其余项不接受 violated / clear。
    if ((item.kind === "forbid") !== (verdict === "violated" || verdict === "clear")) continue;
    const evidenceRaw = typeof rec.evidence === "string" ? rec.evidence.trim() : "";
    const evidenceVerified = evidenceRaw.length > 0 && normalize(evidenceRaw).length >= 4 && normalizedContent.includes(normalize(evidenceRaw));
    const reason = typeof rec.reason === "string" && rec.reason.trim() ? clip(rec.reason.trim(), 80) : undefined;
    if (verdict === "violated" && !evidenceVerified) continue;
    if ((verdict === "fulfilled") && !evidenceVerified) {
      result.set(id, { verdict: "partial", ...(reason ? { reason } : {}) });
      continue;
    }
    result.set(id, {
      verdict,
      ...(evidenceVerified ? { evidence: clip(evidenceRaw) } : {}),
      ...(reason ? { reason } : {}),
    });
  }
  return result;
}

function toIssue(item: BlueprintCheckItem): AuditIssue | null {
  const where = item.sceneIndex > 0 ? `第${item.sceneIndex}场` : "本章";
  const label = KIND_LABEL[item.kind];
  const evidence = item.evidence ? `正文证据：「${item.evidence}」。` : "";
  const reason = item.reason ? `（${item.reason}）` : "";
  if (item.verdict === "violated") {
    return {
      severity: "critical",
      category: BLUEPRINT_FORBID_CATEGORY,
      description: `发生了什么：${where}触犯了蓝图禁区「${item.target}」。${evidence}${reason}为什么要看：禁区是规划时定下的底牌与人物底线，提前泄露或让角色失真，后文的伏笔与人设都会被拖垮。`,
      suggestion: "建议怎么做：改掉触犯禁区的段落后重新提交；如果作者已决定放开这条禁区，先改蓝图（chapter.blueprint）再提交。",
    };
  }
  if (item.verdict === "unfulfilled") {
    return {
      severity: "critical",
      category: BLUEPRINT_FULFILLMENT_CATEGORY,
      description: `发生了什么：${where}的${label}「${item.target}」在正文里没有写到。${reason}为什么要看：蓝图是作者批准的本章规划，这一项没兑现，本章的戏剧变化或信息交付就缺了一块，后面几章按蓝图接续时会对不上。`,
      suggestion: "建议怎么做：补写这一项后用 mode=\"revision\" 重新提交；如果是有意改了走向，向作者说明并更新蓝图。",
    };
  }
  if (item.verdict === "partial") {
    return {
      severity: "warning",
      category: BLUEPRINT_FULFILLMENT_CATEGORY,
      description: `发生了什么：${where}的${label}「${item.target}」只部分兑现，或正文里找不到能直接对上的句子。${evidence}${reason}为什么要看：读者可能感受不到这一处规划。`,
      suggestion: "建议怎么做：核对这一段是否写清楚了；写清楚了可以不改。",
    };
  }
  return null;
}

export interface BlueprintFulfillmentInput {
  readonly sceneSpec: SceneSpec;
  readonly content: string;
  /** 会话自带的文本生成；缺省时只跑确定性层。 */
  readonly generateText?: RuntimeTextGenerator;
}

export async function checkBlueprintFulfillment(input: BlueprintFulfillmentInput): Promise<BlueprintFulfillmentReport> {
  const { sceneSpec, content } = input;
  const sentences = splitSentences(content);
  const contentGrams = bigrams(content);
  const drafts = [...listBlueprintChecks(sceneSpec), ...characterChecks(sceneSpec)];
  const deterministic = new Map(drafts.map((item) => [item.id, deterministicCheck(item, sentences, contentGrams)]));

  // 出场人物只看确定性层；其余项交给模型。
  const modelItems = drafts.filter((item) => item.kind !== "character");
  let modelVerdicts: Map<string, ModelVerdict> | null = null;
  let modelLayer: BlueprintFulfillmentReport["modelLayer"];
  if (!input.generateText) {
    modelLayer = { status: "skipped", note: "当前会话没有可用模型，这次只做了确定性检查（禁区词、信息锚点、出场人物）；场景结果、价值翻转、主角目标与章末钩子没有判定。" };
  } else if (modelItems.length === 0) {
    modelLayer = { status: "skipped", note: "蓝图里没有需要模型判定的项。" };
  } else {
    try {
      const response = await input.generateText({
        messages: buildModelMessages(sceneSpec, content, modelItems),
        temperature: 0,
        maxTokens: 2048,
      });
      modelVerdicts = parseModelVerdicts(response.text, modelItems, content);
      modelLayer = modelVerdicts
        ? { status: "ran" }
        : { status: "failed", note: "模型的验收回复无法解析，这次只采用了确定性检查的结论。" };
    } catch (error) {
      modelLayer = { status: "failed", note: `模型验收调用失败（${clip(error instanceof Error ? error.message : String(error), 80)}），这次只采用了确定性检查的结论。` };
    }
  }

  const items: BlueprintCheckItem[] = drafts.map((draft) => {
    const det = deterministic.get(draft.id) ?? { verdict: "unchecked" as const };
    const model = modelVerdicts?.get(draft.id);
    // 触犯禁区取并集：任一层有带证据的命中就算触犯。
    if (draft.kind === "forbid") {
      if (det.verdict === "violated") return { ...draft, verdict: "violated", layer: "deterministic", ...(det.evidence ? { evidence: det.evidence } : {}) };
      if (model) return { ...draft, verdict: model.verdict, layer: "model", ...(model.evidence ? { evidence: model.evidence } : {}), ...(model.reason ? { reason: model.reason } : {}) };
      return { ...draft, verdict: det.verdict, layer: det.verdict === "unchecked" ? "none" : "deterministic" };
    }
    if (model) return { ...draft, verdict: model.verdict, layer: "model", ...(model.evidence ? { evidence: model.evidence } : {}), ...(model.reason ? { reason: model.reason } : {}) };
    if (det.verdict !== "unchecked") return { ...draft, verdict: det.verdict, layer: "deterministic", ...(det.evidence ? { evidence: det.evidence } : {}) };
    // 无模型时，没有字面锚点的信息增量提醒人工核对（部分兑现 / warning），不判未兑现。
    if (draft.kind === "infoPayload" && !modelVerdicts) return { ...draft, verdict: "partial", layer: "deterministic" };
    return { ...draft, verdict: "unchecked", layer: "none" };
  });

  const issues = items.map(toIssue).filter((issue): issue is AuditIssue => issue !== null);
  const counts = {
    fulfilled: items.filter((item) => item.verdict === "fulfilled" || item.verdict === "clear").length,
    partial: items.filter((item) => item.verdict === "partial").length,
    unfulfilled: items.filter((item) => item.verdict === "unfulfilled").length,
    violated: items.filter((item) => item.verdict === "violated").length,
    unchecked: items.filter((item) => item.verdict === "unchecked").length,
  };
  const parts = [
    `兑现 ${counts.fulfilled}`,
    counts.partial > 0 ? `部分兑现 ${counts.partial}` : "",
    counts.unfulfilled > 0 ? `未兑现 ${counts.unfulfilled}` : "",
    counts.violated > 0 ? `触犯禁区 ${counts.violated}` : "",
    counts.unchecked > 0 ? `未判定 ${counts.unchecked}` : "",
  ].filter(Boolean);
  const summary = `蓝图兑现：${parts.join(" / ")}${modelLayer.status === "ran" ? "" : "（未经模型判定）"}`;
  return { items, issues, counts, modelLayer, summary };
}
