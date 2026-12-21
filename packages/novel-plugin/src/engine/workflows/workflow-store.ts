import { join } from "node:path";

import {
  NOVEL_BUILTIN_WORKFLOWS,
  type NovelParallelSubagentConfig,
  type NovelWorkflowExecutionMode,
  type NovelWorkflowRecipe,
  type NovelWorkflowResultStrategy,
  type NovelWorkflowStep,
  type NovelWorkflowStepApprover,
  type NovelWorkflowStepKind,
  type NovelWorkflowStepOnFailure,
  type WorkflowAgentRef,
} from "./novel-workflows.js";
import {
  checkWorkflowGraph,
  linearRecipeToGraph,
  WORKFLOW_ARTIFACT_MEDIA_TYPES,
  WORKFLOW_GRAPH_SCHEMA_VERSION,
  WORKFLOW_RUNNER_KINDS,
  type WorkflowArtifactPort,
  type WorkflowExecutionPolicy,
  type WorkflowExplanationText,
  type WorkflowGateNode,
  type WorkflowGraphEdge,
  type WorkflowGraphNode,
  type WorkflowGraphRecipe,
  type WorkflowInputField,
  type WorkflowNodePosition,
  type WorkflowRunScope,
  type WorkflowRunnerNode,
  type WorkflowStepNode,
} from "./workflow-graph.js";
import {
  deleteWorkflowRecipeLedger,
  listWorkflowRecipeViews,
  saveWorkflowRecipeToLedger,
} from "./workflow-ledger.js";

export const WORKFLOW_RECIPES_RELATIVE_PATH = join("story", "workflow_recipes.json");

const ALLOWED_STEP_KINDS = new Set<NovelWorkflowStepKind>([
  "context-load",
  "deduce-scene",
  "guided-plan",
  "approval-gate",
  "writer-generate",
  "adversarial-audit",
  "audit",
  "outline-plan",
  "post-settlement",
  "canvas-open",
  "custom-tool",
]);

const ALLOWED_EXECUTION_MODES = new Set<NovelWorkflowExecutionMode>([
  "subagent",
  "autonomous",
  "tool-only",
]);

const ALLOWED_FAILURE_ACTIONS = new Set<NovelWorkflowStepOnFailure>([
  "stop",
  "skip",
  "retry",
]);

const ALLOWED_RESULT_STRATEGIES = new Set<NovelWorkflowResultStrategy>([
  "formal-chapter",
  "version-result",
  "direct-write",
]);

export class WorkflowStoreError extends Error {
  readonly code: string;
  readonly status: number;
  /** 需要作者处理的错误（结构问题、版本冲突）带三段式说明，前端直接展示。 */
  readonly explanation?: WorkflowExplanationText;

  constructor(message: string, code = "INVALID_WORKFLOW_RECIPES", status = 400, explanation?: WorkflowExplanationText) {
    super(message);
    this.name = "WorkflowStoreError";
    this.code = code;
    this.status = status;
    if (explanation) this.explanation = explanation;
  }
}

function explained(code: string, status: number, explanation: WorkflowExplanationText): WorkflowStoreError {
  return new WorkflowStoreError(explanation.what, code, status, explanation);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateParallelSubagent(
  raw: unknown,
  recipeIndex: number,
  stepIndex: number,
  subagentIndex: number,
): NovelParallelSubagentConfig {
  if (!isPlainObject(raw)) {
    throw new WorkflowStoreError(
      `Recipe #${recipeIndex + 1} Step #${stepIndex + 1} parallelSubagents[${subagentIndex}] must be an object`,
    );
  }

  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) {
    throw new WorkflowStoreError(
      `Recipe #${recipeIndex + 1} Step #${stepIndex + 1} parallelSubagents[${subagentIndex}] requires a non-empty name`,
    );
  }

  const roleLabel = typeof raw.roleLabel === "string" ? raw.roleLabel.trim() : undefined;
  const model = typeof raw.model === "string" ? raw.model.trim() : undefined;
  const prompt = typeof raw.prompt === "string" ? raw.prompt : undefined;

  let tools: string[] | undefined;
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools)) {
      throw new WorkflowStoreError(
        `Recipe #${recipeIndex + 1} Step #${stepIndex + 1} parallelSubagents[${subagentIndex}] tools must be an array`,
      );
    }
    tools = raw.tools
      .map((t, i) => {
        if (typeof t !== "string" || !t.trim()) {
          throw new WorkflowStoreError(
            `Recipe #${recipeIndex + 1} Step #${stepIndex + 1} parallelSubagents[${subagentIndex}] tools[${i}] must be a non-empty string`,
          );
        }
        return t.trim();
      });
  }

  return {
    name,
    ...(roleLabel !== undefined ? { roleLabel } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(tools !== undefined ? { tools } : {}),
  };
}

function validateStep(
  raw: unknown,
  recipeIndex: number,
  stepIndex: number,
  seenStepIds: Set<string>,
): NovelWorkflowStep {
  if (!isPlainObject(raw)) {
    throw new WorkflowStoreError(
      `Recipe #${recipeIndex + 1} step #${stepIndex + 1} must be an object`,
    );
  }

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) {
    throw new WorkflowStoreError(
      `Recipe #${recipeIndex + 1} step #${stepIndex + 1} requires a non-empty id`,
    );
  }
  if (seenStepIds.has(id)) {
    throw new WorkflowStoreError(
      `Recipe #${recipeIndex + 1} has duplicate step id: "${id}"`,
    );
  }
  seenStepIds.add(id);

  if (typeof raw.kind !== "string" || !ALLOWED_STEP_KINDS.has(raw.kind as NovelWorkflowStepKind)) {
    throw new WorkflowStoreError(
      `Recipe #${recipeIndex + 1} step "${id}" has invalid kind: "${String(raw.kind)}"`,
    );
  }
  const kind = raw.kind as NovelWorkflowStepKind;

  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (!label) {
    throw new WorkflowStoreError(
      `Recipe #${recipeIndex + 1} step "${id}" requires a non-empty label`,
    );
  }

  if (typeof raw.enabled !== "boolean") {
    throw new WorkflowStoreError(
      `Recipe #${recipeIndex + 1} step "${id}" enabled must be a boolean`,
    );
  }
  const enabled = raw.enabled;

  let executionMode: NovelWorkflowExecutionMode | undefined;
  if (raw.executionMode !== undefined) {
    if (
      typeof raw.executionMode !== "string" ||
      !ALLOWED_EXECUTION_MODES.has(raw.executionMode as NovelWorkflowExecutionMode)
    ) {
      throw new WorkflowStoreError(
        `Recipe #${recipeIndex + 1} step "${id}" has invalid executionMode: "${String(raw.executionMode)}"`,
      );
    }
    executionMode = raw.executionMode as NovelWorkflowExecutionMode;
  }

  const agentId = typeof raw.agentId === "string" ? raw.agentId.trim() : undefined;
  let agentRef: WorkflowAgentRef | undefined;
  if (raw.agentRef !== undefined) {
    if (!isPlainObject(raw.agentRef) || typeof raw.agentRef.id !== "string" || !raw.agentRef.id.trim()) {
      throw new WorkflowStoreError(`Recipe #${recipeIndex + 1} step "${id}" agentRef must have a non-empty id`);
    }
    const pin = raw.agentRef.pin;
    if (pin !== undefined && (typeof pin !== "number" || !Number.isInteger(pin) || pin < 0)) {
      throw new WorkflowStoreError(`Recipe #${recipeIndex + 1} step "${id}" agentRef.pin must be a non-negative integer`);
    }
    agentRef = { id: raw.agentRef.id.trim(), ...(typeof pin === "number" ? { pin } : {}) };
  }
  const modelOverride = typeof raw.modelOverride === "string" ? raw.modelOverride.trim() : undefined;
  const thinkingEffort = typeof raw.thinkingEffort === "string" && raw.thinkingEffort.trim() ? raw.thinkingEffort.trim() : undefined;
  const artifactPort = typeof raw.artifactPort === "string" && raw.artifactPort.trim() ? raw.artifactPort.trim() : undefined;
  const customPrompt = typeof raw.customPrompt === "string" ? raw.customPrompt : undefined;
  const requiresApproval = typeof raw.requiresApproval === "boolean" ? raw.requiresApproval : undefined;
  let approver: NovelWorkflowStepApprover | undefined;
  if (raw.approver !== undefined) {
    if (raw.approver !== "author" && raw.approver !== "narrator" && raw.approver !== "auto") {
      throw new WorkflowStoreError(`Recipe #${recipeIndex + 1} step "${id}" has invalid approver: "${String(raw.approver)}"`);
    }
    approver = raw.approver;
  }
  let knowledgeScope: string[] | undefined;
  if (raw.knowledgeScope !== undefined) {
    if (!Array.isArray(raw.knowledgeScope) || raw.knowledgeScope.some((item) => typeof item !== "string" || !item.trim())) {
      throw new WorkflowStoreError(`Recipe #${recipeIndex + 1} step "${id}" knowledgeScope must be an array of non-empty strings`);
    }
    knowledgeScope = raw.knowledgeScope.map((item: string) => item.trim());
  }

  let onFailure: NovelWorkflowStepOnFailure | undefined;
  if (raw.onFailure !== undefined) {
    if (
      typeof raw.onFailure !== "string" ||
      !ALLOWED_FAILURE_ACTIONS.has(raw.onFailure as NovelWorkflowStepOnFailure)
    ) {
      throw new WorkflowStoreError(
        `Recipe #${recipeIndex + 1} step "${id}" has invalid onFailure: "${String(raw.onFailure)}"`,
      );
    }
    onFailure = raw.onFailure as NovelWorkflowStepOnFailure;
  }

  let tools: string[] | undefined;
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools)) {
      throw new WorkflowStoreError(
        `Recipe #${recipeIndex + 1} step "${id}" tools must be an array`,
      );
    }
    tools = raw.tools.map((tool, idx) => {
      if (typeof tool !== "string" || !tool.trim()) {
        throw new WorkflowStoreError(
          `Recipe #${recipeIndex + 1} step "${id}" tools[${idx}] must be a non-empty string`,
        );
      }
      return tool.trim();
    });
  }

  let skills: string[] | undefined;
  if (raw.skills !== undefined) {
    if (!Array.isArray(raw.skills)) {
      throw new WorkflowStoreError(
        `Recipe #${recipeIndex + 1} step "${id}" skills must be an array`,
      );
    }
    skills = raw.skills.map((skill, idx) => {
      if (typeof skill !== "string" || !skill.trim()) {
        throw new WorkflowStoreError(
          `Recipe #${recipeIndex + 1} step "${id}" skills[${idx}] must be a non-empty string`,
        );
      }
      return skill.trim();
    });
  }

  let parallelSubagents: NovelParallelSubagentConfig[] | undefined;
  if (raw.parallelSubagents !== undefined) {
    if (!Array.isArray(raw.parallelSubagents)) {
      throw new WorkflowStoreError(
        `Recipe #${recipeIndex + 1} step "${id}" parallelSubagents must be an array`,
      );
    }
    parallelSubagents = raw.parallelSubagents.map((subagent, subIdx) =>
      validateParallelSubagent(subagent, recipeIndex, stepIndex, subIdx),
    );
  }

  let outcomes: string[] | undefined;
  if (raw.outcomes !== undefined) {
    if (!Array.isArray(raw.outcomes) || raw.outcomes.some((item) => typeof item !== "string" || !item.trim())) {
      throw new WorkflowStoreError(`Recipe #${recipeIndex + 1} step "${id}" outcomes must be an array of non-empty strings`);
    }
    outcomes = raw.outcomes.map((item: string) => item.trim());
  }

  let maxAutoReturns: number | undefined;
  if (raw.maxAutoReturns !== undefined) {
    if (typeof raw.maxAutoReturns !== "number" || !Number.isInteger(raw.maxAutoReturns) || raw.maxAutoReturns < 0 || raw.maxAutoReturns > 5) {
      throw new WorkflowStoreError(`Recipe #${recipeIndex + 1} step "${id}" maxAutoReturns must be an integer between 0 and 5`);
    }
    maxAutoReturns = raw.maxAutoReturns;
  }
  const gateFlags: Record<string, boolean> = {};
  for (const key of ["strictAcceptance", "blockUnfulfilledBlueprint", "volumeGoalReminder"] as const) {
    const flag: unknown = raw[key];
    if (flag !== undefined && typeof flag !== "boolean") {
      throw new WorkflowStoreError(`Recipe #${recipeIndex + 1} step "${id}" ${key} must be a boolean`);
    }
    if (typeof flag === "boolean") gateFlags[key] = flag;
  }

  return {
    id,
    kind,
    label,
    enabled,
    ...(outcomes !== undefined ? { outcomes } : {}),
    ...(maxAutoReturns !== undefined ? { maxAutoReturns } : {}),
    ...gateFlags,
    ...(executionMode !== undefined ? { executionMode } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    ...(agentRef !== undefined ? { agentRef } : {}),
    ...(modelOverride !== undefined ? { modelOverride } : {}),
    ...(thinkingEffort !== undefined ? { thinkingEffort } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(knowledgeScope !== undefined ? { knowledgeScope } : {}),
    ...(artifactPort !== undefined ? { artifactPort } : {}),
    ...(customPrompt !== undefined ? { customPrompt } : {}),
    ...(parallelSubagents !== undefined ? { parallelSubagents } : {}),
    ...(requiresApproval !== undefined ? { requiresApproval } : {}),
    ...(approver !== undefined ? { approver } : {}),
    ...(onFailure !== undefined ? { onFailure } : {}),
  };
}

const NODE_TYPES = new Set(["start", "end", "step", "join", "runner", "gate"]);
const EDGE_KINDS = new Set(["next", "reject"]);
const RECIPE_STATUSES = new Set(["draft", "published"]);

const GATE_APPROVERS = new Set(["author", "narrator", "auto"]);

function validateArtifactPorts(raw: unknown, at: string): readonly WorkflowArtifactPort[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new WorkflowStoreError(`${at} artifact ports must be an array`);
  }
  const ports: WorkflowArtifactPort[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isPlainObject(item) || typeof item.id !== "string" || !item.id.trim()) {
      throw new WorkflowStoreError(`${at} artifact ports must have non-empty ids`);
    }
    const id = item.id.trim();
    if (seen.has(id)) throw new WorkflowStoreError(`${at} has duplicate artifact port id "${id}"`);
    seen.add(id);
    if (item.mediaType !== undefined && (typeof item.mediaType !== "string" || !WORKFLOW_ARTIFACT_MEDIA_TYPES.includes(item.mediaType as WorkflowArtifactPort["mediaType"] & string))) {
      throw new WorkflowStoreError(`${at} port "${id}" has invalid mediaType "${String(item.mediaType)}"`);
    }
    ports.push({
      id,
      ...(typeof item.label === "string" && item.label.trim() ? { label: item.label.trim() } : {}),
      ...(typeof item.mediaType === "string" && item.mediaType.trim() ? { mediaType: item.mediaType as WorkflowArtifactPort["mediaType"] } : {}),
      ...(typeof item.required === "boolean" ? { required: item.required } : {}),
    });
  }
  return ports;
}

function validateExecutableOutcomes(raw: unknown, at: string): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string" || !item.trim())) {
    throw new WorkflowStoreError(`${at} outcomes must be an array of non-empty strings`);
  }
  return raw.map((item: string) => item.trim());
}

/** 执行器节点（runner）：字段枚举校验，端口结构校验。 */
function validateRunnerNode(raw: Record<string, unknown>, index: number, nodeIndex: number, seen: Set<string>): WorkflowRunnerNode {
  const id = requireText(raw.id, `Recipe #${index + 1} node #${nodeIndex + 1} requires a non-empty id`);
  if (seen.has(id)) throw new WorkflowStoreError(`Recipe #${index + 1} has duplicate node id: "${id}"`);
  seen.add(id);
  const label = requireText(raw.label, `Recipe #${index + 1} node "${id}" requires a non-empty label`);
  if (typeof raw.runnerKind !== "string" || !WORKFLOW_RUNNER_KINDS.includes(raw.runnerKind as WorkflowRunnerNode["runnerKind"])) {
    throw new WorkflowStoreError(`Recipe #${index + 1} node "${id}" has invalid runnerKind: "${String(raw.runnerKind)}"`);
  }
  const at = `Recipe #${index + 1} node "${id}"`;
  const commandOrTool = typeof raw.commandOrTool === "string" && raw.commandOrTool.trim() ? raw.commandOrTool.trim() : undefined;
  if (raw.commandOrTool !== undefined && !commandOrTool) {
    throw new WorkflowStoreError(`${at} commandOrTool must be a non-empty string`);
  }
  const inputPorts = validateArtifactPorts(raw.inputPorts, at);
  const outputPorts = validateArtifactPorts(raw.outputPorts, at);
  const outcomes = validateExecutableOutcomes(raw.outcomes, at);
  if (raw.config !== undefined && !isPlainObject(raw.config)) {
    throw new WorkflowStoreError(`${at} config must be an object`);
  }
  const enabled = raw.enabled === undefined ? undefined : typeof raw.enabled === "boolean" ? raw.enabled : undefined;
  if (raw.enabled !== undefined && enabled === undefined) {
    throw new WorkflowStoreError(`${at} enabled must be a boolean`);
  }
  let onFailure: NovelWorkflowStepOnFailure | undefined;
  if (raw.onFailure !== undefined) {
    if (typeof raw.onFailure !== "string" || !ALLOWED_FAILURE_ACTIONS.has(raw.onFailure as NovelWorkflowStepOnFailure)) {
      throw new WorkflowStoreError(`${at} has invalid onFailure: "${String(raw.onFailure)}"`);
    }
    onFailure = raw.onFailure as NovelWorkflowStepOnFailure;
  }
  let maxAutoReturns: number | undefined;
  if (raw.maxAutoReturns !== undefined) {
    if (typeof raw.maxAutoReturns !== "number" || !Number.isInteger(raw.maxAutoReturns) || raw.maxAutoReturns < 0 || raw.maxAutoReturns > 5) {
      throw new WorkflowStoreError(`${at} maxAutoReturns must be an integer between 0 and 5`);
    }
    maxAutoReturns = raw.maxAutoReturns;
  }
  return {
    id,
    type: "runner",
    label,
    runnerKind: raw.runnerKind as WorkflowRunnerNode["runnerKind"],
    ...(commandOrTool !== undefined ? { commandOrTool } : {}),
    ...(inputPorts !== undefined ? { inputPorts } : {}),
    ...(outputPorts !== undefined ? { outputPorts } : {}),
    ...(raw.config !== undefined ? { config: raw.config as Record<string, unknown> } : {}),
    ...(outcomes !== undefined ? { outcomes } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(onFailure !== undefined ? { onFailure } : {}),
    ...(maxAutoReturns !== undefined ? { maxAutoReturns } : {}),
  };
}

/** 门禁节点（gate）：字段枚举校验。 */
function validateGateNode(raw: Record<string, unknown>, index: number, nodeIndex: number, seen: Set<string>): WorkflowGateNode {
  const id = requireText(raw.id, `Recipe #${index + 1} node #${nodeIndex + 1} requires a non-empty id`);
  if (seen.has(id)) throw new WorkflowStoreError(`Recipe #${index + 1} has duplicate node id: "${id}"`);
  seen.add(id);
  const label = requireText(raw.label, `Recipe #${index + 1} node "${id}" requires a non-empty label`);
  const at = `Recipe #${index + 1} node "${id}"`;
  let approver: WorkflowGateNode["approver"];
  if (raw.approver !== undefined) {
    if (typeof raw.approver !== "string" || !GATE_APPROVERS.has(raw.approver)) {
      throw new WorkflowStoreError(`${at} has invalid approver: "${String(raw.approver)}"`);
    }
    approver = raw.approver as WorkflowGateNode["approver"];
  }
  const conditionExpr = typeof raw.conditionExpr === "string" && raw.conditionExpr.trim() ? raw.conditionExpr : undefined;
  if (raw.conditionExpr !== undefined && typeof raw.conditionExpr !== "string") {
    throw new WorkflowStoreError(`${at} conditionExpr must be a string`);
  }
  const outcomes = validateExecutableOutcomes(raw.outcomes, at);
  const enabled = raw.enabled === undefined ? undefined : typeof raw.enabled === "boolean" ? raw.enabled : undefined;
  if (raw.enabled !== undefined && enabled === undefined) {
    throw new WorkflowStoreError(`${at} enabled must be a boolean`);
  }
  return {
    id,
    type: "gate",
    label,
    ...(conditionExpr !== undefined ? { conditionExpr } : {}),
    ...(outcomes !== undefined ? { outcomes } : {}),
    ...(approver !== undefined ? { approver } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
  };
}

function requireText(value: unknown, message: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new WorkflowStoreError(message);
  return text;
}

function validateResultAndRetries(item: Record<string, unknown>, id: string) {
  if (
    typeof item.resultStrategy !== "string" ||
    !ALLOWED_RESULT_STRATEGIES.has(item.resultStrategy as NovelWorkflowResultStrategy)
  ) {
    throw new WorkflowStoreError(`Recipe "${id}" has invalid resultStrategy: "${String(item.resultStrategy)}"`);
  }
  if (
    typeof item.maxRetries !== "number" ||
    !Number.isInteger(item.maxRetries) ||
    item.maxRetries < 0 ||
    item.maxRetries > 10
  ) {
    throw new WorkflowStoreError(`Recipe "${id}" maxRetries must be an integer between 0 and 10`);
  }
  return { resultStrategy: item.resultStrategy as NovelWorkflowResultStrategy, maxRetries: item.maxRetries };
}

/** 线性方案（旧文件）：按原规则校验后转成等价的图。 */
function normalizeLegacyRecipe(item: Record<string, unknown>, index: number, id: string): WorkflowGraphRecipe {
  const name = requireText(item.name, `Recipe "${id}" requires a non-empty name`);
  const commandId = requireText(item.commandId, `Recipe "${id}" requires a non-empty commandId`);
  if (!Array.isArray(item.steps) || item.steps.length === 0) {
    throw new WorkflowStoreError(`Recipe "${id}" must contain at least one step`);
  }
  const seenStepIds = new Set<string>();
  const steps: NovelWorkflowStep[] = item.steps.map((step, stepIndex) => validateStep(step, index, stepIndex, seenStepIds));
  if (typeof item.requireFinalApproval !== "boolean") {
    throw new WorkflowStoreError(`Recipe "${id}" requireFinalApproval must be a boolean`);
  }
  const genre = typeof item.genre === "string" ? item.genre.trim() : undefined;
  return linearRecipeToGraph({
    id,
    name,
    commandId,
    description: typeof item.description === "string" ? item.description : "",
    ...(genre !== undefined ? { genre } : {}),
    steps,
    requireFinalApproval: item.requireFinalApproval,
    ...validateResultAndRetries(item, id),
  });
}

function validateNode(raw: unknown, index: number, nodeIndex: number, seen: Set<string>): WorkflowGraphNode {
  if (!isPlainObject(raw)) throw new WorkflowStoreError(`Recipe #${index + 1} node #${nodeIndex + 1} must be an object`);
  if (typeof raw.type !== "string" || !NODE_TYPES.has(raw.type)) {
    throw new WorkflowStoreError(`Recipe #${index + 1} node #${nodeIndex + 1} has invalid type: "${String(raw.type)}"`);
  }
  if (raw.type === "step") {
    const step = validateStep(raw, index, nodeIndex, seen);
    return { ...step, type: "step" } as WorkflowStepNode;
  }
  if (raw.type === "runner") return validateRunnerNode(raw, index, nodeIndex, seen);
  if (raw.type === "gate") return validateGateNode(raw, index, nodeIndex, seen);
  const id = requireText(raw.id, `Recipe #${index + 1} node #${nodeIndex + 1} requires a non-empty id`);
  if (seen.has(id)) throw new WorkflowStoreError(`Recipe #${index + 1} has duplicate node id: "${id}"`);
  seen.add(id);
  const label = requireText(raw.label, `Recipe #${index + 1} node "${id}" requires a non-empty label`);
  return { id, type: raw.type, label } as WorkflowGraphNode;
}

function validateEdge(raw: unknown, index: number, edgeIndex: number, seen: Set<string>): WorkflowGraphEdge {
  if (!isPlainObject(raw)) throw new WorkflowStoreError(`Recipe #${index + 1} edge #${edgeIndex + 1} must be an object`);
  const id = requireText(raw.id, `Recipe #${index + 1} edge #${edgeIndex + 1} requires a non-empty id`);
  if (seen.has(id)) throw new WorkflowStoreError(`Recipe #${index + 1} has duplicate edge id: "${id}"`);
  seen.add(id);
  const source = requireText(raw.source, `Recipe #${index + 1} edge "${id}" requires a source`);
  const target = requireText(raw.target, `Recipe #${index + 1} edge "${id}" requires a target`);
  const kind = raw.kind ?? "next";
  if (typeof kind !== "string" || !EDGE_KINDS.has(kind)) {
    throw new WorkflowStoreError(`Recipe #${index + 1} edge "${id}" has invalid kind: "${String(kind)}"`);
  }
  const outcome = typeof raw.outcome === "string" && raw.outcome.trim() ? raw.outcome.trim() : undefined;
  return { id, source, target, kind: kind as WorkflowGraphEdge["kind"], ...(outcome !== undefined ? { outcome } : {}) };
}

function validateLayout(raw: unknown): WorkflowGraphRecipe["layout"] | undefined {
  if (!isPlainObject(raw) || !isPlainObject(raw.positions)) return undefined;
  const positions: Record<string, WorkflowNodePosition> = {};
  for (const [id, position] of Object.entries(raw.positions)) {
    if (isPlainObject(position) && Number.isFinite(position.x) && Number.isFinite(position.y)) {
      positions[id] = { x: Number(position.x), y: Number(position.y) };
    }
  }
  // 作者拖过的节点（自动排版不移动）；只保留有位置的 id。
  const pinned = Array.isArray(raw.pinned)
    ? [...new Set(raw.pinned.filter((id): id is string => typeof id === "string" && id in positions))]
    : [];
  return pinned.length > 0 ? { positions, pinned } : { positions };
}

/** 图结构方案：校验字段与枚举；已发布的方案还必须通过结构检查。 */
function normalizeGraphRecipe(item: Record<string, unknown>, index: number, id: string): WorkflowGraphRecipe {
  const name = requireText(item.name, `Recipe "${id}" requires a non-empty name`);
  const commandId = requireText(item.commandId, `Recipe "${id}" requires a non-empty commandId`);
  const status = item.status ?? "draft";
  if (typeof status !== "string" || !RECIPE_STATUSES.has(status)) {
    throw new WorkflowStoreError(`Recipe "${id}" has invalid status: "${String(status)}"`);
  }
  const revision = item.revision ?? 0;
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0) {
    throw new WorkflowStoreError(`Recipe "${id}" revision must be a non-negative integer`);
  }
  if (!Array.isArray(item.nodes)) throw new WorkflowStoreError(`Recipe "${id}" nodes must be an array`);
  if (!Array.isArray(item.edges)) throw new WorkflowStoreError(`Recipe "${id}" edges must be an array`);
  const seenNodes = new Set<string>();
  const nodes = item.nodes.map((node, nodeIndex) => validateNode(node, index, nodeIndex, seenNodes));
  const seenEdges = new Set<string>();
  const edges = item.edges.map((edge, edgeIndex) => validateEdge(edge, index, edgeIndex, seenEdges));
  const genre = typeof item.genre === "string" ? item.genre.trim() : undefined;
  const createdBy =
    item.createdBy === "author" || item.createdBy === "narrator" || item.createdBy === "evolution"
      ? item.createdBy
      : undefined;
  const scope: WorkflowRunScope | undefined =
    item.scope === "book" || item.scope === "workspace" ? item.scope : undefined;
  const executionPolicy: WorkflowExecutionPolicy | undefined =
    item.executionPolicy === "auto" || item.executionPolicy === "plan-then-run" ? item.executionPolicy : undefined;
  let inputSchema: WorkflowInputField[] | undefined;
  if (Array.isArray(item.inputSchema)) {
    inputSchema = item.inputSchema
      .filter((entry): entry is Record<string, unknown> => isPlainObject(entry) && typeof entry.name === "string" && entry.name.trim().length > 0)
      .map((entry) => ({
        name: (entry.name as string).trim(),
        label: typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : (entry.name as string).trim(),
        type:
          entry.type === "number" || entry.type === "boolean" || entry.type === "chapter" || entry.type === "chapter-range"
            ? entry.type
            : "string",
        ...(typeof entry.required === "boolean" ? { required: entry.required } : {}),
        ...(typeof entry.defaultValue === "string" || typeof entry.defaultValue === "number" || typeof entry.defaultValue === "boolean"
          ? { defaultValue: entry.defaultValue }
          : {}),
        ...(typeof entry.description === "string" && entry.description.trim() ? { description: entry.description.trim() } : {}),
      }));
  }
  const layout = validateLayout(item.layout);
  const recipe: WorkflowGraphRecipe = {
    schemaVersion: WORKFLOW_GRAPH_SCHEMA_VERSION,
    id,
    name,
    commandId,
    description: typeof item.description === "string" ? item.description : "",
    ...(genre !== undefined ? { genre } : {}),
    status: status as WorkflowGraphRecipe["status"],
    revision,
    ...(createdBy !== undefined ? { createdBy } : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(executionPolicy !== undefined ? { executionPolicy } : {}),
    ...(inputSchema !== undefined ? { inputSchema } : {}),
    nodes,
    edges,
    ...validateResultAndRetries(item, id),
    ...(layout !== undefined ? { layout } : {}),
  };
  if (recipe.status === "published") assertPublishable(recipe);
  return recipe;
}

/** 已发布的方案必须能运行：结构问题清零。 */
export function assertPublishable(recipe: WorkflowGraphRecipe): void {
  const issues = checkWorkflowGraph(recipe);
  if (issues.length === 0) return;
  const first = issues[0]!.explanation;
  throw explained("graph-invalid", 400, {
    what: `「${recipe.name}」还有 ${issues.length} 处结构问题，不能发布：${first.what}`,
    why: first.why,
    action: `${first.action}；也可以先存为草稿`,
  });
}

/**
 * 校验并规范化工作流方案列表。新旧两种格式都接受：
 * - 线性方案（含 steps）：按原规则校验后转成等价的图；
 * - 图结构方案（schemaVersion 2）：校验节点、连线与发布条件。
 * 返回值一律是图结构。限制枚举与唯一 ID，同时保留用户合法的自定义值（自定义代理/模型/提示词/工具）。
 */
export function validateWorkflowRecipes(raw: unknown): NovelWorkflowRecipe[] {
  if (!Array.isArray(raw)) {
    throw new WorkflowStoreError("Workflow recipes payload must be an array");
  }
  if (raw.length === 0) {
    throw new WorkflowStoreError("Workflow recipes must not be empty");
  }
  const seenRecipeIds = new Set<string>();
  return raw.map((item, index) => {
    if (!isPlainObject(item)) throw new WorkflowStoreError(`Recipe #${index + 1} must be an object`);
    const id = requireText(item.id, `Recipe #${index + 1} requires a non-empty id`);
    if (seenRecipeIds.has(id)) throw new WorkflowStoreError(`Duplicate recipe id found: "${id}"`);
    seenRecipeIds.add(id);
    const legacy = Array.isArray(item.steps) && item.nodes === undefined;
    return legacy ? normalizeLegacyRecipe(item, index, id) : normalizeGraphRecipe(item, index, id);
  });
}

/**
 * 读取指定作品的工作流方案列表（单一权威源：story/workflows/<id>.json 账本 + 出厂预设）。
 * - 首次遇到旧文件 story/workflow_recipes.json 时自动无损迁移并留 .migrated.bak；
 * - 坏文件直接抛出 WorkflowStoreError，绝不静默覆盖真实数据。
 */
export async function readWorkflowRecipes(
  bookRoot: string,
): Promise<readonly NovelWorkflowRecipe[]> {
  const views = await listWorkflowRecipeViews(bookRoot);
  return views.map((view) => view.current);
}

/**
 * 批量保存工作流方案列表（兼容既有调用方）：逐条写入账本目录，清理未在列表中的自定义账本。
 */
export async function saveWorkflowRecipes(
  bookRoot: string,
  recipes: readonly unknown[],
): Promise<readonly NovelWorkflowRecipe[]> {
  const validated = validateWorkflowRecipes(recipes);
  const incomingIds = new Set(validated.map((r) => r.id));
  const existingViews = await listWorkflowRecipeViews(bookRoot);
  for (const view of existingViews) {
    if (!view.isBuiltin && !incomingIds.has(view.id)) {
      await deleteWorkflowRecipeLedger(bookRoot, view.id);
    }
  }
  const saved: NovelWorkflowRecipe[] = [];
  for (const recipe of validated) {
    const result = await saveWorkflowRecipeToLedger(bookRoot, recipe, {
      createdBy: recipe.createdBy ?? "author",
    });
    saved.push(result.view.current);
  }
  return saved;
}

export interface SaveWorkflowRecipeOptions {
  /** 调用方看到的修订号（ledgerRevision）；与账本不一致时返回 409（新建或首次改出厂版传 0）。 */
  readonly expectedRevision: number;
  readonly createdBy?: "author" | "narrator" | "evolution";
  readonly narratorId?: string;
  readonly note?: string;
  readonly label?: string;
  readonly createNewVersion?: boolean;
}

/**
 * 保存单个方案到版本账本：
 * - 出厂方案首次修改自动落账本 rev 1（id 不变、不派生副本）；
 * - expectedRevision 与账本 ledgerRevision 不一致返回 409。
 */
export async function saveWorkflowRecipe(
  bookRoot: string,
  raw: unknown,
  options: SaveWorkflowRecipeOptions,
): Promise<NovelWorkflowRecipe> {
  const result = await saveWorkflowRecipeToLedger(bookRoot, raw, {
    expectedRevision: options.expectedRevision,
    ...(options.createdBy ? { createdBy: options.createdBy } : {}),
    ...(options.narratorId ? { narratorId: options.narratorId } : {}),
    ...(options.note !== undefined ? { note: options.note } : {}),
    ...(options.label !== undefined ? { label: options.label } : {}),
    ...(options.createNewVersion ? { createNewVersion: true } : {}),
  });
  return result.view.current;
}

/** 删除单个方案账本（自定义删除，内置恢复出厂态）；expectedRevision 规则同保存。 */
export async function deleteWorkflowRecipe(
  bookRoot: string,
  recipeId: string,
  options: SaveWorkflowRecipeOptions,
): Promise<void> {
  const views = await listWorkflowRecipeViews(bookRoot);
  if (views.length <= 1) {
    throw explained("last-recipe", 400, {
      what: "这是最后一个工作流方案",
      why: "作品至少要保留一个方案，「工作流」页才能启动运行",
      action: "先新建一个方案，再删除这个",
    });
  }
  await deleteWorkflowRecipeLedger(bookRoot, recipeId, {
    expectedRevision: options.expectedRevision,
  });
}
