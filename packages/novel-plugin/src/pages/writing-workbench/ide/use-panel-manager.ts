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
 * 彻底消除经纬与叙事记忆技术割裂：
 * - `resources`：资源（书里的文件树 + 分析工具，无标签时中央显示作品总览）
 * - `characters-lore`：作品基础（角色册、人物表、按分类分页的设定条目、草案）
 * - `storyline`：故事推进（章节与大纲、伏笔 / 矛盾 / 剧情线 / 关系 / 时间线 / 章摘要、章后事实；顶部打开故事画布）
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
