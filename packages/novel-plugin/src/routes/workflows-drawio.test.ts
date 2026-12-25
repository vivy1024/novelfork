// @vitest-environment node

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { executeWorkflowRecipeTool } from "../handlers/workflow-recipe-tools.js";
import { saveWorkflowRecipeToLedger } from "../engine/workflows/workflow-ledger.js";
import { WORKFLOW_GRAPH_SCHEMA_VERSION, type WorkflowGraphRecipe } from "../engine/workflows/workflow-graph.js";
import { workflowRecipeToDrawioXml } from "../engine/workflows/workflow-drawio-codec.js";
import { createWorkflowsRouter } from "./workflows.js";

type ToolResult = { ok: boolean; error?: string; summary?: string; data?: Record<string, any> };

let bookDir: string;
let router: ReturnType<typeof createWorkflowsRouter>;

async function manage(input: Record<string, unknown>): Promise<ToolResult> {
  const result = await executeWorkflowRecipeTool(
    "workflow.manage",
    input,
    { bookId: "book-1", root: bookDir },
    { sessionId: "narrator-1" } as never,
  );
  if (!result) throw new Error("workflow.manage 没有被分派");
  return result as ToolResult;
}

async function api(path: string, init?: RequestInit) {
  const res = await router.request(`/api/books/book-1${path}`, init);
  return { status: res.status, raw: res, body: await res.text() };
}

const jsonInit = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

const BUILTIN_ID = "fanqie-xuanhuan-serial";

const draftRecipe: WorkflowGraphRecipe = {
  schemaVersion: WORKFLOW_GRAPH_SCHEMA_VERSION,
  id: "draft-drawio-test",
  name: "草稿 draw.io 测试",
  commandId: "/novel:draft-drawio-test",
  description: "用于验证草稿直接同步与并发冲突",
  status: "draft",
  revision: 0,
  nodes: [
    { id: "start", type: "start", label: "开始" },
    { id: "step-1", type: "step", label: "起草初稿", kind: "writer-generate", enabled: true, strictAcceptance: true },
    { id: "end", type: "end", label: "完成" },
  ],
  edges: [
    { id: "e1", source: "start", target: "step-1", kind: "next" },
    { id: "e2", source: "step-1", target: "end", kind: "next" },
  ],
  resultStrategy: "formal-chapter",
  maxRetries: 1,
};

beforeEach(async () => {
  bookDir = await mkdtemp(join(tmpdir(), "nf-wf-drawio-route-"));
  router = createWorkflowsRouter({} as never, { resolveBookRoot: () => bookDir });
});

afterEach(async () => {
  await rm(bookDir, { recursive: true, force: true });
});

describe("workflows draw.io 路由与 workflow.manage 协同", () => {
  it("GET /drawio 返回 JSON 与 format=xml 两种格式", async () => {
    const jsonRes = await api(`/workflow-recipes/${BUILTIN_ID}/drawio`);
    expect(jsonRes.status).toBe(200);
    const parsed = JSON.parse(jsonRes.body) as Record<string, any>;
    expect(parsed.ok).toBe(true);
    expect(parsed.recipeId).toBe(BUILTIN_ID);
    expect(parsed.xml).toContain("<mxfile");

    const xmlRes = await api(`/workflow-recipes/${BUILTIN_ID}/drawio?format=xml`);
    expect(xmlRes.status).toBe(200);
    expect(xmlRes.raw.headers.get("content-type")).toContain("application/xml");
    expect(xmlRes.body).toContain("<mxfile");
  });

  it("POST /drawio 无损 apply 更新账本，过期 expectedRevision 返回 409 stale/user_edited + 三段 explanation", async () => {
    const saved = await saveWorkflowRecipeToLedger(bookDir, draftRecipe, { expectedRevision: 0, createdBy: "author", note: "seed" });
    const exported = workflowRecipeToDrawioXml(saved.view.current);
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;

    const editedXml = exported.xml.replace("[工序:writer-generate]&#10;起草初稿", "[工序:writer-generate]&#10;精写初稿");

    // 正常 apply
    const applyRes = await api(`/workflow-recipes/${draftRecipe.id}/drawio`, jsonInit("POST", {
      xml: editedXml,
      mode: "apply",
      expectedRevision: saved.view.ledgerRevision,
    }));
    expect(applyRes.status).toBe(200);
    const appliedBody = JSON.parse(applyRes.body) as Record<string, any>;
    expect(appliedBody.outcome).toBe("applied");
    const updatedStep = appliedBody.recipe.nodes.find((n: any) => n.id === "step-1");
    expect(updatedStep.label).toBe("精写初稿");
    expect(updatedStep.strictAcceptance).toBe(true);

    // 使用旧 revision 再提交 → 409 user_edited + 三段 explanation
    const staleRes = await api(`/workflow-recipes/${draftRecipe.id}/drawio`, jsonInit("POST", {
      xml: editedXml,
      mode: "apply",
      expectedRevision: saved.view.ledgerRevision,
    }));
    expect(staleRes.status).toBe(409);
    const staleBody = JSON.parse(staleRes.body) as Record<string, any>;
    expect(["stale", "user_edited"]).toContain(staleBody.code);
    expect(staleBody.explanation?.what).toBeTruthy();
    expect(staleBody.explanation?.why).toBeTruthy();
    expect(staleBody.explanation?.action).toBeTruthy();
  });

  it("POST /drawio 含未识别自由图形自动转为 outcome=proposal 并落盘提议文件", async () => {
    const getRes = await api(`/workflow-recipes/${BUILTIN_ID}/drawio`);
    const { xml, revision } = JSON.parse(getRes.body) as { xml: string; revision: number };

    const xmlWithShape = xml.replace(
      "</root>",
      '<mxCell id="custom-box" value="补充伏笔核对" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="380" y="200" width="140" height="60" as="geometry"/></mxCell></root>',
    );

    const res = await api(`/workflow-recipes/${BUILTIN_ID}/drawio`, jsonInit("POST", {
      xml: xmlWithShape,
      mode: "apply",
      expectedRevision: revision,
    }));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as Record<string, any>;
    expect(body.outcome).toBe("proposal");
    expect(body.unrecognizedSuggestions).toHaveLength(1);
    expect(body.proposal?.proposalId).toBeTruthy();

    // GET proposal 可读回同一份提议
    const propRes = await api(`/workflow-recipes/${BUILTIN_ID}/proposal`);
    const propBody = JSON.parse(propRes.body) as Record<string, any>;
    expect(propBody.proposal?.proposalId).toBe(body.proposal.proposalId);
  });

  it("workflow.manage open_drawio 与 sync_drawio：已发布走提议、草稿无未识别图形直写、缺 base_revision 失败", async () => {
    // 1) open_drawio 读取出厂已发布方案
    const openBuiltin = await manage({ action: "open_drawio", recipeId: BUILTIN_ID });
    expect(openBuiltin.ok).toBe(true);
    expect(openBuiltin.data?.xml).toContain("<mxfile");

    // 2) sync_drawio 对已发布方案缺少 base_revision 拒绝
    const missingRev = await manage({ action: "sync_drawio", recipeId: BUILTIN_ID, xml: openBuiltin.data!.xml });
    expect(missingRev.ok).toBe(false);
    expect(missingRev.data?.explanation?.what).toBeTruthy();

    // 3) sync_drawio 对已发布方案生成提议（不直接覆盖）
    const pubXml = String(openBuiltin.data!.xml).replace(
      "</root>",
      '<mxCell id="note-1" value="加一个节奏审核" style="rhombus;" vertex="1" parent="1"><mxGeometry x="380" y="180" width="120" height="80" as="geometry"/></mxCell></root>',
    );
    const syncPub = await manage({
      action: "sync_drawio",
      recipeId: BUILTIN_ID,
      base_revision: openBuiltin.data!.revision,
      xml: pubXml,
    });
    expect(syncPub.ok).toBe(true);
    expect(syncPub.data?.outcome).toBe("proposal");
    expect(syncPub.data?.unrecognizedSuggestions).toHaveLength(1);

    // 4) sync_drawio 对草稿方案且无未识别图形直接落账本
    const saved = await saveWorkflowRecipeToLedger(bookDir, draftRecipe, { expectedRevision: 0, createdBy: "author", note: "seed" });
    const openDraft = await manage({ action: "open_drawio", recipeId: draftRecipe.id });
    expect(openDraft.ok).toBe(true);
    const draftEditedXml = String(openDraft.data!.xml).replace("起草初稿", "强化冲突初稿");
    const syncDraft = await manage({
      action: "sync_drawio",
      recipeId: draftRecipe.id,
      base_revision: saved.view.ledgerRevision,
      xml: draftEditedXml,
    });
    expect(syncDraft.ok).toBe(true);
    expect(syncDraft.data?.outcome).toBe("applied");
    expect(syncDraft.data?.recipe.nodes.find((n: any) => n.id === "step-1").label).toBe("强化冲突初稿");
  });

  it("POST /drawio 拦截 propose 缺省/非法 expectedRevision、跨方案粘贴与已有待审提议冲突", async () => {
    const builtinRes = await api(`/workflow-recipes/${BUILTIN_ID}/drawio`);
    const builtin = JSON.parse(builtinRes.body) as { xml: string; revision: number };

    // 1) propose 缺 expectedRevision → 400
    const missingProposeRev = await api(`/workflow-recipes/${BUILTIN_ID}/drawio`, jsonInit("POST", {
      xml: builtin.xml,
      mode: "propose",
    }));
    expect(missingProposeRev.status).toBe(400);
    expect(JSON.parse(missingProposeRev.body).code).toBe("REVISION_REQUIRED");

    // 2) propose 非法 expectedRevision → 400
    const badProposeRev = await api(`/workflow-recipes/${BUILTIN_ID}/drawio`, jsonInit("POST", {
      xml: builtin.xml,
      mode: "propose",
      expectedRevision: "abc",
    }));
    expect(badProposeRev.status).toBe(400);
    expect(JSON.parse(badProposeRev.body).code).toBe("INVALID_REVISION");

    // 3) 跨方案粘贴 → 400 drawio-recipe-mismatch
    const saved = await saveWorkflowRecipeToLedger(bookDir, draftRecipe, { expectedRevision: 0, createdBy: "author", note: "seed" });
    const crossPaste = await api(`/workflow-recipes/${draftRecipe.id}/drawio`, jsonInit("POST", {
      xml: builtin.xml,
      mode: "apply",
      expectedRevision: saved.view.ledgerRevision,
    }));
    expect(crossPaste.status).toBe(400);
    expect(JSON.parse(crossPaste.body).code).toBe("drawio-recipe-mismatch");

    // 4) 已有待审提议时再次提交 propose → 409 proposal-exists
    const xmlWithShape = builtin.xml.replace(
      "</root>",
      '<mxCell id="custom-box-2" value="待审盒子" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="380" y="200" width="140" height="60" as="geometry"/></mxCell></root>',
    );
    const firstProp = await api(`/workflow-recipes/${BUILTIN_ID}/drawio`, jsonInit("POST", {
      xml: xmlWithShape,
      mode: "propose",
      expectedRevision: builtin.revision,
    }));
    expect(firstProp.status).toBe(200);
    const secondProp = await api(`/workflow-recipes/${BUILTIN_ID}/drawio`, jsonInit("POST", {
      xml: xmlWithShape,
      mode: "propose",
      expectedRevision: builtin.revision,
    }));
    expect(secondProp.status).toBe(409);
    expect(JSON.parse(secondProp.body).code).toBe("proposal-exists");
  });

  it("POST /drawio 拦截 unresolvedOmittedFields；DELETE 拒绝空串 expectedRevision", async () => {
    const hugePrompt = "细纲约束。".repeat(1600);
    const hugeRecipe: WorkflowGraphRecipe = {
      ...draftRecipe,
      id: "huge-omitted-route-test",
      nodes: [
        draftRecipe.nodes[0]!,
        { id: "step-1", type: "step", label: "大字段工序", kind: "writer-generate", enabled: true, customPrompt: hugePrompt },
        draftRecipe.nodes[2]!,
      ],
    };
    const hugeEnc = workflowRecipeToDrawioXml(hugeRecipe);
    expect(hugeEnc.ok).toBe(true);
    if (!hugeEnc.ok) return;
    // 改写 node id / recipe id 模拟把超长 omitted XML 贴入缺失对应大字段的方案
    const saved = await saveWorkflowRecipeToLedger(bookDir, {
      ...draftRecipe,
      id: "huge-omitted-route-test",
      nodes: [
        draftRecipe.nodes[0]!,
        { id: "step-other", type: "step", label: "普通工序", kind: "writer-generate", enabled: true },
        draftRecipe.nodes[2]!,
      ],
      edges: [
        { id: "e1", source: "start", target: "step-other", kind: "next" },
        { id: "e2", source: "step-other", target: "end", kind: "next" },
      ],
    }, { expectedRevision: 0, createdBy: "author", note: "seed" });

    const res = await api(`/workflow-recipes/${saved.view.current.id}/drawio`, jsonInit("POST", {
      xml: hugeEnc.xml,
      mode: "apply",
      expectedRevision: saved.view.ledgerRevision,
    }));
    expect(res.status).toBe(400);
    const body = JSON.parse(res.body) as Record<string, any>;
    expect(body.code).toBe("drawio-unresolved-omitted");
    expect(body.unresolvedOmittedFields).toContain("node:step-1.customPrompt");
    expect(body.explanation?.what).toBeTruthy();

    // DELETE 空串 expectedRevision="" 不得被 Number("") 转成 0
    const delRes = await api(`/workflow-recipes/${saved.view.current.id}?expectedRevision=`, { method: "DELETE" });
    expect(delRes.status).toBe(400);
    expect(JSON.parse(delRes.body).code).toBe("REVISION_REQUIRED");
  });
});
