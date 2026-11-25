/**
 * 按书存储的子代理工坊薄封装（底层单一权威源为 subagent-ledger.ts：story/subagents/<id>.json）。
 *
 * 保留 readCustomSubagents / createCustomSubagent / updateCustomSubagent / deleteCustomSubagent
 * 供既有调用方无缝工作；新功能（出厂 nf-* 覆写、版本树、回退、复制矩阵）直接走 subagent-ledger.ts。
 */

import { join } from "node:path";

import {
  CUSTOM_SUBAGENT_ALLOWED_TOOLS,
  CUSTOM_SUBAGENT_FORBIDDEN_TOOLS,
  type CustomSubagentConfig,
} from "./custom-subagents-shared.js";
import type { NovelSubagentTemplateContribution } from "./roster.js";
import {
  buildSubagentTemplateFromDefinition,
  deleteSubagentLedger,
  generateUniqueSubagentId,
  listSubagentViews,
  readSubagentLedger,
  saveSubagentToLedger,
  type SubagentLedgerView,
} from "./subagent-ledger.js";

export { CUSTOM_SUBAGENT_ALLOWED_TOOLS, CUSTOM_SUBAGENT_FORBIDDEN_TOOLS, type CustomSubagentConfig };

export const CUSTOM_SUBAGENTS_RELATIVE_PATH = join("story", "custom_subagents.json");

function viewToCustomConfig(view: SubagentLedgerView): CustomSubagentConfig {
  return {
    id: view.current.id,
    nameZh: view.current.nameZh,
    description: view.current.description,
    tools: view.current.tools,
    prompt: view.current.prompt,
    ...(view.current.defaultModel ? { defaultModel: view.current.defaultModel } : {}),
    ...(view.current.basedOn ? { basedOn: view.current.basedOn } : {}),
    updatedAt: view.updatedAt || Date.now(),
  };
}

/**
 * 读取本书所有已落盘的子代理配置（自定义子代理 + 本书覆写过的出厂 nf-* 帮手）。
 * 首次遇到旧 story/custom_subagents.json 自动无损迁移到 story/subagents/<id>.json。
 */
export async function readCustomSubagents(bookRoot: string): Promise<CustomSubagentConfig[]> {
  const views = await listSubagentViews(bookRoot);
  return views.filter((view) => view.customized).map(viewToCustomConfig);
}

export interface UpsertCustomSubagentInput {
  readonly id?: string;
  readonly nameZh: string;
  readonly description?: string;
  readonly tools?: readonly string[];
  readonly prompt?: string;
  readonly defaultModel?: string;
  readonly basedOn?: string;
}

export async function createCustomSubagent(
  bookRoot: string,
  input: UpsertCustomSubagentInput,
): Promise<CustomSubagentConfig> {
  const nameZh = input.nameZh.trim();
  if (!nameZh) throw new Error("子代理名称不能为空");
  const id = await generateUniqueSubagentId(bookRoot, input.id);
  const { view } = await saveSubagentToLedger(
    bookRoot,
    {
      id,
      nameZh,
      description: input.description ?? "",
      tools: input.tools ?? ["Read", "chapter.list", "jingwei.read", "memory.read"],
      prompt: input.prompt ?? "",
      ...(input.defaultModel ? { defaultModel: input.defaultModel } : {}),
      ...(input.basedOn ? { basedOn: input.basedOn } : {}),
    },
    {
      expectedRevision: 0,
      createdBy: "author",
      origin: input.basedOn
        ? { kind: "copy", fromId: input.basedOn, fromRev: 0 }
        : { kind: "blank" },
    },
  );
  return viewToCustomConfig(view);
}

export async function updateCustomSubagent(
  bookRoot: string,
  id: string,
  patch: Partial<UpsertCustomSubagentInput>,
): Promise<CustomSubagentConfig | null> {
  const existing = await readSubagentLedger(bookRoot, id);
  const all = await listSubagentViews(bookRoot);
  const target = all.find((item) => item.id === id);
  if (!target) return null;
  if (!existing && !target.isBuiltin) return null;
  const prev = target.current;
  const nextName = patch.nameZh !== undefined ? patch.nameZh.trim() : prev.nameZh;
  if (!nextName) throw new Error("子代理名称不能为空");
  const { view } = await saveSubagentToLedger(bookRoot, {
    ...prev,
    id: prev.id,
    nameZh: nextName,
    description: patch.description !== undefined ? patch.description : prev.description,
    tools: patch.tools !== undefined ? patch.tools : prev.tools,
    prompt: patch.prompt !== undefined ? patch.prompt : prev.prompt,
    ...(patch.defaultModel !== undefined
      ? (patch.defaultModel.trim() ? { defaultModel: patch.defaultModel.trim() } : {})
      : (prev.defaultModel ? { defaultModel: prev.defaultModel } : {})),
  });
  return viewToCustomConfig(view);
}

export async function deleteCustomSubagent(bookRoot: string, id: string): Promise<boolean> {
  const result = await deleteSubagentLedger(bookRoot, id);
  return result.deleted;
}

/**
 * 本书子代理 → Runtime 模板投影。
 * allowDraftWrite 默认按安全最小化关闭，由 P2 产品解析器结合当前工序能力等级显式放行。
 */
export function buildBookCustomSubagentTemplate(
  config: CustomSubagentConfig,
  options: { readonly allowDraftWrite?: boolean } = {},
): NovelSubagentTemplateContribution {
  return buildSubagentTemplateFromDefinition(config, options);
}
