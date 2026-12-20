// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FANQIE_XUANHUAN_SERIAL_RECIPE } from "../../../engine/workflows/novel-workflows.js";
import { applyWorkflowOps, type WorkflowGraphOp, type WorkflowGraphRecipe } from "../../../engine/workflows/workflow-graph.js";
import { computeWorkflowProposalChanges, countWorkflowProposalChanges } from "../../../engine/workflows/workflow-proposal-model.js";
import { WorkflowRecipeEditor } from "./WorkflowRecipeEditor";

type FetchCall = { url: string; method: string; body: any };

const base: WorkflowGraphRecipe = { ...FANQIE_XUANHUAN_SERIAL_RECIPE, revision: 0 };
const ops: WorkflowGraphOp[] = [
  { op: "add_node", node: { type: "step", id: "step-polish", label: "润色", kind: "context-load", tools: ["jingwei.read"] } as never },
  { op: "disconnect", source: "step-draft", target: "step-adversarial-audit" },
  { op: "connect", source: "step-draft", target: "step-polish" },
  { op: "connect", source: "step-polish", target: "step-adversarial-audit" },
  { op: "update_node", id: "step-blueprint", patch: { label: "镜头蓝图·加强" } },
  { op: "remove_node", id: "step-deduce" },
  { op: "connect", source: "step-context", target: "step-blueprint" },
];
const applied = applyWorkflowOps(base, ops);
if (!applied.ok) throw new Error(applied.explanation.what);
const proposed = applied.recipe;
const changes = computeWorkflowProposalChanges(base, proposed);
const proposalBody = {
  ok: true,
  ledgerRevision: 0,
  base,
  proposal: {
    proposalId: "p-1",
    recipeId: base.id,
    baseRevision: 0,
    baseRev: 0,
    counts: countWorkflowProposalChanges(changes),
    changes,
    proposed,
    createdAt: 1,
    updatedAt: 1,
    note: "加一道润色",
    stale: false,
    issueCount: 0,
  },
};

function mockFetch(respond: (call: FetchCall) => { status?: number; body: unknown } | null) {
  const calls: FetchCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const call = { url: String(input), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    const reply = respond(call) ?? { status: 404, body: null };
    return { ok: (reply.status ?? 200) < 400, status: reply.status ?? 200, json: async () => reply.body };
  }));
  return calls;
}

const ledger = {
  id: base.id,
  isBuiltin: true,
  customized: false,
  origin: { kind: "builtin" },
  head: 0,
  ledgerRevision: 0,
  builtinUpdated: false,
  current: base,
  versions: [],
} as never;

function renderEditor(overrides: Partial<Parameters<typeof WorkflowRecipeEditor>[0]> = {}) {
  const props = {
    recipe: base,
    ledger,
    apiBase: "/api/books/book-1",
    onSaved: vi.fn(),
    onDeleted: vi.fn(),
    onCreate: vi.fn(),
    onReload: vi.fn(),
    onDirtyChange: vi.fn(),
    ...overrides,
  };
  return { ...render(<WorkflowRecipeEditor {...props} />), props };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("工作流编辑器：AI 提议差异审阅", () => {
  it("打开方案时拉到提议即进入差异审阅：三色高亮、被删节点幽灵显示、编辑按钮禁用、只有一个实心主按钮", async () => {
    mockFetch((call) => (call.url.endsWith("/proposal") ? { body: proposalBody } : null));
    renderEditor();
    await screen.findByTestId("workflow-proposal-review");

    const ghost = screen.getByTestId("workflow-node-step-deduce").closest(".react-flow__node");
    expect(ghost?.className).toContain("nf-canvas-hl--removed");
    expect(screen.getByTestId("workflow-node-step-polish").closest(".react-flow__node")?.className).toContain("nf-canvas-hl--created");
    expect(screen.getByTestId("workflow-node-step-blueprint").closest(".react-flow__node")?.className).toContain("nf-canvas-hl--changed");

    expect((screen.getByRole("button", { name: "工序" }) as HTMLButtonElement).disabled).toBe(true);
    // 审阅时工具栏的「保存 / 发布」主按钮让位给「接受」
    expect(screen.queryByRole("button", { name: /^保存$/ })).toBeNull();
    expect(screen.getByTestId("workflow-pending-proposal").textContent).toContain("AI 提议（待审）");
    expect(screen.getByTestId("workflow-proposal-items").textContent).toContain("润色");
  });

  it("逐项拒绝后接受：带 proposalId、expectedRevision 与拒绝清单，成功后交回父组件", async () => {
    const accepted = { ...proposed, revision: 1 };
    const calls = mockFetch((call) => {
      if (call.url.endsWith("/proposal") && call.method === "GET") return { body: proposalBody };
      if (call.url.endsWith("/proposal/accept")) return { body: { ok: true, recipe: accepted, ledger: { ...(ledger as object), ledgerRevision: 1, head: 1, current: accepted }, rev: 1, unchanged: false } };
      return null;
    });
    const { props } = renderEditor();
    await screen.findByTestId("workflow-proposal-review");

    const deduceLabel = base.nodes.find((node) => node.id === "step-deduce")!.label;
    fireEvent.click(screen.getByLabelText(`拒绝此项：${deduceLabel}`));
    expect(screen.getByTestId("workflow-proposal-accept").textContent).toBe("接受（其余）");
    fireEvent.click(screen.getByTestId("workflow-proposal-accept"));

    await waitFor(() => expect(props.onSaved).toHaveBeenCalled());
    const post = calls.find((call) => call.method === "POST")!;
    expect(post.url).toBe(`/api/books/book-1/workflow-recipes/${base.id}/proposal/accept`);
    expect(post.body).toEqual({ proposalId: "p-1", expectedRevision: 0, rejectedIds: ["step-deduce"] });
    expect(screen.queryByTestId("workflow-proposal-review")).toBeNull();
    expect(screen.getByTestId("workflow-sync-notice").textContent).toContain("已接受 AI 提议");
  });

  it("接受遇到 409：显示服务端三段式说明并可重新加载", async () => {
    mockFetch((call) => {
      if (call.url.endsWith("/proposal") && call.method === "GET") return { body: proposalBody };
      if (call.url.endsWith("/proposal/accept")) {
        return {
          status: 409,
          body: {
            error: "conflict",
            code: "revision-conflict",
            explanation: { what: "方案在 AI 提议之后又被修改了", why: "直接接受会覆盖之后的修改", action: "全部拒绝后请叙述者重做" },
          },
        };
      }
      return null;
    });
    const { props } = renderEditor();
    await screen.findByTestId("workflow-proposal-review");
    fireEvent.click(screen.getByTestId("workflow-proposal-accept"));
    const error = await screen.findByTestId("workflow-proposal-error");
    expect(error.textContent).toContain("方案在 AI 提议之后又被修改了");
    expect(error.textContent).toContain("原因：直接接受会覆盖之后的修改");
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    expect(props.onReload).toHaveBeenCalled();
  });

  it("全部拒绝：带 proposalId 删除提议，退出审阅", async () => {
    const calls = mockFetch((call) => {
      if (call.url.endsWith("/proposal") && call.method === "GET") return { body: proposalBody };
      if (call.method === "DELETE") return { body: { ok: true, discarded: true } };
      return null;
    });
    renderEditor();
    await screen.findByTestId("workflow-proposal-review");
    fireEvent.click(screen.getByTestId("workflow-proposal-reject-all"));
    await waitFor(() => expect(screen.queryByTestId("workflow-proposal-review")).toBeNull());
    expect(calls.find((call) => call.method === "DELETE")!.url).toBe(`/api/books/book-1/workflow-recipes/${base.id}/proposal?proposalId=p-1`);
  });

  it("稍后再审：收起面板，提议仍在版本抽屉，可再次打开", async () => {
    mockFetch((call) => (call.url.endsWith("/proposal") ? { body: proposalBody } : null));
    renderEditor();
    await screen.findByTestId("workflow-proposal-review");
    fireEvent.click(screen.getByRole("button", { name: /稍后再审/ }));
    expect(screen.queryByTestId("workflow-proposal-review")).toBeNull();
    fireEvent.click(screen.getByTestId("workflow-open-proposal"));
    expect(screen.getByTestId("workflow-proposal-review")).toBeTruthy();
  });

  it("作者有未保存修改时不自动进入审阅，只提示", async () => {
    const draft = { ...base, id: "mine", status: "draft" as const, revision: 1 };
    mockFetch((call) => (call.url.endsWith("/proposal") ? { body: { ...proposalBody, base: draft, proposal: { ...proposalBody.proposal, recipeId: "mine" } } } : null));
    renderEditor({ recipe: draft, ledger: null });
    // 先制造未保存修改，再让提议到达（窗口聚焦触发重拉）
    fireEvent.click(screen.getByRole("button", { name: "工序" }));
    window.dispatchEvent(new Event("focus"));
    await screen.findByTestId("workflow-proposal-waiting");
    expect(screen.queryByTestId("workflow-proposal-review")).toBeNull();
  });
});
