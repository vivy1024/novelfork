import type {
  RuntimeHook,
  CreateHookInput,
  UpdateHookInput,
} from "../runtime-admin/hooks";
import type { McpBehavior, McpToolPermissionPatch } from "../runtime-admin/mcp";
import type {
  ProjectRoutineAction,
  ProjectRoutineStatus,
  ToolRoutineModeOverride,
} from "../runtime-admin/routines";
import type {
  Skill,
  SkillInput,
  SkillSummary,
  SkillUpdateInput,
} from "../runtime-admin/skills";
import type { OkResponse } from "../runtime-admin/client";
import { runtimeFetch, runtimeJson, type RuntimeFetchOptions } from "./auth";

export const RUNTIME_BOOTSTRAP_PATH = "/api/novelfork/bootstrap";
export const RUNTIME_PRODUCT_BOOKS_PATH = "/api/novelfork/books";
export const RUNTIME_PRODUCT_CONTRACT_VERSION = "phase-0" as const;

export const RUNTIME_PRODUCT_FEATURE_NAMES = [
  "runtimeNarratorParity",
  "learningCenter",
  "runtimeAdminAdvanced",
  "knowledgeBase",
  "scheduledTasks",
  "groupChat",
  "globalSearch",
  "singleRuntimeEntry",
] as const;

export type RuntimeProductFeatureName =
  (typeof RUNTIME_PRODUCT_FEATURE_NAMES)[number];
export type RuntimeProductFeatures = {
  readonly [Name in RuntimeProductFeatureName]: boolean;
};

export const RUNTIME_BOOK_PROVISION_STATES = [
  "reserved",
  "core-staged",
  "filesystem-promoted",
  "runtime-bound",
  "ready",
  "failed",
  "compensation-required",
] as const;

export type RuntimeBookProvisionState =
  (typeof RUNTIME_BOOK_PROVISION_STATES)[number];

export type RuntimeWorkspaceSource = "none" | "new" | "existing";

export interface RuntimeProjectInit {
  readonly source: RuntimeWorkspaceSource;
  readonly workspaceRoot?: string;
  readonly managedByNovelFork?: boolean;
}

export interface RuntimeCreateBookInput {
  readonly title: string;
  readonly projectInit?: RuntimeProjectInit;
}

export interface RuntimeImportBookInput {
  readonly sourcePath: string;
  readonly bookId?: string;
}

/** Durable product-bootstrap operation returned by create, import, status, and retry. */
export interface RuntimeBookProvisionOperation {
  readonly id: string;
  readonly bookId: string;
  readonly state: RuntimeBookProvisionState;
  readonly runtimeProjectId?: string | null;
  readonly runtimeChapterId?: string | null;
  readonly narratorId?: string | null;
  readonly error?: string | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export function isRuntimeBookProvisionTerminal(
  state: RuntimeBookProvisionState,
): boolean {
  return (
    state === "ready" || state === "failed" || state === "compensation-required"
  );
}

export interface RuntimeBookSummary {
  readonly id: string;
  readonly title: string;
  readonly status?: string;
  /**
   * The Runtime project this book is bound to. The writing workbench embeds Runtime's own
   * project settings for it; it grants nothing by itself.
   */
  readonly runtimeProjectId?: string | null;
  readonly platform?: "tomato" | "feilu" | "qidian" | "other";
  readonly totalChapters?: number;
  readonly totalWords?: number;
  /** 作者配置的单章目标字数（book.json chapterWordCount），编辑器状态栏需要它显示目标与差额。 */
  readonly chapterWordCount?: number;
  /** 书籍正文语言，决定章节长度按中文字数还是英文单词数统计。 */
  readonly language?: "zh" | "en";
  readonly updatedAt?: string;
  /** 旧稿导入尚未「完成导入」时的任务 ID；书架据此显示「导入中」。 */
  readonly manuscriptImportJobId?: string;
  readonly capabilities: RuntimeEntityCapabilities;
}

export interface RuntimeNarratorSummary {
  readonly id: string;
  readonly bookId: string;
  readonly title: string;
  readonly model?: string | null;
  readonly reasoningEffort?: string | null;
  readonly permissionMode?: string | null;
  readonly planMode?: boolean;
  readonly cwd?: string | null;
  readonly status?: string;
  readonly messageCount?: number;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly lastMessageAt?: string | null;
  readonly errorMessage?: string | null;
  readonly capabilities: RuntimeEntityCapabilities;
}

export interface RuntimeCreateNarratorInput {
  readonly title: string;
}

export interface RuntimeModelStatus {
  readonly setupRequired: boolean;
  readonly hasProvider?: boolean;
  readonly label?: string;
}

/** P0 only consumes declared capabilities; missing write flags always fail closed. */
export interface RuntimeEntityCapabilities {
  readonly read: boolean;
  readonly create?: boolean;
  readonly update?: boolean;
  readonly delete?: boolean;
  readonly send?: boolean;
  readonly interrupt?: boolean;
}

export interface RuntimeProductCapabilities {
  readonly books: RuntimeEntityCapabilities;
  readonly narrators: RuntimeEntityCapabilities;
  readonly workspace: RuntimeEntityCapabilities;
}

export interface RuntimeBootstrap {
  /** Null means the server did not provide the one contract version this client understands. */
  readonly contractVersion: typeof RUNTIME_PRODUCT_CONTRACT_VERSION | null;
  /** Descriptive server metadata only; these flags must not drive product UI. */
  readonly features: RuntimeProductFeatures;
  readonly books: readonly RuntimeBookSummary[];
  readonly narrators: readonly RuntimeNarratorSummary[];
  readonly model: RuntimeModelStatus;
  readonly capabilities: RuntimeProductCapabilities;
  /** 启动时产品库完整性检查的告警；健康或服务端未提供时为 null。 */
  readonly storageIntegrity: RuntimeStorageIntegrityAlert | null;
}

/** 服务端给出的三段式说明（发生了什么 / 为什么要看 / 建议怎么做），前端原样展示。 */
export interface RuntimeStorageIntegrityAlert {
  readonly code: string;
  /** 库文件名（不含路径）。 */
  readonly storageFile: string | null;
  /** SQLite 报告的首行摘要。 */
  readonly reportSummary: string | null;
  readonly explanation: {
    readonly whatHappened: string;
    readonly whyItMatters: string;
    readonly suggestedAction: string;
  };
}

export interface RuntimeWorkspaceResource {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly content?: string | null;
  readonly path?: string;
  readonly metadata?: Record<string, unknown>;
  readonly capabilities: RuntimeEntityCapabilities;
  readonly children?: readonly RuntimeWorkspaceResource[];
}

export interface RuntimeWorkspaceSnapshot {
  readonly draftOwnerId?: string;
  readonly chapterCursor?: {
    readonly epoch: string;
    readonly revision: number;
    readonly workspaceStamp: string;
  };
  readonly book: RuntimeBookSummary;
  readonly resources: readonly RuntimeWorkspaceResource[];
  readonly capabilities: RuntimeEntityCapabilities;
}

export interface RuntimeWorkspaceResourceMutation {
  readonly resource: RuntimeWorkspaceResource;
}

export interface RuntimeWorkspaceChapterCreateInput {
  readonly title?: string;
}

export interface RuntimeBookPromptCandidate {
  readonly path: string;
  readonly exists: boolean;
}

export interface RuntimeBookPromptResult {
  readonly content: string | null;
  readonly filePath: string | null;
  readonly candidates: readonly RuntimeBookPromptCandidate[];
}

export interface RuntimeBookMcpServerOverride {
  readonly serverId: string;
  readonly defaultBehavior?: McpBehavior;
  readonly toolPermissions?: readonly {
    readonly toolName: string;
    readonly behavior: McpBehavior;
    readonly enabled?: boolean;
  }[];
}

export interface RuntimeBookMcpOverridesResult {
  readonly serverOverrides: readonly RuntimeBookMcpServerOverride[];
}

export interface RuntimeBookMcpOverridePatch {
  readonly defaultBehavior?: McpBehavior | null;
  readonly toolPermissionPatch?: McpToolPermissionPatch;
}

/** Book skill locations are product-level labels, never filesystem guarantees. */
export type RuntimeBookSkillSummary = Omit<SkillSummary, "location"> & {
  readonly location?: "book";
};

export type RuntimeBookSkill = Omit<Skill, "location"> & {
  readonly location?: "book";
};

export type RuntimeBookSkillInput = SkillInput;
export type RuntimeBookSkillUpdateInput = SkillUpdateInput;
export type RuntimeBookHook = Omit<RuntimeHook, "projectId">;
export type RuntimeBookHookCreateInput = CreateHookInput extends infer Input
  ? Input extends unknown
    ? Omit<Input, "projectId">
    : never
  : never;
export type RuntimeBookHookUpdateInput = UpdateHookInput;

export const RUNTIME_BOOK_ARCHIVES_PATH = "/api/novelfork/book-archives";

/** 项目档案的可选模块；清单以服务端为准。 */
export interface RuntimeBookArchiveModule {
  readonly id: string;
  readonly label: string;
  readonly description: string;
}

export interface RuntimeBookArchiveReportItem {
  readonly severity: "missing" | "unrecoverable" | "warning" | "info";
  readonly module?: string;
  readonly target: string;
  readonly explanation: string;
}

export interface RuntimeBookArchiveImportReport {
  readonly sourceBookId: string;
  readonly bookId: string;
  readonly title: string;
  readonly exportedAt: string;
  readonly sourceNovelforkVersion: string;
  readonly modules: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly status: "imported" | "not-in-archive" | "not-selected";
    readonly files: number;
    readonly rows: number;
  }>;
  readonly items: readonly RuntimeBookArchiveReportItem[];
  readonly idRemap: {
    readonly bookId: { readonly from: string; readonly to: string };
    readonly remapped: number;
    readonly kept: number;
    readonly renamedOnCollision: number;
  };
}

export interface RuntimeBookArchiveImportResult {
  readonly operation: RuntimeBookProvisionOperation;
  /** 同一次提交重复到达时为 null（返回的是先前那次导入的作品）。 */
  readonly report: RuntimeBookArchiveImportReport | null;
}

export interface RuntimeBookArchiveDownload {
  readonly blob: Blob;
  readonly fileName: string;
}

function archiveFileName(disposition: string | null, fallback: string): string {
  const encoded = disposition?.match(/filename\*=UTF-8''([^;]+)/iu)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded);
    } catch {
      // 落到下面的普通 filename。
    }
  }
  return disposition?.match(/filename="([^"]+)"/iu)?.[1] ?? fallback;
}

async function archiveErrorMessage(response: Response, fallback: string): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const payload = JSON.parse(text) as { explanation?: unknown; message?: unknown; error?: unknown };
    if (typeof payload.explanation === "string") return payload.explanation;
    if (typeof payload.message === "string") return payload.message;
    if (typeof payload.error === "string") return payload.error;
  } catch {
    // 非 JSON 响应：用原文或兜底文案。
  }
  return text.trim() || fallback;
}

export interface RuntimeProductClientOptions {
  readonly fetch?: RuntimeFetchOptions;
}

export interface RuntimeRequestOptions {
  readonly signal?: AbortSignal;
}

export interface RuntimeRebindBookWorkspaceResult {
  readonly bookId: string;
  readonly runtimeProjectId: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function mapProductFeatures(value: unknown): RuntimeProductFeatures {
  const record = asRecord(value);
  return Object.fromEntries(
    RUNTIME_PRODUCT_FEATURE_NAMES.map((name) => [
      name,
      asBoolean(record?.[name]) ?? false,
    ]),
  ) as unknown as RuntimeProductFeatures;
}

function mapEntityCapabilities(value: unknown): RuntimeEntityCapabilities {
  const record = asRecord(value);
  return {
    // Runtime capabilities are an authorization contract. A missing read grant
    // must never turn a newly introduced entity into an implicitly readable one.
    read: asBoolean(record?.read) ?? false,
    ...(asBoolean(record?.create) !== undefined
      ? { create: asBoolean(record?.create) }
      : {}),
    ...(asBoolean(record?.update) !== undefined
      ? { update: asBoolean(record?.update) }
      : {}),
    ...(asBoolean(record?.delete) !== undefined
      ? { delete: asBoolean(record?.delete) }
      : {}),
    ...(asBoolean(record?.send) !== undefined
      ? { send: asBoolean(record?.send) }
      : {}),
    ...(asBoolean(record?.interrupt) !== undefined
      ? { interrupt: asBoolean(record?.interrupt) }
      : {}),
  };
}

function mapBook(value: unknown): RuntimeBookSummary | null {
  const record = asRecord(value);
  const id = asString(record?.id);
  const title = asString(record?.title);
  if (!id || !title) return null;
  return {
    id,
    title,
    ...(asString(record?.status) ? { status: asString(record?.status) } : {}),
    // Absent and explicit null both mean "no Runtime project bound (yet)"; the workbench
    // then leaves Runtime's project settings surface out instead of guessing an id.
    runtimeProjectId: asString(record?.runtimeProjectId) ?? null,
    ...(record?.platform === "tomato" || record?.platform === "feilu" || record?.platform === "qidian" || record?.platform === "other"
      ? { platform: record.platform }
      : {}),
    ...(typeof record?.totalChapters === "number"
      ? { totalChapters: record.totalChapters }
      : {}),
    ...(typeof record?.totalWords === "number"
      ? { totalWords: record.totalWords }
      : {}),
    ...(typeof record?.chapterWordCount === "number"
      && Number.isFinite(record.chapterWordCount)
      && record.chapterWordCount > 0
      ? { chapterWordCount: record.chapterWordCount }
      : {}),
    ...(record?.language === "zh" || record?.language === "en"
      ? { language: record.language }
      : {}),
    ...(asString(record?.updatedAt)
      ? { updatedAt: asString(record?.updatedAt) }
      : {}),
    ...(asString(record?.manuscriptImportJobId)
      ? { manuscriptImportJobId: asString(record?.manuscriptImportJobId) }
      : {}),
    capabilities: mapEntityCapabilities(record?.capabilities),
  };
}

function mapNarrator(value: unknown): RuntimeNarratorSummary | null {
  const record = asRecord(value);
  const id = asString(record?.id);
  const bookId = asString(record?.bookId);
  const title = asString(record?.title);
  if (!id || !bookId || !title) return null;
  const nullableString = (field: string): string | null | undefined => {
    const candidate = record?.[field];
    return candidate === null ? null : asString(candidate);
  };
  return {
    id,
    bookId,
    title,
    ...(nullableString("model") !== undefined
      ? { model: nullableString("model") }
      : {}),
    ...(nullableString("reasoningEffort") !== undefined
      ? { reasoningEffort: nullableString("reasoningEffort") }
      : {}),
    ...(nullableString("permissionMode") !== undefined
      ? { permissionMode: nullableString("permissionMode") }
      : {}),
    ...(typeof record?.planMode === "boolean"
      ? { planMode: record.planMode }
      : {}),
    ...(nullableString("cwd") !== undefined
      ? { cwd: nullableString("cwd") }
      : {}),
    ...(asString(record?.status) ? { status: asString(record?.status) } : {}),
    ...(typeof record?.messageCount === "number"
      ? { messageCount: record.messageCount }
      : {}),
    ...(asString(record?.createdAt)
      ? { createdAt: asString(record?.createdAt) }
      : {}),
    ...(asString(record?.updatedAt)
      ? { updatedAt: asString(record?.updatedAt) }
      : {}),
    ...(nullableString("lastMessageAt") !== undefined
      ? { lastMessageAt: nullableString("lastMessageAt") }
      : {}),
    ...(nullableString("errorMessage") !== undefined
      ? { errorMessage: nullableString("errorMessage") }
      : {}),
    capabilities: mapEntityCapabilities(record?.capabilities),
  };
}

function mapNarratorResponse(value: unknown): RuntimeNarratorSummary {
  const record = asRecord(value);
  const narrator = mapNarrator(record?.narrator ?? value);
  if (!narrator) throw new Error("Runtime narrator response is invalid");
  return narrator;
}

function mapWorkspaceResource(value: unknown): RuntimeWorkspaceResource | null {
  const record = asRecord(value);
  const id = asString(record?.id);
  const kind = asString(record?.kind);
  const title = asString(record?.title);
  if (!id || !kind || !title) return null;

  const children = Array.isArray(record?.children)
    ? record.children
        .map(mapWorkspaceResource)
        .filter((child): child is RuntimeWorkspaceResource => child !== null)
    : undefined;
  const metadata = asRecord(record?.metadata);
  return {
    id,
    kind,
    title,
    ...(typeof record?.content === "string" || record?.content === null
      ? { content: record.content }
      : {}),
    ...(asString(record?.path) ? { path: asString(record?.path) } : {}),
    ...(metadata ? { metadata } : {}),
    capabilities: mapEntityCapabilities(record?.capabilities),
    ...(children ? { children } : {}),
  };
}

export function mapRuntimeWorkspaceSnapshot(
  value: unknown,
): RuntimeWorkspaceSnapshot {
  const root = asRecord(value);
  if (!root) throw new Error("Runtime workspace response must be an object");
  const book = mapBook(root.book);
  if (!book || !Array.isArray(root.resources))
    throw new Error("Runtime workspace response is invalid");
  const draftOwnerId = asString(root.draftOwnerId);
  const cursor = asRecord(root.chapterCursor);
  const epoch = asString(cursor?.epoch);
  const revision = cursor?.revision;
  const workspaceStamp = asString(cursor?.workspaceStamp);
  return {
    ...(draftOwnerId ? { draftOwnerId } : {}),
    ...(epoch && typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0 && workspaceStamp
      ? { chapterCursor: { epoch, revision, workspaceStamp } }
      : {}),
    book,
    resources: root.resources
      .map(mapWorkspaceResource)
      .filter(
        (resource): resource is RuntimeWorkspaceResource => resource !== null,
      ),
    capabilities: mapEntityCapabilities(root.capabilities),
  };
}

export function mapRuntimeWorkspaceResourceMutation(
  value: unknown,
): RuntimeWorkspaceResourceMutation {
  const root = asRecord(value);
  if (!root)
    throw new Error("Runtime workspace mutation response must be an object");
  const resource = mapWorkspaceResource(root.resource);
  if (!resource)
    throw new Error("Runtime workspace mutation resource is invalid");
  return { resource };
}

function mapBookProvisionOperation(
  value: unknown,
): RuntimeBookProvisionOperation {
  const operation = asRecord(value);
  const id = asString(operation?.id);
  const bookId = asString(operation?.bookId);
  const state = asString(operation?.state);
  if (
    !id ||
    !bookId ||
    !state ||
    !RUNTIME_BOOK_PROVISION_STATES.includes(state as RuntimeBookProvisionState)
  ) {
    throw new Error("Runtime book provision operation is invalid");
  }
  const nullableString = (field: string): string | null | undefined => {
    const candidate = operation?.[field];
    return candidate === null ? null : asString(candidate);
  };
  return {
    id,
    bookId,
    state: state as RuntimeBookProvisionState,
    ...(nullableString("runtimeProjectId") !== undefined
      ? { runtimeProjectId: nullableString("runtimeProjectId") }
      : {}),
    ...(nullableString("runtimeChapterId") !== undefined
      ? { runtimeChapterId: nullableString("runtimeChapterId") }
      : {}),
    ...(nullableString("narratorId") !== undefined
      ? { narratorId: nullableString("narratorId") }
      : {}),
    ...(nullableString("error") !== undefined
      ? { error: nullableString("error") }
      : {}),
    ...(asString(operation?.createdAt)
      ? { createdAt: asString(operation?.createdAt) }
      : {}),
    ...(asString(operation?.updatedAt)
      ? { updatedAt: asString(operation?.updatedAt) }
      : {}),
  };
}

/**
 * Maps the explicit Runtime bootstrap contract. It rejects malformed primary
 * records and deliberately defaults missing mutation capabilities to disabled.
 */
export function mapRuntimeBootstrap(value: unknown): RuntimeBootstrap {
  const root = asRecord(value);
  if (!root) throw new Error("Runtime bootstrap response must be an object");
  const booksRaw = Array.isArray(root.books) ? root.books : [];
  const narratorsRaw = Array.isArray(root.narrators) ? root.narrators : [];
  const model = asRecord(root.model);
  const capabilities = asRecord(root.capabilities);

  const modelContract = model ?? asRecord(root.modelReadiness);
  const contractVersion =
    root.contractVersion === RUNTIME_PRODUCT_CONTRACT_VERSION
      ? RUNTIME_PRODUCT_CONTRACT_VERSION
      : null;
  return {
    contractVersion,
    // Do not trust flags from a missing or newer contract: they are descriptive
    // metadata, and an incompatible schema must leave every value disabled.
    features: mapProductFeatures(contractVersion ? root.features : null),
    books: booksRaw
      .map(mapBook)
      .filter((book): book is RuntimeBookSummary => book !== null),
    narrators: narratorsRaw
      .map(mapNarrator)
      .filter(
        (narrator): narrator is RuntimeNarratorSummary => narrator !== null,
      ),
    model: {
      setupRequired:
        asBoolean(modelContract?.setupRequired) ??
        asString(modelContract?.status) !== "ready",
      ...(typeof modelContract?.hasProvider === "boolean"
        ? { hasProvider: modelContract.hasProvider }
        : {}),
      ...(asString(modelContract?.label)
        ? { label: asString(modelContract?.label) }
        : {}),
    },
    capabilities: {
      books: mapEntityCapabilities(capabilities?.books),
      narrators: mapEntityCapabilities(capabilities?.narrators),
      workspace: mapEntityCapabilities(capabilities?.workspace),
    },
    storageIntegrity: mapStorageIntegrityAlert(root.storageIntegrity),
  };
}

/**
 * 只接受带完整三段式说明的告警；缺任何一段就视为没有可展示的告警，
 * 前端不按 code 自造文案。
 */
function mapStorageIntegrityAlert(value: unknown): RuntimeStorageIntegrityAlert | null {
  const record = asRecord(value);
  const explanation = asRecord(record?.explanation);
  const whatHappened = asString(explanation?.whatHappened);
  const whyItMatters = asString(explanation?.whyItMatters);
  const suggestedAction = asString(explanation?.suggestedAction);
  if (!record || !whatHappened || !whyItMatters || !suggestedAction) return null;
  return {
    code: asString(record.code) ?? "STORAGE_INTEGRITY_DAMAGED",
    storageFile: asString(record.storageFile) ?? null,
    reportSummary: asString(record.reportSummary) ?? null,
    explanation: { whatHappened, whyItMatters, suggestedAction },
  };
}

export function buildBookScopedNarratorPath(
  bookId: string,
  narratorId?: string,
  ...segments: readonly string[]
): string {
  const encodedBookId = encodeURIComponent(bookId);
  const path = ["/api/books", encodedBookId, "narrators"];
  if (narratorId) path.push(encodeURIComponent(narratorId));
  path.push(...segments.map((segment) => encodeURIComponent(segment)));
  return path.join("/");
}

export function buildBookWorkspacePath(bookId: string): string {
  return `/api/books/${encodeURIComponent(bookId)}/workspace`;
}

export function buildWorkspaceChapterPath(bookId: string): string {
  return `${buildBookWorkspacePath(bookId)}/chapters`;
}

export function buildWorkspaceResourcePath(
  bookId: string,
  resourceId: string,
): string {
  return `${buildBookWorkspacePath(bookId)}/resources/${encodeURIComponent(resourceId)}`;
}

export function buildBookProductPath(
  bookId: string,
  ...segments: readonly string[]
): string {
  return ["/api/books", bookId, ...segments]
    .map((segment, index) =>
      index === 0 ? segment : encodeURIComponent(segment),
    )
    .join("/");
}

function withoutProjectId<Input extends object>(
  input: Input,
): Omit<Input, "projectId"> {
  const body = { ...input } as Record<string, unknown>;
  delete body.projectId;
  return body as Omit<Input, "projectId">;
}

function unwrapNarrators(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) return value;
  const record = asRecord(value);
  return Array.isArray(record?.narrators) ? record.narrators : [];
}

/**
 * Native Runtime adapter. Narrator methods intentionally never construct or
 * request the legacy `/api/narrators/:id` surface: every narrator identity is
 * always bound to its book in the URL.
 */
export function createRuntimeProductClient(
  options: RuntimeProductClientOptions = {},
) {
  const fetchOptions = options.fetch;
  return {
    getBootstrap: async (): Promise<RuntimeBootstrap> =>
      mapRuntimeBootstrap(
        await runtimeJson<unknown>(RUNTIME_BOOTSTRAP_PATH, {}, fetchOptions),
      ),
    createBook: async (
      input: RuntimeCreateBookInput,
      idempotencyKey: string,
    ): Promise<RuntimeBookProvisionOperation> => {
      const title = input.title.trim();
      const key = idempotencyKey.trim();
      if (!title) throw new Error("作品标题不能为空");
      if (!key) throw new Error("创建作品需要 Idempotency-Key");
      const projectInit = input.projectInit;
      if (projectInit?.source === "existing" && !projectInit.workspaceRoot?.trim()) {
        throw new Error("已有 workspace 需要选择目录");
      }
      return mapBookProvisionOperation(
        await runtimeJson<unknown>(
          RUNTIME_PRODUCT_BOOKS_PATH,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "Idempotency-Key": key,
            },
            body: JSON.stringify({ title, ...(projectInit ? { projectInit } : {}) }),
          },
          fetchOptions,
        ),
      );
    },
    importBook: async (
      input: RuntimeImportBookInput,
      idempotencyKey: string,
    ): Promise<RuntimeBookProvisionOperation> => {
      const sourcePath = input.sourcePath.trim();
      const key = idempotencyKey.trim();
      if (!sourcePath) throw new Error("请选择作品目录");
      if (!key) throw new Error("导入作品需要 Idempotency-Key");
      return mapBookProvisionOperation(
        await runtimeJson<unknown>(
          `${RUNTIME_PRODUCT_BOOKS_PATH}/import`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "Idempotency-Key": key,
            },
            body: JSON.stringify({
              sourcePath,
              ...(input.bookId?.trim() ? { bookId: input.bookId.trim() } : {}),
            }),
          },
          fetchOptions,
        ),
      );
    },
    listBookArchiveModules: async (): Promise<readonly RuntimeBookArchiveModule[]> => {
      const payload = await runtimeJson<{ modules?: RuntimeBookArchiveModule[] }>(
        `${RUNTIME_BOOK_ARCHIVES_PATH}/modules`,
        {},
        fetchOptions,
      );
      return Array.isArray(payload.modules) ? payload.modules : [];
    },
    /** 导出项目档案；modules 省略即全选。书籍路径只由服务端可信绑定解析。 */
    exportBookArchive: async (
      bookId: string,
      modules?: readonly string[],
    ): Promise<RuntimeBookArchiveDownload> => {
      const normalizedBookId = bookId.trim();
      if (!normalizedBookId) throw new Error("导出档案需要 bookId");
      const query = modules && modules.length > 0 ? `?modules=${encodeURIComponent(modules.join(","))}` : "";
      const response = await runtimeFetch(
        `/api/books/${encodeURIComponent(normalizedBookId)}/archive${query}`,
        {},
        fetchOptions,
      );
      if (!response.ok) throw new Error(await archiveErrorMessage(response, "导出档案失败"));
      return {
        blob: await response.blob(),
        fileName: archiveFileName(response.headers.get("content-disposition"), `${normalizedBookId}.zip`),
      };
    },
    /** 从档案导入为新书；只能导入为新书，不覆盖已有作品。 */
    importBookArchive: async (
      archive: Blob,
      modules: readonly string[] | undefined,
      idempotencyKey: string,
    ): Promise<RuntimeBookArchiveImportResult> => {
      const key = idempotencyKey.trim();
      if (!key) throw new Error("导入档案需要 Idempotency-Key");
      const query = modules && modules.length > 0 ? `?modules=${encodeURIComponent(modules.join(","))}` : "";
      const response = await runtimeFetch(
        `${RUNTIME_BOOK_ARCHIVES_PATH}/import${query}`,
        {
          method: "POST",
          headers: { "content-type": "application/zip", "Idempotency-Key": key },
          body: archive,
        },
        fetchOptions,
      );
      if (!response.ok) throw new Error(await archiveErrorMessage(response, "导入档案失败"));
      const payload = await response.json() as { operation?: unknown; report?: RuntimeBookArchiveImportReport | null };
      return {
        operation: mapBookProvisionOperation(payload.operation),
        report: payload.report ?? null,
      };
    },
    deleteBook: async (bookId: string): Promise<OkResponse> => {
      const normalizedBookId = bookId.trim();
      if (!normalizedBookId) throw new Error("删除作品需要 bookId");
      return runtimeJson<OkResponse>(
        `${RUNTIME_PRODUCT_BOOKS_PATH}/${encodeURIComponent(normalizedBookId)}`,
        { method: "DELETE" },
        fetchOptions,
      );
    },
    getBookStatus: async (
      bookId: string,
    ): Promise<RuntimeBookProvisionOperation> =>
      mapBookProvisionOperation(
        await runtimeJson<unknown>(
          `${RUNTIME_PRODUCT_BOOKS_PATH}/${encodeURIComponent(bookId)}/status`,
          {},
          fetchOptions,
        ),
      ),
    retryBookProvision: async (
      bookId: string,
    ): Promise<RuntimeBookProvisionOperation> =>
      mapBookProvisionOperation(
        await runtimeJson<unknown>(
          `${RUNTIME_PRODUCT_BOOKS_PATH}/${encodeURIComponent(bookId)}/retry`,
          { method: "POST" },
          fetchOptions,
        ),
      ),
    claimLegacyBook: async (
      bookId: string,
    ): Promise<RuntimeBookProvisionOperation> => {
      const normalizedBookId = bookId.trim();
      if (!normalizedBookId) throw new Error("接管旧作品需要 bookId");
      return mapBookProvisionOperation(
        await runtimeJson<unknown>(
          `${RUNTIME_PRODUCT_BOOKS_PATH}/${encodeURIComponent(normalizedBookId)}/claim`,
          { method: "POST" },
          fetchOptions,
        ),
      );
    },
    repairBookBinding: async (
      bookId: string,
    ): Promise<RuntimeBookProvisionOperation> => {
      const normalizedBookId = bookId.trim();
      if (!normalizedBookId) throw new Error("修复作品绑定需要 bookId");
      return mapBookProvisionOperation(
        await runtimeJson<unknown>(
          `${RUNTIME_PRODUCT_BOOKS_PATH}/${encodeURIComponent(normalizedBookId)}/repair`,
          { method: "POST" },
          fetchOptions,
        ),
      );
    },
    rebindBookWorkspace: async (
      bookId: string,
      workspaceRoot: string,
    ): Promise<RuntimeRebindBookWorkspaceResult> => {
      const normalizedBookId = bookId.trim();
      const normalizedRoot = workspaceRoot.trim();
      if (!normalizedBookId) throw new Error("修正作品目录需要 bookId");
      if (!normalizedRoot) throw new Error("修正作品目录需要 workspaceRoot");
      const result = await runtimeJson<RuntimeRebindBookWorkspaceResult>(
        `${RUNTIME_PRODUCT_BOOKS_PATH}/${encodeURIComponent(normalizedBookId)}/rebind-workspace`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ workspaceRoot: normalizedRoot }),
        },
        fetchOptions,
      );
      return {
        bookId: result.bookId,
        runtimeProjectId: result.runtimeProjectId,
      };
    },
    listBookRoutines: (
      bookId: string,
    ): Promise<{ readonly routines: readonly ProjectRoutineStatus[] }> =>
      runtimeJson(buildBookProductPath(bookId, "routines"), {}, fetchOptions),
    toggleBookRoutine: (
      bookId: string,
      routineId: string,
      action: ProjectRoutineAction,
    ): Promise<OkResponse> =>
      runtimeJson(
        buildBookProductPath(bookId, "routines", routineId),
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action }),
        },
        fetchOptions,
      ),
    /** 可选工具套路的本书覆盖：跟随全局或三档之一（含自动档）。 */
    setBookRoutineMode: (
      bookId: string,
      routineId: string,
      mode: ToolRoutineModeOverride,
    ): Promise<OkResponse> =>
      runtimeJson(
        buildBookProductPath(bookId, "routines", routineId),
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode }),
        },
        fetchOptions,
      ),
    listBookRules: (bookId: string): Promise<RuntimeBookPromptResult> =>
      runtimeJson(buildBookProductPath(bookId, "rules"), {}, fetchOptions),
    putBookRules: (
      bookId: string,
      content: string,
      filePath?: string,
    ): Promise<{ readonly ok: true; readonly filePath: string }> =>
      runtimeJson(
        buildBookProductPath(bookId, "rules"),
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            content,
            ...(filePath !== undefined ? { filePath } : {}),
          }),
        },
        fetchOptions,
      ),
    listBookMcpOverrides: (
      bookId: string,
    ): Promise<RuntimeBookMcpOverridesResult> =>
      runtimeJson(buildBookProductPath(bookId, "mcp"), {}, fetchOptions),
    putBookMcpOverride: (
      bookId: string,
      serverId: string,
      patch: RuntimeBookMcpOverridePatch,
    ): Promise<RuntimeBookMcpOverridesResult> =>
      runtimeJson(
        buildBookProductPath(bookId, "mcp", "servers", serverId),
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(patch),
        },
        fetchOptions,
      ),
    listBookSkills: (
      bookId: string,
    ): Promise<readonly RuntimeBookSkillSummary[]> =>
      runtimeJson(buildBookProductPath(bookId, "skills"), {}, fetchOptions),
    getBookSkill: (bookId: string, name: string): Promise<RuntimeBookSkill> =>
      runtimeJson(
        buildBookProductPath(bookId, "skills", name),
        {},
        fetchOptions,
      ),
    createBookSkill: (
      bookId: string,
      input: RuntimeBookSkillInput,
    ): Promise<RuntimeBookSkill> =>
      runtimeJson(
        buildBookProductPath(bookId, "skills"),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(withoutProjectId(input)),
        },
        fetchOptions,
      ),
    updateBookSkill: (
      bookId: string,
      currentName: string,
      input: RuntimeBookSkillUpdateInput,
    ): Promise<RuntimeBookSkill> =>
      runtimeJson(
        buildBookProductPath(bookId, "skills", currentName),
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(withoutProjectId(input)),
        },
        fetchOptions,
      ),
    deleteBookSkill: (bookId: string, name: string): Promise<OkResponse> =>
      runtimeJson(
        buildBookProductPath(bookId, "skills", name),
        { method: "DELETE" },
        fetchOptions,
      ),
    listBookHooks: (bookId: string): Promise<readonly RuntimeBookHook[]> =>
      runtimeJson(buildBookProductPath(bookId, "hooks"), {}, fetchOptions),
    createBookHook: (
      bookId: string,
      input: RuntimeBookHookCreateInput,
    ): Promise<RuntimeBookHook> =>
      runtimeJson(
        buildBookProductPath(bookId, "hooks"),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(withoutProjectId(input)),
        },
        fetchOptions,
      ),
    updateBookHook: (
      bookId: string,
      hookId: string,
      input: RuntimeBookHookUpdateInput,
    ): Promise<RuntimeBookHook> =>
      runtimeJson(
        buildBookProductPath(bookId, "hooks", hookId),
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(withoutProjectId(input)),
        },
        fetchOptions,
      ),
    deleteBookHook: (bookId: string, hookId: string): Promise<OkResponse> =>
      runtimeJson(
        buildBookProductPath(bookId, "hooks", hookId),
        { method: "DELETE" },
        fetchOptions,
      ),
    listNarrators: async (
      bookId: string,
      requestOptions: RuntimeRequestOptions = {},
    ): Promise<readonly RuntimeNarratorSummary[]> =>
      unwrapNarrators(
        await runtimeJson<unknown>(
          buildBookScopedNarratorPath(bookId),
          { signal: requestOptions.signal },
          fetchOptions,
        ),
      )
        .map(mapNarrator)
        .filter(
          (narrator): narrator is RuntimeNarratorSummary => narrator !== null,
        ),
    createNarrator: async (
      bookId: string,
      input: RuntimeCreateNarratorInput,
      requestOptions: RuntimeRequestOptions = {},
    ): Promise<RuntimeNarratorSummary> => {
      const title = input.title.trim();
      if (!title || title.length > 200) {
        throw new Error("叙述者标题必须为 1 到 200 个字符");
      }
      return mapNarratorResponse(
        await runtimeJson<unknown>(
          buildBookScopedNarratorPath(bookId),
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title }),
            signal: requestOptions.signal,
          },
          fetchOptions,
        ),
      );
    },
    getWorkspace: async (
      bookId: string,
      requestOptions: RuntimeRequestOptions & { readonly chapters?: "metadata" } = {},
    ): Promise<RuntimeWorkspaceSnapshot> =>
      mapRuntimeWorkspaceSnapshot(
        await runtimeJson<unknown>(
          buildBookWorkspacePath(bookId) + (requestOptions.chapters === "metadata" ? "?chapters=metadata" : ""),
          { signal: requestOptions.signal },
          fetchOptions,
        ),
      ),
    createWorkspaceChapter: async (
      bookId: string,
      input: RuntimeWorkspaceChapterCreateInput = {},
    ): Promise<RuntimeWorkspaceResourceMutation> => {
      const title = input.title?.trim();
      if (input.title !== undefined && (!title || title.length > 200)) {
        throw new Error("章节标题必须为 1 到 200 个字符");
      }
      return mapRuntimeWorkspaceResourceMutation(
        await runtimeJson<unknown>(
          buildWorkspaceChapterPath(bookId),
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(title ? { title } : {}),
          },
          fetchOptions,
        ),
      );
    },
    saveWorkspaceResource: async (
      bookId: string,
      resourceId: string,
      content: string,
      requestOptions: RuntimeRequestOptions & { readonly expectedHash?: string; readonly expectedManuscriptId?: string | null } = {},
    ): Promise<RuntimeWorkspaceResourceMutation> => {
      if (typeof content !== "string" || content.length > 2_000_000) {
        throw new Error("章节正文必须为长度不超过 2000000 的字符串");
      }
      return mapRuntimeWorkspaceResourceMutation(
        await runtimeJson<unknown>(
          buildWorkspaceResourcePath(bookId, resourceId),
          {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ content, expectedHash: requestOptions.expectedHash, expectedManuscriptId: requestOptions.expectedManuscriptId }),
            signal: requestOptions.signal,
          },
          fetchOptions,
        ),
      );
    },
  };
}

export type RuntimeProductClient = ReturnType<
  typeof createRuntimeProductClient
>;
