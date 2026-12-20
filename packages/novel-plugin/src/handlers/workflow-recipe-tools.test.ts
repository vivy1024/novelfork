import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import * as coreModule from "@vivy1024/novelfork-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureNarrativeMemorySchema } from "../engine/narrative-memory/storage.js";
import { NOVEL_BUILTIN_WORKFLOWS } from "../engine/workflows/novel-workflows.js";
import { WORKFLOW_RECIPES_RELATIVE_PATH } from "../engine/workflows/workflow-store.js";
import { executeRuntimeDomainTool, type TrustedRuntimeBookBinding } from "./runtime-domain-tools.js";

let storage: StorageDatabase;
let testDir: string;
let binding: TrustedRuntimeBookBinding;

type ToolResult = { ok: boolean; error?: string; summary?: string; data?: Record<string, any> };

/** workflow.manage 只有一个线上工具名，动作由 action 决定。 */
async function manage(input: Record<string, unknown>, sessionId = "narrator-1"): Promise<ToolResult> {
  const context = {
    runtimeProjectId: "project-1",
    projectRoot: testDir,
    projectType: "novel",
    enabledPluginIds: ["novel"],
    resourceBindings: {},
    sessionId,
  } as unknown as Parameters<typeof executeRuntimeDomainTool>[3];
  const result = await executeRuntimeDomainTool("workflow.manage", { action: "list", ...input }, binding, context);
  if (!result) throw new Error(`workflow.manage(action=${String(input.action ?? "list")}) 没有被分派`);
  return result as ToolResult;
}

beforeEach(async () => {
  testDir = join(tmpdir(), `novelfork-recipe-tools-${crypto.randomUUID()}`);
  await mkdir(testDir, { recursive: true });
  await writeFile(join(testDir, "book.json"), JSON.stringify({ id: "book-1", chapterWordCount: 2000 }), "utf8");
  storage = createStorageDatabase({ databasePath: join(testDir, "novelfork.db") });
  ensureNarrativeMemorySchema(storage);
  vi.spyOn(coreModule, "getStorageDatabase").mockImplementation(() => storage);
  binding = { bookId: "book-1", root: testDir };
});

afterEach(async () => {
  vi.restoreAllMocks();
  storage.close();
  await rm(testDir, { recursive: true, force: true });
});

const buildOps = [
  { op: "add_node", node: { type: "step", id: "plan", label: "写蓝图", kind: "guided-plan", tools: ["chapter.blueprint"] } },
  { op: "add_node", node: { type: "step", id: "draft", label: "起草", kind: "writer-generate", requiresApproval: true } },
  { op: "connect", source: "start", target: "plan" },
  { op: "connect", source: "plan", target: "draft" },
  { op: "connect", source: "draft", target: "end" },
  { op: "connect", source: "draft", target: "plan", kind: "reject" },
];

describe("工作流方案工具（叙述者侧）", () => {
  it("列出方案：未配置时就是全部内置方案，都已发布", async () => {
    const listed = await manage({ action: "list" });
    expect(listed.ok).toBe(true);
    expect(listed.data!.recipes).toHaveLength(NOVEL_BUILTIN_WORKFLOWS.length);
    expect(listed.data!.recipes.every((recipe: { status: string; issueCount: number }) => recipe.status === "published" && recipe.issueCount === 0)).toBe(true);
  });

  it("用编辑指令从空白建一份草稿：标为叙述者所建，结构完整，给模型的结构里没有画布位置", async () => {
    const created = await manage({ action: "edit", name: "快写流", recipeId: "quick", ops: buildOps });
    expect(created.ok).toBe(true);
    expect(created.data!.recipe).toMatchObject({ id: "quick", status: "draft", revision: 1, createdBy: "narrator", issues: [] });
    expect(created.data!.recipe).not.toHaveProperty("layout");

    const onDisk = JSON.parse(await readFile(join(testDir, "story", "workflows", "quick.json"), "utf8")) as { id: string; head: number };
    expect(onDisk.id).toBe("quick");
    expect(onDisk.head).toBe(1);

    const fetched = await manage({ action: "get", recipeId: "quick" });
    expect(fetched.data!.recipe.edges.filter((edge: { kind: string }) => edge.kind === "reject")).toHaveLength(1);
  });

  it("P3 一等公民：叙述者改已发布的内置方案先生成提议，作者接受后出新版，也可回退到出厂版，也可 copyFrom 另建草稿", async () => {
    const edited = await manage({
      action: "edit",
      recipeId: "fanqie-xuanhuan-serial",
      base_revision: 0,
      note: "调整方案名",
      ops: [{ op: "set_meta", patch: { name: "番茄玄幻·叙述者增强版" } }],
    });
    expect(edited.ok).toBe(true);
    expect(edited.summary).toContain("接受后才生效");
    expect(edited.data!.proposal).toMatchObject({ meta: ["name"], counts: { meta: 1 } });

    const { acceptWorkflowProposal } = await import("../engine/workflows/workflow-proposal.js");
    const accepted = await acceptWorkflowProposal(testDir, "fanqie-xuanhuan-serial", {
      proposalId: edited.data!.proposal.proposalId,
      expectedRevision: 0,
    });
    expect(accepted.rev).toBe(1);
    expect(accepted.view.current).toMatchObject({ id: "fanqie-xuanhuan-serial", name: "番茄玄幻·叙述者增强版", status: "published" });

    // 回退到 rev 0（出厂版）→ 生成 rev 2
    const rolled = await manage({ action: "rollback", recipeId: "fanqie-xuanhuan-serial", targetRev: 0, note: "恢复出厂" });
    expect(rolled.ok).toBe(true);
    expect(rolled.data!.rev).toBe(2);

    // copyFrom 另建草稿仍照常工作
    const copied = await manage({
      action: "edit",
      copyFrom: "fanqie-xuanhuan-serial",
      ops: [{ op: "disconnect", source: "step-adversarial-audit", target: "step-settlement" }],
    });
    expect(copied.ok).toBe(true);
    expect(copied.data!.recipe).toMatchObject({ id: "fanqie-xuanhuan-serial-draft", status: "draft", createdBy: "narrator" });
    expect(copied.data!.recipe.issues.map((issue: { code: string }) => issue.code)).toEqual(expect.arrayContaining(["step-dangling", "step-unreached"]));
    expect(copied.summary).toContain("结构问题");
  });

  it("P3 一等公民：target=agent 可列出、编辑出厂 nf-writer 出新版（必填 note）、diff 与回退", async () => {
    const listRes = await manage({ target: "agent", action: "list" });
    expect(listRes.ok).toBe(true);
    expect((listRes.data!.agents as Array<{ id: string }>).some((a) => a.id === "nf-writer")).toBe(true);

    // 叙述者修改帮手缺 note 被拒
    const noNote = await manage({ target: "agent", action: "edit", agentId: "nf-writer", patch: { prompt: "新提示词" } });
    expect(noNote).toMatchObject({ ok: false, error: "note-required" });

    const editRes = await manage({
      target: "agent",
      action: "edit",
      agentId: "nf-writer",
      note: "强化短句与动作描写",
      patch: { prompt: "每段不超过三句，情绪全落动作。" },
    });
    expect(editRes.ok).toBe(true);
    expect(editRes.data!.rev).toBe(1);

    const diffRes = await manage({ target: "agent", action: "diff", agentId: "nf-writer", fromRev: 0, toRev: 1 });
    expect(diffRes.ok).toBe(true);
    expect((diffRes.data!.diff as { promptChanged: boolean }).promptChanged).toBe(true);

    const backRes = await manage({ target: "agent", action: "rollback", agentId: "nf-writer", targetRev: 0 });
    expect(backRes.ok).toBe(true);
    expect(backRes.data!.rev).toBe(2);
  });

  it("P3 一等公民：distill 从会话沉淀出可运行草稿，workflow.step 支持 pause/resume+stale 重核与 narrator 把关确认", async () => {
    const distilled = await manage({ action: "distill", name: "日更沉淀流", note: "按刚才手工写章流程沉淀" });
    expect(distilled.ok).toBe(true);
    expect(distilled.data!.recipe.issues).toEqual([]);

    // 启动运行并测试 pause → resume（带 resetFromStepId）
    const started = await manage({ action: "start", recipeId: "fanqie-xuanhuan-serial", chapterNumber: 5 });
    expect(started.ok).toBe(true);

    const { executeWorkflowRunTool } = await import("./workflow-run-tools.js");
    const stepCall = (input: Record<string, unknown>) =>
      executeWorkflowRunTool("workflow_step", input, binding, { sessionId: "narrator-1" } as never);

    const paused = await stepCall({ action: "pause", reason: "临时补全配角设定" });
    expect(paused?.ok).toBe(true);
    expect((paused?.data as { runStatus?: string })?.runStatus).toBe("paused");

    const resumed = await stepCall({ action: "resume", resetFromStepId: "step-context", note: "已补配角设定，重核上下文" });
    expect(resumed?.ok).toBe(true);
    expect((resumed?.data as { runStatus?: string })?.runStatus).toBe("running");
  });

  it("一批指令里有一条不合法：整批不生效、不落盘，并指出第几条", async () => {
    const rejected = await manage({ action: "edit", name: "坏流程", ops: [...buildOps, { op: "connect", source: "draft", target: "不存在" }] });
    expect(rejected).toMatchObject({ ok: false, error: "ops-rejected" });
    expect(rejected.data!.failedIndex).toBe(6);
    const listed = await manage({ action: "list" });
    expect(listed.data!.recipes).toHaveLength(NOVEL_BUILTIN_WORKFLOWS.length);
  });

  it("按旧版本号修改草稿会被拒（stale），提示重新读取", async () => {
    await manage({ action: "edit", name: "快写流", recipeId: "quick", ops: buildOps });
    // 旧字段名 expectedRevision 兼容一个版本
    const second = await manage({ action: "edit", recipeId: "quick", expectedRevision: 1, ops: [{ op: "set_meta", patch: { description: "第二版" } }] });
    expect(second.ok).toBe(true);
    const stale = await manage({ action: "edit", recipeId: "quick", base_revision: 1, ops: [{ op: "set_meta", patch: { description: "过期修改" } }] });
    expect(stale).toMatchObject({ ok: false, error: "stale" });
    expect(stale.data).toMatchObject({ revision: 2, updatedBy: "agent" });
    expect(stale.summary).toContain("重新读取");
  });

  it("启动运行：草稿不能运行；已发布方案启动后返回进度卡与简报", async () => {
    await manage({ action: "edit", name: "快写流", recipeId: "quick", ops: buildOps });
    const draftRun = await manage({ action: "start", recipeId: "quick", chapterNumber: 2 });
    expect(draftRun).toMatchObject({ ok: false, error: "recipe-not-published" });
    expect(draftRun.summary).toContain("画布");

    const started = await manage({ action: "start", recipeId: "fanqie-xuanhuan-serial", chapterNumber: 2 });
    expect(started.ok).toBe(true);
    expect(started.data).toMatchObject({ runStatus: "running", currentStepId: "step-context" });
    expect(String(started.data!.brief)).toContain("▶ 工序 1");
  });

  it("未知动作被拒并列出可用动作", async () => {
    const invalid = await manage({ action: "publish" });
    expect(invalid).toMatchObject({ ok: false, error: "invalid-action" });
    expect(invalid.summary).toContain("list | get");
  });

  it("workflow.manage schema 与 pickStepFields 对齐：step 节点不声明 description，并暴露完整高级字段", async () => {
    const { NOVEL_TOOL_SCHEMAS } = await import("../tool-schemas.js");
    const opsSchema = (NOVEL_TOOL_SCHEMAS["workflow.manage"]!.properties as Record<string, any>).ops.items.properties;
    const nodeProps = opsSchema.node.properties as Record<string, unknown>;
    const patchProps = opsSchema.patch.properties as Record<string, unknown>;

    expect(nodeProps).not.toHaveProperty("description");
    for (const key of [
      "kind",
      "enabled",
      "executionMode",
      "agentId",
      "agentRef",
      "customPrompt",
      "tools",
      "skills",
      "knowledgeScope",
      "modelOverride",
      "thinkingEffort",
      "parallelSubagents",
      "requiresApproval",
      "approver",
      "onFailure",
      "outcomes",
      "maxAutoReturns",
      "artifactPort",
    ]) {
      expect(nodeProps, `add_node.node 应声明 ${key}`).toHaveProperty(key);
      expect(patchProps, `update_node.patch 应声明 ${key}`).toHaveProperty(key);
    }

    // 用高级字段从零新建并发布，整批一次通过
    const created = await manage({
      action: "create",
      name: "高级编排流",
      recipeId: "advanced-flow",
      status: "published",
      ops: [
        {
          op: "add_node",
          node: {
            type: "step",
            id: "draft",
            label: "帮手执笔",
            kind: "writer-generate",
            executionMode: "subagent",
            agentRef: { id: "nf-writer", pin: 0 },
            customPrompt: "强冲突开篇，段短节奏快。",
            skills: ["nf-write-chapter"],
            thinkingEffort: "medium",
            requiresApproval: true,
            approver: "narrator",
            onFailure: "retry",
          },
        },
        {
          op: "add_node",
          node: {
            type: "step",
            id: "audit",
            label: "三路并行审校",
            kind: "adversarial-audit",
            parallelSubagents: [{ name: "continuity", roleLabel: "连续性审校" }],
            maxAutoReturns: 2,
          },
        },
        { op: "connect", source: "start", target: "draft" },
        { op: "connect", source: "draft", target: "audit" },
        { op: "connect", source: "audit", target: "end" },
      ],
    });
    expect(created.ok).toBe(true);
    expect(created.data!.recipe).toMatchObject({ id: "advanced-flow", status: "published", issues: [] });
  });
});
