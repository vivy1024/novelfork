/**
 * 子代理的纯前端/后端共享类型与安全白名单常量（无 Node 内置模块依赖）。
 *
 * 硬性护栏：写权威源、终端与再委派工具（ROSTER_FORBIDDEN_TOOLS）对所有帮手永久禁止。
 * 原生 Write / Edit 在运行时按「工序能力等级 + 草稿写盘审计」受控放行，非写正文工序自动剥离。
 */

import { NOVEL_SUBAGENT_ROSTER, ROSTER_DRAFT_WRITE_TOOLS, ROSTER_FORBIDDEN_TOOLS } from "./roster.js";

export interface CustomSubagentConfig {
  readonly id: string;
  readonly nameZh: string;
  readonly description: string;
  readonly tools: readonly string[];
  readonly prompt: string;
  readonly defaultModel?: string;
  readonly basedOn?: string;
  readonly updatedAt: number;
}

/** 任何子代理都不得挑选的硬禁工具：写权威源、终端与再委派。 */
export const CUSTOM_SUBAGENT_FORBIDDEN_TOOLS: readonly string[] = [...ROSTER_FORBIDDEN_TOOLS];

const FORBIDDEN_SET = new Set(CUSTOM_SUBAGENT_FORBIDDEN_TOOLS);

/** 允许子代理挑选的工具清单（含只读、草稿提案、工作流提交，以及写正文类工序受控放行的原生 Write/Edit）。 */
export const CUSTOM_SUBAGENT_ALLOWED_TOOLS: readonly string[] = Array.from(
  new Set([
    ...NOVEL_SUBAGENT_ROSTER.flatMap((t) => t.tools),
    ...ROSTER_DRAFT_WRITE_TOOLS,
    "Read",
    "chapter.list",
    "jingwei.read",
    "memory.read",
    "memory.graph",
    "workflow.step",
  ]),
).filter((tool) => !FORBIDDEN_SET.has(tool));
