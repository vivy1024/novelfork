/**
 * 动态生成主叙述者的「可用帮手」系统提示段（单一权威源：出厂名册 + 本书子代理账本 head）。
 *
 * 规则：
 * - 不在 NOVEL_RUNTIME_SYSTEM_PROMPT 里手写静态名单；
 * - 本书子代理账本每次修改/新增后，下一轮对话自动反映最新中文名、版本号与职责；
 * - 严格控制在预算（<= 1500 字）内，超出时优先保留本书默认工作流用到的帮手与本书定制/改过的帮手。
 */

import { readBookDefaultWorkflow } from "../workflows/book-default-workflow.js";
import { getWorkflowRecipeView } from "../workflows/workflow-ledger.js";
import { stepNodes } from "../workflows/workflow-graph.js";
import { listSubagentViews, type SubagentLedgerView } from "./subagent-ledger.js";

export const SUBAGENT_ROSTER_EXTENSION_ID = "novelfork.subagent-roster";
const MAX_PROMPT_CHARS = 1500;

function formatAgentLine(view: SubagentLedgerView): string {
  const versionTag = view.customized ? `@v${view.head}` : "@出厂";
  const desc = (view.current.description || "本书帮手").replace(/\s+/g, " ").trim().slice(0, 60);
  return `- \`${view.id}\` · ${view.current.nameZh}${versionTag}：${desc}`;
}

export async function buildAvailableSubagentsPrompt(bookRoot: string): Promise<string | null> {
  const views = await listSubagentViews(bookRoot).catch(() => []);
  if (views.length === 0) return null;

  // 优先级排序：本书默认工作流直接引用的帮手 > 本书改过/新增的帮手 > 其余出厂帮手
  const defaultUsedIds = new Set<string>();
  try {
    const def = await readBookDefaultWorkflow(bookRoot);
    if (def.recipeId) {
      const found = await getWorkflowRecipeView(bookRoot, def.recipeId);
      if (found) {
        for (const step of stepNodes(found.body)) {
          const aid = step.agentRef?.id ?? step.agentId;
          if (aid) defaultUsedIds.add(aid);
        }
      }
    }
  } catch {
    // 默认工作流读不到时不阻断名册注入
  }

  const ranked = [...views].sort((a, b) => {
    const score = (v: SubagentLedgerView) =>
      (defaultUsedIds.has(v.id) ? 4 : 0) + (v.customized ? 2 : 0) + (v.isBuiltin ? 1 : 0);
    return score(b) - score(a);
  });

  const header = [
    "## 可用写作帮手（按本书子代理账本动态生成）",
    "委派方式：`Agent(subagent_type=\"<id>\", prompt=\"任务目标与必要引用\")`。无需粘贴正文，帮手可自行调用读类工具与 `workflow_step` 交稿；用 `workflow_manage(target=\"agent\")` 可随时查看、修改、复制或回退帮手版本。",
  ];
  const lines = [...header];
  let totalChars = lines.join("\n").length;
  let omitted = 0;

  for (const view of ranked) {
    const line = formatAgentLine(view);
    if (totalChars + line.length + 1 > MAX_PROMPT_CHARS - 60) {
      omitted += 1;
      continue;
    }
    lines.push(line);
    totalChars += line.length + 1;
  }

  if (omitted > 0) {
    lines.push(`（另有 ${omitted} 位帮手，调用 workflow_manage(target="agent", action="list") 查看全部）`);
  }

  return lines.join("\n");
}
