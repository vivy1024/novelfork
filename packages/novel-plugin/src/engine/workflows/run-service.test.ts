import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import { buildWorkflowRunBrief } from "./run-brief";
import {
  approveWorkflowStep,
  cancelWorkflowRun,
  findApprovedProseMismatch,
  getApprovedProse,
  getWorkflowRunDetail,
  rejectWorkflowStep,
  reportWorkflowBlocker,
  retryWorkflowStep,
  skipWorkflowStep,
  startWorkflowRun,
  submitWorkflowStepOutput,
} from "./run-service";
import {
  compactFinishedWorkflowProseCandidates,
  getActiveWorkflowRunForNarrator,
  isCompactedProsePayload,
  type WorkflowRunRecord,
} from "./run-store";
import { proseSha256 } from "../writing-resource/prose-digest";
import { validateWorkflowRecipes } from "./workflow-store";

const tempDirs: string[] = [];
const storages: StorageDatabase[] = [];

async function setup(): Promise<{ storage: StorageDatabase; bookRoot: string }> {
  const dir = join(tmpdir(), `novelfork-workflow-run-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  storages.push(storage);
  // 走磁盘上的编号迁移：顺带验证 0037 能在真实迁移链上建表。
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  const now = Date.now();
  storage.sqlite.exec(`INSERT INTO book (id, name, created_at, updated_at) VALUES ('book-1', '测试书', ${now}, ${now});`);
  // 没有 story/workflow_recipes.json 时回退到内置方案。
  return { storage, bookRoot: join(dir, "book") };
}

afterEach(async () => {
  storages.splice(0).forEach((storage) => storage.close());
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function ok<T>(result: { ok: true; data: T } | { ok: false; code: string; explanation: { what: string } }): T {
  if (!result.ok) throw new Error(`${result.code}: ${result.explanation.what}`);
  return result.data;
}

function sceneCount(storage: StorageDatabase, chapter: number): number {
  return storage.sqlite
    .prepare<{ count: number }>(`SELECT COUNT(*) AS count FROM narrative_scene WHERE book_id = 'book-1' AND chapter_number = ?`)
    .get(chapter)!.count;
}

const sceneSpec = {
  chapter: 7,
  title: "第七章",
  wordTarget: 3000,
  protagonistGoal: "萧炎要突围保住黑戒线索",
  scenes: [
    { characters: ["萧炎"], location: "后山", conflict: "被围", mood: "紧张", outcome: "突围", hooks_used: [], hooks_planted: ["黑戒微光"], microBeats: ["追兵封路", "萧炎借雾突围"], infoPayloads: ["黑戒在危急时发出微光"], valueTurn: { from: "被困", to: "脱身" } },
    { characters: ["萧炎", "药老"], location: "山洞", conflict: "伤势", mood: "低沉", outcome: "疗伤", hooks_used: ["黑戒微光"], hooks_planted: [], microBeats: ["伤势发作", "药老现身指点"], infoPayloads: ["药老藏身黑戒"], valueTurn: { from: "孤立", to: "得助" } },
  ],
  constraints: [],
};

const deduction = {
  premiseRef: "黑戒是萧炎唯一的底牌且正在发烫",
  causalChains: [{ premise: "追兵只认气息不认人", consequence: "萧炎必须进山", sceneIdea: "借山势甩掉追兵" }],
  variants: [
    { sceneGoal: "突围", skeleton: "premise-derived", premiseTrace: "气息规则逼他进山", rejected: false },
    { sceneGoal: "正面硬刚", skeleton: "borrowed", borrowedFrom: "常见打脸桥段", premiseTrace: "与本书气息规则无关", rejected: true, rejectReason: "可预判且不发挥机制" },
  ],
  survivorPick: "保留进山突围：只有本书的气息规则让这戏成立",
};

/** 走完演绎工序：交 deduction 候选后进入蓝图。 */
function submitDeduction(storage: StorageDatabase, revision: number) {
  return submitWorkflowStepOutput({
    storage, narratorId: "narrator-1", runRevision: revision, kind: "scene-deduction",
    payload: { deduction },
  });
}

async function startFanqie(storage: StorageDatabase, bookRoot: string): Promise<WorkflowRunRecord> {
  return ok(await startWorkflowRun({
    storage,
    bookId: "book-1",
    bookRoot,
    recipeId: "fanqie-xuanhuan-serial",
    chapterNumber: 7,
    narratorId: "narrator-1",
  }));
}

describe("创作工作流运行：服务端到端", () => {
  it("完整走一趟：蓝图落场景、正文钉住、审查打回再批准、终审后完成", async () => {
    const { storage, bookRoot } = await setup();
    let run = await startFanqie(storage, bookRoot);
    expect(run.state.currentStepId).toBe("step-context");
    expect(buildWorkflowRunBrief(run)).toContain("workflow_step");

    // 1. 上下文工序交小结，自动进入演绎；演绎交产物后进蓝图。
    run = ok(submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "other", payload: { summary: "上下文就绪" } }));
    expect(run.state.currentStepId).toBe("step-deduce");

    // 演绎不合格（无因果链）被拒，说明缺什么。
    const badDeduction = submitWorkflowStepOutput({
      storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "scene-deduction",
      payload: { deduction: { premiseRef: "x", causalChains: [], variants: [], survivorPick: "" } },
    });
    expect(badDeduction.ok).toBe(false);
    if (!badDeduction.ok) expect(badDeduction.explanation.what).toContain("因果链");
    run = ok(submitDeduction(storage, run.state.revision));
    expect(run.state.currentStepId).toBe("step-blueprint");

    // 2. 蓝图：章号不对被拒，权威源零变化；对了才落成场景。
    const wrongChapter = submitWorkflowStepOutput({
      storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "scene-spec",
      payload: { sceneSpec: { ...sceneSpec, chapter: 8 } },
    });
    expect(wrongChapter.ok).toBe(false);
    expect(sceneCount(storage, 7)).toBe(0);
    run = ok(submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "scene-spec", payload: { sceneSpec } }));
    expect(sceneCount(storage, 7)).toBe(2);
    expect(run.state.currentStepId).toBe("step-draft");

    // 3. 正文：提交后只是待定候选，审校与作者确认前不算批准，更不能落盘。
    run = ok(submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "prose", payload: { title: "突围", content: "萧炎一路杀出后山。" } }));
    expect(getApprovedProse(storage, run)).toBeNull();
    expect(run.state.currentStepId).toBe("step-adversarial-audit");
    expect(findApprovedProseMismatch(storage, run, "chapter.commit", { content: "萧炎一路杀出后山。" })?.what).toContain("还没有经作者确认");

    // 4. 审校不通过：自动打回写正文的工序，意见进入下一次简报（不经作者）。
    run = ok(submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "audit", payload: { passed: false, summary: "节奏拖沓", issues: [{ severity: "error", description: "第二场冲突没有升级" }] } }));
    expect(run.state.currentStepId).toBe("step-draft");
    expect(buildWorkflowRunBrief(run)).toContain("第二场冲突没有升级");
    run = ok(submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "prose", payload: { title: "突围", content: "萧炎一路杀出后山。追兵更近了。" } }));

    // 审校通过后内置方案默认顺流放行（approver="auto"），自动批准被审正文并直接进入落盘工序。
    run = ok(submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "audit", payload: { passed: true, summary: "可以放行", issues: [] } }));
    expect(run.state.status).toBe("running");
    expect(run.state.currentStepId).toBe("step-settlement");
    expect(getApprovedProse(storage, run)).toEqual({ title: "突围", content: "萧炎一路杀出后山。追兵更近了。" });

    // 5. 落盘守卫：写入内容必须与已批准正文一致；按引用落盘（不传正文）放行。
    expect(findApprovedProseMismatch(storage, run, "chapter.commit", { content: "另一份正文" })).not.toBeNull();
    expect(findApprovedProseMismatch(storage, run, "chapter.commit", { content: "  萧炎一路杀出后山。追兵更近了。\r\n" })).toBeNull();
    expect(findApprovedProseMismatch(storage, run, "chapter.commit", { fromWorkflowRun: true })).toBeNull();
    expect(findApprovedProseMismatch(storage, run, "jingwei.write", { content: "随便" })).toBeNull();

    // 6. 最后一道默认不再强制终审，提交即完成。
    run = ok(submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "other", payload: { summary: "已落盘并结算" } }));
    expect(run.state.status).toBe("done");
    expect(buildWorkflowRunBrief(run)).toBeNull();
    expect(getActiveWorkflowRunForNarrator(storage, "narrator-1")).toBeNull();

    const detail = getWorkflowRunDetail(storage, run.id)!;
    expect(detail.candidates.map((c) => [c.kind, c.decision])).toEqual([
      ["other", "approved"],
      ["scene-deduction", "approved"],
      ["scene-spec", "approved"],
      ["prose", "rejected"],
      ["audit", "approved"],
      ["prose", "approved"],
      ["audit", "approved"],
      ["other", "approved"],
    ]);
    expect(detail.events.some((event) => event.type === "step_auto_returned")).toBe(true);
    expect(detail.candidates[2]!.committedRef).toBe("narrative_scene:chapter-7:2");
    // 事件按 seq 连续递增，可用于增量拉取。
    expect(detail.events.map((e) => e.seq)).toEqual(detail.events.map((_, i) => i + 1));
    expect(getWorkflowRunDetail(storage, run.id, detail.events.length - 1)!.events).toHaveLength(1);

    // 7. 运行结束后正文候选只留摘要与指纹（落盘工序已完成，章节文件是权威）；存量压缩无事可做。
    const prose = detail.candidates.filter((c) => c.kind === "prose");
    for (const candidate of prose) {
      expect(isCompactedProsePayload(candidate.payload)).toBe(true);
      expect(JSON.stringify(candidate.payload)).not.toContain("\"content\"");
    }
    expect((prose[1]!.payload as { compacted: { sha256: string } }).compacted.sha256).toBe(proseSha256("萧炎一路杀出后山。追兵更近了。"));
    expect(compactFinishedWorkflowProseCandidates(storage).candidates).toEqual({ approved: 0, rejected: 0, pending: 0 });
  });

  it("运行进行中正文候选保留全文；取消后作废版压缩、已批准未落盘的保留；存量压缩可预演", async () => {
    const { storage, bookRoot } = await setup();
    let run = await startFanqie(storage, bookRoot);
    run = ok(submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "other", payload: { summary: "上下文就绪" } }));
    run = ok(submitDeduction(storage, run.state.revision));
    run = ok(submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "scene-spec", payload: { sceneSpec } }));
    run = ok(submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "prose", payload: { title: "突围", content: "第一版正文。" } }));
    run = ok(submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "audit", payload: { passed: false, summary: "重写", issues: [] } }));
    run = ok(submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "prose", payload: { title: "突围", content: "第二版正文。" } }));
    run = ok(submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "audit", payload: { passed: true, summary: "可以", issues: [] } }));
    // 内置方案审校默认顺流放行，进行中落盘闸门仍能拿到全文。
    expect(getApprovedProse(storage, run)).toEqual({ title: "突围", content: "第二版正文。" });
    expect(findApprovedProseMismatch(storage, run, "chapter.commit", { content: "另一份" })).not.toBeNull();
    expect(compactFinishedWorkflowProseCandidates(storage).candidates).toEqual({ approved: 0, rejected: 0, pending: 0 });

    run = ok(cancelWorkflowRun({ storage, runId: run.id, expectedRevision: run.state.revision }));
    const prose = getWorkflowRunDetail(storage, run.id)!.candidates.filter((c) => c.kind === "prose");
    expect(prose.map((c) => c.decision)).toEqual(["rejected", "approved"]);
    expect(isCompactedProsePayload(prose[0]!.payload)).toBe(true);
    // 取消时已批准的正文没落盘过：它可能是唯一一份，保留全文。
    expect(prose[1]!.payload).toEqual({ title: "突围", content: "第二版正文。" });

    // 存量预演：模拟老库里结束运行的被打回正文仍带全文。
    storage.sqlite
      .prepare(`UPDATE workflow_run_candidates SET payload_json = ? WHERE id = ?`)
      .run(JSON.stringify({ title: "突围", content: "第一版正文。".repeat(100) }), prose[0]!.id);
    const preview = compactFinishedWorkflowProseCandidates(storage);
    expect(preview).toMatchObject({ dryRun: true, runs: 1, candidates: { approved: 0, rejected: 1, pending: 0 } });
    expect(preview.bytesAfter).toBeLessThan(preview.bytesBefore);
    expect(JSON.stringify(getWorkflowRunDetail(storage, run.id)!.candidates[3]!.payload)).toContain("content");
    const applied = compactFinishedWorkflowProseCandidates(storage, { dryRun: false });
    expect(applied).toMatchObject({ dryRun: false, candidates: { rejected: 1 } });
    const after = getWorkflowRunDetail(storage, run.id)!.candidates.filter((c) => c.kind === "prose");
    expect(isCompactedProsePayload(after[0]!.payload)).toBe(true);
    expect(after[1]!.payload).toEqual({ title: "突围", content: "第二版正文。" });
  });

  it("同一叙述者不能同时有两个进行中的运行", async () => {
    const { storage, bookRoot } = await setup();
    await startFanqie(storage, bookRoot);
    const second = await startWorkflowRun({ storage, bookId: "book-1", bookRoot, recipeId: "fanqie-xuanhuan-serial", chapterNumber: 8, narratorId: "narrator-1" });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.status).toBe(409);
  });

  it("版本过期的提交被 409 拒绝，运行保持原样", async () => {
    const { storage, bookRoot } = await setup();
    const run = await startFanqie(storage, bookRoot);
    const stale = submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision + 5, kind: "other", payload: { summary: "x" } });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.status).toBe(409);
      expect(stale.code).toBe("revision-conflict");
    }
    expect(getActiveWorkflowRunForNarrator(storage, "narrator-1")!.state.revision).toBe(run.state.revision);
  });

  it("交错类别、空 payload、没有运行时都给出可执行的说明", async () => {
    const { storage, bookRoot } = await setup();
    expect(submitWorkflowStepOutput({ storage, narratorId: "nobody", runRevision: 0, kind: "other", payload: { summary: "x" } }).ok).toBe(false);
    const run = await startFanqie(storage, bookRoot);
    const wrongKind = submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "prose", payload: { content: "x" } });
    expect(!wrongKind.ok && wrongKind.explanation.action).toContain('kind="other"');
    const empty = submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "other", payload: { summary: "  " } });
    expect(empty.ok).toBe(false);
  });

  it("报告阻塞：stop 策略受阻，作者重试后继续；取消后结束", async () => {
    const { storage, bookRoot } = await setup();
    let run = await startFanqie(storage, bookRoot);
    const incomplete = reportWorkflowBlocker({ storage, narratorId: "narrator-1", runRevision: run.state.revision, explanation: { what: "缺上下文", why: "", action: "补" } });
    expect(incomplete.ok).toBe(false);
    run = ok(reportWorkflowBlocker({ storage, narratorId: "narrator-1", runRevision: run.state.revision, explanation: { what: "缺上下文", why: "当前聚焦未填写", action: "请作者补写当前聚焦" } }));
    expect(run.state.status).toBe("blocked");
    expect(buildWorkflowRunBrief(run)).toContain("当前聚焦未填写");
    run = ok(retryWorkflowStep({ storage, runId: run.id, expectedRevision: run.state.revision }));
    expect(run.state.status).toBe("running");
    run = ok(cancelWorkflowRun({ storage, runId: run.id, expectedRevision: run.state.revision }));
    expect(run.state.status).toBe("cancelled");
    expect(getActiveWorkflowRunForNarrator(storage, "narrator-1")).toBeNull();
  });

  async function toDraftStep(storage: StorageDatabase, bookRoot: string): Promise<WorkflowRunRecord> {
    let run = await startFanqie(storage, bookRoot);
    run = ok(submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "other", payload: { summary: "上下文就绪" } }));
    run = ok(submitDeduction(storage, run.state.revision));
    run = ok(submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "scene-spec", payload: { sceneSpec } }));
    expect(run.state.currentStepId).toBe("step-draft");
    return run;
  }

  // 本书 1000 字 → 硬范围 728–1272（与 pipeline.write 同一口径）。
  const lengthRule = { chapterWordCount: 1000, language: "zh" as const };

  it("正文候选提交时不因字数硬拦，短章与长章均可按剧情自然通过", async () => {
    const { storage, bookRoot } = await setup();
    const run = await toDraftStep(storage, bookRoot);
    const short = ok(submitWorkflowStepOutput({
      storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "prose",
      payload: { content: "短".repeat(154) }, lengthRule,
    }));
    expect(short.state.currentStepId).toBe("step-adversarial-audit");

    const { storage: storage2, bookRoot: bookRoot2 } = await setup();
    const run2 = await toDraftStep(storage2, bookRoot2);
    const long = ok(submitWorkflowStepOutput({
      storage: storage2, narratorId: "narrator-1", runRevision: run2.state.revision, kind: "prose",
      payload: { content: "长".repeat(5200) }, lengthRule,
    }));
    expect(long.state.currentStepId).toBe("step-adversarial-audit");
  });

  it("落盘工序受阻（如字数 / 写前预检）：运行受阻而非完成；作者可打回写正文重做", async () => {
    const { storage, bookRoot } = await setup();
    let run = await toDraftStep(storage, bookRoot);
    run = ok(submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "prose", payload: { content: "萧炎一路杀出后山。" } }));
    run = ok(submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "audit", payload: { passed: true, summary: "可以放行", issues: [] } }));
    expect(run.state.currentStepId).toBe("step-settlement");
    expect(getApprovedProse(storage, run)).not.toBeNull();

    // 叙述者照简报报告落盘被拦：运行停在落盘工序，不能显示完成。
    run = ok(reportWorkflowBlocker({
      storage, narratorId: "narrator-1", runRevision: run.state.revision,
      explanation: { what: "pipeline.write 被拦下：length-out-of-range", why: "正文 154 字，不在 728-1272 内", action: "打回写正文补足字数" },
    }));
    expect(run.state.status).toBe("blocked");
    expect(run.state.steps.find((step) => step.stepId === "step-settlement")!.status).toBe("failed");
    expect(getActiveWorkflowRunForNarrator(storage, "narrator-1")).not.toBeNull();

    // 跳过被拒：跳过等于批准的正文没进书却显示完成。
    const skipped = skipWorkflowStep({ storage, runId: run.id, stepId: "step-settlement", expectedRevision: run.state.revision });
    expect(!skipped.ok && skipped.code).toBe("chapter-write-cannot-skip");

    // 版本过期的打回仍按乐观锁拒绝。
    const stale = rejectWorkflowStep({ storage, runId: run.id, stepId: "step-settlement", expectedRevision: run.state.revision - 1, note: "补足字数" });
    expect(!stale.ok && stale.code).toBe("revision-conflict");

    run = ok(rejectWorkflowStep({ storage, runId: run.id, stepId: "step-settlement", expectedRevision: run.state.revision, note: "正文太短，补足到 800 字以上" }));
    expect(run.state.status).toBe("running");
    expect(run.state.currentStepId).toBe("step-draft");
    expect(buildWorkflowRunBrief(run)).toContain("正文太短，补足到 800 字以上");
    // 旧的已批准正文作废：重写的正文要重新经审校与作者确认才能落盘。
    expect(getApprovedProse(storage, run)).toBeNull();
    expect(findApprovedProseMismatch(storage, run, "chapter.commit", { fromWorkflowRun: true })?.what).toContain("还没有经作者确认");
  });

  it("打回必须写意见", async () => {
    const { storage, bookRoot } = await setup();
    const run = await startFanqie(storage, bookRoot);
    const result = rejectWorkflowStep({ storage, runId: run.id, stepId: "step-context", expectedRevision: run.state.revision, note: "  " });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("note-required");
  });

  it("找不到方案时 404 并说明怎么办", async () => {
    const { storage, bookRoot } = await setup();
    const result = await startWorkflowRun({ storage, bookId: "book-1", bookRoot, recipeId: "nope", chapterNumber: 1, narratorId: "n" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(404);
  });
});

describe("工作流蓝图候选：密度字段必填", () => {
  it("缺 microBeats / infoPayloads / valueTurn 的蓝图被拒并说明逐场缺什么；补齐后通过", async () => {
    const { validateWorkflowCandidate } = await import("./run-service.js");
    const thin = {
      ...sceneSpec,
      scenes: sceneSpec.scenes.map(({ microBeats: _m, infoPayloads: _i, valueTurn: _v, ...rest }) => rest),
    };
    const rejected = validateWorkflowCandidate("scene-spec", { sceneSpec: thin }, { chapterNumber: 7 });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.code).toBe("blueprint-density-required");
      expect(rejected.explanation.what).toContain("场景 1 缺 microBeats");
      expect(rejected.explanation.why).toContain("工作流");
    }
    const accepted = validateWorkflowCandidate("scene-spec", { sceneSpec }, { chapterNumber: 7 });
    expect(accepted.ok).toBe(true);
  });
});

describe("多模态候选校验（storyboard / script / media）", () => {
  async function validate(kind: string, payload: unknown) {
    const { validateWorkflowCandidate } = await import("./run-service.js");
    return validateWorkflowCandidate(kind as never, payload, { chapterNumber: 7 });
  }

  it("缺 summary 或没有任何产物载体时拒绝并说明怎么办", async () => {
    const emptySummary = await validate("storyboard", { frames: [{ shot: 1 }] });
    expect(emptySummary.ok).toBe(false);
    if (!emptySummary.ok) expect(emptySummary.explanation.what).toContain("说明");

    const noCarrier = await validate("media", { summary: "生成了一张图" });
    expect(noCarrier.ok).toBe(false);
    if (!noCarrier.ok) expect(noCarrier.explanation.what).toContain("载体");
  });

  it("合法多模态候选：uri / content / frames / metadata 任一载体即可，媒体元数据进 validation", async () => {
    const board = await validate("storyboard", {
      summary: "四格分镜",
      frames: [{ shot: 1, description: "开场" }],
      mediaType: "storyboard",
      mimeType: "application/json",
      metadata: { model: "test" },
    });
    expect(board.ok).toBe(true);
    if (board.ok) {
      expect(board.value.validation).toMatchObject({ frameCount: 1, mediaType: "storyboard", mimeType: "application/json" });
      expect((board.value.payload as { summary: string }).summary).toBe("四格分镜");
    }

    const script = await validate("script", { summary: "第一幕剧本", content: "场景一：……" });
    expect(script.ok).toBe(true);

    const image = await validate("media", { summary: "封面图", uri: "file:///tmp/cover.png", mediaType: "image", mimeType: "image/png" });
    expect(image.ok).toBe(true);
    if (image.ok) expect(image.value.validation).toMatchObject({ hasUri: true, mediaType: "image" });

    const meta = await validate("media", { summary: "生成参数存档", metadata: { seed: 42 } });
    expect(meta.ok).toBe(true);
  });

  it("media 的 mediaType 枚举非法时拒绝", async () => {
    const bad = await validate("media", { summary: "图", uri: "x", mediaType: "hologram" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.explanation.what).toContain("mediaType");
  });

  it("content 超过 200k 字符、frames 超过 500 个时拒绝并说明上限（M7）", async () => {
    const huge = await validate("media", { summary: "超大产物", content: "x".repeat(200_001) });
    expect(huge.ok).toBe(false);
    if (!huge.ok) expect(huge.explanation.what).toContain("过长");
    const atLimit = await validate("media", { summary: "临界产物", content: "x".repeat(200_000) });
    expect(atLimit.ok).toBe(true);

    const manyFrames = await validate("storyboard", {
      summary: "超镜头产物",
      frames: Array.from({ length: 501 }, (_, i) => ({ shot: i + 1 })),
    });
    expect(manyFrames.ok).toBe(false);
    if (!manyFrames.ok) expect(manyFrames.explanation.what).toContain("镜头");
    const frameLimit = await validate("storyboard", {
      summary: "临界镜头",
      frames: Array.from({ length: 500 }, (_, i) => ({ shot: i + 1 })),
    });
    expect(frameLimit.ok).toBe(true);
  });

  it("并行分支上的审校不在正文下游，不阻塞主干正文的自动批准（M4）", async () => {
    const { storage, bookRoot } = await setup();
    const { saveWorkflowRecipeToLedger } = await import("./workflow-ledger.js");
    // 正文 draft 与平行审校 parallel-audit 同时从起点出发：审校根本不是正文的下游。
    // nodes 数组顺序故意把审校放在正文之后，使其拓扑序号更大——按旧「序号比较」会被误判成下游。
    const [parallel] = validateWorkflowRecipes([{
      schemaVersion: 2,
      id: "parallel-review-flow",
      name: "并行审校流程",
      commandId: "/novel:parallel-review",
      description: "",
      status: "published",
      revision: 1,
      nodes: [
        { id: "start", type: "start", label: "开始" },
        { id: "draft", type: "step", label: "写正文", kind: "writer-generate", enabled: true },
        { id: "parallel-audit", type: "step", label: "平行审校", kind: "audit", enabled: true },
        { id: "join", type: "join", label: "汇合" },
        { id: "end", type: "end", label: "完成" },
      ] as never,
      edges: [
        { id: "e1", source: "start", target: "draft", kind: "next" },
        { id: "e2", source: "start", target: "parallel-audit", kind: "next" },
        { id: "e3", source: "draft", target: "join", kind: "next" },
        { id: "e4", source: "parallel-audit", target: "join", kind: "next" },
        { id: "e5", source: "join", target: "end", kind: "next" },
      ],
      resultStrategy: "formal-chapter",
      maxRetries: 1,
    } as never]);
    await saveWorkflowRecipeToLedger(bookRoot, parallel!, { expectedRevision: 0 });

    const run = ok(await startWorkflowRun({ storage, bookId: "book-1", bookRoot, recipeId: "parallel-review-flow", chapterNumber: 7, narratorId: "narrator-1" }));
    // 两道工序并行进行中：正文必须指明 stepId 提交。
    expect(run.state.steps.filter((s) => s.status === "running").map((s) => s.stepId).sort()).toEqual(["draft", "parallel-audit"]);
    const draft = run.state.steps.find((s) => s.stepId === "draft")!;
    const audit = run.state.steps.find((s) => s.stepId === "parallel-audit")!;
    // 前置条件：审校的拓扑序号确实比正文大（否则这个测试证伪不了旧逻辑）。
    expect(audit.ordinal).toBeGreaterThan(draft.ordinal);

    const next = ok(submitWorkflowStepOutput({
      storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "prose", stepId: "draft",
      payload: { title: "突围", content: "萧炎一路杀出后山。" },
    }));
    expect(next.state.steps.find((s) => s.stepId === "draft")!.status).toBe("done");
    // 关键断言：平行分支的审校没有卡住正文候选——提交即批准。
    const detail = getWorkflowRunDetail(storage, run.id)!;
    const prose = detail.candidates.find((c) => c.kind === "prose")!;
    expect(prose.decision).toBe("approved");
    expect(getApprovedProse(storage, next)).toEqual({ title: "突围", content: "萧炎一路杀出后山。" });
  });

  it("storyboard / script 候选经提交通道入库且按预期类型校验", async () => {
    const { storage, bookRoot } = await setup();
    // 构造一个多模态工作流：执行器产物走与模型提交完全相同的通道。
    const { saveWorkflowRecipeToLedger } = await import("./workflow-ledger.js");
    await saveWorkflowRecipeToLedger(bookRoot, {
      schemaVersion: 2,
      id: "media-flow",
      name: "多模态流程",
      commandId: "/novel:media",
      description: "",
      status: "published",
      revision: 1,
      nodes: [
        { id: "start", type: "start", label: "开始" },
        { id: "gen", type: "runner", label: "生成分镜", runnerKind: "multimodal", outputPorts: [{ id: "board", mediaType: "storyboard" }] },
        { id: "end", type: "end", label: "完成" },
      ],
      edges: [
        { id: "e1", source: "start", target: "gen", kind: "next" },
        { id: "e2", source: "gen", target: "end", kind: "next" },
      ],
      resultStrategy: "formal-chapter",
      maxRetries: 1,
    }, { expectedRevision: 0 });

    let run = ok(await startWorkflowRun({ storage, bookId: "book-1", bookRoot, recipeId: "media-flow", chapterNumber: 7, narratorId: "narrator-1" }));
    expect(run.state.steps[0]!.executorKind).toBe("server-runner");
    expect(run.state.steps[0]!.expectedOutput).toBe("storyboard");

    // 交错类别：kind-mismatch 指明要交什么。
    const wrong = submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "prose", payload: { content: "x" } });
    expect(!wrong.ok && wrong.code).toBe("kind-mismatch");

    // 无载体的分镜被拒。
    const empty = submitWorkflowStepOutput({ storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "storyboard", payload: { summary: "只有说明" } });
    expect(empty.ok).toBe(false);

    run = ok(submitWorkflowStepOutput({
      storage, narratorId: "narrator-1", runRevision: run.state.revision, kind: "storyboard",
      payload: { summary: "分镜已生成", frames: [{ shot: 1, description: "开场" }], mediaType: "storyboard" },
    }));
    expect(run.state.status).toBe("done");
    const detail = getWorkflowRunDetail(storage, run.id)!;
    const candidate = detail.candidates.find((c) => c.kind === "storyboard")!;
    expect(candidate.decision).toBe("approved");
    expect(candidate.validation).toMatchObject({ frameCount: 1 });
  });
});
