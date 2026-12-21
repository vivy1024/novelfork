/**
 * 工序上的三道写作门禁开关：严格验收 / 没写到也拦 / 写前提示本卷目标。
 * 每道门三态：跟随本书设置（不存字段）/ 开 / 关。工序开关优先于本书设置，见 engine/workflows/writing-gates.ts。
 */

import type { WorkflowStepNode } from "../../../engine/workflows/workflow-graph.js";
import type { WritingGateKey } from "../../../engine/workflows/writing-gates.js";

type GateChoice = "inherit" | "on" | "off";

interface GateCopy {
  readonly key: WritingGateKey;
  readonly title: string;
  readonly what: string;
  readonly inheritNote: string;
}

/** 落盘工序上的两道门。 */
export const PERSIST_GATES: readonly GateCopy[] = [
  {
    key: "strictAcceptance",
    title: "严格验收",
    what: "开：章节入库时，审计查出严重问题、或正文碰了蓝图禁区，就不让这章进书，先改再交。关：照样入库，只给修改建议。",
    inheritNote: "跟随本书设置；本书没设过时，工作流入库默认按开处理。",
  },
  {
    key: "blockUnfulfilledBlueprint",
    title: "没写到也拦",
    what: "开：蓝图里定好要写的内容（每场结果、情绪转折、要交代的信息、章末钩子等）没写到，也不让这章进书。关：没写到只提醒补写。",
    inheritNote: "跟随本书设置（默认关）。",
  },
];

/** 写前工序上的提示门。 */
export const BEFORE_WRITING_GATES: readonly GateCopy[] = [
  {
    key: "volumeGoalReminder",
    title: "写前提示「本卷目标」",
    what: "开：动笔前把这一卷要达成的目标、主线节点和本章在卷里的位置放进写作资料最前面，让这章别跑偏。关：不额外提示。",
    inheritNote: "跟随本书设置（默认关）。",
  },
];

function choiceOf(step: WorkflowStepNode, key: WritingGateKey): GateChoice {
  const value = step[key];
  return value === true ? "on" : value === false ? "off" : "inherit";
}

export function WritingGateFields({
  step,
  gates,
  editable,
  onUpdate,
}: {
  step: WorkflowStepNode;
  gates: readonly GateCopy[];
  editable: boolean;
  onUpdate: (patch: Record<string, unknown>) => void;
}) {
  return (
    <fieldset className="space-y-2" data-testid="writing-gate-fields">
      <legend className="text-2xs text-muted-foreground">写作门禁（这道工序上的设置优先于本书设置）</legend>
      {gates.map((gate) => {
        const choice = choiceOf(step, gate.key);
        return (
          <label key={gate.key} className="flex flex-col gap-1 text-xs text-foreground" data-testid={`writing-gate-${gate.key}`}>
            <span className="flex min-h-8 items-center justify-between gap-2">
              <span>{gate.title}</span>
              <select
                aria-label={gate.title}
                value={choice}
                disabled={!editable}
                onChange={(event) => {
                  const next = event.target.value as GateChoice;
                  onUpdate({ [gate.key]: next === "inherit" ? null : next === "on" });
                }}
                className="min-h-8 rounded border bg-background px-2 py-1 text-xs text-foreground outline-none focus:border-primary disabled:opacity-60"
              >
                <option value="inherit">跟随本书设置</option>
                <option value="on">开</option>
                <option value="off">关</option>
              </select>
            </span>
            <span className="block text-2xs text-muted-foreground">
              {gate.what}
              {choice === "inherit" ? ` 现在：${gate.inheritNote}` : ""}
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}
