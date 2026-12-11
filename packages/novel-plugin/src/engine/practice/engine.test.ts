import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  collectImeTerms,
  comparePracticeDrafts,
  composePracticePrompt,
  countPracticeSessions,
  createPracticeSession,
  exportRimeDictYaml,
  exportSogouTxt,
  jargonAdvice,
  listPracticeSessions,
  loadPracticeSession,
  looksLikeMultipleItems,
  pickSeedPrompt,
  rimeDictName,
  SEED_PRACTICE_PROMPTS,
  topicizeSeedPrompt,
  updatePracticeSession,
  validateDualReviewSubmission,
  validateSeedPromptLibrary,
} from "./index.js";

// ─── 种子题库完整性 ─────────────────────────────────────────────────────────

describe("种子题库完整性", () => {
  it("至少 12 道手写种子题，自检无问题", () => {
    expect(SEED_PRACTICE_PROMPTS.length).toBeGreaterThanOrEqual(12);
    expect(validateSeedPromptLibrary()).toEqual([]);
  });

  it("覆盖关键技法方向（开篇钩子/呼吸/潜文本/特异性/价值翻转/日常张力）", () => {
    const techniques = SEED_PRACTICE_PROMPTS.map((seed) => seed.technique).join("|");
    expect(techniques).toContain("开篇");
    expect(techniques).toContain("呼吸");
    expect(techniques).toContain("潜文本");
    expect(techniques).toContain("特异性");
    expect(techniques).toContain("价值翻转");
    expect(techniques).toContain("张力");
  });

  it("题面不含学院派黑话", () => {
    const jargon = ["解构", "母题", "范式", "互文", "叙事学", "能指"];
    for (const seed of SEED_PRACTICE_PROMPTS) {
      for (const word of jargon) {
        expect(`${seed.id}:${seed.prompt}`).not.toContain(word);
        expect(seed.constraints).not.toContain(word);
      }
    }
  });

  it("自检出重复 id 时报告问题", () => {
    const duplicated = [SEED_PRACTICE_PROMPTS[0]!, SEED_PRACTICE_PROMPTS[0]!];
    expect(validateSeedPromptLibrary(duplicated).some((p) => p.includes("重复"))).toBe(true);
  });
});

describe("抽题与主题改写", () => {
  it("轮换确定性：相同 offset 出同一题，相邻 offset 出不同题", () => {
    const first = pickSeedPrompt({ offset: 3 });
    expect(pickSeedPrompt({ offset: 3 })).toEqual(first);
    expect(pickSeedPrompt({ offset: 4 }).id).not.toBe(first.id);
  });

  it("技法提示过滤到对应种子组", () => {
    const seed = pickSeedPrompt({ techniqueHint: "潜文本", offset: 0 });
    expect(seed.technique + seed.prompt + seed.id).toContain("潜文本");
  });

  it("主题改写保留技法与约束，只加情境", () => {
    const base = SEED_PRACTICE_PROMPTS[0]!;
    const rewritten = topicizeSeedPrompt(base, "暴雨夜的码头");
    expect(rewritten.technique).toBe(base.technique);
    expect(rewritten.constraints).toBe(base.constraints);
    expect(rewritten.prompt).toContain("暴雨夜的码头");
    expect(rewritten.prompt).toContain(base.prompt.slice(0, 6));
  });

  it("空主题不改写", () => {
    const base = SEED_PRACTICE_PROMPTS[1]!;
    expect(topicizeSeedPrompt(base, "   ")).toBe(base);
  });
});

// ─── 看稿结构校验 ───────────────────────────────────────────────────────────

function validReview() {
  return {
    editorView: {
      verdict: "开头三行没有事，读者大概率划走。",
      points: ["第一段连写四句天气，人物没进场。"],
      followUp: "这一章最想让人担心的是什么？",
    },
    authorView: {
      verdict: "人物动机成立，但细节换人名也成立。",
      points: ["「他很紧张」不是细节，是结论。"],
      followUp: "他紧张时独有的那个小动作是什么？",
    },
    oneThingToChange: "把第一段天气删掉一半，让人物在第三行内进场。",
  };
}

describe("双视角看稿结构校验", () => {
  it("完整合规看稿通过校验且零问题", () => {
    const result = validateDualReviewSubmission(validReview());
    expect(result.ok).toBe(true);
    expect(result.problems).toEqual([]);
    expect(result.result?.oneThingToChange).toContain("第一段");
  });

  it("缺少责编视角时打回", () => {
    const input = validReview() as Record<string, unknown>;
    delete input.editorView;
    const result = validateDualReviewSubmission(input);
    expect(result.ok).toBe(false);
    expect(result.problems.join()).toContain("网文责编视角");
  });

  it("视角 verdict 为空时打回", () => {
    const input = validReview();
    input.editorView.verdict = "";
    const result = validateDualReviewSubmission(input);
    expect(result.ok).toBe(false);
    expect(result.problems.join()).toContain("总体判断");
  });

  it("缺少追问时打回", () => {
    const input = validReview();
    input.authorView.followUp = "  ";
    const result = validateDualReviewSubmission(input);
    expect(result.ok).toBe(false);
    expect(result.problems.join()).toContain("追问");
  });

  it("oneThingToChange 缺省时打回", () => {
    const input = validReview() as Record<string, unknown>;
    delete input.oneThingToChange;
    const result = validateDualReviewSubmission(input);
    expect(result.ok).toBe(false);
    expect(result.problems.join()).toContain("只改这一件事");
  });

  it("oneThingToChange 为数组时要求收敛为一条", () => {
    const input = { ...validReview(), oneThingToChange: ["改开头", "改对话"] };
    const result = validateDualReviewSubmission(input);
    expect(result.ok).toBe(false);
    expect(result.problems.join()).toContain("一次改一件");
    expect(result.problems.join()).toContain("2 条");
  });

  it("oneThingToChange 塞了编号列表多件时打回", () => {
    const input = { ...validReview(), oneThingToChange: "1. 开头砍掉天气\n2. 对话加潜文本\n3. 结尾换画面" };
    const result = validateDualReviewSubmission(input);
    expect(result.ok).toBe(false);
    expect(result.problems.join()).toContain("多件事");
  });

  it("oneThingToChange 用「第一……；第二……」行内枚举也打回", () => {
    const input = { ...validReview(), oneThingToChange: "先把开头天气删半；再把对话补上试探" };
    expect(looksLikeMultipleItems(input.oneThingToChange)).toBe(true);
    expect(validateDualReviewSubmission(input).ok).toBe(false);
  });

  it("普通单句不算多件", () => {
    expect(looksLikeMultipleItems("把第一段天气删掉一半，让人物在第三行内进场。")).toBe(false);
    expect(looksLikeMultipleItems("")).toBe(false);
  });

  it("命中学院派黑话时只提示不打回", () => {
    const input = validReview();
    input.editorView.verdict = "这里存在明显的复调叙事问题，开头三行没有事。";
    const result = validateDualReviewSubmission(input);
    expect(result.ok).toBe(true);
    expect(result.jargonHits).toContain("复调叙事");
    expect(jargonAdvice(result.jargonHits)).toContain("复调叙事");
    expect(jargonAdvice([])).toBeNull();
  });

  it("出现替作者改写内容时打回（NO_GHOSTWRITING）", () => {
    const input = validReview();
    input.authorView.points = ["这句写得软，我帮你改写如下：……"];
    const result = validateDualReviewSubmission(input);
    expect(result.ok).toBe(false);
    expect(result.problems.join()).toContain("替写");
  });

  it("字符串型视角打回并指明需要 verdict/points/followUp 三件套", () => {
    const input = {
      ...validReview(),
      editorView: "开头节奏拖，读者容易划走。",
    };
    const result = validateDualReviewSubmission(input);
    expect(result.ok).toBe(false);
    expect(result.problems.join()).toContain("followUp");
    expect(result.problems.join()).toContain("verdict");
  });
});

// ─── 练笔记录读写与前后稿对照 ───────────────────────────────────────────────

describe("练笔记录持久化", () => {
  let bookRoot = "";

  beforeEach(async () => {
    bookRoot = await mkdtemp(join(tmpdir(), "practice-store-"));
  });
  afterEach(async () => {
    await rm(bookRoot, { recursive: true, force: true });
  });

  const prompt = {
    id: "seed-opening-hook",
    prompt: "写一个开篇……",
    technique: "开篇钩子",
    constraints: "300–600 字",
  };

  it("开题→交稿→存看稿→第二稿全链路可读回", async () => {
    const session = await createPracticeSession(bookRoot, { prompt });
    expect(session.id).toMatch(/^p-\d{8}t\d{6}-[a-z0-9]+$/u);

    const withDraft = await updatePracticeSession(bookRoot, session.id, (s) => ({ ...s, draft1: "初稿内容", draft1At: new Date().toISOString() }));
    expect(withDraft?.draft1).toBe("初稿内容");

    const review = validateDualReviewSubmission(validReview()).result!;
    const withReview = await updatePracticeSession(bookRoot, session.id, (s) => ({ ...s, review, reviewAt: new Date().toISOString() }));
    expect(withReview?.review?.oneThingToChange).toContain("第一段");

    await updatePracticeSession(bookRoot, session.id, (s) => ({ ...s, draft2: "第二稿内容", draft2At: new Date().toISOString() }));

    const loaded = await loadPracticeSession(bookRoot, session.id);
    expect(loaded?.draft1).toBe("初稿内容");
    expect(loaded?.draft2).toBe("第二稿内容");

    const comparison = comparePracticeDrafts(loaded!);
    expect(comparison.draft1).toBe("初稿内容");
    expect(comparison.draft2).toBe("第二稿内容");
    expect(comparison.oneThingToChange).toContain("第一段");
  });

  it("列表按时间倒序且不含正文", async () => {
    await createPracticeSession(bookRoot, { prompt, now: new Date("2026-01-01T10:00:00"), randomSuffix: () => "aaa111" });
    await createPracticeSession(bookRoot, { prompt, now: new Date("2026-01-02T10:00:00"), randomSuffix: () => "bbb222" });
    const { sessions, corruptFiles } = await listPracticeSessions(bookRoot);
    expect(sessions).toHaveLength(2);
    expect(corruptFiles).toEqual([]);
    expect(sessions[0]!.createdAt > sessions[1]!.createdAt).toBe(true);
    expect(await countPracticeSessions(bookRoot)).toBe(2);
  });

  it("损坏文件计入告警不静默删除", async () => {
    await createPracticeSession(bookRoot, { prompt });
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(bookRoot, "practice", "sessions"), { recursive: true });
    await writeFile(join(bookRoot, "practice", "sessions", "p-20260101t000000-dead99.json"), "{broken json", "utf8");
    const { sessions, corruptFiles } = await listPracticeSessions(bookRoot);
    expect(sessions).toHaveLength(1);
    expect(corruptFiles).toEqual(["p-20260101t000000-dead99.json"]);
  });

  it("非法 id（路径穿越）一律拒绝", async () => {
    expect(await loadPracticeSession(bookRoot, "../evil")).toBeNull();
    expect(await loadPracticeSession(bookRoot, "p-20260101t000000-a")).toBeNull();
    expect(await loadPracticeSession(bookRoot, "")).toBeNull();
  });

  it("更新不存在的会话返回 null", async () => {
    expect(await updatePracticeSession(bookRoot, "p-20260101t000000-ab12", (s) => s)).toBeNull();
  });
});

// ─── 出题组装（无参照书） ───────────────────────────────────────────────────

describe("出题组装", () => {
  let bookRoot = "";
  beforeEach(async () => {
    bookRoot = await mkdtemp(join(tmpdir(), "practice-compose-"));
  });
  afterEach(async () => {
    await rm(bookRoot, { recursive: true, force: true });
  });

  it("无参照书时不附素材卡也不报错", async () => {
    const result = await composePracticePrompt(bookRoot, { offset: 0 });
    expect(result.prompt.prompt).toBeTruthy();
    expect(result.prompt.referenceCard).toBeUndefined();
    expect(result.referenceCardNote).toBeNull();
  });

  it("参照书不存在时出题仍成功但注明素材卡缺失原因", async () => {
    const result = await composePracticePrompt(bookRoot, { referenceBookTitle: "不存在的书" });
    expect(result.prompt.prompt).toBeTruthy();
    expect(result.prompt.referenceCard).toBeUndefined();
    expect(result.referenceCardNote).toContain("拆书库");
  });

  it("主题改写透传进题面", async () => {
    const result = await composePracticePrompt(bookRoot, { topic: "雪夜破庙", offset: 0 });
    expect(result.prompt.prompt).toContain("雪夜破庙");
  });
});

// ─── 输入法词库导出 ─────────────────────────────────────────────────────────

const entries = [
  { title: "沈孤鸿", category: "character", aliases: ["孤鸿", "沈楼主"] },
  { title: "听雪楼", category: "faction", aliases: [] },
  { title: "青冥剑诀", category: "technique", aliases: ["青冥剑"] },
  { title: "孤鸿", category: "other", aliases: [] }, // 与沈孤鸿别名撞名
  { title: "坏\n词", category: "character", aliases: ["好词甲"] }, // 含换行应被丢弃
  { title: "短", category: "item", aliases: [] }, // 单字丢弃
];

describe("输入法词库导出", () => {
  it("收集词条：正名+别名、去重、非法词丢弃", () => {
    const { terms, dropped } = collectImeTerms(entries);
    const words = terms.map((item) => item.term);
    expect(words).toContain("沈孤鸿");
    expect(words).toContain("孤鸿");
    expect(words).toContain("沈楼主");
    expect(words).toContain("听雪楼");
    expect(words).toContain("青冥剑诀");
    expect(words).toContain("青冥剑");
    expect(words.filter((w) => w === "孤鸿")).toHaveLength(1); // 去重
    expect(words).not.toContain("坏\n词");
    expect(words).not.toContain("短");
    expect(dropped).toBeGreaterThanOrEqual(2); // 坏词+短词
  });

  it("非活跃条目不导出", () => {
    const { terms } = collectImeTerms([{ title: "退休人物甲", category: "character", lifecycle: "retired" }]);
    expect(terms).toHaveLength(0);
  });

  it("搜狗格式：文件头说明空拼音退化，每行一词", () => {
    const { text, termCount } = exportSogouTxt(entries);
    expect(text).toContain("空拼音");
    expect(text.startsWith("#")).toBe(true);
    const bodyLines = text.split("\n").filter((line) => line && !line.startsWith("#"));
    expect(bodyLines).toContain("沈孤鸿");
    expect(bodyLines).toContain("孤鸿");
    expect(termCount).toBe(bodyLines.length);
    // 纯词行：不含拼音列（行内无空格列结构）
    for (const line of bodyLines) {
      expect(line.trim()).toBe(line);
      expect(/\s/u.test(line)).toBe(false);
    }
  });

  it("rime 格式：dict.yaml 结构完整、columns 只含 text、不编造拼音", () => {
    const { text } = exportRimeDictYaml(entries, { bookSlug: "TingXue-Lou" });
    expect(text).toContain("name: novelfork_tingxue_lou");
    expect(text).toContain("columns:");
    expect(text).toContain("  - text");
    expect(text).not.toContain("  - code");
    const rows = text.split("...\n")[1]!;
    expect(rows).toContain("沈孤鸿");
    expect(rows).toContain("孤鸿");
    expect(text.split("沈孤鸿").length - 1).toBe(1); // 去重后只出现一次
  });

  it("rime 词名含 YAML 特殊字符时弃词不破坏文件", () => {
    const { text, dropped } = exportRimeDictYaml([{ title: '带"引号词', category: "character" }, { title: "正常词", category: "character" }]);
    expect(text).not.toContain('带"引号词');
    expect(text).toContain("正常词");
    expect(dropped).toBe(1);
  });

  it("rimeDictName 清洗非法字符且有兜底", () => {
    expect(rimeDictName("我的书!!")).toBe("novelfork_book");
    expect(rimeDictName("abc-DEF_123")).toBe("novelfork_abc_def_123");
  });
});
