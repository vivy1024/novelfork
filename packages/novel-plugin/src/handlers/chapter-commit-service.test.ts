import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { summarizeAuditIssueCategories } from "./chapter-commit-service.js";
import { explainHighRiskPendingBlock } from "./write-preflight.js";
import { NOVEL_TOOL_SCHEMAS } from "../tool-schemas.js";

/**
 * 入库服务的源码纪律。行为契约见 chapter-commit-guards / chapter-commit-settlement-dispatch /
 * chapter-commit-revision 等测试；这里只锁「不许回来」的结构（候选稿、内部生成、入库后另装配上下文、进程内结算回退）。
 *
 * vitest 下模块 URL 可能是 http://，先在 file: 时还原路径，否则回退到包内相对路径。
 */
const SERVICE_SOURCE_PATH = import.meta.url.startsWith("file:")
  ? resolve(dirname(fileURLToPath(import.meta.url)), "chapter-commit-service.ts")
  : resolve(process.cwd(), "src/handlers/chapter-commit-service.ts");

async function serviceSource(): Promise<string> {
  // 源文件按 CRLF 提交，按 "\n" 定位前先统一换行。
  return (await readFile(SERVICE_SOURCE_PATH, "utf-8")).replace(/\r\n/g, "\n");
}

describe("chapter.commit 入库服务的结构纪律", () => {
  it("不产生候选稿 / 草稿资源，不内部生成或修订正文", async () => {
    const source = await serviceSource();
    expect(source).not.toContain("status: \"candidate\"");
    expect(source).not.toContain("type: \"draft\"");
    expect(source).not.toContain("候选稿");
    expect(source).not.toContain("new WriterAgent");
    expect(source).not.toContain("new ReviserAgent");
    expect(source).not.toContain("new LengthNormalizerAgent");
    expect(source).toContain("handleChapterAuditV2");
  });

  it("入库后不再另装配上下文包：没有 buildPipelineContextPackage / 二次召回 / 注入快照", async () => {
    const source = await serviceSource();
    expect(source).not.toContain("buildPipelineContextPackage");
    expect(source).not.toContain("buildWriteChapterRecall");
    expect(source).not.toContain("preserveLatestWritingInjection");
    expect(source).not.toContain("collectDueHooks");
    expect(source).not.toContain("jingweiContext");
    expect(source).not.toContain("previousChapterTail");
    // 上下文来源只取写章记录里那份写前召回包（叙述者写作时真正看到的那一份）。
    expect(source).toContain("recallContextSources(recallPack)");
    expect(NOVEL_TOOL_SCHEMAS["chapter.commit"]!.properties).not.toHaveProperty("jingweiContext");
    expect(NOVEL_TOOL_SCHEMAS["chapter.commit"]!.properties).not.toHaveProperty("previousChapterTail");
    // 蓝图只认本会话写章记录，模型不能在提交时另传一份。
    expect(NOVEL_TOOL_SCHEMAS["chapter.commit"]!.properties).not.toHaveProperty("sceneSpec");
  });

  it("章后结算只走宿主 dispatcher，没有进程内回退", async () => {
    const source = await serviceSource();
    expect(source).not.toContain("inline-fallback");
    expect(source).not.toContain("handleMemorySettleChapter");
    expect(source).not.toContain("kernelGenerateText");
    expect(source).toContain("readonly dispatchToolCall: ChapterToolCallDispatcher;");
  });

  it("保存先于结算：结算调用点在资源写入之后，且不把内存正文交给结算", async () => {
    const source = await serviceSource();
    const saveIndex = source.indexOf("await resourceService.create(bookId");
    const settlementIndex = source.indexOf("dispatchChapterSettlement({");
    expect(saveIndex).toBeGreaterThan(-1);
    expect(settlementIndex).toBeGreaterThan(saveIndex);
    expect(source).not.toContain("settleConfirmedChapter");
  });

  it("一章只预检一次：入库不重跑预检，只验写章记录；三项廉价复核统一在 commit-gates", async () => {
    const source = await serviceSource();
    expect(source).not.toContain("handleWritePreflight");
    expect(source).toContain("requireCommitReadyRecord");
    expect(source).toContain("runCommitPrechecks");
    expect(source).not.toContain("checkHighRiskPendingBeforeWrite");
    expect(source).not.toContain("input.continueWithHighRiskPending");
    expect(NOVEL_TOOL_SCHEMAS["chapter.commit"]!.properties).not.toHaveProperty("continueWithHighRiskPending");
  });

  it("new 与 revision 共用一条流水线：技能合规、专名泄漏、审计、结算、Git 都只有一处", async () => {
    const source = await serviceSource();
    const count = (needle: string) => source.split(needle).length - 1;
    expect(count("handleWritingSkillsCheckCompliance(")).toBe(1);
    expect(count("runBookRegisterGuardrail({")).toBe(2); // 带存储一次 + 存储不可用时的兜底一次
    expect(count("handleChapterAuditV2({")).toBe(1);
    expect(count("dispatchChapterSettlement({")).toBe(1);
    expect(count("autoCommitBookChapter({")).toBe(1);
    expect(count("withChapterIndexLock(")).toBe(1);
  });

  it("发布轻检在保存之前，且不按平台规则阻断", async () => {
    const source = await serviceSource();
    const publishIndex = source.indexOf("handlePublishCheck");
    const saveIndex = source.indexOf("await resourceService.create(bookId");
    expect(publishIndex).toBeGreaterThan(-1);
    expect(publishIndex).toBeLessThan(saveIndex);
    expect(source).not.toContain("publish-blocked");
  });

  it("字数与情节点预算不硬拦；结算失败不把整次入库判失败", async () => {
    const source = await serviceSource();
    expect(source).not.toContain('code: "beat-budget-invalid"');
    expect(source).not.toContain('code: "length-out-of-range"');
    expect(source).not.toContain('code: "settlement-failed"');
    expect(source).toContain("不会丢稿");
  });

  it("技能证据只用 loadedSkills，入口不验技能引用", async () => {
    const source = await serviceSource();
    expect(source).toContain("loadedSkills");
    expect(source).not.toContain("acknowledgedSkills");
    expect(source).not.toContain("skills-not-acknowledged");
    expect(source).not.toContain("writingSkillToStyleSnippet");
  });
});

describe("summarizeAuditIssueCategories", () => {
  it("counts severities and types", () => {
    const summary = summarizeAuditIssueCategories([
      { severity: "critical", type: "continuity" },
      { severity: "critical", type: "continuity" },
      { severity: "warning", type: "ai_taste" },
      { severity: "info", type: "style" },
    ]);
    expect(summary.critical).toBe(2);
    expect(summary.warning).toBe(1);
    expect(summary.info).toBe(1);
    expect(summary.byType.continuity).toBe(2);
  });
});

describe("残留高风险待确认事件的说明", () => {
  // 产品决策：不再用待审拦 AI 写入；残留的高风险 pending 只提示不停写，拿不准时 AskUserQuestion 一次问清。
  it("逐条列出事件与正文依据，说明不停写、拿不准再问作者，不要求逐条审批", () => {
    const explanation = explainHighRiskPendingBlock([{
      id: "event-1",
      bookId: "book-1",
      chapterNumber: 12,
      eventType: "world_fact_introduced",
      subject: "世界规则",
      predicate: "改变",
      object: "灵根可被后天逆转",
      evidenceText: "韩立确认灵根可被后天逆转。",
      confidence: 0.92,
      source: "settle",
      status: "pending",
      riskLevel: "high",
      createdAt: "2026-07-02T00:00:00.000Z",
    }]);

    const text = [explanation.whatHappened, explanation.whyItMatters, explanation.suggestedAction].join("\n");
    expect(explanation.whatHappened).toContain("1 条");
    expect(explanation.whatHappened).toContain("灵根可被后天逆转");
    expect(explanation.whatHappened).toContain("韩立确认灵根可被后天逆转。");
    expect(text).not.toContain("event-1");
    expect(explanation.suggestedAction).toContain("AskUserQuestion");
    expect(explanation.suggestedAction).toContain("memory.events");
    expect(explanation.suggestedAction).toContain("不影响继续写章");
    expect(text).not.toContain("写章已停");
    expect(text).not.toContain("逐条");
  });
});
