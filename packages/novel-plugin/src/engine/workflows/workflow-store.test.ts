import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FANQIE_XUANHUAN_SERIAL_RECIPE } from "./novel-workflows.js";
import type { WorkflowGraphRecipe } from "./workflow-graph.js";
import {
  deleteWorkflowRecipe,
  readWorkflowRecipes,
  saveWorkflowRecipe,
  WORKFLOW_RECIPES_RELATIVE_PATH,
  WorkflowStoreError,
} from "./workflow-store.js";
import { LEGACY_WORKFLOW_RECIPES_BACKUP, workflowLedgerPath } from "./workflow-ledger.js";

let bookRoot = "";

beforeEach(async () => {
  bookRoot = await mkdtemp(join(tmpdir(), "novelfork-workflow-store-"));
});

afterEach(async () => {
  await rm(bookRoot, { recursive: true, force: true });
});

const filePath = () => join(bookRoot, WORKFLOW_RECIPES_RELATIVE_PATH);

function draft(patch: Partial<WorkflowGraphRecipe> = {}): WorkflowGraphRecipe {
  return {
    schemaVersion: 2,
    id: "my-flow",
    name: "我的流程",
    commandId: "/novel:mine",
    description: "",
    status: "draft",
    revision: 0,
    nodes: [
      { id: "start", type: "start", label: "开始" },
      { id: "a", type: "step", label: "写", kind: "writer-generate", enabled: true },
      { id: "end", type: "end", label: "完成" },
    ],
    edges: [
      { id: "e1", source: "start", target: "a", kind: "next" },
      { id: "e2", source: "a", target: "end", kind: "next" },
    ],
    resultStrategy: "formal-chapter",
    maxRetries: 1,
    ...patch,
  };
}

async function expectStoreError(promise: Promise<unknown>, code: string, status: number) {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(WorkflowStoreError);
  expect((error as WorkflowStoreError).code).toBe(code);
  expect((error as WorkflowStoreError).status).toBe(status);
  return error as WorkflowStoreError;
}

describe("workflow-store：图结构方案与账本读写", () => {
  it("旧的线性方案文件读取时自动迁移到账本并留 .migrated.bak", async () => {
    await mkdir(join(bookRoot, "story"), { recursive: true });
    const legacy = JSON.stringify([{
      id: "old",
      name: "旧方案",
      commandId: "/novel:old",
      description: "",
      steps: [{ id: "a", kind: "context-load", label: "读上下文", enabled: true }],
      resultStrategy: "formal-chapter",
      requireFinalApproval: false,
      maxRetries: 0,
    }]);
    await writeFile(filePath(), legacy, "utf8");

    const recipes = await readWorkflowRecipes(bookRoot);
    const oldRecipe = recipes.find((r) => r.id === "old")!;
    expect(oldRecipe).toMatchObject({ schemaVersion: 2, status: "published", revision: 1 });
    expect(oldRecipe.nodes.map((node) => node.id)).toEqual(["start", "a", "end"]);
    expect(await readFile(join(bookRoot, LEGACY_WORKFLOW_RECIPES_BACKUP), "utf8")).toBe(legacy);
  });

  it("新建方案：写盘到独立账本，revision 从 1 开始，同时保留出厂预设", async () => {
    const saved = await saveWorkflowRecipe(bookRoot, draft(), { expectedRevision: 0 });
    expect(saved.revision).toBe(1);
    const recipes = await readWorkflowRecipes(bookRoot);
    expect(recipes.map((recipe) => recipe.id)).toEqual(expect.arrayContaining([FANQIE_XUANHUAN_SERIAL_RECIPE.id, "my-flow"]));
  });

  it("按旧版本保存返回 409 与三段式说明，账本磁盘不变", async () => {
    await saveWorkflowRecipe(bookRoot, draft(), { expectedRevision: 0 });
    await saveWorkflowRecipe(bookRoot, draft({ name: "改名" }), { expectedRevision: 1 });
    const ledgerFile = workflowLedgerPath(bookRoot, "my-flow");
    const before = await readFile(ledgerFile, "utf8");
    const error = await expectStoreError(saveWorkflowRecipe(bookRoot, draft({ name: "过期的修改" }), { expectedRevision: 1 }), "revision-conflict", 409);
    expect(error.explanation?.action).toContain("重新读取");
    expect(await readFile(ledgerFile, "utf8")).toBe(before);
  });

  it("结构有问题的方案可以存草稿，但不能发布", async () => {
    const broken = draft({ edges: [{ id: "e1", source: "start", target: "a", kind: "next" }] });
    const saved = await saveWorkflowRecipe(bookRoot, broken, { expectedRevision: 0 });
    expect(saved.status).toBe("draft");
    const error = await expectStoreError(
      saveWorkflowRecipe(bookRoot, { ...broken, status: "published" }, { expectedRevision: 1 }),
      "graph-invalid",
      400,
    );
    expect(error.explanation?.action).toContain("草稿");
  });

  it("迁移兼容：未改过的旧内置副本缺 executionMode 时不落盘，直接读最新出厂版", async () => {
    const legacy = JSON.parse(JSON.stringify(FANQIE_XUANHUAN_SERIAL_RECIPE)) as WorkflowGraphRecipe;
    legacy.nodes = legacy.nodes.map((node) => {
      if (node.type !== "step") return node;
      const rest = { ...node } as Record<string, unknown>;
      delete rest.executionMode;
      return rest as typeof node;
    });
    await mkdir(join(bookRoot, "story"), { recursive: true });
    await writeFile(filePath(), JSON.stringify([legacy], null, 2), "utf8");

    const recipes = await readWorkflowRecipes(bookRoot);
    const read = recipes.find((recipe) => recipe.id === FANQIE_XUANHUAN_SERIAL_RECIPE.id);
    const subagentStepIds = read!.nodes
      .filter((node) => node.type === "step" && node.executionMode === "subagent")
      .map((node) => node.id)
      .sort();
    expect(subagentStepIds.length).toBeGreaterThanOrEqual(2);
    // 旧文件保留为 .migrated.bak，原内容不动
    const raw = JSON.parse(await readFile(join(bookRoot, LEGACY_WORKFLOW_RECIPES_BACKUP), "utf8")) as WorkflowGraphRecipe[];
    expect(raw[0]!.nodes.filter((node) => node.type === "step" && node.executionMode).length).toBe(0);
  });

  it("迁移兼容：作者显式改过 executionMode 的内置方案迁移为本书账本，不被出厂覆盖", async () => {
    const custom = JSON.parse(JSON.stringify(FANQIE_XUANHUAN_SERIAL_RECIPE)) as WorkflowGraphRecipe;
    custom.nodes = custom.nodes.map((node) => {
      if (node.type !== "step") return node;
      return { ...node, executionMode: "autonomous" as const };
    });
    await mkdir(join(bookRoot, "story"), { recursive: true });
    await writeFile(filePath(), JSON.stringify([custom], null, 2), "utf8");

    const recipes = await readWorkflowRecipes(bookRoot);
    const read = recipes.find((recipe) => recipe.id === FANQIE_XUANHUAN_SERIAL_RECIPE.id);
    expect(read!.nodes.filter((node) => node.type === "step" && node.executionMode === "autonomous").length)
      .toBe(read!.nodes.filter((node) => node.type === "step").length);
  });

  it("自定义配方不带委派标记时不受影响", async () => {
    await saveWorkflowRecipe(bookRoot, draft(), { expectedRevision: 0 });
    const recipes = await readWorkflowRecipes(bookRoot);
    const custom = recipes.find((recipe) => recipe.id === "my-flow");
    expect(custom!.nodes.every((node) => node.type !== "step" || !node.executionMode)).toBe(true);
  });

  it("删除要核对版本；纯出厂内置方案不能删除", async () => {
    await saveWorkflowRecipe(bookRoot, draft(), { expectedRevision: 0 });
    await expectStoreError(deleteWorkflowRecipe(bookRoot, "my-flow", { expectedRevision: 0 }), "revision-conflict", 409);
    await deleteWorkflowRecipe(bookRoot, "my-flow", { expectedRevision: 1 });
    expect((await readWorkflowRecipes(bookRoot)).some((recipe) => recipe.id === "my-flow")).toBe(false);

    await expectStoreError(
      deleteWorkflowRecipe(bookRoot, FANQIE_XUANHUAN_SERIAL_RECIPE.id, { expectedRevision: 0 }),
      "builtin-cannot-delete",
      400,
    );
  });
});
