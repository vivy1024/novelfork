/**
 * 世界地图外壳的侧栏宽度规划（纯函数）。
 *
 * 外壳自带左侧地图目录（196px）与右侧检查器（264px），两者都 shrink-0；
 * 浮层落在单书工作台中栏、两侧还有章节目录与陪写抽屉时，中央画布会被挤到一两百像素（真机 1440 宽实测约 170px）。
 * 规则：外壳宽度变窄到画布不足 ATLAS_MIN_CANVAS_WIDTH 时，先收检查器、再收目录树；
 * 只在宽度变化时裁决，作者手动展开的面板不会被立刻收回去。
 */

/** 与 WorldMapTree 的 w-[196px] 保持一致。 */
export const ATLAS_TREE_WIDTH = 196;
/** 与 WorldAtlasInspector 的 w-[264px] 保持一致。 */
export const ATLAS_INSPECTOR_WIDTH = 264;
/** 中央画布的最小可用宽度：能放下工具条与比例尺，地点标签不被裁断。 */
export const ATLAS_MIN_CANVAS_WIDTH = 480;
/** 目录树 + 检查器 + 最小画布：外壳低于这个宽度就放不下三栏。 */
export const ATLAS_COMFORTABLE_WIDTH = ATLAS_TREE_WIDTH + ATLAS_INSPECTOR_WIDTH + ATLAS_MIN_CANVAS_WIDTH;

export interface AtlasSidePanels {
  readonly treeOpen: boolean;
  readonly inspectorOpen: boolean;
}

export function atlasCanvasWidth(shellWidth: number, panels: AtlasSidePanels): number {
  return shellWidth
    - (panels.treeOpen ? ATLAS_TREE_WIDTH : 0)
    - (panels.inspectorOpen ? ATLAS_INSPECTOR_WIDTH : 0);
}

/**
 * 给定外壳宽度与当前开合，返回保证画布可用宽度的开合方案（只会收，不会自动展开）。
 * 宽度未知（≤0，如未布局 / jsdom）时原样返回。
 */
export function planAtlasSidePanels(shellWidth: number, panels: AtlasSidePanels): AtlasSidePanels {
  if (!Number.isFinite(shellWidth) || shellWidth <= 0) return panels;
  let next = panels;
  if (atlasCanvasWidth(shellWidth, next) < ATLAS_MIN_CANVAS_WIDTH && next.inspectorOpen) {
    next = { ...next, inspectorOpen: false };
  }
  if (atlasCanvasWidth(shellWidth, next) < ATLAS_MIN_CANVAS_WIDTH && next.treeOpen) {
    next = { ...next, treeOpen: false };
  }
  return next;
}
