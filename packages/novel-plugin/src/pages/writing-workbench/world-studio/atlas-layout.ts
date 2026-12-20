/**
 * 世界地图外壳的侧栏宽度规划、自由拖拽边界与按书/工作区持久化（纯函数 + 安全本地存储）。
 *
 * 外壳自带左侧地图目录（默认 196px）与右侧检查器（默认 264px），桌面端均支持可拖分隔条、
 * 方向键微调、双击/回车复位默认宽度、手动折叠与还原。
 *
 * 规则：
 * 1. 按工作区与书籍（workspace + bookId）只保存作者**主动**调整的宽度与开合偏好；
 * 2. 外壳变窄时先对侧栏做临时限宽，仍不足 ATLAS_MIN_CANVAS_WIDTH 时临时收起检查器、再收目录树；
 * 3. 临时窄屏限宽与临时自动收起**绝不写回**偏好存储，窗口重新拉宽或切书返回后按原偏好恢复；
 * 4. 作者在窄屏下手动点开的面板保留当前手动展开态，不会被同宽度的观察回调立刻收回。
 */

/** WorldMapTree 默认宽度（px）。 */
export const ATLAS_TREE_WIDTH = 196;
export const ATLAS_TREE_MIN_WIDTH = 156;
export const ATLAS_TREE_MAX_WIDTH = 380;

/** WorldAtlasInspector 默认宽度（px）。 */
export const ATLAS_INSPECTOR_WIDTH = 264;
export const ATLAS_INSPECTOR_MIN_WIDTH = 220;
export const ATLAS_INSPECTOR_MAX_WIDTH = 460;

/** 中央画布的最小可用宽度：能放下工具条与比例尺，地点标签不被裁断。 */
export const ATLAS_MIN_CANVAS_WIDTH = 480;

/** 默认目录树 + 默认检查器 + 最小画布：外壳低于这个宽度就放不下默认三栏。 */
export const ATLAS_COMFORTABLE_WIDTH = ATLAS_TREE_WIDTH + ATLAS_INSPECTOR_WIDTH + ATLAS_MIN_CANVAS_WIDTH;

/** 证据对照模式下右侧常驻分栏所需的最小容器宽度（最小画布 + 最小检查器）；不足时改用抽屉。 */
export const ATLAS_EVIDENCE_DOCK_MIN_WIDTH = ATLAS_MIN_CANVAS_WIDTH + ATLAS_INSPECTOR_MIN_WIDTH;

/** 键盘方向键单步调整像素；按住 Shift 翻倍。 */
export const ATLAS_RESIZE_STEP = 16;
export const ATLAS_RESIZE_FAST_STEP = 32;

export const ATLAS_LAYOUT_STORAGE_PREFIX = "novelfork:world-atlas-layout:v1:";
export const ATLAS_MODE_STORAGE_PREFIX = "novelfork:world-atlas-mode:v1:";

export type AtlasLayoutMode = "immersive" | "evidence";
export const DEFAULT_ATLAS_LAYOUT_MODE: AtlasLayoutMode = "immersive";

export interface AtlasSidePanels {
  readonly treeOpen: boolean;
  readonly inspectorOpen: boolean;
}

export interface AtlasSidePanelWidths {
  readonly treeWidth?: number;
  readonly inspectorWidth?: number;
}

export interface AtlasSidebarPreferences {
  readonly treeWidth: number;
  readonly inspectorWidth: number;
  readonly treeOpen: boolean;
  readonly inspectorOpen: boolean;
}

export interface AtlasManualOpenOverrides {
  readonly treeOpen?: boolean;
  readonly inspectorOpen?: boolean;
}

export interface ResolvedAtlasResponsiveLayout {
  readonly treeOpen: boolean;
  readonly inspectorOpen: boolean;
  readonly treeWidth: number;
  readonly inspectorWidth: number;
  readonly treeMinWidth: number;
  readonly treeMaxWidth: number;
  readonly inspectorMinWidth: number;
  readonly inspectorMaxWidth: number;
  readonly temporarilyClamped: boolean;
}

export const DEFAULT_ATLAS_SIDEBAR_PREFERENCES: AtlasSidebarPreferences = {
  treeWidth: ATLAS_TREE_WIDTH,
  inspectorWidth: ATLAS_INSPECTOR_WIDTH,
  treeOpen: true,
  inspectorOpen: true,
};

function clampInt(value: number, min: number, max: number): number {
  const hi = Math.max(min, max);
  return Math.min(hi, Math.max(min, Math.round(value)));
}

export function clampAtlasTreeWidth(width: number): number {
  if (!Number.isFinite(width)) return ATLAS_TREE_WIDTH;
  return clampInt(width, ATLAS_TREE_MIN_WIDTH, ATLAS_TREE_MAX_WIDTH);
}

export function clampAtlasInspectorWidth(width: number): number {
  if (!Number.isFinite(width)) return ATLAS_INSPECTOR_WIDTH;
  return clampInt(width, ATLAS_INSPECTOR_MIN_WIDTH, ATLAS_INSPECTOR_MAX_WIDTH);
}

export function inferAtlasWorkspaceScope(explicitScope?: string): string {
  if (explicitScope && explicitScope.trim()) return explicitScope.trim();
  if (typeof window !== "undefined" && typeof window.location?.pathname === "string") {
    if (window.location.pathname.includes("atlas-lab")) return "atlas-lab";
  }
  return "workbench";
}

export function resolveAtlasLayoutStorageKey(bookId: string | undefined, workspaceScope?: string): string {
  const scope = inferAtlasWorkspaceScope(workspaceScope);
  const safeBookId = bookId && bookId.trim() ? bookId.trim() : "default";
  return `${ATLAS_LAYOUT_STORAGE_PREFIX}${scope}:${safeBookId}`;
}

export function resolveAtlasModeStorageKey(bookId: string | undefined, workspaceScope?: string): string {
  const scope = inferAtlasWorkspaceScope(workspaceScope);
  const safeBookId = bookId && bookId.trim() ? bookId.trim() : "default";
  return `${ATLAS_MODE_STORAGE_PREFIX}${scope}:${safeBookId}`;
}

export function loadAtlasLayoutMode(
  bookId: string | undefined,
  workspaceScope?: string,
): AtlasLayoutMode {
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    if (!storage || typeof storage.getItem !== "function") return DEFAULT_ATLAS_LAYOUT_MODE;
    const raw = storage.getItem(resolveAtlasModeStorageKey(bookId, workspaceScope));
    if (raw === "evidence" || raw === "immersive") return raw;
    return DEFAULT_ATLAS_LAYOUT_MODE;
  } catch {
    return DEFAULT_ATLAS_LAYOUT_MODE;
  }
}

export function saveAtlasLayoutMode(
  bookId: string | undefined,
  mode: AtlasLayoutMode,
  workspaceScope?: string,
): void {
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    if (!storage || typeof storage.setItem !== "function") return;
    const normalized: AtlasLayoutMode = mode === "evidence" ? "evidence" : "immersive";
    storage.setItem(resolveAtlasModeStorageKey(bookId, workspaceScope), normalized);
  } catch {
    // 受限存储环境不阻断地图工作台交互
  }
}

export function loadAtlasSidebarPreferences(
  bookId: string | undefined,
  workspaceScope?: string,
): AtlasSidebarPreferences {
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    if (!storage || typeof storage.getItem !== "function") return DEFAULT_ATLAS_SIDEBAR_PREFERENCES;
    const raw = storage.getItem(resolveAtlasLayoutStorageKey(bookId, workspaceScope));
    if (!raw) return DEFAULT_ATLAS_SIDEBAR_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<AtlasSidebarPreferences> | null;
    if (!parsed || typeof parsed !== "object") return DEFAULT_ATLAS_SIDEBAR_PREFERENCES;
    return {
      treeWidth: typeof parsed.treeWidth === "number"
        ? clampAtlasTreeWidth(parsed.treeWidth)
        : ATLAS_TREE_WIDTH,
      inspectorWidth: typeof parsed.inspectorWidth === "number"
        ? clampAtlasInspectorWidth(parsed.inspectorWidth)
        : ATLAS_INSPECTOR_WIDTH,
      treeOpen: typeof parsed.treeOpen === "boolean" ? parsed.treeOpen : true,
      inspectorOpen: typeof parsed.inspectorOpen === "boolean" ? parsed.inspectorOpen : true,
    };
  } catch {
    return DEFAULT_ATLAS_SIDEBAR_PREFERENCES;
  }
}

export function saveAtlasSidebarPreferences(
  bookId: string | undefined,
  prefs: AtlasSidebarPreferences,
  workspaceScope?: string,
): void {
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    if (!storage || typeof storage.setItem !== "function") return;
    const normalized: AtlasSidebarPreferences = {
      treeWidth: clampAtlasTreeWidth(prefs.treeWidth),
      inspectorWidth: clampAtlasInspectorWidth(prefs.inspectorWidth),
      treeOpen: Boolean(prefs.treeOpen),
      inspectorOpen: Boolean(prefs.inspectorOpen),
    };
    storage.setItem(resolveAtlasLayoutStorageKey(bookId, workspaceScope), JSON.stringify(normalized));
  } catch {
    // 受限存储环境不阻断地图工作台交互
  }
}

export function atlasCanvasWidth(
  shellWidth: number,
  panels: AtlasSidePanels,
  widths?: AtlasSidePanelWidths,
): number {
  const treeW = widths?.treeWidth ?? ATLAS_TREE_WIDTH;
  const inspectorW = widths?.inspectorWidth ?? ATLAS_INSPECTOR_WIDTH;
  return shellWidth
    - (panels.treeOpen ? treeW : 0)
    - (panels.inspectorOpen ? inspectorW : 0);
}

/**
 * 给定外壳宽度与当前开合，返回保证画布可用宽度的开合方案（只会收，不会自动展开）。
 * 宽度未知（≤0，如未布局 / jsdom）时原样返回。
 */
export function planAtlasSidePanels(
  shellWidth: number,
  panels: AtlasSidePanels,
  widths?: AtlasSidePanelWidths,
): AtlasSidePanels {
  if (!Number.isFinite(shellWidth) || shellWidth <= 0) return panels;
  let next = panels;
  if (atlasCanvasWidth(shellWidth, next, widths) < ATLAS_MIN_CANVAS_WIDTH && next.inspectorOpen) {
    next = { ...next, inspectorOpen: false };
  }
  if (atlasCanvasWidth(shellWidth, next, widths) < ATLAS_MIN_CANVAS_WIDTH && next.treeOpen) {
    next = { ...next, treeOpen: false };
  }
  return next;
}

/**
 * 根据当前外壳实测宽度与作者持久偏好，计算实际渲染的开合态、显示宽度及可拖拽上下限。
 * 窄屏下的临时压缩或临时收起均由纯函数即时派生，不会覆盖 `preferred`。
 */
export function resolveAtlasResponsiveLayout(
  shellWidth: number,
  preferred: AtlasSidebarPreferences,
  manualOverrides?: AtlasManualOpenOverrides,
): ResolvedAtlasResponsiveLayout {
  const prefTreeW = clampAtlasTreeWidth(preferred.treeWidth);
  const prefInspW = clampAtlasInspectorWidth(preferred.inspectorWidth);

  if (!Number.isFinite(shellWidth) || shellWidth <= 0) {
    return {
      treeOpen: manualOverrides?.treeOpen ?? preferred.treeOpen,
      inspectorOpen: manualOverrides?.inspectorOpen ?? preferred.inspectorOpen,
      treeWidth: prefTreeW,
      inspectorWidth: prefInspW,
      treeMinWidth: ATLAS_TREE_MIN_WIDTH,
      treeMaxWidth: ATLAS_TREE_MAX_WIDTH,
      inspectorMinWidth: ATLAS_INSPECTOR_MIN_WIDTH,
      inspectorMaxWidth: ATLAS_INSPECTOR_MAX_WIDTH,
      temporarilyClamped: false,
    };
  }

  const sideBudget = Math.max(0, Math.floor(shellWidth - ATLAS_MIN_CANVAS_WIDTH));
  let treeOpen = manualOverrides?.treeOpen ?? preferred.treeOpen;
  let inspectorOpen = manualOverrides?.inspectorOpen ?? preferred.inspectorOpen;

  // 若两栏最小宽度之和仍挤占最小画布，则先临时收起检查器、再临时收起目录树（尊重窄屏手动强制展开）
  const minNeeded = (openTree: boolean, openInsp: boolean) =>
    (openTree ? ATLAS_TREE_MIN_WIDTH : 0) + (openInsp ? ATLAS_INSPECTOR_MIN_WIDTH : 0);

  if (minNeeded(treeOpen, inspectorOpen) > sideBudget && inspectorOpen && manualOverrides?.inspectorOpen !== true) {
    inspectorOpen = false;
  }
  if (minNeeded(treeOpen, inspectorOpen) > sideBudget && treeOpen && manualOverrides?.treeOpen !== true) {
    treeOpen = false;
  }

  let treeWidth = prefTreeW;
  let inspectorWidth = prefInspW;

  if (treeOpen && inspectorOpen) {
    if (treeWidth + inspectorWidth > sideBudget) {
      inspectorWidth = Math.max(ATLAS_INSPECTOR_MIN_WIDTH, sideBudget - treeWidth);
      if (treeWidth + inspectorWidth > sideBudget) {
        treeWidth = Math.max(ATLAS_TREE_MIN_WIDTH, sideBudget - inspectorWidth);
      }
    }
  } else if (treeOpen) {
    if (treeWidth > sideBudget && sideBudget >= ATLAS_TREE_MIN_WIDTH) {
      treeWidth = sideBudget;
    }
  } else if (inspectorOpen) {
    if (inspectorWidth > sideBudget && sideBudget >= ATLAS_INSPECTOR_MIN_WIDTH) {
      inspectorWidth = sideBudget;
    }
  }

  const treeMaxWidth = clampInt(
    sideBudget - (inspectorOpen ? inspectorWidth : 0),
    ATLAS_TREE_MIN_WIDTH,
    ATLAS_TREE_MAX_WIDTH,
  );
  const inspectorMaxWidth = clampInt(
    sideBudget - (treeOpen ? treeWidth : 0),
    ATLAS_INSPECTOR_MIN_WIDTH,
    ATLAS_INSPECTOR_MAX_WIDTH,
  );

  treeWidth = clampInt(treeWidth, ATLAS_TREE_MIN_WIDTH, treeMaxWidth);
  inspectorWidth = clampInt(inspectorWidth, ATLAS_INSPECTOR_MIN_WIDTH, inspectorMaxWidth);

  const temporarilyClamped =
    treeOpen !== preferred.treeOpen
    || inspectorOpen !== preferred.inspectorOpen
    || (treeOpen && treeWidth !== prefTreeW)
    || (inspectorOpen && inspectorWidth !== prefInspW);

  return {
    treeOpen,
    inspectorOpen,
    treeWidth,
    inspectorWidth,
    treeMinWidth: ATLAS_TREE_MIN_WIDTH,
    treeMaxWidth,
    inspectorMinWidth: ATLAS_INSPECTOR_MIN_WIDTH,
    inspectorMaxWidth,
    temporarilyClamped,
  };
}
