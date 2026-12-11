import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_NARRATIVE_MEMORY_CONFIG,
  hasAdjustableConfigKeys,
  loadNarrativeMemoryConfig,
  parseNarrativeMemoryConfigPatch,
  rollbackNarrativeMemoryConfig,
  saveNarrativeMemoryConfig,
  updateNarrativeMemoryConfigWithHistory,
} from "./config.js";

const tempDirs: string[] = [];

async function tempBook(bookId: string, extra: Record<string, unknown> = {}): Promise<string> {
  const dir = join(tmpdir(), `novelfork-nm-config-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  await writeFile(
    join(dir, "book.json"),
    `${JSON.stringify({ id: bookId, title: "t", ...extra }, null, 2)}\n`,
    "utf8",
  );
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("narrative memory config（零参数化：只剩两个功能开关）", () => {
  it("returns product defaults when narrativeMemory is absent", async () => {
    const root = await tempBook("book-1");
    const config = await loadNarrativeMemoryConfig("book-1", root);
    expect(config).toEqual(DEFAULT_NARRATIVE_MEMORY_CONFIG);
    expect(config.retrieval.waveEnabled).toBe(false);
    expect(config.characterKernel.enabled).toBe(false);
    // 已删除的旋钮不复存在：配置里没有任何数值参数。
    expect(config.retrieval).not.toHaveProperty("maxTokens");
    expect(config.retrieval).not.toHaveProperty("semanticEnabled");
    expect(config.retrieval).not.toHaveProperty("dormantHookChapters");
    expect(config).not.toHaveProperty("settlement");
    expect(config).not.toHaveProperty("ledger");
    expect(config.characterKernel).not.toHaveProperty("promptTemplate");
    expect(config.characterKernel).not.toHaveProperty("fields");
    expect(config.characterKernel).not.toHaveProperty("injectBudgetRatio");
  });

  it("旧书残留的全部已删字段（settlement/ledger/maxTokens/semanticEnabled/dormantHook*/内核参数）读取时静默忽略", async () => {
    const root = await tempBook("book-1", {
      narrativeMemory: {
        settlement: { enabled: false, minConfidence: 0.9, autoApplyMediumRisk: false, useLlmExtraction: false, autoChapterSummary: false },
        ledger: { closeSupersededFacts: false, currentViewLimit: 120 },
        retrieval: {
          maxTokens: 18000,
          waveEnabled: true,
          semanticEnabled: true,
          dormantHookChapters: 25,
          dormantHookLimit: 3,
          channels: { facts: false },
          writeProfile: { coreCharacters: 4 },
          proseEvidence: { maxPassages: 5 },
        },
        characterKernel: {
          enabled: true,
          promptTemplate: "x",
          injectBudgetRatio: 0.2,
          stateSummaryMaxChars: 500,
          triggerEventTypes: ["a"],
          fields: [{ key: "k", label: "l" }],
        },
      },
    });
    const loaded = await loadNarrativeMemoryConfig("book-1", root);
    // 两个开关保留原值，其余字段全部被剥离。
    expect(loaded.retrieval.waveEnabled).toBe(true);
    expect(loaded.characterKernel.enabled).toBe(true);
    expect(loaded).not.toHaveProperty("settlement");
    expect(loaded).not.toHaveProperty("ledger");
    expect(loaded.retrieval).not.toHaveProperty("maxTokens");
    expect(loaded.characterKernel).not.toHaveProperty("promptTemplate");

    // 读取路径零写入：book.json 原样不动。
    const rawBefore = await readFile(join(root, "book.json"), "utf8");
    expect(rawBefore).toContain("maxTokens");
  });

  it("保存 patch 时写回只含新结构：旧残留字段被清掉，两个开关合并", async () => {
    const root = await tempBook("book-1", {
      narrativeMemory: { settlement: { minConfidence: 0.9 }, retrieval: { maxTokens: 5000, waveEnabled: false } },
    });
    const saved = await saveNarrativeMemoryConfig("book-1", root, {
      retrieval: { waveEnabled: true },
      characterKernel: { enabled: true },
    });
    expect(saved.retrieval.waveEnabled).toBe(true);
    expect(saved.characterKernel.enabled).toBe(true);

    const raw = JSON.parse(await readFile(join(root, "book.json"), "utf8")) as {
      narrativeMemory?: Record<string, unknown>;
    };
    expect(raw.narrativeMemory).not.toHaveProperty("settlement");
    expect((raw.narrativeMemory?.retrieval as Record<string, unknown>)).not.toHaveProperty("maxTokens");
    expect((raw.narrativeMemory?.retrieval as Record<string, unknown>).waveEnabled).toBe(true);
  });

  it.each([true, false])("旧书显式高风险待确认 = %s，在读取、保存其他设置和回滚时保留", async (highRiskAlwaysPending) => {
    const root = await tempBook("book-1", {
      narrativeMemory: { settlement: { highRiskAlwaysPending, minConfidence: 0.9 } },
      narrativeMemoryConfigHistory: [{
        id: "legacy-revision", at: "2026-06-22T00:00:00.000Z", actor: "author", reason: "旧版结算选项",
        before: { settlement: { highRiskAlwaysPending: !highRiskAlwaysPending } },
        after: { settlement: { highRiskAlwaysPending } },
      }],
    });
    const path = join(root, "book.json");
    const original = await readFile(path, "utf8");
    const loaded = await loadNarrativeMemoryConfig("book-1", root);
    expect(loaded).toHaveProperty("settlement", { highRiskAlwaysPending });
    expect(await readFile(path, "utf8")).toBe(original);

    await saveNarrativeMemoryConfig("book-1", root, { retrieval: { waveEnabled: true } });
    await updateNarrativeMemoryConfigWithHistory("book-1", root, { characterKernel: { enabled: true } }, { reason: "测试记录" });
    expect(JSON.parse(await readFile(path, "utf8")).narrativeMemory).toMatchObject({
      settlement: { highRiskAlwaysPending }, retrieval: { waveEnabled: true }, characterKernel: { enabled: true },
    });
    await rollbackNarrativeMemoryConfig("book-1", root, { revisionId: "legacy-revision" });
    await rollbackNarrativeMemoryConfig("book-1", root, { resetToDefault: true });
    expect(await loadNarrativeMemoryConfig("book-1", root)).toEqual({
      ...DEFAULT_NARRATIVE_MEMORY_CONFIG, settlement: { highRiskAlwaysPending },
    });
  });

  it("忽略旧结算设置中的非布尔值，不影响其他设置", async () => {
    const root = await tempBook("book-1", {
      narrativeMemory: { settlement: { highRiskAlwaysPending: "true" }, retrieval: { waveEnabled: true } },
    });
    const loaded = await loadNarrativeMemoryConfig("book-1", root);
    expect(loaded).not.toHaveProperty("settlement");
    expect(loaded.retrieval.waveEnabled).toBe(true);
  });

  it("parse patch：两个开关正常解析，已删字段静默剥离，类型错误仍报错", () => {
    const patch = parseNarrativeMemoryConfigPatch({
      retrieval: { waveEnabled: true, maxTokens: 32000, semanticEnabled: true },
      settlement: { enabled: false },
    });
    expect(patch.retrieval?.waveEnabled).toBe(true);
    expect(patch.retrieval).not.toHaveProperty("maxTokens");
    expect(patch).not.toHaveProperty("settlement");
    expect(hasAdjustableConfigKeys(patch)).toBe(true);

    // 只剩已删字段的 patch：剥离后无可调键（调用方据此拒绝并提示）。
    const stripped = parseNarrativeMemoryConfigPatch({ retrieval: { maxTokens: 32000 } });
    expect(hasAdjustableConfigKeys(stripped)).toBe(false);

    // 类型错误不静默。
    expect(() => parseNarrativeMemoryConfigPatch({ retrieval: { waveEnabled: "yes" } })).toThrow();
    expect(() => parseNarrativeMemoryConfigPatch(null)).toThrow();
  });
});
