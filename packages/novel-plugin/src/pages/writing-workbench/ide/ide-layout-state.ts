export interface IdeLayoutSizes {
  readonly sidebar: number;
  readonly editor: number;
  readonly chat: number;
}

export interface IdePanePreferences {
  readonly sidebar?: boolean;
  readonly chat?: boolean;
  readonly railCollapsed?: boolean;
}

export interface IdeLayoutStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
}

const STORAGE_PREFIX = "nf:ide-layout:v1:";
/**
 * 对话栏（叙述者 composer 所在）的最小宽度。
 *
 * 不能凭手感定：1280px 屏幕上容器只剩 1030px（扣掉 250px 壳层侧栏），三栏并排时对话栏会被压到下限。
 * 实测（T-27，1280px 视口）内容盒 = 面板宽 - 247，而占位文字「发送消息...」自然宽 66.1px，
 * 要单行放下内容盒须 ≥ 66.1，故面板最小宽须 ≥ 313.1 → 取 320（同时等于 FALLBACK_SIZES.chat）。
 * 低于此值时输入框内容盒为 0，占位文字逐字换行、发送按钮被裁掉（下限 200 时实测溢出 31px）。
 */
export const IDE_CHAT_PANE_MIN_WIDTH = 320;
export const IDE_SIDEBAR_MIN_WIDTH = 150;
export const IDE_SIDEBAR_DEFAULT_WIDTH = 260;
export const IDE_EDITOR_MIN_WIDTH = 220;
/** 非用户主动拖拽时为正文稿纸保留的舒适宽度，确保 1024px/1100px 下实际正文段宽 ≥ 360px。 */
export const IDE_DRAFT_COMFORTABLE_MIN_WIDTH = 440;

const MIN_SIZES: IdeLayoutSizes = {
  sidebar: IDE_SIDEBAR_MIN_WIDTH,
  editor: IDE_EDITOR_MIN_WIDTH,
  chat: IDE_CHAT_PANE_MIN_WIDTH,
};
// 侧栏默认 260：220 时页头标题、用途句与页签都被挤（1280 视口下编辑区仍有约 450px）。
const FALLBACK_SIZES: IdeLayoutSizes = {
  sidebar: IDE_SIDEBAR_DEFAULT_WIDTH,
  editor: 800,
  chat: IDE_CHAT_PANE_MIN_WIDTH,
};

/** 工作台容器宽度：三栏都能摊开。 */
export const IDE_COMFORTABLE_MIN_WIDTH = 1100;
/** 工作台容器宽度：只留侧栏+编辑器，对话栏先收起。 */
export const IDE_COMPACT_MIN_WIDTH = 780;

export type IdeLayoutMode = "comfortable" | "compact" | "narrow";

export interface IdePaneVisibility {
  readonly sidebar: boolean;
  readonly chat: boolean;
}

/**
 * 按工作台容器宽度（不含 Studio 壳层侧栏）决定三栏模式。
 * 窄屏不改 Allotment 结构，只折叠 pane：顶栏提供目录与陪写入口，点击按需覆盖展开。
 */
export function ideLayoutModeFromWidth(width: number): IdeLayoutMode {
  if (!Number.isFinite(width) || width <= 0) return "comfortable";
  if (width < IDE_COMPACT_MIN_WIDTH) return "narrow";
  if (width < IDE_COMFORTABLE_MIN_WIDTH) return "compact";
  return "comfortable";
}

export function defaultIdePaneVisibility(mode: IdeLayoutMode): IdePaneVisibility {
  switch (mode) {
    case "narrow":
      return { sidebar: false, chat: false };
    case "compact":
      return { sidebar: true, chat: false };
    case "comfortable":
      return { sidebar: true, chat: true };
  }
}

/**
 * 结合按书保存的桌面显隐偏好与当前响应式断点：
 * - narrow：始终默认收起覆盖层，不遮挡稿纸，也不覆盖桌面偏好；
 * - compact（780..1099，含 1024）：保留侧栏偏好，陪写默认按需召回以免挤压稿纸；
 * - comfortable（≥1100）：按书恢复侧栏与陪写的显隐偏好。
 */
export function resolveIdePaneVisibility(
  mode: IdeLayoutMode,
  preferences?: IdePanePreferences,
): IdePaneVisibility {
  switch (mode) {
    case "narrow":
      return { sidebar: false, chat: false };
    case "compact":
      return { sidebar: preferences?.sidebar ?? true, chat: false };
    case "comfortable":
      return {
        sidebar: preferences?.sidebar ?? true,
        chat: preferences?.chat ?? true,
      };
  }
}

/** 手机/极窄窗：侧栏和对话改成盖在编辑器上，不挤 Allotment。 */
export function idePanesUseOverlay(mode: IdeLayoutMode): boolean {
  return mode === "narrow";
}

/** 工作台路由下壳层默认收成 48px 图标栏，其它路由仍是 250px 展开侧栏。 */
export const IDE_SHELL_RAIL_COLLAPSED_WIDTH = 48;
export const IDE_SHELL_RAIL_EXPANDED_WIDTH = 250;

/** 首屏估算：md 以上扣掉壳层侧栏（单书全幅模式下传 0），避免首屏模式与实测跳变。 */
export function initialIdeLayoutMode(
  viewportWidth = typeof window === "undefined" ? IDE_COMFORTABLE_MIN_WIDTH : window.innerWidth,
  shellRailWidth = IDE_SHELL_RAIL_COLLAPSED_WIDTH,
): IdeLayoutMode {
  const shellRail = viewportWidth >= 768 ? shellRailWidth : 0;
  return ideLayoutModeFromWidth(viewportWidth - shellRail);
}

function storageKey(bookId: string): string {
  return `${STORAGE_PREFIX}${bookId}`;
}

function browserStorage(): IdeLayoutStorage | undefined {
  return typeof globalThis.localStorage === "undefined" ? undefined : globalThis.localStorage;
}

function finitePositive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function clampSize(value: unknown, minimum: number, fallback: number): number {
  const parsed = finitePositive(value) ?? fallback;
  return Math.max(minimum, Math.round(parsed));
}

/**
 * 兼容旧版三栏数组 `[sidebar, editor, chat]`、外层两栏 Allotment 数组 `[sidebar, editor]`
 * 以及对象结构 `{ sidebar, editor, chat }`。
 */
export function normalizeIdeLayoutSizes(value: unknown, fallback: IdeLayoutSizes = FALLBACK_SIZES): IdeLayoutSizes {
  if (Array.isArray(value)) {
    if (value.length < 2) return fallback;
    return {
      sidebar: clampSize(value[0], MIN_SIZES.sidebar, fallback.sidebar),
      editor: clampSize(value[1], MIN_SIZES.editor, fallback.editor),
      chat: value.length >= 3 ? clampSize(value[2], MIN_SIZES.chat, fallback.chat) : clampSize(fallback.chat, MIN_SIZES.chat, FALLBACK_SIZES.chat),
    };
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if ("sidebar" in record || "editor" in record || "chat" in record) {
      return {
        sidebar: clampSize(record.sidebar, MIN_SIZES.sidebar, fallback.sidebar),
        editor: clampSize(record.editor, MIN_SIZES.editor, fallback.editor),
        chat: clampSize(record.chat, MIN_SIZES.chat, fallback.chat),
      };
    }
  }
  return fallback;
}

export function ideLayoutSizesToArray(sizes: IdeLayoutSizes): number[] {
  return [sizes.sidebar, sizes.editor, sizes.chat];
}

/** 外层 Allotment 实际只承载「目录 + 中栏」两栏（右栏由 CompanionRail 独立记忆与拖拽）。 */
export function ideOuterLayoutSizesToArray(sizes: Pick<IdeLayoutSizes, "sidebar" | "editor">): [number, number] {
  return [
    clampSize(sizes.sidebar, MIN_SIZES.sidebar, FALLBACK_SIZES.sidebar),
    clampSize(sizes.editor, MIN_SIZES.editor, FALLBACK_SIZES.editor),
  ];
}

/**
 * 根据外层两栏容器实时宽度计算展示尺寸（不改写持久化的用户偏好）：
 * - 常规/缩窗场景优先保证中栏至少有 `minimumDraftWidth`（默认 440px），避免旧宽侧栏挤压稿纸；
 * - 桌面端作者主动拖宽侧栏时传入 `manualSidebarWidth`，允许按 `IDE_EDITOR_MIN_WIDTH` 自由压窄。
 */
export function resolveOuterPaneSizes(
  preferredSidebar: number,
  containerWidth: number | null | undefined,
  options?: {
    readonly minimumDraftWidth?: number;
    readonly manualSidebarWidth?: number | null;
    readonly fallbackEditor?: number;
  },
): [number, number] {
  const baseSidebar = clampSize(preferredSidebar, MIN_SIZES.sidebar, FALLBACK_SIZES.sidebar);
  const fallbackEditor = clampSize(options?.fallbackEditor, MIN_SIZES.editor, FALLBACK_SIZES.editor);
  if (typeof containerWidth !== "number" || !Number.isFinite(containerWidth) || containerWidth <= 0) {
    return [baseSidebar, fallbackEditor];
  }
  const total = Math.floor(containerWidth);
  if (typeof options?.manualSidebarWidth === "number" && Number.isFinite(options.manualSidebarWidth)) {
    const hardMax = Math.max(MIN_SIZES.sidebar, total - MIN_SIZES.editor);
    const sidebar = Math.min(hardMax, Math.max(MIN_SIZES.sidebar, Math.round(options.manualSidebarWidth)));
    return [sidebar, Math.max(MIN_SIZES.editor, total - sidebar)];
  }
  const minDraft = options?.minimumDraftWidth ?? IDE_DRAFT_COMFORTABLE_MIN_WIDTH;
  const maxSidebar = Math.max(MIN_SIZES.sidebar, total - minDraft);
  const sidebar = Math.min(maxSidebar, baseSidebar);
  return [sidebar, Math.max(MIN_SIZES.editor, total - sidebar)];
}

/**
 * Allotment reports a hidden pane as zero in some visibility transitions.
 * Preserve the last valid width instead of persisting that transient zero.
 */
export function mergeIdeLayoutSizes(
  next: readonly number[],
  previous: IdeLayoutSizes,
): IdeLayoutSizes {
  const s0 = typeof next[0] === "number" && next[0] > 0 ? next[0] : previous.sidebar;
  const s1 = typeof next[1] === "number" && next[1] > 0 ? next[1] : previous.editor;
  const s2 = typeof next[2] === "number" && next[2] > 0 ? next[2] : previous.chat;
  return normalizeIdeLayoutSizes([s0, s1, s2], previous);
}

interface StoredIdeLayoutPayload {
  readonly version?: number;
  readonly sizes?: unknown;
  readonly panes?: unknown;
}

function readStoredPayload(bookId: string, storage: IdeLayoutStorage | undefined): StoredIdeLayoutPayload | null {
  try {
    if (!storage) return null;
    const raw = storage.getItem(storageKey(bookId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as StoredIdeLayoutPayload) : null;
  } catch {
    return null;
  }
}

function normalizePanePreferences(value: unknown): IdePanePreferences {
  if (!value || typeof value !== "object") return {};
  const record = value as Record<string, unknown>;
  return {
    ...(typeof record.sidebar === "boolean" ? { sidebar: record.sidebar } : {}),
    ...(typeof record.chat === "boolean" ? { chat: record.chat } : {}),
    ...(typeof record.railCollapsed === "boolean" ? { railCollapsed: record.railCollapsed } : {}),
  };
}

export function loadIdeLayoutSizes(
  bookId: string,
  fallback: IdeLayoutSizes = FALLBACK_SIZES,
  storage: IdeLayoutStorage | undefined = browserStorage(),
): IdeLayoutSizes {
  const payload = readStoredPayload(bookId, storage);
  if (!payload) return fallback;
  return normalizeIdeLayoutSizes(payload.sizes, fallback);
}

export function saveIdeLayoutSizes(
  bookId: string,
  sizes: IdeLayoutSizes,
  storage: IdeLayoutStorage | undefined = browserStorage(),
): void {
  try {
    if (!storage) return;
    const existing = readStoredPayload(bookId, storage);
    const panes = normalizePanePreferences(existing?.panes);
    const hasPanes = Object.keys(panes).length > 0;
    storage.setItem(
      storageKey(bookId),
      JSON.stringify({
        version: 1,
        sizes: ideLayoutSizesToArray(sizes),
        ...(hasPanes ? { panes } : {}),
      }),
    );
  } catch {
    // Layout persistence is best effort and must never block the workbench.
  }
}

export function loadIdePanePreferences(
  bookId: string,
  storage: IdeLayoutStorage | undefined = browserStorage(),
): IdePanePreferences {
  const payload = readStoredPayload(bookId, storage);
  return normalizePanePreferences(payload?.panes);
}

export function saveIdePanePreferences(
  bookId: string,
  preferences: IdePanePreferences,
  storage: IdeLayoutStorage | undefined = browserStorage(),
): void {
  try {
    if (!storage) return;
    const existing = readStoredPayload(bookId, storage);
    const merged: IdePanePreferences = {
      ...normalizePanePreferences(existing?.panes),
      ...preferences,
    };
    const sizes = normalizeIdeLayoutSizes(existing?.sizes, FALLBACK_SIZES);
    storage.setItem(
      storageKey(bookId),
      JSON.stringify({
        version: 1,
        sizes: ideLayoutSizesToArray(sizes),
        panes: merged,
      }),
    );
  } catch {
    // Layout persistence is best effort and must never block the workbench.
  }
}

export const IDE_LAYOUT_FALLBACK_SIZES = FALLBACK_SIZES;
