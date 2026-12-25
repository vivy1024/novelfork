// @vitest-environment node

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { NOVEL_BUILTIN_WORKFLOWS } from "./novel-workflows.js";
import {
  drawioXmlToWorkflowConversion,
  escapeDrawioCellId,
  unescapeDrawioCellId,
  workflowRecipeToDrawioXml,
} from "./workflow-drawio-codec.js";
import { exportWorkflowRecipePackage } from "./workflow-export.js";
import { WORKFLOW_GRAPH_SCHEMA_VERSION, type WorkflowGraphRecipe } from "./workflow-graph.js";
import { saveWorkflowRecipeToLedger } from "./workflow-ledger.js";

const tempDirs: string[] = [];

function createTempBookRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "nf-drawio-codec-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("workflow-drawio-codec", () => {
  it("保留 cell ID 0 / 1 / __nf_cell_* 双射无损转义", () => {
    for (const id of ["0", "1", "__nf_cell_0", "__nf_cell_1", "__nf_cell_foo", "step-1"]) {
      const escaped = escapeDrawioCellId(id);
      if (id === "0" || id === "1") {
        expect(escaped).not.toBe(id);
      }
      expect(unescapeDrawioCellId(escaped)).toBe(id);
    }
  });

  it("4 类典型方案往返 100% 无损（内置复杂写作/多模态 runner+gate/沉淀方案/JSON 导出包）", async () => {
    // 1) 内置复杂写作方案（含 outcomes、reject、三个写作门禁、agentRef、parallelSubagents）
    const baseBuiltin = NOVEL_BUILTIN_WORKFLOWS[0]!;
    const complexBuiltin: WorkflowGraphRecipe = {
      ...baseBuiltin,
      id: "builtin-complex-test",
      name: "番茄玄幻复杂连载",
      status: "published",
      nodes: [
        { id: "start", type: "start", label: "开始" },
        {
          id: "step-draft",
          type: "step",
          label: "起草正文",
          kind: "writer-generate",
          enabled: true,
          executionMode: "subagent",
          agentRef: { id: "nf-writer", pin: 2 },
          strictAcceptance: true,
          blockUnfulfilledBlueprint: true,
          volumeGoalReminder: true,
          tools: ["chapter.blueprint", "Write"],
          skills: ["nf-write-chapter"],
          customPrompt: "严格按镜头蓝图推进冲突与钩子。",
          parallelSubagents: [{ name: "scene-helper", prompt: "补全场景感官细节" }],
        },
        {
          id: "step-audit",
          type: "step",
          label: "对抗审查",
          kind: "adversarial-audit",
          enabled: true,
          requiresApproval: true,
          approver: "author",
          outcomes: ["pass", "rework"],
          maxAutoReturns: 2,
          onFailure: "retry",
        },
        {
          id: "step-fix",
          type: "step",
          label: "定向返修",
          kind: "writer-generate",
          enabled: true,
        },
        { id: "join-1", type: "join", label: "汇合" },
        { id: "end", type: "end", label: "完成" },
      ],
      edges: [
        { id: "e1", source: "start", target: "step-draft", kind: "next" },
        { id: "e2", source: "step-draft", target: "step-audit", kind: "next" },
        { id: "e3", source: "step-audit", target: "join-1", kind: "next", outcome: "pass" },
        { id: "e4", source: "step-audit", target: "step-fix", kind: "next", outcome: "rework" },
        { id: "e5", source: "step-fix", target: "join-1", kind: "next" },
        { id: "e6", source: "join-1", target: "end", kind: "next" },
        { id: "er1", source: "step-audit", target: "step-draft", kind: "reject" },
      ],
      layout: {
        positions: {
          start: { x: 0, y: 0 },
          "step-draft": { x: -48, y: 110 },
          "step-audit": { x: -48, y: 220 },
          "step-fix": { x: 220, y: 330 },
          "join-1": { x: 0, y: 440 },
          end: { x: 0, y: 550 },
        },
        pinned: ["step-fix"],
      },
    };

    // 2) 作者自建多模态方案（含 runner 端口/config 与 auto gate conditionExpr）
    const multimodalRecipe: WorkflowGraphRecipe = {
      schemaVersion: WORKFLOW_GRAPH_SCHEMA_VERSION,
      id: "author-multimodal",
      name: "漫剧分镜生图流",
      commandId: "/novel:author-multimodal",
      description: "将章节剧本转化为分镜图与视频片段",
      genre: "漫剧",
      status: "draft",
      revision: 3,
      createdBy: "author",
      scope: "workspace",
      executionPolicy: "plan-then-run",
      nodes: [
        { id: "start", type: "start", label: "开始" },
        {
          id: "runner-storyboard",
          type: "runner",
          label: "分镜生成",
          runnerKind: "multimodal",
          commandOrTool: "media.manage",
          inputPorts: [{ id: "script", label: "剧本", mediaType: "script", required: true }],
          outputPorts: [{ id: "board", label: "分镜板", mediaType: "storyboard", required: true }],
          config: { aspectRatio: "16:9", style: "国风厚涂", frames: 6 },
          enabled: true,
          onFailure: "retry",
        },
        {
          id: "gate-quality",
          type: "gate",
          label: "质量门禁",
          approver: "auto",
          conditionExpr: "score >= 80 && frames >= 4",
          outcomes: ["approved", "regenerate"],
          enabled: true,
        },
        { id: "end", type: "end", label: "完成" },
      ],
      edges: [
        { id: "em1", source: "start", target: "runner-storyboard", kind: "next" },
        { id: "em2", source: "runner-storyboard", target: "gate-quality", kind: "next" },
        { id: "em3", source: "gate-quality", target: "end", kind: "next", outcome: "approved" },
        { id: "em4", source: "gate-quality", target: "end", kind: "next", outcome: "regenerate" },
      ],
      resultStrategy: "version-result",
      maxRetries: 2,
    };

    // 3) 会话沉淀方案（自定义 inputSchema）
    const distilledRecipe: WorkflowGraphRecipe = {
      schemaVersion: WORKFLOW_GRAPH_SCHEMA_VERSION,
      id: "distilled-flow",
      name: "会话沉淀快写流",
      commandId: "/novel:distilled-flow",
      description: "沉淀自第 12 章实战会话",
      status: "published",
      revision: 1,
      createdBy: "narrator",
      scope: "book",
      executionPolicy: "auto",
      inputSchema: [
        { name: "chapterNumber", label: "章号", type: "chapter", required: true },
        { name: "hookHint", label: "章末钩子", type: "string", defaultValue: "留悬念" },
      ],
      nodes: [
        { id: "0", type: "start", label: "开始" },
        { id: "1", type: "step", label: "快速起草", kind: "writer-generate", enabled: true },
        { id: "__nf_cell_end", type: "end", label: "完成" },
      ],
      edges: [
        { id: "ed1", source: "0", target: "1", kind: "next" },
        { id: "ed2", source: "1", target: "__nf_cell_end", kind: "next" },
      ],
      resultStrategy: "formal-chapter",
      maxRetries: 1,
    };

    // 4) JSON 导出包方案
    const bookRoot = createTempBookRoot();
    await saveWorkflowRecipeToLedger(bookRoot, multimodalRecipe, { expectedRevision: 0, createdBy: "author", note: "seed" });
    const exportedPkg = await exportWorkflowRecipePackage(bookRoot, multimodalRecipe.id);

    for (const sample of [complexBuiltin, multimodalRecipe, distilledRecipe, exportedPkg.recipe]) {
      const encoded = workflowRecipeToDrawioXml(sample);
      expect(encoded.ok).toBe(true);
      if (!encoded.ok) continue;

      const decoded = drawioXmlToWorkflowConversion(encoded.xml, { baseRecipe: sample });
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) continue;

      expect(decoded.hasUnrecognized).toBe(false);
      expect(decoded.unrecognizedSuggestions).toEqual([]);
      expect(decoded.hasStructuralChanges).toBe(false);
      expect(decoded.ops).toEqual([]);
      expect(decoded.recipe.nodes).toEqual(sample.nodes);
      expect(decoded.recipe.edges).toEqual(sample.edges);
      expect(decoded.recipe.name).toBe(sample.name);
      expect(decoded.recipe.resultStrategy).toBe(sample.resultStrategy);
      expect(decoded.recipe.inputSchema).toEqual(sample.inputSchema);
      expect(decoded.recipe.executionPolicy).toBe(sample.executionPolicy);
      expect(decoded.recipe.scope).toBe(sample.scope);
    }

    // 验证复杂内置方案脱离 baseRecipe 也能完整还原写作门禁与 agentRef
    const encodedStandalone = workflowRecipeToDrawioXml(complexBuiltin);
    expect(encodedStandalone.ok).toBe(true);
    if (encodedStandalone.ok) {
      const decodedStandalone = drawioXmlToWorkflowConversion(encodedStandalone.xml);
      expect(decodedStandalone.ok).toBe(true);
      if (decodedStandalone.ok) {
        const draftNode = decodedStandalone.recipe.nodes.find((n) => n.id === "step-draft");
        expect(draftNode).toMatchObject({
          type: "step",
          strictAcceptance: true,
          blockUnfulfilledBlueprint: true,
          volumeGoalReminder: true,
          agentRef: { id: "nf-writer", pin: 2 },
        });
      }
    }
  });

  it("超长 customPrompt 触发 omitted 降级后结合 baseRecipe 100% 无损恢复", () => {
    const hugePrompt = "细纲约束。".repeat(1600);
    const recipe: WorkflowGraphRecipe = {
      schemaVersion: WORKFLOW_GRAPH_SCHEMA_VERSION,
      id: "huge-prompt-flow",
      name: "超长提示词方案",
      commandId: "/novel:huge-prompt-flow",
      description: "",
      status: "draft",
      revision: 1,
      nodes: [
        { id: "start", type: "start", label: "开始" },
        { id: "w1", type: "step", label: "执笔", kind: "writer-generate", enabled: true, customPrompt: hugePrompt },
        { id: "end", type: "end", label: "完成" },
      ],
      edges: [
        { id: "e1", source: "start", target: "w1", kind: "next" },
        { id: "e2", source: "w1", target: "end", kind: "next" },
      ],
      resultStrategy: "formal-chapter",
      maxRetries: 1,
    };

    const encoded = workflowRecipeToDrawioXml(recipe);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;
    for (const match of encoded.xml.matchAll(/style="([^"]*)"/g)) {
      expect(match[1]!.length).toBeLessThanOrEqual(4096);
    }

    const decoded = drawioXmlToWorkflowConversion(encoded.xml, { baseRecipe: recipe });
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    const step = decoded.recipe.nodes.find((n) => n.id === "w1");
    expect(step && step.type === "step" ? step.customPrompt : "").toBe(hugePrompt);
    expect(decoded.hasStructuralChanges).toBe(false);
  });

  it("支持文字修改、outcome 标签变更、拖动节点 pinned、级联删除与显式前缀新节点", () => {
    const recipe: WorkflowGraphRecipe = {
      schemaVersion: WORKFLOW_GRAPH_SCHEMA_VERSION,
      id: "edit-sync-flow",
      name: "编辑同步测试",
      commandId: "/novel:edit-sync-flow",
      description: "",
      status: "draft",
      revision: 1,
      nodes: [
        { id: "start", type: "start", label: "开始" },
        { id: "s1", type: "step", label: "起草", kind: "writer-generate", enabled: true, outcomes: ["ok", "fail"] },
        { id: "s2", type: "step", label: "备选", kind: "audit", enabled: true },
        { id: "end", type: "end", label: "完成" },
      ],
      edges: [
        { id: "e1", source: "start", target: "s1", kind: "next" },
        { id: "e2", source: "s1", target: "end", kind: "next", outcome: "ok" },
        { id: "e3", source: "s1", target: "s2", kind: "next", outcome: "fail" },
        { id: "e4", source: "s2", target: "end", kind: "next" },
      ],
      layout: {
        positions: {
          start: { x: 0, y: 0 },
          s1: { x: 0, y: 100 },
          s2: { x: 200, y: 200 },
          end: { x: 0, y: 300 },
        },
      },
      resultStrategy: "formal-chapter",
      maxRetries: 1,
    };

    const encoded = workflowRecipeToDrawioXml(recipe);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    // 模拟在 draw.io 中：改名、改 outcome 标签、拖动节点、删除 s2、新增显式前缀节点
    const editedXml = encoded.xml
      .replace("[工序:writer-generate]&#10;起草", "[工序:writer-generate]&#10;精写正文")
      .replace('value="ok"', 'value="approved"')
      .replace('x="0" y="100"', 'x="120" y="160"')
      .replace(/<mxCell id="s2"[\s\S]*?<\/mxCell>/, "")
      .replace(
        "</root>",
        '<mxCell id="new-audit" value="[工序:audit]&lt;br&gt;逻辑检查" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="300" y="180" width="160" height="60" as="geometry"/></mxCell></root>',
      );

    const decoded = drawioXmlToWorkflowConversion(editedXml, { baseRecipe: recipe });
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    expect(decoded.hasUnrecognized).toBe(false);
    expect(decoded.hasStructuralChanges).toBe(true);
    expect(decoded.hasLayoutChanges).toBe(true);
    expect(decoded.recipe.nodes.find((n) => n.id === "s1")?.label).toBe("精写正文");
    expect(decoded.recipe.nodes.find((n) => n.id === "s2")).toBeUndefined();
    // 删除 s2 应级联移除 e3、e4
    expect(decoded.recipe.edges.some((e) => e.source === "s2" || e.target === "s2")).toBe(false);
    // e2 outcome 更新为 approved
    expect(decoded.recipe.edges.find((e) => e.source === "s1" && e.target === "end")?.outcome).toBe("approved");
    // 拖动 s1 坐标 >= 2px 自动标记 pinned
    expect(decoded.recipe.layout?.positions.s1).toEqual({ x: 120, y: 160 });
    expect(decoded.recipe.layout?.pinned).toContain("s1");
    // 显式前缀新节点被正确识别为 audit 工序
    const added = decoded.recipe.nodes.find((n) => n.id === "new-audit");
    expect(added).toMatchObject({ type: "step", kind: "audit", label: "逻辑检查" });
  });

  it("未识别自由图形转为 unrecognizedSuggestions 建议而非静默丢弃，多页/压缩 XML 明确拒绝", () => {
    const base = NOVEL_BUILTIN_WORKFLOWS[0]!;
    const encoded = workflowRecipeToDrawioXml(base);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    const withFreeShapes = encoded.xml.replace(
      "</root>",
      '<mxCell id="free-diamond" value="人工复核剧情节奏" style="rhombus;whiteSpace=wrap;" vertex="1" parent="1"><mxGeometry x="400" y="200" width="120" height="80" as="geometry"/></mxCell>'
        + '<mxCell id="free-hex" value="调用生图脚本" style="shape=hexagon;" vertex="1" parent="1"><mxGeometry x="400" y="340" width="140" height="60" as="geometry"/></mxCell>'
        + '<mxCell id="free-edge" value="" style="endArrow=classic;" edge="1" parent="1" source="free-diamond" target="free-hex"><mxGeometry relative="1" as="geometry"/></mxCell>'
        + "</root>",
    );

    const decoded = drawioXmlToWorkflowConversion(withFreeShapes, { baseRecipe: base });
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    expect(decoded.hasUnrecognized).toBe(true);
    expect(decoded.unrecognizedSuggestions).toHaveLength(2);
    expect(decoded.unrecognizedSuggestions[0]).toMatchObject({
      cellId: "free-diamond",
      suggestedType: "gate",
    });
    expect(decoded.unrecognizedSuggestions[0]!.explanation.what).toBeTruthy();
    expect(decoded.unrecognizedSuggestions[0]!.explanation.why).toBeTruthy();
    expect(decoded.unrecognizedSuggestions[0]!.explanation.action).toBeTruthy();
    expect(decoded.unrecognizedSuggestions[1]).toMatchObject({
      cellId: "free-hex",
      suggestedType: "runner",
    });
    expect(decoded.unrecognizedSuggestions.some((s) => s.suggestedOps.some((op) => op.op === "connect"))).toBe(true);

    // 多页拒绝
    const multipage = '<mxfile><diagram id="p1" name="1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram><diagram id="p2" name="2"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>';
    const multiRes = drawioXmlToWorkflowConversion(multipage);
    expect(multiRes.ok).toBe(false);
    if (!multiRes.ok) {
      expect(multiRes.code).toBe("drawio-multipage-unsupported");
      expect(multiRes.explanation.action).toBeTruthy();
    }

    // 压缩页拒绝
    const compressed = '<mxfile><diagram id="p1" name="1">7V1bc6I4FP4t/B6P</diagram></mxfile>';
    const compRes = drawioXmlToWorkflowConversion(compressed);
    expect(compRes.ok).toBe(false);
    if (!compRes.ok) {
      expect(compRes.code).toBe("drawio-compressed-unsupported");
      expect(compRes.explanation.action).toBeTruthy();
    }
  });

  it("复制节点自动分配唯一 id、XML 实体不双重解码、无 baseRecipe 时报告 unresolvedOmittedFields", () => {
    const recipe: WorkflowGraphRecipe = {
      schemaVersion: WORKFLOW_GRAPH_SCHEMA_VERSION,
      id: "edge-cases-flow",
      name: "边界回归测试",
      commandId: "/novel:edge-cases-flow",
      description: "",
      status: "draft",
      revision: 1,
      nodes: [
        { id: "start", type: "start", label: "开始" },
        { id: "step-a", type: "step", label: "冲突 &amp; 伏笔 <1>", kind: "writer-generate", enabled: true },
        { id: "end", type: "end", label: "完成" },
      ],
      edges: [
        { id: "e1", source: "start", target: "step-a", kind: "next" },
        { id: "e2", source: "step-a", target: "end", kind: "next" },
      ],
      resultStrategy: "formal-chapter",
      maxRetries: 1,
    };

    const encoded = workflowRecipeToDrawioXml(recipe);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    // 1) 无编辑往返：&amp; 不应被二次解码为 &
    const roundtrip = drawioXmlToWorkflowConversion(encoded.xml, { baseRecipe: recipe });
    expect(roundtrip.ok).toBe(true);
    if (!roundtrip.ok) return;
    expect(roundtrip.recipe.nodes.find((n) => n.id === "step-a")?.label).toBe("冲突 &amp; 伏笔 <1>");
    expect(roundtrip.hasStructuralChanges).toBe(false);

    // 2) 模拟 Ctrl+C/V 复制节点（新 cell id 但保留原 nfNode.node.id）
    const stepCellMatch = /<mxCell id="step-a"[\s\S]*?<\/mxCell>/.exec(encoded.xml);
    expect(stepCellMatch).not.toBeNull();
    const duplicatedCell = stepCellMatch![0].replace('id="step-a"', 'id="step-a-dup"');
    const withDupXml = encoded.xml.replace("</root>", `${duplicatedCell}</root>`);
    const dupDecoded = drawioXmlToWorkflowConversion(withDupXml, { baseRecipe: recipe });
    expect(dupDecoded.ok).toBe(true);
    if (!dupDecoded.ok) return;
    const nodeIds = dupDecoded.recipe.nodes.map((n) => n.id);
    expect(new Set(nodeIds).size).toBe(nodeIds.length);
    expect(dupDecoded.recipe.nodes.length).toBe(recipe.nodes.length + 1);
    expect(dupDecoded.opsError).toBeUndefined();

    // 3) 无 baseRecipe 解码超长 omitted 节点：显式报告 unresolvedOmittedFields
    const hugeRecipe: WorkflowGraphRecipe = {
      ...recipe,
      nodes: [
        recipe.nodes[0]!,
        { id: "step-a", type: "step", label: "大字段", kind: "writer-generate", enabled: true, customPrompt: "字".repeat(6000) },
        recipe.nodes[2]!,
      ],
    };
    const hugeEnc = workflowRecipeToDrawioXml(hugeRecipe);
    expect(hugeEnc.ok).toBe(true);
    if (!hugeEnc.ok) return;
    const hugeNoBase = drawioXmlToWorkflowConversion(hugeEnc.xml);
    expect(hugeNoBase.ok).toBe(true);
    if (!hugeNoBase.ok) return;
    expect(hugeNoBase.unresolvedOmittedFields).toContain("node:step-a.customPrompt");
  });
});
