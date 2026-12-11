/**
 * useBookFileTree — 书籍文件树(IDE 资源管理器)
 *
 * 和 VS Code 一样直接显示完整文件系统目录结构。
 * 唯一特化:chapters/ 目录下的 .md 文件识别为"章节",
 * 点击时用章节编辑器(含字数/AI检测等面板)打开,而非纯文本。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchJson } from "@/hooks/use-api";
import type { WorkbenchResourceNode, WorkbenchResourceKind } from "../useWorkbenchResources";

interface TreeEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  size?: number;
  mtime?: string;
  children?: TreeEntry[];
}

const OPENABLE_EXT = new Set([
  // 文档
  ".md", ".txt", ".json", ".markdown", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".log", ".csv",
  // 代码
  ".py", ".js", ".ts", ".jsx", ".tsx", ".html", ".css", ".scss", ".less",
  ".java", ".c", ".cpp", ".h", ".hpp", ".cs", ".go", ".rs", ".rb", ".php",
  ".sh", ".bash", ".zsh", ".bat", ".cmd", ".ps1", ".sql", ".xml", ".svg",
  // 配置
  ".env", ".gitignore", ".editorconfig", ".prettierrc", ".eslintrc",
  // 图片
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp",
]);
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".ico", ".bmp"]);
function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot).toLowerCase() : "";
}

function isOpenable(name: string): boolean {
  return OPENABLE_EXT.has(extensionOf(name));
}

function isImageFile(name: string): boolean {
  return IMAGE_EXT.has(extensionOf(name));
}

/** 从章节文件名恢复章节号，供章节读取、保存和发布检查共用。 */
function chapterNumberFromFilePath(path: string): number | undefined {
  const fileName = path.split("/").pop() ?? "";
  const match = /^(?:第\s*(\d+)\s*章|(\d+)(?:_|-|\s|\.md$))/iu.exec(fileName);
  if (!match) return undefined;
  const chapterNumber = Number(match[1] ?? match[2]);
  return Number.isSafeInteger(chapterNumber) && chapterNumber > 0 ? chapterNumber : undefined;
}

/** chapters/ 下只有带正整数章号的 Markdown 才算正文章节；作者说清单/章节说等附注走普通 file 节点，不混入正文计数与审稿红标。 */
function isChapterFile(path: string): boolean {
  return /^chapters\/.+\.md$/iu.test(path) && chapterNumberFromFilePath(path) !== undefined;
}

/** 识别附注 / 作者说 / 章节说目录或文件，供左栏独立分栏筛选展示。 */
function isAuthorNoteFilePath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/").toLowerCase();
  if (!/\.(?:md|txt|markdown)$/iu.test(normalized)) return false;
  if (isChapterFile(normalized)) return false;
  return (
    normalized.startsWith("chapters/")
    || normalized.startsWith("notes/")
    || normalized.startsWith("author_notes/")
    || /(?:作者说|章节说|本章说|附注|备忘|彩蛋|note)/u.test(normalized)
  );
}

export function mapBookFileEntryToNode(entry: TreeEntry, bookId: string): WorkbenchResourceNode {
  if (entry.type === "directory") {
    const children = (entry.children ?? []).map(c => mapBookFileEntryToNode(c, bookId));
    return {
      id: `file-dir:${entry.path}`,
      kind: "group",
      title: entry.name,
      capabilities: { open: false, readonly: true, unsupported: false, edit: false, delete: true, apply: false },
      metadata: { filePath: entry.path, bookId, isDirectory: true, mtime: entry.mtime },
      children,
    };
  }

  const openable = isOpenable(entry.name);
  const image = isImageFile(entry.name);
  const isChapter = isChapterFile(entry.path);

  // 章节文件:用章节 kind + 中文标题
  if (isChapter) {
    return {
      id: `file:${entry.path}`,
      kind: "chapter" as WorkbenchResourceKind,
      title: entry.name,
      path: entry.path,
      capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: true, apply: false },
      metadata: {
        filePath: entry.path,
        bookId,
        isFile: true,
        isChapter: true,
        ...(chapterNumberFromFilePath(entry.path) !== undefined ? { chapterNumber: chapterNumberFromFilePath(entry.path) } : {}),
        mtime: entry.mtime,
        size: entry.size,
      },
    };
  }

  // 普通文件:可打开可编辑,但不触发章节专属功能
  const isAuthorNote = isAuthorNoteFilePath(entry.path);
  return {
    id: `file:${entry.path}`,
    kind: "file" as WorkbenchResourceKind,
    title: entry.name,
    path: entry.path,
    capabilities: { open: openable, readonly: image, unsupported: !openable, edit: openable && !image, delete: true, apply: false },
    metadata: {
      filePath: entry.path,
      bookId,
      isFile: true,
      isImage: image,
      ...(isAuthorNote ? { isAuthorNote: true } : {}),
      extension: extensionOf(entry.name),
      size: entry.size,
    },
  };
}


interface TreeResponse {
  tree?: TreeEntry[];
  message?: string;
  cache?: {
    hit?: boolean;
    stale?: boolean;
    refreshing?: boolean;
    generatedAt?: string;
  };
}

export interface UseBookFileTreeResult {
  nodes: WorkbenchResourceNode[];
  loading: boolean;
  error: string | null;
  reload: () => void;
  refresh: () => void;
}

export function useBookFileTree(bookId: string | undefined, enabled: boolean): UseBookFileTreeResult {
  const [nodes, setNodes] = useState<WorkbenchResourceNode[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const refreshBookRef = useRef<string | undefined>(undefined);
  const renderedBookRef = useRef<string | undefined>(undefined);
  const reqSeqRef = useRef(0);

  const reload = useCallback(() => {
    refreshBookRef.current = bookId;
    setReloadKey(k => k + 1);
  }, [bookId]);

  useEffect(() => {
    if (!enabled || !bookId) {
      renderedBookRef.current = undefined;
      setNodes([]);
      setLoading(false);
      setError(null);
      return;
    }

    const seq = ++reqSeqRef.current;
    const controller = new AbortController();
    let cancelled = false;
    const forceRefresh = refreshBookRef.current === bookId;
    if (forceRefresh) refreshBookRef.current = undefined;
    if (renderedBookRef.current !== bookId) {
      renderedBookRef.current = bookId;
      setNodes([]);
    }

    const requestTree = async (refresh: boolean): Promise<TreeResponse> => {
      const query = new URLSearchParams({ depth: "8" });
      if (refresh) query.set("refresh", "1");
      return await fetchJson<TreeResponse>(
        `/api/books/${encodeURIComponent(bookId)}/files/tree?${query.toString()}`,
        { signal: controller.signal },
      );
    };

    const applyTree = (data: TreeResponse, isIntermediateStale: boolean) => {
      if (cancelled || seq !== reqSeqRef.current) return;
      const mapped = (data.tree ?? []).map(entry => mapBookFileEntryToNode(entry, bookId));
      setNodes(prev => {
        // 若后台正在合并重建（refreshing=true）且暂返空树，保留当前非空目录，防止「先闪成 0 章再刷出真实列表」
        if (isIntermediateStale && mapped.length === 0 && prev.length > 0) {
          return prev;
        }
        return mapped;
      });
    };

    void (async () => {
      setLoading(true);
      setError(null);
      try {
        const data = await requestTree(forceRefresh);
        if (cancelled || seq !== reqSeqRef.current) return;
        const willRefresh = Boolean(!forceRefresh && data.cache?.refreshing);
        applyTree(data, willRefresh);

        // A stale cache is rendered immediately. Wait on the server's coalesced
        // rebuild and replace it in place instead of making the explorer empty.
        if (willRefresh) {
          const refreshed = await requestTree(true);
          if (cancelled || seq !== reqSeqRef.current) return;
          applyTree(refreshed, false);
        }
      } catch (cause) {
        if (!cancelled && seq === reqSeqRef.current && !controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      } finally {
        if (!cancelled && seq === reqSeqRef.current) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [bookId, enabled, reloadKey]);

  return { nodes, loading, error, reload, refresh: reload };
}
