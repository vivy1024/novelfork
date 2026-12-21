// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { WorkflowGraphRecipe, WorkflowStepNode } from "../../../engine/workflows/workflow-graph.js";
import { WORKFLOW_GRAPH_SCHEMA_VERSION } from "../../../engine/workflows/workflow-graph.js";
import { WorkflowInspector } from "./WorkflowInspector";

/**
 * 工作流契约测试（T4.5-3）：
 * 1. 落盘工序（声明 chapter.commit 等引擎落盘工具）的失败策略不能选「跳过继续」；
 * 2. 审校工序暴露「最多自动打回重写轮数」配置（0–5，默认引擎 MAX_AUDIT_AUTO_RETURNS=2）。
 */

function makeRecipe(node: WorkflowStepNode): WorkflowGraphRecipe {
  return {
    schemaVersion: WORKFLOW_GRAPH_SCHEMA_VERSION,
    id: "recipe-1",
    name: "测试方案",
    commandId: "test",
    description: "",
    status: "draft",
    revision: 1,
    scope: "book",
    executionPolicy: "auto",
    nodes: [
      { id: "start", type: "start" },
      node,
      { id: "end", type: "end" },
    ],
    edges: [
      { id: "e1", source: "start", target: node.id, kind: "next" },
      { id: "e2", source: node.id, target: "end", kind: "next" },
    ],
  } as WorkflowGraphRecipe;
}

function stepNode(patch: Partial<WorkflowStepNode>): WorkflowStepNode {
  return {
    id: "step-1",
    type: "step",
    kind: "writer-generate",
    name: "写正文",
    ...patch,
  } as WorkflowStepNode;
}

function renderInspector(node: WorkflowStepNode, overrides: Partial<Parameters<typeof WorkflowInspector>[0]> = {}) {
  const props = {
    recipe: makeRecipe(node),
    issues: [],
    selection: { kind: "node", id: node.id } as const,
    editable: true,
    onOps: vi.fn(),
    onSelect: vi.fn(),
    ...overrides,
  };
  return { ...render(<WorkflowInspector {...props} />), props };
}

function expandAdvancedLayer() {
  const toggle = screen.queryByRole("button", { name: /工具、技能与分支（高级）/ });
  if (toggle) fireEvent.click(toggle);
}

function failureOptions(): string[] {
  const select = screen.getByLabelText("失败时") as HTMLSelectElement;
  return [...select.options].map((option) => option.textContent ?? "");
}

function autoReturnsInput(): HTMLInputElement {
  return screen.getByLabelText("最多自动打回重写轮数") as HTMLInputElement;
}

afterEach(cleanup);

describe("WorkflowInspector 落盘工序失败策略契约", () => {
  it("声明落盘工具（chapter.commit）的工序，失败策略没有「跳过继续」", () => {
    renderInspector(stepNode({ tools: ["chapter.commit"] }));
    expandAdvancedLayer();
    const options = failureOptions();
    expect(options).not.toContain("跳过继续");
    expect(options).toContain("停下等作者处理");
    expect(options).toContain("自动重试");
    expect(screen.getByTestId("persist-no-skip-note").textContent).toContain("失败不能跳过");
  });

  it("普通工序保留「跳过继续」选项", () => {
    renderInspector(stepNode({ tools: [] }));
    expandAdvancedLayer();
    expect(failureOptions()).toContain("跳过继续");
    expect(screen.queryByTestId("persist-no-skip-note")).toBeNull();
  });

  it("磁盘上已存 skip 的落盘工序按引擎语义（等同 stop）回显，不再亮出无效的跳过", () => {
    renderInspector(stepNode({ tools: ["chapter.commit"], onFailure: "skip" }));
    expandAdvancedLayer();
    const select = screen.getByLabelText("失败时") as HTMLSelectElement;
    expect(select.value).toBe("stop");
  });

  it("未声明工具的草稿工序不拦跳过（与引擎 writesChapter 判定一致：只认声明了的落盘工具）", () => {
    renderInspector(stepNode({ tools: undefined as never }));
    expandAdvancedLayer();
    expect(failureOptions()).toContain("跳过继续");
  });
});

describe("WorkflowInspector 审校工序自动打回轮数", () => {
  it("审校工序显示轮数配置，缺省值 = 引擎默认 2", () => {
    renderInspector(stepNode({ kind: "audit", name: "审校", tools: [] }));
    expandAdvancedLayer();
    const input = screen.getByLabelText("最多自动打回重写轮数") as HTMLInputElement;
    expect(input.value).toBe("2");
    expect(input.min).toBe("0");
    expect(input.max).toBe("5");
  });

  it("非审校工序不显示轮数配置", () => {
    renderInspector(stepNode({ kind: "writer-generate", tools: [] }));
    expect(screen.queryByLabelText("最多自动打回重写轮数")).toBeNull();
  });

  it("对抗审校同样显示；超出 0–5 的输入不产生编辑指令", () => {
    const { props } = renderInspector(stepNode({ kind: "adversarial-audit", name: "对抗审校", tools: [] }));
    expandAdvancedLayer();
    const input = screen.getByLabelText("最多自动打回重写轮数") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "9" } });
    expect(props.onOps).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "-1" } });
    expect(props.onOps).not.toHaveBeenCalled();
  });

  it("设置轮数为非默认值时下发编辑指令；改回默认值归零存 null", () => {
    const { props } = renderInspector(stepNode({ kind: "audit", name: "审校", tools: [] }));
    expandAdvancedLayer();
    const input = screen.getByLabelText("最多自动打回重写轮数") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "3" } });
    expect(props.onOps).toHaveBeenCalledTimes(1);
    const [ops] = props.onOps.mock.calls[0] as [Array<{ op: string; patch?: Record<string, unknown> }>];
    expect(ops[0]?.op).toBe("update_node");
    expect(ops[0]?.patch?.maxAutoReturns).toBe(3);
  });

  it("已配置轮数的工序回显自己的值而非引擎默认", () => {
    renderInspector(stepNode({ kind: "audit", name: "审校", tools: [], maxAutoReturns: 5 }));
    expandAdvancedLayer();
    expect((screen.getByLabelText("最多自动打回重写轮数") as HTMLInputElement).value).toBe("5");
  });
});

describe("写作门禁开关（工序覆盖本书设置）", () => {
  it("落盘工序显示「严格验收」「没写到也拦」，缺省都是「跟随本书设置」；不显示本卷目标", () => {
    renderInspector(stepNode({ kind: "post-settlement", name: "落盘", tools: ["chapter.commit"] }));
    expandAdvancedLayer();
    expect((screen.getByLabelText("严格验收") as HTMLSelectElement).value).toBe("inherit");
    expect((screen.getByLabelText("没写到也拦") as HTMLSelectElement).value).toBe("inherit");
    expect(screen.queryByLabelText("写前提示「本卷目标」")).toBeNull();
    expect(screen.getByTestId("writing-gate-strictAcceptance").textContent).toContain("跟随本书设置");
  });

  it("切到开 / 关下发布尔值，切回跟随本书设置下发 null（清掉工序开关）", () => {
    const { props } = renderInspector(stepNode({ kind: "post-settlement", name: "落盘", tools: ["chapter.commit"], blockUnfulfilledBlueprint: true }));
    expandAdvancedLayer();
    const select = screen.getByLabelText("没写到也拦") as HTMLSelectElement;
    expect(select.value).toBe("on");
    fireEvent.change(select, { target: { value: "off" } });
    fireEvent.change(select, { target: { value: "inherit" } });
    fireEvent.change(screen.getByLabelText("严格验收"), { target: { value: "on" } });
    const patches = props.onOps.mock.calls.map(([ops]) => (ops as Array<{ patch?: Record<string, unknown> }>)[0]?.patch);
    expect(patches).toEqual([{ blockUnfulfilledBlueprint: false }, { blockUnfulfilledBlueprint: null }, { strictAcceptance: true }]);
  });

  it("写前工序显示「写前提示本卷目标」", () => {
    const { props } = renderInspector(stepNode({ kind: "context-load", name: "装配上下文", tools: ["chapter.preflight"] }));
    expandAdvancedLayer();
    const select = screen.getByLabelText("写前提示「本卷目标」") as HTMLSelectElement;
    expect(select.value).toBe("inherit");
    expect(screen.queryByLabelText("没写到也拦")).toBeNull();
    fireEvent.change(select, { target: { value: "on" } });
    expect((props.onOps.mock.calls[0]![0] as Array<{ patch?: Record<string, unknown> }>)[0]?.patch).toEqual({ volumeGoalReminder: true });
  });
});
