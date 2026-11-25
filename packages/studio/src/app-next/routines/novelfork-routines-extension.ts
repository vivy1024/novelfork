import type { EmbeddedSettingsExtension } from "@vivy1024/narrafork-runtime-bridge/frontend/runtime-page";

/**
 * 套路页并入 Runtime 子代理编辑器的小说工具（见 fork 的 settings-host-extension）：
 * 这些工具由 novel-plugin 注册，子代理勾选后可执行，Runtime 原编辑器只列通用工具。
 *
 * 必须写 Runtime 注册名（线上名，点号换下划线）：子代理的工具上限按注册名精确匹配，
 * 写目录名（jingwei.read）勾上了也不生效。与 CUSTOM_SUBAGENT_ALLOWED_TOOLS 口径一致：
 * 仅开放安全只读、划词候选、技能与工作流提交工具，绝不开放写权威源 / 破坏性工具。
 */
export const NOVELFORK_SUBAGENT_TOOLS: ReadonlyArray<string> = [
  "book_overview",
  "chapter_list",
  "chapter_preflight",
  "chapter_blueprint",
  "chapter_audit",
  "chapter_propose_selection",
  "jingwei_read",
  "memory_read",
  "memory_search",
  "memory_graph",
  "character_inspect",
  "skills_manage",
  "market_radar",
  "workflow_step",
];

export const NOVELFORK_ROUTINES_EXTENSION: EmbeddedSettingsExtension = {
  subagentTools: NOVELFORK_SUBAGENT_TOOLS,
};
