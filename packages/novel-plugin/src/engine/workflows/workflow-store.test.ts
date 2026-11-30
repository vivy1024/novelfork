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

describe("runner / gate 节点校验与导入导出", () => {
  function mediaRecipe(patch: Record<string, unknown> = {}): WorkflowGraphRecipe {
    return draft({
      id: "media-flow",
      nodes: [
        { id: "start", type: "start", label: "开始" },
        { id: "gen", type: "runner", label: "生成分镜", runnerKind: "multimodal", outputPorts: [{ id: "board", mediaType: "storyboard" }] },
        { id: "qc", type: "gate", label: "质量门禁", approver: "auto", conditionExpr: "candidate.score >= 80", outcomes: ["pass"] },
        { id: "end", type: "end", label: "完成" },
      ] as WorkflowGraphRecipe["nodes"],
      edges: [
        { id: "e1", source: "start", target: "gen", kind: "next" },
        { id: "e2", source: "gen", target: "qc", kind: "next" },
        { id: "e3", source: "qc", target: "end", kind: "next" },
      ],
      status: "published",
      ...patch,
    });
  }

  it("含 runner / gate 的合法方案能保存并原样读回", async () => {
    await saveWorkflowRecipe(bookRoot, mediaRecipe(), { expectedRevision: 0 });
    const recipes = await readWorkflowRecipes(bookRoot);
    const saved = recipes.find((recipe) => recipe.id === "media-flow")!;
    const gen = saved.nodes.find((node) => node.id === "gen") as { type: string; runnerKind?: string; outputPorts?: { mediaType?: string }[] };
    expect(gen.type).toBe("runner");
    expect(gen.runnerKind).toBe("multimodal");
    expect(gen.outputPorts?.[0]?.mediaType).toBe("storyboard");
    const qc = saved.nodes.find((node) => node.id === "qc") as { type: string; approver?: string; conditionExpr?: string };
    expect(qc.type).toBe("gate");
    expect(qc.approver).toBe("auto");
    expect(qc.conditionExpr).toBe("candidate.score >= 80");
  });

  it("runnerKind / mediaType / 端口 id 不合法时拒绝落盘", async () => {
    const badKind = mediaRecipe({
      nodes: mediaRecipe().nodes.map((node) => node.id === "gen" ? { ...node, runnerKind: "wizard" } : node) as WorkflowGraphRecipe["nodes"],
    });
    await expectStoreError(saveWorkflowRecipe(bookRoot, badKind, { expectedRevision: 0 }), "INVALID_WORKFLOW_RECIPES", 400);

    const badMedia = mediaRecipe({
      nodes: mediaRecipe().nodes.map((node) =>
        node.id === "gen" ? { ...node, outputPorts: [{ id: "board", mediaType: "hologram" }] } : node) as WorkflowGraphRecipe["nodes"],
    });
    await expectStoreError(saveWorkflowRecipe(bookRoot, badMedia, { expectedRevision: 0 }), "INVALID_WORKFLOW_RECIPES", 400);

    const dupPorts = mediaRecipe({
      nodes: mediaRecipe().nodes.map((node) =>
        node.id === "gen" ? { ...node, outputPorts: [{ id: "a" }, { id: "a" }] } : node) as WorkflowGraphRecipe["nodes"],
    });
    await expectStoreError(saveWorkflowRecipe(bookRoot, dupPorts, { expectedRevision: 0 }), "INVALID_WORKFLOW_RECIPES", 400);
  });

  it("导出自描述 JSON 包，rename / reject / overwrite 三种冲突策略", async () => {
    const { exportWorkflowRecipePackage, importWorkflowRecipePackage, WORKFLOW_RECIPE_EXPORT_FORMAT } = await import("./workflow-export.js");
    await saveWorkflowRecipe(bookRoot, mediaRecipe(), { expectedRevision: 0 });

    // 导出：格式自描述，recipe 是完整图。
    const pkg = await exportWorkflowRecipePackage(bookRoot, "media-flow");
    expect(pkg.format).toBe(WORKFLOW_RECIPE_EXPORT_FORMAT);
    expect(pkg.schemaVersion).toBe(1);
    expect(pkg.recipe.id).toBe("media-flow");
    expect(pkg.exportedAt).toBeGreaterThan(0);

    // reject：同 id 已存在被拒。
    await expectStoreError(importWorkflowRecipePackage(bookRoot, pkg, { conflictStrategy: "reject" }), "recipe-exists", 409);

    // rename（默认）：换成新 id 落账本，原名不动。
    const renamed = await importWorkflowRecipePackage(bookRoot, JSON.parse(JSON.stringify(pkg)));
    expect(renamed.renamed).toBe(true);
    expect(renamed.view.id).toContain("media-flow-import");
    expect(renamed.view.current.nodes.some((node) => node.type === "runner")).toBe(true);
    expect((await readWorkflowRecipes(bookRoot)).some((recipe) => recipe.id === "media-flow")).toBe(true);

    // overwrite：同 id 覆盖（乐观锁按账本修订号）。
    const overwritten = await importWorkflowRecipePackage(bookRoot, JSON.parse(JSON.stringify(pkg)), { conflictStrategy: "overwrite" });
    expect(overwritten.renamed).toBe(false);
    expect(overwritten.view.id).toBe("media-flow");

    // 不是导出包 / 版本不对：拒绝。
    await expectStoreError(importWorkflowRecipePackage(bookRoot, { format: "other" }), "invalid-package-format", 400);
    await expectStoreError(
      importWorkflowRecipePackage(bookRoot, { ...JSON.parse(JSON.stringify(pkg)), schemaVersion: 99 }),
      "unsupported-package-version",
      400,
    );
  });

  it("结构有问题的已发布方案不能导入；改成草稿允许带问题导入", async () => {
    const { exportWorkflowRecipePackage, importWorkflowRecipePackage } = await import("./workflow-export.js");
    await saveWorkflowRecipe(bookRoot, mediaRecipe(), { expectedRevision: 0 });
    const pkg = await exportWorkflowRecipePackage(bookRoot, "media-flow");
    // 破坏结构：删掉门禁到终点的连线。
    const broken = JSON.parse(JSON.stringify(pkg)) as typeof pkg;
    (broken.recipe as { edges: unknown[] }).edges = (broken.recipe.edges as { id: string }[]).filter((edge) => edge.id !== "e3");
    // published 的坏图在字段校验阶段就会被 assertPublishable 拦下（graph-invalid）。
    await expectStoreError(importWorkflowRecipePackage(bookRoot, broken), "graph-invalid", 400);
    // 草稿允许带问题导入（画布再修）。
    const draftPkg = JSON.parse(JSON.stringify(broken)) as typeof pkg;
    (draftPkg.recipe as { status: string }).status = "draft";
    const imported = await importWorkflowRecipePackage(bookRoot, draftPkg);
    expect(imported.issues.length).toBeGreaterThan(0);
    expect(imported.view.current.status).toBe("draft");
  });

  it("病态导入包被大小防护拦下：节点 / 连线 / 判定表达式超限（M6）", async () => {
    const { exportWorkflowRecipePackage, importWorkflowRecipePackage } = await import("./workflow-export.js");
    await saveWorkflowRecipe(bookRoot, mediaRecipe(), { expectedRevision: 0 });
    const pkg = await exportWorkflowRecipePackage(bookRoot, "media-flow");

    const clone = () => JSON.parse(JSON.stringify(pkg)) as typeof pkg;

    const manyNodes = clone();
    (manyNodes.recipe as { nodes: unknown[] }).nodes = Array.from({ length: 201 }, (_, i) => ({ id: `n${i}`, type: "step", label: "x" }));
    await expectStoreError(importWorkflowRecipePackage(bookRoot, manyNodes), "package-too-large", 400);

    const manyEdges = clone();
    (manyEdges.recipe as { edges: unknown[] }).edges = Array.from({ length: 401 }, (_, i) => ({ id: `e${i}`, source: "a", target: "b", kind: "next" }));
    await expectStoreError(importWorkflowRecipePackage(bookRoot, manyEdges), "package-too-large", 400);

    const longExpr = clone();
    (longExpr.recipe as { nodes: { id: string; conditionExpr?: string }[] }).nodes =
      (longExpr.recipe.nodes as { id: string; conditionExpr?: string }[]).map((node) =>
        node.id === "qc" ? { ...node, conditionExpr: "true && ".repeat(400) + "true" } : node);
    await expectStoreError(importWorkflowRecipePackage(bookRoot, longExpr), "package-too-large", 400);
  });

  it("overwrite 传入 expectedRevision 时按乐观锁校验，过期即 409（M6）", async () => {
    const { exportWorkflowRecipePackage, importWorkflowRecipePackage } = await import("./workflow-export.js");
    await saveWorkflowRecipe(bookRoot, mediaRecipe(), { expectedRevision: 0 });
    const pkg = await exportWorkflowRecipePackage(bookRoot, "media-flow");

    // 当前账本修订号是 1：传入正确的期望值可以覆盖，过期的被拒绝。
    await expectStoreError(
      importWorkflowRecipePackage(bookRoot, JSON.parse(JSON.stringify(pkg)), { conflictStrategy: "overwrite", expectedRevision: 0 }),
      "revision-conflict",
      409,
    );
    const okOverwrite = await importWorkflowRecipePackage(bookRoot, JSON.parse(JSON.stringify(pkg)), { conflictStrategy: "overwrite", expectedRevision: 1 });
    expect(okOverwrite.view.id).toBe("media-flow");
    // 覆盖之后修订号前进，同样的旧期望值再次被拒。
    await expectStoreError(
      importWorkflowRecipePackage(bookRoot, JSON.parse(JSON.stringify(pkg)), { conflictStrategy: "overwrite", expectedRevision: 1 }),
      "revision-conflict",
      409,
    );
  });
});
