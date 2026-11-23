/**
 * PanelManager — 纯命令式 DOM 面板管理器
 *
 * 学 VS Code CompositePart:
 * - 面板容器由 React 以 data-panel-id 渲染在 host 内(DOM 所有权归 React)
 * - PanelManager 只查询这些容器、切换 display,不创建也不删除节点
 * - React 通过 createPortal 往容器里渲染内容
 * - 切换面板 = 直接操作 DOM display,同步完成
 * - React 完全不参与面板的显/隐决策
 *
 * 容器归 React 是刻意的：若由本类 appendChild/remove() 增删,React 对
 * portal 子树的卸载会与命令式 DOM 操作竞争,产生 removeChild 崩溃。
 *
 * 使用方式:
 * 1. React 在 host 内渲染 <div data-panel-id={id}/> 容器
 * 2. 创建 manager: const pm = new PanelManager(containerEl, ["explorer","characters-lore","tools"])
 * 3. 初始化: pm.show("explorer")
 * 4. 切换: pm.show("tools") — 同步 DOM 操作
 * 5. 获取容器: pm.getContainer("tools") — 用于 createPortal
 */

export type PanelId = string;

export class PanelManager {
  private panels = new Map<PanelId, HTMLDivElement>();
  private activeId: PanelId | null = null;
  private host: HTMLElement;

  constructor(host: HTMLElement, panelIds: readonly PanelId[]) {
    this.host = host;
    // 只收集 React 已渲染的容器,不创建节点
    for (const id of panelIds) {
      const el = host.querySelector<HTMLDivElement>(`[data-panel-id="${id}"]`);
      if (el) this.panels.set(id, el);
    }
  }

  /** 同步切换:隐藏旧面板,显示新面板 */
  show(id: PanelId): void {
    if (this.activeId === id) return;
    // 隐藏旧
    if (this.activeId) {
      const old = this.panels.get(this.activeId);
      if (old) {
        old.style.display = "none";
        old.setAttribute("aria-hidden", "true");
      }
    }
    // 显示新
    const next = this.panels.get(id);
    if (next) {
      next.style.display = "";
      next.removeAttribute("aria-hidden");
    }
    this.activeId = id;
  }

  /** 获取面板 DOM 容器(用于 React createPortal);缓存节点已脱离文档则重查 */
  getContainer(id: PanelId): HTMLDivElement | null {
    const cached = this.panels.get(id);
    if (cached?.isConnected) return cached;
    const fresh = this.host.querySelector<HTMLDivElement>(`[data-panel-id="${id}"]`);
    if (fresh?.isConnected) {
      this.panels.set(id, fresh);
      // host 重挂后新容器以 display:none 起步;若它本是激活面板则恢复显示
      if (this.activeId === id) {
        fresh.style.display = "";
        fresh.removeAttribute("aria-hidden");
      }
      return fresh;
    }
    this.panels.delete(id);
    return null;
  }

  /** 当前激活面板 */
  getActiveId(): PanelId | null {
    return this.activeId;
  }

  /** 释放引用;容器归 React 所有,不触碰 DOM */
  dispose(): void {
    this.panels.clear();
    this.activeId = null;
  }
}
