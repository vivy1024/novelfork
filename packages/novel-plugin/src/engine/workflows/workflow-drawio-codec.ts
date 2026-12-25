/**
 * 工作流图 ⇄ draw.io mxfile 双向无损编解码（纯函数，无 Node/DOM 专有依赖）。
 *
 * 设计约束：
 * - 单一权威源：工作流版本账本（workflow-ledger.ts）是唯一权威，draw.io 只是交互视图。
 * - 无损携带：Runtime `server/lib/drawio/xml.ts` 的 unwrapUserObject 与浏览器 mxGraph 都会剥离
 *   未知 XML 属性，但会原样保留 `<mxCell id="...">` 与 `style` 分号键值串。
 *   因此节点完整配置编码在 `style` 的 `nfNode=<base64url>;`，连线元数据编码在 `nfEdge=<base64url>;`，
 *   方案级元数据编码在起点节点的 `nfRecipe=<base64url>;`；超长字段自动降级为 `truncatedRef: true`，
 *   解码时按 `baseRecipe` id 回填，确保小方案脱离基准也 100% 无损、大方案也永不超限。
 * - 保留 id 映射：draw.io 的 `"0"` 与 `"1"` 为根与默认图层保留 id，编解码时做双射转义。
 * - 未识别图形：用户自由画出的图形 / 便签绝不静默丢弃，也绝不直接覆盖已发布方案；
 *   统一转为 `unrecognizedSuggestions` + 候选 `ops`，交给 `proposeWorkflowEdit` 做三色差异审阅。
 */

import { stableStringify } from "../canvas-collab/change-set.js";
import type { NovelWorkflowStepKind } from "./novel-workflows.js";
import {
  applyWorkflowOps,
  checkWorkflowGraph,
  layoutWorkflowGraph,
  WORKFLOW_GRAPH_SCHEMA_VERSION,
  WORKFLOW_NODE_WIDTH,
  WORKFLOW_RUNNER_KINDS,
  type WorkflowExplanationText,
  type WorkflowGateNode,
  type WorkflowGraphEdge,
  type WorkflowGraphIssue,
  type WorkflowGraphLayout,
  type WorkflowGraphNode,
  type WorkflowGraphOp,
  type WorkflowGraphRecipe,
  type WorkflowNodePosition,
  type WorkflowNodeType,
  type WorkflowRunnerKind,
  type WorkflowRunnerNode,
  type WorkflowStepNode,
} from "./workflow-graph.js";

/** 与 Runtime `shared/drawio.ts` 保持一致的上限常量。 */
export const WORKFLOW_DRAWIO_MAX_XML_BYTES = 256 * 1024;
export const WORKFLOW_DRAWIO_MAX_CELLS = 500;
/** 单个 style 元数据段长度上限（与 Runtime Drawio(action="apply") 的 style 4096 上限对齐并留出样式前缀余量）。 */
const MAX_STYLE_META_CHARS = 3400;
/** 单个 cell 组合 style（基础样式 + nfNode + nfRecipe）硬上限，避免超过 Runtime 4096 限制。 */
const MAX_COMBINED_STYLE_CHARS = 4096;
/** XML 解析最大嵌套深度，防止恶意深度嵌套输入引发栈溢出。 */
const MAX_XML_DEPTH = 64;

export const DRAWIO_META_NODE_KEY = "nfNode";
export const DRAWIO_META_EDGE_KEY = "nfEdge";
export const DRAWIO_META_RECIPE_KEY = "nfRecipe";

const STEP_KINDS: readonly NovelWorkflowStepKind[] = [
  "context-load",
  "deduce-scene",
  "guided-plan",
  "approval-gate",
  "writer-generate",
  "adversarial-audit",
  "audit",
  "outline-plan",
  "post-settlement",
  "canvas-open",
  "custom-tool",
];

const NODE_HEIGHT: Readonly<Record<WorkflowNodeType, number>> = {
  start: 52,
  end: 52,
  join: 56,
  gate: 64,
  step: 76,
  runner: 76,
};

const NODE_STYLE_BASE: Readonly<Record<WorkflowNodeType, string>> = {
  start: "rounded=1;whiteSpace=wrap;html=0;arcSize=50;fillColor=#d5e8d4;strokeColor=#2e7d32;fontColor=#1b5e20;fontStyle=1;fontSize=12;",
  end: "rounded=1;whiteSpace=wrap;html=0;arcSize=50;fillColor=#e1d5e7;strokeColor=#6a1b9a;fontColor=#4a148c;fontStyle=1;fontSize=12;",
  join: "ellipse;whiteSpace=wrap;html=0;fillColor=#fff2cc;strokeColor=#b7791f;fontColor=#744210;fontStyle=1;fontSize=12;",
  gate: "rhombus;whiteSpace=wrap;html=0;fillColor=#ffe6cc;strokeColor=#c05621;fontColor=#7b341e;fontStyle=1;fontSize=12;",
  step: "rounded=1;whiteSpace=wrap;html=0;arcSize=10;fillColor=#dae8fc;strokeColor=#2b6cb0;fontColor=#1a365d;fontSize=12;",
  runner: "shape=hexagon;perimeter=hexagonPerimeter2;whiteSpace=wrap;html=0;size=0.12;fillColor=#d0ebff;strokeColor=#0b7285;fontColor=#0c4a6e;fontSize=12;",
};

const EDGE_NEXT_STYLE = "edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=0;strokeColor=#4a5568;strokeWidth=1.5;endArrow=block;endFill=1;fontSize=11;";
const EDGE_REJECT_STYLE = "edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=0;dashed=1;strokeColor=#c53030;strokeWidth=1.5;endArrow=block;endFill=1;fontColor=#9b2c2c;fontSize=11;";

// ─── 类型 ────────────────────────────────────────────────────────────────────

export type WorkflowDrawioEncodeResult =
  | {
      readonly ok: true;
      readonly xml: string;
      readonly cellCount: number;
      readonly byteLength: number;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly explanation: WorkflowExplanationText;
    };

export interface DrawioUnrecognizedSuggestion {
  readonly cellId: string;
  readonly rawLabel: string;
  readonly shapeSummary: string;
  readonly suggestedNodeId: string;
  readonly suggestedType: WorkflowNodeType;
  readonly suggestedOps: readonly WorkflowGraphOp[];
  readonly explanation: WorkflowExplanationText;
}

export type DrawioToWorkflowResult =
  | {
      readonly ok: true;
      readonly recipe: WorkflowGraphRecipe;
      readonly ops: readonly WorkflowGraphOp[];
      readonly issues: readonly WorkflowGraphIssue[];
      readonly recognizedNodeCount: number;
      readonly recognizedEdgeCount: number;
      readonly unrecognizedSuggestions: readonly DrawioUnrecognizedSuggestion[];
      readonly hasStructuralChanges: boolean;
      readonly hasLayoutChanges: boolean;
      readonly hasUnrecognized: boolean;
      /** XML 中携带的方案 id（用于拦截跨方案误粘贴）。 */
      readonly sourceRecipeId?: string;
      /** 解码时无法从 baseRecipe 回填的 omitted 大字段（格式 `node:<id>.<field>` 或 `recipe.<field>`）。 */
      readonly unresolvedOmittedFields: readonly string[];
      /** 若 ops 未能干净通过 applyWorkflowOps 校验，携带三段说明供上层决定拒绝或引导修复。 */
      readonly opsError?: WorkflowExplanationText;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly explanation: WorkflowExplanationText;
    };

export interface DrawioToWorkflowOptions {
  /** 基准方案：用于回填超长元数据、判定删除/改动与计算增量 ops。 */
  readonly baseRecipe?: WorkflowGraphRecipe;
}

interface EncodedNodeMeta {
  readonly v: 1;
  readonly node: Record<string, unknown>;
  /** 因 style 长度限制省略的大字段名；解码时从 baseRecipe 同 id 节点补回。 */
  readonly omitted?: readonly string[];
}

interface EncodedEdgeMeta {
  readonly v: 1;
  readonly id: string;
  readonly kind: "next" | "reject";
  readonly outcome?: string;
}

interface EncodedRecipeMeta {
  readonly v: 1;
  readonly id: string;
  readonly name: string;
  readonly commandId: string;
  readonly description: string;
  readonly genre?: string;
  readonly status: "draft" | "published";
  readonly revision: number;
  readonly createdBy?: "author" | "narrator" | "evolution";
  readonly scope?: "book" | "workspace";
  readonly executionPolicy?: "auto" | "plan-then-run";
  readonly inputSchema?: WorkflowGraphRecipe["inputSchema"];
  readonly resultStrategy: WorkflowGraphRecipe["resultStrategy"];
  readonly maxRetries: number;
  readonly omitted?: readonly string[];
}

// ─── Base64URL（兼容 Node/Bun 与浏览器） ────────────────────────────────────

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  const base64 = btoa(binary);
  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(input: string): Uint8Array | null {
  try {
    const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + "=".repeat(padLen);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function encodeJsonMeta(value: unknown): string {
  return bytesToBase64Url(textEncoder.encode(JSON.stringify(value)));
}

function decodeJsonMeta<T>(encoded: string): T | null {
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const bytes = base64UrlToBytes(encoded);
  if (!bytes) return null;
  try {
    return JSON.parse(textDecoder.decode(bytes)) as T;
  } catch {
    return null;
  }
}

function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

// ─── draw.io 保留 cell ID 双射转义 ──────────────────────────────────────────

const RESERVED_PREFIX = "__nf_cell_";
const ESCAPED_PREFIX = "__nf_cell_esc_";

export function escapeDrawioCellId(id: string): string {
  if (id === "0") return `${RESERVED_PREFIX}0`;
  if (id === "1") return `${RESERVED_PREFIX}1`;
  if (id.startsWith(RESERVED_PREFIX)) return `${ESCAPED_PREFIX}${id.slice(RESERVED_PREFIX.length)}`;
  return id;
}

export function unescapeDrawioCellId(cellId: string): string {
  if (cellId === `${RESERVED_PREFIX}0`) return "0";
  if (cellId === `${RESERVED_PREFIX}1`) return "1";
  if (cellId.startsWith(ESCAPED_PREFIX)) return `${RESERVED_PREFIX}${cellId.slice(ESCAPED_PREFIX.length)}`;
  return cellId;
}

// ─── style 键值读写 ──────────────────────────────────────────────────────────

function parseStyleMap(style: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!style) return map;
  for (const part of style.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) map.set(trimmed, "");
    else map.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
  }
  return map;
}

function appendStyleMeta(baseStyle: string, extras: Readonly<Record<string, string>>): string {
  const normalized = baseStyle.endsWith(";") || baseStyle === "" ? baseStyle : `${baseStyle};`;
  const parts = Object.entries(extras)
    .filter(([, val]) => val.length > 0)
    .map(([key, val]) => `${key}=${val};`)
    .join("");
  return `${normalized}${parts}`;
}

// ─── XML 转义 / 实体解码 / 极小解析器 ────────────────────────────────────────

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    .replace(/\r\n/g, "&#10;")
    .replace(/\n/g, "&#10;")
    .replace(/\r/g, "&#10;");
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: "\u00a0",
  quot: '"',
};

function codePointToString(code: number): string | undefined {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return undefined;
  // 跳过 UTF-16 代理区码点，与 Runtime xml.ts 保持一致。
  if (code >= 0xd800 && code <= 0xdfff) return undefined;
  try {
    return String.fromCodePoint(code);
  } catch {
    return undefined;
  }
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);/g, (match, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      return codePointToString(Number.parseInt(body.slice(2), 16)) ?? match;
    }
    if (body.startsWith("#")) {
      return codePointToString(Number.parseInt(body.slice(1), 10)) ?? match;
    }
    return NAMED_ENTITIES[body] ?? match;
  });
}

/**
 * 将 draw.io 标签转为纯文本。
 * 注意：parseXmlSubset 已对 XML 属性值解码过一次实体，这里严禁再次解码以免把 `&amp;`/`&lt;` 双重解码。
 * 仅当 `isHtml=true`（style 含 `html=1` 或明显来自富文本编辑器）时剥离 HTML 标签并对 HTML 内容做一次实体解码。
 */
function normalizeDrawioLabel(raw: string, isHtml: boolean): string {
  if (!raw) return "";
  let text = raw;
  if (isHtml && /<\/?(?:br|div|p|span|b|i|u|font|strong|em|h[1-6]|li|ul|ol)\b/i.test(text)) {
    text = text
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:div|p|li|h[1-6])>/gi, "\n")
      .replace(/<[^>]+>/g, "");
    text = decodeXmlEntities(text);
  }
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

interface ParsedXmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: ParsedXmlNode[];
  text: string;
}

type ParseXmlResult =
  | { readonly ok: true; readonly roots: ParsedXmlNode[] }
  | { readonly ok: false; readonly error: string };

function parseXmlSubset(input: string): ParseXmlResult {
  const len = input.length;
  let pos = 0;
  const roots: ParsedXmlNode[] = [];
  const stack: ParsedXmlNode[] = [];

  const appendText = (text: string) => {
    if (!text) return;
    const top = stack[stack.length - 1];
    if (top) top.text += text;
  };

  while (pos < len) {
    const lt = input.indexOf("<", pos);
    if (lt < 0) {
      appendText(input.slice(pos));
      break;
    }
    if (lt > pos) {
      appendText(input.slice(pos, lt));
    }
    pos = lt;

    if (input.startsWith("<!--", pos)) {
      const end = input.indexOf("-->", pos + 4);
      if (end < 0) return { ok: false, error: "XML 注释未闭合" };
      pos = end + 3;
      continue;
    }
    if (input.startsWith("<?", pos)) {
      const end = input.indexOf("?>", pos + 2);
      if (end < 0) return { ok: false, error: "XML 处理指令未闭合" };
      pos = end + 2;
      continue;
    }
    if (input.startsWith("<![CDATA[", pos)) {
      const end = input.indexOf("]]>", pos + 9);
      if (end < 0) return { ok: false, error: "CDATA 段未闭合" };
      appendText(input.slice(pos + 9, end));
      pos = end + 3;
      continue;
    }
    if (input.startsWith("<!", pos)) {
      return { ok: false, error: "不支持 DTD 或 DOCTYPE 声明" };
    }

    // 闭标签
    if (input[pos + 1] === "/") {
      const gt = input.indexOf(">", pos + 2);
      if (gt < 0) return { ok: false, error: "XML 闭标签未闭合" };
      const tag = input.slice(pos + 2, gt).trim();
      const top = stack.pop();
      if (!top || top.tag !== tag) {
        return { ok: false, error: `XML 标签不匹配：遇到 </${tag}>` };
      }
      pos = gt + 1;
      continue;
    }

    // 开标签
    pos += 1;
    let tagEnd = pos;
    while (tagEnd < len && !/[\s/>]/.test(input[tagEnd]!)) tagEnd++;
    const tag = input.slice(pos, tagEnd);
    if (!tag) return { ok: false, error: "XML 标签名为空" };
    pos = tagEnd;

    const attrs: Record<string, string> = Object.create(null);
    let selfClosing = false;

    while (pos < len) {
      while (pos < len && /\s/.test(input[pos]!)) pos++;
      if (pos >= len) return { ok: false, error: `XML 标签 <${tag}> 未闭合` };
      if (input[pos] === ">") {
        pos += 1;
        break;
      }
      if (input[pos] === "/" && input[pos + 1] === ">") {
        selfClosing = true;
        pos += 2;
        break;
      }
      const nameStart = pos;
      while (pos < len && !/[\s=/>]/.test(input[pos]!)) pos++;
      const attrName = input.slice(nameStart, pos);
      if (!attrName) return { ok: false, error: `XML 标签 <${tag}> 含非法属性` };
      while (pos < len && /\s/.test(input[pos]!)) pos++;
      if (input[pos] !== "=") return { ok: false, error: `XML 属性「${attrName}」缺少 =` };
      pos += 1;
      while (pos < len && /\s/.test(input[pos]!)) pos++;
      const quote = input[pos];
      if (quote !== '"' && quote !== "'") return { ok: false, error: `XML 属性「${attrName}」缺少引号` };
      pos += 1;
      const valEnd = input.indexOf(quote, pos);
      if (valEnd < 0) return { ok: false, error: `XML 属性「${attrName}」引号未闭合` };
      attrs[attrName] = decodeXmlEntities(input.slice(pos, valEnd));
      pos = valEnd + 1;
    }

    const node: ParsedXmlNode = { tag, attrs, children: [], text: "" };
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(node);
    else roots.push(node);
    if (!selfClosing) {
      if (stack.length >= MAX_XML_DEPTH) {
        return { ok: false, error: `XML 嵌套深度超过上限 ${MAX_XML_DEPTH}` };
      }
      stack.push(node);
    }
  }

  if (stack.length > 0) {
    return { ok: false, error: `XML 标签 <${stack[stack.length - 1]!.tag}> 未闭合` };
  }
  return { ok: true, roots };
}

// ─── 标签格式化与识别 ────────────────────────────────────────────────────────

function formatNodeLabel(node: WorkflowGraphNode): string {
  switch (node.type) {
    case "start":
      return `[起点]\n${node.label}`;
    case "end":
      return `[终点]\n${node.label}`;
    case "join":
      return `[汇合]\n${node.label}`;
    case "step":
      return `[工序:${node.kind}]\n${node.label}`;
    case "runner":
      return `[执行器:${node.runnerKind}]\n${node.label}`;
    case "gate":
      return node.approver === "auto" ? `[门禁:auto]\n${node.label}` : `[门禁]\n${node.label}`;
  }
}

interface ParsedBadge {
  readonly type: WorkflowNodeType;
  readonly kind?: NovelWorkflowStepKind;
  readonly runnerKind?: WorkflowRunnerKind;
  readonly approver?: "author" | "narrator" | "auto";
  readonly label: string;
}

const BADGE_RE = /^\[(起点|终点|汇合|门禁|工序|执行器)(?::([^\]]+))?\]\s*(?:\n([\s\S]*)|([\s\S]*))$/;

function parseNodeBadge(rawLabel: string): ParsedBadge | null {
  const trimmed = rawLabel.trim();
  const match = BADGE_RE.exec(trimmed);
  if (!match) return null;
  const tag = match[1]!;
  const arg = match[2]?.trim();
  const rest = (match[3] ?? match[4] ?? "").trim();
  if (tag === "起点") return { type: "start", label: rest || "开始" };
  if (tag === "终点") return { type: "end", label: rest || "完成" };
  if (tag === "汇合") return { type: "join", label: rest || "汇合" };
  if (tag === "门禁") {
    const approver = arg === "auto" || arg === "author" || arg === "narrator" ? arg : undefined;
    return { type: "gate", ...(approver ? { approver } : {}), label: rest || "门禁" };
  }
  if (tag === "工序") {
    if (!arg || !(STEP_KINDS as readonly string[]).includes(arg)) return null;
    return { type: "step", kind: arg as NovelWorkflowStepKind, label: rest || "新工序" };
  }
  if (tag === "执行器") {
    if (!arg || !(WORKFLOW_RUNNER_KINDS as readonly string[]).includes(arg)) return null;
    return { type: "runner", runnerKind: arg as WorkflowRunnerKind, label: rest || "执行器" };
  }
  return null;
}

function stripLeadingBadgeLine(rawLabel: string, fallback = ""): string {
  const trimmed = rawLabel.trim();
  const parsed = parseNodeBadge(trimmed);
  if (parsed) {
    const match = BADGE_RE.exec(trimmed);
    const rest = (match?.[3] ?? match?.[4] ?? "").trim();
    return rest || fallback || parsed.label;
  }
  return trimmed;
}

// ─── 编码：WorkflowGraphRecipe → draw.io mxfile ──────────────────────────────

function buildCompactNodeMeta(node: WorkflowGraphNode): EncodedNodeMeta {
  const clone: Record<string, unknown> = { ...node };
  const fullEncoded = encodeJsonMeta({ v: 1, node: clone } satisfies EncodedNodeMeta);
  if (fullEncoded.length <= MAX_STYLE_META_CHARS) {
    return { v: 1, node: clone };
  }
  // 超长字段按从大到小逐个剔除并标记 omitted，解码时由 baseRecipe 回填。
  const omitted: string[] = [];
  const candidates = ["customPrompt", "config", "parallelSubagents", "tools", "skills", "knowledgeScope", "inputPorts", "outputPorts"];
  for (const key of candidates) {
    if (!(key in clone)) continue;
    delete clone[key];
    omitted.push(key);
    const trial = encodeJsonMeta({ v: 1, node: clone, omitted } satisfies EncodedNodeMeta);
    if (trial.length <= MAX_STYLE_META_CHARS) {
      return { v: 1, node: clone, omitted };
    }
  }
  return { v: 1, node: clone, ...(omitted.length > 0 ? { omitted } : {}) };
}

function buildCompactRecipeMeta(recipe: WorkflowGraphRecipe): EncodedRecipeMeta {
  const base: EncodedRecipeMeta = {
    v: 1,
    id: recipe.id,
    name: recipe.name,
    commandId: recipe.commandId,
    description: recipe.description,
    ...(recipe.genre !== undefined ? { genre: recipe.genre } : {}),
    status: recipe.status,
    revision: recipe.revision,
    ...(recipe.createdBy !== undefined ? { createdBy: recipe.createdBy } : {}),
    ...(recipe.scope !== undefined ? { scope: recipe.scope } : {}),
    ...(recipe.executionPolicy !== undefined ? { executionPolicy: recipe.executionPolicy } : {}),
    ...(recipe.inputSchema !== undefined ? { inputSchema: recipe.inputSchema } : {}),
    resultStrategy: recipe.resultStrategy,
    maxRetries: recipe.maxRetries,
  };
  if (encodeJsonMeta(base).length <= MAX_STYLE_META_CHARS) return base;
  const omitted: string[] = [];
  const slim: Record<string, unknown> = { ...base };
  for (const key of ["inputSchema", "description"]) {
    if (!(key in slim)) continue;
    delete slim[key];
    omitted.push(key);
    if (encodeJsonMeta({ ...slim, omitted }).length <= MAX_STYLE_META_CHARS) {
      return { ...(slim as unknown as EncodedRecipeMeta), omitted };
    }
  }
  return { ...(slim as unknown as EncodedRecipeMeta), ...(omitted.length > 0 ? { omitted } : {}) };
}

/**
 * 将工作流方案编码为完整 draw.io mxfile XML。
 * 保留全部 6 种节点类型、next / reject 连线与 outcome 条件、完整节点配置与布局坐标。
 */
export function workflowRecipeToDrawioXml(recipe: WorkflowGraphRecipe): WorkflowDrawioEncodeResult {
  const positions = layoutWorkflowGraph(recipe);
  const startNode = recipe.nodes.find((n) => n.type === "start") ?? recipe.nodes[0];
  const recipeMetaEncoded = startNode ? encodeJsonMeta(buildCompactRecipeMeta(recipe)) : "";

  const cells: string[] = [
    '<mxCell id="0"/>',
    '<mxCell id="1" parent="0"/>',
  ];

  for (const node of recipe.nodes) {
    const cellId = escapeDrawioCellId(node.id);
    const pos = positions[node.id] ?? { x: 0, y: 0 };
    const width = WORKFLOW_NODE_WIDTH[node.type];
    const height = NODE_HEIGHT[node.type];
    const nodeMetaEncoded = encodeJsonMeta(buildCompactNodeMeta(node));
    const extras: Record<string, string> = { [DRAWIO_META_NODE_KEY]: nodeMetaEncoded };
    if (startNode && node.id === startNode.id && recipeMetaEncoded) {
      extras[DRAWIO_META_RECIPE_KEY] = recipeMetaEncoded;
    }
    const style = appendStyleMeta(NODE_STYLE_BASE[node.type], extras);
    if (style.length > MAX_COMBINED_STYLE_CHARS) {
      return {
        ok: false,
        code: "drawio-style-too-large",
        explanation: {
          what: `节点「${node.label}」携带的 draw.io 元数据样式长度为 ${style.length} 字符，超过单元素上限 ${MAX_COMBINED_STYLE_CHARS}`,
          why: "过长的 style 会被 Runtime draw.io 紧凑协议拒绝，导致同步失败",
          action: "精简该节点的提示词/参数配置或拆分节点后再切换到 draw.io 编辑",
        },
      };
    }
    const value = escapeXmlAttr(formatNodeLabel(node));
    cells.push(
      `<mxCell id="${escapeXmlAttr(cellId)}" value="${value}" style="${escapeXmlAttr(style)}" vertex="1" parent="1">` +
        `<mxGeometry x="${Math.round(pos.x)}" y="${Math.round(pos.y)}" width="${width}" height="${height}" as="geometry"/>` +
      "</mxCell>",
    );
  }

  for (const edge of recipe.edges) {
    const cellId = escapeDrawioCellId(edge.id);
    const sourceId = escapeDrawioCellId(edge.source);
    const targetId = escapeDrawioCellId(edge.target);
    const meta: EncodedEdgeMeta = {
      v: 1,
      id: edge.id,
      kind: edge.kind,
      ...(edge.outcome !== undefined ? { outcome: edge.outcome } : {}),
    };
    const style = appendStyleMeta(
      edge.kind === "reject" ? EDGE_REJECT_STYLE : EDGE_NEXT_STYLE,
      { [DRAWIO_META_EDGE_KEY]: encodeJsonMeta(meta) },
    );
    const label = edge.kind === "reject" ? "打回" : edge.outcome ?? "";
    const valueAttr = label ? ` value="${escapeXmlAttr(label)}"` : "";
    cells.push(
      `<mxCell id="${escapeXmlAttr(cellId)}"${valueAttr} style="${escapeXmlAttr(style)}" edge="1" parent="1" source="${escapeXmlAttr(sourceId)}" target="${escapeXmlAttr(targetId)}">` +
        '<mxGeometry relative="1" as="geometry"/>' +
      "</mxCell>",
    );
  }

  const cellCount = cells.length;
  if (cellCount > WORKFLOW_DRAWIO_MAX_CELLS) {
    return {
      ok: false,
      code: "drawio-too-many-cells",
      explanation: {
        what: `工作流「${recipe.name}」共有 ${cellCount} 个画布元素，超过 draw.io 单图上限 ${WORKFLOW_DRAWIO_MAX_CELLS}`,
        why: "超限会被 Runtime draw.io 会话拒绝，无法打开或同步",
        action: "精简节点或拆分为多个子工作流方案后再用 draw.io 编辑",
      },
    };
  }

  const xml =
    `<mxfile host="novelfork" version="1">` +
      `<diagram id="${escapeXmlAttr(recipe.id)}" name="${escapeXmlAttr(recipe.name)}">` +
        `<mxGraphModel dx="1200" dy="800" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="1169" pageHeight="827" math="0" shadow="0">` +
          `<root>${cells.join("")}</root>` +
        `</mxGraphModel>` +
      `</diagram>` +
    `</mxfile>`;

  const byteLength = utf8ByteLength(xml);
  if (byteLength > WORKFLOW_DRAWIO_MAX_XML_BYTES) {
    return {
      ok: false,
      code: "drawio-xml-too-large",
      explanation: {
        what: `工作流「${recipe.name}」编码后的 draw.io XML 为 ${byteLength} 字节，超过上限 ${WORKFLOW_DRAWIO_MAX_XML_BYTES} 字节`,
        why: "过大的 XML 会被 Runtime draw.io 会话拒收，截断则会损坏整张图",
        action: "精简部分节点提示词或拆分方案后再切换到 draw.io 编辑",
      },
    };
  }

  return { ok: true, xml, cellCount, byteLength };
}

// ─── 解码：draw.io mxfile → WorkflowGraphRecipe + ops + 建议 ──────────────────

interface RawDrawioCell {
  readonly cellId: string;
  readonly logicalId: string;
  readonly value: string;
  readonly style: string;
  readonly styleMap: Map<string, string>;
  readonly vertex: boolean;
  readonly edge: boolean;
  readonly source?: string;
  readonly target?: string;
  readonly parent?: string;
  readonly x?: number;
  readonly y?: number;
}

function failDecode(code: string, what: string, why: string, action: string): DrawioToWorkflowResult {
  return { ok: false, code, explanation: { what, why, action } };
}

function extractCellsFromRoot(rootNode: ParsedXmlNode): RawDrawioCell[] {
  const result: RawDrawioCell[] = [];
  for (const child of rootNode.children) {
    let cellNode: ParsedXmlNode | undefined;
    let wrapperLabel: string | undefined;
    let wrapperId: string | undefined;

    if (child.tag === "mxCell") {
      cellNode = child;
    } else if (child.tag === "UserObject" || child.tag === "object") {
      wrapperId = child.attrs.id;
      wrapperLabel = child.attrs.label;
      cellNode = child.children.find((c) => c.tag === "mxCell");
    } else {
      continue;
    }
    if (!cellNode) continue;

    const rawId = wrapperId || cellNode.attrs.id || "";
    if (!rawId) continue;
    const parent = cellNode.attrs.parent;
    // 跳过 draw.io 的根 cell（0）与图层 cell（parent="0" 或 id="1"）
    if (rawId === "0" || rawId === "1" || parent === "0") continue;

    const vertex = cellNode.attrs.vertex === "1";
    const edge = cellNode.attrs.edge === "1";
    if (!vertex && !edge) continue;

    const style = cellNode.attrs.style ?? "";
    const geom = cellNode.children.find((c) => c.tag === "mxGeometry");
    const parsedX = geom?.attrs.x !== undefined ? Number(geom.attrs.x) : NaN;
    const parsedY = geom?.attrs.y !== undefined ? Number(geom.attrs.y) : NaN;
    const x = Number.isFinite(parsedX) ? Math.round(parsedX) : undefined;
    const y = Number.isFinite(parsedY) ? Math.round(parsedY) : undefined;

    result.push({
      cellId: rawId,
      logicalId: unescapeDrawioCellId(rawId),
      value: wrapperLabel !== undefined ? wrapperLabel : cellNode.attrs.value ?? "",
      style,
      styleMap: parseStyleMap(style),
      vertex,
      edge,
      ...(cellNode.attrs.source ? { source: unescapeDrawioCellId(cellNode.attrs.source) } : {}),
      ...(cellNode.attrs.target ? { target: unescapeDrawioCellId(cellNode.attrs.target) } : {}),
      ...(parent ? { parent } : {}),
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
    });
  }
  return result;
}

function summarizeShape(styleMap: Map<string, string>, style: string): string {
  const shape = styleMap.get("shape") ?? "";
  if (styleMap.has("rhombus") || shape === "rhombus") return "菱形";
  if (shape === "hexagon") return "六边形";
  if (styleMap.has("ellipse") || shape === "ellipse") return "圆形/椭圆";
  if (shape === "note") return "便签";
  if (shape === "cylinder" || shape === "cylinder3") return "圆柱";
  if (style.includes("text;")) return "文本框";
  return "矩形";
}

function inferSuggestionNode(cell: RawDrawioCell, rawLabel: string, suggestedId: string): {
  type: WorkflowNodeType;
  node: Partial<WorkflowGraphNode> & { readonly type: WorkflowNodeType };
  reason: string;
} {
  const shape = summarizeShape(cell.styleMap, cell.style);
  const label = rawLabel.trim() || `未命名节点（${cell.cellId}）`;

  if (shape === "菱形" || /门禁|审核|审批|把关|判断|分支/.test(label)) {
    return {
      type: "gate",
      node: { id: suggestedId, type: "gate", label, approver: "author", enabled: true },
      reason: shape === "菱形" ? "形状为菱形，按门禁节点建议" : "文字包含审核/判断含义，按门禁节点建议",
    };
  }
  if (shape === "六边形" || shape === "圆柱" || /执行器|脚本|webhook|生图|视频|音频|分镜|多模态/i.test(label)) {
    const runnerKind: WorkflowRunnerKind = /生图|视频|音频|分镜|多模态/.test(label)
      ? "multimodal"
      : /webhook|回调/i.test(label)
        ? "webhook"
        : /脚本/.test(label)
          ? "script"
          : "tool";
    return {
      type: "runner",
      node: { id: suggestedId, type: "runner", label, runnerKind, enabled: true },
      reason: `形状为${shape}或文字偏自动化任务，按执行器（${runnerKind}）建议`,
    };
  }
  if (shape === "圆形/椭圆" || /汇合|合并|join/i.test(label)) {
    return {
      type: "join",
      node: { id: suggestedId, type: "join", label },
      reason: "形状为椭圆或文字包含汇合含义，按汇合节点建议",
    };
  }
  const kind: NovelWorkflowStepKind = /审查|检查|校对|审计/.test(label)
    ? "audit"
    : /起草|写正文|正文/.test(label)
      ? "writer-generate"
      : /蓝图|计划|镜头/.test(label)
        ? "guided-plan"
        : /结算|复盘/.test(label)
          ? "post-settlement"
          : /大纲|推演/.test(label)
            ? "outline-plan"
            : "custom-tool";
  return {
    type: "step",
    node: { id: suggestedId, type: "step", label, kind, enabled: true },
    reason: `未携带工作流元数据，按普通工序（${kind}）建议`,
  };
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(",")}}`;
}

function uniqueSafeId(base: string, used: Set<string>): string {
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/^-+|-+$/g, "") || "drawio-node";
  let candidate = cleaned.slice(0, 64);
  for (let n = 2; used.has(candidate); n++) {
    candidate = `${cleaned.slice(0, 58)}-${n}`;
  }
  used.add(candidate);
  return candidate;
}

function sanitizeEdgeId(raw: string, fallback: string, used: Set<string>): string {
  const cleaned = raw.trim();
  if (cleaned && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(cleaned) && !used.has(cleaned)) {
    used.add(cleaned);
    return cleaned;
  }
  return uniqueSafeId(fallback, used);
}

/**
 * 将 draw.io mxfile XML 解析回工作流图结构、增量指令与未识别图形建议。
 */
export function drawioXmlToWorkflowConversion(
  xml: string,
  options: DrawioToWorkflowOptions = {},
): DrawioToWorkflowResult {
  if (typeof xml !== "string" || !xml.trim()) {
    return failDecode(
      "drawio-empty-xml",
      "draw.io 内容为空，无法转换",
      "空的画布不包含任何节点或连线",
      "先在 draw.io 中打开或绘制工作流节点后再转回工作流",
    );
  }
  const bytes = utf8ByteLength(xml);
  if (bytes > WORKFLOW_DRAWIO_MAX_XML_BYTES) {
    return failDecode(
      "drawio-xml-too-large",
      `draw.io XML 体积（${bytes} 字节）超过上限 ${WORKFLOW_DRAWIO_MAX_XML_BYTES} 字节`,
      "超大的 XML 会导致会话拒绝同步",
      "精简画布内容或拆分工作流后重试",
    );
  }

  const parsed = parseXmlSubset(xml);
  if (!parsed.ok) {
    return failDecode(
      "drawio-invalid-xml",
      `draw.io XML 无法解析：${parsed.error}`,
      "XML 格式不完整时强行转换会丢失节点或连线",
      "回到 draw.io 重新保存或导出为未压缩的 XML 后再试",
    );
  }

  let graphModel: ParsedXmlNode | undefined;
  const mxfile = parsed.roots.find((n) => n.tag === "mxfile");
  if (mxfile) {
    const diagrams = mxfile.children.filter((c) => c.tag === "diagram");
    if (diagrams.length > 1) {
      return failDecode(
        "drawio-multipage-unsupported",
        `draw.io 文件包含 ${diagrams.length} 个页面，当前只支持单页工作流`,
        "多页文件转回单个工作流会静默丢弃其他页面的内容",
        "只保留工作流所在的那一页后重新转回",
      );
    }
    if (diagrams.length === 1) {
      const diagram = diagrams[0]!;
      graphModel = diagram.children.find((c) => c.tag === "mxGraphModel");
      if (!graphModel && diagram.text.trim().length > 0) {
        return failDecode(
          "drawio-compressed-unsupported",
          "draw.io 文件是压缩格式（<diagram> 内为压缩文本），无法直接读取",
          "压缩内容无法校验节点和连线，强行转换会丢弃整张图",
          "在 draw.io 中取消勾选「压缩」重新导出 XML，或在编辑器内直接同步",
        );
      }
    }
  } else {
    graphModel = parsed.roots.find((n) => n.tag === "mxGraphModel");
  }

  if (!graphModel) {
    return failDecode(
      "drawio-missing-model",
      "找不到 <mxGraphModel> 画布内容",
      "不是标准的 draw.io 流程图 XML",
      "确认导出的是未压缩的 draw.io mxfile 或 mxGraphModel XML",
    );
  }

  const rootNode = graphModel.children.find((c) => c.tag === "root");
  if (!rootNode) {
    return failDecode(
      "drawio-missing-root",
      "找不到 <root> 节点容器",
      "画布结构不完整",
      "在 draw.io 中重新保存后再试",
    );
  }

  const rawCells = extractCellsFromRoot(rootNode);
  if (rawCells.length + 2 > WORKFLOW_DRAWIO_MAX_CELLS) {
    return failDecode(
      "drawio-too-many-cells",
      `draw.io 画布包含 ${rawCells.length + 2} 个元素，超过上限 ${WORKFLOW_DRAWIO_MAX_CELLS}`,
      "元素过多会影响工作流执行与画布性能",
      "删除多余元素或拆分方案后再转回",
    );
  }

  const baseRecipe = options.baseRecipe;
  const baseNodeMap = new Map((baseRecipe?.nodes ?? []).map((n) => [n.id, n]));
  const baseEdgeMap = new Map((baseRecipe?.edges ?? []).map((e) => [e.id, e]));
  const basePositions = baseRecipe ? layoutWorkflowGraph(baseRecipe) : {};

  const vertexCells = rawCells.filter((c) => c.vertex);
  const edgeCells = rawCells.filter((c) => c.edge);

  const usedIds = new Set<string>();
  const assignedNodeIds = new Set<string>();
  const logicalIdMap = new Map<string, string>(); // draw.io logicalId -> 最终节点 id
  const decodedNodes: WorkflowGraphNode[] = [];
  const nextPositions: Record<string, WorkflowNodePosition> = {};
  const nextPinned = new Set<string>();
  const recognizedIds = new Set<string>();
  const unrecognizedSuggestions: DrawioUnrecognizedSuggestion[] = [];
  const unresolvedOmittedFields: string[] = [];
  const suggestionIndexByNodeId = new Map<string, number>();
  let decodedRecipeMeta: EncodedRecipeMeta | null = null;
  let hasLayoutChanges = false;

  // 先预占已识别节点的 id，防止未识别图形生成的 id 撞车。
  for (const cell of vertexCells) {
    const nodeMetaRaw = cell.styleMap.get(DRAWIO_META_NODE_KEY);
    if (nodeMetaRaw) {
      const parsedMeta = decodeJsonMeta<EncodedNodeMeta>(nodeMetaRaw);
      if (parsedMeta?.v === 1 && parsedMeta.node && typeof parsedMeta.node.id === "string") {
        usedIds.add(parsedMeta.node.id);
        continue;
      }
    }
    if (baseNodeMap.has(cell.logicalId)) usedIds.add(cell.logicalId);
  }

  for (const cell of vertexCells) {
    const isHtml = cell.styleMap.get("html") === "1" || /<\/?(?:br|div|p)\b/i.test(cell.value);
    const rawVisibleLabel = normalizeDrawioLabel(cell.value, isHtml);
    const recipeMetaRaw = cell.styleMap.get(DRAWIO_META_RECIPE_KEY);
    if (recipeMetaRaw && !decodedRecipeMeta) {
      const parsedRecipeMeta = decodeJsonMeta<EncodedRecipeMeta>(recipeMetaRaw);
      if (parsedRecipeMeta?.v === 1 && typeof parsedRecipeMeta.id === "string") {
        decodedRecipeMeta = parsedRecipeMeta;
        if (Array.isArray(parsedRecipeMeta.omitted) && !baseRecipe) {
          for (const key of parsedRecipeMeta.omitted) {
            unresolvedOmittedFields.push(`recipe.${key}`);
          }
        }
      }
    }

    const nodeMetaRaw = cell.styleMap.get(DRAWIO_META_NODE_KEY);
    const parsedMeta = nodeMetaRaw ? decodeJsonMeta<EncodedNodeMeta>(nodeMetaRaw) : null;
    const rawMetaId = typeof parsedMeta?.node?.id === "string" && parsedMeta.node.id.trim()
      ? parsedMeta.node.id.trim()
      : cell.logicalId;
    const baseNode = baseNodeMap.get(rawMetaId) ?? baseNodeMap.get(cell.logicalId);

    if (parsedMeta?.v === 1 && parsedMeta.node && typeof parsedMeta.node.type === "string") {
      // 1) 通过 nfNode 元数据无损恢复；若作者在 draw.io 中复制粘贴了节点导致 id 重复，分配新 id 绝不静默覆盖
      let nodeId = rawMetaId;
      const isDuplicateCopy = assignedNodeIds.has(nodeId);
      if (isDuplicateCopy) {
        nodeId = uniqueSafeId(`${nodeId}-copy`, usedIds);
      }
      assignedNodeIds.add(nodeId);
      usedIds.add(nodeId);

      // 若基准节点同类型则按 omitted 回填大字段（含复制节点），避免跨类型/旧字段污染
      const merged: Record<string, unknown> = { ...parsedMeta.node, id: nodeId };
      if (Array.isArray(parsedMeta.omitted)) {
        const canBackfill = baseNode && baseNode.type === parsedMeta.node.type;
        const baseRec = canBackfill ? (baseNode as unknown as Record<string, unknown>) : null;
        for (const omittedKey of parsedMeta.omitted) {
          if (baseRec && omittedKey in baseRec) merged[omittedKey] = baseRec[omittedKey];
          else unresolvedOmittedFields.push(`node:${nodeId}.${omittedKey}`);
        }
      }
      // 若作者在 draw.io 中改了节点显示文字，以画布文字为准（清空第二行时保留原名）
      if (rawVisibleLabel) {
        const fallbackLabel = typeof merged.label === "string" ? merged.label : "";
        const editedLabel = stripLeadingBadgeLine(rawVisibleLabel, fallbackLabel);
        if (editedLabel) merged.label = editedLabel;
      }
      const typed = merged as unknown as WorkflowGraphNode;
      decodedNodes.push(typed);
      logicalIdMap.set(cell.logicalId, nodeId);
      recognizedIds.add(nodeId);
      recordPosition(nodeId, cell, basePositions, isDuplicateCopy ? undefined : baseRecipe?.layout?.pinned, nextPositions, nextPinned, () => {
        hasLayoutChanges = true;
      });
      continue;
    }

    if (baseNode && !assignedNodeIds.has(baseNode.id)) {
      // 2) 元数据缺失时按 id 匹配基准节点，保留全部深层字段
      assignedNodeIds.add(baseNode.id);
      usedIds.add(baseNode.id);
      const editedLabel = rawVisibleLabel ? stripLeadingBadgeLine(rawVisibleLabel, baseNode.label) : baseNode.label;
      const updated = editedLabel && editedLabel !== baseNode.label
        ? ({ ...baseNode, label: editedLabel } as WorkflowGraphNode)
        : baseNode;
      decodedNodes.push(updated);
      logicalIdMap.set(cell.logicalId, baseNode.id);
      recognizedIds.add(baseNode.id);
      recordPosition(baseNode.id, cell, basePositions, baseRecipe?.layout?.pinned, nextPositions, nextPinned, () => {
        hasLayoutChanges = true;
      });
      continue;
    }

    const badge = parseNodeBadge(rawVisibleLabel);
    if (badge) {
      // 3) 显式类型前缀识别（如 [工序:audit]\n审查 或 [门禁]\n人工复核）
      const nodeId = uniqueSafeId(cell.logicalId, usedIds);
      assignedNodeIds.add(nodeId);
      let node: WorkflowGraphNode;
      if (badge.type === "step") {
        node = { id: nodeId, type: "step", label: badge.label, kind: badge.kind!, enabled: true } satisfies WorkflowStepNode;
      } else if (badge.type === "runner") {
        node = { id: nodeId, type: "runner", label: badge.label, runnerKind: badge.runnerKind!, enabled: true } satisfies WorkflowRunnerNode;
      } else if (badge.type === "gate") {
        node = { id: nodeId, type: "gate", label: badge.label, ...(badge.approver ? { approver: badge.approver } : { approver: "author" }), enabled: true } satisfies WorkflowGateNode;
      } else {
        node = { id: nodeId, type: badge.type, label: badge.label } as WorkflowGraphNode;
      }
      decodedNodes.push(node);
      logicalIdMap.set(cell.logicalId, nodeId);
      recognizedIds.add(nodeId);
      recordPosition(nodeId, cell, basePositions, undefined, nextPositions, nextPinned, () => {
        hasLayoutChanges = true;
      });
      continue;
    }

    // 4) 未识别的自由图形 / 便签 → 生成结构化建议（绝不静默丢弃）
    const suggestedId = uniqueSafeId(cell.logicalId.startsWith("drawio-") ? cell.logicalId : `drawio-${cell.logicalId}`, usedIds);
    assignedNodeIds.add(suggestedId);
    const suggestion = inferSuggestionNode(cell, rawVisibleLabel, suggestedId);
    const shapeSummary = summarizeShape(cell.styleMap, cell.style);
    const addOp: WorkflowGraphOp = { op: "add_node", node: suggestion.node };
    const idx = unrecognizedSuggestions.length;
    unrecognizedSuggestions.push({
      cellId: cell.cellId,
      rawLabel: rawVisibleLabel,
      shapeSummary,
      suggestedNodeId: suggestedId,
      suggestedType: suggestion.type,
      suggestedOps: [addOp],
      explanation: {
        what: `在 draw.io 中识别到未标记类型的${shapeSummary}「${rawVisibleLabel || cell.cellId}」`,
        why: "自由图形缺少工作流节点元数据，直接覆盖已发布方案可能误判节点类型或执行方式",
        action: `已在提议中建议添加为「${suggestion.node.label}」（${suggestion.type}）：${suggestion.reason}；请在工作流差异审阅面板核对后接受或拒绝`,
      },
    });
    suggestionIndexByNodeId.set(suggestedId, idx);
    decodedNodes.push(suggestion.node as WorkflowGraphNode);
    logicalIdMap.set(cell.logicalId, suggestedId);
    if (cell.x !== undefined && cell.y !== undefined) {
      nextPositions[suggestedId] = { x: cell.x, y: cell.y };
      nextPinned.add(suggestedId);
      hasLayoutChanges = true;
    }
  }

  // 解析连线（usedEdgeIds 纳入节点 id 空间，与 applyWorkflowOps 统一 ID 空间一致）
  const decodedEdges: WorkflowGraphEdge[] = [];
  const nodeIdSet = new Set(decodedNodes.map((n) => n.id));
  const usedEdgeIds = new Set<string>([...nodeIdSet]);
  let recognizedEdgeCount = 0;

  for (const cell of edgeCells) {
    const mappedSource = cell.source ? logicalIdMap.get(cell.source) : undefined;
    const mappedTarget = cell.target ? logicalIdMap.get(cell.target) : undefined;
    if (!mappedSource || !mappedTarget || !nodeIdSet.has(mappedSource) || !nodeIdSet.has(mappedTarget)) {
      continue;
    }
    const edgeMetaRaw = cell.styleMap.get(DRAWIO_META_EDGE_KEY);
    const parsedEdgeMeta = edgeMetaRaw ? decodeJsonMeta<EncodedEdgeMeta>(edgeMetaRaw) : null;
    const baseEdge = baseEdgeMap.get(cell.logicalId) ?? (parsedEdgeMeta?.id ? baseEdgeMap.get(parsedEdgeMeta.id) : undefined);
    const isHtmlEdge = cell.styleMap.get("html") === "1" || /<\/?(?:br|div|p)\b/i.test(cell.value);
    const rawEdgeLabel = normalizeDrawioLabel(cell.value, isHtmlEdge);
    const isDashed = cell.styleMap.get("dashed") === "1";

    let edgeId: string;
    let kind: "next" | "reject";
    let outcome: string | undefined;

    if (parsedEdgeMeta?.v === 1) {
      edgeId = sanitizeEdgeId(parsedEdgeMeta.id, `e-${mappedSource}-${mappedTarget}`, usedEdgeIds);
      kind = parsedEdgeMeta.kind === "reject" ? "reject" : "next";
      if (kind === "next") {
        // 以画布可见标签为准（作者在 draw.io 改了结果条件文字即同步更新；清空则去掉 outcome）
        outcome = rawEdgeLabel || undefined;
      }
      recognizedEdgeCount++;
    } else if (baseEdge) {
      edgeId = sanitizeEdgeId(baseEdge.id, `e-${mappedSource}-${mappedTarget}`, usedEdgeIds);
      kind = baseEdge.kind;
      outcome = kind === "next" ? (rawEdgeLabel || undefined) : undefined;
      recognizedEdgeCount++;
    } else {
      edgeId = sanitizeEdgeId(cell.logicalId, `e-${mappedSource}-${mappedTarget}`, usedEdgeIds);
      kind = isDashed || /^(?:打回|reject)/i.test(rawEdgeLabel) ? "reject" : "next";
      outcome = kind === "next" && rawEdgeLabel ? rawEdgeLabel : undefined;
    }

    const edge: WorkflowGraphEdge = {
      id: edgeId,
      source: mappedSource,
      target: mappedTarget,
      kind,
      ...(outcome !== undefined ? { outcome } : {}),
    };
    decodedEdges.push(edge);

    // 若连线连接了未识别建议节点，将 connect 操作附带进对应建议
    const srcSugIdx = suggestionIndexByNodeId.get(mappedSource);
    const tgtSugIdx = suggestionIndexByNodeId.get(mappedTarget);
    const connectOp: WorkflowGraphOp = {
      op: "connect",
      id: edge.id,
      source: edge.source,
      target: edge.target,
      kind: edge.kind,
      ...(edge.outcome !== undefined ? { outcome: edge.outcome } : {}),
    };
    if (srcSugIdx !== undefined) {
      const targetSug = unrecognizedSuggestions[srcSugIdx]!;
      unrecognizedSuggestions[srcSugIdx] = {
        ...targetSug,
        suggestedOps: [...targetSug.suggestedOps, connectOp],
      };
    } else if (tgtSugIdx !== undefined) {
      const targetSug = unrecognizedSuggestions[tgtSugIdx]!;
      unrecognizedSuggestions[tgtSugIdx] = {
        ...targetSug,
        suggestedOps: [...targetSug.suggestedOps, connectOp],
      };
    }
  }

  // 生成候选方案元数据
  const metaBase: WorkflowGraphRecipe = baseRecipe ?? {
    schemaVersion: WORKFLOW_GRAPH_SCHEMA_VERSION,
    id: decodedRecipeMeta?.id ?? "drawio-workflow",
    name: decodedRecipeMeta?.name ?? "从 draw.io 导入的工作流",
    commandId: decodedRecipeMeta?.commandId ?? `/novel:${decodedRecipeMeta?.id ?? "drawio-workflow"}`,
    description: decodedRecipeMeta?.description ?? "",
    ...(decodedRecipeMeta?.genre !== undefined ? { genre: decodedRecipeMeta.genre } : {}),
    status: decodedRecipeMeta?.status ?? "draft",
    revision: decodedRecipeMeta?.revision ?? 0,
    ...(decodedRecipeMeta?.createdBy !== undefined ? { createdBy: decodedRecipeMeta.createdBy } : {}),
    ...(decodedRecipeMeta?.scope !== undefined ? { scope: decodedRecipeMeta.scope } : {}),
    ...(decodedRecipeMeta?.executionPolicy !== undefined ? { executionPolicy: decodedRecipeMeta.executionPolicy } : {}),
    ...(decodedRecipeMeta?.inputSchema !== undefined ? { inputSchema: decodedRecipeMeta.inputSchema } : {}),
    nodes: [],
    edges: [],
    resultStrategy: decodedRecipeMeta?.resultStrategy ?? "formal-chapter",
    maxRetries: decodedRecipeMeta?.maxRetries ?? 1,
  };

  // 计算相对 baseRecipe 的增量 ops（节点改 type 时同步重写连线与布局引用）
  let effectiveNodes = decodedNodes;
  let effectiveEdges = decodedEdges;
  const ops: WorkflowGraphOp[] = baseRecipe
    ? (() => {
        const diff = computeOpsDiff(baseRecipe, decodedNodes, decodedEdges, decodedRecipeMeta, nextPositions, nextPinned);
        effectiveNodes = diff.effectiveNodes;
        effectiveEdges = diff.effectiveEdges;
        return diff.ops;
      })()
    : [
        ...decodedNodes.map((node): WorkflowGraphOp => ({ op: "add_node", node })),
        ...decodedEdges.map((edge): WorkflowGraphOp => ({
          op: "connect",
          id: edge.id,
          source: edge.source,
          target: edge.target,
          kind: edge.kind,
          ...(edge.outcome !== undefined ? { outcome: edge.outcome } : {}),
        })),
      ];

  const layout: WorkflowGraphLayout = {
    positions: nextPositions,
    ...(nextPinned.size > 0 ? { pinned: [...nextPinned] } : {}),
  };

  const mergedMeta = mergeRecipeMeta(metaBase, decodedRecipeMeta);
  const candidateRecipe: WorkflowGraphRecipe = {
    ...mergedMeta,
    nodes: effectiveNodes,
    edges: effectiveEdges,
    layout,
  };

  const commonExtra = {
    ...(decodedRecipeMeta?.id ? { sourceRecipeId: decodedRecipeMeta.id } : {}),
    unresolvedOmittedFields,
  };

  // 若有 baseRecipe 且 ops 可干净应用，同步验证；否则返回 opsError 供上层拒绝或提示
  const issues = checkWorkflowGraph(candidateRecipe);
  if (baseRecipe && ops.length > 0) {
    const applied = applyWorkflowOps(baseRecipe, ops);
    if (applied.ok) {
      const reconciled: WorkflowGraphRecipe = {
        ...applied.recipe,
        layout,
      };
      return {
        ok: true,
        recipe: reconciled,
        ops,
        issues: checkWorkflowGraph(reconciled),
        recognizedNodeCount: recognizedIds.size,
        recognizedEdgeCount,
        unrecognizedSuggestions,
        hasStructuralChanges: true,
        hasLayoutChanges,
        hasUnrecognized: unrecognizedSuggestions.length > 0,
        ...commonExtra,
      };
    }
    return {
      ok: true,
      recipe: candidateRecipe,
      ops,
      issues,
      recognizedNodeCount: recognizedIds.size,
      recognizedEdgeCount,
      unrecognizedSuggestions,
      hasStructuralChanges: true,
      hasLayoutChanges,
      hasUnrecognized: unrecognizedSuggestions.length > 0,
      opsError: applied.explanation,
      ...commonExtra,
    };
  }

  return {
    ok: true,
    recipe: candidateRecipe,
    ops,
    issues,
    recognizedNodeCount: recognizedIds.size,
    recognizedEdgeCount,
    unrecognizedSuggestions,
    hasStructuralChanges: ops.length > 0,
    hasLayoutChanges,
    hasUnrecognized: unrecognizedSuggestions.length > 0,
    ...commonExtra,
  };
}

function recordPosition(
  nodeId: string,
  cell: RawDrawioCell,
  basePositions: Record<string, WorkflowNodePosition>,
  basePinned: readonly string[] | undefined,
  nextPositions: Record<string, WorkflowNodePosition>,
  nextPinned: Set<string>,
  onLayoutChange: () => void,
): void {
  const wasPinned = basePinned?.includes(nodeId) ?? false;
  if (wasPinned) nextPinned.add(nodeId);
  const basePos = basePositions[nodeId];
  if (cell.x !== undefined && cell.y !== undefined) {
    nextPositions[nodeId] = { x: cell.x, y: cell.y };
    if (!basePos || Math.abs(cell.x - basePos.x) >= 2 || Math.abs(cell.y - basePos.y) >= 2) {
      nextPinned.add(nodeId);
      onLayoutChange();
    }
  } else if (basePos) {
    nextPositions[nodeId] = basePos;
  }
}

function mergeRecipeMeta(base: WorkflowGraphRecipe, decoded: EncodedRecipeMeta | null): WorkflowGraphRecipe {
  if (!decoded) return base;
  const omitted = new Set(decoded.omitted ?? []);
  return {
    ...base,
    name: decoded.name || base.name,
    commandId: decoded.commandId || base.commandId,
    description: omitted.has("description") ? base.description : decoded.description,
    ...(decoded.genre !== undefined ? { genre: decoded.genre } : base.genre !== undefined ? { genre: base.genre } : {}),
    ...(decoded.scope !== undefined ? { scope: decoded.scope } : base.scope !== undefined ? { scope: base.scope } : {}),
    ...(decoded.executionPolicy !== undefined
      ? { executionPolicy: decoded.executionPolicy }
      : base.executionPolicy !== undefined
        ? { executionPolicy: base.executionPolicy }
        : {}),
    ...(!omitted.has("inputSchema") && decoded.inputSchema !== undefined
      ? { inputSchema: decoded.inputSchema }
      : base.inputSchema !== undefined
        ? { inputSchema: base.inputSchema }
        : {}),
    resultStrategy: decoded.resultStrategy ?? base.resultStrategy,
    maxRetries: Number.isInteger(decoded.maxRetries) ? decoded.maxRetries : base.maxRetries,
  };
}

function computeOpsDiff(
  base: WorkflowGraphRecipe,
  nextNodes: readonly WorkflowGraphNode[],
  nextEdges: readonly WorkflowGraphEdge[],
  decodedMeta: EncodedRecipeMeta | null,
  nextPositions: Record<string, WorkflowNodePosition>,
  nextPinned: Set<string>,
): { ops: WorkflowGraphOp[]; effectiveNodes: WorkflowGraphNode[]; effectiveEdges: WorkflowGraphEdge[] } {
  const ops: WorkflowGraphOp[] = [];
  const baseNodes = new Map(base.nodes.map((n) => [n.id, n]));
  const nextNodeMap = new Map(nextNodes.map((n) => [n.id, n]));
  const removedNodeIds = new Set<string>();
  const renamedIds = new Map<string, string>();
  const usedIds = new Set<string>([
    ...base.nodes.map((n) => n.id),
    ...base.edges.map((e) => e.id),
    ...nextNodes.map((n) => n.id),
    ...nextEdges.map((e) => e.id),
  ]);

  // 1. 删除缺失的节点（会级联删除依附连线）
  for (const node of base.nodes) {
    if (!nextNodeMap.has(node.id)) {
      ops.push({ op: "remove_node", id: node.id });
      removedNodeIds.add(node.id);
    }
  }

  // 2. 新增或修改节点（若类型改变，分配新 id 并同步重写连线与布局引用）
  const effectiveNodes: WorkflowGraphNode[] = [];
  for (const node of nextNodes) {
    const prev = baseNodes.get(node.id);
    if (!prev) {
      ops.push({ op: "add_node", node });
      effectiveNodes.push(node);
      continue;
    }
    if (prev.type !== node.type) {
      const replacementId = uniqueSafeId(`${node.id}-${node.type}`, usedIds);
      renamedIds.set(node.id, replacementId);
      removedNodeIds.add(node.id);
      ops.push({ op: "remove_node", id: node.id });
      const replacementNode = { ...node, id: replacementId } as WorkflowGraphNode;
      ops.push({ op: "add_node", node: replacementNode });
      effectiveNodes.push(replacementNode);
      if (node.id in nextPositions) {
        nextPositions[replacementId] = nextPositions[node.id]!;
        delete nextPositions[node.id];
      }
      if (nextPinned.delete(node.id)) nextPinned.add(replacementId);
      continue;
    }
    effectiveNodes.push(node);
    const prevRec = prev as unknown as Record<string, unknown>;
    const nextRec = node as unknown as Record<string, unknown>;
    const keys = new Set([...Object.keys(prevRec), ...Object.keys(nextRec)]);
    const patch: Record<string, unknown> = {};
    for (const key of keys) {
      if (key === "id" || key === "type") continue;
      if (stableStringify(prevRec[key]) === stableStringify(nextRec[key])) continue;
      if (nextRec[key] === undefined) {
        patch[key] = null;
      } else {
        patch[key] = nextRec[key];
      }
    }
    if (Object.keys(patch).length > 0) {
      ops.push({ op: "update_node", id: node.id, patch });
    }
  }

  // 若有节点因类型变更重命名，重写连线端点引用
  const effectiveEdges = renamedIds.size === 0
    ? [...nextEdges]
    : nextEdges.map((edge) => ({
        ...edge,
        source: renamedIds.get(edge.source) ?? edge.source,
        target: renamedIds.get(edge.target) ?? edge.target,
      }));

  // 3. 连线：删除已消失或已变更的旧线，再连接新增或变更的新线
  const baseEdges = new Map(base.edges.map((e) => [e.id, e]));
  const nextEdgeMap = new Map(effectiveEdges.map((e) => [e.id, e]));
  const changedEdgeIds = new Set<string>();

  for (const edge of base.edges) {
    const nextEdge = nextEdgeMap.get(edge.id);
    const cascaded = removedNodeIds.has(edge.source) || removedNodeIds.has(edge.target);
    if (!nextEdge) {
      if (!cascaded) ops.push({ op: "disconnect", id: edge.id });
      continue;
    }
    if (
      edge.source !== nextEdge.source
      || edge.target !== nextEdge.target
      || edge.kind !== nextEdge.kind
      || edge.outcome !== nextEdge.outcome
    ) {
      changedEdgeIds.add(edge.id);
      if (!cascaded) ops.push({ op: "disconnect", id: edge.id });
    }
  }

  for (const edge of effectiveEdges) {
    const isChanged = changedEdgeIds.has(edge.id);
    if (!baseEdges.has(edge.id) || isChanged) {
      // applyWorkflowOps 的 usedIds 不释放刚 disconnect 的旧 id，变更连线时省略 id 由其生成新 id。
      ops.push({
        op: "connect",
        ...(!isChanged ? { id: edge.id } : {}),
        source: edge.source,
        target: edge.target,
        kind: edge.kind,
        ...(edge.outcome !== undefined ? { outcome: edge.outcome } : {}),
      });
    }
  }

  // 4. 方案级元信息变更
  if (decodedMeta) {
    const merged = mergeRecipeMeta(base, decodedMeta);
    const metaPatch: Record<string, unknown> = {};
    for (const key of ["name", "description", "genre", "resultStrategy", "maxRetries", "commandId", "scope", "executionPolicy", "inputSchema"] as const) {
      if (stableStringify(base[key]) !== stableStringify(merged[key]) && merged[key] !== undefined) {
        metaPatch[key] = merged[key];
      }
    }
    if (Object.keys(metaPatch).length > 0) {
      ops.push({ op: "set_meta", patch: metaPatch });
    }
  }

  return { ops, effectiveNodes, effectiveEdges };
}
