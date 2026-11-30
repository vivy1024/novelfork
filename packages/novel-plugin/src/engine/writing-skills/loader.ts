import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { load as parseYaml } from "js-yaml";
import { resolveGlobalConfigDir } from "@vivy1024/novelfork-core";
import { isPathInsideRoot } from "./path-security.js";
import {
  BUNDLED_WRITING_SKILLS,
  type BundledWritingSkill,
} from "./bundled-skills.generated.js";
import {
  WRITING_SKILL_ENTRIES,
  WRITING_SKILL_KINDS,
  type ParsedWritingSkill,
  type WritingSkillComplianceCheck,
  type WritingSkillEntry,
  type WritingSkillKind,
  type WritingSkillParseDiagnostic,
  type WritingSkillProvenance,
  type WritingSkillSource,
} from "./types.js";

// 保留既有 loader 模块的类型导出，供调用方无需调整 import 路径。
export type { ParsedWritingSkill } from "./types.js";

const WRITING_SKILL_KINDS_SET: ReadonlySet<string> = new Set(WRITING_SKILL_KINDS);
const WRITING_SKILL_ENTRIES_SET: ReadonlySet<string> = new Set(WRITING_SKILL_ENTRIES);
const MAX_CHECK_PATTERN_LENGTH = 256;
const MAX_CHECK_OCCURRENCES = 10_000;

function resolveBuiltinWritingSkillsDir(): string {
  const moduleDir = typeof __dirname !== "undefined" ? __dirname : dirname(fileURLToPath(import.meta.url));
  return join(moduleDir, "../../../builtin-skills");
}

/**
 * 内置 SKILL.md 的唯一磁盘根目录：`packages/novel-plugin/builtin-skills/`，只放 NovelFork 自研技能。
 *
 * 旧的 `packages/novel-plugin/skills/` 是本地忽略的第三方导入缓存，loader 不再读取；
 * 第三方技能改为作者自行安装到作者目录（见 third-party-sources.ts）。
 */
export const BUILTIN_WRITING_SKILLS_DIR = resolveBuiltinWritingSkillsDir();

/**
 * 作者级 SKILL.md 目录；内置文件永远不会在这里被批量复制。
 * 默认位于 NovelFork 数据目录（NOVELFORK_HOME）下；显式传入 home 时按 <home>/.novelfork/skills。
 */
export function authorWritingSkillsDir(home?: string): string {
  return home === undefined
    ? join(resolveGlobalConfigDir(), "skills")
    : join(home, ".novelfork", "skills");
}

const MAX_SKILL_SCAN_DEPTH = 4;
const SKIP_SCAN_DIRS = new Set(["node_modules", ".git"]);

function isSafeSkillSegment(segment: string): boolean {
  return Boolean(segment)
    && segment === segment.trim()
    && segment !== "."
    && segment !== ".."
    && !segment.startsWith(".")
    && !segment.includes("\0")
    && !segment.includes("/")
    && !segment.includes("\\")
    && !segment.includes(":")
    && !isAbsolute(segment)
    && !win32.isAbsolute(segment)
    && win32.basename(segment) === segment;
}

/**
 * 安全的 Writing Skill slug：支持单段目录名（`nf-golden-opening`）或嵌套分组相对路径
 * （`玄幻/打斗`），每段均为安全目录名，严格禁止 `..`、绝对路径、反斜杠与盘符。
 */
export function isSafeWritingSkillSlug(value: string): boolean {
  if (!value || value !== value.trim() || value.startsWith("/") || value.endsWith("/")) return false;
  if (value.includes("\\") || value.includes("\0") || value.includes(":")) return false;
  if (isAbsolute(value) || win32.isAbsolute(value)) return false;
  const segments = value.split("/");
  if (segments.length === 0 || segments.length > MAX_SKILL_SCAN_DEPTH) return false;
  return segments.every(isSafeSkillSegment);
}

function joinSlugPath(dir: string, slug: string): string | null {
  return isSafeWritingSkillSlug(slug) ? join(dir, ...slug.split("/")) : null;
}

function skillFile(dir: string, slug: string): string | null {
  const skillDir = joinSlugPath(dir, slug);
  return skillDir ? join(skillDir, "SKILL.md") : null;
}

function requireSafeWritingSkillSlug(slug: string): void {
  if (!isSafeWritingSkillSlug(slug)) {
    throw new TypeError("Writing Skill slug 必须是安全的相对目录名。");
  }
}

async function tryReadFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

function tryReadFileSync(path: string | null): string | null {
  if (!path) return null;
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function isFileSync(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function resolveRealPathSync(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * 递归发现目录下的技能 slug（支持子目录分组与根内符号链接，防环，识别 SKILL.md.disabled）。
 * 一旦某个目录包含 SKILL.md 或 SKILL.md.disabled，即视为技能叶目录，不再递归扫描其 references/ 等附件。
 *
 * 符号链接边界：realpath 之后落在扫描根之外的目标（junction/软链指向宿主机其他目录）
 * 一律跳过——扫描根是作者技能目录，跟随根外链接会让宿主机任意路径被当技能读进上下文。
 */
function listSkillSlugsSync(rootDir: string): ReadonlyArray<string> {
  const found: string[] = [];
  const visited = new Set<string>();
  const rootReal = resolveRealPathSync(rootDir);
  if (rootReal) visited.add(rootReal);

  const walk = (currentDir: string, prefix: string, depth: number): void => {
    if (depth >= MAX_SKILL_SCAN_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (SKIP_SCAN_DIRS.has(entry.name) || !isSafeSkillSegment(entry.name)) continue;
      const childDir = join(currentDir, entry.name);
      if (!isDirectorySync(childDir)) continue;
      const realChild = resolveRealPathSync(childDir);
      if (realChild && visited.has(realChild)) continue;
      // 根内普通子目录 realpath 一定仍在根内；越出根的都是符号链接/junction，整支跳过。
      if (!realChild || !rootReal || !isPathInsideRoot(rootReal, realChild)) continue;
      visited.add(realChild);

      const slug = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (isFileSync(join(childDir, "SKILL.md"))) {
        found.push(slug);
        continue;
      }
      if (isFileSync(join(childDir, "SKILL.md.disabled"))) {
        continue;
      }
      walk(childDir, slug, depth + 1);
    }
  };

  walk(rootDir, "", 0);
  return found;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asStringArray(value: unknown): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  const values = value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
  return values.length > 0 ? values : undefined;
}

function asBoundedCount(value: unknown): number | undefined {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= 0
    && value <= MAX_CHECK_OCCURRENCES
    ? value
    : undefined;
}

function parseProvenance(value: unknown): WritingSkillProvenance | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const repo = asString(record.repo);
  if (!repo) return undefined;
  return {
    repo,
    license: asString(record.license) || "UNSPECIFIED",
    ...(asString(record.upstreamPath) ? { upstreamPath: asString(record.upstreamPath) } : {}),
  };
}

function readProvenanceSync(dir: string, slug: string): WritingSkillProvenance | undefined {
  const skillDir = joinSlugPath(dir, slug);
  const raw = tryReadFileSync(skillDir ? join(skillDir, "_source.json") : null);
  if (!raw) return undefined;
  try {
    return parseProvenance(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/**
 * 仅接受无需回溯的模式，避免未来合规执行器把作者前置数据编译为高风险正则。
 * 当前解析器不会执行正则；不安全或无法编译的声明会被忽略而非降级执行。
 */
function isSafeCompliancePattern(pattern: string): boolean {
  if (!pattern || pattern.length > MAX_CHECK_PATTERN_LENGTH) return false;
  if (pattern.includes("(?") || /\\[1-9]/.test(pattern)) return false;
  if (/(?:\([^()]{0,128}[+*][^()]{0,128}\)|\[[^\]]{1,128}\])[+*{]/.test(pattern)) return false;
  if (/(?:[+*?]|\{\d+(?:,\d*)?\})\s*(?:[+*?]|\{)/.test(pattern)) return false;
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

function parseComplianceChecks(value: unknown): ReadonlyArray<WritingSkillComplianceCheck> | undefined {
  if (!Array.isArray(value)) return undefined;
  const checks: WritingSkillComplianceCheck[] = [];

  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const record = candidate as Record<string, unknown>;
    const type = asString(record.type);
    const id = asString(record.id);
    const message = asString(record.message);
    const severity = asString(record.severity) === "error" ? "error" as const : undefined;
    const target = asString(record.target) === "card" ? "card" as const : undefined;
    const common = {
      ...(id ? { id } : {}),
      ...(message ? { message } : {}),
      ...(severity ? { severity } : {}),
      ...(target ? { target } : {}),
    };

    if (type === "required-terms") {
      const terms = asStringArray(record.terms);
      if (!terms) continue;
      const minOccurrences = asBoundedCount(record.minOccurrences);
      checks.push({
        type,
        terms,
        ...common,
        ...(minOccurrences !== undefined ? { minOccurrences } : {}),
      });
      continue;
    }

    if (type === "forbidden-terms") {
      const terms = asStringArray(record.terms);
      if (terms) checks.push({ type, terms, ...common });
      continue;
    }

    if (type === "pattern") {
      const pattern = asString(record.pattern);
      const flags = asString(record.flags);
      if (!isSafeCompliancePattern(pattern) || !["", "i", "m", "im"].includes(flags)) continue;
      const minMatches = asBoundedCount(record.minMatches);
      const maxMatches = asBoundedCount(record.maxMatches);
      if (minMatches !== undefined && maxMatches !== undefined && minMatches > maxMatches) continue;
      checks.push({
        type,
        pattern,
        ...common,
        ...(flags ? { flags: flags as "i" | "m" | "im" } : {}),
        ...(minMatches !== undefined ? { minMatches } : {}),
        ...(maxMatches !== undefined ? { maxMatches } : {}),
      });
    }
  }

  return checks.length > 0 ? checks : undefined;
}

/** 解析 `---` 包裹的 YAML frontmatter 与 Markdown 正文（带具体错误原因）。 */
export function splitFrontmatterDetailed(raw: string):
  | { readonly ok: true; readonly data: unknown; readonly body: string }
  | { readonly ok: false; readonly reason: string } {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { ok: false, reason: "缺少以 --- 开头的 YAML frontmatter。" };
  }
  const end = normalized.indexOf("\n---", 3);
  if (end < 0) {
    return { ok: false, reason: "YAML frontmatter 缺少闭合的 --- 分隔线。" };
  }
  try {
    return {
      ok: true,
      data: parseYaml(normalized.slice(4, end)),
      body: normalized.slice(end + 4).replace(/^\n/, ""),
    };
  } catch (error) {
    return {
      ok: false,
      reason: `YAML frontmatter 语法错误：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 解析 `---` 包裹的 YAML frontmatter 与 Markdown 正文。 */
export function splitFrontmatter(raw: string): { data: unknown; body: string } | null {
  const result = splitFrontmatterDetailed(raw);
  return result.ok ? { data: result.data, body: result.body } : null;
}

/** 将单份 SKILL.md 解析为瞬态 Writing Skill DTO，并返回精确失败原因供诊断展示。 */
export function parseWritingSkillDetailed(
  raw: string,
  slug: string,
  source: WritingSkillSource,
):
  | { readonly ok: true; readonly skill: ParsedWritingSkill }
  | { readonly ok: false; readonly reason: string } {
  if (!isSafeWritingSkillSlug(slug)) {
    return { ok: false, reason: `技能目录路径「${slug}」不合法。` };
  }
  const parsed = splitFrontmatterDetailed(raw);
  if (!parsed.ok) return parsed;
  if (!parsed.data || typeof parsed.data !== "object" || Array.isArray(parsed.data)) {
    return { ok: false, reason: "YAML frontmatter 必须为键值对象。" };
  }
  const frontmatter = parsed.data as Record<string, unknown>;
  const name = asString(frontmatter.name);
  const description = asString(frontmatter.description);
  const body = parsed.body.trim();
  const missing: string[] = [];
  if (!name) missing.push("name");
  if (!description) missing.push("description");
  if (!body) missing.push("Markdown 正文");
  if (missing.length > 0) {
    return { ok: false, reason: `缺少必填项：${missing.join("、")}。` };
  }

  const rawKind = asString(frontmatter.kind);
  const kind: WritingSkillKind = WRITING_SKILL_KINDS_SET.has(rawKind)
    ? rawKind as WritingSkillKind
    : "workflow";
  const rawMode = asString(frontmatter.mode);
  const mode = rawMode === "always" || rawMode === "auto" ? rawMode : "manual";
  const rawEntry = asString(frontmatter.entry);
  const entry = WRITING_SKILL_ENTRIES_SET.has(rawEntry) ? rawEntry as WritingSkillEntry : undefined;

  return {
    ok: true,
    skill: {
      id: asString(frontmatter.id) || `writing-skill-${slug}`,
      slug,
      name,
      description,
      kind,
      body,
      source,
      mode,
      ...(entry ? { entry } : {}),
      ...(asStringArray(frontmatter.compatibleGenres) ? { compatibleGenres: asStringArray(frontmatter.compatibleGenres) } : {}),
      ...(asStringArray(frontmatter.tags) ? { tags: asStringArray(frontmatter.tags) } : {}),
      ...(asString(frontmatter.conflictGroup) ? { conflictGroup: asString(frontmatter.conflictGroup) } : {}),
      ...(asString(frontmatter.author) ? { author: asString(frontmatter.author) } : {}),
      ...(asString(frontmatter.version) ? { version: asString(frontmatter.version) } : {}),
      ...(asStringArray(frontmatter.references) ? { references: asStringArray(frontmatter.references) } : {}),
      ...(parseComplianceChecks(frontmatter.checks) ? { checks: parseComplianceChecks(frontmatter.checks) } : {}),
      ...(parseProvenance(frontmatter.provenance) ? { provenance: parseProvenance(frontmatter.provenance) } : {}),
    },
  };
}

/** 将单份 SKILL.md 解析为瞬态 Writing Skill DTO。 */
export function parseWritingSkill(
  raw: string,
  slug: string,
  source: WritingSkillSource,
): ParsedWritingSkill | null {
  const result = parseWritingSkillDetailed(raw, slug, source);
  return result.ok ? result.skill : null;
}

/** 扫描作者技能目录中解析失败的 SKILL.md，供管理页与排错使用。 */
export function scanAuthorWritingSkillDiagnosticsSync(home?: string): ReadonlyArray<WritingSkillParseDiagnostic> {
  const authorDir = authorWritingSkillsDir(home);
  const invalid: WritingSkillParseDiagnostic[] = [];
  for (const slug of listSkillSlugsSync(authorDir)) {
    const raw = tryReadFileSync(skillFile(authorDir, slug));
    if (raw === null) continue;
    const parsed = parseWritingSkillDetailed(raw, slug, "user");
    if (!parsed.ok) {
      invalid.push({
        slug,
        relativePath: `${slug}/SKILL.md`,
        reason: parsed.reason,
      });
    }
  }
  return invalid;
}

function loadWritingSkillsFromSources(home?: string): ReadonlyArray<ParsedWritingSkill> {
  const bySlug = new Map<string, ParsedWritingSkill>();

  const addBundle = (entries: ReadonlyArray<BundledWritingSkill>): void => {
    for (const entry of entries) {
      const parsed = parseWritingSkill(entry.content, entry.slug, "builtin");
      if (!parsed) continue;
      bySlug.set(entry.slug, {
        ...parsed,
        ...(entry.provenance ? { provenance: entry.provenance } : {}),
      });
    }
  };

  // 编译态使用单一内联快照；开发态的唯一 builtin root 覆盖同 slug 快照。
  addBundle(BUNDLED_WRITING_SKILLS);
  for (const slug of listSkillSlugsSync(BUILTIN_WRITING_SKILLS_DIR)) {
    const raw = tryReadFileSync(skillFile(BUILTIN_WRITING_SKILLS_DIR, slug));
    const parsed = raw ? parseWritingSkill(raw, slug, "builtin") : null;
    if (parsed) {
      bySlug.set(slug, {
        ...parsed,
        ...(readProvenanceSync(BUILTIN_WRITING_SKILLS_DIR, slug)
          ? { provenance: readProvenanceSync(BUILTIN_WRITING_SKILLS_DIR, slug) }
          : {}),
      });
    }
  }

  // 作者目录最后加载，同 slug 始终覆盖内置内容。
  const authorDir = authorWritingSkillsDir(home);
  for (const slug of listSkillSlugsSync(authorDir)) {
    const raw = tryReadFileSync(skillFile(authorDir, slug));
    const parsed = raw ? parseWritingSkill(raw, slug, "user") : null;
    if (!parsed) continue;
    // 作者自行安装的第三方技能带 _source.json，保留来源与许可证供界面展示。
    const provenance = parsed.provenance ?? readProvenanceSync(authorDir, slug);
    bySlug.set(slug, provenance ? { ...parsed, provenance } : parsed);
  }

  return [...bySlug.values()].sort((left, right) => left.id.localeCompare(right.id));
}

/** 每次调用重新解析开发态磁盘或 bundled snapshot；没有跨调用缓存。 */
export function loadWritingSkillsSync(home?: string): ReadonlyArray<ParsedWritingSkill> {
  return loadWritingSkillsFromSources(home);
}

export async function loadWritingSkills(home?: string): Promise<ReadonlyArray<ParsedWritingSkill>> {
  return loadWritingSkillsFromSources(home);
}

function isDirectorySync(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** 返回当前 catalog skill 的原始来源目录，供项目物化时递归复制附件。 */
export function getWritingSkillSourceDirSync(slug: string, home?: string): string | null {
  if (!isSafeWritingSkillSlug(slug)) return null;
  const authorDir = joinSlugPath(authorWritingSkillsDir(home), slug);
  if (authorDir && isDirectorySync(authorDir) && tryReadFileSync(skillFile(authorWritingSkillsDir(home), slug))) {
    return authorDir;
  }

  const builtinDir = joinSlugPath(BUILTIN_WRITING_SKILLS_DIR, slug);
  if (builtinDir && isDirectorySync(builtinDir) && tryReadFileSync(skillFile(BUILTIN_WRITING_SKILLS_DIR, slug))) {
    return builtinDir;
  }

  // 编译态 bundled snapshot 没有可复制的附件目录，调用方应回退为单文件写入。
  return null;
}

export function getWritingSkillRawContentSync(slug: string, home?: string): string | null {
  if (!isSafeWritingSkillSlug(slug)) return null;
  const sourceDir = getWritingSkillSourceDirSync(slug, home);
  const fromSource = sourceDir ? tryReadFileSync(join(sourceDir, "SKILL.md")) : null;
  if (fromSource) return fromSource;

  return BUNDLED_WRITING_SKILLS.find((entry) => entry.slug === slug)?.content ?? null;
}

/**
 * 编译态 bundled 快照中的技能附件（references/ 等，相对路径 → 文本）。
 * 开发态有磁盘目录时返回 null，调用方应直接递归复制目录。
 */
export function getBundledSkillFilesSync(slug: string): Readonly<Record<string, string>> | null {
  if (!isSafeWritingSkillSlug(slug)) return null;
  const entry = BUNDLED_WRITING_SKILLS.find((candidate) => candidate.slug === slug);
  if (!entry) return null;
  const files = entry.files;
  return files && Object.keys(files).length > 0 ? files : null;
}

/** 附件相对路径必须是安全子路径：不允许绝对路径、反斜杠或 .. 回溯。 */
export function isSafeSkillAttachmentPath(relativePath: string): boolean {
  if (!relativePath || relativePath.startsWith("/") || relativePath.includes("\\")) return false;
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === ".." || segment === "." || !segment)) return false;
  return true;
}

export async function forkWritingSkillForEditing(slug: string, home?: string): Promise<string | null> {
  const targetDir = joinSlugPath(authorWritingSkillsDir(home), slug);
  if (!targetDir) return null;
  const targetFile = join(targetDir, "SKILL.md");
  if (await tryReadFile(targetFile)) return targetFile;

  const raw = getWritingSkillRawContentSync(slug, home);
  if (!raw) return null;
  await mkdir(targetDir, { recursive: true });
  await writeFile(targetFile, raw, "utf8");
  return targetFile;
}

export async function writeAuthorWritingSkill(
  slug: string,
  content: string,
  home?: string,
): Promise<string> {
  requireSafeWritingSkillSlug(slug);
  const dir = joinSlugPath(authorWritingSkillsDir(home), slug)!;
  const file = join(dir, "SKILL.md");
  await mkdir(dir, { recursive: true });
  await writeFile(file, content, "utf8");
  return file;
}

export async function removeAuthorWritingSkill(slug: string, home?: string): Promise<boolean> {
  const dir = joinSlugPath(authorWritingSkillsDir(home), slug);
  if (!dir) return false;
  try {
    await rm(dir, { recursive: true, force: false });
    return true;
  } catch {
    return false;
  }
}
