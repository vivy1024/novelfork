import type { DissectChapterTarget } from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench";
import { isRuntimePageSection, type RuntimePageSection } from "../runtime/runtime-page-sections";

export const STUDIO_NEXT_BASE_PATH = "/next";

export const BOOK_WORKBENCH_ZONES = [
  "lore",
  "outline",
  "write",
  "workflow",
  "dissect",
  "settings",
] as const;

export type BookWorkbenchZone = (typeof BOOK_WORKBENCH_ZONES)[number];

export function isBookWorkbenchZone(value: string | null | undefined): value is BookWorkbenchZone {
  return value != null && (BOOK_WORKBENCH_ZONES as readonly string[]).includes(value);
}

export type ShellRoute =
  | { readonly kind: "home" }
  | { readonly kind: "narrator"; readonly sessionId: string }
  /** `create`：进书架后直接打开「新建作品」对话框（侧栏「+ 新建作品」）。 */
  | { readonly kind: "books"; readonly create?: boolean }
  | { readonly kind: "book"; readonly bookId: string; readonly panel?: "settings"; readonly zone?: BookWorkbenchZone; readonly dissectMode?: "practice"; readonly dissectDocPath?: string }
  | { readonly kind: "sessions"; readonly create?: boolean }
  | RuntimePageRoute
  | RoutinesPanelRoute
  /** 目标缺省时沿用书签，显式为 null 表示参数无效，只显示书架。 */
  | { readonly kind: "dissect"; readonly dissectDocPath?: string; readonly dissectTarget?: DissectChapterTarget | null }
  | { readonly kind: "market" };

/**
 * 嵌入的 Runtime 原页（搜索、套路、知识库、定时任务、学习）。`path` 是 Runtime 路径（含查询串），
 * 缺省为入口根路径；Studio 地址是 `/next` + 这个路径。
 */
export type RuntimePageRoute = {
  readonly [Section in RuntimePageSection]: { readonly kind: Section; readonly path?: string };
}[RuntimePageSection];

/**
 * 套路页里 NovelFork 自己的面板：`/next/routines/novelfork/<面板>`。
 *
 * 目前只有「工作流」（按书管理写章流程）。曾经的「本书设置」面板已删，老地址收回套路页本身。
 */
export const ROUTINES_NOVEL_PANEL_SEGMENT = "novelfork";

export const ROUTINES_NOVEL_PANELS = ["workflows"] as const;
export type RoutinesNovelPanel = (typeof ROUTINES_NOVEL_PANELS)[number];

export type RoutinesPanelRoute = { readonly kind: "routines"; readonly panel: RoutinesNovelPanel };

/**
 * 旧的 Studio 设置面板地址（段名即原面板 id）映射到产品侧栏页的 Runtime 路径。
 */
export const LEGACY_SETTINGS_HOST_PATHS: Readonly<Record<string, string>> = {
  embedding: "/settings/host/embedding",
};

/**
 * 旧版设置子页地址（`/next/settings/<section>`）到 Runtime 设置路径的映射；
 * 没列在表里的段与 Runtime 设置子路径同名，直接直通。
 */
export const LEGACY_SETTINGS_SECTION_PATHS: Readonly<Record<string, string>> = {
  agents: "/settings/agent",
  "agent-hardening": "/settings/agent",
  "custom-subagents": "/settings/agent",
  mcp: "/settings/agent",
  skills: "/settings/agent",
  data: "/settings/storage",
  resources: "/settings/runtime",
  monitoring: "/settings/runtime",
  history: "/settings/models",
  config: "/settings/models",
};

/** 某个原页入口的路由；`path` 缺省为入口根路径。 */
export function runtimePageRoute(section: RuntimePageSection, path?: string): RuntimePageRoute {
  // 旧的全局选书入口没有可信的当前书籍，回到设置首页，不根据地址或最近访问猜书。
  if (section === "settings" && path && /^\/settings\/host\/book-runtime(?:[/?#]|$)/u.test(path)) {
    return { kind: "settings" };
  }
  // section 是入口联合类型，逐个入口展开的对象类型 TypeScript 推不出来，这里一次性收窄。
  return (path === undefined ? { kind: section } : { kind: section, path }) as RuntimePageRoute;
}

/** 套路入口：只有 Runtime 原页一层（按书的设置已归写作台 › 本书设置）。 */
export type RoutinesRoute = Extract<ShellRoute, { readonly kind: "routines" }>;

function isRoutinesNovelPanel(value: string | undefined): value is RoutinesNovelPanel {
  return value !== undefined && (ROUTINES_NOVEL_PANELS as readonly string[]).includes(value);
}

/** 设置入口：Runtime 原页（带 Runtime 子路径）；产品设置并入其侧栏，不另设地址。 */
export type SettingsRoute = Extract<ShellRoute, { readonly kind: "settings" }>;

export type ShellRouteKind = ShellRoute["kind"];

export interface ShellBookItem {
  readonly id: string;
  readonly title: string;
  /**
   * The Runtime project this book is bound to, when provisioning has got that far.
   *
   * Carried through so the writing workbench can embed Runtime's own project settings
   * for this book; it grants nothing by itself.
   */
  readonly runtimeProjectId?: string | null;
  /** 旧稿导入尚未「完成导入」时的任务 ID。 */
  readonly manuscriptImportJobId?: string;
  readonly platform?: string;
  readonly chapterWordCount?: number;
  readonly language?: "zh" | "en";
  readonly updatedAt?: string;
}

export interface ShellSessionItem {
  readonly id: string;
  readonly title: string;
  readonly status: "active" | "archived";
  readonly projectId?: string;
  readonly projectName?: string;
  readonly canSend?: boolean;
  readonly agentId?: string;
  readonly lastModified?: string;
  readonly unread?: boolean;
  readonly working?: boolean;
  readonly pinned?: boolean;
}

export interface ShellRecentTabItem {
  // Mirrors Runtime's persisted RecentTabType. "group" is retained for data
  // compatibility with historical recent-tab rows only — the group chat feature
  // is gone and the shell exposes no route or nav entry for it.
  readonly type: "chapter" | "narrator" | "project" | "workspace" | "subagent" | "group";
  readonly id: string;
  readonly narratorId?: string;
  readonly title: string;
  readonly status?: string;
  readonly substatus?: readonly string[];
  readonly lastVisitedAt: number;
  readonly pinned?: boolean;
}

export function recentTabNarratorId(tab: ShellRecentTabItem): string | null {
  if (tab.type === "chapter") return tab.narratorId ?? null;
  if (tab.type === "narrator" || tab.type === "subagent") return tab.id;
  return null;
}

export function recentTabKey(tab: Pick<ShellRecentTabItem, "type" | "id">): string {
  return `${tab.type}:${tab.id}`;
}

export type ShellNavItem =
  | { readonly id: string; readonly label: string; readonly group: "books"; readonly route: Extract<ShellRoute, { kind: "book" }> }
  | { readonly id: string; readonly label: string; readonly group: "narrators"; readonly route: Extract<ShellRoute, { kind: "narrator" }>; readonly unread?: boolean; readonly working?: boolean; readonly pinned?: boolean }
  | { readonly id: string; readonly label: string; readonly group: "global"; readonly route: ShellRoute };

function normalizePathname(pathname: string): string {
  const pathOnly = pathname.split(/[?#]/, 1)[0] || "/";
  const withLeadingSlash = pathOnly.startsWith("/") ? pathOnly : `/${pathOnly}`;
  return withLeadingSlash.length > 1 ? withLeadingSlash.replace(/\/+$/, "") : withLeadingSlash;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment);
}

function shellSearch(href: string): URLSearchParams {
  const [pathAndSearch] = href.split("#", 1);
  const queryIndex = pathAndSearch.indexOf("?");
  return new URLSearchParams(queryIndex >= 0 ? pathAndSearch.slice(queryIndex) : "");
}

/** `href` 可带查询串与锚点；Runtime 原页的后缀原样转交。 */
export function parseShellRoute(href = globalThis.location?.pathname ?? STUDIO_NEXT_BASE_PATH): ShellRoute {
  const normalized = normalizePathname(href);
  const parts = normalized.split("/").filter(Boolean);
  if (parts[0] !== STUDIO_NEXT_BASE_PATH.slice(1)) return { kind: "home" };

  const [, section, id] = parts;
  if (!section) return { kind: "home" };
  // `/next/routines/novelfork/<面板>`：NovelFork 面板；已删面板的老地址收回套路页本身。
  if (section === "routines" && id === ROUTINES_NOVEL_PANEL_SEGMENT) {
    const panel = parts[3] ? decodeSegment(parts[3]) : undefined;
    return isRoutinesNovelPanel(panel) ? { kind: "routines", panel } : { kind: "routines" };
  }
  if (section === "settings") {
    const decodedId = id ? decodeSegment(id) : undefined;
    const legacyHostPath = decodedId ? LEGACY_SETTINGS_HOST_PATHS[decodedId] : undefined;
    if (legacyHostPath !== undefined) {
      const suffix = href.slice(href.search(/[?#]|$/u));
      return runtimePageRoute("settings", `${legacyHostPath}${suffix}`);
    }
    const legacyPath = decodedId ? LEGACY_SETTINGS_SECTION_PATHS[decodedId] : undefined;
    if (legacyPath !== undefined) {
      const suffix = href.slice(href.search(/[?#]|$/u));
      return runtimePageRoute("settings", `${legacyPath}${suffix}`);
    }
    const suffix = href.slice(href.search(/[?#]|$/u));
    const runtimePath = `/${parts.slice(1).join("/")}${suffix}`;
    return runtimePageRoute("settings", runtimePath === "/settings" ? undefined : runtimePath);
  }
  if (isRuntimePageSection(section)) {
    const suffix = href.slice(href.search(/[?#]|$/u));
    const runtimePath = `/${parts.slice(1).join("/")}${suffix}`;
    return runtimePageRoute(section, runtimePath === `/${section}` ? undefined : runtimePath);
  }
  if (section === "narrators" && id) return { kind: "narrator", sessionId: decodeSegment(id) };
  if (section === "books" && !id) {
    const queryIndex = href.indexOf("?");
    const search = queryIndex >= 0 ? href.slice(queryIndex).split("#", 1)[0] : "";
    return search && new URLSearchParams(search).get("create") === "1" ? { kind: "books", create: true } : { kind: "books" };
  }
  if (section === "books" && id) {
    const params = shellSearch(href);
    const panelParam = params.get("panel");
    const zoneParam = params.get("zone");
    const isDissect = zoneParam === "dissect" && panelParam !== "settings";
    const isPractice = isDissect && params.get("mode") === "practice";
    const dissectDocPath = isDissect && !isPractice ? params.get("doc") : null;
    return {
      kind: "book",
      bookId: decodeSegment(id),
      ...(panelParam === "settings" ? { panel: "settings" as const } : {}),
      ...(isBookWorkbenchZone(zoneParam) && zoneParam !== "write" ? { zone: zoneParam } : {}),
      ...(isPractice ? { dissectMode: "practice" as const } : {}),
      ...(dissectDocPath?.trim() ? { dissectDocPath } : {}),
    };
  }
  if (section === "sessions") return { kind: "sessions", ...(id === "new" ? { create: true } : {}) };
  if (section === "dissect") {
    const params = shellSearch(href);
    const dissectDocPath = params.get("doc");
    if (dissectDocPath?.trim()) return { kind: "dissect", dissectDocPath };
    const fields = ["slug", "kind", "ordinal"];
    if (!fields.some((name) => params.has(name))) return { kind: "dissect" };
    const slug = params.get("slug");
    const kind = params.get("kind");
    const rawOrdinal = params.get("ordinal") ?? "";
    const ordinal = Number(rawOrdinal);
    if (fields.every((name) => params.getAll(name).length === 1)
      && slug?.trim() && !/[\\/\uFFFD]/u.test(slug)
      && (kind === "novel" || kind === "knowledge")
      && /^[1-9]\d*$/u.test(rawOrdinal) && Number.isSafeInteger(ordinal)) {
      return { kind: "dissect", dissectTarget: { slug, kind, ordinal } };
    }
    return { kind: "dissect", dissectTarget: null };
  }
  if (section === "market") return { kind: "market" };
  return { kind: "home" };
}

export function toShellPath(route: ShellRoute): string {
  switch (route.kind) {
    case "narrator":
      return `${STUDIO_NEXT_BASE_PATH}/narrators/${encodeSegment(route.sessionId)}`;
    case "books":
      return route.create ? `${STUDIO_NEXT_BASE_PATH}/books?create=1` : `${STUDIO_NEXT_BASE_PATH}/books`;
    case "book": {
      const base = `${STUDIO_NEXT_BASE_PATH}/books/${encodeSegment(route.bookId)}`;
      if (route.panel === "settings" || route.zone === "settings") {
        return route.panel === "settings" && !route.zone
          ? `${base}?panel=settings`
          : `${base}?zone=settings`;
      }
      if (route.zone === "dissect") {
        const url = `${base}?zone=dissect`;
        if (route.dissectMode === "practice") return `${url}&mode=practice`;
        return route.dissectDocPath?.trim() ? `${url}&doc=${encodeSegment(route.dissectDocPath)}` : url;
      }
      if (route.zone && route.zone !== "write") {
        return `${base}?zone=${encodeSegment(route.zone)}`;
      }
      return base;
    }
    case "sessions":
      return route.create ? `${STUDIO_NEXT_BASE_PATH}/sessions/new` : `${STUDIO_NEXT_BASE_PATH}/sessions`;
    case "routines":
      if ("panel" in route) return `${STUDIO_NEXT_BASE_PATH}/routines/${ROUTINES_NOVEL_PANEL_SEGMENT}/${route.panel}`;
      return `${STUDIO_NEXT_BASE_PATH}${route.path ?? "/routines"}`;
    case "settings":
      return `${STUDIO_NEXT_BASE_PATH}${route.path ?? "/settings"}`;
    case "search":
    case "knowledge":
    case "scheduled-tasks":
    case "learn":
      return `${STUDIO_NEXT_BASE_PATH}${route.path ?? `/${route.kind}`}`;
    case "dissect": {
      const base = `${STUDIO_NEXT_BASE_PATH}/dissect`;
      if (route.dissectDocPath?.trim()) return `${base}?doc=${encodeSegment(route.dissectDocPath)}`;
      if (!route.dissectTarget) return base;
      const { slug, kind, ordinal } = route.dissectTarget;
      return `${base}?slug=${encodeSegment(slug)}&kind=${kind}&ordinal=${ordinal}`;
    }
    case "market":
      return `${STUDIO_NEXT_BASE_PATH}/market`;
    case "home":
    default:
      return STUDIO_NEXT_BASE_PATH;
  }
}

export function getShellNavItems({
  books,
  sessions,
}: {
  readonly books: readonly ShellBookItem[];
  readonly sessions: readonly ShellSessionItem[];
}): ShellNavItem[] {
  return [
    ...books.map((book) => ({ id: `book:${book.id}`, label: book.title, group: "books" as const, route: { kind: "book" as const, bookId: book.id } })),
    ...sessions
      .filter((session) => session.status === "active" && !session.projectId)
      .slice()
      .sort((a, b) => (a.pinned === b.pinned ? 0 : a.pinned ? -1 : 1))
      .map((session) => ({ id: `narrator:${session.id}`, label: session.title, group: "narrators" as const, route: { kind: "narrator" as const, sessionId: session.id }, unread: session.unread, working: session.working, pinned: session.pinned })),
    { id: "search", label: "搜索", group: "global", route: { kind: "search" } },
    { id: "routines", label: "套路", group: "global", route: { kind: "routines" } },
    { id: "knowledge", label: "知识库", group: "global", route: { kind: "knowledge" } },
    { id: "scheduled-tasks", label: "定时任务", group: "global", route: { kind: "scheduled-tasks" } },
    { id: "learn", label: "学习", group: "global", route: { kind: "learn" } },
    { id: "market", label: "市场", group: "global", route: { kind: "market" } },
    { id: "settings", label: "设置", group: "global", route: { kind: "settings" } },
  ];
}

export function isShellNavItemActive(item: ShellNavItem, route: ShellRoute): boolean {
  if (item.route.kind !== route.kind) return false;
  if (item.route.kind === "book" && route.kind === "book") return item.route.bookId === route.bookId;
  if (item.route.kind === "narrator" && route.kind === "narrator") return item.route.sessionId === route.sessionId;
  return true;
}
