import { beforeEach, describe, expect, it } from "vitest";

import {
  defaultIdePaneVisibility,
  IDE_CHAT_PANE_MIN_WIDTH,
  IDE_DRAFT_COMFORTABLE_MIN_WIDTH,
  ideLayoutModeFromWidth,
  ideLayoutSizesToArray,
  ideOuterLayoutSizesToArray,
  idePanesUseOverlay,
  initialIdeLayoutMode,
  loadIdeLayoutSizes,
  loadIdePanePreferences,
  mergeIdeLayoutSizes,
  normalizeIdeLayoutSizes,
  resolveIdePaneVisibility,
  resolveOuterPaneSizes,
  saveIdeLayoutSizes,
  saveIdePanePreferences,
  type IdeLayoutStorage,
} from "./ide-layout-state";

const storedValues = new Map<string, string>();
const storage: IdeLayoutStorage = {
  getItem: (key) => storedValues.get(key) ?? null,
  setItem: (key, value) => storedValues.set(key, value),
};

describe("ide layout state", () => {
  beforeEach(() => {
    storedValues.clear();
  });

  it("normalizes malformed, two-pane, and legacy three-pane values", () => {
    expect(normalizeIdeLayoutSizes([0, -1, Number.NaN])).toEqual({ sidebar: 260, editor: 800, chat: 320 });
    // chat 240 低于对话栏下限（IDE_CHAT_PANE_MIN_WIDTH，320）：下限提高后一律夹到 320，
    // 否则恢复一个过窄的布局会把 composer 再挤回内容盒为 0 的状态。
    expect(normalizeIdeLayoutSizes([180.4, 300.6, 240.2])).toEqual({ sidebar: 180, editor: 301, chat: 320 });
    // 外层两栏 Allotment 只上报 [sidebar, editor]，须兼容读取并保留原有 chat 宽度。
    expect(normalizeIdeLayoutSizes([296.2, 612.8], { sidebar: 260, editor: 800, chat: 410 })).toEqual({
      sidebar: 296,
      editor: 613,
      chat: 410,
    });
    expect(ideOuterLayoutSizesToArray({ sidebar: 312, editor: 740 })).toEqual([312, 740]);
  });

  it("round-trips sizes and pane preferences per book without clobbering each other", () => {
    const sizes = { sidebar: 312, editor: 901, chat: 427 };
    saveIdeLayoutSizes("book-a", sizes, storage);
    expect(ideLayoutSizesToArray(loadIdeLayoutSizes("book-a", undefined, storage))).toEqual([312, 901, 427]);
    expect(loadIdeLayoutSizes("book-b", undefined, storage)).toEqual({ sidebar: 260, editor: 800, chat: 320 });

    saveIdePanePreferences("book-a", { sidebar: false, chat: true, railCollapsed: true }, storage);
    expect(loadIdePanePreferences("book-a", storage)).toEqual({ sidebar: false, chat: true, railCollapsed: true });
    expect(ideLayoutSizesToArray(loadIdeLayoutSizes("book-a", undefined, storage))).toEqual([312, 901, 427]);

    // 再次保存尺寸不得冲掉显隐偏好
    saveIdeLayoutSizes("book-a", { sidebar: 288, editor: 820, chat: 427 }, storage);
    expect(loadIdePanePreferences("book-a", storage)).toEqual({ sidebar: false, chat: true, railCollapsed: true });
    expect(loadIdeLayoutSizes("book-a", undefined, storage).sidebar).toBe(288);
  });

  it("keeps the previous size when Allotment reports a hidden pane or two-pane drag", () => {
    const previous = { sidebar: 250, editor: 760, chat: 330 };
    expect(mergeIdeLayoutSizes([0, 810, 0], previous)).toEqual({ sidebar: 250, editor: 810, chat: 330 });
    expect(mergeIdeLayoutSizes([305, 695], previous)).toEqual({ sidebar: 305, editor: 695, chat: 330 });
  });

  it("clamps outer sidebar temporarily on narrow containers without losing preferred width, and honors manual desktop drag", () => {
    // 1440px 存了较宽的 520px 目录栏；缩到 760px 外层容器时自动让位给稿纸（保留 ≥440px 中栏），原偏好不改。
    expect(resolveOuterPaneSizes(520, 760)).toEqual([760 - IDE_DRAFT_COMFORTABLE_MIN_WIDTH, IDE_DRAFT_COMFORTABLE_MIN_WIDTH]);
    // 放大回 1060px 容器后完整恢复 520px 偏好。
    expect(resolveOuterPaneSizes(520, 1060)).toEqual([520, 540]);
    // 桌面端作者主动把侧栏拖到 580px（编辑区仍 ≥220px）时，允许压窄编辑区。
    expect(resolveOuterPaneSizes(260, 840, { manualSidebarWidth: 580 })).toEqual([580, 260]);
  });

  it("maps workbench width to pane visibility consistently across 1100/1024/780/390", () => {
    expect(ideLayoutModeFromWidth(1200)).toBe("comfortable");
    expect(ideLayoutModeFromWidth(1100)).toBe("comfortable");
    expect(ideLayoutModeFromWidth(1099)).toBe("compact");
    expect(ideLayoutModeFromWidth(1024)).toBe("compact");
    expect(ideLayoutModeFromWidth(780)).toBe("compact");
    expect(ideLayoutModeFromWidth(779)).toBe("narrow");
    expect(ideLayoutModeFromWidth(390)).toBe("narrow");
    expect(ideLayoutModeFromWidth(0)).toBe("comfortable");
    expect(defaultIdePaneVisibility("comfortable")).toEqual({ sidebar: true, chat: true });
    expect(defaultIdePaneVisibility("compact")).toEqual({ sidebar: true, chat: false });
    expect(defaultIdePaneVisibility("narrow")).toEqual({ sidebar: false, chat: false });
    expect(resolveIdePaneVisibility("comfortable", { sidebar: false, chat: false })).toEqual({ sidebar: false, chat: false });
    expect(resolveIdePaneVisibility("compact", { sidebar: false, chat: true })).toEqual({ sidebar: false, chat: false });
    expect(resolveIdePaneVisibility("narrow", { sidebar: true, chat: true })).toEqual({ sidebar: false, chat: false });
    expect(idePanesUseOverlay("narrow")).toBe(true);
    expect(idePanesUseOverlay("compact")).toBe(false);
    expect(idePanesUseOverlay("comfortable")).toBe(false);
  });

  it("subtracts the shell rail when present, and matches container width when shell rail is 0", () => {
    expect(initialIdeLayoutMode(1400)).toBe("comfortable");
    expect(initialIdeLayoutMode(1148)).toBe("comfortable");
    expect(initialIdeLayoutMode(1147)).toBe("compact");
    expect(initialIdeLayoutMode(828)).toBe("compact");
    expect(initialIdeLayoutMode(827)).toBe("narrow");
    expect(initialIdeLayoutMode(767)).toBe("narrow");
    expect(initialIdeLayoutMode(1100, 0)).toBe("comfortable");
    expect(initialIdeLayoutMode(1024, 0)).toBe("compact");
    expect(initialIdeLayoutMode(390, 0)).toBe("narrow");
  });

  /**
   * 对话栏最小宽度必须够 composer 用：1280px 屏幕上容器只剩 1030px（扣掉 250px 壳层侧栏），
   * 三栏并排时对话栏会被压到下限。实测（T-27，1280px 视口）：
   *   内容盒 = 面板宽 - 247；占位文字「发送消息...」自然宽 66.1px，要单行放下内容盒须 ≥ 66.1；
   *   故面板最小宽须 ≥ 313.1。下限 200 时内容盒为 0，占位文字逐字换行成 7 行（实测）。
   */
  it("keeps the chat pane wide enough for the composer placeholder", () => {
    expect(IDE_CHAT_PANE_MIN_WIDTH).toBeGreaterThanOrEqual(314);
    // 兜底尺寸与下限不能互相矛盾：下限高于兜底时，恢复布局会把窗口撑到超过预设宽度。
    expect(loadIdeLayoutSizes("book-a", undefined, storage).chat).toBeGreaterThanOrEqual(IDE_CHAT_PANE_MIN_WIDTH);
  });
});
