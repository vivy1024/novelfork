import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WORKFLOW_GRAPH_SCHEMA_VERSION, type WorkflowGraphRecipe } from "../../../engine/workflows/workflow-graph.js";
import { workflowRecipeToDrawioXml } from "../../../engine/workflows/workflow-drawio-codec.js";
import {
  HANDLE_IN,
  HANDLE_NEXT,
  HANDLE_REJECT,
  HANDLE_REJECT_IN,
  isValidWorkflowConnection,
} from "./workflow-canvas-model";
import { WorkflowDrawioEditor } from "./WorkflowDrawioEditor";
import { WorkflowProposalReviewPanel } from "./WorkflowProposalReviewPanel";

const sampleRecipe: WorkflowGraphRecipe = {
  schemaVersion: WORKFLOW_GRAPH_SCHEMA_VERSION,
  id: "guard-test",
  name: "连线守卫测试",
  commandId: "/novel:guard-test",
  description: "",
  status: "published",
  revision: 1,
  nodes: [
    { id: "start", type: "start", label: "开始" },
    { id: "draft", type: "step", label: "起草", kind: "writer-generate", enabled: true },
    { id: "audit", type: "step", label: "审查", kind: "audit", enabled: true, requiresApproval: true },
    { id: "gate", type: "gate", label: "人工门禁", approver: "author", enabled: true },
    { id: "auto-gate", type: "gate", label: "自动门禁", approver: "auto", conditionExpr: "ok", enabled: true },
    { id: "end", type: "end", label: "完成" },
  ],
  edges: [
    { id: "e1", source: "start", target: "draft", kind: "next" },
    { id: "e2", source: "draft", target: "audit", kind: "next" },
    { id: "e3", source: "audit", target: "gate", kind: "next" },
    { id: "e4", source: "gate", target: "auto-gate", kind: "next" },
    { id: "e5", source: "auto-gate", target: "end", kind: "next" },
  ],
  resultStrategy: "formal-chapter",
  maxRetries: 1,
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("isValidWorkflowConnection 端口连线守卫", () => {
  it("拒绝自环、连向起点、从终点连出、重复无条件 next 以及正向成环", () => {
    expect(isValidWorkflowConnection(sampleRecipe, { source: "draft", target: "draft", sourceHandle: HANDLE_NEXT, targetHandle: HANDLE_IN })).toBe(false);
    expect(isValidWorkflowConnection(sampleRecipe, { source: "draft", target: "start", sourceHandle: HANDLE_NEXT, targetHandle: HANDLE_IN })).toBe(false);
    expect(isValidWorkflowConnection(sampleRecipe, { source: "end", target: "draft", sourceHandle: HANDLE_NEXT, targetHandle: HANDLE_IN })).toBe(false);
    // 重复无条件 next
    expect(isValidWorkflowConnection(sampleRecipe, { source: "start", target: "draft", sourceHandle: HANDLE_NEXT, targetHandle: HANDLE_IN })).toBe(false);
    // 正向成环：gate -> draft
    expect(isValidWorkflowConnection(sampleRecipe, { source: "gate", target: "draft", sourceHandle: HANDLE_NEXT, targetHandle: HANDLE_IN })).toBe(false);
    // 合法正向连接
    expect(isValidWorkflowConnection(sampleRecipe, { source: "draft", target: "end", sourceHandle: HANDLE_NEXT, targetHandle: HANDLE_IN })).toBe(true);
  });

  it("打回线仅限需确认工序或人工门禁指向上游工序/执行器，且每个源最多一条", () => {
    // 合法：audit (requiresApproval) -> draft (upstream step)
    expect(isValidWorkflowConnection(sampleRecipe, { source: "audit", target: "draft", sourceHandle: HANDLE_REJECT, targetHandle: HANDLE_REJECT_IN })).toBe(true);
    // 合法：gate (author) -> draft
    expect(isValidWorkflowConnection(sampleRecipe, { source: "gate", target: "draft", sourceHandle: HANDLE_REJECT, targetHandle: HANDLE_REJECT_IN })).toBe(true);
    // 非法：draft 不需要确认
    expect(isValidWorkflowConnection(sampleRecipe, { source: "draft", target: "audit", sourceHandle: HANDLE_REJECT, targetHandle: HANDLE_REJECT_IN })).toBe(false);
    // 非法：auto-gate 不能打回
    expect(isValidWorkflowConnection(sampleRecipe, { source: "auto-gate", target: "draft", sourceHandle: HANDLE_REJECT, targetHandle: HANDLE_REJECT_IN })).toBe(false);
    // 非法：目标不是上游
    expect(isValidWorkflowConnection(sampleRecipe, { source: "audit", target: "gate", sourceHandle: HANDLE_REJECT, targetHandle: HANDLE_REJECT_IN })).toBe(false);
    // 非法：已有打回线
    const withReject = {
      ...sampleRecipe,
      edges: [...sampleRecipe.edges, { id: "er1", source: "audit", target: "draft", kind: "reject" as const }],
    };
    expect(isValidWorkflowConnection(withReject, { source: "audit", target: "draft", sourceHandle: HANDLE_REJECT, targetHandle: HANDLE_REJECT_IN })).toBe(false);
  });
});

describe("WorkflowDrawioEditor", () => {
  it("静态资源不可用时展示三段指引并提供 XML 文本兜底转回", async () => {
    const encoded = workflowRecipeToDrawioXml(sampleRecipe);
    expect(encoded.ok).toBe(true);
    const onProposalCreated = vi.fn();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith("/drawio/index.html") && init?.method === "HEAD") {
        return new Response(null, { status: 404 });
      }
      if (url.includes("/workflow-recipes/guard-test/drawio") && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, outcome: "proposal", notice: { what: "已生成提议" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    });

    render(
      <WorkflowDrawioEditor
        recipe={sampleRecipe}
        apiBase="/api/books/book-1"
        expectedRevision={1}
        isUnsavedNew={false}
        onBackToCanvas={() => undefined}
        onApplied={() => undefined}
        onApplyLocal={() => undefined}
        onProposalCreated={onProposalCreated}
      />,
    );

    await screen.findByTestId("workflow-drawio-unavailable");
    fireEvent.click(screen.getByTestId("workflow-drawio-xml-toggle"));
    expect(screen.getByTestId("workflow-drawio-xml-textarea")).toBeTruthy();

    fireEvent.click(screen.getByTestId("workflow-drawio-propose"));
    await waitFor(() => expect(onProposalCreated).toHaveBeenCalledTimes(1));
    expect(onProposalCreated).toHaveBeenCalledWith({ note: "已生成提议" });
  });

  it("远端会话仅 revision 或属性顺序不同不误报冲突；真有结构差异才进入 conflict", async () => {
    const encoded = workflowRecipeToDrawioXml(sampleRecipe);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    // 模拟仅 revision 变化 + mxCell 属性顺序重排（语义与 sampleRecipe 完全一致）
    const reorderedXml = encoded.xml.replace(
      /<mxCell id="start" value="([^"]*)" style="([^"]*)" vertex="1" parent="1">/,
      '<mxCell parent="1" vertex="1" style="$2" value="$1" id="start">',
    );
    const sameSemanticWithNewRev = workflowRecipeToDrawioXml({ ...sampleRecipe, revision: 99 });
    expect(sameSemanticWithNewRev.ok).toBe(true);
    if (!sameSemanticWithNewRev.ok) return;

    let remoteXml = sameSemanticWithNewRev.xml === encoded.xml ? reorderedXml : sameSemanticWithNewRev.xml;
    // 确保字符串确实不同于初始编码
    if (remoteXml === encoded.xml) {
      remoteXml = reorderedXml.replace('<mxfile ', '<mxfile  ');
    }

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith("/drawio/index.html") && init?.method === "HEAD") {
        return new Response(null, { status: 200 });
      }
      if (url.endsWith("/drawio-sessions") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ sessions: [{ id: "sess-1", title: `工作流 · ${sampleRecipe.name} [${sampleRecipe.id}]` }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/drawio-sessions/sess-1") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ id: "sess-1", revision: 2, xml: remoteXml }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    });

    const { unmount } = render(
      <WorkflowDrawioEditor
        recipe={sampleRecipe}
        apiBase="/api/books/book-1"
        expectedRevision={1}
        isUnsavedNew={false}
        narratorId="narrator-1"
        onBackToCanvas={() => undefined}
        onApplied={() => undefined}
        onApplyLocal={() => undefined}
        onProposalCreated={() => undefined}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("workflow-drawio-sync-status").textContent).toBe("已连接叙述者会话");
    });
    expect(screen.queryByTestId("workflow-drawio-load-remote")).toBeNull();
    unmount();

    // 真实结构差异（新增自由图形）仍应进入 conflict 并提供载入按钮
    remoteXml = encoded.xml.replace(
      "</root>",
      '<mxCell id="extra-box" value="新增审校节点" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="300" y="100" width="120" height="60" as="geometry"/></mxCell></root>',
    );
    render(
      <WorkflowDrawioEditor
        recipe={sampleRecipe}
        apiBase="/api/books/book-1"
        expectedRevision={1}
        isUnsavedNew={false}
        narratorId="narrator-1"
        onBackToCanvas={() => undefined}
        onApplied={() => undefined}
        onApplyLocal={() => undefined}
        onProposalCreated={() => undefined}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("workflow-drawio-sync-status").textContent).toBe("检测到远端差异");
    });
    expect(screen.getByTestId("workflow-drawio-load-remote")).toBeTruthy();
  });
});

describe("WorkflowProposalReviewPanel 来源文案区分", () => {
  const baseProposal = {
    proposalId: "prop-1",
    recipeId: sampleRecipe.id,
    baseRevision: 1,
    baseRev: 1,
    counts: { created: 1, changed: 0, removed: 0, meta: 0 },
    changes: {
      nodes: { created: ["n1"], changed: [], removed: [] },
      edges: { created: [], changed: [], removed: [] },
      meta: [],
    },
    proposed: sampleRecipe,
    createdAt: 1,
    updatedAt: 1,
    stale: true,
    issueCount: 0,
  };

  it("作者 draw.io 提议显示 draw.io 提议（待审），AI 提议保持 AI 提议（待审）", () => {
    const { unmount } = render(
      <WorkflowProposalReviewPanel
        proposal={{ ...baseProposal, note: "从 draw.io 同步工作流改动" }}
        items={[{ id: "n1", target: "node", kind: "created", label: "新节点" }]}
        rejectedIds={new Set()}
        busy={false}
        error={null}
        onToggleReject={() => undefined}
        onFocusItem={() => undefined}
        onAccept={() => undefined}
        onRejectAll={() => undefined}
        onClose={() => undefined}
        onReload={() => undefined}
      />,
    );

    expect(screen.getByTestId("workflow-proposal-review").textContent).toContain("draw.io 提议（待审）");
    expect(screen.getByTestId("workflow-proposal-stale").textContent).toContain("draw.io");
    unmount();

    render(
      <WorkflowProposalReviewPanel
        proposal={{ ...baseProposal, narratorId: "narrator-1", note: "补充润色工序" }}
        items={[{ id: "n1", target: "node", kind: "created", label: "新节点" }]}
        rejectedIds={new Set()}
        busy={false}
        error={null}
        onToggleReject={() => undefined}
        onFocusItem={() => undefined}
        onAccept={() => undefined}
        onRejectAll={() => undefined}
        onClose={() => undefined}
        onReload={() => undefined}
      />,
    );

    expect(screen.getByTestId("workflow-proposal-review").textContent).toContain("AI 提议（待审）");
    expect(screen.getByTestId("workflow-proposal-stale").textContent).toContain("叙述者");
  });
});
