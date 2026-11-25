import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  copySubagentInLedger,
  deleteSubagentLedger,
  getSubagentView,
  LEGACY_CUSTOM_SUBAGENTS_BACKUP,
  listSubagentViews,
  rollbackSubagentLedger,
  saveSubagentToLedger,
  sealSubagentVersion,
  setSubagentHead,
  SUBAGENT_LEDGERS_DIR,
} from "./agents/subagent-ledger.js";
import { CUSTOM_SUBAGENTS_RELATIVE_PATH } from "./agents/custom-subagents.js";
import { FANQIE_XUANHUAN_SERIAL_RECIPE } from "./workflows/novel-workflows.js";
import {
  copyWorkflowRecipeInLedger,
  deleteWorkflowRecipeLedger,
  getWorkflowRecipeView,
  labelWorkflowRecipeVersion,
  LEGACY_WORKFLOW_RECIPES_BACKUP,
  listWorkflowRecipeViews,
  rollbackWorkflowRecipeLedger,
  saveWorkflowRecipeToLedger,
  sealWorkflowRecipeVersion,
  setWorkflowRecipeHead,
  WORKFLOW_LEDGERS_DIR,
} from "./workflows/workflow-ledger.js";
import { WORKFLOW_RECIPES_RELATIVE_PATH } from "./workflows/workflow-store.js";
import type { WorkflowGraphRecipe } from "./workflows/workflow-graph.js";

let bookRoot = "";

beforeEach(async () => {
  bookRoot = await mkdtemp(join(tmpdir(), "novelfork-ledger-"));
});

afterEach(async () => {
  await rm(bookRoot, { recursive: true, force: true });
});

function customDraft(patch: Partial<WorkflowGraphRecipe> = {}): WorkflowGraphRecipe {
  return {
    schemaVersion: 2,
    id: "custom-flow",
    name: "我的流派流程",
    commandId: "/novel:custom-flow",
    description: "测试流程",
    status: "published",
    revision: 0,
    nodes: [
      { id: "start", type: "start", label: "开始" },
      { id: "step-write", type: "step", label: "执笔", kind: "writer-generate", enabled: true, executionMode: "subagent", agentId: "nf-writer" },
      { id: "end", type: "end", label: "完成" },
    ],
    edges: [
      { id: "e1", source: "start", target: "step-write", kind: "next" },
      { id: "e2", source: "step-write", target: "end", kind: "next" },
    ],
    resultStrategy: "formal-chapter",
    maxRetries: 1,
    ...patch,
  };
}

describe("P1 版本账本：工作流与子代理统一模型", () => {
  it("内置方案未改不落盘（rev 0）；首次编辑直落 rev 1 且 id 不变；未封存原地更新，封存后开 rev 2", async () => {
    const initialViews = await listWorkflowRecipeViews(bookRoot);
    const fanqie0 = initialViews.find((v) => v.id === FANQIE_XUANHUAN_SERIAL_RECIPE.id)!;
    expect(fanqie0.isBuiltin).toBe(true);
    expect(fanqie0.customized).toBe(false);
    expect(fanqie0.head).toBe(0);
    expect(fanqie0.ledgerRevision).toBe(0);

    // 首次编辑出厂方案 → rev 1，id 不变
    const edit1 = await saveWorkflowRecipeToLedger(
      bookRoot,
      { ...fanqie0.current, name: "番茄玄幻·我的微调" },
      { expectedRevision: 0, createdBy: "author", note: "微调名字" },
    );
    expect(edit1.rev).toBe(1);
    expect(edit1.createdNewVersion).toBe(true);
    expect(edit1.view.id).toBe(FANQIE_XUANHUAN_SERIAL_RECIPE.id);
    expect(edit1.view.customized).toBe(true);
    expect(edit1.view.ledgerRevision).toBe(1);
    expect(edit1.view.versions[0]?.parentRev).toBe(0);

    // 未封存时作者连续编辑原地更新 rev 1（不刷爆版本），ledgerRevision 递增到 2
    const edit1Again = await saveWorkflowRecipeToLedger(
      bookRoot,
      { ...edit1.view.current, name: "番茄玄幻·再改名" },
      { expectedRevision: 1, createdBy: "author" },
    );
    expect(edit1Again.rev).toBe(1);
    expect(edit1Again.createdNewVersion).toBe(false);
    expect(edit1Again.view.ledgerRevision).toBe(2);
    expect(edit1Again.view.versions).toHaveLength(1);

    // 模拟运行启动封存 rev 1
    const sealedRev = await sealWorkflowRecipeVersion(bookRoot, FANQIE_XUANHUAN_SERIAL_RECIPE.id);
    expect(sealedRev).toBe(1);

    // 封存后再改 → 自动开 rev 2，parentRev = 1
    const edit2 = await saveWorkflowRecipeToLedger(
      bookRoot,
      { ...edit1Again.view.current, name: "番茄玄幻·v2" },
      { expectedRevision: 2, createdBy: "author", note: "封存后迭代" },
    );
    expect(edit2.rev).toBe(2);
    expect(edit2.createdNewVersion).toBe(true);
    expect(edit2.view.head).toBe(2);
    expect(edit2.view.versions).toHaveLength(2);
    expect(edit2.view.versions[0]?.sealed).toBe(true);
    expect(edit2.view.versions[1]?.parentRev).toBe(1);

    // 打标、切换 head 与回退开新分支（保留历史）
    const labeled = await labelWorkflowRecipeVersion(bookRoot, FANQIE_XUANHUAN_SERIAL_RECIPE.id, 1, "稳定版");
    expect(labeled.versions.find((v) => v.rev === 1)?.label).toBe("稳定版");

    const rolled = await rollbackWorkflowRecipeLedger(bookRoot, FANQIE_XUANHUAN_SERIAL_RECIPE.id, 0);
    expect(rolled.rev).toBe(3);
    expect(rolled.view.versions.find((v) => v.rev === 3)?.parentRev).toBe(0);
    expect(rolled.view.current.name).toBe(FANQIE_XUANHUAN_SERIAL_RECIPE.name);

    const switched = await setWorkflowRecipeHead(bookRoot, FANQIE_XUANHUAN_SERIAL_RECIPE.id, 2);
    expect(switched.head).toBe(2);
    expect(switched.current.name).toBe("番茄玄幻·v2");

    // 删掉本书覆写账本 → 恢复纯出厂 rev 0
    const restored = await deleteWorkflowRecipeLedger(bookRoot, FANQIE_XUANHUAN_SERIAL_RECIPE.id);
    expect(restored.restoredBuiltin).toBe(true);
    const back = await getWorkflowRecipeView(bookRoot, FANQIE_XUANHUAN_SERIAL_RECIPE.id);
    expect(back?.rev).toBe(0);
    expect(back?.view.customized).toBe(false);
  });

  it("旧格式 story/workflow_recipes.json 首次读取无损迁移：未改出厂副本不落盘，自定义迁移为 rev 1，旧文件留 .migrated.bak", async () => {
    await mkdir(join(bookRoot, "story"), { recursive: true });
    // 造一份缺 step-deduce 的老内置拷贝 + 一份自定义方案
    const oldBuiltin = JSON.parse(JSON.stringify(FANQIE_XUANHUAN_SERIAL_RECIPE)) as WorkflowGraphRecipe;
    oldBuiltin.nodes = oldBuiltin.nodes.filter((n) => n.id !== "step-deduce");
    oldBuiltin.edges = oldBuiltin.edges
      .filter((e) => e.source !== "step-deduce" && e.target !== "step-deduce")
      .concat([{ id: "e-ctx-bp", source: "step-context", target: "step-blueprint", kind: "next" }]);

    const legacyPath = join(bookRoot, WORKFLOW_RECIPES_RELATIVE_PATH);
    await writeFile(legacyPath, JSON.stringify([oldBuiltin, customDraft({ revision: 3 })], null, 2), "utf8");

    const views = await listWorkflowRecipeViews(bookRoot);
    // 老内置副本没有实质改动，迁移时不落盘，直接读到最新带 step-deduce 的出厂版！
    const fanqie = views.find((v) => v.id === FANQIE_XUANHUAN_SERIAL_RECIPE.id)!;
    expect(fanqie.customized).toBe(false);
    expect(fanqie.current.nodes.some((n) => n.id === "step-deduce")).toBe(true);

    // 自定义方案无损落入 story/workflows/custom-flow.json（rev 1）
    const custom = views.find((v) => v.id === "custom-flow")!;
    expect(custom.customized).toBe(true);
    expect(custom.head).toBe(1);
    await expect(stat(join(bookRoot, WORKFLOW_LEDGERS_DIR, "custom-flow.json"))).resolves.toBeTruthy();

    // 旧文件重命名为 .migrated.bak 保留
    const bakRaw = await readFile(join(bookRoot, LEGACY_WORKFLOW_RECIPES_BACKUP), "utf8");
    expect(bakRaw).toContain("custom-flow");
  });

  it("工作流复制矩阵：可从任意版本（含出厂 rev 0 与历史 rev）复制为独立新方案", async () => {
    const copied = await copyWorkflowRecipeInLedger(bookRoot, {
      fromId: FANQIE_XUANHUAN_SERIAL_RECIPE.id,
      fromRev: 0,
      newId: "my-fast-xuanhuan",
      name: "我的快节奏玄幻",
    });
    expect(copied.id).toBe("my-fast-xuanhuan");
    expect(copied.origin).toEqual({
      kind: "copy",
      fromId: FANQIE_XUANHUAN_SERIAL_RECIPE.id,
      fromRev: 0,
      fromScope: "builtin",
    });
    expect(copied.head).toBe(1);
    expect(copied.current.name).toBe("我的快节奏玄幻");
  });

  it("子代理账本：出厂 nf-writer 直接编辑落 rev 1、封存开 rev 2、回退 rev 0；复制全局子代理保留白名单工具；旧文件迁移留 .migrated.bak", async () => {
    // 准备旧格式 custom_subagents.json
    await mkdir(join(bookRoot, "story"), { recursive: true });
    await writeFile(
      join(bookRoot, CUSTOM_SUBAGENTS_RELATIVE_PATH),
      JSON.stringify({
        schemaVersion: 1,
        subagents: [
          {
            id: "legacy-critic",
            nameZh: "旧版毒舌读者",
            description: "抓水文",
            tools: ["Read", "chapter.list", "Bash"],
            prompt: "直说问题",
            updatedAt: 1700000000000,
          },
        ],
      }),
      "utf8",
    );

    const views = await listSubagentViews(bookRoot);
    const migrated = views.find((v) => v.id === "legacy-critic")!;
    expect(migrated.customized).toBe(true);
    expect(migrated.head).toBe(1);
    expect(migrated.current.tools).not.toContain("Bash");
    await expect(stat(join(bookRoot, SUBAGENT_LEDGERS_DIR, "legacy-critic.json"))).resolves.toBeTruthy();
    await expect(stat(join(bookRoot, LEGACY_CUSTOM_SUBAGENTS_BACKUP))).resolves.toBeTruthy();

    // 直接编辑出厂 nf-writer → rev 1，保留 Write/Edit 写草稿工具
    const writer0 = views.find((v) => v.id === "nf-writer")!;
    expect(writer0.isBuiltin).toBe(true);
    expect(writer0.customized).toBe(false);
    expect(writer0.head).toBe(0);

    const writer1 = await saveSubagentToLedger(
      bookRoot,
      { ...writer0.current, prompt: `${writer0.current.prompt}\n强调短句节奏。` },
      { expectedRevision: 0, createdBy: "author", note: "强化短句" },
    );
    expect(writer1.rev).toBe(1);
    expect(writer1.view.current.tools).toContain("Write");

    // 封存后叙述者再改 → 自动开 rev 2
    await sealSubagentVersion(bookRoot, "nf-writer");
    const writer2 = await saveSubagentToLedger(
      bookRoot,
      { ...writer1.view.current, prompt: "叙述者微调版" },
      { expectedRevision: 1, createdBy: "narrator", narratorId: "n-1", note: "压缩对白" },
    );
    expect(writer2.rev).toBe(2);
    expect(writer2.view.versions[1]?.createdBy).toBe("narrator");

    // 回退到 rev 0（出厂）→ rev 3
    const writer3 = await rollbackSubagentLedger(bookRoot, "nf-writer", 0);
    expect(writer3.rev).toBe(3);
    expect(writer3.view.current.prompt).toBe(writer0.current.prompt);

    // 复制 Runtime 全局子代理快照：按安全白名单保留原工具（剔除 Bash / chapter.commit），不再硬改成 4 个基础工具
    const globalCopy = await copySubagentInLedger(bookRoot, {
      sourceSnapshot: {
        id: "my-global-helper",
        nameZh: "全局灵感官",
        description: "外部通用帮手",
        tools: ["Read", "memory.graph", "chapter.blueprint", "Write", "Bash", "chapter.commit"],
        prompt: "帮我出点子",
        scope: "global",
      },
    });
    expect(globalCopy.current.tools).toEqual(["Read", "memory.graph", "chapter.blueprint", "Write"]);
    expect(globalCopy.origin).toEqual({ kind: "copy", fromId: "my-global-helper", fromRev: 0, fromScope: "global" });

    // 切换 head & 删除恢复出厂
    const switched = await setSubagentHead(bookRoot, "nf-writer", 2);
    expect(switched.head).toBe(2);
    const del = await deleteSubagentLedger(bookRoot, "nf-writer");
    expect(del.restoredBuiltin).toBe(true);
    const afterDel = await getSubagentView(bookRoot, "nf-writer");
    expect(afterDel?.rev).toBe(0);
  });
});
