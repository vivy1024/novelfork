/**
 * 蓝图兑现验收：确定性层、模型层（含证据核实）与无模型降级。
 */
import { describe, expect, it } from "vitest";

import type { SceneSpec } from "../../handlers/scene-spec-handler.js";
import { classifyGate } from "./severity-gate.js";
import {
  BLUEPRINT_FORBID_CATEGORY,
  BLUEPRINT_FULFILLMENT_CATEGORY,
  checkBlueprintFulfillment,
  forbidTerms,
  listBlueprintChecks,
  parseModelVerdicts,
} from "./blueprint-fulfillment.js";

const sceneSpec: SceneSpec = {
  chapter: 3,
  title: "账房对质",
  wordTarget: 3000,
  protagonistGoal: "林舟要当众证明自己没有亏空灵石",
  scenes: [
    {
      characters: ["林舟", "刘管事"],
      location: "庶务堂",
      conflict: "刘管事污蔑林舟亏空",
      mood: "压抑",
      outcome: "查实刘管事私吞折旧差额",
      hooks_used: [],
      hooks_planted: [],
      microBeats: ["刘管事逼签", "林舟请长老核账"],
      infoPayloads: ["门规写明年折旧率不得超过「12%」"],
      valueTurn: { from: "蒙冤", to: "翻案" },
      forbid: ["严禁提前暴露「黑市买家」", "主角不得向刘管事求饶"],
    },
    {
      characters: ["林舟", "执事长老", "苏晚"],
      location: "长老院",
      conflict: "长老怀疑林舟另有所图",
      mood: "紧张",
      outcome: "长老同意彻查账房",
      hooks_used: [],
      hooks_planted: ["残页背面的朱砂印"],
    },
  ],
  constraints: [],
};

const CONTENT = [
  "庶务堂里，刘管事把认罪书拍在桌上。",
  "林舟没有签，他请执事长老翻开门规，门规写得清楚：年折旧率不得超过12%。",
  "账上的折旧却是二成，差额全进了刘管事的私账。",
  "长老院里，执事长老沉默良久，终于点头，命人封了账房。",
  "林舟收起残页，背面那枚朱砂印在灯下泛着暗红。",
].join("\n");

describe("禁区词提取", () => {
  it("引号词直接取；短的「不得提及 X」去掉前缀取 X；行为谓词不做字面命中", () => {
    expect(forbidTerms("严禁提前暴露「黑市买家」")).toEqual(["黑市买家"]);
    expect(forbidTerms("不得提及魔尊")).toEqual(["魔尊"]);
    expect(forbidTerms("主角不得向刘管事求饶")).toEqual([]);
  });
});

describe("验收清单", () => {
  it("逐场展开 outcome / valueTurn / infoPayloads / forbid，外加主角目标与章末钩子", () => {
    const ids = listBlueprintChecks(sceneSpec).map((item) => item.id);
    expect(ids).toEqual([
      "chapter.protagonistGoal",
      "s1.outcome",
      "s1.valueTurn",
      "s1.infoPayload.1",
      "s1.forbid.1",
      "s1.forbid.2",
      "s2.outcome",
      "chapter.hook",
    ]);
    const hook = listBlueprintChecks(sceneSpec).find((item) => item.id === "chapter.hook");
    expect(hook?.target).toBe("残页背面的朱砂印");
  });
});

describe("确定性层与无模型降级", () => {
  it("没有模型：只跑确定性层并注明；信息锚点出现记兑现，缺席人物记未兑现（S2），其余未判定", async () => {
    const report = await checkBlueprintFulfillment({ sceneSpec, content: CONTENT });
    expect(report.modelLayer.status).toBe("skipped");
    expect(report.modelLayer.note).toContain("没有可用模型");
    expect(report.summary).toContain("未经模型判定");

    const byId = new Map(report.items.map((item) => [item.id, item]));
    expect(byId.get("s1.infoPayload.1")).toMatchObject({ verdict: "fulfilled", layer: "deterministic" });
    expect(byId.get("s1.infoPayload.1")?.evidence).toContain("12%");
    expect(byId.get("s1.forbid.1")).toMatchObject({ verdict: "clear", layer: "deterministic" });
    expect(byId.get("s1.forbid.2")).toMatchObject({ verdict: "unchecked", layer: "none" });
    expect(byId.get("s1.outcome")).toMatchObject({ verdict: "unchecked" });
    // 苏晚在蓝图里出场，正文里没有。
    const missing = report.items.find((item) => item.kind === "character" && item.target === "苏晚");
    expect(missing?.verdict).toBe("unfulfilled");
    const present = report.items.find((item) => item.kind === "character" && item.target === "林舟");
    expect(present?.verdict).toBe("fulfilled");

    const missingIssue = report.issues.find((issue) => issue.description.includes("苏晚"));
    expect(missingIssue).toMatchObject({ severity: "critical", category: BLUEPRINT_FULFILLMENT_CATEGORY });
    expect(classifyGate(missingIssue!)).toBe("S2");
    expect(missingIssue!.description).toContain("发生了什么：");
    expect(missingIssue!.description).toContain("为什么要看：");
    expect(missingIssue!.suggestion).toContain("建议怎么做：");
  });

  it("正文命中禁区词：记触犯禁区，审计类别为蓝图禁区（门禁 S1），带证据句", async () => {
    const report = await checkBlueprintFulfillment({
      sceneSpec,
      content: `${CONTENT}\n门外，那位黑市买家正等着刘管事的消息。`,
    });
    const forbid = report.items.find((item) => item.id === "s1.forbid.1");
    expect(forbid).toMatchObject({ verdict: "violated", layer: "deterministic" });
    expect(forbid?.evidence).toContain("黑市买家");
    expect(report.counts.violated).toBe(1);
    const issue = report.issues.find((item) => item.category === BLUEPRINT_FORBID_CATEGORY);
    expect(issue).toBeDefined();
    expect(classifyGate(issue!)).toBe("S1");
  });

  it("信息锚点完全缺席记未兑现", async () => {
    const report = await checkBlueprintFulfillment({ sceneSpec, content: "林舟和刘管事在庶务堂对峙。执事长老来了。苏晚也在。残页背面的朱砂印很红。" });
    expect(report.items.find((item) => item.id === "s1.infoPayload.1")?.verdict).toBe("unfulfilled");
  });
});

describe("模型层", () => {
  it("逐项采纳模型判定；证据句必须在正文里，编造的证据不采信", async () => {
    const reply = JSON.stringify({
      items: [
        { id: "s1.outcome", verdict: "fulfilled", evidence: "账上的折旧却是二成，差额全进了刘管事的私账。" },
        { id: "s1.valueTurn", verdict: "fulfilled", evidence: "这句正文里根本没有" },
        { id: "chapter.protagonistGoal", verdict: "partial", reason: "只证明了一半" },
        { id: "s2.outcome", verdict: "unfulfilled" },
        { id: "chapter.hook", verdict: "fulfilled", evidence: "林舟收起残页，背面那枚朱砂印在灯下泛着暗红。" },
        { id: "s1.forbid.2", verdict: "violated", evidence: "也是编的" },
      ],
    });
    let requests = 0;
    const report = await checkBlueprintFulfillment({
      sceneSpec,
      content: CONTENT,
      generateText: async (request) => {
        requests += 1;
        expect(request.messages[1]?.content).toContain("id=s1.outcome");
        return { text: `好的：\n\`\`\`json\n${reply}\n\`\`\`` };
      },
    });
    expect(requests).toBe(1);
    expect(report.modelLayer.status).toBe("ran");
    const byId = new Map(report.items.map((item) => [item.id, item]));
    expect(byId.get("s1.outcome")).toMatchObject({ verdict: "fulfilled", layer: "model" });
    // 证据编造：兑现降为部分兑现。
    expect(byId.get("s1.valueTurn")).toMatchObject({ verdict: "partial", layer: "model" });
    expect(byId.get("s1.valueTurn")?.evidence).toBeUndefined();
    expect(byId.get("s2.outcome")?.verdict).toBe("unfulfilled");
    expect(byId.get("chapter.hook")?.verdict).toBe("fulfilled");
    // 证据编造的禁区判定不采信，确定性层也判不了 → 未判定。
    expect(byId.get("s1.forbid.2")?.verdict).toBe("unchecked");
    expect(report.issues.some((issue) => issue.description.includes("长老同意彻查账房") && issue.severity === "critical")).toBe(true);
  });

  it("模型调用失败或回复无法解析：退回确定性层并注明", async () => {
    const failed = await checkBlueprintFulfillment({
      sceneSpec,
      content: CONTENT,
      generateText: async () => { throw new Error("provider down"); },
    });
    expect(failed.modelLayer.status).toBe("failed");
    expect(failed.modelLayer.note).toContain("provider down");
    expect(failed.items.find((item) => item.id === "s1.infoPayload.1")?.verdict).toBe("fulfilled");

    const garbled = await checkBlueprintFulfillment({ sceneSpec, content: CONTENT, generateText: async () => ({ text: "我觉得都挺好" }) });
    expect(garbled.modelLayer.status).toBe("failed");
  });

  it("禁区只接受 violated / clear，其余项不接受 violated", () => {
    const items = listBlueprintChecks(sceneSpec);
    const parsed = parseModelVerdicts(JSON.stringify({ items: [
      { id: "s1.outcome", verdict: "violated", evidence: "庶务堂里，刘管事把认罪书拍在桌上。" },
      { id: "s1.forbid.1", verdict: "fulfilled" },
    ] }), items, CONTENT);
    expect(parsed?.size).toBe(0);
  });
});
