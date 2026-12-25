import { Hono } from "hono";

import {
  checkWorkflowGraph,
  copySubagentInLedger,
  copyWorkflowRecipeInLedger,
  createCustomSubagent,
  deleteCustomSubagent,
  deleteSubagentLedger,
  deleteWorkflowRecipe,
  getSubagentView,
  getWorkflowRecipeView,
  labelSubagentVersion,
  labelWorkflowRecipeVersion,
  listSubagentViews,
  listWorkflowRecipeViews,
  NOVEL_SUBAGENT_ROSTER,
  readBookDefaultWorkflow,
  readCustomSubagents,
  rollbackSubagentLedger,
  rollbackWorkflowRecipeLedger,
  saveSubagentToLedger,
  saveWorkflowRecipeToLedger,
  saveWorkflowRecipes,
  setBookDefaultWorkflow,
  setSubagentHead,
  setWorkflowRecipeHead,
  WorkflowStoreError,
  type NovelWorkflowRecipe,
  type SubagentLedgerView,
  type WorkflowRecipeLedgerView,
} from "../engine/index.js";
import { BookConfigUnreadableError } from "../engine/book-config/book-config-lock.js";
import {
  exportWorkflowRecipePackage,
  importWorkflowRecipePackage,
  type WorkflowImportConflictStrategy,
} from "../engine/workflows/workflow-export.js";
import type { RouterContext } from "./context.js";
import { checkSelectionIds } from "../engine/canvas-collab/limits.js";
import {
  acceptWorkflowProposal,
  discardWorkflowProposal,
  readWorkflowProposal,
  summarizeWorkflowProposal,
  toWorkflowExplanation,
  workflowCanvasSelections,
  workflowCollabState,
  workflowProposalPath,
  workflowSelectionKey,
  proposeWorkflowEdit,
} from "../engine/workflows/workflow-proposal.js";
import { checkUserBaseRevision } from "../engine/canvas-collab/revision.js";
import {
  drawioXmlToWorkflowConversion,
  workflowRecipeToDrawioXml,
} from "../engine/workflows/workflow-drawio-codec.js";

export interface CreateWorkflowsRouterOptions {
  readonly resolveBookRoot?: (bookId: string) => string;
}

function sanitizeBookId(bookId: string | undefined): string {
  const trimmed = bookId?.trim() ?? "";
  if (!trimmed || trimmed === "." || trimmed === "..") {
    throw new WorkflowStoreError("Invalid bookId", "INVALID_BOOK_ID", 400);
  }
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
    throw new WorkflowStoreError("Invalid bookId path traversal", "INVALID_BOOK_ID", 400);
  }
  return trimmed;
}

/** 每个方案的结构问题：画布据此逐个标红，发布按钮据此禁用。 */
function issuesByRecipe(recipes: readonly NovelWorkflowRecipe[]) {
  return Object.fromEntries(recipes.map((recipe) => [recipe.id, checkWorkflowGraph(recipe)]));
}

function ledgersById<T extends { readonly id: string }>(views: readonly T[]) {
  return Object.fromEntries(views.map((view) => [view.id, view]));
}

function storeErrorBody(error: WorkflowStoreError) {
  return { error: error.message, code: error.code, ...(error.explanation ? { explanation: error.explanation } : {}) };
}

function parseOptionalInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isInteger(parsed)) return parsed;
  }
  return undefined;
}

export function createWorkflowsRouter(
  ctx: RouterContext,
  options: CreateWorkflowsRouterOptions = {},
): Hono {
  const app = new Hono();
  const resolveBookRoot =
    options.resolveBookRoot ?? ((bookId: string) => ctx.state.bookDir(bookId));

  // ─── 工作流方案（版本账本） ──────────────────────────────────────────────────

  app.get("/api/books/:bookId/workflow-recipes", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const views: WorkflowRecipeLedgerView[] = await listWorkflowRecipeViews(bookRoot);
      const recipes = views.map((view) => view.current);
      return c.json({
        bookId,
        recipes,
        ledgers: ledgersById(views),
        issues: issuesByRecipe(recipes),
      });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message, code: "READ_WORKFLOW_FAILED" }, 500);
    }
  });

  app.put("/api/books/:bookId/workflow-recipes", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);

      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON body", code: "INVALID_JSON" }, 400);
      }

      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return c.json({ error: "Request body must be an object", code: "INVALID_BODY" }, 400);
      }

      const rawRecipes = (body as { recipes?: unknown }).recipes;
      if (!Array.isArray(rawRecipes)) {
        return c.json({ error: "recipes must be an array", code: "INVALID_RECIPES" }, 400);
      }
      if (rawRecipes.length === 0) {
        return c.json({ error: "recipes must not be empty", code: "EMPTY_RECIPES" }, 400);
      }

      const saved = await saveWorkflowRecipes(bookRoot, rawRecipes);
      return c.json({
        ok: true,
        bookId,
        recipes: saved,
      });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message, code: "SAVE_WORKFLOW_FAILED" }, 500);
    }
  });

  // 导出单个方案为自描述 JSON 包（拷到别的书或机器导入）
  app.get("/api/books/:bookId/workflow-recipes/:recipeId/export", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const pkg = await exportWorkflowRecipePackage(bookRoot, c.req.param("recipeId"));
      return c.json(pkg);
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error), code: "EXPORT_WORKFLOW_FAILED" }, 500);
    }
  });

  // 导出工作流方案为 draw.io mxfile XML（携带无损元数据与布局坐标）
  app.get("/api/books/:bookId/workflow-recipes/:recipeId/drawio", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const recipeId = c.req.param("recipeId");
      const rev = parseOptionalInt(c.req.query("rev"));
      const found = await getWorkflowRecipeView(bookRoot, recipeId, rev);
      if (!found) {
        return c.json({
          error: "Workflow recipe not found",
          code: "recipe-not-found",
          explanation: {
            what: `找不到工作流方案「${recipeId}」`,
            why: "方案可能已被删除，或编号有误",
            action: "刷新工作流面板后重试",
          },
        }, 404);
      }
      const encoded = workflowRecipeToDrawioXml(found.body);
      if (!encoded.ok) {
        return c.json({ error: encoded.explanation.what, code: encoded.code, explanation: encoded.explanation }, 400);
      }
      if (c.req.query("format") === "xml") {
        return c.body(encoded.xml, 200, {
          "Content-Type": "application/xml; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
        });
      }
      return c.json({
        ok: true,
        bookId,
        recipeId,
        revision: found.view.ledgerRevision,
        head: found.view.head,
        rev: found.rev,
        name: found.body.name,
        status: found.body.status,
        xml: encoded.xml,
        cellCount: encoded.cellCount,
        byteLength: encoded.byteLength,
      });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error), code: "EXPORT_DRAWIO_FAILED" }, 500);
    }
  });

  // 将 draw.io XML 转回工作流方案（preview / apply / propose）
  app.post("/api/books/:bookId/workflow-recipes/:recipeId/drawio", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const recipeId = c.req.param("recipeId");
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body.xml !== "string") {
        return c.json({
          error: "xml is required",
          code: "INVALID_DRAWIO_INPUT",
          explanation: {
            what: "缺少 draw.io XML 内容",
            why: "没有图数据就无法解析工作流改动",
            action: "从 draw.io 编辑器导出或同步后重试",
          },
        }, 400);
      }
      const modeRaw = typeof body.mode === "string" ? body.mode : "apply";
      if (modeRaw !== "preview" && modeRaw !== "apply" && modeRaw !== "propose") {
        return c.json({
          error: "mode must be preview | apply | propose",
          code: "INVALID_MODE",
          explanation: {
            what: `不支持的转换模式「${modeRaw}」`,
            why: "draw.io 转回仅支持 preview、apply、propose 三种模式",
            action: "改用受支持的模式后重试",
          },
        }, 400);
      }
      const found = await getWorkflowRecipeView(bookRoot, recipeId);
      if (!found) {
        return c.json({
          error: "Workflow recipe not found",
          code: "recipe-not-found",
          explanation: {
            what: `找不到工作流方案「${recipeId}」`,
            why: "方案可能已被删除，或编号有误",
            action: "刷新工作流面板后重试",
          },
        }, 404);
      }

      const converted = drawioXmlToWorkflowConversion(body.xml, { baseRecipe: found.view.current });
      if (!converted.ok) {
        return c.json({ error: converted.explanation.what, code: converted.code, explanation: converted.explanation }, 400);
      }
      if (converted.sourceRecipeId && converted.sourceRecipeId !== recipeId) {
        return c.json({
          error: `draw.io XML belongs to "${converted.sourceRecipeId}" instead of "${recipeId}"`,
          code: "drawio-recipe-mismatch",
          explanation: {
            what: `这份 draw.io 内容属于方案「${converted.sourceRecipeId}」，与当前打开的「${recipeId}」不一致`,
            why: "跨方案粘贴会把当前方案的名称、指令和节点整张覆盖掉",
            action: "请切到对应的工作流方案后再转回，或使用方案包导入功能新建方案",
          },
        }, 400);
      }
      if (converted.opsError) {
        return c.json({ error: converted.opsError.what, code: "ops-rejected", explanation: converted.opsError }, 400);
      }
      if (converted.unresolvedOmittedFields.length > 0) {
        const fieldsPreview = converted.unresolvedOmittedFields.slice(0, 6).join("、");
        const suffix = converted.unresolvedOmittedFields.length > 6
          ? ` 等 ${converted.unresolvedOmittedFields.length} 项`
          : "";
        return c.json({
          error: `Unresolved omitted fields: ${converted.unresolvedOmittedFields.join(", ")}`,
          code: "drawio-unresolved-omitted",
          unresolvedOmittedFields: converted.unresolvedOmittedFields,
          explanation: {
            what: `这份 draw.io 内容有无法回填的省略字段：${fieldsPreview}${suffix}`,
            why: "部分超长配置在导出时被标记为省略（omitted），但当前方案基准里找不到对应字段，继续写入会丢失配置",
            action: "请从原方案重新打开 draw.io 后再编辑，或补齐对应节点配置后再转回",
          },
        }, 400);
      }

      if (modeRaw === "preview") {
        return c.json({
          ok: true,
          outcome: "preview",
          bookId,
          recipeId,
          revision: found.view.ledgerRevision,
          recipe: converted.recipe,
          ops: converted.ops,
          issues: converted.issues,
          recognizedNodeCount: converted.recognizedNodeCount,
          recognizedEdgeCount: converted.recognizedEdgeCount,
          unrecognizedSuggestions: converted.unrecognizedSuggestions,
          hasStructuralChanges: converted.hasStructuralChanges,
          hasLayoutChanges: converted.hasLayoutChanges,
          hasUnrecognized: converted.hasUnrecognized,
        });
      }

      // 写入 / 提议一律做严格乐观并发校验（apply 与 propose 都必须带合法整数 expectedRevision）
      const hasRawRevision = Object.hasOwn(body, "expectedRevision") && body.expectedRevision !== undefined;
      const expectedRevision = parseOptionalInt(body.expectedRevision);
      if (!hasRawRevision || expectedRevision === undefined || expectedRevision < 0) {
        return c.json({
          error: hasRawRevision ? "expectedRevision must be a non-negative integer" : "expectedRevision is required",
          code: hasRawRevision ? "INVALID_REVISION" : "REVISION_REQUIRED",
          explanation: {
            what: hasRawRevision ? "修订号 expectedRevision 格式不合法，没有写入" : "缺少修订号 expectedRevision，没有写入",
            why: "需要确认你编辑的 draw.io 图与当前工作流账本一致，防止静默覆盖最新改动",
            action: "重新从工作流打开 draw.io 后再转回",
          },
        }, 400);
      }
      const conflict = checkUserBaseRevision(workflowCollabState(found.view), expectedRevision, {
        canvasLabel: `工作流「${found.view.current.name}」`,
      });
      if (conflict) {
        return c.json({
          error: conflict.error,
          code: conflict.reason,
          reason: conflict.reason,
          revision: conflict.revision,
          updatedBy: conflict.updatedBy,
          explanation: toWorkflowExplanation(conflict.explanation),
        }, 409);
      }

      // 无结构改动且无未识别图形：若有纯布局改动则在 apply 时直接保存布局，否则无变化返回
      if (!converted.hasStructuralChanges && !converted.hasUnrecognized) {
        if (modeRaw === "apply" && converted.hasLayoutChanges) {
          const saved = await saveWorkflowRecipeToLedger(
            bookRoot,
            { ...found.view.current, layout: converted.recipe.layout },
            {
              expectedRevision: expectedRevision!,
              createdBy: "author",
              note: typeof body.note === "string" && body.note.trim() ? body.note.trim() : "从 draw.io 同步节点位置",
            },
          );
          return c.json({
            ok: true,
            outcome: "applied",
            bookId,
            recipeId,
            revision: saved.view.ledgerRevision,
            rev: saved.rev,
            recipe: saved.view.current,
            ledger: saved.view,
            issues: checkWorkflowGraph(saved.view.current),
            unrecognizedSuggestions: [],
          });
        }
        return c.json({
          ok: true,
          outcome: "unchanged",
          bookId,
          recipeId,
          revision: found.view.ledgerRevision,
          recipe: found.view.current,
          ledger: found.view,
          issues: checkWorkflowGraph(found.view.current),
          unrecognizedSuggestions: [],
        });
      }

      // 含未识别图形或显式 propose 模式：一律走 proposeWorkflowEdit（三色差异审阅，不直接覆盖账本）
      if (modeRaw === "propose" || converted.hasUnrecognized) {
        // 已有待审 AI 提议时不静默叠加，避免混合作者 draw.io 改动与未审叙述者提议
        const existingProposal = await readWorkflowProposal(bookRoot, recipeId);
        if (existingProposal) {
          return c.json({
            error: "A pending proposal already exists",
            code: "proposal-exists",
            explanation: {
              what: `方案「${found.view.current.name}」当前已有待审的修改提议`,
              why: "直接把 draw.io 改动叠在未审提议上会混淆两批修改，难以逐项审阅",
              action: "先在工作流面板接受或拒绝现有提议，再把 draw.io 改动转回",
            },
          }, 409);
        }
        const needsDraft = found.view.current.status === "published" && converted.issues.length > 0;
        const defaultNote = converted.hasUnrecognized
          ? `draw.io 导入识别到 ${converted.unrecognizedSuggestions.length} 处待确认元素${needsDraft ? "（尚有未连接节点，暂按草稿提议）" : ""}`
          : "从 draw.io 同步工作流改动";
        const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : defaultNote;
        const proposed = await proposeWorkflowEdit(bookRoot, {
          view: found.view,
          ops: converted.ops,
          ...(needsDraft ? { status: "draft" } : {}),
          note,
        });
        if (!proposed.ok) {
          const status = proposed.code === "proposal-stale" ? 409 : 400;
          return c.json({ error: proposed.explanation.what, code: proposed.code, explanation: proposed.explanation }, status);
        }
        if (proposed.proposal === null) {
          return c.json({
            ok: true,
            outcome: "unchanged",
            bookId,
            recipeId,
            revision: found.view.ledgerRevision,
            recipe: found.view.current,
            ledger: found.view,
            issues: checkWorkflowGraph(found.view.current),
            unrecognizedSuggestions: [],
          });
        }
        return c.json({
          ok: true,
          outcome: "proposal",
          bookId,
          recipeId,
          revision: found.view.ledgerRevision,
          proposal: {
            ...summarizeWorkflowProposal(proposed.proposal, found.view.ledgerRevision, { capIds: false }),
            changes: proposed.proposal.changes,
            proposed: proposed.proposal.proposed,
          },
          unrecognizedSuggestions: converted.unrecognizedSuggestions,
          issues: checkWorkflowGraph(proposed.proposal.proposed),
          ...(needsDraft
            ? {
                notice: {
                  what: "新增的 draw.io 建议节点尚未连入主干，暂按草稿提议生成",
                  why: "已发布方案要求结构完整，直接按已发布提议会无法通过结构校验",
                  action: "接受后在画布中连线并发布，或在审阅面板逐项拒绝不需要的元素",
                },
              }
            : {}),
        });
      }

      // 无损结构改动且 mode === "apply"：若已发布方案出现结构问题，带明确 graph-invalid 引导按草稿提议转回
      if (found.view.current.status === "published" && converted.issues.length > 0) {
        return c.json({
          error: converted.issues[0]!.explanation.what,
          code: "graph-invalid",
          explanation: {
            what: `转回后的已发布方案还有 ${converted.issues.length} 处结构问题：${converted.issues[0]!.explanation.what}`,
            why: "已发布方案要求结构完整，直接写入会导致后续运行卡住",
            action: "点击「按提议审阅转回」将改动带回节点画布连好线后再发布",
          },
          issues: converted.issues,
        }, 400);
      }
      const saved = await saveWorkflowRecipeToLedger(
        bookRoot,
        { ...converted.recipe, status: found.view.current.status },
        {
          expectedRevision,
          createdBy: "author",
          note: typeof body.note === "string" && body.note.trim() ? body.note.trim() : "从 draw.io 转回工作流",
        },
      );
      return c.json({
        ok: true,
        outcome: "applied",
        bookId,
        recipeId,
        revision: saved.view.ledgerRevision,
        rev: saved.rev,
        recipe: saved.view.current,
        ledger: saved.view,
        issues: checkWorkflowGraph(saved.view.current),
        unrecognizedSuggestions: [],
      });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error), code: "APPLY_DRAWIO_FAILED" }, 500);
    }
  });

  // 导入单方案 JSON 包：字段 + 结构校验，冲突策略 rename / overwrite / reject
  app.post("/api/books/:bookId/workflow-recipes/import", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      // 兼容两种形态：body 本身就是导出包，或 { package, conflictStrategy, expectedRevision, note }。
      const pkg = body && typeof body.package === "object" && body.package !== null ? body.package : body;
      if (!pkg || typeof pkg !== "object" || (pkg as Record<string, unknown>).format === undefined) {
        return c.json({ error: "缺少导出包（format 字段）", code: "INVALID_PACKAGE" }, 400);
      }
      const strategyRaw = typeof body?.conflictStrategy === "string" ? body.conflictStrategy : undefined;
      if (strategyRaw !== undefined && !["rename", "overwrite", "reject"].includes(strategyRaw)) {
        return c.json({ error: "conflictStrategy 用 rename / overwrite / reject 之一", code: "INVALID_CONFLICT_STRATEGY" }, 400);
      }
      const result = await importWorkflowRecipePackage(bookRoot, pkg, {
        ...(strategyRaw ? { conflictStrategy: strategyRaw as WorkflowImportConflictStrategy } : {}),
        ...(parseOptionalInt(body?.expectedRevision) !== undefined ? { expectedRevision: parseOptionalInt(body?.expectedRevision) } : {}),
        ...(typeof body?.note === "string" ? { note: body.note } : {}),
      });
      return c.json({
        ok: true,
        bookId,
        renamed: result.renamed,
        recipe: result.view.current,
        ledger: result.view,
        issues: result.issues,
      }, 201);
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error), code: "IMPORT_WORKFLOW_FAILED" }, 500);
    }
  });

  // 复制任意工作流方案的指定版本（含出厂 rev 0）为新方案
  app.post("/api/books/:bookId/workflow-recipes/copy", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      const fromId = typeof body?.fromId === "string" ? body.fromId.trim() : "";
      const newId = typeof body?.newId === "string" ? body.newId.trim() : "";
      if (!fromId || !newId) {
        return c.json({ error: "fromId and newId are required", code: "INVALID_COPY_INPUT" }, 400);
      }
      const fromRev = parseOptionalInt(body?.fromRev);
      const view = await copyWorkflowRecipeInLedger(bookRoot, {
        fromId,
        ...(fromRev !== undefined ? { fromRev } : {}),
        newId,
        ...(typeof body?.name === "string" ? { name: body.name } : {}),
        ...(typeof body?.note === "string" ? { note: body.note } : {}),
      });
      return c.json({ ok: true, bookId, recipe: view.current, ledger: view, issues: checkWorkflowGraph(view.current) }, 201);
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error), code: "COPY_WORKFLOW_FAILED" }, 500);
    }
  });

  // 单个方案：写时复制保存 / 发布（内置方案首次修改直接落账本 rev 1，不换 id）。
  app.put("/api/books/:bookId/workflow-recipes/:recipeId", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const recipeId = c.req.param("recipeId");
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON body", code: "INVALID_JSON" }, 400);
      }
      const { recipe, expectedRevision, note, label, createNewVersion } = (body ?? {}) as {
        recipe?: unknown;
        expectedRevision?: unknown;
        note?: unknown;
        label?: unknown;
        createNewVersion?: unknown;
      };
      if (typeof recipe !== "object" || recipe === null || (recipe as { id?: unknown }).id !== recipeId) {
        return c.json({ error: "recipe.id must match the URL", code: "RECIPE_ID_MISMATCH" }, 400);
      }
      if (typeof expectedRevision !== "number" || !Number.isInteger(expectedRevision)) {
        return c.json({ error: "expectedRevision is required", code: "REVISION_REQUIRED" }, 400);
      }
      const saved = await saveWorkflowRecipeToLedger(bookRoot, recipe, {
        expectedRevision,
        ...(typeof note === "string" ? { note } : {}),
        ...(typeof label === "string" ? { label } : {}),
        ...(createNewVersion === true ? { createNewVersion: true } : {}),
      });
      return c.json({
        ok: true,
        bookId,
        recipe: saved.view.current,
        ledger: saved.view,
        rev: saved.rev,
        createdNewVersion: saved.createdNewVersion,
        issues: checkWorkflowGraph(saved.view.current),
      });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message, code: "SAVE_WORKFLOW_FAILED" }, 500);
    }
  });

  // ─── AI 提议草稿（已发布方案的叙述者修改先审阅再生效） ───────────────────────

  // 读取待审提议（含基准方案，前端据此画差异与幽灵节点）
  app.get("/api/books/:bookId/workflow-recipes/:recipeId/proposal", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const recipeId = c.req.param("recipeId");
      const found = await getWorkflowRecipeView(bookRoot, recipeId);
      if (!found) {
        return c.json({ error: "Workflow recipe not found", code: "recipe-not-found", explanation: {
          what: `找不到工作流方案「${recipeId}」`,
          why: "方案可能已被删除",
          action: "刷新工作流面板后重试",
        } }, 404);
      }
      const proposal = await readWorkflowProposal(bookRoot, recipeId);
      return c.json({
        ok: true,
        bookId,
        recipeId,
        ledgerRevision: found.view.ledgerRevision,
        base: found.view.current,
        ledger: found.view,
        proposal: proposal
          ? {
              ...summarizeWorkflowProposal(proposal, found.view.ledgerRevision, { capIds: false }),
              changes: proposal.changes,
              proposed: proposal.proposed,
            }
          : null,
      });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error), code: "READ_PROPOSAL_FAILED" }, 500);
    }
  });

  // 接受提议（可逐项拒绝 rejectedIds）：校验 revision，按作者保存开新版本并删除提议
  app.post("/api/books/:bookId/workflow-recipes/:recipeId/proposal/accept", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const recipeId = c.req.param("recipeId");
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      const proposalId = typeof body?.proposalId === "string" ? body.proposalId.trim() : "";
      const expectedRevision = parseOptionalInt(body?.expectedRevision);
      if (!proposalId || expectedRevision === undefined) {
        return c.json({ error: "proposalId and expectedRevision are required", code: "INVALID_ACCEPT_INPUT", explanation: {
          what: "接受提议缺少提议编号或修订号，没有写入",
          why: "需要确认你接受的就是自己看到的那份提议、方案也没有在此期间被改过",
          action: "重新加载工作流面板后再接受",
        } }, 400);
      }
      const rawRejected = body?.rejectedIds;
      if (rawRejected !== undefined && (!Array.isArray(rawRejected) || rawRejected.some((id) => typeof id !== "string"))) {
        return c.json({ error: "rejectedIds must be a string array", code: "INVALID_REJECTED_IDS", explanation: {
          what: "拒绝清单格式不对，没有写入",
          why: "逐项拒绝需要节点或连线的 id 列表",
          action: "重新加载提议后再勾选要拒绝的项",
        } }, 400);
      }
      const accepted = await acceptWorkflowProposal(bookRoot, recipeId, {
        proposalId,
        expectedRevision,
        rejectedIds: (rawRejected as string[] | undefined) ?? [],
        bookId,
      });
      return c.json({
        ok: true,
        bookId,
        recipe: accepted.view.current,
        ledger: accepted.view,
        rev: accepted.rev,
        applied: accepted.applied,
        rejectedCount: accepted.rejectedCount,
        unchanged: accepted.unchanged,
        issues: checkWorkflowGraph(accepted.view.current),
      });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error), code: "ACCEPT_PROPOSAL_FAILED" }, 500);
    }
  });

  // 全部拒绝：删除提议，账本不变（?proposalId= 时只删同一份）
  app.delete("/api/books/:bookId/workflow-recipes/:recipeId/proposal", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const proposalId = c.req.query("proposalId")?.trim() || undefined;
      const discarded = await discardWorkflowProposal(bookRoot, c.req.param("recipeId"), proposalId);
      return c.json({ ok: true, bookId, discarded });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error), code: "DISCARD_PROPOSAL_FAILED" }, 500);
    }
  });

  // 作者当前选区（只是提示，5 分钟内有效；叙述者 get 方案时附带）
  app.put("/api/books/:bookId/workflow-recipes/:recipeId/selection", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const recipeId = c.req.param("recipeId");
      workflowProposalPath(resolveBookRoot(bookId), recipeId); // 校验 recipeId
      const body = (await c.req.json().catch(() => null)) as { ids?: unknown } | null;
      const invalid = checkSelectionIds(body?.ids);
      if (invalid) {
        return c.json({ error: invalid.error, code: "INVALID_SELECTION", explanation: toWorkflowExplanation(invalid.explanation) }, 400);
      }
      const selection = workflowCanvasSelections.set(workflowSelectionKey(bookId, recipeId), body!.ids as string[]);
      return c.json({ ok: true, bookId, recipeId, selection: selection ?? null });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error), code: "SAVE_SELECTION_FAILED" }, 500);
    }
  });

  // 查看工作流方案的版本树或指定版本快照（?rev=N，rev=0 表示出厂版）
  app.get("/api/books/:bookId/workflow-recipes/:recipeId/versions", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const rev = parseOptionalInt(c.req.query("rev"));
      const found = await getWorkflowRecipeView(bookRoot, c.req.param("recipeId"), rev);
      if (!found) {
        return c.json({ error: "Workflow recipe or version not found", code: "recipe-not-found" }, 404);
      }
      return c.json({
        ok: true,
        bookId,
        ledger: found.view,
        rev: found.rev,
        recipe: found.body,
      });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // 回退工作流方案到指定版本（以旧版为底开新版，保留历史）
  app.post("/api/books/:bookId/workflow-recipes/:recipeId/rollback", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      const targetRev = parseOptionalInt(body?.targetRev);
      if (targetRev === undefined || targetRev < 0) {
        return c.json({ error: "targetRev must be a non-negative integer", code: "INVALID_REV" }, 400);
      }
      const expectedRevision = parseOptionalInt(body?.expectedRevision);
      const rolled = await rollbackWorkflowRecipeLedger(bookRoot, c.req.param("recipeId"), targetRev, {
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        ...(typeof body?.note === "string" ? { note: body.note } : {}),
      });
      return c.json({
        ok: true,
        bookId,
        recipe: rolled.view.current,
        ledger: rolled.view,
        rev: rolled.rev,
        issues: checkWorkflowGraph(rolled.view.current),
      });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // 切换工作流方案默认生效版本（head）
  app.post("/api/books/:bookId/workflow-recipes/:recipeId/head", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      const rev = parseOptionalInt(body?.rev);
      if (rev === undefined || rev < 1) {
        return c.json({ error: "rev must be a positive integer", code: "INVALID_REV" }, 400);
      }
      const view = await setWorkflowRecipeHead(bookRoot, c.req.param("recipeId"), rev);
      return c.json({ ok: true, bookId, recipe: view.current, ledger: view, issues: checkWorkflowGraph(view.current) });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // 给工作流版本打里程碑标签或清空
  app.post("/api/books/:bookId/workflow-recipes/:recipeId/label", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      const rev = parseOptionalInt(body?.rev);
      if (rev === undefined || rev < 1) {
        return c.json({ error: "rev must be a positive integer", code: "INVALID_REV" }, 400);
      }
      const label = typeof body?.label === "string" ? body.label : null;
      const view = await labelWorkflowRecipeVersion(bookRoot, c.req.param("recipeId"), rev, label);
      return c.json({ ok: true, bookId, recipe: view.current, ledger: view });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  app.delete("/api/books/:bookId/workflow-recipes/:recipeId", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const expectedRevision = parseOptionalInt(c.req.query("expectedRevision"));
      if (expectedRevision === undefined || expectedRevision < 0) {
        return c.json({ error: "expectedRevision is required", code: "REVISION_REQUIRED" }, 400);
      }
      await deleteWorkflowRecipe(bookRoot, c.req.param("recipeId"), { expectedRevision });
      return c.json({ ok: true, bookId });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message, code: "DELETE_WORKFLOW_FAILED" }, 500);
    }
  });

  // ─── 本书默认工作流 ──────────────────────────────────────────────────────────

  app.get("/api/books/:bookId/workflow-default", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      return c.json({ bookId, ...(await readBookDefaultWorkflow(resolveBookRoot(bookId))) });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message, code: "READ_WORKFLOW_DEFAULT_FAILED" }, 500);
    }
  });

  app.put("/api/books/:bookId/workflow-default", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const body = (await c.req.json().catch(() => null)) as { recipeId?: unknown } | null;
      const recipeId = body?.recipeId;
      if (!body || (recipeId !== null && typeof recipeId !== "string")) {
        return c.json({ error: "recipeId must be a string or null", code: "INVALID_RECIPE_ID" }, 400);
      }
      const result = await setBookDefaultWorkflow(resolveBookRoot(bookId), recipeId);
      return c.json({ ok: true, bookId, ...result });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      if (error instanceof BookConfigUnreadableError) {
        return c.json({ error: error.message, code: error.code }, 400);
      }
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message, code: "SAVE_WORKFLOW_DEFAULT_FAILED" }, 500);
    }
  });

  // ─── 按书子代理工坊（版本账本） ───────────────────────────────────────────────

  app.get("/api/books/:bookId/subagents", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const views: SubagentLedgerView[] = await listSubagentViews(bookRoot);
      const custom = await readCustomSubagents(bookRoot);
      return c.json({
        ok: true,
        bookId,
        builtin: NOVEL_SUBAGENT_ROSTER,
        custom,
        ledgers: ledgersById(views),
      });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  app.post("/api/books/:bookId/subagents", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      const nameZh = typeof body?.nameZh === "string" ? body.nameZh : "";
      if (!nameZh.trim()) return c.json({ error: "子代理名称不能为空" }, 400);
      const subagent = await createCustomSubagent(resolveBookRoot(bookId), {
        ...(typeof body?.id === "string" ? { id: body.id } : {}),
        nameZh,
        ...(typeof body?.description === "string" ? { description: body.description } : {}),
        ...(Array.isArray(body?.tools) ? { tools: body.tools.filter((t): t is string => typeof t === "string") } : {}),
        ...(typeof body?.prompt === "string" ? { prompt: body.prompt } : {}),
        ...(typeof body?.defaultModel === "string" ? { defaultModel: body.defaultModel } : {}),
        ...(typeof body?.basedOn === "string" ? { basedOn: body.basedOn } : {}),
      });
      const found = await getSubagentView(resolveBookRoot(bookId), subagent.id);
      return c.json({ ok: true, subagent, ...(found ? { ledger: found.view } : {}) }, 201);
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  // 复制子代理（支持从出厂/本书指定版本，或从 Runtime 全局子代理快照复制并保留白名单工具）
  app.post("/api/books/:bookId/subagents/copy", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) return c.json({ error: "Invalid JSON body" }, 400);
      const fromRev = parseOptionalInt(body.fromRev);
      const rawSnap = body.sourceSnapshot;
      const sourceSnapshot =
        rawSnap && typeof rawSnap === "object" && !Array.isArray(rawSnap)
          ? {
              id: String((rawSnap as Record<string, unknown>).id ?? ""),
              nameZh: String((rawSnap as Record<string, unknown>).nameZh ?? (rawSnap as Record<string, unknown>).name ?? ""),
              ...(typeof (rawSnap as Record<string, unknown>).description === "string"
                ? { description: (rawSnap as Record<string, unknown>).description as string }
                : {}),
              ...(Array.isArray((rawSnap as Record<string, unknown>).tools)
                ? { tools: ((rawSnap as Record<string, unknown>).tools as unknown[]).filter((t): t is string => typeof t === "string") }
                : {}),
              ...(typeof (rawSnap as Record<string, unknown>).prompt === "string"
                ? { prompt: (rawSnap as Record<string, unknown>).prompt as string }
                : {}),
              ...(typeof (rawSnap as Record<string, unknown>).defaultModel === "string"
                ? { defaultModel: (rawSnap as Record<string, unknown>).defaultModel as string }
                : {}),
              ...(((rawSnap as Record<string, unknown>).scope === "external" ? { scope: "external" as const } : { scope: "global" as const })),
            }
          : undefined;
      const view = await copySubagentInLedger(bookRoot, {
        ...(typeof body.fromId === "string" ? { fromId: body.fromId } : {}),
        ...(fromRev !== undefined ? { fromRev } : {}),
        ...(sourceSnapshot ? { sourceSnapshot } : {}),
        ...(typeof body.newId === "string" ? { newId: body.newId } : {}),
        ...(typeof body.nameZh === "string" ? { nameZh: body.nameZh } : {}),
        ...(typeof body.note === "string" ? { note: body.note } : {}),
      });
      return c.json({
        ok: true,
        subagent: { ...view.current, updatedAt: view.updatedAt },
        ledger: view,
      }, 201);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  // 编辑任意子代理（含出厂 nf-* 首次直接覆写成 rev 1）
  app.put("/api/books/:bookId/subagents/:subagentId", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const bookRoot = resolveBookRoot(bookId);
      const subagentId = c.req.param("subagentId");
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) return c.json({ error: "Invalid JSON body" }, 400);
      const existing = await getSubagentView(bookRoot, subagentId);
      if (!existing) return c.json({ error: "找不到该子代理" }, 404);
      const prev = existing.body;
      const nextName = typeof body.nameZh === "string" ? body.nameZh.trim() : prev.nameZh;
      if (!nextName) return c.json({ error: "子代理名称不能为空" }, 400);
      const expectedRevision = parseOptionalInt(body.expectedRevision);
      const saved = await saveSubagentToLedger(
        bookRoot,
        {
          ...prev,
          id: subagentId,
          nameZh: nextName,
          description: typeof body.description === "string" ? body.description : prev.description,
          tools: Array.isArray(body.tools) ? body.tools.filter((t): t is string => typeof t === "string") : prev.tools,
          prompt: typeof body.prompt === "string" ? body.prompt : prev.prompt,
          ...(body.defaultModel !== undefined
            ? (typeof body.defaultModel === "string" && body.defaultModel.trim() ? { defaultModel: body.defaultModel.trim() } : {})
            : (prev.defaultModel ? { defaultModel: prev.defaultModel } : {})),
        },
        {
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          ...(typeof body.note === "string" ? { note: body.note } : {}),
          ...(typeof body.label === "string" ? { label: body.label } : {}),
          ...(body.createNewVersion === true ? { createNewVersion: true } : {}),
        },
      );
      return c.json({
        ok: true,
        subagent: { ...saved.view.current, updatedAt: saved.view.updatedAt },
        ledger: saved.view,
        rev: saved.rev,
        createdNewVersion: saved.createdNewVersion,
      });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, message.includes("版本冲突") ? 409 : 400);
    }
  });

  // 查看子代理版本树或指定版本快照（?rev=N，0 表示出厂版）
  app.get("/api/books/:bookId/subagents/:subagentId/versions", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const rev = parseOptionalInt(c.req.query("rev"));
      const found = await getSubagentView(resolveBookRoot(bookId), c.req.param("subagentId"), rev);
      if (!found) return c.json({ error: "找不到该子代理或指定版本" }, 404);
      return c.json({ ok: true, bookId, ledger: found.view, rev: found.rev, subagent: found.body });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/books/:bookId/subagents/:subagentId/rollback", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      const targetRev = parseOptionalInt(body?.targetRev);
      if (targetRev === undefined || targetRev < 0) {
        return c.json({ error: "targetRev must be a non-negative integer" }, 400);
      }
      const expectedRevision = parseOptionalInt(body?.expectedRevision);
      const rolled = await rollbackSubagentLedger(resolveBookRoot(bookId), c.req.param("subagentId"), targetRev, {
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        ...(typeof body?.note === "string" ? { note: body.note } : {}),
      });
      return c.json({ ok: true, subagent: { ...rolled.view.current, updatedAt: rolled.view.updatedAt }, ledger: rolled.view, rev: rolled.rev });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, message.includes("版本冲突") ? 409 : 400);
    }
  });

  app.post("/api/books/:bookId/subagents/:subagentId/head", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      const rev = parseOptionalInt(body?.rev);
      if (rev === undefined || rev < 1) return c.json({ error: "rev must be a positive integer" }, 400);
      const view = await setSubagentHead(resolveBookRoot(bookId), c.req.param("subagentId"), rev);
      return c.json({ ok: true, subagent: { ...view.current, updatedAt: view.updatedAt }, ledger: view });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/books/:bookId/subagents/:subagentId/label", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      const rev = parseOptionalInt(body?.rev);
      if (rev === undefined || rev < 1) return c.json({ error: "rev must be a positive integer" }, 400);
      const label = typeof body?.label === "string" ? body.label : null;
      const view = await labelSubagentVersion(resolveBookRoot(bookId), c.req.param("subagentId"), rev, label);
      return c.json({ ok: true, subagent: { ...view.current, updatedAt: view.updatedAt }, ledger: view });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.delete("/api/books/:bookId/subagents/:subagentId", async (c) => {
    try {
      const bookId = sanitizeBookId(c.req.param("bookId"));
      const result = await deleteSubagentLedger(resolveBookRoot(bookId), c.req.param("subagentId"));
      if (!result.deleted) return c.json({ error: "找不到该自定义子代理" }, 404);
      return c.json({ ok: true, restoredBuiltin: result.restoredBuiltin });
    } catch (error) {
      if (error instanceof WorkflowStoreError) {
        return c.json(storeErrorBody(error), error.status as 400 | 404 | 409 | 500);
      }
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // 保持兼容导入不告警
  void deleteCustomSubagent;

  return app;
}
