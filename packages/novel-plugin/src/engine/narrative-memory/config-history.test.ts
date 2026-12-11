// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStorageDatabase } from "@vivy1024/novelfork-core/storage";

import {
  DEFAULT_NARRATIVE_MEMORY_CONFIG,
  MAX_NARRATIVE_MEMORY_CONFIG_HISTORY,
  listNarrativeMemoryConfigHistory,
  loadNarrativeMemoryConfig,
  updateNarrativeMemoryConfigWithHistory,
} from "./config.js";
import { handleMemoryEvents } from "../../handlers/lore-memory-boundary-handlers.js";

const tempDirs: string[] = [];

function createTempBook(): { bookId: string; bookRoot: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "nf-nm-cfg-"));
  tempDirs.push(dir);
  const bookId = "book-cfg-test";
  writeFileSync(join(dir, "book.json"), JSON.stringify({ id: bookId, title: "测试书" }, null, 2), "utf8");
  return { bookId, bookRoot: dir, dbPath: join(dir, "test.db") };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("叙事记忆配置 AI 自调、留痕与回滚（零参数化：只翻两个开关）", () => {
  it("config_read 返回当前值、默认值与两项开关说明", async () => {
    const { bookId, bookRoot, dbPath } = createTempBook();
    const storage = createStorageDatabase({ databasePath: dbPath });
    try {
      const res = await handleMemoryEvents({ bookId, bookRoot, action: "config_read" }, storage);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.data.current).toEqual(DEFAULT_NARRATIVE_MEMORY_CONFIG);
      expect(res.data.defaults).toEqual(DEFAULT_NARRATIVE_MEMORY_CONFIG);
      const descriptions = res.data.descriptions as Record<string, string>;
      expect(descriptions["retrieval.waveEnabled"]).toContain("波动召回");
      expect(descriptions["characterKernel.enabled"]).toContain("角色内核");
      // 已删除的参数不再有说明。
      expect(descriptions["retrieval.maxTokens"]).toBeUndefined();
      expect(descriptions["retrieval.semanticEnabled"]).toBeUndefined();
    } finally {
      storage.close();
    }
  });

  it("config_update 强制要求 reason；只剩已删字段的 patch 如实拒绝并指向两个开关", async () => {
    const { bookId, bookRoot, dbPath } = createTempBook();
    const storage = createStorageDatabase({ databasePath: dbPath });
    try {
      const noReason = await handleMemoryEvents(
        { bookId, bookRoot, action: "config_update", patch: { retrieval: { waveEnabled: true } } },
        storage,
      );
      expect(noReason.ok).toBe(false);
      if (!noReason.ok) expect(noReason.summary).toContain("reason");

      const deadKnob = await handleMemoryEvents(
        {
          bookId,
          bookRoot,
          action: "config_update",
          patch: { retrieval: { maxTokens: 40000 } },
          reason: "模型还在调已删的预算旋钮",
        },
        storage,
      );
      expect(deadKnob.ok).toBe(false);
      if (!deadKnob.ok) {
        expect(deadKnob.error).toBe("invalid-config");
        expect(deadKnob.summary).toContain("waveEnabled");
        expect(deadKnob.summary).toContain("内置固定行为");
      }
      // 未产生任何落盘改动。
      const unchanged = await loadNarrativeMemoryConfig(bookId, bookRoot);
      expect(unchanged).toEqual(DEFAULT_NARRATIVE_MEMORY_CONFIG);
    } finally {
      storage.close();
    }
  });

  it("config_update 翻开关落盘并留痕，config_rollback 可回退到指定记录之前或一键恢复默认", async () => {
    const { bookId, bookRoot, dbPath } = createTempBook();
    const storage = createStorageDatabase({ databasePath: dbPath });
    try {
      const upd1 = await handleMemoryEvents(
        {
          bookId,
          bookRoot,
          action: "config_update",
          patch: { retrieval: { waveEnabled: true } },
          reason: "长篇多卷作品，开启波动召回",
        },
        storage,
      );
      expect(upd1.ok).toBe(true);
      if (!upd1.ok) return;
      const rev1 = upd1.data.revision as { id: string; before: { retrieval: { waveEnabled: boolean } }; after: { retrieval: { waveEnabled: boolean } } };
      expect(rev1.before.retrieval.waveEnabled).toBe(false);
      expect(rev1.after.retrieval.waveEnabled).toBe(true);

      const upd2 = await handleMemoryEvents(
        {
          bookId,
          bookRoot,
          action: "config_update",
          patch: { characterKernel: { enabled: true } },
          reason: "人物众多的群像书，开启角色内核防写崩",
        },
        storage,
      );
      expect(upd2.ok).toBe(true);
      if (!upd2.ok) return;
      const rev2 = upd2.data.revision as { id: string };

      const hist = await handleMemoryEvents({ bookId, bookRoot, action: "config_history", limit: 10 }, storage);
      expect(hist.ok).toBe(true);
      if (hist.ok) {
        expect((hist.data.history as unknown[]).length).toBe(2);
      }

      // 回滚到 rev2 之前：内核回到关，波动召回保持开。
      const rb = await handleMemoryEvents(
        { bookId, bookRoot, action: "config_rollback", revisionId: rev2.id, reason: "内核太耗模型预算，退回" },
        storage,
      );
      expect(rb.ok).toBe(true);
      const afterRb = await loadNarrativeMemoryConfig(bookId, bookRoot);
      expect(afterRb.characterKernel.enabled).toBe(false);
      expect(afterRb.retrieval.waveEnabled).toBe(true);

      // 一键恢复默认。
      const reset = await handleMemoryEvents(
        { bookId, bookRoot, action: "config_rollback", resetToDefault: true },
        storage,
      );
      expect(reset.ok).toBe(true);
      const afterReset = await loadNarrativeMemoryConfig(bookId, bookRoot);
      expect(afterReset).toEqual(DEFAULT_NARRATIVE_MEMORY_CONFIG);
    } finally {
      storage.close();
    }
  });

  it("旧结构的历史记录可读：已删字段被剥离，回滚只作用于两个开关", async () => {
    const { bookId, bookRoot } = createTempBook();
    // 手工塞一条旧版历史：before/after 含 maxTokens 等已删字段。
    const legacyRevision = {
      id: "cfgrev-legacy",
      at: new Date().toISOString(),
      actor: "assistant",
      reason: "旧版调预算",
      before: { retrieval: { maxTokens: 24000, waveEnabled: false }, settlement: { enabled: true } },
      after: { retrieval: { maxTokens: 40000, waveEnabled: true }, settlement: { enabled: true } },
    };
    const { writeFileSync: write } = await import("node:fs");
    write(join(bookRoot, "book.json"), JSON.stringify({
      id: bookId,
      title: "测试书",
      narrativeMemoryConfigHistory: [legacyRevision],
    }, null, 2), "utf8");

    const history = await listNarrativeMemoryConfigHistory(bookId, bookRoot, 10);
    expect(history.length).toBe(1);
    expect(history[0]?.reason).toBe("旧版调预算");
    // 展示时旧字段被剥离，只剩两个开关的结构。
    expect(history[0]?.before.retrieval).not.toHaveProperty("maxTokens");
    expect(history[0]?.after.retrieval.waveEnabled).toBe(true);

    // 回滚到该记录之前：before 里的 maxTokens 不会复活，waveEnabled 回到 false。
    const { rollbackNarrativeMemoryConfig } = await import("./config.js");
    const rolled = await rollbackNarrativeMemoryConfig(bookId, bookRoot, { revisionId: "cfgrev-legacy" });
    expect(rolled.config.retrieval.waveEnabled).toBe(false);
    expect(rolled.config.retrieval).not.toHaveProperty("maxTokens");
  });

  it("改动历史条数受 50 条上限约束", async () => {
    const { bookId, bookRoot } = createTempBook();
    for (let i = 0; i < MAX_NARRATIVE_MEMORY_CONFIG_HISTORY + 5; i++) {
      await updateNarrativeMemoryConfigWithHistory(
        bookId,
        bookRoot,
        { retrieval: { waveEnabled: i % 2 === 0 } },
        { reason: `第 ${i + 1} 次调整` },
      );
    }
    const history = await listNarrativeMemoryConfigHistory(bookId, bookRoot, 100);
    expect(history.length).toBe(MAX_NARRATIVE_MEMORY_CONFIG_HISTORY);
    expect(history[0]?.reason).toBe(`第 ${MAX_NARRATIVE_MEMORY_CONFIG_HISTORY + 5} 次调整`);
  });
});
