/** 写作门禁三开关：工序开关 > 本书设置 > 默认，以及方案读写与编辑指令对新字段的校验。 */
import { describe, expect, it } from "vitest";

import { FANQIE_XUANHUAN_SERIAL_RECIPE } from "./novel-workflows";
import { createRunState } from "./run-state-machine";
import { applyWorkflowOps, type WorkflowGraphRecipe } from "./workflow-graph";
import { validateWorkflowRecipes, WorkflowStoreError } from "./workflow-store";
import { resolveWritingGate, resolveWritingGates, workflowCommitStrictAcceptance, type WritingGateRun } from "./writing-gates";

const COMMIT_STEP = FANQIE_XUANHUAN_SERIAL_RECIPE.nodes.find((node) => node.type === "step" && (node.tools ?? []).includes("chapter.commit"))!.id;

function recipeWith(patches: Record<string, Record<string, unknown>>): WorkflowGraphRecipe {
  const result = applyWorkflowOps(
    FANQIE_XUANHUAN_SERIAL_RECIPE,
    Object.entries(patches).map(([id, patch]) => ({ op: "update_node" as const, id, patch })),
  );
  if (!result.ok) throw new Error(result.explanation.what);
  return result.recipe;
}

function runOf(recipe: WorkflowGraphRecipe): WritingGateRun {
  const created = createRunState(recipe);
  if (!created.ok) throw new Error(created.explanation.what);
  return { recipe, state: created.state };
}

describe("resolveWritingGate 优先级", () => {
  it("没有运行：只看本书设置；本书没设过三项都关", () => {
    expect(resolveWritingGates({ book: {} })).toEqual({
      strictAcceptance: { value: false, source: "default" },
      blockUnfulfilledBlueprint: { value: false, source: "default" },
      volumeGoalReminder: { value: false, source: "default" },
    });
    expect(resolveWritingGate("blockUnfulfilledBlueprint", { book: { blockUnfulfilledBlueprint: true } })).toEqual({ value: true, source: "book" });
    expect(resolveWritingGate("volumeGoalReminder", { book: { volumeGoalReminder: true }, run: null })).toEqual({ value: true, source: "book" });
  });

  it("工序显式开关覆盖本书设置（开 / 关两个方向）", () => {
    const off = runOf(recipeWith({ [COMMIT_STEP]: { strictAcceptance: false, blockUnfulfilledBlueprint: false } }));
    expect(resolveWritingGate("strictAcceptance", { book: { strictAcceptance: true }, run: off })).toEqual({ value: false, source: "workflow-step", stepId: COMMIT_STEP });
    expect(resolveWritingGate("blockUnfulfilledBlueprint", { book: { blockUnfulfilledBlueprint: true }, run: off }).value).toBe(false);

    const on = runOf(recipeWith({ "step-context": { volumeGoalReminder: true } }));
    expect(resolveWritingGate("volumeGoalReminder", { book: { volumeGoalReminder: false }, run: on })).toEqual({ value: true, source: "workflow-step", stepId: "step-context" });
  });

  it("工序没设：回落本书设置；严格验收在本书也没设时按旧行为（工作流入库默认严格）", () => {
    const run = runOf(FANQIE_XUANHUAN_SERIAL_RECIPE);
    expect(resolveWritingGate("strictAcceptance", { book: {}, run })).toEqual({ value: true, source: "workflow-default" });
    expect(resolveWritingGate("strictAcceptance", { book: { strictAcceptance: false }, run })).toEqual({ value: false, source: "book" });
    expect(resolveWritingGate("blockUnfulfilledBlueprint", { book: {}, run })).toEqual({ value: false, source: "default" });
    expect(resolveWritingGate("volumeGoalReminder", { book: {}, run })).toEqual({ value: false, source: "default" });
  });

  it("停用的工序上的开关不生效", () => {
    const recipe = recipeWith({ "step-context": { volumeGoalReminder: true } });
    const disabled = { ...recipe, nodes: recipe.nodes.map((node) => (node.id === "step-context" ? { ...node, enabled: false } : node)) } as WorkflowGraphRecipe;
    expect(resolveWritingGate("volumeGoalReminder", { book: {}, run: { recipe: disabled, state: runOf(recipe).state } }).value).toBe(false);
  });

  it("旧接口 workflowCommitStrictAcceptance 行为不变：缺省严格，显式 false 关闭", () => {
    expect(workflowCommitStrictAcceptance(runOf(FANQIE_XUANHUAN_SERIAL_RECIPE))).toBe(true);
    expect(workflowCommitStrictAcceptance(runOf(recipeWith({ [COMMIT_STEP]: { strictAcceptance: false } })))).toBe(false);
  });
});

describe("工序门禁字段的读写校验", () => {
  it("编辑指令可设、可清空（null 回到跟随本书设置），非布尔值被拒", () => {
    const set = recipeWith({ [COMMIT_STEP]: { blockUnfulfilledBlueprint: true }, "step-context": { volumeGoalReminder: false } });
    expect(set.nodes.find((node) => node.id === COMMIT_STEP)).toMatchObject({ blockUnfulfilledBlueprint: true });
    expect(set.nodes.find((node) => node.id === "step-context")).toMatchObject({ volumeGoalReminder: false });

    const cleared = applyWorkflowOps(set, [{ op: "update_node", id: COMMIT_STEP, patch: { blockUnfulfilledBlueprint: null } }]);
    expect(cleared.ok).toBe(true);
    if (cleared.ok) expect("blockUnfulfilledBlueprint" in (cleared.recipe.nodes.find((node) => node.id === COMMIT_STEP) ?? {})).toBe(false);

    const bad = applyWorkflowOps(FANQIE_XUANHUAN_SERIAL_RECIPE, [{ op: "update_node", id: COMMIT_STEP, patch: { volumeGoalReminder: "yes" } }]);
    expect(bad.ok).toBe(false);
  });

  it("方案存取保留新字段；非布尔值抛错", () => {
    const recipe = recipeWith({ [COMMIT_STEP]: { blockUnfulfilledBlueprint: true, strictAcceptance: false }, "step-context": { volumeGoalReminder: true } });
    const [validated] = validateWorkflowRecipes([recipe]);
    expect(validated!.nodes.find((node) => node.id === COMMIT_STEP)).toMatchObject({ blockUnfulfilledBlueprint: true, strictAcceptance: false });
    expect(validated!.nodes.find((node) => node.id === "step-context")).toMatchObject({ volumeGoalReminder: true });

    const broken = { ...recipe, nodes: recipe.nodes.map((node) => (node.id === COMMIT_STEP ? { ...node, blockUnfulfilledBlueprint: 1 } : node)) };
    expect(() => validateWorkflowRecipes([broken])).toThrow(WorkflowStoreError);
  });
});
