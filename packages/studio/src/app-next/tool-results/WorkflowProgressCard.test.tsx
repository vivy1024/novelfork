import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WorkflowProgressRenderer } from "./WorkflowProgressCard";

afterEach(() => cleanup());

const proposalResult = {
  ok: true,
  summary: "已为已发布方案生成修改提议",
  data: {
    recipeId: "fanqie",
    title: "「番茄玄幻」的修改提议",
    proposal: {
      proposalId: "p-1",
      recipeId: "fanqie",
      counts: { created: 2, changed: 1, removed: 1, meta: 1 },
      stale: false,
      note: "加一道润色",
    },
    artifact: {
      kind: "workbench-deep-link",
      id: "workflow-proposal:fanqie",
      metadata: { label: "打开差异预览", target: { type: "workflow-proposal", recipeId: "fanqie" } },
    },
  },
};

describe("workflow.manage 提议结果卡", () => {
  it("显示新增 / 修改 / 删除计数，说明尚未生效，点击按钮经深链打开差异预览", () => {
    const onOpenArtifact = vi.fn();
    render(<>{WorkflowProgressRenderer({ toolName: "workflow.manage", result: proposalResult, onOpenArtifact })}</>);
    const card = screen.getByTestId("workflow-proposal-card");
    expect(card.textContent).toContain("新增 2");
    expect(card.textContent).toContain("修改 2");
    expect(card.textContent).toContain("删除 1");
    expect(card.textContent).toContain("接受后才生效");
    fireEvent.click(screen.getByTestId("workflow-proposal-open"));
    expect(onOpenArtifact).toHaveBeenCalledWith(expect.objectContaining({ kind: "workbench-deep-link", id: "workflow-proposal:fanqie" }));
  });

  it("没有打开能力时不显示按钮；运行进度结果仍走原进度卡", () => {
    render(<>{WorkflowProgressRenderer({ toolName: "workflow.manage", result: proposalResult })}</>);
    expect(screen.queryByTestId("workflow-proposal-open")).toBeNull();
    cleanup();
    render(<>{WorkflowProgressRenderer({ toolName: "workflow.step", result: { ok: true, data: { title: "写章", steps: [], status: "running" } } })}</>);
    expect(screen.getByTestId("workflow-progress-card")).toBeTruthy();
  });
});
