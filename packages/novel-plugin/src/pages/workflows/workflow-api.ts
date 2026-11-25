/** 工作流页用到的接口：方案版本账本、子代理版本账本、本书默认、运行。错误统一带三段说明。 */

import type { WorkflowGraphRecipe } from "../../engine/workflows/workflow-graph.js";
import type { SubagentDefinitionBody } from "../../engine/agents/subagent-ledger.js";

export interface Explanation {
  readonly what: string;
  readonly why: string;
  readonly action: string;
}

export class WorkflowApiError extends Error {
  constructor(message: string, readonly code?: string, readonly explanation?: Explanation, readonly status?: number) {
    super(message);
    this.name = "WorkflowApiError";
  }
}

export async function workflowRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const body = (await res.json().catch(() => null)) as
    | ({ error?: string; code?: string; summary?: string; explanation?: Explanation } & Record<string, unknown>)
    | null;
  if (!res.ok) {
    const explanation = body?.explanation;
    const message = explanation?.what ?? body?.summary ?? body?.error ?? `请求失败（${res.status}）`;
    throw new WorkflowApiError(message, body?.code ?? (typeof body?.error === "string" ? body.error : undefined), explanation, res.status);
  }
  return body as T;
}

export function jsonInit(method: "POST" | "PUT", body: unknown): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

export function bookApiBase(bookId: string): string {
  return `/api/books/${encodeURIComponent(bookId)}`;
}

export function errorExplanation(error: unknown): { message: string; explanation?: Explanation } {
  if (error instanceof WorkflowApiError) return { message: error.message, ...(error.explanation ? { explanation: error.explanation } : {}) };
  return { message: error instanceof Error ? error.message : "操作失败" };
}

export interface BookDefaultWorkflowView {
  readonly storedRecipeId: string | null;
  readonly recipeId: string | null;
  readonly recipeName: string | null;
  readonly notice?: Explanation;
}

export interface LedgerVersionSummary {
  readonly rev: number;
  readonly parentRev: number | null;
  readonly label?: string;
  readonly createdAt: string;
  readonly createdBy: "builtin" | "author" | "narrator";
  readonly narratorId?: string;
  readonly note: string;
  readonly sealed: boolean;
  readonly basedOnBuiltinHash?: string;
}

export interface WorkflowRecipeLedgerClientView {
  readonly id: string;
  readonly isBuiltin: boolean;
  readonly customized: boolean;
  readonly head: number;
  readonly ledgerRevision: number;
  readonly current: WorkflowGraphRecipe;
  readonly versions: readonly LedgerVersionSummary[];
  readonly builtinUpdated: boolean;
}

export interface SubagentLedgerClientView {
  readonly id: string;
  readonly isBuiltin: boolean;
  readonly customized: boolean;
  readonly head: number;
  readonly ledgerRevision: number;
  readonly current: SubagentDefinitionBody;
  readonly versions: readonly LedgerVersionSummary[];
  readonly builtinUpdated: boolean;
}
