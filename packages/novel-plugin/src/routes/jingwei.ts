import { isDeepStrictEqual } from "node:util";
import { Hono, type Context } from "hono";
import { ApiError, getStorageDatabase, isSafeBookId, resolveGlobalConfigDir, type StorageDatabase } from "@vivy1024/novelfork-core";
import { handleJingweiWrite } from "../handlers/jingwei-write-handler.js";
import { bookCreationVolumeContent, selectVolumeOutlineEntry } from "../handlers/outline-volume.js";
import { recordSavedBookCreationEdits, type SavedBookCreationEdit } from "../engine/book-creation/state.js";
import { normalizeCategory } from "../engine/jingwei/unified-categories.js";
import {
  entryNotInBookError,
  sectionNotInBookError,
  type JingweiReferenceErrorCode,
  type JingweiReferenceExplanation,
} from "../engine/jingwei/repositories/entry-repo.js";
import type {
  JingweiEntryLifecycle,
  JingweiEntryStatus,
  JingweiFieldDefinition,
  JingweiLayer,
  JingweiTemplateSelection,
  JingweiVisibilityRule,
  StoryJingweiEntryRecord,
} from "../engine/jingwei/types.js";

/** Extended entry fields from 0012_jingwei_overhaul migration */
interface EntryWithOverhaulFields {
  category?: string;
  parentId?: string | null;
  fieldsJson?: string;
  sortOrder?: number;
  lifecycle?: string;
}

export interface CreateJingweiRouterOptions {
  storage?: StorageDatabase;
  /**
   * 服务端可信的书根解析（产品层传入，外部绑定的书也能找到）。
   * 不传时回退到受控目录 `<projectRoot>/books/<bookId>`，仅兼容旧本地书与单元测试。
   */
  readonly resolveBookRoot?: (bookId: string) => string;
  /** 正文和角色卡均已更新；通知宿主刷新真正改动的章节。 */
  readonly onCharacterRename?: (bookId: string, changes: readonly {
    readonly chapterNumber: number;
    readonly path: string;
    readonly kind: "modified";
    readonly wordCount: number;
  }[]) => void;
}

type EngineModule = typeof import("../engine/index.js");

async function loadEngine(): Promise<EngineModule> {
  return import("../engine/index.js");
}

/** story/ 下不作为普通设定导入的控制文件（见 import-from-files）。 */
const LAYER_CONTROL_FILES: ReadonlySet<string> = new Set(["author_intent.md", "current_focus.md", "book_rules.md"]);

async function resolveStorage(options: CreateJingweiRouterOptions): Promise<StorageDatabase> {
  if (options.storage) return options.storage;
  return getStorageDatabase();
}

async function ensureBook(storage: StorageDatabase, bookId: string): Promise<void> {
  const { createBookRepository } = await loadEngine();
  const book = await createBookRepository(storage).getById(bookId);
  if (!book) {
    throw new ApiError(404, "BOOK_NOT_FOUND", `Book not found: ${bookId}`);
  }
}

// T-12: 关联、依赖、推进的目标条目必须属于本书。不属于时统一返回 404，不区分"不存在"与"属于其他书"，
// 避免借状态码探测其他书的条目是否存在。文案与三段式解释由引擎层的 JingweiReferenceError 统一给出。
function getBookEntryCategory(storage: StorageDatabase, bookId: string, entryId: string): string | undefined {
  return storage.sqlite.prepare<{ category: string }>(`
    SELECT category FROM story_jingwei_entry WHERE id = ? AND book_id = ? AND deleted_at IS NULL
  `).get(entryId, bookId)?.category;
}

function ensureEntryInBook(storage: StorageDatabase, bookId: string, entryId: string): string {
  const category = getBookEntryCategory(storage, bookId, entryId);
  if (category === undefined) throw entryNotInBookError(entryId);
  return category;
}

interface JingweiRelationIdentity {
  sourceEntryId: string;
  targetEntryId: string;
  relationType: string;
  label: string | null;
}

function findIdenticalRelation(storage: StorageDatabase, bookId: string, relation: JingweiRelationIdentity) {
  return storage.sqlite.prepare<{ id: string; label: string | null; metadataJson: string; createdAt: number }>(`
    SELECT id, label, metadata_json AS metadataJson, created_at AS createdAt
    FROM jingwei_relations WHERE book_id = ? AND source_entry_id = ? AND target_entry_id = ?
      AND relation_type = ? AND COALESCE(TRIM(label), '') = ?
    ORDER BY created_at, id LIMIT 1
  `).get(bookId, relation.sourceEntryId, relation.targetEntryId, relation.relationType, relation.label?.trim() ?? "");
}

function isCharacterRelation(sourceCategory: string | undefined, targetCategory: string | undefined): boolean {
  return [sourceCategory, targetCategory].every((value) => normalizeCategory(value ?? "").category === "characters");
}

/**
 * T-12：引擎层的跨书引用错误（分区/父条目/目标条目越界、父子成环）按 code 映射 HTTP 状态，
 * 并原样带出三段式 explanation。按 code 而非 instanceof 识别：引擎经动态 import 加载，不依赖模块同一性。
 */
const REFERENCE_ERROR_STATUS: Readonly<Record<JingweiReferenceErrorCode, 400 | 404>> = {
  JINGWEI_ENTRY_NOT_FOUND: 404,
  JINGWEI_SECTION_NOT_IN_BOOK: 404,
  JINGWEI_PARENT_NOT_IN_BOOK: 404,
  JINGWEI_PARENT_CYCLE: 400,
};

function referenceErrorResponse(error: unknown): {
  status: 400 | 404;
  body: { error: { code: string; message: string }; explanation: JingweiReferenceExplanation };
} | null {
  if (!(error instanceof Error)) return null;
  const { code, explanation } = error as { code?: unknown; explanation?: unknown };
  if (typeof code !== "string" || !Object.prototype.hasOwnProperty.call(REFERENCE_ERROR_STATUS, code)) return null;
  if (!explanation || typeof explanation !== "object") return null;
  return {
    status: REFERENCE_ERROR_STATUS[code as JingweiReferenceErrorCode],
    body: { error: { code, message: error.message }, explanation: explanation as JingweiReferenceExplanation },
  };
}

async function readJson(c: Context): Promise<Record<string, unknown>> {
  try {
    const body = await c.req.json<unknown>();
    return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function requireText(value: unknown, code: string, message: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ApiError(400, code, message);
  }
  return value.trim();
}

function optionalText(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function optionalNullableText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function optionalBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function optionalNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function optionalNullableNumber(value: unknown, fallback: number | null = null): number | null {
  if (value === null) return null;
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function parseStringArrayJson(value: unknown): string[] {
  if (Array.isArray(value)) return stringArray(value);
  if (typeof value !== "string") return [];
  try {
    return stringArray(JSON.parse(value));
  } catch {
    return [];
  }
}

function numberArray(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((item): item is number => typeof item === "number" && Number.isFinite(item)) : [];
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function parseObjectJson(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    return objectRecord(JSON.parse(value));
  } catch {
    return {};
  }
}

/**
 * 规范化请求体中的条目 fields。
 * merge=true 表示调用方只想改部分键（fieldsPatch / 紧凑的 customFields 局部更新），
 * 落库时必须就地合并现值；merge=false 表示调用方给的是完整字段集，整体替换。
 */
function normalizeEntryFields(body: Record<string, unknown>): { value: Record<string, unknown>; merge: boolean } | undefined {
  if (Object.prototype.hasOwnProperty.call(body, "fields")) return { value: objectRecord(body.fields), merge: false };
  if (Object.prototype.hasOwnProperty.call(body, "fieldsJson")) {
    if (typeof body.fieldsJson === "string") return { value: parseObjectJson(body.fieldsJson), merge: false };
    return { value: objectRecord(body.fieldsJson), merge: false };
  }
  if (Object.prototype.hasOwnProperty.call(body, "fieldsPatch")) return { value: objectRecord(body.fieldsPatch), merge: true };
  if (Object.prototype.hasOwnProperty.call(body, "customFields")) return { value: objectRecord(body.customFields), merge: true };
  return undefined;
}

function normalizeEntryLayer(value: unknown): JingweiLayer | undefined {
  return value === "canon" || value === "dynamic" || value === "reference" ? value : undefined;
}

function normalizeEntryStatus(value: unknown): JingweiEntryStatus | undefined {
  return value === "draft" || value === "confirmed" || value === "needs-review" ? value : undefined;
}

function normalizeEntryLifecycle(value: unknown): JingweiEntryLifecycle | undefined {
  return value === "active" || value === "archived" || value === "inactive" || value === "retired" ? value : undefined;
}

const ENTRY_BOOK_CREATION_STEPS = ["story-core", "protagonist", "relationship-web"] as const;

function entryBookCreationStep(entry: StoryJingweiEntryRecord | null): typeof ENTRY_BOOK_CREATION_STEPS[number] | undefined {
  if (!entry) return undefined;
  switch (normalizeCategory(entry.category).category) {
    case "premise": return "story-core";
    case "relationships": return "relationship-web";
    case "characters": {
      const role = optionalText(entry.fields.roleType).trim().toLowerCase();
      // 角色定位是自由文本，只匹配明确身份；不从正文、标签或「主角的同事」推断。
      if (["主角", "男主", "女主", "男主角", "女主角", "第一主角", "第二主角", "protagonist"].includes(role)) return "protagonist";
    }
  }
  return undefined;
}

/** 只比较作者可编辑的条目内容；例如可见性、确认状态和排序不能触发重新核对。 */
function entryCreationContent(entry: StoryJingweiEntryRecord | null) {
  if (!entry) return null;
  const { category: _category, layer: _layer, status: _status, ...fields } = entry.fields;
  const text = (value: string | null | undefined) => value?.replace(/\r\n/g, "\n").trim() ?? "";
  return { title: text(entry.title), content: text(entry.contentMd), summary: text(entry.summaryMd), fields };
}

function entryBookCreationEdits(before: StoryJingweiEntryRecord | null, after: StoryJingweiEntryRecord | null): SavedBookCreationEdit[] {
  const beforeStep = entryBookCreationStep(before);
  const afterStep = entryBookCreationStep(after);
  if ((!beforeStep && !afterStep) || isDeepStrictEqual(entryCreationContent(before), entryCreationContent(after))) return [];
  const note = `已${!before ? "新增" : !after ? "删除" : "更新"}经纬条目「${(after ?? before)?.title}」`;
  return ENTRY_BOOK_CREATION_STEPS.filter((step) => step === beforeStep || step === afterStep).map((step) => ({ step, note }));
}

function entryVolumeContent(entry: StoryJingweiEntryRecord | null) {
  return entry && normalizeCategory(entry.category).category === "outline"
    ? bookCreationVolumeContent(entry.fields)
    : null;
}

function canonicalVolumeContent(storage: StorageDatabase, bookId: string) {
  return bookCreationVolumeContent(selectVolumeOutlineEntry(storage, bookId).entry?.fields);
}

function addCanonicalVolumeEdit(
  edits: SavedBookCreationEdit[],
  storage: StorageDatabase,
  bookId: string,
  beforeCanonical: ReturnType<typeof canonicalVolumeContent>,
  before: StoryJingweiEntryRecord | null,
  after: StoryJingweiEntryRecord | null,
): void {
  if (!isDeepStrictEqual(entryVolumeContent(before), entryVolumeContent(after))
    && !isDeepStrictEqual(beforeCanonical, canonicalVolumeContent(storage, bookId))) {
    edits.push({ step: "volume-beats", note: "已更新经纬中的权威卷纲结构或节拍" });
  }
}

function serializeEntry(entry: StoryJingweiEntryRecord) {
  return {
    ...entry,
    fields: entry.fields,
    fieldsJson: JSON.stringify(entry.fields),
    customFields: entry.customFields,
    updatedAt: entry.updatedAt.toISOString(),
    createdAt: entry.createdAt.toISOString(),
    deletedAt: entry.deletedAt?.toISOString() ?? null,
  };
}

/** 乐观并发版本号（T-24）：存在即必须是正整数；写错的版本号不能悄悄绕过并发校验，所以非法值直接 400。 */
function parseExpectedVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new ApiError(400, "JINGWEI_ENTRY_VERSION_INVALID", "expectedVersion 必须是正整数（读取条目时返回的 version）。");
  }
  return value;
}

function normalizeVisibilityType(value: unknown): JingweiVisibilityRule["type"] {
  return value === "global" || value === "nested" || value === "tracked" ? value : "tracked";
}

class VisibilityRuleValidationError extends Error {
  readonly code = "JINGWEI_VISIBILITY_RULE_INVALID";
  readonly explanation: { readonly what: string; readonly why: string; readonly next: string };

  constructor(message: string, explanation: { readonly what: string; readonly why: string; readonly next: string }) {
    super(message);
    this.name = "VisibilityRuleValidationError";
    this.explanation = explanation;
  }
}

function normalizeVisibilityRule(value: unknown, fallbackType: JingweiVisibilityRule["type"] = "tracked"): JingweiVisibilityRule {
  const raw = objectRecord(value);
  const type = raw.type === "global" || raw.type === "nested" || raw.type === "tracked" ? raw.type : fallbackType;
  const rule: JingweiVisibilityRule = { type };
  const rumored = typeof raw.rumoredFromChapter === "number" && Number.isFinite(raw.rumoredFromChapter)
    ? Math.trunc(raw.rumoredFromChapter)
    : undefined;
  const visibleAfter = typeof raw.visibleAfterChapter === "number" && Number.isFinite(raw.visibleAfterChapter)
    ? Math.trunc(raw.visibleAfterChapter)
    : undefined;
  const visibleUntil = typeof raw.visibleUntilChapter === "number" && Number.isFinite(raw.visibleUntilChapter)
    ? Math.trunc(raw.visibleUntilChapter)
    : undefined;
  if (rumored !== undefined) {
    if (rumored < 1) {
      throw new VisibilityRuleValidationError("传闻起始章必须是正整数。", {
        what: `提交的传闻起始章为 ${rumored}，不是有效的正整数章号。`,
        why: "章节号从第 1 章起计，无效章号会导致披露状态机无法判定传闻窗口。",
        next: "将传闻起始章改为 ≥ 1 的整数，或留空关闭传闻期。",
      });
    }
    rule.rumoredFromChapter = rumored;
  }
  if (visibleAfter !== undefined) rule.visibleAfterChapter = visibleAfter;
  if (visibleUntil !== undefined) rule.visibleUntilChapter = visibleUntil;
  if (rumored !== undefined && visibleAfter !== undefined && rumored >= visibleAfter) {
    throw new VisibilityRuleValidationError(
      `传闻起始章（第 ${rumored} 章）必须早于揭示起始章（第 ${visibleAfter} 章）。`,
      {
        what: `传闻起始章为第 ${rumored} 章，不小于揭示起始章（第 ${visibleAfter} 章）。`,
        why: "传闻期位于正式揭示之前；若传闻起始章大于或等于揭示起始章，传闻窗口不会生效。",
        next: `将传闻起始章调小到第 ${Math.max(1, visibleAfter - 1)} 章或更早，或将揭示起始章调后。`,
      },
    );
  }
  const keywords = stringArray(raw.keywords);
  if (keywords.length > 0) rule.keywords = keywords;
  const parentEntryIds = stringArray(raw.parentEntryIds);
  if (parentEntryIds.length > 0) rule.parentEntryIds = parentEntryIds;
  if (typeof raw.group === "string" && raw.group.trim()) rule.group = raw.group.trim();
  return rule;
}

function normalizeFieldsJson(value: unknown): JingweiFieldDefinition[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is JingweiFieldDefinition => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const field = item as Record<string, unknown>;
    return typeof field.id === "string"
      && typeof field.key === "string"
      && typeof field.label === "string"
      && typeof field.type === "string"
      && typeof field.required === "boolean";
  });
}

function normalizeTemplateSelection(body: Record<string, unknown>): JingweiTemplateSelection {
  switch (body.templateId) {
    case "blank":
    case "basic":
    case "enhanced":
      return { templateId: body.templateId };
    case "genre-recommended":
      return {
        templateId: "genre-recommended",
        ...(typeof body.genre === "string" ? { genre: body.genre } : {}),
        selectedSectionKeys: stringArray(body.selectedSectionKeys),
      };
    default:
      throw new ApiError(400, "JINGWEI_TEMPLATE_INVALID", "Invalid jingwei templateId.");
  }
}

function validateBookId(bookId: string): void {
  if (!isSafeBookId(bookId)) {
    throw new ApiError(400, "INVALID_BOOK_ID", `Invalid book ID: "${bookId}"`);
  }
}

function jsonError(error: Error) {
  if (error instanceof ApiError) {
    return { error: { code: error.code, message: error.message } };
  }
  return { error: { code: "INTERNAL_ERROR", message: "Unexpected server error." } };
}

export function createJingweiRouter(options: CreateJingweiRouterOptions = {}): Hono {
  const app = new Hono();
  const recordCreationEdits = (bookId: string, edits: readonly SavedBookCreationEdit[]) =>
    recordSavedBookCreationEdits(bookId, () => options.resolveBookRoot?.(bookId), edits);

  app.onError((error, c) => {
    if (error instanceof VisibilityRuleValidationError) {
      return c.json({ error: { code: error.code, message: error.message }, explanation: error.explanation }, 400);
    }
    if (error instanceof ApiError) {
      return c.json(jsonError(error), error.status as 400);
    }
    const reference = referenceErrorResponse(error);
    if (reference) return c.json(reference.body, reference.status);
    // 引擎层的乐观并发冲突（T-24）：按 code 识别而非 instanceof，不依赖动态 import 的模块同一性。
    if (error instanceof Error && (error as { code?: unknown }).code === "ENTRY_VERSION_CONFLICT") {
      return c.json(jsonError(new ApiError(409, "ENTRY_VERSION_CONFLICT", "条目已在别处更新，请重新载入后再保存。")), 409);
    }
    return c.json(jsonError(error instanceof Error ? error : new Error(String(error))), 500);
  });

  app.use("/api/books/:bookId/jingwei/*", async (c, next) => {
    validateBookId(c.req.param("bookId"));
    await next();
  });

  app.get("/api/books/:bookId/jingwei/sections", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    await ensureBook(storage, bookId);
    const { createStoryJingweiSectionRepository } = await loadEngine();
    const sections = await createStoryJingweiSectionRepository(storage).listByBook(bookId);
    return c.json({ sections });
  });

  app.post("/api/books/:bookId/jingwei/sections", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    await ensureBook(storage, bookId);
    const body = await readJson(c);
    const timestamp = new Date();
    const { createStoryJingweiSectionRepository } = await loadEngine();
    const repo = createStoryJingweiSectionRepository(storage);
    const section = await repo.create({
      id: typeof body.id === "string" ? body.id : crypto.randomUUID(),
      bookId,
      key: requireText(body.key, "JINGWEI_SECTION_KEY_REQUIRED", "Jingwei section key is required."),
      name: requireText(body.name, "JINGWEI_SECTION_NAME_REQUIRED", "Jingwei section name is required."),
      description: optionalText(body.description),
      icon: optionalNullableText(body.icon),
      order: optionalNumber(body.order, (await repo.listByBook(bookId)).length),
      enabled: optionalBoolean(body.enabled, true),
      showInSidebar: optionalBoolean(body.showInSidebar, true),
      participatesInAi: optionalBoolean(body.participatesInAi, true),
      defaultVisibility: normalizeVisibilityType(body.defaultVisibility),
      fieldsJson: normalizeFieldsJson(body.fieldsJson),
      builtinKind: optionalNullableText(body.builtinKind),
      sourceTemplate: optionalNullableText(body.sourceTemplate),
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    return c.json({ section }, 201);
  });

  app.put("/api/books/:bookId/jingwei/sections/:sectionId", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    await ensureBook(storage, bookId);
    const body = await readJson(c);
    const { createStoryJingweiSectionRepository } = await loadEngine();
    const section = await createStoryJingweiSectionRepository(storage).update(bookId, c.req.param("sectionId"), {
      ...(typeof body.key === "string" ? { key: body.key } : {}),
      ...(typeof body.name === "string" ? { name: body.name.trim() } : {}),
      ...(typeof body.description === "string" ? { description: body.description } : {}),
      ...(typeof body.icon === "string" || body.icon === null ? { icon: optionalNullableText(body.icon) } : {}),
      ...(typeof body.order === "number" ? { order: body.order } : {}),
      ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
      ...(typeof body.showInSidebar === "boolean" ? { showInSidebar: body.showInSidebar } : {}),
      ...(typeof body.participatesInAi === "boolean" ? { participatesInAi: body.participatesInAi } : {}),
      ...(body.defaultVisibility ? { defaultVisibility: normalizeVisibilityType(body.defaultVisibility) } : {}),
      ...(Array.isArray(body.fieldsJson) ? { fieldsJson: normalizeFieldsJson(body.fieldsJson) } : {}),
      ...(typeof body.builtinKind === "string" || body.builtinKind === null ? { builtinKind: optionalNullableText(body.builtinKind) } : {}),
      ...(typeof body.sourceTemplate === "string" || body.sourceTemplate === null ? { sourceTemplate: optionalNullableText(body.sourceTemplate) } : {}),
      updatedAt: new Date(),
    });
    if (!section) throw new ApiError(404, "JINGWEI_SECTION_NOT_FOUND", `Jingwei section not found: ${c.req.param("sectionId")}`);
    return c.json({ section });
  });

  app.delete("/api/books/:bookId/jingwei/sections/:sectionId", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    await ensureBook(storage, bookId);
    const { createStoryJingweiSectionRepository } = await loadEngine();
    const deleted = await createStoryJingweiSectionRepository(storage).softDelete(bookId, c.req.param("sectionId"));
    if (!deleted) throw new ApiError(404, "JINGWEI_SECTION_NOT_FOUND", `Jingwei section not found: ${c.req.param("sectionId")}`);
    return c.json({ ok: true, id: c.req.param("sectionId") });
  });

  app.get("/api/books/:bookId/jingwei/entries", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    await ensureBook(storage, bookId);
    const sectionId = c.req.query("sectionId");
    const category = c.req.query("category");
    const parentId = c.req.query("parentId");
    const { createStoryJingweiEntryRepository } = await loadEngine();
    let entries = await createStoryJingweiEntryRepository(storage).listByBook(bookId);

    if (sectionId) entries = entries.filter((entry) => entry.sectionId === sectionId);
    if (category) {
      const { LEGACY_CATEGORY_MAP } = await import("../engine/jingwei/unified-categories.js");
      const aliases = Object.entries(LEGACY_CATEGORY_MAP)
        .filter(([, value]) => value.category === category)
        .map(([key]) => key);
      const accepted = new Set([category, ...aliases]);
      entries = entries.filter((entry) => accepted.has(entry.category));
    }
    if (parentId !== undefined) {
      const targetParent = parentId === "" || parentId === "null" ? null : parentId;
      entries = entries.filter((entry) => entry.parentId === targetParent);
    }

    return c.json({ entries: entries.map(serializeEntry) });
  });

  app.post("/api/books/:bookId/jingwei/entries", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    await ensureBook(storage, bookId);
    const body = await readJson(c);
    const timestamp = new Date();
    const { createStoryJingweiEntryRepository, createStoryJingweiSectionRepository } = await loadEngine();
    const sectionRepo = createStoryJingweiSectionRepository(storage);
    const requestedCategory = typeof body.category === "string" && body.category.trim() ? body.category.trim() : undefined;
    let section = typeof body.sectionId === "string" ? await sectionRepo.getById(bookId, body.sectionId) : null;
    // T-12：显式给了 sectionId 却不在本书（不存在或属于别的书）时直接拒绝，
    // 不再悄悄退回按 category 建条目——那会让调用方以为写进了自己指定的分区。
    if (!section && typeof body.sectionId === "string" && body.sectionId.trim()) {
      throw sectionNotInBookError(body.sectionId);
    }

    if (!section && requestedCategory) {
      section = (await sectionRepo.listByBook(bookId)).find((candidate) => candidate.key === requestedCategory) ?? null;
      if (!section) {
        const { CATEGORY_META } = await import("../engine/jingwei/unified-categories.js");
        const meta = CATEGORY_META.find((candidate) => candidate.id === requestedCategory);
        section = await sectionRepo.create({
          id: crypto.randomUUID(),
          bookId,
          key: requestedCategory,
          name: meta?.name ?? requestedCategory,
          description: meta?.recommendedWhen ?? "",
          icon: meta?.icon ?? null,
          order: (await sectionRepo.listByBook(bookId)).length,
          enabled: true,
          showInSidebar: true,
          participatesInAi: true,
          defaultVisibility: "tracked",
          fieldsJson: [],
          builtinKind: meta ? requestedCategory : null,
          sourceTemplate: "manual",
          createdAt: timestamp,
          updatedAt: timestamp,
        });
      }
    }
    if (!section) throw new ApiError(400, "JINGWEI_SECTION_ID_REQUIRED", "Jingwei sectionId or category is required.");

    const fields = normalizeEntryFields(body)?.value ?? {};
    const category = requestedCategory
      ?? (typeof fields.category === "string" && fields.category.trim() ? fields.category.trim() : undefined)
      ?? section.key;
    const visibilityInput = body.visibilityRule
      ?? (typeof body.visibilityRuleJson === "string" ? parseObjectJson(body.visibilityRuleJson) : body.visibilityRuleJson);
    const aliases = Array.isArray(body.aliases) ? stringArray(body.aliases) : parseStringArrayJson(body.aliasesJson);
    const beforeCanonical = normalizeCategory(category).category === "outline" ? canonicalVolumeContent(storage, bookId) : null;
    const entry = await createStoryJingweiEntryRepository(storage).create({
      id: typeof body.id === "string" ? body.id : crypto.randomUUID(),
      bookId,
      sectionId: section.id,
      title: requireText(body.title, "JINGWEI_ENTRY_TITLE_REQUIRED", "Jingwei entry title is required."),
      contentMd: optionalText(body.contentMd),
      summaryMd: optionalNullableText(body.summaryMd),
      category,
      fields,
      parentId: optionalNullableText(body.parentId),
      sortOrder: optionalNumber(body.sortOrder, 0),
      lifecycle: normalizeEntryLifecycle(body.lifecycle) ?? "active",
      status: normalizeEntryStatus(body.status) ?? "confirmed",
      version: optionalNumber(body.version, 1),
      tags: stringArray(body.tags),
      aliases,
      customFields: fields,
      relatedChapterNumbers: numberArray(body.relatedChapterNumbers),
      relatedEntryIds: stringArray(body.relatedEntryIds),
      visibilityRule: normalizeVisibilityRule(visibilityInput, section.defaultVisibility),
      participatesInAi: optionalBoolean(body.participatesInAi, true),
      tokenBudget: optionalNullableNumber(body.tokenBudget),
      priorityTier: body.priorityTier === "core" || body.priorityTier === "relevant" || body.priorityTier === "reference" ? body.priorityTier : "auto",
      layer: normalizeEntryLayer(body.layer) ?? "dynamic",
      importance: optionalNumber(body.importance, 40),
      summaryL0: optionalNullableText(body.summaryL0),
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    const edits = entryBookCreationEdits(null, entry);
    addCanonicalVolumeEdit(edits, storage, bookId, beforeCanonical, null, entry);
    const bookCreationEdit = await recordCreationEdits(bookId, edits);
    return c.json({ entry: serializeEntry(entry), ...(bookCreationEdit ? { bookCreationEdit } : {}) }, 201);
  });

  app.get("/api/books/:bookId/jingwei/entries/:entryId", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    const entryId = c.req.param("entryId");
    await ensureBook(storage, bookId);
    const { createStoryJingweiEntryRepository } = await loadEngine();
    const entryRepo = createStoryJingweiEntryRepository(storage);
    const entry = await entryRepo.getById(bookId, entryId);
    if (!entry) throw new ApiError(404, "JINGWEI_ENTRY_NOT_FOUND", `Jingwei entry not found: ${entryId}`);
    return c.json({ entry: serializeEntry(entry) });
  });

  app.put("/api/books/:bookId/jingwei/entries/:entryId", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    await ensureBook(storage, bookId);
    const body = await readJson(c);
    const normalizedFields = normalizeEntryFields(body);
    const fields = normalizedFields?.value;
    const legacyCategory = fields && typeof fields.category === "string" ? fields.category.trim() : undefined;
    const legacyLayer = fields ? normalizeEntryLayer(fields.layer) : undefined;
    const legacyStatus = fields ? normalizeEntryStatus(fields.status) : undefined;
    const visibilityInput = body.visibilityRule
      ?? (typeof body.visibilityRuleJson === "string" ? parseObjectJson(body.visibilityRuleJson) : body.visibilityRuleJson);
    const { createStoryJingweiEntryRepository } = await loadEngine();
    const entryRepo = createStoryJingweiEntryRepository(storage);
    const before = await entryRepo.getById(bookId, c.req.param("entryId"));
    const requestedCategory = typeof body.category === "string" ? body.category.trim() : legacyCategory;
    const beforeCanonical = [before?.category, requestedCategory].some((category) => normalizeCategory(category ?? "").category === "outline")
      ? canonicalVolumeContent(storage, bookId) : null;
    const entry = await entryRepo.update(bookId, c.req.param("entryId"), {
      ...(typeof body.sectionId === "string" ? { sectionId: body.sectionId } : {}),
      ...(typeof body.title === "string" ? { title: body.title.trim() } : {}),
      ...(typeof body.contentMd === "string" ? { contentMd: body.contentMd } : {}),
      ...(typeof body.summaryMd === "string" || body.summaryMd === null ? { summaryMd: optionalNullableText(body.summaryMd) } : {}),
      ...(typeof body.category === "string" ? { category: body.category.trim() } : legacyCategory ? { category: legacyCategory } : {}),
      ...(normalizedFields
        ? (normalizedFields.merge
          ? { fieldsPatch: normalizedFields.value }
          : { fields: normalizedFields.value, customFields: normalizedFields.value })
        : {}),
      ...(body.parentId === null || typeof body.parentId === "string" ? { parentId: optionalNullableText(body.parentId) } : {}),
      ...(typeof body.sortOrder === "number" ? { sortOrder: body.sortOrder } : {}),
      ...(normalizeEntryLifecycle(body.lifecycle) ? { lifecycle: normalizeEntryLifecycle(body.lifecycle)! } : {}),
      ...(normalizeEntryStatus(body.status) ? { status: normalizeEntryStatus(body.status)! } : legacyStatus ? { status: legacyStatus } : {}),
      ...(normalizeEntryLayer(body.layer) ? { layer: normalizeEntryLayer(body.layer)! } : legacyLayer ? { layer: legacyLayer } : {}),
      ...(Array.isArray(body.tags) ? { tags: stringArray(body.tags) } : {}),
      ...(Array.isArray(body.aliases) ? { aliases: stringArray(body.aliases) } : Array.isArray(body.aliasesJson) ? { aliases: stringArray(body.aliasesJson) } : {}),
      ...(Array.isArray(body.relatedChapterNumbers) ? { relatedChapterNumbers: numberArray(body.relatedChapterNumbers) } : {}),
      ...(Array.isArray(body.relatedEntryIds) ? { relatedEntryIds: stringArray(body.relatedEntryIds) } : {}),
      ...(visibilityInput && typeof visibilityInput === "object" ? { visibilityRule: normalizeVisibilityRule(visibilityInput) } : {}),
      ...(typeof body.participatesInAi === "boolean" ? { participatesInAi: body.participatesInAi } : {}),
      ...(typeof body.tokenBudget === "number" || body.tokenBudget === null ? { tokenBudget: optionalNullableNumber(body.tokenBudget) } : {}),
      ...(body.priorityTier === "core" || body.priorityTier === "relevant" || body.priorityTier === "reference" || body.priorityTier === "auto" ? { priorityTier: body.priorityTier } : {}),
      ...(typeof body.importance === "number" ? { importance: body.importance } : {}),
      ...(typeof body.summaryL0 === "string" || body.summaryL0 === null ? { summaryL0: optionalNullableText(body.summaryL0) } : {}),
      source: "user",
      // B1：条目页/结果卡的作者保存是显式裁决；自动回写（如章节提拔后写目标章号）传 false，
      // 只改字段，不替作者清掉还没核对的机器冲突。
      resolveConflict: body.resolveConflict !== false,
      updatedAt: new Date(),
      ...(body.expectedVersion !== undefined ? { expectedVersion: parseExpectedVersion(body.expectedVersion) } : {}),
    });
    if (!entry) throw new ApiError(404, "JINGWEI_ENTRY_NOT_FOUND", `Jingwei entry not found: ${c.req.param("entryId")}`);
    const edits = entryBookCreationEdits(before, entry);
    addCanonicalVolumeEdit(edits, storage, bookId, beforeCanonical, before, entry);
    // 条目上的 pending 已在 update 中按 resolveConflict 复位；台账行只在这条写入确实是裁决时删。
    if (body.resolveConflict !== false) {
      const { resolveLedgerConflict } = await import("../engine/jingwei/ledger-conflict-store.js");
      resolveLedgerConflict(storage, bookId, c.req.param("entryId"));
    }
    // 人物条目确认（或撤回确认）后，实体字典变了：补挂历史出场与事件身份链并重建实体索引。
    const { entityDictionaryMembershipChanged, linkConfirmedEntityEntries } = await import("../engine/jingwei/entity-confirm-link.js");
    const entityLink = entityDictionaryMembershipChanged(before, entry) ? linkConfirmedEntityEntries(storage, bookId) : undefined;
    const bookCreationEdit = await recordCreationEdits(bookId, edits);
    return c.json({ entry: serializeEntry(entry), ...(entityLink ? { entityLink } : {}), ...(bookCreationEdit ? { bookCreationEdit } : {}) });
  });

  app.delete("/api/books/:bookId/jingwei/entries/:entryId", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    await ensureBook(storage, bookId);
    const { createStoryJingweiEntryRepository } = await loadEngine();
    const repo = createStoryJingweiEntryRepository(storage);
    const before = await repo.getById(bookId, c.req.param("entryId"));
    const beforeCanonical = entryVolumeContent(before) ? canonicalVolumeContent(storage, bookId) : null;
    const deleted = await repo.softDelete(bookId, c.req.param("entryId"));
    if (!deleted) throw new ApiError(404, "JINGWEI_ENTRY_NOT_FOUND", `Jingwei entry not found: ${c.req.param("entryId")}`);
    const edits = entryBookCreationEdits(before, null);
    addCanonicalVolumeEdit(edits, storage, bookId, beforeCanonical, before, null);
    const bookCreationEdit = await recordCreationEdits(bookId, edits);
    return c.json({ ok: true, id: c.req.param("entryId"), ...(bookCreationEdit ? { bookCreationEdit } : {}) });
  });

  app.post("/api/books/:bookId/jingwei/templates/apply", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    await ensureBook(storage, bookId);
    const body = await readJson(c);
    const selection = normalizeTemplateSelection(body);
    const { applyJingweiTemplate, createStoryJingweiSectionRepository } = await loadEngine();
    const repo = createStoryJingweiSectionRepository(storage);
    const existing = await repo.listByBook(bookId);
    const existingKeys = new Set(existing.map((section) => section.key));
    const timestamp = new Date();
    let createdCount = 0;
    for (const section of applyJingweiTemplate(selection).sections) {
      if (existingKeys.has(section.key)) continue;
      await repo.create({
        id: crypto.randomUUID(),
        bookId,
        key: section.key,
        name: section.name,
        description: section.description,
        icon: null,
        order: section.order,
        enabled: section.enabled,
        showInSidebar: section.showInSidebar,
        participatesInAi: section.participatesInAi,
        defaultVisibility: section.defaultVisibility,
        fieldsJson: section.fieldsJson,
        builtinKind: section.builtinKind ?? null,
        sourceTemplate: section.sourceTemplate ?? selection.templateId,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      existingKeys.add(section.key);
      createdCount += 1;
    }
    return c.json({ templateId: selection.templateId, sections: await repo.listByBook(bookId) }, createdCount > 0 ? 201 : 200);
  });

  app.post("/api/books/:bookId/jingwei/preview-context", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    await ensureBook(storage, bookId);
    const body = await readJson(c);
    const { buildJingweiContext } = await loadEngine();
    const tokenBudget = optionalNullableNumber(body.tokenBudget);
    const context = await buildJingweiContext({
      storage,
      bookId,
      currentChapter: optionalNumber(body.currentChapter, 1),
      sceneText: typeof body.sceneText === "string" ? body.sceneText : undefined,
      ...(tokenBudget === null ? {} : { tokenBudget }),
    });
    return c.json(context);
  });

  // --- Jingwei Overhaul: Move entry ---
  app.patch("/api/books/:bookId/jingwei/entries/:entryId/move", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    const entryId = c.req.param("entryId");
    await ensureBook(storage, bookId);
    const body = await readJson(c);
    const newParentId = body.parentId === null || body.parentId === "" ? null : optionalNullableText(body.parentId);
    const { createStoryJingweiEntryRepository } = await loadEngine();
    const entry = await createStoryJingweiEntryRepository(storage).update(bookId, entryId, {
      parentId: newParentId,
      source: "user",
      revisionReason: "move",
      updatedAt: new Date(),
    });
    if (!entry) throw new ApiError(404, "JINGWEI_ENTRY_NOT_FOUND", `Jingwei entry not found: ${entryId}`);
    return c.json({ ok: true, entry: serializeEntry(entry) });
  });

  // --- Jingwei Overhaul: Tree endpoint ---
  app.get("/api/books/:bookId/jingwei/tree", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    await ensureBook(storage, bookId);
    const category = c.req.query("category");
    const { createStoryJingweiEntryRepository } = await loadEngine();
    let entries = await createStoryJingweiEntryRepository(storage).listByBook(bookId);
    if (category) {
      const { LEGACY_CATEGORY_MAP } = await import("../engine/jingwei/unified-categories.js");
      const legacyAliases = Object.entries(LEGACY_CATEGORY_MAP)
        .filter(([, v]) => v.category === category)
        .map(([k]) => k);
      const allNames = new Set([category, ...legacyAliases]);
      entries = entries.filter((e) => allNames.has((e as EntryWithOverhaulFields).category ?? ""));
    }
    // Fetch overhaul fields for tree building
    const rows = storage.sqlite.prepare(`
      SELECT "id", "parent_id", "category", "sort_order"
      FROM "story_jingwei_entry"
      WHERE "book_id" = ? AND "deleted_at" IS NULL
    `).all(bookId) as Array<{ id: string; parent_id: string | null; category: string; sort_order: number }>;
    const overhaulMap = new Map(rows.map((r) => [r.id, r]));
    interface TreeNode {
      id: string;
      parentId: string | null;
      category: string;
      sortOrder: number;
      entry: unknown;
      children: TreeNode[];
    }
    const nodeMap = new Map<string, TreeNode>();
    for (const entry of entries) {
      const overhaul = overhaulMap.get(entry.id);
      nodeMap.set(entry.id, {
        id: entry.id,
        parentId: overhaul?.parent_id ?? null,
        category: overhaul?.category ?? "setting",
        sortOrder: overhaul?.sort_order ?? 0,
        entry,
        children: [],
      });
    }
    const roots: TreeNode[] = [];
    for (const node of nodeMap.values()) {
      if (node.parentId && nodeMap.has(node.parentId)) {
        nodeMap.get(node.parentId)!.children.push(node);
      } else {
        roots.push(node);
      }
    }
    roots.sort((a, b) => a.sortOrder - b.sortOrder);
    for (const node of nodeMap.values()) {
      node.children.sort((a, b) => a.sortOrder - b.sortOrder);
    }
    return c.json({ tree: roots });
  });

  // --- Jingwei Overhaul: Relations ---
  app.get("/api/books/:bookId/jingwei/relations", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    await ensureBook(storage, bookId);
    const entryId = c.req.query("entryId");
    let relations: unknown[];
    if (entryId) {
      relations = storage.sqlite.prepare(`
        SELECT * FROM "jingwei_relations"
        WHERE "book_id" = ? AND ("source_entry_id" = ? OR "target_entry_id" = ?)
      `).all(bookId, entryId, entryId);
    } else {
      relations = storage.sqlite.prepare(`
        SELECT * FROM "jingwei_relations"
        WHERE "book_id" = ?
      `).all(bookId);
    }
    return c.json({ relations });
  });

  app.post("/api/books/:bookId/jingwei/relations", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    await ensureBook(storage, bookId);
    const body = await readJson(c);
    const sourceEntryId = requireText(body.sourceEntryId, "JINGWEI_SOURCE_ENTRY_REQUIRED", "sourceEntryId is required.");
    const targetEntryId = requireText(body.targetEntryId, "JINGWEI_TARGET_ENTRY_REQUIRED", "targetEntryId is required.");
    const relationType = requireText(body.relationType, "JINGWEI_RELATION_TYPE_REQUIRED", "relationType is required.");
    const label = optionalNullableText(body.label);
    const sourceCategory = ensureEntryInBook(storage, bookId, sourceEntryId);
    const targetCategory = ensureEntryInBook(storage, bookId, targetEntryId);
    const relation = { bookId, sourceEntryId, targetEntryId, relationType, label };
    const duplicate = findIdenticalRelation(storage, bookId, relation);
    if (duplicate) return c.json({ relation: { ...relation, ...duplicate } });

    const id = crypto.randomUUID();
    const now = Date.now();
    storage.sqlite.prepare(`
      INSERT INTO "jingwei_relations" ("id", "book_id", "source_entry_id", "target_entry_id", "relation_type", "label", "metadata_json", "created_at")
      VALUES (?, ?, ?, ?, ?, ?, '{}', ?)
    `).run(id, bookId, sourceEntryId, targetEntryId, relationType, label, now);
    const bookCreationEdit = await recordCreationEdits(bookId, isCharacterRelation(sourceCategory, targetCategory)
      ? [{ step: "relationship-web", note: "已新增一条人物关系" }] : []);
    return c.json({ relation: { ...relation, id, metadataJson: "{}", createdAt: now }, ...(bookCreationEdit ? { bookCreationEdit } : {}) }, 201);
  });

  app.delete("/api/books/:bookId/jingwei/relations/:relationId", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    const relationId = c.req.param("relationId");
    await ensureBook(storage, bookId);
    const deleted = storage.sqlite.prepare<JingweiRelationIdentity>(`
      DELETE FROM "jingwei_relations" WHERE "id" = ? AND "book_id" = ?
      RETURNING source_entry_id AS sourceEntryId, target_entry_id AS targetEntryId, relation_type AS relationType, label
    `).get(relationId, bookId);
    if (!deleted) {
      throw new ApiError(404, "JINGWEI_RELATION_NOT_FOUND", `Relation not found: ${relationId}`);
    }
    const material = isCharacterRelation(
      getBookEntryCategory(storage, bookId, deleted.sourceEntryId),
      getBookEntryCategory(storage, bookId, deleted.targetEntryId),
    ) && !findIdenticalRelation(storage, bookId, deleted);
    const bookCreationEdit = await recordCreationEdits(bookId, material ? [{ step: "relationship-web", note: "已删除一条人物关系" }] : []);
    return c.json({ ok: true, id: relationId, ...(bookCreationEdit ? { bookCreationEdit } : {}) });
  });

  // --- 从 storyDir md 文件导入经纬条目 ---
  app.post("/api/books/:bookId/jingwei/import-from-files", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    await ensureBook(storage, bookId);

    const { createStoryJingweiSectionRepository, createStoryJingweiEntryRepository } = await loadEngine();
    const sectionRepo = createStoryJingweiSectionRepository(storage);
    const entryRepo = createStoryJingweiEntryRepository(storage);

    // 文件名 → category 映射
    const FILE_CATEGORY_MAP: Record<string, string> = {
      "story_bible.md": "worldview",
      "volume_outline.md": "outline",
      "character_matrix.md": "character",
      "current_state.md": "special",
      "setting_guide.md": "worldview",
      "pending_hooks.md": "foreshadowing",
      "emotional_arcs.md": "plot",
      "subplot_board.md": "plot",
      "style_guide.md": "special",
    };

    // category → section key 映射（确保 section 存在，key 必须匹配 category-schemas.ts 的 id）
    const CATEGORY_SECTION_MAP: Record<string, { key: string; name: string }> = {
      character: { key: "character", name: "角色管理" },
      event: { key: "event", name: "事件记录" },
      worldview: { key: "worldview", name: "世界观设定" },
      "power-system": { key: "power-system", name: "力量体系" },
      geography: { key: "geography", name: "地理地图" },
      faction: { key: "faction", name: "势力阵营" },
      item: { key: "item", name: "物品列表" },
      skill: { key: "skill", name: "功法体系" },
      currency: { key: "currency", name: "货币体系" },
      special: { key: "special", name: "特殊设定" },
      outline: { key: "outline", name: "大纲设定" },
      relationship: { key: "relationship", name: "人物关系" },
      foreshadowing: { key: "foreshadowing", name: "伏笔管理" },
      plot: { key: "plot", name: "情节脉络" },
      timeline: { key: "timeline", name: "时间线" },
      "chapter-summary": { key: "chapter-summary", name: "章节摘要" },
      // 不在 FILE_CATEGORY_MAP 里的 .md 落到这里；缺了它，story/ 下任何一个未映射文件都会让整个导入 500。
      custom: { key: "custom", name: "其他设定" },
    };

    // 读取 storyDir 下的 md 文件
    const { readdir, readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");

    // 书根走服务端可信绑定（外部目录的书也在这里）；未注入时才回退到受控目录。
    const bookRoot = options.resolveBookRoot
      ? options.resolveBookRoot(bookId)
      : join(process.env.NOVELFORK_PROJECT_ROOT || resolveGlobalConfigDir(), "books", bookId);
    const storyDir = join(bookRoot, "story");

    // story/ 不存在（新书、外部目录还没写过设定文件）等于没有可导入的文件；存在却读不出时照常报错。
    let allFiles: string[];
    try {
      allFiles = await readdir(storyDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
      return c.json({
        ok: true,
        imported: 0,
        updated: 0,
        skipped: 0,
        message: "这本书的目录里还没有 story/ 文件夹，没有可导入的设定文件。",
      });
    }
    const mdFiles = allFiles.filter((f) => f.endsWith(".md"));

    let imported = 0;
    let updated = 0;
    let skipped = 0;

    // 确保需要的 section 存在
    const existingSections = await sectionRepo.listByBook(bookId);
    const sectionKeyMap = new Map(existingSections.map((s) => [s.key, s.id]));

    async function ensureSection(category: string): Promise<string> {
      const mapping = CATEGORY_SECTION_MAP[category] ?? CATEGORY_SECTION_MAP.custom;
      if (sectionKeyMap.has(mapping.key)) return sectionKeyMap.get(mapping.key)!;
      const newSection = await sectionRepo.create({
        id: crypto.randomUUID(),
        bookId,
        key: mapping.key,
        name: mapping.name,
        description: "",
        icon: null,
        order: existingSections.length + sectionKeyMap.size,
        enabled: true,
        showInSidebar: true,
        participatesInAi: true,
        defaultVisibility: "global",
        fieldsJson: [],
        builtinKind: null,
        sourceTemplate: "import",
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      sectionKeyMap.set(mapping.key, newSection.id);
      return newSection.id;
    }

    // 获取已有条目用于去重
    const existingEntries = await entryRepo.listByBook(bookId);
    const existingTitleCategorySet = new Set(
      existingEntries.map((e) => {
        // 从 SQL 获取 category
        const row = storage.sqlite.prepare(
          `SELECT "category" FROM "story_jingwei_entry" WHERE "id" = ?`
        ).get(e.id) as { category: string } | undefined;
        return `${e.title}::${row?.category ?? "setting"}`;
      })
    );

    const timestamp = new Date();

    for (const fileName of mdFiles) {
      // 作者意图 / 当前聚焦 / 本书规则各有唯一来源（作者意图文件、创作罗盘、「写作规则」分类），
      // 不能再作为普通设定条目导入出第二份；旧文件里的聚焦与规则由下面的一次性迁移按规则并入。
      if (LAYER_CONTROL_FILES.has(fileName)) {
        skipped++;
        continue;
      }
      const content = await readFile(join(storyDir, fileName), "utf-8");
      // 跳过内容为空或只有标题的文件
      if (content.trim().length < 20) {
        skipped++;
        continue;
      }

      const category = FILE_CATEGORY_MAP[fileName] ?? "custom";
      const title = fileName.replace(/\.md$/, "").replace(/_/g, " ");
      const sectionId = await ensureSection(category);
      const dedupeKey = `${title}::${category}`;

      if (existingTitleCategorySet.has(dedupeKey)) {
        // 更新已有条目
        const existing = existingEntries.find((e) => {
          const row = storage.sqlite.prepare(
            `SELECT "category" FROM "story_jingwei_entry" WHERE "id" = ?`
          ).get(e.id) as { category: string } | undefined;
          return e.title === title && (row?.category ?? "setting") === category;
        });
        if (existing) {
          await entryRepo.update(bookId, existing.id, {
            contentMd: content,
            sourceRefs: [{ chapterNumber: 0, excerpt: content.slice(0, 240), path: `story/${fileName}`, fileName }],
            updatedAt: timestamp,
          });
          updated++;
        }
      } else {
        // 创建新条目
        const entryId = crypto.randomUUID();
          await entryRepo.create({
          id: entryId,
          bookId,
          sectionId,
          title,
          contentMd: content,
          category,
          fields: {},
          tags: [],
          aliases: [],
          sourceRefs: [{ chapterNumber: 0, excerpt: content.slice(0, 240), path: `story/${fileName}`, fileName }],
          customFields: {},
          relatedChapterNumbers: [],
          relatedEntryIds: [],
          visibilityRule: { type: "global" },
          participatesInAi: true,
          tokenBudget: null,
          createdAt: timestamp,
          updatedAt: timestamp,
        });
        imported++;
        existingTitleCategorySet.add(dedupeKey);
      }
    }

    return c.json({ ok: true, imported, updated, skipped });
  });

  // --- Jingwei Overhaul: Progressions ---
  app.get("/api/books/:bookId/jingwei/entries/:entryId/progressions", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    const entryId = c.req.param("entryId");
    await ensureBook(storage, bookId);
    const progressions = storage.sqlite.prepare(`
      SELECT * FROM "jingwei_progressions"
      WHERE "book_id" = ? AND "entry_id" = ?
      ORDER BY "chapter_number" DESC, "created_at" DESC
    `).all(bookId, entryId);
    return c.json({ progressions });
  });

  app.post("/api/books/:bookId/jingwei/entries/:entryId/progressions", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    const entryId = c.req.param("entryId");
    await ensureBook(storage, bookId);
    // T-12：路径里的 entryId 必须属于本书，否则会把推进记录挂到别的书的条目上。
    ensureEntryInBook(storage, bookId, entryId);
    const body = await readJson(c);
    const fieldKey = requireText(body.fieldKey, "PROGRESSION_FIELD_KEY_REQUIRED", "fieldKey is required.");
    const newValue = requireText(body.newValue, "PROGRESSION_NEW_VALUE_REQUIRED", "newValue is required.");
    const oldValue = optionalNullableText(body.oldValue);
    const chapterNumber = optionalNullableNumber(body.chapterNumber);
    const description = optionalNullableText(body.description);
    const id = crypto.randomUUID();
    const now = Date.now();
    storage.sqlite.prepare(`
      INSERT INTO "jingwei_progressions" ("id", "book_id", "entry_id", "field_key", "old_value", "new_value", "chapter_number", "description", "created_at")
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, bookId, entryId, fieldKey, oldValue, newValue, chapterNumber, description, now);
    return c.json({
      progression: { id, bookId, entryId, fieldKey, oldValue, newValue, chapterNumber, description, createdAt: now },
    }, 201);
  });

  // --- Jingwei v2: Search（作者视角，与 Agent 的 jingwei.read scope=search 同一实现） ---
  app.get("/api/books/:bookId/jingwei/search", async (c) => {
    const bookId = c.req.param("bookId");
    const q = c.req.query("q") ?? "";
    if (!q.trim()) return c.json({ results: [] });

    const storage = await resolveStorage(options);
    await ensureBook(storage, bookId);
    const { searchJingwei } = await import("../engine/jingwei/read-model/search-jingwei.js");
    const result = await searchJingwei({
      storage,
      bookId,
      query: q,
      limit: 50,
      // 作者视角：包含 draft / needs-review（Agent 侧默认排除），也不按章节披露遮挡未揭示设定
      includeUnconfirmed: true,
      authorView: true,
    });
    const results = result.items.map((item) => ({
      id: item.id,
      entryId: item.entryId,
      title: item.title,
      category: item.category,
      layer: item.layer,
      status: item.status,
      preview: (item.summaryMd || item.contentMd).slice(0, 200),
      score: item.score,
      matchReason: item.matchReason,
    }));
    return c.json({ results, totalAvailable: result.totalAvailable });
  });

  // --- Jingwei v2: Bulk operations ---
  // 不包事务：仓库层写入是 async 的，无法放进 better-sqlite3 的同步事务；中途失败时已改的条目留在新状态，
  // 返回的 affected 如实报告改动条数，作者可以对剩下的再提交一次（每条操作本身幂等）。
  const BULK_ENTRY_LIMIT = 500;
  app.post("/api/books/:bookId/jingwei/bulk", async (c) => {
    const bookId = c.req.param("bookId");
    const storage = await resolveStorage(options);
    await ensureBook(storage, bookId);
    // 请求体按真实形状核对：c.req.json<T>() 只是类型断言，坏 JSON 会 500，entryIds 也可能不是字符串数组。
    // 条数设上限：set-status 每条都要读写一次，最后还要整本重建实体索引，都在请求线程上同步做。
    const raw = await c.req.json<unknown>().catch(() => null);
    const record = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
    const action = typeof record?.action === "string" ? record.action : "";
    const target = typeof record?.target === "string" ? record.target : undefined;
    const rawIds = record?.entryIds;
    if (!Array.isArray(rawIds) || rawIds.some((id) => typeof id !== "string" || !id.trim() || id.length > 200)) {
      return c.json({ error: "entryIds must be an array of non-empty entry id strings" }, 400);
    }
    const entryIds = [...new Set(rawIds as string[])];
    if (entryIds.length === 0) return c.json({ error: "No entries specified" }, 400);
    if (entryIds.length > BULK_ENTRY_LIMIT) {
      return c.json({ error: `At most ${BULK_ENTRY_LIMIT} entries per bulk request (got ${entryIds.length})` }, 400);
    }

    const { createStoryJingweiEntryRepository } = await loadEngine();
    const repo = createStoryJingweiEntryRepository(storage);
    let affected = 0;

    switch (action) {
      case "move":
        if (!target) return c.json({ error: "target category required" }, 400);
        for (const entryId of entryIds) {
          if (await repo.update(bookId, entryId, { category: target, source: "user", revisionReason: "bulk-move", updatedAt: new Date() })) affected += 1;
        }
        break;
      case "delete":
        for (const entryId of entryIds) {
          if (await repo.softDelete(bookId, entryId, new Date())) affected += 1;
        }
        break;
      case "set-status": {
        const status = normalizeEntryStatus(target);
        if (!status) return c.json({ error: "valid target status required" }, 400);
        const { entityDictionaryMembershipChanged, linkConfirmedEntityEntries } = await import("../engine/jingwei/entity-confirm-link.js");
        let membershipChanged = false;
        for (const entryId of entryIds) {
          const before = await repo.getById(bookId, entryId);
          const updated = await repo.update(bookId, entryId, { status, source: "user", revisionReason: "bulk-status", updatedAt: new Date() });
          if (updated) affected += 1;
          if (entityDictionaryMembershipChanged(before, updated)) membershipChanged = true;
        }
        // 批量确认人物条目：整批改完后只重建一次实体索引。
        if (membershipChanged) return c.json({ ok: true, affected, entityLink: linkConfirmedEntityEntries(storage, bookId) });
        break;
      }
      default:
        return c.json({ error: `Unknown action: ${action}` }, 400);
    }
    return c.json({ ok: true, affected });
  });

  // --- Jingwei v2: Revision history ---
  app.get("/api/books/:bookId/jingwei/entries/:entryId/revisions", async (c) => {
    const bookId = c.req.param("bookId");
    const entryId = c.req.param("entryId");
    const storage = await resolveStorage(options);
    const { createStoryJingweiEntryRepository } = await loadEngine();
    const revisions = (await createStoryJingweiEntryRepository(storage).listRevisions(bookId, entryId))
      .slice(0, 20)
      .map((revision) => ({
        id: revision.id,
        content_md: revision.contentMd,
        category: revision.category,
        layer: revision.layer,
        snapshot: revision.snapshot,
        reason: revision.reason,
        changed_by: revision.changedBy,
        created_at: revision.createdAt.getTime(),
      }));
    return c.json({ revisions });
  });

  // --- Jingwei v2: Revert to revision ---
  app.post("/api/books/:bookId/jingwei/entries/:entryId/revert", async (c) => {
    const bookId = c.req.param("bookId");
    const entryId = c.req.param("entryId");
    const storage = await resolveStorage(options);
    const body = await c.req.json<{ revisionId: string; expectedVersion?: unknown; manualExpectedVersion?: unknown }>();
    if (typeof body?.revisionId !== "string" || !body.revisionId.trim()) {
      throw new ApiError(400, "JINGWEI_REVISION_INVALID", "恢复记录缺少修订编号，请重新打开修订历史。");
    }
    const { createStoryJingweiEntryRepository } = await loadEngine();
    const repo = createStoryJingweiEntryRepository(storage);
    const before = await repo.getById(bookId, entryId);
    const beforeCanonical = canonicalVolumeContent(storage, bookId);
    if (body.manualExpectedVersion !== undefined && body.expectedVersion !== undefined) {
      throw new ApiError(400, "JINGWEI_REVISION_INVALID", "手动恢复与一键撤销不能同时指定，请重新核对版本。");
    }
    const entry = await repo.revertToRevision(bookId, entryId, body.revisionId, {
      changedBy: "user",
      ...(body.expectedVersion !== undefined ? { expectedVersion: parseExpectedVersion(body.expectedVersion) } : {}),
      ...(body.manualExpectedVersion !== undefined ? { manualExpectedVersion: parseExpectedVersion(body.manualExpectedVersion) } : {}),
      reason: "revert",
      updatedAt: new Date(),
    });
    if (!entry) return c.json({ error: "Revision or entry not found" }, 404);
    const edits = entryBookCreationEdits(before, entry);
    addCanonicalVolumeEdit(edits, storage, bookId, beforeCanonical, before, entry);
    const bookCreationEdit = await recordCreationEdits(bookId, edits);
    return c.json({ ok: true, entry: serializeEntry(entry), ...(bookCreationEdit ? { bookCreationEdit } : {}) });
  });

  // --- Jingwei v2: Custom categories ---
  app.get("/api/books/:bookId/jingwei/categories", async (c) => {
    const bookId = c.req.param("bookId");
    const storage = await resolveStorage(options);

    const { CATEGORY_META } = await import("../engine/jingwei/unified-categories.js");
    const customCats = storage.sqlite.prepare(`SELECT id, name, description, icon, sort_order FROM jingwei_custom_category WHERE book_id = ? ORDER BY sort_order`).all(bookId) as Array<{ id: string; name: string; description?: string; icon?: string; sort_order?: number }>;

    const builtinCategories = CATEGORY_META.map((m: { id: string; name: string; icon: string }) => ({ id: m.id, name: m.name, icon: m.icon, builtin: true }));
    const customCategories = customCats.map((cat) => ({ id: cat.id, name: cat.name, icon: cat.icon ?? "📁", builtin: false, description: cat.description }));

    return c.json({ categories: [...builtinCategories, ...customCategories] });
  });

  app.post("/api/books/:bookId/jingwei/categories", async (c) => {
    const bookId = c.req.param("bookId");
    const storage = await resolveStorage(options);
    const body = await c.req.json<{ name: string; description?: string; icon?: string }>();

    const id = body.name.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9\u4e00-\u9fff-]/g, "");
    storage.sqlite.prepare(`INSERT OR IGNORE INTO jingwei_custom_category (id, book_id, name, description, icon, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id || crypto.randomUUID(), bookId, body.name, body.description ?? null, body.icon ?? "📁", 99, Date.now());
    return c.json({ ok: true, id });
  });

  // --- Jingwei v2: Injection preview ---
  app.get("/api/books/:bookId/jingwei/injection-preview", async (c) => {
    const bookId = c.req.param("bookId");
    const storage = await resolveStorage(options);
    const chapterNumber = Number(c.req.query("chapterNumber") ?? 1);

    const entries = storage.sqlite.prepare(`
      SELECT id, title, category, layer, priority_tier, importance,
        substr(content_md, 1, 100) as preview,
        length(content_md) as contentLength,
        visibility_rule_json
      FROM story_jingwei_entry
      WHERE book_id = ? AND deleted_at IS NULL AND participates_in_ai = 1
      ORDER BY
        CASE priority_tier WHEN 'core' THEN 0 WHEN 'relevant' THEN 1 WHEN 'reference' THEN 2 ELSE 3 END,
        importance DESC
    `).all(bookId) as Array<{ id: string; title: string; category: string; layer: string; priority_tier: string; importance: number; preview: string; contentLength: number; visibility_rule_json: string }>;

    const injected = entries.filter((e) => {
      const rule = JSON.parse(e.visibility_rule_json || '{"type":"tracked"}');
      if (rule.type === "global") return true;
      if (rule.type === "tracked") {
        const after = rule.visibleAfterChapter ?? 0;
        const until = rule.visibleUntilChapter ?? Infinity;
        return chapterNumber >= after && chapterNumber <= until;
      }
      return false;
    });

    return c.json({
      chapterNumber,
      totalEntries: entries.length,
      injectedCount: injected.length,
      entries: injected.map((e) => ({
        id: e.id,
        title: e.title,
        category: e.category,
        layer: e.layer,
        priorityTier: e.priority_tier,
        importance: e.importance,
        preview: e.preview,
        estimatedTokens: Math.ceil(e.contentLength / 1.5),
      })),
    });
  });

  // --- Jingwei v2: Entry Dependencies CRUD ---
  app.get("/api/books/:bookId/jingwei/entries/:entryId/dependencies", async (c) => {
    const bookId = c.req.param("bookId");
    const entryId = c.req.param("entryId");
    const storage = await resolveStorage(options);

    // T-12: 两端条目都必须属于本书。JOIN 上加 e.book_id，防止跨书标题经依赖查询泄露。
    const dependsOn = storage.sqlite.prepare(`
      SELECT d.id as depId, d.relation_type as relationType, d.target_entry_id as targetEntryId,
        e.title, e.category
      FROM jingwei_dependency d
      JOIN story_jingwei_entry e ON e.id = d.target_entry_id AND e.book_id = d.book_id
      WHERE d.source_entry_id = ? AND d.book_id = ? AND e.deleted_at IS NULL
    `).all(entryId, bookId);

    const dependedBy = storage.sqlite.prepare(`
      SELECT d.id as depId, d.relation_type as relationType, d.source_entry_id as sourceEntryId,
        e.title, e.category
      FROM jingwei_dependency d
      JOIN story_jingwei_entry e ON e.id = d.source_entry_id AND e.book_id = d.book_id
      WHERE d.target_entry_id = ? AND d.book_id = ? AND e.deleted_at IS NULL
    `).all(entryId, bookId);

    return c.json({ dependsOn, dependedBy });
  });

  app.post("/api/books/:bookId/jingwei/dependencies", async (c) => {
    const bookId = c.req.param("bookId");
    const storage = await resolveStorage(options);
    const body = await c.req.json<{ sourceEntryId: string; targetEntryId: string; relationType?: string }>();
    const sourceEntryId = requireText(body.sourceEntryId, "JINGWEI_SOURCE_ENTRY_REQUIRED", "sourceEntryId is required.");
    const targetEntryId = requireText(body.targetEntryId, "JINGWEI_TARGET_ENTRY_REQUIRED", "targetEntryId is required.");
    // T-12: 依赖的两端都必须属于本书，跨书依赖在写入前即被拒绝。
    ensureEntryInBook(storage, bookId, sourceEntryId);
    ensureEntryInBook(storage, bookId, targetEntryId);

    const id = crypto.randomUUID();
    storage.sqlite.prepare(`
      INSERT OR IGNORE INTO jingwei_dependency (id, source_entry_id, target_entry_id, book_id, relation_type, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, sourceEntryId, targetEntryId, bookId, body.relationType ?? "references", Date.now());
    return c.json({ ok: true, id });
  });

  app.delete("/api/books/:bookId/jingwei/dependencies/:depId", async (c) => {
    const bookId = c.req.param("bookId");
    const depId = c.req.param("depId");
    const storage = await resolveStorage(options);
    storage.sqlite.prepare(`DELETE FROM jingwei_dependency WHERE id = ? AND book_id = ?`).run(depId, bookId);
    return c.json({ ok: true });
  });

  app.get("/api/books/:bookId/jingwei/merge-suggestions", async (c) => {
    const bookId = c.req.param("bookId");
    const storage = await resolveStorage(options);
    await ensureBook(storage, bookId);

    const { createStoryJingweiEntryRepository } = await loadEngine();
    const { generateMergeSuggestions } = await import("../engine/jingwei/merge-suggestions.js");
    const repo = createStoryJingweiEntryRepository(storage);
    const existingEntries = await repo.listByBook(bookId);

    const url = new URL(c.req.url);
    const filterCategory = url.searchParams.get("category");
    const filterEntryKey = url.searchParams.get("entryKey");
    const filterTitle = url.searchParams.get("title");
    const limit = url.searchParams.has("limit") ? parseInt(url.searchParams.get("limit") || "10", 10) : undefined;

    let entriesToMerge = existingEntries.map(e => ({
      id: e.id,
      bookId: e.bookId,
      category: e.category,
      title: e.title,
      aliases: e.aliases || [],
      fields: e.fields,
      relatedChapterNumbers: e.relatedChapterNumbers || [],
      sourceRefs: (e.sourceRefs) || [],
      entryKey: e.entryKey ?? undefined,
      isCanonical: true
    }));

    if (filterCategory) entriesToMerge = entriesToMerge.filter(e => e.category === filterCategory);
    if (filterEntryKey) entriesToMerge = entriesToMerge.filter(e => e.entryKey === filterEntryKey);
    if (filterTitle) entriesToMerge = entriesToMerge.filter(e => e.title.includes(filterTitle));

    const mergeResult = generateMergeSuggestions(entriesToMerge, { bookId });
    let groups = mergeResult.groups;
    if (limit !== undefined && limit > 0) {
      groups = groups.slice(0, limit);
    }

    return c.json({ ok: true, groups, ungrouped: mergeResult.ungrouped });
  });

  /** 拆书草案清单：作者在「作品基础」决定哪些 promote（升正式条目）、哪些 reject。 */
  app.get("/api/books/:bookId/jingwei/staging", async (c) => {
    const storage = await resolveStorage(options);
    const bookId = c.req.param("bookId");
    await ensureBook(storage, bookId);
    const url = new URL(c.req.url);
    const requestedStatus = url.searchParams.get("status");
    const status = requestedStatus === "accepted" || requestedStatus === "rejected" || requestedStatus === "needs-review"
      ? requestedStatus
      : "needs-review";
    const kind = url.searchParams.get("kind");
    const limit = Math.min(Number(url.searchParams.get("limit")) || 200, 500);
    const { listDissectionStaging } = await import("../engine/jingwei/dissection-staging.js");
    const all = listDissectionStaging(storage, bookId);
    const filtered = kind ? all.filter((item) => item.kind === kind) : all;
    const items = filtered.slice(0, limit);
    return c.json({
      ok: true,
      count: items.length,
      total: filtered.length,
      kind: kind ?? null,
      status: "needs-review",
      items: items.map((item) => ({
        id: item.id,
        kind: item.kind,
        title: item.proposedTitle,
        category: item.category,
        status: item.status,
        reason: item.classificationReason,
        sourceRefs: item.sourceRefs,
        duplicateCandidates: item.duplicateCandidates,
        participatesInAi: item.participatesInAi,
        confidence: item.confidence,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      })),
    });
  });

  app.post("/api/books/:bookId/jingwei/staging/:stagingId/decision", async (c) => {
    const bookId = c.req.param("bookId");
    const stagingId = c.req.param("stagingId");
    const storage = await resolveStorage(options);
    await ensureBook(storage, bookId);
    const body = await readJson(c);
    if ("bookId" in body || "bookRoot" in body || "sessionId" in body) {
      throw new ApiError(400, "FORGED_HOST_FIELD", "bookId、sessionId 和 bookRoot 只能由路径绑定，不能由请求体提供。");
    }
    const stagingDecision = body.stagingDecision === "promote" || body.stagingDecision === "reject"
      ? body.stagingDecision
      : undefined;
    if (!stagingDecision) {
      throw new ApiError(400, "STAGING_DECISION_REQUIRED", "stagingDecision 必须是 promote 或 reject。");
    }
    const result = await handleJingweiWrite({
      bookId,
      title: "",
      stagingId,
      stagingDecision,
    }, { storage });
    if (!result.ok) {
      const status = result.error === "staging-not-found" || result.error === "book-not-found"
        ? 404
        : result.error === "staging-not-pending"
          ? 409
          : 400;
      throw new ApiError(status, result.error.replaceAll("-", "_").toUpperCase(), result.summary);
    }
    return c.json(result);
  });

  // --- Jingwei v2: Import from markdown ---
  app.post("/api/books/:bookId/jingwei/import", async (c) => {
    const bookId = c.req.param("bookId");
    const storage = await resolveStorage(options);
    await ensureBook(storage, bookId);
    const body = await c.req.json<{ entries: Array<{ title: string; contentMd: string; category: string; layer?: string; entryKey?: string; aliases?: string[]; sourceRefs?: any[] }> }>();
    const { generateEntryKey } = await import("../engine/jingwei/entry-identity.js");

    // 走 repo.create（自动同步 FTS 索引 + 分类规范化），不再直插 SQL。
    // sectionId 必须来自按 category 查找/创建的真实 section，不能再写空串。
    const { createStoryJingweiEntryRepository, createStoryJingweiSectionRepository } = await loadEngine();
    const { CATEGORY_META, getCategoryDefaultLayer } = await import("../engine/jingwei/unified-categories.js");
    const repo = createStoryJingweiEntryRepository(storage);
    const sectionRepo = createStoryJingweiSectionRepository(storage);
    const now = new Date();
    const sectionByKey = new Map((await sectionRepo.listByBook(bookId)).map((section) => [section.key, section]));

    async function resolveImportSection(category: string) {
      const existing = sectionByKey.get(category);
      if (existing) return existing;
      const meta = CATEGORY_META.find((candidate) => candidate.id === category);
      const section = await sectionRepo.create({
        id: crypto.randomUUID(),
        bookId,
        key: category,
        name: meta?.name ?? category,
        description: meta?.recommendedWhen ?? "",
        icon: meta?.icon ?? null,
        order: sectionByKey.size,
        enabled: true,
        showInSidebar: true,
        participatesInAi: true,
        defaultVisibility: meta?.defaultVisibility ?? "tracked",
        fieldsJson: [],
        builtinKind: meta ? category : null,
        sourceTemplate: "import",
        createdAt: now,
        updatedAt: now,
      });
      sectionByKey.set(category, section);
      return section;
    }

    let imported = 0;
    for (const entry of body.entries) {
      if (!entry.title.trim()) continue;
      const category = entry.category?.trim() || "unclassified";
      const section = await resolveImportSection(category);
      const layer = entry.layer === "canon" || entry.layer === "dynamic" || entry.layer === "reference"
        ? entry.layer
        : getCategoryDefaultLayer(category);
      await repo.create({
        id: crypto.randomUUID(),
        bookId,
        sectionId: section.id,
        title: entry.title,
        contentMd: entry.contentMd,
        category,
        fields: {},
        customFields: {},
        parentId: null,
        sortOrder: 0,
        lifecycle: "active",
        status: "draft",
        version: 1,
        tags: [],
        aliases: Array.isArray(entry.aliases) ? entry.aliases : [],
        entryKey: entry.entryKey ?? generateEntryKey(category, entry.title),
        sourceRefs: Array.isArray(entry.sourceRefs) ? entry.sourceRefs : [],
        relatedChapterNumbers: [],
        relatedEntryIds: [],
        visibilityRule: { type: section.defaultVisibility },
        participatesInAi: true,
        tokenBudget: null,
        layer,
        priorityTier: "auto",
        importance: 40,
        summaryL0: null,
        source: "user",
        createdAt: now,
        updatedAt: now,
      });
      imported++;
    }
    return c.json({ ok: true, imported });
  });

  for (const action of ["preview", "apply"] as const) {
    app.post(`/api/books/:bookId/jingwei/character-rename/${action}`, async (c) => {
      const bookId = c.req.param("bookId");
      const storage = await resolveStorage(options);
      await ensureBook(storage, bookId);
      const body = await readJson(c);
      const oldName = requireText(body.oldName, "CHARACTER_RENAME_INVALID_NAME", "请输入旧名。");
      const newName = requireText(body.newName, "CHARACTER_RENAME_INVALID_NAME", "请输入新名。");
      const entryId = body.entryId === undefined ? undefined : requireText(body.entryId, "CHARACTER_RENAME_INVALID_ENTRY", "角色条目标识无效。");
      if (entryId) ensureEntryInBook(storage, bookId, entryId);
      const fromChapter = body.fromChapter;
      const selectedChapters = body.selectedChapters;
      if ((fromChapter !== undefined && typeof fromChapter !== "number")
        || (selectedChapters !== undefined && (!Array.isArray(selectedChapters) || !selectedChapters.every((value) => typeof value === "number")))) {
        throw new ApiError(400, "CHARACTER_RENAME_INVALID_CHAPTER", "请传入数字章号。");
      }
      const { join } = await import("node:path");
      const bookRoot = options.resolveBookRoot?.(bookId) ?? join(process.env.NOVELFORK_PROJECT_ROOT || resolveGlobalConfigDir(), "books", bookId);
      const params = { bookId, bookRoot, storage, oldName, newName, entryId, fromChapter };
      const { previewCharacterRename, applyCharacterRename } = await import("../engine/jingwei/character-rename.js");
      try {
        if (action === "preview") return c.json(await previewCharacterRename(params));
        const expectedRevision = body.expectedRevision === undefined ? undefined
          : requireText(body.expectedRevision, "CHARACTER_RENAME_INVALID_REVISION", "请重新预览命中。");
        const { chapterChanges, ...result } = await applyCharacterRename({ ...params, selectedChapters, expectedRevision });
        if (chapterChanges.length) options.onCharacterRename?.(bookId, chapterChanges);
        return c.json(result);
      } catch (error) {
        if (!(error instanceof ApiError) || !error.code.startsWith("CHARACTER_RENAME_")) throw error;
        return c.json({ ...jsonError(error), explanation: {
          whatHappened: error.message,
          whyItMatters: "使用错误的章节范围、旧版正文或设定可能改错角色。",
          suggestedAction: "检查角色、新名字与章节范围，修复反馈中提示的问题后重新预览。",
        } }, error.status as 400 | 403 | 409);
      }
    });
  }

  return app;
}
