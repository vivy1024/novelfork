/**
 * usePanelManager — React hook wrapping the imperative PanelManager
 *
 * - 在 useEffect 中创建 PanelManager(需要 DOM 容器 ref)
 * - 提供 show() 方法(命令式切换)
 * - 提供 containers 供 createPortal 使用
 * - 提供 activeId state 供 UI 轻量同步(ActivityBar 高亮等)
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { PanelManager, type PanelId } from "./panel-manager";

/**
 * 面板视图标识。
 *
 * 这些 id 现在是「标签归属工作区」的命名：activeView 跟随外层创作分区表态，
 * 决定打开的 tab 落在哪个分区的标签集合里，并表态哪个分区视图命中中央渲染
 * （如 `skills-style` 命中文风提炼的中央工作区）。
 * - `resources`：写正文分区的承载视图（章节目录是这里唯一仍可见的侧栏面板）
 * - `characters-lore` / `storyline` / `skills-style`：历史内层侧栏视图名，
 *   对应的窄侧栏面板已随统一侧栏下线（外层分区直接渲染全屏工作区），
 *   id 保留只为标签归属与中央表态，没有任何可见容器绑定。
 *
 * 旧版的 `explorer`（资源管理器）与 `tools`（分析工具）已合并为 `resources`；
 * 旧布局的 `write`（写作侧栏）与 `search`（全局搜索侧栏）已随统一侧栏收口删除。
 * 落盘的旧值只在 use-ide-tabs 的读取边界归一，运行时不再出现。
 */
export type ViewId =
  | "resources"
  | "characters-lore"
  | "storyline"
  | "skills-style";

/** 供 host 内 React 渲染容器与 PanelManager 查找共用,保证两边一致。 */
export const VIEW_IDS: readonly ViewId[] = [
  "resources",
  "characters-lore",
  "storyline",
  "skills-style",
];

export interface UsePanelManagerReturn {
  activeView: ViewId;
  showPanel: (id: ViewId) => void;
  hostRef: React.RefObject<HTMLDivElement | null>;
  getContainer: (id: ViewId) => HTMLDivElement | null;
  /** true after PanelManager is initialized (DOM containers created) */
  ready: boolean;
}

export function usePanelManager(initial: ViewId = "resources", layoutKey = "split"): UsePanelManagerReturn {
  const hostRef = useRef<HTMLDivElement>(null);
  const managerRef = useRef<PanelManager | null>(null);
  const [activeView, setActiveView] = useState<ViewId>(initial);
  const [ready, setReady] = useState(false);
  const activeViewRef = useRef(activeView);
  activeViewRef.current = activeView;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const manager = new PanelManager(host, VIEW_IDS);
    manager.show(activeViewRef.current);
    managerRef.current = manager;
    setReady(true);
    return () => {
      manager.dispose();
      managerRef.current = null;
      setReady(false);
    };
  }, [layoutKey]);

  const showPanel = useCallback((id: ViewId) => {
    managerRef.current?.show(id);
    setActiveView(id);
  }, []);

  const getContainer = useCallback((id: ViewId) => {
    return managerRef.current?.getContainer(id) ?? null;
  }, []);

  return { activeView, showPanel, hostRef, getContainer, ready };
}
