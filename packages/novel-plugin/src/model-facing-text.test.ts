// @vitest-environment node

/**
 * 面向模型的文本门禁：系统提示与工具说明每轮都进模型上下文。
 *
 * - 不带内部任务编号、通配工具名、表名/列名、审计规则编号这类只有开发者看得懂的东西；
 *   通配写法（memory.*）也不是真工具名，出口翻译换不成线上名。
 * - 总字数有预算：新增说明前先删掉同义重复，确需扩容时连同理由一起调高预算。
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { BUNDLED_WRITING_SKILLS } from "./engine/writing-skills/bundled-skills.generated.js";
import { NOVEL_RUNTIME_TOOL_CATALOG } from "./handlers/tool-registry.js";
import { getNovelToolRoutine } from "./handlers/tool-routines.js";
import { NOVEL_RUNTIME_SYSTEM_PROMPT } from "./runtime-contribution.js";
import { getModelFacingToolSchema, NOVEL_TOOL_SCHEMAS } from "./tool-schemas.js";

/**
 * 25 工具重构后工具说明预算 3681；memory.events 新增叙事记忆配置自调动作后调至 3760。
 * 2026-11-24 系统提示升级为「7 本写作典籍融通的职业写手内功总纲 + 精简产品协作协议」，
 * 让主叙述者在不启用任何外部写作技能时依然具备完整一线网文写作功力，系统提示预算调至 6800。
 * book.import 融合战役 C 精读协议（reading_begin/window/save、lookup_paragraph/search_evidence、
 * compare、safe_reference 等 9 个新 action，全部收进同一工具不新增顶层工具名）后，
 * 工具说明需点名全部 action 供模型路由，物理下限约 230 字，预算上调至 3870。
 * 刻意练笔工坊（practice_open/draft/review/sessions/session/ime_dict 6 个 action）同样收进 book.import
 * 不新增顶层工具名；action 路由说明须点到双视角看稿协议与「只改一件事」校验这两个行为差异点，
 * 预算上调至 4030。
 * 2026-06 工具前缀瘦身改造：工具分档 resident/auto/manual，resident 才逐轮进请求前缀，
 * auto 只在 ToolSearch 按需加载后进上下文——描述是 ToolSearch 的检索文档，需要完整中文
 * 能力关键词，字数预算按档拆分：resident 预算控制每轮固定开销，auto 预算宽松以保住检索命中率。
 */
const MAX_SYSTEM_PROMPT_CHARS = 6800;
const MAX_RESIDENT_TOOL_DESCRIPTION_CHARS = 2000;
const MAX_AUTO_TOOL_DESCRIPTION_CHARS = 2600;
const MAX_SINGLE_TOOL_DESCRIPTION_CHARS = 900;
const MAX_PREFLIGHT_DESCRIPTION_CHARS = 265;

/** 内部表名、列名与开发用标记：模型看不懂，作者也不该在转述里看到。 */
const INTERNAL_TERMS: readonly RegExp[] = [
  /\bjingwei_[a-z_]+/u,
  /\bnarrative_[a-z_]+/u,
  /\bfields_json\b/u,
  /\bparticipates_in_ai\b/u,
  /\bdissection_staging\b/u,
  /\bkv_store\b/u,
  /\bPUT entries\b/u,
  /legacy compatibility/iu,
  /（v\d+）/u,
  /\bTask \d+\b/u,
  // 确定性审计的规则编号（H2/H7/S1…）
  /(?<![A-Za-z0-9_])[HS]\d{1,2}(?![A-Za-z0-9_])/u,
];

const TASK_ID = /(?<![A-Za-z0-9_])T-?\d+(\.\d+)?(?![A-Za-z0-9_])/u;
const WILDCARD_TOOL = /\w+\.\*/u;

function collectParameterDescriptions(schema: unknown, path: string, out: Array<[string, string]>): void {
  if (!schema || typeof schema !== "object") return;
  if (Array.isArray(schema)) {
    schema.forEach((item, index) => collectParameterDescriptions(item, `${path}[${index}]`, out));
    return;
  }
  const node = schema as Record<string, unknown>;
  if (typeof node.description === "string") out.push([path, node.description]);
  for (const [key, child] of Object.entries(node)) {
    if (child && typeof child === "object") collectParameterDescriptions(child, `${path}.${key}`, out);
  }
}

const readyTools = NOVEL_RUNTIME_TOOL_CATALOG.filter((tool) => tool.runtimeStatus === "ready");

function modelFacingTexts(): Array<[string, string]> {
  const texts: Array<[string, string]> = [["system-prompt", NOVEL_RUNTIME_SYSTEM_PROMPT]];
  for (const tool of readyTools) {
    texts.push([tool.name, tool.description]);
    collectParameterDescriptions(NOVEL_TOOL_SCHEMAS[tool.name as keyof typeof NOVEL_TOOL_SCHEMAS], tool.name, texts);
  }
  return texts;
}

describe("面向模型的文本门禁", () => {
  it("不出现内部任务编号", () => {
    const hits = modelFacingTexts().filter(([, text]) => TASK_ID.test(text)).map(([where, text]) => `${where}: ${text.match(TASK_ID)?.[0]}`);
    expect(hits).toEqual([]);
  });

  it("不用通配写法点名工具", () => {
    const hits = modelFacingTexts().filter(([, text]) => WILDCARD_TOOL.test(text)).map(([where, text]) => `${where}: ${text.match(WILDCARD_TOOL)?.[0]}`);
    expect(hits).toEqual([]);
  });

  it("不暴露表名、列名与审计规则编号", () => {
    const hits = modelFacingTexts().flatMap(([where, text]) => (
      INTERNAL_TERMS.filter((pattern) => pattern.test(text)).map((pattern) => `${where}: ${text.match(pattern)?.[0]}`)
    ));
    expect(hits).toEqual([]);
  });

  it("系统提示与工具说明不超过字数预算", () => {
    expect(NOVEL_RUNTIME_SYSTEM_PROMPT.length).toBeLessThanOrEqual(MAX_SYSTEM_PROMPT_CHARS);
    // 分档预算：resident 逐轮进前缀须严控；auto 描述是 ToolSearch 的检索文档，
    // 只在加载后才计入上下文，可以写得相对完整以提高检索命中率。
    const residentTotal = readyTools
      .filter((tool) => getNovelToolRoutine(tool.name)?.defaultMode === "resident")
      .reduce((sum, tool) => sum + tool.description.length, 0);
    const autoTotal = readyTools
      .filter((tool) => getNovelToolRoutine(tool.name)?.defaultMode !== "resident")
      .reduce((sum, tool) => sum + tool.description.length, 0);
    expect(residentTotal).toBeLessThanOrEqual(MAX_RESIDENT_TOOL_DESCRIPTION_CHARS);
    expect(autoTotal).toBeLessThanOrEqual(MAX_AUTO_TOOL_DESCRIPTION_CHARS);
    const oversized = readyTools.filter((tool) => tool.description.length > MAX_SINGLE_TOOL_DESCRIPTION_CHARS).map((tool) => tool.name);
    expect(oversized).toEqual([]);
    const preflight = readyTools.find((tool) => tool.name === "chapter.preflight");
    expect(preflight?.description.length ?? 0).toBeLessThanOrEqual(MAX_PREFLIGHT_DESCRIPTION_CHARS);
  });

  it("常驻工具的模型面 schema 体积不超预算（jingwei.write 曾占 7.7k token）", () => {
    // 预算按序列化 JSON 字符数（CJK 每字约 0.6 token，2× 字符数 ≈ token 上限的保守口径）。
    // jingwei.write 目标 ≤3k token：当前 8.4k 字符 ≈ 2.7k token，预算 9k 字符防回弹；
    // workflow.step 瘦身后 2.5k 字符，预算 4k；其余 resident 单工具不超 8k 字符。
    const budgets: Record<string, number> = { "jingwei.write": 9000, "workflow.step": 4000 };
    for (const tool of readyTools) {
      if (getNovelToolRoutine(tool.name)?.defaultMode !== "resident") continue;
      const schema = getModelFacingToolSchema(tool.name) ?? NOVEL_TOOL_SCHEMAS[tool.name as keyof typeof NOVEL_TOOL_SCHEMAS];
      const chars = JSON.stringify(schema).length;
      const budget = budgets[tool.name] ?? 8000;
      expect(chars, `${tool.name} 模型面 schema ${chars} 字符，超预算 ${budget}`).toBeLessThanOrEqual(budget);
    }
    // 瘦身后的模型面 schema 与服务端完整 schema 分离：jingwei.write 必须存在 validationInputSchema 级落差。
    const slim = getModelFacingToolSchema("jingwei.write");
    const full = NOVEL_TOOL_SCHEMAS["jingwei.write"];
    expect(JSON.stringify(slim).length).toBeLessThan(JSON.stringify(full).length / 2);
  });

  it("分支推演只留对话候选，选定之前不改正式作品", () => {
    // 读取维护源，避免并行改技能时依赖尚未统一重建的导出物。
    const skill = readFileSync(new URL("../builtin-skills/nf-write-chapter/SKILL.md", import.meta.url), "utf8");
    for (const text of [NOVEL_RUNTIME_SYSTEM_PROMPT, skill]) {
      expect(text).toContain("分支推演先行（可选）");
      expect(text).toContain("2–3 张");
      expect(text).toContain("百字");
      expect(text).toContain("人物抉择");
      expect(text).toContain("章末钩子");
      expect(text).toContain("风险");
      expect(text).toContain("作者拍板前");
      expect(text).toContain("正式设定、大纲");
      expect(text).toContain("正史状态");
    }
    expect(NOVEL_RUNTIME_SYSTEM_PROMPT).toContain("不调用 jingwei.write");
    expect(skill).toContain("不调用 `jingwei_write`");
  });

  it("技能口径一致：按描述判断读哪些技能，硬约束在保存时校验，不写成不可跳过的门禁", () => {
    expect(NOVEL_RUNTIME_SYSTEM_PROMPT).not.toContain("不可跳过");
    expect(NOVEL_RUNTIME_SYSTEM_PROMPT).toContain("writingSkillConstraints");
    expect(NOVEL_RUNTIME_SYSTEM_PROMPT).toContain("severity=error");
  });

  it("同一段规则只在一处讲：高风险放行流程只在系统提示，章后结算只讲一次", () => {
    const releaseFlow = "AskUserQuestion";
    expect(NOVEL_RUNTIME_SYSTEM_PROMPT.split(releaseFlow).length - 1).toBe(1);
    expect(readyTools.filter((tool) => tool.description.includes(releaseFlow)).map((tool) => tool.name)).toEqual([]);
    expect(NOVEL_RUNTIME_SYSTEM_PROMPT.split("自动发起").length - 1).toBe(1);
  });

  it("结算失败由叙述者重试 memory.settle，不让作者自己调工具", () => {
    expect(NOVEL_RUNTIME_SYSTEM_PROMPT).toContain("重试 memory.settle");
    expect(readyTools.find((tool) => tool.name === "chapter.commit")?.description).toContain("重试 memory.settle");
    // 内置技能同口径：不让作者去调工具，结算失败不改用范围回填。
    const authorCallsTool = /(提醒|建议|让)作者[^。\n]{0,8}`[a-z]+_[a-z_]+`/u;
    const offenders = BUNDLED_WRITING_SKILLS.filter((skill) => authorCallsTool.test(skill.content)).map((skill) => skill.slug);
    expect(offenders).toEqual([]);
    const writeChapter = BUNDLED_WRITING_SKILLS.find((skill) => skill.slug === "nf-write-chapter")?.content ?? "";
    // 技能里写的是模型拿到的线上名，且必须点名 memory_settle（合并后的单章结算入口）。
    expect(writeChapter).toMatch(/结算失败用 `memory_settle`/u);
    expect(writeChapter).not.toContain("memory_settle_chapter");
    expect(writeChapter).not.toContain("memory_settle_range");
  });

  it("不引用已下线或不存在的工具名（chapter.read / workflow_get_current_step）", () => {
    const deprecatedToolNames = [
      /\bchapter\.read\b/u,
      /\bchapter_read\b/u,
      /\bworkflow_get_current_step\b/u,
      // 写章闭环合并前的旧工具名：现在分别是 chapter.preflight / chapter.blueprint / chapter.commit /
      // memory.settle / book.import；旧名出口翻译不了，模型照着调会直接报工具不存在。
      /\bwrite[._]preflight\b/u,
      /\bpipeline[._]write\b/u,
      /\bscene[._]spec\b/u,
      /\bmemory[._]settle[._](?:range|chapter)\b/u,
      /\bpipeline[._]import_chapters\b/u,
      /\bbook[._]dissect\b/u,
      /\bchapter[._]propose_revision\b/u,
    ];
    const allTexts: Array<[string, string]> = [
      ...modelFacingTexts(),
      ...BUNDLED_WRITING_SKILLS.map((skill): [string, string] => [`skill:${skill.slug}`, skill.content]),
    ];
    const hits = allTexts.flatMap(([where, text]) => (
      deprecatedToolNames
        .filter((pattern) => pattern.test(text))
        .map((pattern) => `${where}: ${text.match(pattern)?.[0]}`)
    ));
    expect(hits).toEqual([]);
  });

  it("分页与全量回读契约：jingwei.read / memory.graph / memory.events / workflow.step 的 schema 参数与指引一致", () => {
    const jingweiProps = NOVEL_TOOL_SCHEMAS["jingwei.read"]?.properties ?? {};
    expect((jingweiProps.scope as { enum?: string[] })?.enum).toEqual(
      expect.arrayContaining(["brief", "category", "search", "entry", "history"]),
    );
    expect(jingweiProps).toHaveProperty("entryId");
    expect(jingweiProps).toHaveProperty("entryIds");
    expect(jingweiProps).toHaveProperty("offset");

    const graphProps = NOVEL_TOOL_SCHEMAS["memory.graph"]?.properties ?? {};
    expect(graphProps).toHaveProperty("limit");
    expect(graphProps).toHaveProperty("offset");

    const eventsProps = NOVEL_TOOL_SCHEMAS["memory.events"]?.properties ?? {};
    expect((eventsProps.action as { enum?: string[] })?.enum).toEqual(
      expect.arrayContaining(["list", "undo_fact"]),
    );
    expect(eventsProps).toHaveProperty("offset");
    expect(eventsProps).toHaveProperty("factId");

    const workflowStepProps = NOVEL_TOOL_SCHEMAS["workflow.step"]?.properties ?? {};
    expect((workflowStepProps.action as { enum?: string[] })?.enum).toEqual(
      expect.arrayContaining(["list_runs", "inspect_run", "read_artifact"]),
    );
    expect(workflowStepProps).toHaveProperty("runId");
    expect(workflowStepProps).toHaveProperty("offset");
    expect(workflowStepProps).toHaveProperty("limit");
  });

  it("三处写章契约统一收敛到 writingState，不再机械写死无条件计划审批", () => {
    const blueprintDesc = readyTools.find((tool) => tool.name === "chapter.blueprint")?.description ?? "";
    const writeChapterSkill = BUNDLED_WRITING_SKILLS.find((skill) => skill.slug === "nf-write-chapter")?.content ?? "";
    expect(NOVEL_RUNTIME_SYSTEM_PROMPT).toContain("writingState");
    expect(NOVEL_RUNTIME_SYSTEM_PROMPT).toContain("requiresConfirmation");
    expect(blueprintDesc).toContain("writingState.requiresConfirmation=true");
    expect(blueprintDesc).not.toContain("写正文前必调。返回 planMarkdown 后用 EnterPlanMode");
    expect(writeChapterSkill).toContain("writingState");
    expect(writeChapterSkill).toContain("requiresConfirmation");
  });
});
