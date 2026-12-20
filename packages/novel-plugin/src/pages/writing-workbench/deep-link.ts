/**
 * 统一工作台深链协议（T2.3）：结果卡的 artifact 携带 deep-link，前端按目标
 * 切到五步流程对应页面并定位到具体条目/章节/文档。
 *
 * artifact 形态（tool-results 侧只读不写死 UI）：
 *   kind = "workbench-deep-link"
 *   id   = 深链字符串，如 "chapter:12" / "jingwei-entry:<id>"
 *   metadata.bookId / metadata.label 可选
 *
 * 目标类型与五步页面的对应关系：
 * - chapter:N          → 01 画布（章节稿纸，聚焦第 N 章）
 * - world-map:<id>     → 03 世界 › 世界地图，定位经纬条目对应地点
 * - jingwei-entry:<id> → 03 世界 › 设定条目详情
 * - outline-volume:<n> → 02 谋篇 › 大纲总览
 * - foreshadow:<id>    → 02 谋篇 › 伏笔中心
 * - memory-chapter:<n> → 02 谋篇 › 章后事实
 * - style-preset       → 04 拆书/文风 › 文风预设
 * - mechanism          → 04 拆书/文风 › 桥段套路卡
 * - dissect-doc:<path> → 04 拆书/文风 › 拆书库文档
 * - workflow-proposal:<recipeId> → 工作流面板，打开该方案的 AI 提议差异审阅
 */

export type WorkbenchDeepLinkTarget =
  | { readonly type: "chapter"; readonly chapterNumber: number }
  | { readonly type: "world-map"; readonly entryId: string }
  | { readonly type: "jingwei-entry"; readonly entryId: string }
  | { readonly type: "outline-volume"; readonly volumeIndex?: number }
  | { readonly type: "foreshadow"; readonly entryId?: string }
  | { readonly type: "memory-chapter"; readonly chapterNumber?: number }
  | { readonly type: "style-preset"; readonly presetId?: string }
  | { readonly type: "mechanism"; readonly mechanismId?: string }
  | { readonly type: "dissect-doc"; readonly path: string }
  | { readonly type: "workflow-proposal"; readonly recipeId: string };

export const WORKBENCH_DEEP_LINK_ARTIFACT_KIND = "workbench-deep-link";

export interface WorkbenchDeepLink {
  readonly target: WorkbenchDeepLinkTarget;
  /** 结果卡上的按钮文案，例如「打开第 12 章」。 */
  readonly label?: string;
}

function positiveInt(raw: string): number | null {
  if (!/^\d{1,6}$/u.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** 解析深链字符串；不认识的返回 null（调用方降级为普通打开行为）。 */
export function parseWorkbenchDeepLinkId(id: unknown): WorkbenchDeepLinkTarget | null {
  if (typeof id !== "string") return null;
  const trimmed = id.trim();
  if (!trimmed) return null;

  const chapter = /^chapter:(\d+)$/u.exec(trimmed);
  if (chapter) {
    const n = positiveInt(chapter[1]!);
    return n ? { type: "chapter", chapterNumber: n } : null;
  }

  const worldMap = /^world-map:(.+)$/u.exec(trimmed);
  if (worldMap && worldMap[1]!.trim()) return { type: "world-map", entryId: worldMap[1]!.trim() };

  const entry = /^jingwei-entry:(.+)$/u.exec(trimmed);
  if (entry && entry[1]!.trim()) return { type: "jingwei-entry", entryId: entry[1]!.trim() };

  const volume = /^outline-volume(?::(\d+))?$/u.exec(trimmed);
  if (volume) {
    const n = volume[1] ? positiveInt(volume[1]) : null;
    return { type: "outline-volume", ...(n ? { volumeIndex: n } : {}) };
  }

  const foreshadow = /^foreshadow(?::(.+))?$/u.exec(trimmed);
  if (foreshadow) {
    const entryId = foreshadow[1]?.trim();
    return { type: "foreshadow", ...(entryId ? { entryId } : {}) };
  }

  const memoryChapter = /^memory-chapter(?::(\d+))?$/u.exec(trimmed);
  if (memoryChapter) {
    const n = memoryChapter[1] ? positiveInt(memoryChapter[1]) : null;
    return { type: "memory-chapter", ...(n ? { chapterNumber: n } : {}) };
  }

  const stylePreset = /^style-preset(?::(.+))?$/u.exec(trimmed);
  if (stylePreset) {
    const presetId = stylePreset[1]?.trim();
    return { type: "style-preset", ...(presetId ? { presetId } : {}) };
  }

  const mechanism = /^mechanism(?::(.+))?$/u.exec(trimmed);
  if (mechanism) {
    const mechanismId = mechanism[1]?.trim();
    return { type: "mechanism", ...(mechanismId ? { mechanismId } : {}) };
  }

  const dissectDoc = /^dissect-doc:(.+)$/u.exec(trimmed);
  if (dissectDoc && dissectDoc[1]!.trim()) return { type: "dissect-doc", path: dissectDoc[1]!.trim() };

  const workflowProposal = /^workflow-proposal:(.+)$/u.exec(trimmed);
  if (workflowProposal && workflowProposal[1]!.trim()) return { type: "workflow-proposal", recipeId: workflowProposal[1]!.trim() };

  return null;
}

/** 由深链目标生成规范字符串 id（工具/结果卡写入 artifact 时使用）。 */
export function formatWorkbenchDeepLinkId(target: WorkbenchDeepLinkTarget): string {
  switch (target.type) {
    case "chapter": return `chapter:${target.chapterNumber}`;
    case "world-map": return `world-map:${target.entryId}`;
    case "jingwei-entry": return `jingwei-entry:${target.entryId}`;
    case "outline-volume": return target.volumeIndex ? `outline-volume:${target.volumeIndex}` : "outline-volume";
    case "foreshadow": return target.entryId ? `foreshadow:${target.entryId}` : "foreshadow";
    case "memory-chapter": return target.chapterNumber ? `memory-chapter:${target.chapterNumber}` : "memory-chapter";
    case "style-preset": return target.presetId ? `style-preset:${target.presetId}` : "style-preset";
    case "mechanism": return target.mechanismId ? `mechanism:${target.mechanismId}` : "mechanism";
    case "dissect-doc": return `dissect-doc:${target.path}`;
    case "workflow-proposal": return `workflow-proposal:${target.recipeId}`;
  }
}

interface DeepLinkArtifactInput {
  readonly kind?: unknown;
  readonly id?: unknown;
  readonly metadata?: unknown;
}

/** 从 tool-result artifact 解析深链；metadata.target 优先（结构化），退回解析 id 字符串。 */
export function resolveWorkbenchDeepLink(artifact: DeepLinkArtifactInput | null | undefined): WorkbenchDeepLink | null {
  if (!artifact || artifact.kind !== WORKBENCH_DEEP_LINK_ARTIFACT_KIND) return null;
  const metadata = artifact.metadata && typeof artifact.metadata === "object"
    ? artifact.metadata as Record<string, unknown>
    : undefined;
  const label = typeof metadata?.label === "string" && metadata.label.trim() ? metadata.label.trim() : undefined;

  // 结构化 target：{type:"chapter",chapterNumber:12} —— 服务端序列化直出。
  const structured = metadata?.target;
  if (structured && typeof structured === "object") {
    const record = structured as Record<string, unknown>;
    const type = typeof record.type === "string" ? record.type : "";
    if (type === "chapter" && typeof record.chapterNumber === "number" && record.chapterNumber > 0) {
      return { target: { type: "chapter", chapterNumber: Math.trunc(record.chapterNumber) }, ...(label ? { label } : {}) };
    }
    if (type === "world-map" && typeof record.entryId === "string" && record.entryId) {
      return { target: { type: "world-map", entryId: record.entryId }, ...(label ? { label } : {}) };
    }
    if (type === "jingwei-entry" && typeof record.entryId === "string" && record.entryId) {
      return { target: { type: "jingwei-entry", entryId: record.entryId }, ...(label ? { label } : {}) };
    }
    if (type === "outline-volume") {
      const volumeIndex = typeof record.volumeIndex === "number" && record.volumeIndex > 0 ? Math.trunc(record.volumeIndex) : undefined;
      return { target: { type: "outline-volume", ...(volumeIndex ? { volumeIndex } : {}) }, ...(label ? { label } : {}) };
    }
    if (type === "foreshadow") {
      const entryId = typeof record.entryId === "string" && record.entryId ? record.entryId : undefined;
      return { target: { type: "foreshadow", ...(entryId ? { entryId } : {}) }, ...(label ? { label } : {}) };
    }
    if (type === "memory-chapter") {
      const chapterNumber = typeof record.chapterNumber === "number" && record.chapterNumber > 0 ? Math.trunc(record.chapterNumber) : undefined;
      return { target: { type: "memory-chapter", ...(chapterNumber ? { chapterNumber } : {}) }, ...(label ? { label } : {}) };
    }
    if (type === "style-preset") return { target: { type: "style-preset" }, ...(label ? { label } : {}) };
    if (type === "mechanism") return { target: { type: "mechanism" }, ...(label ? { label } : {}) };
    if (type === "dissect-doc" && typeof record.path === "string" && record.path) {
      return { target: { type: "dissect-doc", path: record.path }, ...(label ? { label } : {}) };
    }
    if (type === "workflow-proposal" && typeof record.recipeId === "string" && record.recipeId.trim()) {
      return { target: { type: "workflow-proposal", recipeId: record.recipeId.trim() }, ...(label ? { label } : {}) };
    }
  }

  const parsed = parseWorkbenchDeepLinkId(artifact.id);
  if (!parsed) return null;
  return { target: parsed, ...(label ? { label } : {}) };
}
