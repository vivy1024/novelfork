import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  getBundledSkillFilesSync,
  getWritingSkillRawContentSync,
  getWritingSkillSourceDirSync,
  isSafeSkillAttachmentPath,
  isSafeWritingSkillSlug,
  parseWritingSkill,
  parseWritingSkillDetailed,
} from "./loader.js";
import { isPathInsideRoot } from "./path-security.js";
import { retiredBuiltinProvenanceOf, retiredBuiltinSourceOf } from "./third-party-sources.js";
import type {
  ParsedWritingSkill,
  WritingSkillDiscoveryDiagnostics,
  WritingSkillParseDiagnostic,
  WritingSkillProvenance,
} from "./types.js";

/** NovelFork 作品项目 Skill 的唯一 canonical 目录。Runtime 会自动扫描这里。 */
export const PROJECT_WRITING_SKILLS_RELATIVE_DIR = join(".novelfork", "skills");

/** v3.3.2 之前错误物化到 Runtime 通用目录的 Writing Skill 路径。只迁移已知 catalog slug。 */
export const LEGACY_PROJECT_WRITING_SKILLS_RELATIVE_DIR = join(".narrafork", "skills");

export interface ProjectWritingSkillSelection {
  readonly projectSkillSlugs: readonly string[];
  readonly legacyWritingSkillSlugs: readonly string[];
}

export interface ProjectWritingSkillChanges {
  readonly addSkillIds?: readonly string[];
  readonly removeSkillIds?: readonly string[];
  readonly refreshSkillIds?: readonly string[];
}

export interface SyncProjectWritingSkillsOptions {
  readonly home?: string;
}

export interface SyncProjectWritingSkillsResult {
  readonly projectSkillSlugs: readonly string[];
  readonly invalidIds: readonly string[];
  readonly createdSlugs: readonly string[];
  readonly removedSlugs: readonly string[];
  readonly refreshedSlugs: readonly string[];
  readonly migratedSlugs: readonly string[];
}

export interface LoadProjectWritingSkillsResult {
  readonly skills: readonly ParsedWritingSkill[];
  readonly projectSkillSlugs: readonly string[];
  readonly migratedSlugs: readonly string[];
  readonly diagnostics: WritingSkillDiscoveryDiagnostics;
}

const MAX_PROJECT_SKILL_SCAN_DEPTH = 4;
const SKIP_PROJECT_SCAN_DIRS = new Set(["node_modules", ".git"]);

function isSafeSkillSlug(value: string): boolean {
  return isSafeWritingSkillSlug(value);
}

function isSafeSegment(name: string): boolean {
  return Boolean(name)
    && name === name.trim()
    && name !== "."
    && name !== ".."
    && !name.startsWith(".")
    && !name.includes("\0")
    && !name.includes("/")
    && !name.includes("\\")
    && !name.includes(":");
}

export function projectWritingSkillsDir(bookRoot: string): string {
  return join(bookRoot, PROJECT_WRITING_SKILLS_RELATIVE_DIR);
}

export function legacyProjectWritingSkillsDir(bookRoot: string): string {
  return join(bookRoot, LEGACY_PROJECT_WRITING_SKILLS_RELATIVE_DIR);
}

export function projectWritingSkillDir(bookRoot: string, slug: string): string | null {
  return isSafeSkillSlug(slug) ? join(projectWritingSkillsDir(bookRoot), ...slug.split("/")) : null;
}

export function projectWritingSkillFile(bookRoot: string, slug: string): string | null {
  const dir = projectWritingSkillDir(bookRoot, slug);
  return dir ? join(dir, "SKILL.md") : null;
}

function legacyProjectWritingSkillDir(bookRoot: string, slug: string): string | null {
  return isSafeSkillSlug(slug) ? join(legacyProjectWritingSkillsDir(bookRoot), ...slug.split("/")) : null;
}

function legacyProjectWritingSkillFile(bookRoot: string, slug: string): string | null {
  const dir = legacyProjectWritingSkillDir(bookRoot, slug);
  return dir ? join(dir, "SKILL.md") : null;
}

async function pathIsFile(path: string | null): Promise<boolean> {
  if (!path) return false;
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function pathIsDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function resolveRealPath(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

interface DiscoveredProjectSkills {
  readonly enabledSlugs: Set<string>;
  readonly disabledSlugs: Set<string>;
}

/**
 * 递归扫描技能目录（支持嵌套分组与根内符号链接，自动防环，识别 SKILL.md.disabled）。
 * 一旦目录内存在 SKILL.md 或 SKILL.md.disabled，即作为叶节点停止向 references/ 等附件子目录递归。
 *
 * 符号链接边界：realpath 之后落在扫描根之外的目标（junction/软链指向宿主机其他目录）
 * 一律跳过——扫描根是本书 `.novelfork/skills`，跟随根外链接会把宿主机任意目录当技能扫描。
 */
async function discoverSkillSlugs(root: string): Promise<DiscoveredProjectSkills> {
  const enabledSlugs = new Set<string>();
  const disabledSlugs = new Set<string>();
  const visited = new Set<string>();
  const rootReal = await resolveRealPath(root);
  if (rootReal) visited.add(rootReal);

  const walk = async (currentDir: string, prefix: string, depth: number): Promise<void> => {
    if (depth >= MAX_PROJECT_SKILL_SCAN_DEPTH) return;
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (SKIP_PROJECT_SCAN_DIRS.has(entry.name) || !isSafeSegment(entry.name)) continue;
      const childDir = join(currentDir, entry.name);
      if (!(await pathIsDirectory(childDir))) continue;
      const realChild = await resolveRealPath(childDir);
      if (realChild && visited.has(realChild)) continue;
      // 根内普通子目录 realpath 一定仍在根内；越出根的都是符号链接/junction，整支跳过。
      if (!realChild || !rootReal || !isPathInsideRoot(rootReal, realChild)) continue;
      visited.add(realChild);

      const slug = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (await pathIsFile(join(childDir, "SKILL.md"))) {
        enabledSlugs.add(slug);
        continue;
      }
      if (await pathIsFile(join(childDir, "SKILL.md.disabled"))) {
        disabledSlugs.add(slug);
        continue;
      }
      await walk(childDir, slug, depth + 1);
    }
  };

  await walk(root, "", 0);
  return { enabledSlugs, disabledSlugs };
}

async function listSkillSlugs(root: string): Promise<Set<string>> {
  return (await discoverSkillSlugs(root)).enabledSlugs;
}

/**
 * 递归安全复制：逐项 lstat，符号链接整支跳过（不解引用、不复制指向内容）。
 * fs.cp 会跟随源目录里的符号链接；作者技能目录是宿主机可写区域，
 * 其中的链接可指向任意路径——物化必须只复制真实文件与目录。
 */
async function copyDirectorySkippingSymlinks(sourceDir: string, targetDir: string): Promise<void> {
  await mkdir(targetDir, { recursive: true });
  let entries;
  try {
    entries = await readdir(sourceDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const sourcePath = join(sourceDir, entry.name);
    const targetPath = join(targetDir, entry.name);
    // withFileTypes 在多数文件系统上已带类型，但 Windows/网络盘上可能退化，用 lstat 复核。
    const info = await lstat(sourcePath);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      await copyDirectorySkippingSymlinks(sourcePath, targetPath);
      continue;
    }
    if (!info.isFile()) continue;
    await mkdir(dirname(targetPath), { recursive: true });
    await writeFile(targetPath, new Uint8Array(await readFile(sourcePath)));
  }
}

/**
 * 删除技能目录：目标本身是符号链接/junction 时只 unlink 链接本身，
 * 绝不递归删除它指向的外部目录。
 */
async function removeSkillDir(path: string | null): Promise<void> {
  if (!path) return;
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      await unlink(path);
      return;
    }
  } catch {
    return;
  }
  await rm(path, { recursive: true, force: true });
}

async function moveLegacySkillToCanonical(bookRoot: string, slug: string): Promise<boolean> {
  const canonicalDir = projectWritingSkillDir(bookRoot, slug);
  const legacyDir = legacyProjectWritingSkillDir(bookRoot, slug);
  if (!canonicalDir || !legacyDir) return false;
  if (!(await pathIsFile(legacyProjectWritingSkillFile(bookRoot, slug)))) return false;

  if (await pathIsFile(projectWritingSkillFile(bookRoot, slug))) {
    await removeSkillDir(legacyDir);
    return true;
  }

  await mkdir(dirname(canonicalDir), { recursive: true });
  try {
    await rename(legacyDir, canonicalDir);
  } catch {
    await copyDirectorySkippingSymlinks(legacyDir, canonicalDir);
    await removeSkillDir(legacyDir);
  }
  return true;
}

/**
 * 只迁移本产品认识的旧物化目录，不碰其它 Runtime project skills。
 *
 * 「认识」包括当前 catalog 中的技能，以及曾经内置、现已移出内置的第三方技能——
 * 后者已不在 catalog 里，但仍是本产品当年物化进去的，照旧迁到 canonical 目录保留可用。
 */
export async function migrateLegacyProjectWritingSkills(
  bookRoot: string,
  skills: readonly ParsedWritingSkill[],
): Promise<readonly string[]> {
  const candidates = new Set(skills.map((skill) => skill.slug));
  for (const slug of await listSkillSlugs(legacyProjectWritingSkillsDir(bookRoot))) {
    if (retiredBuiltinSourceOf(slug)) candidates.add(slug);
  }
  const migrated: string[] = [];
  for (const slug of candidates) {
    if (await moveLegacySkillToCanonical(bookRoot, slug)) migrated.push(slug);
  }
  return migrated;
}

/** 读取项目副本目录里的 `_source.json`（开发态物化会一并复制）。 */
async function readProjectSkillProvenance(bookRoot: string, slug: string): Promise<WritingSkillProvenance | undefined> {
  const dir = projectWritingSkillDir(bookRoot, slug);
  if (!dir) return undefined;
  const raw = await readFile(join(dir, "_source.json"), "utf8").catch(() => null);
  if (!raw) return undefined;
  try {
    const record = JSON.parse(raw) as Record<string, unknown>;
    const repo = typeof record.repo === "string" ? record.repo.trim() : "";
    if (!repo) return undefined;
    const license = typeof record.license === "string" && record.license.trim() ? record.license.trim() : "UNSPECIFIED";
    return { repo, license };
  } catch {
    return undefined;
  }
}

export async function readProjectWritingSkillSelection(bookRoot: string): Promise<ProjectWritingSkillSelection> {
  const [canonical, legacy] = await Promise.all([
    listSkillSlugs(projectWritingSkillsDir(bookRoot)),
    listSkillSlugs(legacyProjectWritingSkillsDir(bookRoot)),
  ]);
  return {
    projectSkillSlugs: [...canonical],
    legacyWritingSkillSlugs: [...legacy],
  };
}

export async function readProjectWritingSkillRaw(bookRoot: string, slug: string): Promise<string | null> {
  const canonical = projectWritingSkillFile(bookRoot, slug);
  const legacy = legacyProjectWritingSkillFile(bookRoot, slug);
  if (await pathIsFile(canonical)) return readFile(canonical!, "utf8");
  if (await pathIsFile(legacy)) return readFile(legacy!, "utf8");
  return null;
}

/** 更新当前作品自己的 SKILL.md；附件目录保持不动。 */
export async function writeProjectWritingSkillRaw(
  bookRoot: string,
  slug: string,
  content: string,
): Promise<ParsedWritingSkill> {
  const canonicalFile = projectWritingSkillFile(bookRoot, slug);
  if (!canonicalFile) throw new Error("Writing Skill slug 不合法。");
  const parsed = parseWritingSkill(content, slug, "project");
  if (!parsed) {
    throw new Error("SKILL.md 格式不合法：必须包含完整 frontmatter 与非空正文。");
  }
  await mkdir(dirname(canonicalFile), { recursive: true });
  await writeFile(canonicalFile, content, "utf8");
  return parsed;
}

/** 删除当前作品自己的 Skill 目录；不会触碰全局 catalog 或作者副本。 */
export async function removeProjectWritingSkill(bookRoot: string, slug: string): Promise<boolean> {
  const canonicalDir = projectWritingSkillDir(bookRoot, slug);
  const legacyDir = legacyProjectWritingSkillDir(bookRoot, slug);
  const canonicalFile = projectWritingSkillFile(bookRoot, slug);
  const legacyFile = legacyProjectWritingSkillFile(bookRoot, slug);
  if (!canonicalDir || !legacyDir || !canonicalFile || !legacyFile) {
    throw new Error("Writing Skill slug 不合法。");
  }
  const exists = await pathIsFile(canonicalFile) || await pathIsFile(legacyFile);
  if (!exists) return false;
  await removeSkillDir(canonicalDir);
  await removeSkillDir(legacyDir);
  return true;
}

/**
 * 用项目副本覆盖 catalog skill 的正文与项目级声明；项目文件是实际生效内容。
 * catalog 仅提供没有项目副本时的可用候选和元数据。
 */
export async function loadProjectWritingSkill(
  bookRoot: string,
  skill: ParsedWritingSkill,
): Promise<ParsedWritingSkill | null> {
  const raw = await readProjectWritingSkillRaw(bookRoot, skill.slug);
  if (!raw) return null;
  const parsed = parseWritingSkill(raw, skill.slug, "project");
  if (!parsed) return null;
  return {
    ...skill,
    ...parsed,
    id: skill.id,
    slug: skill.slug,
    source: "project",
    provenance: parsed.provenance ?? skill.provenance,
  };
}

/** 扫描当前作品 `.novelfork/skills`，支持递归子目录与软链，项目文件不要求先存在于 catalog。 */
export async function loadProjectWritingSkills(
  bookRoot: string,
  catalogSkills: readonly ParsedWritingSkill[] = [],
): Promise<LoadProjectWritingSkillsResult> {
  const migratedSlugs = await migrateLegacyProjectWritingSkills(bookRoot, catalogSkills);
  const discovered = await discoverSkillSlugs(projectWritingSkillsDir(bookRoot));
  const skills: ParsedWritingSkill[] = [];
  const invalidSkills: WritingSkillParseDiagnostic[] = [];
  const validSlugs: string[] = [];
  const catalogBySlug = new Map(catalogSkills.map((skill) => [skill.slug, skill]));

  for (const slug of discovered.enabledSlugs) {
    const filePath = projectWritingSkillFile(bookRoot, slug);
    if (!filePath) continue;
    const raw = await readFile(filePath, "utf8").catch(() => null);
    if (raw === null) continue;
    const parsedResult = parseWritingSkillDetailed(raw, slug, "project");
    if (!parsedResult.ok) {
      invalidSkills.push({
        slug,
        relativePath: `.novelfork/skills/${slug}/SKILL.md`,
        reason: parsedResult.reason,
      });
      continue;
    }
    const parsed = parsedResult.skill;
    validSlugs.push(slug);
    const catalog = catalogBySlug.get(slug);
    if (catalog) {
      skills.push({
        ...catalog,
        ...parsed,
        id: catalog.id,
        slug,
        source: "project",
        provenance: parsed.provenance ?? catalog.provenance,
      });
      continue;
    }
    // 不在 catalog 的项目副本（含已移出内置的第三方技能）照常生效；来源信息从副本自带的
    // _source.json 或历史来源登记表补回，界面才能继续标明出处与许可证。
    const provenance = parsed.provenance
      ?? await readProjectSkillProvenance(bookRoot, slug)
      ?? retiredBuiltinProvenanceOf(slug);
    skills.push(provenance ? { ...parsed, provenance } : parsed);
  }

  return {
    skills,
    projectSkillSlugs: validSlugs,
    migratedSlugs,
    diagnostics: {
      invalidSkills,
      disabledSlugs: [...discovered.disabledSlugs],
    },
  };
}

/**
 * 提取技能正文中引用的「通用-X」技能名（题材包装层依赖的通用层）。
 * 只匹配 `通用-` 开头、后跟非空白/标点的名称，去重后返回。
 */
export function extractGeneralSkillReferences(content: string): ReadonlyArray<string> {
  const names = new Set<string>();
  const pattern = /通用-[^\s`、，。；：（）()「」【】"'“”‘’*_#\-~]+/gu;
  for (const match of content.matchAll(pattern)) {
    const name = match[0].trim();
    if (name.length > 2 && name.length <= 64) names.add(name);
  }
  return [...names];
}

async function materializeCatalogSkill(
  bookRoot: string,
  skill: ParsedWritingSkill,
  home?: string,
): Promise<void> {
  const canonicalDir = projectWritingSkillDir(bookRoot, skill.slug);
  const canonicalFile = projectWritingSkillFile(bookRoot, skill.slug);
  if (!canonicalDir || !canonicalFile) return;
  const sourceDir = getWritingSkillSourceDirSync(skill.slug, home);
  if (sourceDir) {
    // 内置/作者 Skill 可能带 references、templates 等附件，必须完整递归物化；
    // 源目录里的符号链接不解引用复制（可指向宿主机任意路径），整支跳过。
    await copyDirectorySkippingSymlinks(sourceDir, canonicalDir);
    return;
  }

  const raw = getWritingSkillRawContentSync(skill.slug, home);
  if (!raw) throw new Error(`无法读取 Writing Skill「${skill.slug}」的 SKILL.md 原文。`);
  await mkdir(canonicalDir, { recursive: true });
  await writeFile(canonicalFile, raw, "utf8");

  // 编译态 bundled 快照没有可复制附件目录，但 files 里已带全 references/ 等附件。
  const bundledFiles = getBundledSkillFilesSync(skill.slug);
  if (bundledFiles) {
    for (const [relativePath, content] of Object.entries(bundledFiles)) {
      if (!isSafeSkillAttachmentPath(relativePath)) continue;
      const target = join(canonicalDir, relativePath);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
    }
  }
}

/**
 * 题材包装层引用「通用-X」时，把被引用的通用技能也一起物化（一级依赖），
 * 保证加载后不缺依赖。通用层之间的协作引用由 Agent 按 SKILL.md 指引加载，
 * 并受 check_compliance 的依赖加载完整性校验兜底，不在此递归展开。
 */
async function materializeSkillWithDependencies(
  bookRoot: string,
  skill: ParsedWritingSkill,
  selectableByName: ReadonlyMap<string, ParsedWritingSkill>,
  options: SyncProjectWritingSkillsOptions = {},
): Promise<void> {
  await materializeCatalogSkill(bookRoot, skill, options.home);

  const referenced = extractGeneralSkillReferences(skill.body ?? "");
  for (const name of referenced) {
    const dependency = selectableByName.get(name);
    if (!dependency || dependency.slug === skill.slug) continue;
    await materializeCatalogSkill(bookRoot, dependency, options.home);
  }
}

/**
 * 对项目目录执行文件操作。当前磁盘内容是基线，add/remove/refresh 只修改指定 catalog Skill，
 * 不会用一份“启用列表”覆盖或删除其它项目 Skill。
 */
export async function syncProjectWritingSkills(
  bookRoot: string,
  skills: readonly ParsedWritingSkill[],
  changes: ProjectWritingSkillChanges,
  options: SyncProjectWritingSkillsOptions = {},
): Promise<SyncProjectWritingSkillsResult> {
  const selectable = skills.filter((skill) => skill.mode !== "always");
  const byId = new Map(selectable.map((skill) => [skill.id, skill]));
  // 依赖查找覆盖全部技能（含 always），题材层引用的「通用-X」按 name 精确匹配。
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  const addIds = [...new Set((changes.addSkillIds ?? []).map((id) => id.trim()).filter(Boolean))];
  const removeIds = [...new Set((changes.removeSkillIds ?? []).map((id) => id.trim()).filter(Boolean))];
  const refreshIds = [...new Set((changes.refreshSkillIds ?? []).map((id) => id.trim()).filter(Boolean))];
  const requestedIds = [...new Set([...addIds, ...removeIds, ...refreshIds])];
  const invalidIds = requestedIds.filter((id) => !byId.has(id));
  const createdSlugs: string[] = [];
  const removedSlugs: string[] = [];
  const refreshedSlugs: string[] = [];
  const migratedSlugs = [...await migrateLegacyProjectWritingSkills(bookRoot, selectable)];

  for (const id of removeIds) {
    const skill = byId.get(id);
    if (!skill) continue;
    const canonicalFile = projectWritingSkillFile(bookRoot, skill.slug);
    const legacyFile = legacyProjectWritingSkillFile(bookRoot, skill.slug);
    if (await pathIsFile(canonicalFile) || await pathIsFile(legacyFile)) {
      await removeSkillDir(projectWritingSkillDir(bookRoot, skill.slug));
      await removeSkillDir(legacyProjectWritingSkillDir(bookRoot, skill.slug));
      removedSlugs.push(skill.slug);
    }
  }

  for (const id of addIds) {
    const skill = byId.get(id);
    if (!skill) continue;
    const canonicalFile = projectWritingSkillFile(bookRoot, skill.slug);
    if (await pathIsFile(canonicalFile)) continue;
    await mkdir(projectWritingSkillsDir(bookRoot), { recursive: true });
    await materializeSkillWithDependencies(bookRoot, skill, byName, options);
    createdSlugs.push(skill.slug);
  }

  for (const id of refreshIds) {
    const skill = byId.get(id);
    if (!skill) continue;
    const canonicalFile = projectWritingSkillFile(bookRoot, skill.slug);
    if (!(await pathIsFile(canonicalFile))) continue;
    await removeSkillDir(projectWritingSkillDir(bookRoot, skill.slug));
    await materializeSkillWithDependencies(bookRoot, skill, byName, options);
    refreshedSlugs.push(skill.slug);
  }

  const projectSkillSlugs = [...await listSkillSlugs(projectWritingSkillsDir(bookRoot))];
  return {
    projectSkillSlugs,
    invalidIds,
    createdSlugs,
    removedSlugs,
    refreshedSlugs,
    migratedSlugs: [...new Set(migratedSlugs)],
  };
}
