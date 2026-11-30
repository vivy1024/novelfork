import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { StorageDatabase } from "@vivy1024/novelfork-core";

import {
  authorWritingSkillsDir,
  loadWritingSkills,
  parseWritingSkill,
  writeAuthorWritingSkill,
} from "../engine/writing-skills/loader.js";
import {
  MAX_RECOMMENDED_WRITING_SKILLS,
  recommendWritingSkills,
} from "../engine/writing-skills/recommend.js";
import {
  extractGeneralSkillReferences,
  loadProjectWritingSkills,
  readProjectWritingSkillRaw,
  removeProjectWritingSkill,
  syncProjectWritingSkills,
  writeProjectWritingSkillRaw,
} from "../engine/writing-skills/project-storage.js";
import {
  buildWritingSkillConstraintDigest,
  checkId,
  checkSeverity,
  describeCheck,
  evaluateCheck,
  isProseCheck,
  type WritingSkillConstraintDigest,
} from "../engine/writing-skills/compliance.js";
import { retiredBuiltinSourceOf } from "../engine/writing-skills/third-party-sources.js";
import type {
  ParsedWritingSkill,
  WritingSkillDiscoveryDiagnostics,
} from "../engine/writing-skills/types.js";

export interface TrustedWritingSkillOptions {
  readonly bookRoot: string;
  readonly home?: string;
  /** 仅 `skills.import_legacy` 使用；普通 Skills 读取和写作不依赖数据库。 */
  readonly storage?: StorageDatabase;
  readonly now?: () => Date;
}

export interface WritingSkillsReadInput {
  readonly bookId: string;
  readonly scope?: "available" | "enabled";
  /**
   * Harness 两层按需加载控制：
   * - `scope: "enabled"` 默认采用目录摘要层（不返回完整正文），仅在显式传 `includeBody: true`
   *   或通过 `slug` / `skillId` 指定单个技能时附带完整正文。
   * - `scope: "available"` 默认保持前端管理页兼容；传入 `summaryOnly: true` 或 `includeBody: false`
   *   时同样仅返回目录级摘要。
   */
  readonly includeBody?: boolean;
  readonly summaryOnly?: boolean;
  /** 指定单个技能（按 slug 精确匹配）；命中时默认附带完整正文。 */
  readonly slug?: string;
  /** 指定单个技能（按 id 精确匹配）；命中时默认附带完整正文。 */
  readonly skillId?: string;
}

export interface WritingSkillsWriteInput {
  readonly bookId: string;
  /** 将 catalog Skill 文件物化到当前项目 `.novelfork/skills`。 */
  readonly addSkillIds?: readonly string[];
  /** 删除当前项目中对应 catalog Skill 的文件夹。 */
  readonly removeSkillIds?: readonly string[];
  /** 作者副本更新后，覆盖当前项目中已经存在的对应文件。 */
  readonly refreshSkillIds?: readonly string[];
}

export interface ProjectWritingSkillUpdateInput {
  readonly bookId: string;
  readonly slug: string;
  readonly content: string;
}

export interface ProjectWritingSkillDeleteInput {
  readonly bookId: string;
  readonly slug: string;
}

export interface WritingSkillsCheckComplianceInput {
  readonly bookId: string;
  readonly chapterNumber?: number;
  readonly content: string;
  /** 当前 Runtime 会话已成功加载的技能证据；缺失时跳过依赖加载完整性检查。 */
  readonly loadedSkills?: readonly { readonly name: string; readonly loadedAt: string; readonly contentHash?: string }[];
}

export interface WritingSkillsRecommendInput {
  readonly bookId: string;
  readonly maxCount?: number;
}

export interface WritingSkillsImportLegacyInput {
  readonly bookId?: string;
}

export interface WritingSkillProjectReport {
  readonly migratedSlugs: readonly string[];
}

export interface WritingSkillComplianceViolation {
  readonly skillId: string;
  readonly skillName: string;
  readonly checkId: string;
  readonly rule: string;
  readonly violation: string;
  readonly severity: "warning" | "error";
  readonly explanation: string;
}

export interface LegacyWritingSkillsImportReport {
  readonly tablePresent: boolean;
  readonly created: readonly string[];
  readonly skipped: readonly string[];
  readonly conflicts: readonly { readonly id: string; readonly explanation: string }[];
  readonly invalid: readonly { readonly id: string; readonly explanation: string }[];
}

type HandlerResult = Readonly<{
  ok: boolean;
  summary: string;
  error?: string;
  data?: unknown;
}>;

type BookFile = Record<string, unknown> & {
  readonly id?: unknown;
};

type LegacyUserTemplateRow = Readonly<{
  id: string;
  name: string;
  genre: string | null;
  description: string | null;
  bundleJson: string;
}>;

function fail(error: string, summary: string, data?: unknown): HandlerResult {
  return { ok: false, error, summary, ...(data === undefined ? {} : { data }) };
}

function normalizeBookId(bookId: string): string {
  const normalized = bookId.trim();
  if (!normalized) throw new Error("bookId must not be empty.");
  return normalized;
}

function normalizeIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is string => typeof id === "string")
    .map((id) => id.trim())
    .filter(Boolean))];
}

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean))]
    : [];
}

function bookConfigPath(options: TrustedWritingSkillOptions): string {
  return join(options.bookRoot, "book.json");
}

async function readBookFile(bookId: string, options: TrustedWritingSkillOptions): Promise<BookFile> {
  const normalizedBookId = normalizeBookId(bookId);
  const parsed = JSON.parse(await readFile(bookConfigPath(options), "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid book.json for ${normalizedBookId}.`);
  }
  const book = parsed as BookFile;
  if (typeof book.id === "string" && book.id !== normalizedBookId) {
    throw new Error("book.json does not match the trusted book binding.");
  }
  return book;
}

async function resolveProjectWritingSkillState(
  options: TrustedWritingSkillOptions,
  skills: readonly ParsedWritingSkill[],
): Promise<{
  readonly projectSkills: readonly ParsedWritingSkill[];
  readonly projectSkillSlugs: readonly string[];
  readonly report: WritingSkillProjectReport;
  readonly diagnostics: WritingSkillDiscoveryDiagnostics;
}> {
  const loaded = await loadProjectWritingSkills(options.bookRoot, skills);
  return {
    projectSkills: loaded.skills,
    projectSkillSlugs: loaded.projectSkillSlugs,
    report: { migratedSlugs: loaded.migratedSlugs },
    diagnostics: loaded.diagnostics,
  };
}

/** 读取一书当前真正生效的 Skills；项目文件是唯一权威源。 */
export async function loadActiveWritingSkillsForBook(
  bookId: string,
  options: TrustedWritingSkillOptions,
): Promise<Readonly<{
  skills: readonly ParsedWritingSkill[];
  projectSkillSlugs: readonly string[];
  migration: WritingSkillProjectReport;
  diagnostics: WritingSkillDiscoveryDiagnostics;
}>> {
  const normalizedBookId = normalizeBookId(bookId);
  void normalizedBookId;
  const catalog = await loadWritingSkills(options.home);
  const state = await resolveProjectWritingSkillState(options, catalog);
  const projectSlugs = new Set(state.projectSkillSlugs);
  const always = catalog.filter((skill) => skill.mode === "always" && !projectSlugs.has(skill.slug));
  return {
    skills: [...always, ...state.projectSkills],
    projectSkillSlugs: state.projectSkillSlugs,
    migration: state.report,
    diagnostics: state.diagnostics,
  };
}

const ON_DEMAND_SKILL_LOAD_HINT =
  "当前为目录级摘要；需要遵循某项技能的方法细则时，请使用 Skill 工具按技能名按需读取对应 SKILL.md，或显式传入 includeBody: true / slug 获取完整正文。";

function toListItem(skill: ParsedWritingSkill, projectActive: boolean) {
  return {
    id: skill.id,
    slug: skill.slug,
    name: skill.name,
    description: skill.description,
    kind: skill.kind,
    source: skill.source,
    mode: skill.mode,
    entry: skill.entry ?? null,
    tags: skill.tags ?? [],
    checkCount: skill.checks?.length ?? 0,
    version: skill.version ?? null,
    provenance: skill.provenance ?? null,
    editable: skill.source === "user",
    enabled: projectActive,
    projectActive,
  };
}

function matchesRequestedSkill(skill: ParsedWritingSkill, targetSlug: string, targetId: string): boolean {
  if (targetSlug && skill.slug === targetSlug) return true;
  if (targetId && (skill.id === targetId || skill.slug === targetId)) return true;
  return false;
}

/**
 * 技能来源：内置 NovelFork 自研技能（builtin-skills/）+ 作者技能目录，启用后物化到作品目录
 * `.novelfork/skills`。第三方技能不内置、不做网络下载，由作者自行安装到作者技能目录；
 * 作品目录里残留的旧版内置第三方副本照常生效，并以 `retiredFromBuiltin` 标明。
 */
export async function handleWritingSkillsRead(
  input: WritingSkillsReadInput,
  options: TrustedWritingSkillOptions,
): Promise<HandlerResult> {
  try {
    const bookId = normalizeBookId(input.bookId);
    const scope = input.scope ?? "available";
    const targetSlug = asText(input.slug);
    const targetId = asText(input.skillId);
    const isSingleSkillLookup = Boolean(targetSlug || targetId);

    // Harness 两层加载：
    // - 显式 summaryOnly=true 或 includeBody=false 强制仅返回目录摘要；
    // - 指定单个技能（slug/skillId）或显式 includeBody=true 返回完整正文；
    // - scope="enabled" 批量读取默认仅返回目录摘要，避免把全部启用技能的正文一次性塞进上下文；
    // - scope="available" 默认保持前端管理页兼容（为项目独有技能附带原始 content 供只读查看）。
    const shouldIncludeBody = input.summaryOnly === true || input.includeBody === false
      ? false
      : (input.includeBody === true || isSingleSkillLookup);
    const shouldIncludeProjectRawContent = input.summaryOnly === true || input.includeBody === false
      ? false
      : (scope === "available" || shouldIncludeBody);

    const catalog = await loadWritingSkills(options.home);
    const active = await loadActiveWritingSkillsForBook(bookId, options);
    const activeSlugs = new Set(active.projectSkillSlugs);
    const catalogSlugs = new Set(catalog.map((skill) => skill.slug));
    const projectOnly = active.skills.filter((skill) => !catalogSlugs.has(skill.slug));
    const available = [...catalog, ...projectOnly];

    const pool = scope === "enabled" ? active.skills : available;
    const selectedSkills = isSingleSkillLookup
      ? pool.filter((skill) => matchesRequestedSkill(skill, targetSlug, targetId))
      : pool;

    if (isSingleSkillLookup && selectedSkills.length === 0) {
      const requested = targetSlug || targetId;
      return fail("writing-skill-not-found", `未找到 Writing Skill「${requested}」。`);
    }

    const projectContent = shouldIncludeProjectRawContent
      ? new Map(
        await Promise.all(
          selectedSkills
            .filter((skill) => skill.source === "project")
            .map(async (skill) => [skill.slug, await readProjectWritingSkillRaw(options.bookRoot, skill.slug)] as const),
        ),
      )
      : new Map<string, string | null>();

    const listItem = (skill: ParsedWritingSkill, projectActive: boolean) => ({
      ...toListItem(skill, projectActive),
      // 曾经内置、现已移出内置的第三方技能：书内副本继续生效，界面据此标明来源已移出。
      retiredFromBuiltin: !catalogSlugs.has(skill.slug) && retiredBuiltinSourceOf(skill.slug) !== null,
      ...(shouldIncludeProjectRawContent && projectContent.has(skill.slug)
        ? { content: projectContent.get(skill.slug) }
        : {}),
      ...(shouldIncludeBody ? { body: skill.body } : {}),
    });

    const loadingMode = shouldIncludeBody ? "full" : "summary";

    if (scope === "enabled") {
      const invalidNote = active.diagnostics.invalidSkills.length > 0
        ? ` 另有 ${active.diagnostics.invalidSkills.length} 个 SKILL.md 解析失败（详见 diagnostics.invalidSkills）。`
        : "";
      return {
        ok: true,
        summary: shouldIncludeBody
          ? `已加载 ${selectedSkills.length} 个项目目录中的生效 Writing Skills（含完整正文）。${invalidNote}`
          : `已列出 ${selectedSkills.length} 个项目目录中的生效 Writing Skills 目录摘要（可用 Skill 工具按需读取对应 SKILL.md）。${invalidNote}`,
        data: {
          bookId,
          projectSkillSlugs: active.projectSkillSlugs,
          projectSkillsDirectory: ".novelfork/skills",
          loadingMode,
          ...(shouldIncludeBody ? {} : { onDemandHint: ON_DEMAND_SKILL_LOAD_HINT }),
          skills: selectedSkills.map((skill) => listItem(skill, true)),
          migration: active.migration,
          diagnostics: active.diagnostics,
        },
      };
    }

    const invalidNote = active.diagnostics.invalidSkills.length > 0
      ? `（另有 ${active.diagnostics.invalidSkills.length} 个 SKILL.md 解析失败，详见 diagnostics）`
      : "";
    return {
      ok: true,
      summary: isSingleSkillLookup
        ? `已加载 Writing Skill「${selectedSkills[0]!.name}」。`
        : `共 ${available.length} 个可用 Writing Skills，其中 ${active.skills.length} 个来自当前项目目录${invalidNote}。`,
      data: {
        bookId,
        projectSkillSlugs: active.projectSkillSlugs,
        projectSkillsDirectory: ".novelfork/skills",
        loadingMode,
        ...(shouldIncludeBody ? {} : { onDemandHint: ON_DEMAND_SKILL_LOAD_HINT }),
        skills: selectedSkills.map((skill) => listItem(skill, skill.mode === "always" || activeSlugs.has(skill.slug))),
        migration: active.migration,
        diagnostics: active.diagnostics,
      },
    };
  } catch (error) {
    return fail(
      "writing-skills-read-failed",
      `Writing Skills 加载失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function handleWritingSkillsWrite(
  input: WritingSkillsWriteInput,
  options: TrustedWritingSkillOptions,
): Promise<HandlerResult> {
  try {
    const bookId = normalizeBookId(input.bookId);
    const skills = await loadWritingSkills(options.home);
    const synced = await syncProjectWritingSkills(options.bookRoot, skills, {
      addSkillIds: normalizeIds(input.addSkillIds),
      removeSkillIds: normalizeIds(input.removeSkillIds),
      refreshSkillIds: normalizeIds(input.refreshSkillIds),
    }, { home: options.home });

    return {
      ok: true,
      summary: synced.createdSlugs.length > 0 || synced.refreshedSlugs.length > 0
        ? `已更新当前项目 .novelfork/skills，当前发现 ${synced.projectSkillSlugs.length} 个项目 Writing Skills。`
        : synced.removedSlugs.length > 0
          ? `已从当前项目 .novelfork/skills 移除 ${synced.removedSlugs.length} 个 Writing Skills。`
          : `当前项目 .novelfork/skills 中发现 ${synced.projectSkillSlugs.length} 个 Writing Skills。`,
      data: {
        bookId,
        projectSkillSlugs: synced.projectSkillSlugs,
        projectSkillsDirectory: ".novelfork/skills",
        invalidIds: synced.invalidIds,
        createdSlugs: synced.createdSlugs,
        removedSlugs: synced.removedSlugs,
        refreshedSlugs: synced.refreshedSlugs,
        migratedSlugs: synced.migratedSlugs,
      },
    };
  } catch (error) {
    return fail(
      "writing-skills-write-failed",
      `Writing Skills 设置失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** 保存当前作品目录中的 project-only Skill（可创建或更新），不写入作者全局目录。 */
export async function handleProjectWritingSkillUpdate(
  input: ProjectWritingSkillUpdateInput,
  options: TrustedWritingSkillOptions,
): Promise<HandlerResult> {
  try {
    const bookId = normalizeBookId(input.bookId);
    const slug = input.slug.trim();
    if (!slug || !input.content.trim()) {
      return fail("invalid-input", "slug 与 content 不能为空。");
    }
    const skill = await writeProjectWritingSkillRaw(options.bookRoot, slug, input.content);
    return {
      ok: true,
      summary: `已保存当前作品 Writing Skill：${skill.name}。`,
      data: {
        bookId,
        projectSkillsDirectory: ".novelfork/skills",
        skill: { ...toListItem(skill, true), body: skill.body, content: input.content },
      },
    };
  } catch (error) {
    return fail(
      "project-writing-skill-update-failed",
      `当前作品 Writing Skill 保存失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** 删除当前作品目录中的 project-only Skill，不触碰全局 catalog/作者副本。 */
export async function handleProjectWritingSkillDelete(
  input: ProjectWritingSkillDeleteInput,
  options: TrustedWritingSkillOptions,
): Promise<HandlerResult> {
  try {
    const bookId = normalizeBookId(input.bookId);
    const slug = input.slug.trim();
    if (!slug) return fail("invalid-input", "slug 不能为空。");
    const removed = await removeProjectWritingSkill(options.bookRoot, slug);
    if (!removed) return fail("project-writing-skill-not-found", `当前作品中不存在 Writing Skill「${slug}」。`);
    return {
      ok: true,
      summary: `已从当前作品移除 Writing Skill：${slug}。`,
      data: {
        bookId,
        slug,
        projectSkillsDirectory: ".novelfork/skills",
      },
    };
  } catch (error) {
    return fail(
      "project-writing-skill-delete-failed",
      `当前作品 Writing Skill 删除失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * 按本书已落库的建书答案推荐 Writing Skills。
 *
 * 只读：答案取自 book.json（建书十一问由 applyGuidedSetup 写入），
 * 不修改项目 Skill 文件。添加或移除必须由作者确认后走
 * 产品路由 `PUT /api/books/:bookId/writing-skills`（写作台「技能文风」勾选即走它）。
 */
export async function handleWritingSkillsRecommend(
  input: WritingSkillsRecommendInput,
  options: TrustedWritingSkillOptions,
): Promise<HandlerResult> {
  try {
    const bookId = normalizeBookId(input.bookId);
    const [book, skills] = await Promise.all([
      readBookFile(bookId, options),
      loadWritingSkills(options.home),
    ]);

    const recommendation = recommendWritingSkills({
      genre: asText(book.genre),
      tone: asText((book as { tone?: unknown }).tone),
      platform: asText(book.platform),
      complexity: asText((book as { complexity?: unknown }).complexity),
      aiTasteLevel: asText((book as { aiTasteLevel?: unknown }).aiTasteLevel),
      writingPhilosophy: asText((book as { writingPhilosophy?: unknown }).writingPhilosophy),
    }, skills);

    const limit = typeof input.maxCount === "number" && Number.isInteger(input.maxCount) && input.maxCount > 0
      ? Math.min(input.maxCount, MAX_RECOMMENDED_WRITING_SKILLS)
      : MAX_RECOMMENDED_WRITING_SKILLS;
    const recommended = recommendation.recommended.slice(0, limit);

    // 已在项目目录中的不再重复建议，避免作者看到「推荐启用一个已经存在的文件」。
    const projectState = await resolveProjectWritingSkillState(options, skills);
    const projectSlugs = new Set(projectState.projectSkillSlugs);

    // 启用状态只能由作者在写作台勾选：叙述者的 skills.write 已随 S-9 下线，
    // 这里若仍写「用 skills.write 添加」会把模型指向一个并不存在的工具。
    const enableHint = "这只是建议，启用状态只能由作者在写作台「技能文风 › 写作技能」里勾选。";

    return {
      ok: true,
      summary: recommended.length > 0
        ? `按本书设定推荐 ${recommended.length} 个 Writing Skills${recommendation.matchedGenreCluster ? `（题材簇：${recommendation.matchedGenreCluster}）` : ""}。${enableHint}`
        : "没有匹配到值得推荐的 Writing Skills；可在写作台「技能文风 › 写作技能」里手动挑选。",
      data: {
        bookId,
        matchedGenreCluster: recommendation.matchedGenreCluster,
        consideredCount: recommendation.consideredCount,
        droppedByConflict: recommendation.droppedByConflict,
        projectSkillSlugs: projectState.projectSkillSlugs,
        recommended: recommended.map((item) => ({ ...item, alreadyEnabled: projectSlugs.has(item.slug) })),
      },
    };
  } catch (error) {
    return fail(
      "writing-skills-recommend-failed",
      `Writing Skills 推荐失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * 读取一书当前生效技能的「硬性约束摘要」。
 *
 * 与出口硬拦同源：摘要只由 `ParsedWritingSkill.checks` 生成，且规则文案走
 * `describeCheck`，与 `handleWritingSkillsCheckCompliance` 报出的 rule 完全一致。
 * 读取失败时返回空摘要而不是抛错：约束摘要是增强项，缺它不该让写章不可用，
 * 真正的把关在出口。
 */
export async function loadWritingSkillConstraintDigestForBook(
  bookId: string,
  options: TrustedWritingSkillOptions,
): Promise<WritingSkillConstraintDigest> {
  const active = await loadActiveWritingSkillsForBook(bookId, options);
  return buildWritingSkillConstraintDigest(active.skills);
}

export async function handleWritingSkillsCheckCompliance(
  input: WritingSkillsCheckComplianceInput,
  options: TrustedWritingSkillOptions,
): Promise<HandlerResult> {
  try {
    const content = input.content.trim();
    if (!content) return fail("invalid-input", "正文不能为空，无法执行写作技能合规检查。");
    const active = await loadActiveWritingSkillsForBook(input.bookId, options);
    const violations: WritingSkillComplianceViolation[] = [];
    const loadedNames = new Set((input.loadedSkills ?? []).map((evidence) => evidence.name.trim()));
    // 依赖名必须是技能库中真实存在的技能（过滤路径/模板名噪音）。
    const knownSkillNames = new Set(active.skills.map((skill) => skill.name));
    for (const skill of active.skills) {
      // 只校验作用于正文的 checks；target=card 的设定卡检查不参与章节出口，
      // 否则 required-terms 会把人设字段当成正文必现词。
      const checks = (skill.checks ?? []).filter(isProseCheck);
      for (const [index, check] of checks.entries()) {
        const violation = evaluateCheck(content, check);
        if (!violation) continue;
        const rule = describeCheck(check);
        violations.push({
          skillId: skill.id,
          skillName: skill.name,
          checkId: checkId(check, index),
          rule,
          violation,
          severity: checkSeverity(check),
          explanation: check.message?.trim()
            || `写作技能「${skill.name}」声明了检查「${rule}」；当前正文不满足它，请按该技能的方法调整或关闭这条技能。`,
        });
      }

      // 依赖加载完整性：作者显式启用的技能（mode != always）要求本体 + 直接引用的
      // 通用依赖已在当前会话加载；always 技能自动生效，不要求会话加载证据。
      // 缺失按 warning 上报（不阻断保存）。
      if (skill.mode !== "always" && input.loadedSkills !== undefined) {
        const rawDependencies = extractGeneralSkillReferences(skill.body ?? "");
        const dependencies = [...new Set(rawDependencies)]
          .filter((name) => name !== skill.name && knownSkillNames.has(name));
        const requiredNames = [skill.name, ...dependencies];
        const missing = requiredNames.filter((name) => !loadedNames.has(name));
        if (missing.length > 0) {
          violations.push({
            skillId: skill.id,
            skillName: skill.name,
            checkId: "dependency-loaded",
            rule: "技能依赖已加载",
            violation: `当前会话未加载该技能及其依赖：${missing.join("、")}。`,
            severity: "warning",
            explanation: `「${skill.name}」要求连同依赖一起加载才能生效；请先读取 ${missing.join("、")} 再重写或重跑检查。`,
          });
        }
      }
    }
    const errorCount = violations.filter((violation) => violation.severity === "error").length;
    return {
      ok: true,
      summary: errorCount > 0
        ? `写作技能检出 ${violations.length} 条问题，其中 ${errorCount} 条为硬性违规。`
        : violations.length > 0
          ? `写作技能检出 ${violations.length} 条提醒。`
          : "已通过当前启用写作技能的声明式检查。",
      data: {
        bookId: normalizeBookId(input.bookId),
        ...(input.chapterNumber ? { chapterNumber: input.chapterNumber } : {}),
        violations,
        checkedSkillIds: active.skills.map((skill) => skill.id),
        migration: active.migration,
      },
    };
  } catch (error) {
    return fail(
      "writing-skills-check-failed",
      `写作技能合规检查失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function normalizeSlug(value: string): string {
  return value.trim().toLowerCase()
    .replace(/[^a-z0-9-_]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 96);
}

function contentHash(value: string): string {
  return createHash("sha256").update(value.replace(/\r\n/g, "\n").trim()).digest("hex");
}

function skillKindFromLegacyCategory(category: string): string {
  switch (category) {
    case "beat": return "pacing";
    case "tone":
    case "anti-ai":
    case "literary": return "prose";
    case "logic-risk": return "revision";
    case "genre":
    case "bundle": return "plot";
    default: return "workflow";
  }
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function legacyBundleBody(bundle: Record<string, unknown>): string | null {
  const prompt = asText(bundle.promptInjection) || asText(bundle.prompt);
  if (prompt) return prompt;
  if (bundle.type !== "beat-template" || !Array.isArray(bundle.beats)) return null;
  const beats = bundle.beats.map((beat, index) => {
    if (!beat || typeof beat !== "object" || Array.isArray(beat)) return null;
    const item = beat as Record<string, unknown>;
    const name = asText(item.name) || `节拍 ${index + 1}`;
    const purpose = asText(item.purpose);
    const tone = asText(item.emotionalTone);
    const ratio = typeof item.wordRatio === "number" ? `（篇幅占比 ${item.wordRatio}）` : "";
    const tip = asText(item.networkNovelTip);
    return `- ${index + 1}. ${name}${ratio}${purpose ? `：${purpose}` : ""}${tone ? `；情绪：${tone}` : ""}${tip ? `；提示：${tip}` : ""}`;
  }).filter((item): item is string => Boolean(item));
  return beats.length > 0 ? `## 章节节拍\n\n${beats.join("\n")}` : null;
}

function legacyTemplateToSkillContent(row: LegacyUserTemplateRow): { readonly slug: string; readonly content: string } | null {
  let bundle: unknown;
  try {
    bundle = JSON.parse(row.bundleJson);
  } catch {
    return null;
  }
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) return null;
  const record = bundle as Record<string, unknown>;
  const body = legacyBundleBody(record);
  if (!body) return null;
  const name = row.name.trim() || asText(record.name) || row.id;
  const description = row.description?.trim() || asText(record.description) || `从旧 user_template 导入：${name}`;
  const tags = [row.genre?.trim(), asText(record.category), "legacy-import"].filter(Boolean);
  const mode = record.mode === "always" || record.mode === "auto" ? record.mode : "manual";
  const kind = skillKindFromLegacyCategory(asText(record.category));
  const slug = normalizeSlug(`legacy-${row.id}`) || `legacy-${contentHash(row.id).slice(0, 16)}`;
  return {
    slug,
    content: [
      "---",
      `id: ${yamlString(row.id)}`,
      `name: ${yamlString(name)}`,
      `description: ${yamlString(description)}`,
      `kind: ${kind}`,
      `mode: ${mode}`,
      tags.length > 0 ? `tags: ${JSON.stringify(tags)}` : "",
      "legacyUserTemplate: true",
      "---",
      "",
      body.trim(),
      "",
    ].filter((line) => line !== "").join("\n"),
  };
}

async function authorSkillRaw(slug: string, home?: string): Promise<string | null> {
  try {
    return await readFile(join(authorWritingSkillsDir(home), slug, "SKILL.md"), "utf8");
  } catch {
    return null;
  }
}

function userTemplateTablePresent(storage: StorageDatabase): boolean {
  return Boolean(storage.sqlite
    .prepare<{ readonly name: string }>("SELECT name FROM sqlite_master WHERE type = ? AND name = ?")
    .get("table", "user_template"));
}

function listLegacyUserTemplates(storage: StorageDatabase): readonly LegacyUserTemplateRow[] {
  return storage.sqlite.prepare<LegacyUserTemplateRow>(`
    SELECT
      "id",
      "name",
      "genre",
      "description",
      "bundle_json" AS "bundleJson"
    FROM "user_template"
    WHERE "deleted_at" IS NULL
    ORDER BY "created_at" ASC
  `).all();
}

/**
 * 一次性只读迁移边界：仅显式调用时探测旧表，转换为作者 SKILL.md 后即回到文件源。
 * 不写旧表、不依赖 Repo，也不让日常 loader 读取 SQLite。
 */
export async function handleWritingSkillsImportLegacy(
  _input: WritingSkillsImportLegacyInput,
  options: TrustedWritingSkillOptions,
): Promise<HandlerResult> {
  if (!options.storage) {
    return fail("storage-unavailable", "当前运行环境没有可用的受控存储，无法检查 legacy user_template；没有修改任何文件。");
  }
  try {
    if (!userTemplateTablePresent(options.storage)) {
      const report: LegacyWritingSkillsImportReport = {
        tablePresent: false,
        created: [],
        skipped: [],
        conflicts: [],
        invalid: [],
      };
      return { ok: true, summary: "未发现 legacy user_template 表，无需导入。", data: report };
    }

    const report: {
      tablePresent: true;
      created: string[];
      skipped: string[];
      conflicts: { id: string; explanation: string }[];
      invalid: { id: string; explanation: string }[];
    } = { tablePresent: true, created: [], skipped: [], conflicts: [], invalid: [] };
    for (const row of listLegacyUserTemplates(options.storage)) {
      const generated = legacyTemplateToSkillContent(row);
      if (!generated) {
        report.invalid.push({ id: row.id, explanation: "bundle_json 不是可转换的旧 Preset/Beat bundle，未写入作者目录。" });
        continue;
      }
      const parsed = parseWritingSkill(generated.content, generated.slug, "user");
      if (!parsed) {
        report.invalid.push({ id: row.id, explanation: "转换后的 SKILL.md 无法通过解析，未写入作者目录。" });
        continue;
      }
      const existing = await authorSkillRaw(generated.slug, options.home);
      if (existing) {
        const existingParsed = parseWritingSkill(existing, generated.slug, "user");
        if (existingParsed?.id === row.id && contentHash(existing) === contentHash(generated.content)) {
          report.skipped.push(row.id);
        } else {
          report.conflicts.push({
            id: row.id,
            explanation: `作者目录已有 ${generated.slug}/SKILL.md，内容或 ID 不同；迁移不会覆盖它。`,
          });
        }
        continue;
      }
      await writeAuthorWritingSkill(generated.slug, generated.content, options.home);
      report.created.push(row.id);
    }
    return {
      ok: true,
      summary: `legacy user_template 导入完成：新建 ${report.created.length} 个，跳过 ${report.skipped.length} 个，冲突 ${report.conflicts.length} 个，无效 ${report.invalid.length} 个。`,
      data: report,
    };
  } catch (error) {
    return fail(
      "writing-skills-import-legacy-failed",
      `legacy user_template 导入失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
