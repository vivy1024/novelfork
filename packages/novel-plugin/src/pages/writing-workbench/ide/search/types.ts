/**
 * A3 统一搜索（Unified Search）类型与接入契约
 *
 * 严格遵循单一权威源与可信书籍绑定原则：
 * - 本书全文与领域检索走服务端 `GET /api/books/:bookId/search?q=...&offset=0&limit=30`
 * - Runtime 原生检索走 `GET /api/search?sections=sessions` 或 `knowledge`
 * - 本书会话仅按真实 `GET /api/books/:bookId/narrators` 返回的绑定列表过滤，绝不自行拼装 projectId 或猜测归属
 * - 跨书检索必须由作者显式开启，并逐书请求 `/api/books/:bookId/...` 接受服务端逐书鉴权
 */
import type { PaletteCommand } from "../command-palette";
import type { ViewId } from "../use-panel-manager";

/** 面板顶层模式：统一搜索 / 快速打开文件 / 命令面板 */
export type UnifiedSearchMode = "search" | "files" | "commands";

/** 作品范围模式：默认仅当前作品；跨作品须显式切换 */
export type SearchScopeMode = "current-book" | "cross-book";

/** 服务端单书搜索结果类别 */
export type BookSearchItemKind = "chapter" | "entry" | "memory" | "map" | "media";

/** `GET /api/books/:bookId/search` 单条命中契约 */
export interface BookSearchItem {
  kind: BookSearchItemKind;
  id: string;
  title: string;
  snippet: string;
  chapterNumber?: number;
  offset?: number;
  category?: string;
}

/** `GET /api/books/:bookId/search` 响应契约 */
export interface BookSearchResponse {
  items: BookSearchItem[];
  nextOffset: number | null;
  unavailable: string[];
}

/** `GET /api/books/:bookId/narrators` 单条可信绑定叙述者 */
export interface TrustedBookNarrator {
  id: string;
  bookId?: string;
  title?: string;
  status?: string;
  updatedAt?: string;
  createdAt?: string;
}

/** Runtime `GET /api/search?sections=sessions` 会话内单条消息命中 */
export interface RuntimeSessionSearchHit {
  id: string;
  snippet: string;
  messageRole?: string;
  createdAt?: string;
  blockId?: string;
  toolUseId?: string;
  toolName?: string;
}

/** Runtime `GET /api/search?sections=sessions` 单条会话结果 */
export interface RuntimeSessionSearchItem {
  type: "session";
  id: string;
  title?: string;
  narratorType?: string;
  subagentType?: string;
  status?: string;
  lastActivityAt?: string;
  titleMatch?: boolean;
  hitCount?: number;
  hits?: RuntimeSessionSearchHit[];
  score?: number;
}

/** Runtime `GET /api/search?sections=knowledge` 单条知识库结果 */
export interface RuntimeKnowledgeSearchItem {
  type: "knowledge";
  id: string;
  title?: string;
  snippet?: string;
  projectName?: string;
  collectionName?: string;
  tags?: string[];
  status?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** Runtime `GET /api/search` 分区页结构 */
export interface RuntimeSearchSectionPage<T> {
  items: T[];
  total?: number;
  totalIsLowerBound?: boolean;
  nextCursor: string | null;
  recentDays?: number;
}

/** Runtime `GET /api/search` 响应契约 */
export interface RuntimeSearchSectionsResponse {
  sections: {
    sessions?: RuntimeSearchSectionPage<RuntimeSessionSearchItem>;
    knowledge?: RuntimeSearchSectionPage<RuntimeKnowledgeSearchItem>;
  };
}

/** 可供跨书检索切换的已授权作品摘要 */
export interface SearchBookSummary {
  id: string;
  title: string;
}

/** 结果分组键值（按阅读与创作优先级排列） */
export type SearchResultGroupKey =
  | "chapter"
  | "entry"
  | "memory"
  | "map"
  | "media"
  | "sessions"
  | "knowledge";

/** 范围归属类别，用于 UI 明确区分本书、跨书、本书会话与全局知识库 */
export type SearchResultScopeKind =
  | "current-book"
  | "cross-book"
  | "book-session"
  | "global-knowledge";

/**
 * 搜索命中跳转目标（供后续串行接入 `IdeWorkbench` 实现精准定位）
 */
export type SearchNavigateTarget =
  | {
      kind: "chapter";
      bookId: string;
      bookTitle?: string;
      chapterId: string;
      title: string;
      chapterNumber?: number;
      /** 服务端返回的正文字符偏移量（精确落点首选） */
      offset?: number;
      /** 命中的正文片段（编辑器原句定位兜底） */
      snippet?: string;
      query: string;
    }
  | {
      kind: "entry";
      bookId: string;
      bookTitle?: string;
      entryId: string;
      title: string;
      category?: string;
      snippet?: string;
      query: string;
    }
  | {
      kind: "memory";
      bookId: string;
      bookTitle?: string;
      memoryId: string;
      title: string;
      chapterNumber?: number;
      category?: string;
      snippet?: string;
      query: string;
    }
  | {
      kind: "map";
      bookId: string;
      bookTitle?: string;
      mapId: string;
      title: string;
      category?: string;
      snippet?: string;
      query: string;
    }
  | {
      kind: "media";
      bookId: string;
      bookTitle?: string;
      mediaId: string;
      title: string;
      category?: string;
      snippet?: string;
      query: string;
    }
  | {
      kind: "session";
      bookId: string;
      bookTitle?: string;
      narratorId: string;
      title: string;
      hitId?: string;
      blockId?: string;
      toolUseId?: string;
      snippet?: string;
      query: string;
    }
  | {
      kind: "knowledge";
      entryId: string;
      title: string;
      collectionName?: string;
      projectName?: string;
      snippet?: string;
      query: string;
    };

/** 归一化后的单条渲染项 */
export interface UnifiedSearchResultItem {
  /** 面板内稳定唯一键（用于 React key 与键盘激活焦点） */
  uid: string;
  groupKey: SearchResultGroupKey;
  scopeKind: SearchResultScopeKind;
  /** 显式范围徽标文案（如「本书」「《另一本书》」「本书会话」「全局知识库」） */
  scopeBadge: string;
  bookId?: string;
  bookTitle?: string;
  title: string;
  snippet: string;
  /** 次要定位元数据（如「第 2 章」「角色」「位置 #128」「3 处命中」） */
  badges: string[];
  target: SearchNavigateTarget;
}

/** 分组渲染模型（含独立分页状态） */
export interface UnifiedSearchResultGroup {
  key: SearchResultGroupKey;
  label: string;
  scopeKind: SearchResultScopeKind;
  scopeDescription: string;
  items: UnifiedSearchResultItem[];
  /** 是否存在下一页（本书/跨书用 nextOffset，会话/知识库用 nextCursor） */
  hasMore: boolean;
  loadingMore: boolean;
  /** 可加载更多的子分页动作（跨书时按有下一页的书籍推进） */
  loadMore?: () => void;
}

/** 某个检索来源不可用的提示（与「零结果」严格区分） */
export interface SearchUnavailableNotice {
  id: string;
  source: string;
  label: string;
  reason?: string;
  bookId?: string;
  bookTitle?: string;
}

/**
 * 跳转前的工作台原位置快照（用于「回到原位置」回跳栈）
 */
export interface WorkbenchOriginSnapshot {
  /** 快照唯一标识 */
  id: string;
  /** 人类可读的原位置描述，如「《雾港巡夜人》· 第 1 章」或「设定 · 苏晚」 */
  label: string;
  bookId: string | null;
  bookTitle?: string;
  activeView?: ViewId;
  activeZone?: string;
  centerOverlay?: string | null;
  worldMapEntryId?: string | null;
  activeTabId?: string | null;
  chapterNumber?: number;
  /** 跳转前的字符偏移或 TipTap 选区 */
  selection?: { from: number; to: number };
  scrollTop?: number;
  innerScrollTop?: number;
  activeSessionId?: string | null;
  capturedAt: number;
}

/**
 * 通用鉴权请求函数签名：
 * 既支持宿主 `runtimeFetch(url, init) => Promise<unknown>`，也支持标准 `typeof fetch`
 */
export type AuthorizedJsonFetcher = <T = unknown>(
  url: string,
  init?: RequestInit,
) => Promise<T>;

/** 统一搜索面板完整 Props（便于后续零侵入接入 `IdeWorkbench`） */
export interface UnifiedSearchDialogProps {
  open: boolean;
  onClose: () => void;
  /** 当前打开的书籍 ID（无书时仅允许全局知识库、跨书选择或命令模式） */
  bookId?: string | null;
  /** 当前书籍标题，用于范围展示 */
  bookTitle?: string;
  /** 初始打开模式（支持快捷键直接唤起 search / files / commands） */
  initialMode?: UnifiedSearchMode;
  /** 初始查询词（如选中正文唤起搜索） */
  initialQuery?: string;
  /** 保留原有快速打开文件列表（Ctrl+P） */
  fileCommands?: readonly PaletteCommand[];
  /** 保留原有命令面板列表（Ctrl+Shift+P） */
  ideCommands?: readonly PaletteCommand[];
  /** 已加载的可选作品列表；未传时在显式开启跨书后按需请求 `/api/novelfork/books` */
  availableBooks?: readonly SearchBookSummary[];
  /** 复用宿主鉴权的 JSON 请求器（如 `IdeWorkbench` 的 `runtimeFetch`）；未传时自动附带现有 Bearer/Cookie 鉴权 */
  requestJson?: AuthorizedJsonFetcher;
  /** 自定义底层 `fetch`（便于测试或隔离注入） */
  fetchImpl?: typeof fetch;
  /** 输入防抖毫秒数（默认 180ms） */
  debounceMs?: number;
  /** 单页请求条数（服务端契约默认 30） */
  pageSize?: number;
  /** 命中结果激活回调（执行实际跳转） */
  onNavigate?: (target: SearchNavigateTarget) => void | Promise<void>;
  /** 跳转前捕获当前工作台位置，供「回到原位置」回跳 */
  captureOrigin?: () => Omit<WorkbenchOriginSnapshot, "id" | "capturedAt"> | null;
  /** 点击或快捷键触发「回到原位置」时的恢复回调 */
  onRestoreOrigin?: (snapshot: WorkbenchOriginSnapshot) => void | Promise<void>;
  /** 外部受控回跳栈（若宿主顶栏同时挂载 `SearchReturnBanner`，可与弹窗共享同一回跳历史） */
  returnHistory?: UseSearchReturnHistoryReturn;
}

/** 回跳历史控制器接口 */
export interface UseSearchReturnHistoryReturn {
  stack: readonly WorkbenchOriginSnapshot[];
  latestOrigin: WorkbenchOriginSnapshot | null;
  canReturn: boolean;
  pushOrigin: (snapshot: Omit<WorkbenchOriginSnapshot, "id" | "capturedAt">) => WorkbenchOriginSnapshot;
  popOrigin: () => WorkbenchOriginSnapshot | null;
  dismissLatest: () => void;
  clear: () => void;
}
