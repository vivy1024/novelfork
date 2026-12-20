/**
 * 节奏档案路由：
 * - GET /api/books/:bookId/pacing-profile   每项值 + 来源层级（作者 / 写作法 / 默认）+ 出处 + 章数换算
 * - PUT /api/books/:bookId/pacing-preset    选择命名档位或用 { preset: "custom" } 恢复手调设置
 * - PUT /api/books/:bookId/pacing-overrides 作者覆写：{ overrides: { [ruleId]: number | null } }，null = 恢复默认（旧接口，界面已不再调用）
 *
 * 书根只走服务端可信解析（resolveBookRoot / ctx.state.bookDir），bookId 先过 isSafeBookId。
 * 挂载在产品 Runtime 的 book 路由守卫之下，与世界地图等路由同一层鉴权。
 */
import { Hono } from "hono";
import { getStorageDatabase, isSafeBookId, type StorageDatabase } from "@vivy1024/novelfork-core";

import { BookConfigUnreadableError, updateBookConfig } from "../engine/book-config/book-config-lock.js";
import { pacingProfileToPayload } from "../engine/pacing-profile/payload.js";
import { PACING_PRESETS, PACING_PRESET_IDS, isPacingPresetSelection } from "../engine/pacing-profile/presets.js";
import { normalizeLegacyPacingConfig, restoreInactivePacingCustom } from "../engine/pacing-profile/profile.js";
import { loadPacingProfile } from "../engine/pacing-profile/resolve.js";
import { savePacingPreset } from "../engine/pacing-profile/save.js";
import { PACING_RULES, isPacingRuleId } from "../engine/pacing-profile/rules.js";
import type { RouterContext } from "./context.js";

export interface CreatePacingProfileRouterOptions {
  readonly storage?: StorageDatabase;
  /** 服务端可信的书根解析；缺省回退 ctx.state.bookDir。 */
  readonly resolveBookRoot?: (bookId: string) => string;
}

type OverrideCheck =
  | { readonly ok: true; readonly set: Record<string, number>; readonly clear: readonly string[] }
  | { readonly ok: false; readonly explanation: string };

/** 校验覆写：只收已登记 id；数值须在规则范围内；null 表示恢复默认。 */
export function checkPacingOverrides(raw: unknown): OverrideCheck {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, explanation: "请求体要写成 { overrides: { 规则 id: 数值或 null } }。" };
  }
  const set: Record<string, number> = {};
  const clear: string[] = [];
  const problems: string[] = [];
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isPacingRuleId(id)) {
      problems.push(`「${id}」不是已登记的节奏规则`);
      continue;
    }
    if (value === null) {
      clear.push(id);
      continue;
    }
    const rule = PACING_RULES[id];
    if (typeof value !== "number" || !Number.isFinite(value) || value < rule.min || value > rule.max) {
      problems.push(`「${rule.label}」要在 ${rule.min}～${rule.max} 之间`);
      continue;
    }
    set[id] = value;
  }
  if (problems.length > 0) return { ok: false, explanation: `${problems.join("；")}。本次没有写入。` };
  return { ok: true, set, clear };
}

/** 拦截统一带 explanation（发生了什么 + 怎么办），前端直接展示，不按 code 自造文案。 */
function failure(code: string, explanation: string) {
  return { code, summary: explanation, explanation };
}

export function createPacingProfileRouter(ctx: RouterContext, options: CreatePacingProfileRouterOptions = {}): Hono {
  const app = new Hono();
  const bookRootOf = (bookId: string) => options.resolveBookRoot?.(bookId) ?? ctx.state.bookDir(bookId);
  const storageOf = () => {
    try {
      return options.storage ?? getStorageDatabase();
    } catch {
      return undefined;
    }
  };

  const load = (bookId: string) => {
    const storage = storageOf();
    return loadPacingProfile({ bookId, bookRoot: bookRootOf(bookId), ...(storage ? { storage } : {}) });
  };

  app.get("/api/books/:bookId/pacing-profile", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json({ error: "invalid-book-id", summary: "书籍 ID 不合法。" }, 400);
    return c.json(pacingProfileToPayload(await load(bookId)));
  });

  app.put("/api/books/:bookId/pacing-preset", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(failure("invalid-book-id", "书籍 ID 不合法，本书节奏没有保存。请从书架重新打开这本书。"), 400);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(failure("invalid-json", "请求体不是合法 JSON，本书节奏没有保存。"), 400);
    }
    const preset = body && typeof body === "object" ? (body as Record<string, unknown>).preset : undefined;
    if (!isPacingPresetSelection(preset)) {
      const names = PACING_PRESET_IDS.map((id) => `「${PACING_PRESETS[id].label}」`).join("、");
      return c.json(failure("invalid-pacing-preset", `本书节奏可选 ${names}，或在有保留设置时恢复「自定义」。本次没有保存。`), 400);
    }
    const saved = await savePacingPreset(bookRootOf(bookId), preset);
    if (!saved.ok) return c.json(failure(saved.code, saved.explanation), saved.code === "book-not-found" ? 404 : 422);
    return c.json(pacingProfileToPayload(await load(bookId)));
  });

  app.put("/api/books/:bookId/pacing-overrides", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(failure("invalid-book-id", "书籍 ID 不合法，节奏档案没有保存。请从书架重新打开这本书。"), 400);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(failure("invalid-json", "请求体不是合法 JSON，节奏档案没有保存。"), 400);
    }
    const checked = checkPacingOverrides(body && typeof body === "object" ? (body as Record<string, unknown>).overrides : undefined);
    if (!checked.ok) return c.json(failure("invalid-pacing-overrides", checked.explanation), 400);
    const touched = new Set<string>([...Object.keys(checked.set), ...checked.clear]);
    try {
      const written = await updateBookConfig(bookRootOf(bookId), (raw) => {
        if (!raw) return null;
        // 启动后才导入的书可能还带旧伏笔阈值字段：先按同一规则折进 pacingOverrides，再套用本次修改。
        const current = normalizeLegacyPacingConfig(raw);
        // 显式编辑自定义时先还原原值再应用修改，避免产生一份活跃覆写和另一份停用覆写。
        const config = touched.size > 0 ? (restoreInactivePacingCustom(current) ?? current) : current;
        const previous = config.pacingOverrides && typeof config.pacingOverrides === "object" && !Array.isArray(config.pacingOverrides)
          ? config.pacingOverrides as Record<string, unknown>
          : {};
        const next: Record<string, unknown> = { ...previous, ...checked.set };
        for (const id of checked.clear) delete next[id];
        const { pacingOverrides: _old, ...rest } = config;
        return {
          ...rest,
          ...(Object.keys(next).length > 0 ? { pacingOverrides: next } : {}),
          updatedAt: new Date().toISOString(),
        };
      });
      if (!written) return c.json(failure("book-not-found", "找不到这本书的 book.json，节奏档案没有保存。"), 404);
    } catch (error) {
      if (error instanceof BookConfigUnreadableError) {
        return c.json(failure(error.code, error.message), 422);
      }
      throw error;
    }
    return c.json(pacingProfileToPayload(await load(bookId)));
  });

  return app;
}
