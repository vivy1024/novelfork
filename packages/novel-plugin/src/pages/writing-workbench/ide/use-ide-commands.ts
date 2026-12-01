/**
 * useIdeCommands — 构建 IDE 命令面板的命令列表（≥15 条）
 */
import { useMemo } from "react";
import type { PaletteCommand } from "./command-palette";
import type { ViewId } from "./use-panel-manager";
import { toWireToolName } from "../../../engine/workflows/run-brief";
import { STORYLINE_SUB_TAB_LABELS, STORYLINE_SUB_TABS, type StorylineSubTab } from "./sidebar-tabs-model";

export interface IdeCommandOptions {
  switchView: (view: ViewId) => void;
  /** 打开写正文分区的写前筹备台（预检、红绿灯、写作指令都在这里）。 */
  openPrepWorkspace?: () => void;
  toggleSidebar: () => void;
  toggleChat: () => void;
  setShowSettings: (v: boolean) => void;
  closeTab: () => void;
  closeAllTabs: () => void;
  openFile?: (name: string) => void;
  /** 打开导入向导（拆书/续写旧书）。 */
  openImportWizard?: () => void;
  /**
   * 把一条明确请求交给当前叙述者执行（工具链与权限确认仍在 Runtime 侧）。
   * 命令面板的写作类命令通过它触发，前端不自行执行写工具。
   */
  sendToNarrator?: (message: string) => void;
  /** 切到「大纲与脉络」并落在指定画布页签（伏笔中心 / 编年史时间线 / 章后事实…）。 */
  openStorylineTab?: (tab: StorylineSubTab) => void;
}

export function useIdeCommands(options: IdeCommandOptions): PaletteCommand[] {
  return useMemo(
    () => [
      {
        id: "view.resources",
        label: "显示: 写正文",
        category: "视图",
        shortcut: "Ctrl+1",
        execute: () => options.switchView("resources"),
      },
      {
        id: "view.characters-lore",
        label: "显示: 设定与地图",
        category: "视图",
        shortcut: "Ctrl+2",
        execute: () => options.switchView("characters-lore"),
      },
      {
        id: "view.storyline",
        label: "显示: 大纲与脉络",
        category: "视图",
        shortcut: "Ctrl+3",
        execute: () => options.switchView("storyline"),
      },
      // 大纲与脉络画布的各页签：命令面板里能直接搜「伏笔」「时间线」落到对应页
      ...(options.openStorylineTab
        ? STORYLINE_SUB_TABS.map((tab) => ({
          id: `view.storyline.${tab}`,
          label: `显示: 大纲与脉络 › ${STORYLINE_SUB_TAB_LABELS[tab]}`,
          category: "视图",
          execute: () => options.openStorylineTab?.(tab),
        }))
        : []),
      {
        id: "view.skills-style",
        label: "显示: 拆书与文风 › 文风提炼",
        category: "视图",
        execute: () => options.switchView("skills-style"),
      },
      {
        id: "view.sidebar.toggle",
        label: "切换侧栏",
        category: "视图",
        shortcut: "Ctrl+B",
        execute: options.toggleSidebar,
      },
      {
        id: "view.chat.toggle",
        label: "切换对话面板",
        category: "视图",
        shortcut: "Ctrl+J",
        execute: options.toggleChat,
      },
      {
        id: "settings.open",
        label: "打开写作设置",
        category: "设置",
        execute: () => options.setShowSettings(true),
      },
      {
        id: "tab.close",
        label: "关闭当前标签",
        category: "编辑器",
        shortcut: "Ctrl+W",
        execute: options.closeTab,
      },
      {
        id: "tab.closeAll",
        label: "关闭所有标签",
        category: "编辑器",
        execute: options.closeAllTabs,
      },
      {
        id: "editor.save",
        label: "保存",
        category: "编辑器",
        shortcut: "Ctrl+S",
        execute: () => window.dispatchEvent(new CustomEvent("ide:save")),
      },
      {
        id: "palette.quickOpen",
        label: "快速打开文件",
        category: "导航",
        shortcut: "Ctrl+P",
        execute: () => {}, // handled by mode switch
      },
      {
        id: "view.settings",
        label: "打开书籍设置",
        category: "设置",
        execute: () => options.setShowSettings(true),
      },
      {
        id: "editor.splitRight",
        label: "在侧边打开",
        category: "编辑器",
        shortcut: "Ctrl+\\",
        execute: () => {},
      },
      {
        id: "characters-lore.refresh",
        label: "刷新设定与地图数据",
        category: "设定与地图",
        execute: () => window.location.reload(),
      },
      {
        id: "tools.health",
        label: "打开: 全书健康",
        category: "工具",
        execute: () => options.switchView("resources"),
      },
      {
        id: "view.write",
        label: "显示: 写前筹备",
        category: "视图",
        execute: () => options.openPrepWorkspace?.(),
      },
      {
        id: "chapter.preflight",
        label: "写章预检（就绪度检查）",
        category: "写作",
        execute: () => options.openPrepWorkspace?.(),
      },
      {
        id: "write.import",
        label: "导入旧书 / 拆书",
        category: "写作",
        execute: () => options.openImportWizard?.(),
      },
      {
        id: "outline.volume",
        label: "卷纲：查看或生成草案",
        category: "写作",
        execute: () => options.sendToNarrator?.(
          `请用 ${toWireToolName("outline.volume")}(action=get) 读取当前卷纲；如果还没有，就用 action=suggest 生成草案给我确认。`,
        ),
      },
      {
        id: "chapter.audit.publish",
        label: "投稿风险自检",
        category: "写作",
        execute: () => options.sendToNarrator?.(
          `请用 ${toWireToolName("chapter.audit")}（mode=publish）对最近章节做投稿风险自检，展示规则来源、敏感词与 AI 味线索的正文证据，并给出人工复核建议。`,
        ),
      },
      {
        id: "help.shortcuts",
        label: "键盘快捷键",
        category: "帮助",
        execute: () => {},
      },
    ],
    [options]
  );
}
