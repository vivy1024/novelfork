/**
 * 写作法注册表：内置方法 + 作者在书目录 story/writing-methods/*.json 自定义的方法。
 *
 * - 作者文件逐个用 zod 校验，坏文件收进 errors，不抛、不阻断其它方法；
 * - 作者方法与内置同 id 时以作者版本为准（复制内置后改是推荐用法）；
 * - book.json 的 writingMethodId 缺省或找不到时回落起点默认方法。
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { readBookConfigFile } from "../book-config/book-config-lock.js";
import { PACING_RULES, isPacingRuleId } from "../pacing-profile/rules.js";
import type { PacingMethodOverride, PacingRuleId, PacingRuleSource } from "../pacing-profile/types.js";
import { BUILTIN_WRITING_METHODS } from "./builtin/index.js";
import { DEFAULT_WRITING_METHOD_ID, type WritingMethod } from "./types.js";

/** 作者自定义写作法的目录（相对书根）。 */
export const AUTHOR_WRITING_METHODS_DIR = join("story", "writing-methods");

export const WRITING_METHOD_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
/** 每层问题上限：每层只问少量问题，避免没有重点。 */
export const MAX_LAYER_QUESTIONS = 3;

const SourceSchema = z.object({
  book: z.string().trim().min(1).max(200),
  section: z.string().trim().max(300).optional(),
  quote: z.string().trim().max(500).optional(),
}).strict();

const LayerSchema = z.object({
  id: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(60),
  questions: z.array(z.string().trim().min(1).max(200)).min(1).max(MAX_LAYER_QUESTIONS),
  output: z.object({
    target: z.enum(["premise", "outline", "volume", "chapter-outline", "foreshadow", "character"]),
    field: z.string().trim().min(1).max(64).optional(),
  }).strict(),
  assist: z.array(z.enum(["variants", "probe", "critique"])).max(3),
  selfChecks: z.array(z.string().trim().min(1).max(200)).max(12).optional(),
  source: SourceSchema.optional(),
}).strict();

const AnchorSchema = z.object({
  id: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(60),
  ratio: z.number().min(0).max(1).optional(),
  words: z.number().int().min(1).max(10_000_000).optional(),
  scope: z.enum(["book", "volume"]),
  expectation: z.string().trim().min(1).max(300),
  source: SourceSchema,
}).strict().refine((anchor) => (anchor.ratio === undefined) !== (anchor.words === undefined), {
  message: "锚点要在 ratio（0–1 比例）和 words（字数）里二选一",
});

const PacingOverridesSchema = z.record(
  z.string(),
  z.object({ value: z.number(), source: SourceSchema }).strict(),
).superRefine((record, ctx) => {
  for (const [id, entry] of Object.entries(record)) {
    if (!isPacingRuleId(id)) {
      ctx.addIssue({ code: "custom", message: `「${id}」不是已登记的节奏规则`, path: [id] });
      continue;
    }
    const rule = PACING_RULES[id];
    if (entry.value < rule.min || entry.value > rule.max) {
      ctx.addIssue({ code: "custom", message: `「${rule.label}」要在 ${rule.min}～${rule.max} 之间`, path: [id, "value"] });
    }
  }
});

export const WritingMethodSchema = z.object({
  id: z.string().regex(WRITING_METHOD_ID_PATTERN, "id 只能用小写字母、数字和连字符"),
  name: z.string().trim().min(1).max(60),
  summary: z.string().trim().min(1).max(300),
  fit: z.object({
    length: z.array(z.enum(["long", "medium", "short"])).min(1),
    genres: z.array(z.string().trim().min(1).max(30)).max(30).optional(),
  }).strict(),
  confidence: z.enum(["local", "web"]),
  layers: z.array(LayerSchema).min(1).max(20),
  pacingAnchors: z.array(AnchorSchema).max(40),
  pacingOverrides: PacingOverridesSchema.optional(),
  chapterQuestions: z.array(z.string().trim().min(1).max(200)).min(1).max(5),
  selfChecks: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  sources: z.array(SourceSchema).min(1),
  origin: z.enum(["builtin", "author"]).optional(),
}).strict().superRefine((method, ctx) => {
  const layerIds = new Set<string>();
  method.layers.forEach((layer, index) => {
    if (layerIds.has(layer.id)) ctx.addIssue({ code: "custom", message: `层 id「${layer.id}」重复`, path: ["layers", index, "id"] });
    layerIds.add(layer.id);
  });
  const anchorIds = new Set<string>();
  method.pacingAnchors.forEach((anchor, index) => {
    if (anchorIds.has(anchor.id)) ctx.addIssue({ code: "custom", message: `锚点 id「${anchor.id}」重复`, path: ["pacingAnchors", index, "id"] });
    anchorIds.add(anchor.id);
  });
});

export interface WritingMethodLoadError {
  /** 相对书根的文件路径。 */
  readonly file: string;
  readonly message: string;
}

export interface WritingMethodList {
  readonly methods: readonly WritingMethod[];
  readonly errors: readonly WritingMethodLoadError[];
}

/** 校验一份写作法数据；内置数据单测也走这里。 */
export function validateWritingMethod(raw: unknown): { ok: true; method: WritingMethod } | { ok: false; message: string } {
  const parsed = WritingMethodSchema.safeParse(raw);
  if (parsed.success) return { ok: true, method: parsed.data as WritingMethod };
  const message = parsed.error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.length > 0 ? `${issue.path.join(".")}：` : ""}${issue.message}`)
    .join("；");
  return { ok: false, message };
}

async function loadAuthorWritingMethods(bookRoot: string): Promise<WritingMethodList> {
  const dir = join(bookRoot, AUTHOR_WRITING_METHODS_DIR);
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.toLowerCase().endsWith(".json")).sort();
  } catch {
    return { methods: [], errors: [] };
  }
  const methods: WritingMethod[] = [];
  const errors: WritingMethodLoadError[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const file = `story/writing-methods/${name}`;
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(dir, name), "utf8"));
    } catch (error) {
      errors.push({ file, message: `读不出合法 JSON：${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    const checked = validateWritingMethod(raw);
    if (!checked.ok) {
      errors.push({ file, message: checked.message });
      continue;
    }
    if (seen.has(checked.method.id)) {
      errors.push({ file, message: `id「${checked.method.id}」和同目录另一个文件重复，已跳过` });
      continue;
    }
    seen.add(checked.method.id);
    methods.push({ ...checked.method, origin: "author" });
  }
  return { methods, errors };
}

/** 全部可选写作法：内置在前（作者同 id 版本就地替换），作者新增的排在后面。 */
export async function listWritingMethods(bookRoot?: string): Promise<WritingMethodList> {
  const author = bookRoot ? await loadAuthorWritingMethods(bookRoot) : { methods: [], errors: [] };
  const authorById = new Map(author.methods.map((method) => [method.id, method]));
  const builtinIds = new Set(BUILTIN_WRITING_METHODS.map((method) => method.id));
  const methods = [
    ...BUILTIN_WRITING_METHODS.map((method) => authorById.get(method.id) ?? method),
    ...author.methods.filter((method) => !builtinIds.has(method.id)),
  ];
  return { methods, errors: author.errors };
}

export async function getWritingMethod(id: string, bookRoot?: string): Promise<WritingMethod | undefined> {
  const wanted = id.trim();
  if (!wanted) return undefined;
  const { methods } = await listWritingMethods(bookRoot);
  return methods.find((method) => method.id === wanted);
}

export interface BookWritingMethod {
  readonly method: WritingMethod;
  /** book.json 里写的 id（缺省为默认方法 id）。 */
  readonly requestedId: string;
  /** book.json 指向的方法找不到，已回落默认方法。 */
  readonly fallback: boolean;
}

async function readWritingMethodId(bookRoot: string): Promise<string> {
  try {
    const config = await readBookConfigFile(bookRoot);
    const id = config?.writingMethodId;
    return typeof id === "string" && id.trim() ? id.trim() : DEFAULT_WRITING_METHOD_ID;
  } catch {
    return DEFAULT_WRITING_METHOD_ID;
  }
}

function defaultMethod(methods: readonly WritingMethod[]): WritingMethod {
  return methods.find((method) => method.id === DEFAULT_WRITING_METHOD_ID) ?? BUILTIN_WRITING_METHODS[0]!;
}

/** 本书当前写作法：读 book.json writingMethodId，缺省或失效时用起点默认方法。 */
export async function getBookWritingMethod(bookRoot: string): Promise<BookWritingMethod> {
  const requestedId = await readWritingMethodId(bookRoot);
  const { methods } = await listWritingMethods(bookRoot);
  const found = methods.find((method) => method.id === requestedId);
  return found
    ? { method: found, requestedId, fallback: false }
    : { method: defaultMethod(methods), requestedId, fallback: true };
}

/** 写作法提供给节奏档案的覆写（pacing-profile/resolve.ts 动态调用）。没有覆写时返回 undefined。 */
export async function getWritingMethodPacingOverride(bookRoot: string, methodId?: string): Promise<PacingMethodOverride | undefined> {
  const method = methodId
    ? (await getWritingMethod(methodId, bookRoot)) ?? (await getBookWritingMethod(bookRoot)).method
    : (await getBookWritingMethod(bookRoot)).method;
  const overrides = method.pacingOverrides;
  if (!overrides) return undefined;
  const values: Partial<Record<PacingRuleId, { value: number; source: PacingRuleSource }>> = {};
  for (const [id, entry] of Object.entries(overrides)) {
    if (!entry || !isPacingRuleId(id)) continue;
    values[id] = { value: entry.value, source: entry.source };
  }
  return Object.keys(values).length > 0 ? { methodId: method.id, values } : undefined;
}
