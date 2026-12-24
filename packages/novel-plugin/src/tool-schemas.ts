/**
 * Novel tool inputSchema definitions — the single source of truth for the 25 novel tools.
 *
 * 按全量常驻级轻量原则设计：
 * - 去除重复声明的嵌套结构与历史废弃兼容字段
 * - 所有工具按领域聚合，宿主注入的 bookId 会在 toRuntimeInputSchema 中剥离，不暴露给模型
 */

export type ToolInputSchema = {
  readonly type: "object";
  readonly properties: Record<string, unknown>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
};

function stringSchema(description: string): Record<string, unknown> {
  return { type: "string", description };
}

function relativeBookFileSchema(description: string): Record<string, unknown> {
  return {
    type: "string",
    pattern: "^(?![/\\\\])(?![A-Za-z]:)(?!.*(?:^|[/\\\\])\\.\\.(?:[/\\\\]|$)).+$",
    description,
  };
}

function enumSchema(values: readonly string[], description: string): Record<string, unknown> {
  return { type: "string", enum: values, description };
}

function numberSchema(description: string): Record<string, unknown> {
  return { type: "number", description };
}

function booleanSchema(description: string): Record<string, unknown> {
  return { type: "boolean", description };
}

function arraySchema(description: string, items: Record<string, unknown> = { type: "object" }): Record<string, unknown> {
  return { type: "array", description, items };
}

const memoryKindSchema = enumSchema(["fact", "event", "log", "vector"], "条目类型：fact | event | log | vector。");
const eventStatusSchema = enumSchema(["pending", "applied", "rejected"], "事件状态：pending | applied | rejected。");
const factLayerSchema = enumSchema(["canon", "dynamic", "reference"], "事实层：canon | dynamic | reference。");

const chapterRangeSchema = {
  type: "object",
  properties: {
    from: numberSchema("起始章节号（含）。"),
    to: numberSchema("结束章节号（含）。"),
  },
  additionalProperties: false,
};

/** 地图共享常量：尺度枚举、图种枚举、坐标对象、叠层对象（地图写法的完整说明见内置技能 nf-world-map）。 */
const MAP_SCALE_TIERS = ["galaxy", "star-system", "planet", "continent", "region", "city", "site"] as const;
const MAP_KINDS = ["star-map-3d", "planet-3d", "terrain-2d", "picture-2d", "sketch-2d"] as const;
const MAP_POS_PROPERTIES = {
  u: numberSchema("2D 横坐标（0–1，原点左上）。"),
  v: numberSchema("2D 纵坐标（0–1，原点左上）。"),
  lat: numberSchema("星球纬度（-85 到 85）。"),
  lon: numberSchema("星球经度（-180 到 180）。"),
  x: numberSchema("星图 X 坐标。"),
  y: numberSchema("星图 Y 坐标。"),
  z: numberSchema("星图 Z 坐标。"),
};
const mapPosSchema = (description: string): Record<string, unknown> => ({
  type: "object",
  description,
  properties: MAP_POS_PROPERTIES,
  additionalProperties: false,
});
const mapStackSchema = (description: string): Record<string, unknown> => ({
  type: "object",
  description,
  properties: {
    order: numberSchema("叠层序号（地表 0，地下负整数，秘境/洞天正整数）。"),
    layerKind: enumSchema(["surface", "underground", "secret-realm", "cave-heaven", "pocket-space", "orbit", "custom"], "叠层类别。"),
    label: stringSchema("叠层标签名（如「地表」「秘境」）。"),
    sealed: booleanSchema("是否封锁秘境（true 时须登记 passage 通道进入）。"),
  },
  required: ["order", "layerKind", "label"],
  additionalProperties: false,
});

/** 伏笔条目的可选结构化字段（可不填）。 */
const foreshadowFieldProperties = {
  triggerCondition: stringSchema("伏笔触发条件（一句话）。"),
  triggerKeywords: arraySchema("伏笔触发词（人物/物件/地点）。", { type: "string" }),
  targetRange: stringSchema("预定回收章或区间，如 \"120\" 或 \"120-140\"。"),
  payoffConstraint: stringSchema("回收时必须成立的条件。"),
  importance: enumSchema(["low", "med", "high"], "伏笔分量：low | med | high。"),
};

const sceneSpecSchema = {
  type: "object",
  description: "结构化写作蓝图（高密度施工控制卡）。",
  properties: {
    chapter: numberSchema("目标章节号。"),
    title: stringSchema("章节标题。"),
    wordTarget: numberSchema("目标字数。"),
    protagonistGoal: stringSchema("主角本章目标（必填）：一句话说清主角要达成什么，是蓝图与正文的因果轴心。"),
    engineRole: enumSchema(["payoff", "buildup", "upgrade", "pivot"], "本章爽感引擎角色：payoff | buildup | upgrade | pivot。"),
    contractCheck: {
      type: "object",
      description: "因果权与结算权归属自检（可选）。",
      properties: {
        agencyOwner: stringSchema("推动核心破局的主导者。"),
        payoffOwner: stringSchema("核心收益/爽感归属者。"),
      },
      additionalProperties: false,
    },
    beatBudget: arraySchema("情节点字数预算：密点展开、疏点带过，总和覆盖整章。", {
      type: "object",
      properties: {
        summary: stringSchema("这一拍具体发生什么。"),
        density: enumSchema(["dense", "normal", "sparse"], "密度：dense | normal | sparse。"),
        words: numberSchema("分配字数。"),
        function: stringSchema("功能标签（可选）。"),
      },
      required: ["summary", "density", "words"],
      additionalProperties: false,
    }),
    scenes: arraySchema("场景列表。", {
      type: "object",
      properties: {
        characters: arraySchema("出场角色。", { type: "string" }),
        location: stringSchema("具体地点。"),
        conflict: stringSchema("核心冲突。"),
        mood: stringSchema("情绪基调。"),
        outcome: stringSchema("场景结果。"),
        hooks_used: arraySchema("回收的伏笔。", { type: "string" }),
        hooks_planted: arraySchema("新增的伏笔。", { type: "string" }),
        sceneMode: enumSchema(["active", "reactive"], "场景模式：active 主动场 | reactive 被动场。"),
        valueTurn: {
          type: "object",
          description: "起止价值电荷翻转（避免非事件场）。",
          properties: {
            from: stringSchema("开场价值状态。"),
            to: stringSchema("收尾价值状态。"),
          },
          required: ["from", "to"],
          additionalProperties: false,
        },
        expectationGap: {
          type: "object",
          description: "主观期望与客观结果的戏剧鸿沟。",
          properties: {
            expectation: stringSchema("视点角色预期结果。"),
            reality: stringSchema("实际遭遇的相反或升级阻力。"),
          },
          required: ["expectation", "reality"],
          additionalProperties: false,
        },
        entryPoint: stringSchema("最后时刻深切入点（跳过寒暄过场，从哪一冲突瞬间起戏）。"),
        infoMode: enumSchema(["suspense", "mystery", "irony"], "信息差模式：suspense | mystery | irony。"),
        microBeats: arraySchema("场内因果小节拍（A→B→C）。", { type: "string" }),
        infoPayloads: arraySchema("本场必须交付的具体信息增量/物证/规则细节。", { type: "string" }),
        reactionPairs: arraySchema("关键动作与在场配角差异化反应对。", {
          type: "object",
          properties: {
            action: stringSchema("关键动作或信息抛出。"),
            reactions: stringSchema("配角差异化即时反应。"),
          },
          required: ["action", "reactions"],
          additionalProperties: false,
        }),
        premiseFit: {
          type: "object",
          description: "戏源标注：这场戏的骨架从哪里来，防止换皮不换骨。",
          properties: {
            source: enumSchema(["premise", "mechanism", "borrowed"], "戏源：premise 本书前提推导 | mechanism 本书机制卡 | borrowed 借骨（必须写 borrowedFrom）。"),
            trace: stringSchema("推导链：这个场为什么只能这么打。"),
            borrowedFrom: stringSchema("借骨来源（borrowed 时必填）：借自哪本书/哪类桥段。"),
          },
          required: ["source", "trace"],
          additionalProperties: false,
        },
        readerEffect: stringSchema("读者感受目标：这场戏要让读者感到什么（爽/悬/虐/惊等具体预期）。"),
        forbid: arraySchema("本场禁区（严禁提前泄露的底牌或失真行为）。", { type: "string" }),
        gaps: arraySchema("规划留白（动机/细节/节奏的真实答案）。", {
          type: "object",
          properties: {
            kind: enumSchema(["motivation", "detail", "pacing"], "类别：motivation | detail | pacing。"),
            gap: stringSchema("缺口问题。"),
            answer: stringSchema("真实答案。"),
          },
          required: ["kind", "gap", "answer"],
          additionalProperties: false,
        }),
      },
      required: ["characters", "location", "conflict", "outcome"],
      additionalProperties: false,
    }),
    constraints: arraySchema("写作约束。", { type: "string" }),
  },
  required: ["chapter", "title", "wordTarget", "protagonistGoal", "scenes", "constraints"],
  additionalProperties: false,
};

const jingweiSourceRefSchema = {
  type: "object",
  properties: { chapterNumber: numberSchema("章节号。"), excerpt: stringSchema("摘录。") },
  required: ["chapterNumber", "excerpt"],
  additionalProperties: false,
};

/** 经纬动态字段对象（提供常见参考字段避免空 OBJECT 触发网关占位改写，同时保留 additionalProperties: true 允许自由键值）。 */
const openFieldsObjectSchema = (description: string): Record<string, unknown> => ({
  type: "object",
  description,
  properties: {
    status: stringSchema("状态值（可选，如 active / planted / paid_off）。"),
    phase: stringSchema("阶段或境界（可选）。"),
    summary: stringSchema("简短说明（可选）。"),
    notes: stringSchema("补充备注（可选）。"),
  },
  additionalProperties: true,
});

/** 批量写入的单条经纬设定项：键名与顶层参数同义，description 从简（服务端完整校验）。 */
const jingweiBatchEntrySchema = {
  type: "object",
  description: "单条经纬设定项，字段含义同顶层同名参数。",
  properties: {
    action: enumSchema(["create", "update", "delete", "retire"], "操作（默认 create/update）。"),
    title: stringSchema("条目标题。"),
    contentMd: stringSchema("正文 Markdown。"),
    summaryMd: stringSchema("短摘要。"),
    category: stringSchema("经纬分类。"),
    layer: enumSchema(["canon", "dynamic", "reference"], "数据层（默认 dynamic）。"),
    aliases: arraySchema("别名。", { type: "string" }),
    tags: arraySchema("标签。", { type: "string" }),
    visibility: enumSchema(["global", "tracked", "nested"], "可见性（默认 tracked）。"),
    relatedEntryIds: arraySchema("关联条目 ID。", { type: "string" }),
    entryId: stringSchema("条目 ID（update/delete/retire）。"),
    entryKey: stringSchema("条目唯一键。"),
    mode: enumSchema(["overwrite", "append"], "写入模式（默认 overwrite）。"),
    confirmCanonEdit: booleanSchema("修改或退役 canon 时必须为 true。"),
    reason: stringSchema("变更原因（canon/rules/retire 必填）。"),
    source: stringSchema("设定来源。"),
    evidence: stringSchema("证据摘录。"),
    status: enumSchema(["draft", "confirmed", "needs-review"], "条目状态。"),
    sourceRefs: arraySchema("证据来源数组。", jingweiSourceRefSchema),
    fields: openFieldsObjectSchema("结构化字段对象（可选）。"),
    fieldsJson: stringSchema("fields 的 JSON 字符串形式。"),
  },
  additionalProperties: false,
};

const endgameReserveSchema = {
  type: "object",
  description: "终局储备（全书级底牌与升级台阶账，action=set 可选）。",
  properties: {
    trumpCards: arraySchema("一次性底牌列表（宿敌/真相/金手指上限等）。", {
      type: "object",
      properties: {
        id: stringSchema("底牌 ID。"),
        kind: enumSchema(
          ["arch-enemy", "ultimate-truth", "power-ceiling", "identity-end", "emotion-end"],
          "底牌类别：arch-enemy | ultimate-truth | power-ceiling | identity-end | emotion-end。",
        ),
        name: stringSchema("底牌名称。"),
        unlockAtVolume: numberSchema("最早允许动用的卷序号（1 起）。"),
        spentAtVolume: numberSchema("已动用于第几卷（未动用可省略）。"),
        notes: stringSchema("备注（可选）。"),
      },
      required: ["id", "kind", "name", "unlockAtVolume"],
      additionalProperties: false,
    }),
    ladders: arraySchema("递进升级台阶列表（境界/势力/资源阶梯）。", {
      type: "object",
      properties: {
        id: stringSchema("台阶 ID。"),
        name: stringSchema("台阶名称。"),
        totalSteps: numberSchema("总档数（如 9）。"),
        currentStep: numberSchema("当前所处档位（0 起）。"),
        maxStepThisVolume: numberSchema("本卷允许到达的最高档（可选）。"),
      },
      required: ["id", "name", "totalSteps", "currentStep"],
      additionalProperties: false,
    }),
  },
  additionalProperties: false,
};

const memoryEventItemSchema = {
  type: "object",
  description: "单条叙事事件。",
  properties: {
    chapterNumber: numberSchema("章节序号。"),
    eventType: stringSchema("事件类型（如 character_state_changed / relationship_changed / hook_planted / world_fact_introduced）。"),
    subject: stringSchema("事件主体。"),
    predicate: stringSchema("谓词/关系。"),
    object: stringSchema("客体/状态。"),
    evidenceText: stringSchema("正文证据摘录。"),
    confidence: numberSchema("置信度 0–1（默认 0.8）。"),
    layer: factLayerSchema,
  },
  required: ["chapterNumber", "eventType", "subject", "predicate", "object", "evidenceText"],
  additionalProperties: false,
};

const memoryEventFilterSchema = {
  type: "object",
  description: "bulk_approve 筛选条件（与 eventIds 二选一）。",
  properties: {
    ids: arraySchema("限定事件 ID 列表。", { type: "string" }),
    status: eventStatusSchema,
    category: stringSchema("按事实分类或事件类型过滤。"),
    chapterRange: arraySchema("章节范围 [from, to]。", { type: "number" }),
    query: stringSchema("关键词过滤。"),
  },
  additionalProperties: false,
};

const styleChapterItemSchema = {
  type: "object",
  description: "已切分的参考章节对象。",
  properties: {
    number: numberSchema("章节序号。"),
    title: stringSchema("章节标题（可选）。"),
    content: stringSchema("章节正文。"),
  },
  required: ["number", "content"],
  additionalProperties: false,
};

const workflowStepPayloadSchema = {
  type: "object",
  description: "submit：工序产物对象（scene-spec / scene-deduction / prose / audit / outline / other）。",
  properties: {
    title: stringSchema("标题（prose/outline 可选）。"),
    content: stringSchema("正文或文本内容（prose 可选，若已用 Write 落盘可只传 filePath）。"),
    filePath: relativeBookFileSchema("prose：已用原生 Write 写入的章节草稿相对路径。"),
    summary: stringSchema("摘要或审校结论（audit/other 可选）。"),
    passed: booleanSchema("audit：是否通过。"),
    sceneSpec: sceneSpecSchema,
    deduction: {
      type: "object",
      description: "scene-deduction：前提演绎产物（戏从哪里来、毙了什么、为什么）。",
      properties: {
        premiseRef: stringSchema("母设定一句话：世界怎么运转 + 主角在里面受什么挤压。"),
        causalChains: arraySchema("因果链：前提规则 → 必然推论 → 对应的戏。", {
          type: "object",
          properties: {
            premise: stringSchema("前提规则。"),
            consequence: stringSchema("逻辑推论（不是愿望）。"),
            sceneIdea: stringSchema("推论落到人物身上的具体处境。"),
          },
          required: ["premise", "consequence", "sceneIdea"],
          additionalProperties: true,
        }),
        variants: arraySchema("每场戏至少两个变体。", {
          type: "object",
          properties: {
            sceneGoal: stringSchema("这场戏要达成什么。"),
            skeleton: enumSchema(["premise-derived", "borrowed", "hybrid"], "骨架来源。"),
            borrowedFrom: stringSchema("借骨出处（borrowed 必填）。"),
            premiseTrace: stringSchema("与本书前提/机制的推导链。"),
            rejected: booleanSchema("是否毙掉。"),
            rejectReason: stringSchema("毙掉的具体理由（被毙必填）。"),
          },
          required: ["sceneGoal", "skeleton", "premiseTrace", "rejected"],
          additionalProperties: true,
        }),
        survivorPick: stringSchema("保留变体：说清为什么这戏只属于这本书。"),
      },
      required: ["premiseRef", "causalChains", "variants", "survivorPick"],
      additionalProperties: true,
    },
    notes: stringSchema("补充说明（可选）。"),
  },
  additionalProperties: true,
};

const workflowAgentRefSchema = {
  type: "object",
  description: "版本化帮手引用（与 agentId 二选一，优先取 agentRef.id；不设 pin 跟随最新版，设 pin 锁版本号）。",
  properties: {
    id: stringSchema("帮手 ID（如 nf-writer 或本书自定义 id）。"),
    pin: numberSchema("可选：锁定的帮手版本号（非负整数，0 表示出厂版）。"),
  },
  required: ["id"],
  additionalProperties: false,
};

const workflowParallelSubagentSchema = {
  type: "object",
  description: "并行子代理配置项。",
  properties: {
    name: stringSchema("子代理名称。"),
    roleLabel: stringSchema("角色标签（可选）。"),
    model: stringSchema("覆盖模型（可选）。"),
    tools: arraySchema("工具列表（可选）。", { type: "string" }),
    prompt: stringSchema("专属提示词（可选）。"),
  },
  required: ["name"],
  additionalProperties: false,
};

const workflowStepCommonProperties = {
  kind: enumSchema(
    [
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
    ],
    "step 工序类型。",
  ),
  enabled: booleanSchema("是否启用。"),
  executionMode: enumSchema(["subagent", "autonomous", "tool-only"], "执行方式：subagent（委派帮手）| autonomous（主叙述者直跑）| tool-only（仅工具）。"),
  agentId: stringSchema("执行帮手 ID（如 nf-writer / nf-continuity-auditor 或本书自定义帮手 id）。"),
  agentRef: workflowAgentRefSchema,
  customPrompt: stringSchema("本步目标与执行提示词（会写入运行简报）。"),
  tools: arraySchema("工序工具列表（可选）。", { type: "string" }),
  skills: arraySchema("工序技能列表，填 SKILL.md 的 name（可选）。", { type: "string" }),
  knowledgeScope: arraySchema("本步取用的经纬分类或记忆通道范围（可选）。", { type: "string" }),
  modelOverride: stringSchema("本步覆盖模型 ID（可选）。"),
  thinkingEffort: stringSchema("本步思考强度（如 low / medium / high，可选）。"),
  parallelSubagents: arraySchema("并行子代理列表（可选）。", workflowParallelSubagentSchema),
  requiresApproval: booleanSchema("是否需要确认把关。"),
  approver: enumSchema(["author", "narrator", "auto"], "确认节点把关人：narrator（默认）| author | auto。"),
  onFailure: enumSchema(["stop", "skip", "retry"], "失败策略：stop | skip | retry。"),
  outcomes: arraySchema("分支结果键列表（可选，与 connect.outcome 配合）。", { type: "string" }),
  maxAutoReturns: numberSchema("审校不通过时沿打回线自动打回的最大轮数（0–5）。"),
  strictAcceptance: booleanSchema("严格验收（落盘工序）：严重审计问题或触犯蓝图禁区时拒绝入库；不填跟随本书设置。"),
  blockUnfulfilledBlueprint: booleanSchema("没写到也拦（落盘工序）：蓝图要求的内容没写到也拒绝入库；不填跟随本书设置。"),
  volumeGoalReminder: booleanSchema("写前提示本卷目标：写前预检把当前卷目标放进召回包；不填跟随本书设置。"),
  artifactPort: stringSchema("产物端口类型（预留，可选）。"),
};

const workflowGraphOpSchema = {
  type: "object",
  description: "单条工作流图编辑指令。",
  properties: {
    op: enumSchema(
      ["add_node", "update_node", "remove_node", "connect", "disconnect", "set_meta"],
      "指令类型：add_node | update_node | remove_node | connect | disconnect | set_meta。",
    ),
    id: stringSchema("节点或连线 ID（update_node / remove_node / disconnect / connect 可选）。"),
    source: stringSchema("connect/disconnect：源节点 ID。"),
    target: stringSchema("connect/disconnect：目标节点 ID。"),
    kind: enumSchema(["next", "reject"], "connect：连线类型 next（默认）| reject（打回线）。"),
    outcome: stringSchema("connect：分支条件结果键（可选）。"),
    node: {
      type: "object",
      description: "add_node：新增节点定义（step 节点请用 customPrompt 写本步目标/说明，不要传 description）。",
      properties: {
        id: stringSchema("节点 ID（可选，缺省自动生成）。"),
        type: enumSchema(["start", "end", "step", "join"], "节点类型：step | join | start | end。"),
        label: stringSchema("节点显示名。"),
        ...workflowStepCommonProperties,
      },
      required: ["type"],
      additionalProperties: true,
    },
    patch: {
      type: "object",
      description: "update_node（改节点字段，传 null 表示清除可选字段）或 set_meta（改方案元数据）补丁。",
      properties: {
        name: stringSchema("set_meta：方案名称。"),
        description: stringSchema("set_meta：方案描述（仅方案元数据，step 节点请用 customPrompt）。"),
        genre: stringSchema("set_meta：题材标签。"),
        resultStrategy: enumSchema(["formal-chapter", "version-result", "direct-write"], "set_meta：结果策略。"),
        maxRetries: numberSchema("set_meta：最大重试次数（0–10）。"),
        commandId: stringSchema("set_meta：快捷命令 ID（如 /novel:my-flow）。"),
        executionPolicy: enumSchema(["auto", "plan-then-run"], "set_meta：执行策略。"),
        label: stringSchema("update_node：节点名称。"),
        ...workflowStepCommonProperties,
      },
      additionalProperties: true,
    },
  },
  required: ["op"],
  additionalProperties: false,
};

/**
 * 25 个精锐小说领域工具的 inputSchema 定义
 */
export const NOVEL_TOOL_SCHEMAS: Record<string, ToolInputSchema> = {
  // ─── 1. 核心写章与章节（8） ───────────────────────────────────────────────
  "book.overview": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      section: enumSchema(
        ["all", "progress", "hooks"],
        "可选：概览范围，默认 all（返回全书进度、卷纲、待收伏笔与最近章节快照）。",
      ),
    },
    required: [],
    additionalProperties: false,
  },
  "chapter.preflight": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      chapterNumber: numberSchema("目标章节序号（可选，默认下一章）。"),
      userDirectives: stringSchema("本章一句写作指示（可选）。"),
      acceptFocusDefault: booleanSchema("仅有焦点默认目标时是否接受继续（默认 false）。"),
      sceneSpec: sceneSpecSchema,
      pinnedSampleIds: arraySchema("可选：作者点选优先注入的文风范文 ID。", { type: "string" }),
    },
    required: ["bookId"],
    additionalProperties: false,
  },
  "chapter.blueprint": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      chapterNumber: numberSchema("目标章节序号。"),
      userDirectives: stringSchema("本章一句写作目标（≥8 字）。"),
      sceneSpec: sceneSpecSchema,
      acceptFocusDefault: booleanSchema("仅焦点默认目标时是否接受继续。"),
      namedEntities: arraySchema("本章点名重点实体（召回超上限时优先保留）。", { type: "string" }),
      pinnedMechanismIds: arraySchema("作者点选的机制卡 ID。", { type: "string" }),
      infoAnchors: arraySchema("作者指定的信息增量锚点。", { type: "string" }),
    },
    required: ["bookId", "chapterNumber", "userDirectives", "sceneSpec"],
    additionalProperties: false,
  },
  "chapter.commit": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      chapterNumber: numberSchema("目标章节序号（可选，缺省时从 filePath 或蓝图推断）。"),
      filePath: relativeBookFileSchema("可选：刚用原生 Write/Edit 写入的章节相对路径（如 chapters/卷01/0001_标题.md）。"),
      title: stringSchema("可选：章节标题（缺省时取蓝图标题或正文首行标题）。"),
      mode: enumSchema(["new", "revision"], "提交模式：new 新章入库（默认，蓝图取自本会话写章记录，需先 chapter.preflight + chapter.blueprint）| revision 已有章节改稿提交（不要蓝图）。两种模式共用同一套门禁、审计、技能合规、结算与 Git 记录。"),
      content: stringSchema("可选：仅无磁盘文件或测试时直传正文；日常写章请先用原生 Write/Edit 写盘再调本工具。"),
      requireFactCheckPass: booleanSchema("审计仍有严重事实/连续性问题时是否拒存（默认 false）。"),
      fromWorkflowRun: booleanSchema("工作流落盘工序用：true 时正文与蓝图取自当前运行的已确认候选。"),
    },
    required: ["bookId"],
    additionalProperties: false,
  },
  "chapter.list": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      fromChapter: numberSchema("可选：起始章节序号（含）。"),
      toChapter: numberSchema("可选：结束章节序号（含）。"),
      status: stringSchema("可选：按章节状态过滤（如 draft / accepted）。"),
    },
    required: ["bookId"],
    additionalProperties: false,
  },
  "chapter.audit": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      mode: enumSchema(["quality", "publish"], "检查模式：quality 单章质量审计（默认）| publish 投稿前敏感词/AI 味/完整性风险自检。"),
      chapterNumber: numberSchema("章节序号（mode=quality 必填；mode=publish 可选）。"),
      fromChapter: numberSchema("mode=publish 起始章（可选）。"),
      toChapter: numberSchema("mode=publish 结束章（可选）。"),
      platform: enumSchema(["qidian", "jjwxc", "fanqie", "qimao", "generic"], "mode=publish 目标平台（可选，缺省按书籍配置映射）。"),
      content: stringSchema("章节正文（可选，不传则读取已保存章节）。"),
      sceneSpec: sceneSpecSchema,
      povCharacter: stringSchema("当前视角角色名（可选）。"),
      wordTarget: numberSchema("目标字数（可选）。"),
      checks: arraySchema("检查项：continuity, rhythm, ai_taste, hooks, character, canon, pov。", { type: "string" }),
    },
    required: ["bookId"],
    additionalProperties: false,
  },
  "chapter.propose_selection": {
    type: "object",
    properties: {
      requestId: stringSchema("写作台选区请求编号，原样传回。"),
      chapterNumber: numberSchema("选中章节序号。"),
      from: numberSchema("选区起点（可选，与 to 成对）。"),
      to: numberSchema("选区终点（可选，与 from 成对）。"),
      sourceText: stringSchema("选中的原文片段。"),
      candidateText: stringSchema("候选改写文本（不直接改文件）。"),
      action: enumSchema(["continue", "polish", "rewrite", "expand", "compress"], "操作类型。"),
    },
    required: ["requestId", "chapterNumber", "sourceText", "candidateText", "action"],
    additionalProperties: false,
  },
  "chapter.discard_range": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      fromChapter: numberSchema("起始章节（含）。"),
      toChapter: numberSchema("结束章节（含）。"),
      confirm: booleanSchema("必须为 true。"),
      deleteMemory: booleanSchema("是否清除范围内记忆（默认 true）。"),
      resetHooks: enumSchema(["untouched", "planned-only", "none"], "伏笔重置策略（默认 untouched）。"),
      hardDelete: booleanSchema("true 时尽量物理删除章节文件（默认 false 归档）。"),
    },
    required: ["bookId", "fromChapter", "toChapter", "confirm"],
    additionalProperties: false,
  },

  // ─── 2. 经纬与大纲（4） ───────────────────────────────────────────────────
  "jingwei.read": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      scope: enumSchema(["brief", "category", "search", "entry", "history", "audit", "spatial"], "范围：brief 核心包（默认）| category 分类读取 | search 关键词搜索 | entry 按 entryId/entryIds 读完整正文 | history 查看条目修订历史 | audit 经纬可用性审计 | spatial 查询世界地图寻路、地点势力上下文与空间连续性体检。"),
      category: stringSchema("scope=category 时必填分类名。"),
      query: stringSchema("scope=search 时必填关键词（空格分隔 AND 匹配）。"),
      categories: arraySchema("scope=search 时可选限定分类列表。", { type: "string" }),
      includeUnconfirmed: booleanSchema("scope=search 时是否纳入 draft/needs-review（默认 false）。"),
      entryId: stringSchema("scope=entry 或 scope=history 时指定的条目 ID。"),
      entryIds: arraySchema("scope=entry 或 scope=audit 时可选限定条目 ID 列表。", { type: "string" }),
      chapterNumber: numberSchema("当前章节号（可选）。"),
      sceneText: stringSchema("当前场景文本（可选，相关性排序）。"),
      chapterIntent: stringSchema("本章写作意图（可选）。"),
      tokenBudget: numberSchema("token 预算（可选）。"),
      detailLevel: enumSchema(["summary", "normal", "full"], "详情等级（默认 summary）。"),
      page: numberSchema("分页页码（scope=category）。"),
      limit: numberSchema("每页条数（scope=category/search/history）。"),
      offset: numberSchema("分页偏移量（scope=search/history）。"),
      spatialAction: enumSchema(["overview", "tree", "path", "location", "audit", "read_scope", "street_packs", "historical_place", "scene", "evidence", "changes"], "scope=spatial：overview 总览 | tree 图树 | path 寻路 | location 地点 | audit 作者体检 | read_scope 作者底图 | street_packs 街道包 | historical_place 古地名查证（location + year） | scene 场景 | evidence 依据 | changes 比较两章。后 3 项须传截止章与视角。"),
      year: numberSchema("historical_place：公历年，公元前用负数。"),
      observer: enumSchema(["author", "reader", "character"], "空间视角：作者真相、读者披露或指定角色所信。受限视角必须传 chapterNumber（章末）；写第 N 章先看 N−1 章。"),
      povCharacter: stringSchema("observer=character 时指定角色实体 ID，旧书可用唯一姓名或别名。"),
      compareChapter: numberSchema("spatialAction=changes 的起始章，必须早于 chapterNumber。"),
      routeId: stringSchema("按登记路线 ID 限定 scene、evidence 或 changes 的范围。"),
      scopeLocationId: stringSchema("scope=spatial action=read_scope：地图 ID、\"root\" 或父地点 ID。"),
      mapId: stringSchema("scope=spatial action=read_scope：目标地图 ID（优先于 scopeLocationId）。"),
      fromLocation: stringSchema("scope=spatial action=path：起点地点名或 ID（支持中文地名精确/唯一包含匹配）。"),
      toLocation: stringSchema("scope=spatial action=path：终点地点名或 ID。"),
      location: stringSchema("scope=spatial action=location：目标地点名或 ID。"),
      characterName: stringSchema("scope=spatial action=audit：可选限定角色名。"),
      travelMode: enumSchema(["walk", "horse", "carriage", "boat", "ship", "flight", "portal"], "scope=spatial action=path：出行方式（horse/carriage 按骑行档、boat 按舟车水路档、ship 按飞船/舰船档折算；缺省 walk）。"),
    },
    required: ["bookId"],
    additionalProperties: false,
  },
  "jingwei.write": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      action: enumSchema(
        ["create", "update", "delete", "retire", "revert", "relate", "progress", "propose", "propose_storyline", "map", "download_streets", "download_cbdb"],
        "操作：create/update/delete/retire/revert 静态设定 | relate 关系变化 | progress 动态字段演变 | propose 修改候选 | propose_storyline 剧情线 | map 地图写入 | download_streets 局部街道 | download_cbdb 经作者确认下载古地名库（仅限非商用）。",
      ),
      streetArea: {
        type: "object", description: "download_streets：只传公开地名（联网发 Photon）；禁止正文、人物、门牌、坐标及 URL。",
        properties: {
          countryCode: stringSchema("国家或地区两位代码，如 CN。"),
          city: stringSchema("当地正式城市名。"),
          street: stringSchema("可选，当地真实道路全名；留空仅下载市中心。"),
          state: stringSchema("可选，省或州名（同名消歧）。"),
          district: stringSchema("街道所在区县（同名消歧）。"),
        }, required: ["countryCode", "city"], additionalProperties: false,
      },
      revisionId: stringSchema("revert：回滚目标修订 ID（jingwei.read scope=history 可得）。"),
      title: stringSchema("条目标题（create/update/progress）。"),
      contentMd: stringSchema("条目正文 Markdown（create/update）。"),
      summaryMd: stringSchema("短摘要（可选）。"),
      category: stringSchema("经纬分类（如 characters / world-model / factions / rules）。"),
      layer: enumSchema(["canon", "dynamic", "reference"], "数据层（默认 dynamic）。"),
      aliases: arraySchema("别名列表。", { type: "string" }),
      tags: arraySchema("标签列表。", { type: "string" }),
      visibility: enumSchema(["global", "tracked", "nested"], "可见性（默认 tracked）。"),
      relatedEntryIds: arraySchema("关联条目 ID。", { type: "string" }),
      fields: openFieldsObjectSchema("结构化字段（整体写入，可选）。"),
      fieldsJson: stringSchema("fields 的 JSON 字符串形式（二选一）。"),
      entryId: stringSchema("条目 ID（delete/retire/progress/propose）。"),
      entryKey: stringSchema("条目唯一键（可选）。"),
      mode: enumSchema(["overwrite", "append"], "写入模式（默认 overwrite）。"),
      confirmCanonEdit: booleanSchema("修改或退役 canon 时必须为 true。"),
      reason: stringSchema("变更原因（canon/rules/retire/relate/progress/propose 必填）。"),
      source: stringSchema("设定来源（canon/rules 时与 evidence 至少一项）。"),
      evidence: stringSchema("证据摘录。"),
      status: enumSchema(["draft", "confirmed", "needs-review"], "条目状态。"),
      stagingId: stringSchema("拆书暂存候选 ID。"),
      stagingDecision: enumSchema(["promote", "reject"], "拆书候选处理。"),
      sourceRefs: arraySchema("证据来源数组。", jingweiSourceRefSchema),
      entries: arraySchema("批量写入多条设定（最多 20 条）。", jingweiBatchEntrySchema),
      // relate 专用
      sourceName: stringSchema("relate：关系主体名。"),
      targetName: stringSchema("relate：关系客体名。"),
      relationType: stringSchema("relate：关系类型（结盟/敌对/师徒等）。"),
      description: stringSchema("relate/progress：现状或演变一句话。"),
      chapterNumber: numberSchema("relate/progress：变化章节号。"),
      // progress 专用
      fieldKey: stringSchema("progress：字段键（如 status / phase / targetRange）。"),
      oldValue: stringSchema("progress：旧值（可选）。"),
      newValue: stringSchema("progress：新值。"),
      // propose 专用
      fieldsPatch: openFieldsObjectSchema("propose：字段补丁对象。"),
      fieldsPatchJson: stringSchema("propose：fieldsPatch 的 JSON 字符串形式（二选一）。"),
      // propose_storyline 专用
      name: stringSchema("propose_storyline：剧情线名称。"),
      kind: enumSchema(["main", "sub", "romance", "faction", "mystery", "character-arc", "other"], "propose_storyline：类别。"),
      goal: stringSchema("propose_storyline：一句话目标。"),
      relatedEntryTitles: arraySchema("propose_storyline：强关联条目标题。", { type: "string" }),
      evidenceNote: stringSchema("propose_storyline：归纳依据。"),
      // map 专用（分层世界地图写入，直接生效并落历史快照、可撤销；详细写法见 nf-world-map 技能）
      mapAction: enumSchema(
        [
          "upsert_location",
          "upsert_route",
          "set_parent",
          "create_map",
          "wrap_root_map",
          "place_location",
          "upsert_voyage",
          "record_belief",
          "upsert_stage",
          "rebuild_layer",
          "propose_cartography_plan",
          "save_map_version",
          "batch",
          "undo_write",
        ],
        "map：地图操作类型；写操作都要带 base_revision。增改地点/路线/层级/舞台卡/航程、落位或回托盘、record_belief 记有原句依据的情报、batch 批量全成功或全失败、undo_write 撤销一次写入。详细参数见 nf-world-map 技能。",
      ),
      belief: {
        type: "object", description: "map(record_belief)：证据属正文所在章；人物获悉与客观变化、读者披露分开记录。",
        properties: {
          observer: { anyOf: [enumSchema(["objective", "reader"], "客观事件或读者披露"), {
            type: "object", properties: { characterId: stringSchema("本书角色实体 ID") }, required: ["characterId"], additionalProperties: false,
          }] },
          claim: { anyOf: [{
            type: "object", properties: { routeId: stringSchema("路线 ID"), passable: booleanSchema("是否可通行") },
            required: ["routeId", "passable"], additionalProperties: false,
          }, {
            type: "object", properties: { locationId: stringSchema("地点 ID"), state: stringSchema("本视角可知的状态。") },
            required: ["locationId", "state"], additionalProperties: false,
          }] },
          chapterNumber: numberSchema("记录或获悉章"), occurredChapter: numberSchema("实际发生章（可选）"),
          evidenceText: stringSchema("本章正文原句。"), source: enumSchema(["witness", "letter", "hearsay", "narration", "inference"], "来源"),
          action: enumSchema(["learn", "relay", "misbelief", "doubt", "correct", "retract"], "获悉/转述/误信/质疑/纠正/撤回"),
          replacesEventId: stringSchema("被替代的同一观察者记录 ID"), sourceCharacterId: stringSchema("转述来源角色实体 ID"),
        },
        required: ["observer", "claim", "chapterNumber", "evidenceText", "source", "action"], additionalProperties: false,
      },
      mapId: stringSchema("map：目标地图 ID。"),
      scaleTier: enumSchema(MAP_SCALE_TIERS, "map(create_map/wrap_root_map/rebuild_layer)：地图尺度。"),
      mapKind: enumSchema(MAP_KINDS, "map(create_map/wrap_root_map/rebuild_layer)：图种（与尺度绑定）。"),
      aspectMode: enumSchema(["fit", "crop"], "map(rebuild_layer)：2D 画幅适配（fit 等比 | crop 裁切）。"),
      pos: mapPosSchema("map(place_location)：坐标；2D 用 {u,v}，星球用 {lat,lon}，星图用 {x,y,z}。"),
      stack: mapStackSchema("map(create_map)：同地点叠层配置。"),
      scopeLocationId: stringSchema("map(propose_cartography_plan/save_map_version)：兼容字段，填地图 ID、\"root\" 或父地点 ID（优先用 mapId）。"),
      includeLocationIds: arraySchema("纳入底图的本层地点 ID 白名单。", { type: "string" }),
      style: stringSchema("map(propose_cartography_plan)：地图画风要求。"),
      label: stringSchema("map(save_map_version)：新底图版本标签。"),
      assetId: stringSchema("map(save_map_version)：已生成的媒体资产 ID。"),
      activate: booleanSchema("map(save_map_version)：立即设为当前图底图（默认 true）。"),
      location: {
        type: "object",
        description: "map(upsert_location)：地点参数（不带坐标，新增默认进待放置托盘）。",
        properties: {
          id: stringSchema("可选：已有地点 ID。"),
          name: stringSchema("地点名称（必填）。"),
          kind: enumSchema(["capital", "city", "sect", "dungeon", "wilderness", "landmark", "port", "custom"], "地点类型（默认 city）。"),
          parent: { type: ["string", "null"], description: "上级地点名或 ID；null 解除父级。" },
          summary: stringSchema("地点简介。"),
          tags: arraySchema("地点标签。", { type: "string" }),
          jingweiEntryId: stringSchema("关联的已有经纬条目 ID。"),
          createJingweiEntry: booleanSchema("同时创建一条 dynamic 经纬条目并绑定。"),
          isVehicle: booleanSchema("是否为会移动的地点（飞船、移动城市）。"),
          attributes: openFieldsObjectSchema("数值属性映射（供专题着色）。"),
        },
        required: ["name"],
        additionalProperties: false,
      },
      route: {
        type: "object",
        description: "map(upsert_route)：路线/航线/通道/跃迁参数。",
        properties: {
          from: stringSchema("起点地点名或 ID。"),
          to: stringSchema("终点地点名或 ID。"),
          terrain: enumSchema(["road", "mountain", "sea", "air", "portal", "secret", "blocked", "passage", "route-space", "jump"], "地形类型（默认 road；jump 必须给 travelHoursByMode）。"),
          distance: numberSchema("距离（正数）。"),
          distanceUnit: enumSchema(["km", "li", "day_walk", "AU", "ly"], "距离单位（默认跟随图比例尺）。"),
          travelHoursByMode: openFieldsObjectSchema("各出行方式耗时（小时，如 { ship: 1080 }）。"),
          bidirectional: booleanSchema("是否双向通行（默认 true）。"),
          validFromChapter: numberSchema("生效起始章（可选）。"),
          validUntilChapter: numberSchema("失效截止章（可选）。"),
          label: stringSchema("路线名称或说明（可选）。"),
        },
        required: ["from", "to", "distance"],
        additionalProperties: false,
      },
      map: {
        type: "object",
        description: "map(create_map)：新建地图节点参数。",
        properties: {
          id: stringSchema("可选：地图 ID。"),
          name: stringSchema("地图名称（必填）。"),
          scaleTier: enumSchema(MAP_SCALE_TIERS, "地图尺度。"),
          kind: enumSchema(MAP_KINDS, "图种（须满足尺度绑定）。"),
          parentMapId: stringSchema("父图 ID（缺省挂在根图下）。"),
          representsLocationId: stringSchema("本图代表的地点 ID（钻入锚点）。"),
          stack: mapStackSchema("可选：同地点叠层配置。"),
          frame: openFieldsObjectSchema("坐标系参数（可选）。"),
        },
        required: ["name", "scaleTier", "kind"],
        additionalProperties: false,
      },
      wrap: {
        type: "object",
        description: "map(wrap_root_map)：在当前根图上方补一层新根图。",
        properties: {
          id: stringSchema("可选：新根图 ID。"),
          name: stringSchema("新根图名称（必填）。"),
          scaleTier: enumSchema(MAP_SCALE_TIERS, "新根图尺度。"),
          kind: enumSchema(MAP_KINDS, "新根图图种。"),
          frame: openFieldsObjectSchema("新根图坐标系参数（可选）。"),
          oldRootRepresentsLocationId: stringSchema("原根图改挂后代表的地点 ID。"),
        },
        required: ["name", "scaleTier", "kind"],
        additionalProperties: false,
      },
      place: {
        type: "object",
        description: "map(place_location)：将地点落位到指定图坐标，或放回待放置托盘。",
        properties: {
          location: stringSchema("目标地点名称或 ID。"),
          mapId: stringSchema("目标地图 ID 或名称（与 pos 成对；省略即回托盘）。"),
          source: enumSchema(["cbdb", "web", "inferred"], "地理落位来源。"),
          reference: stringSchema("cbdb 用候选原样 reference，web 用页面 URL，推断写依据。"),
          pos: mapPosSchema("目标图坐标：平面 {u,v}、星球 {lat,lon}、星图 {x,y,z}。"),
          toTray: booleanSchema("true 时显式放回待放置托盘。"),
        },
        required: ["location"],
        additionalProperties: false,
      },
      voyage: {
        type: "object",
        description: "map(upsert_voyage)：登记或更新航程记录。",
        properties: {
          id: stringSchema("可选：航程 ID。"),
          name: stringSchema("航程名。"),
          vesselLocationId: stringSchema("飞船/载具地点 ID（isVehicle=true）。"),
          passengers: arraySchema("乘员角色名或条目 ID。", { type: "string" }),
          fromLocationId: stringSchema("出发地点 ID。"),
          toLocationId: stringSchema("目的地点 ID。"),
          departChapter: numberSchema("出发章号（正整数）。"),
          arriveChapter: numberSchema("到达章号（可选）。"),
          departStoryHours: numberSchema("出发剧情时间（小时，可选）。"),
          durationHours: numberSchema("预计耗时（小时，可选）。"),
        },
        required: ["fromLocationId", "toLocationId", "departChapter"],
        additionalProperties: false,
      },
      stage: {
        type: "object",
        description: "map(upsert_stage)：剧情舞台卡（换图升级总纲与莲花图字段）。",
        properties: {
          id: stringSchema("可选：舞台卡 ID。"),
          name: stringSchema("舞台卡名称（必填）。"),
          status: enumSchema(["candidate", "confirmed"], "状态（写前约束只认 confirmed）。"),
          source: enumSchema(["author", "dissect", "outline"], "来源。"),
          mapIds: arraySchema("关联地图 ID（第一张为主图）。", { type: "string" }),
          role: enumSchema(["main", "hub", "petal"], "莲花图角色：主线 | 花芯 | 花瓣。"),
          hubStageId: stringSchema("花瓣指回的花芯舞台 ID（role=petal 必填）。"),
          chapterRange: {
            type: "object",
            properties: {
              from: numberSchema("起始章（≥ 1）。"),
              to: numberSchema("结束章（可选，≥ from）。"),
            },
            required: ["from"],
            additionalProperties: false,
          },
          protagonistStage: stringSchema("主角境界区间。"),
          powerRange: {
            type: "object",
            properties: {
              low: stringSchema("战力下限。"),
              high: stringSchema("战力上限。"),
              topCount: stringSchema("高端战力数量说明（可选）。"),
            },
            required: ["low", "high"],
            additionalProperties: false,
          },
          upgradePath: stringSchema("本舞台核心升级路径。"),
          resources: arraySchema("关键资源列表。", { type: "string" }),
          coreEvents: arraySchema("核心事件列表。", { type: "string" }),
          returnHook: stringSchema("换图时留的回原图理由（回流钩子）。"),
        },
        required: ["name", "chapterRange"],
        additionalProperties: false,
      },
      rebuild: {
        type: "object",
        description: "map(rebuild_layer)：重建这一层（换图种/尺度，旧图进归档可撤销）。",
        properties: {
          mapId: stringSchema("要重建的地图 ID 或名称。"),
          kind: enumSchema(MAP_KINDS, "新图种。"),
          scaleTier: enumSchema(MAP_SCALE_TIERS, "新尺度（可选）。"),
          name: stringSchema("新图名称（可选）。"),
          frame: openFieldsObjectSchema("新坐标系参数（可选）。"),
          aspectMode: enumSchema(["fit", "crop"], "2D 换画幅模式。"),
        },
        required: ["mapId", "kind"],
        additionalProperties: false,
      },
      child: stringSchema("map(set_parent)：子地点名或 ID。"),
      parent: { type: ["string", "null"], description: "map(set_parent)：父地点名或 ID；null 解除归属。" },
      base_revision: numberSchema("map：写操作必填，取 jingwei.read scope=spatial 返回的 baseRevision（空地图为 0）；不一致返回 stale 或 user_edited，需重读后再写。"),
      ops: arraySchema(
        "map(batch)：操作列表（≤200 条），每项 { op, alias?, ...与同名单步相同的参数 }；alias 可用 \"$alias\" 被后续步骤引用。",
        {
          type: "object",
          properties: {
            op: enumSchema(["upsert_location", "upsert_route", "set_parent", "create_map", "wrap_root_map", "place_location", "upsert_voyage", "upsert_stage", "rebuild_layer"], "本步操作类型。"),
            alias: stringSchema("可选：批内别名（不含 $）。"),
          },
          required: ["op"],
          additionalProperties: true,
        },
      ),
      overridePinned: booleanSchema("map：覆盖作者固定（pinned）坐标或路线；仅作者明确同意后传 true。"),
      versionId: stringSchema("map(undo_write)：要撤销的那次写入返回的 versionId。"),
      expectedRevision: { type: ["string", "null"], description: "map：废弃旧名，请改用 base_revision。" },
    },
    required: ["bookId"],
    additionalProperties: false,
  },
  "hooks.manage": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      action: enumSchema(["plant", "payoff", "check_due", "list", "delete"], "操作：plant | payoff | check_due | list | delete。"),
      hookId: stringSchema("伏笔 ID（payoff/delete）。"),
      chapterNumber: numberSchema("章节号（plant/payoff/check_due）。"),
      description: stringSchema("伏笔描述（plant）。"),
      ...foreshadowFieldProperties,
    },
    required: ["bookId", "action"],
    additionalProperties: false,
  },
  "outline.volume": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      action: enumSchema(["get", "set", "suggest"], "操作：get 读卷纲（默认）| set 落盘 | suggest 生成规则草案。"),
      volumes: arraySchema("action=set 时的卷列表。", {
        type: "object",
        properties: {
          id: stringSchema("卷 ID（可选）。"),
          title: stringSchema("卷标题。"),
          chapterRange: {
            type: "object",
            properties: { from: numberSchema("起始章。"), to: numberSchema("结束章。") },
            required: ["from", "to"],
            additionalProperties: false,
          },
          goal: stringSchema("本卷剧情目标。"),
          controllingIdea: stringSchema("本卷主控思想（价值+原因）。"),
          designPrinciple: stringSchema("本卷设计原则（主角弱点 W × 行动 A = 转变 C）。"),
          antagonistWeb: stringSchema("本卷冰山对手/四角对立网络。"),
          stageCheckpoints: {
            type: "object",
            properties: {
              setupTurn: stringSchema("第一段末第一情节点（位置按本书写作法锚点）。"),
              midpointReversal: stringSchema("中点翻转。"),
              darkNight: stringSchema("第四段前暗夜时刻。"),
              climaxShowdown: stringSchema("终局压力锅对决。"),
            },
            additionalProperties: false,
          },
          status: enumSchema(["planned", "active", "done"], "卷状态。"),
          notes: stringSchema("备注。"),
        },
        required: ["title"],
        additionalProperties: false,
      }),
      volumeCount: numberSchema("action=suggest 期望卷数（默认 3）。"),
      targetChapters: numberSchema("action=suggest 目标章数。"),
      endgameReserve: endgameReserveSchema,
    },
    required: ["bookId"],
    additionalProperties: false,
  },

  // ─── 3. 叙事记忆（5） ─────────────────────────────────────────────────────
  "memory.read": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      purpose: enumSchema(["write", "revise", "audit", "outline", "diagnose"], "召回目的。"),
      chapterNumber: numberSchema("目标章节序号（可选）。"),
      entities: arraySchema("关注实体列表（可选）。", { type: "string" }),
      sceneText: stringSchema("当前场景文本或写作意图（可选）。"),
      channels: arraySchema("限定召回通道（可选）：hard | state | relationship | timeline | hooks | facts | style | semantic | character-kernel | recent-summary | knowledge | prose-evidence。召回预算是内置固定值，不可调；需要更轻量时点名少量通道按需取用。", { type: "string" }),
    },
    required: ["bookId", "purpose"],
    additionalProperties: false,
  },
  "memory.search": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      mode: enumSchema(["facts", "text", "list"], "模式：facts 搜事实与事件（默认）| text 搜章节正文旧细节 | list 盘点记忆清单。"),
      query: stringSchema("关键词（facts/text 必填；list 可选）。"),
      match: enumSchema(["all", "any"], "text 模式匹配：all 全部命中同段（默认）| any 任一命中。"),
      kind: memoryKindSchema,
      status: eventStatusSchema,
      layer: factLayerSchema,
      category: stringSchema("list：事实 category 或事件类型过滤。"),
      fromChapter: numberSchema("起始章（可选）。"),
      toChapter: numberSchema("结束章（可选）。"),
      chapterRange: arraySchema("list：章节范围 [from, to]。", { type: "number" }),
      limit: numberSchema("返回条数上限。"),
      offset: numberSchema("list：分页偏移量。"),
    },
    required: ["bookId"],
    additionalProperties: false,
  },
  "memory.graph": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      view: enumSchema(["relationship", "timeline", "character_arc", "foreshadowing", "conflict", "event_chain", "wave"], "图谱视图。"),
      focusEntity: stringSchema("聚焦实体名（可选）。"),
      focusEntryId: stringSchema("经纬条目 ID（优先按身份链过滤）。"),
      chapterRange: arraySchema("章节范围 [from, to]。", { type: "number" }),
      limit: numberSchema("每类返回条数上限（默认 200，传 0 获取全部数据）。"),
      offset: numberSchema("分页偏移量（默认 0）。"),
    },
    required: ["bookId", "view"],
    additionalProperties: false,
  },
  "memory.events": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      action: enumSchema(
        [
          "list",
          "create",
          "approve",
          "reject",
          "bulk_approve",
          "undo_fact",
          "reject_suggestion",
          "config_read",
          "config_update",
          "config_history",
          "config_rollback",
        ],
        "操作：list | create | approve | reject | bulk_approve | undo_fact（撤销错误事实）| reject_suggestion（记作者否决）| config_read/config_update/config_history/config_rollback（读写与回滚叙事记忆配置）。",
      ),
      eventId: stringSchema("approve/reject：事件 ID。"),
      kind: enumSchema(["foreshadow-suggestion", "story-decision", "writing-suggestion"], "reject_suggestion：建议种类。"),
      title: stringSchema("reject_suggestion：被否决的建议标题。"),
      factId: stringSchema("undo_fact：要撤销的叙事事实 ID。"),
      eventIds: arraySchema("bulk_approve：事件 ID 列表。", { type: "string" }),
      filter: memoryEventFilterSchema,
      chapterNumber: numberSchema("create：章节序号。"),
      eventType: stringSchema("create：事件类型。"),
      subject: stringSchema("create：事件主体。"),
      predicate: stringSchema("create：谓词/关系。"),
      object: stringSchema("create：客体/状态。"),
      evidenceText: stringSchema("create：证据文本。"),
      confidence: numberSchema("create：置信度 0-1。"),
      layer: factLayerSchema,
      source: enumSchema(["agent", "manual"], "create：来源（默认直接生效；撞作者手改槽位时进待确认）。"),
      reason: stringSchema("approve/reject/bulk_approve/undo_fact/config_update/config_rollback：操作或调参原因（config_update 必填）。"),
      limit: numberSchema("list/bulk_approve/config_history：处理或返回条数上限。"),
      offset: numberSchema("list：分页偏移量（默认 0）。"),
      events: arraySchema("create：批量创建事件（最多 20 条）。", memoryEventItemSchema),
      patch: {
        type: "object",
        description: "config_update：叙事记忆配置补丁。记忆系统零参数化后只剩两个功能开关；结算/召回预算/语义召回/休眠伏笔/台账全部是内置固定行为，不能调。",
        properties: {
          retrieval: {
            type: "object",
            description: "召回功能开关。",
            properties: {
              waveEnabled: booleanSchema("波动召回开关：长线多卷作品可开启，召回时沿时间波峰带出与当前情节共振的中长期记忆。"),
            },
            additionalProperties: false,
          },
          characterKernel: {
            type: "object",
            description: "角色内核。",
            properties: {
              enabled: booleanSchema("角色内核开关：开启后结算时为主要角色维护内核档案并在写章时注入，防人物写崩。默认关闭以省模型预算。"),
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
      revisionId: stringSchema("config_rollback：要回滚到其之前状态的改动记录 ID。"),
      resetToDefault: booleanSchema("config_rollback：设为 true 一键恢复默认配置。"),
    },
    required: ["bookId", "action"],
    additionalProperties: false,
  },
  "memory.settle": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      action: enumSchema(["chapter", "range"], "可选：chapter 单章结算 | range 范围补结算（省略时按 chapterNumber 或 fromChapter/toChapter 自动判断）。"),
      chapterNumber: numberSchema("单章结算的章节号（正文须已落盘）。"),
      title: stringSchema("单章结算记录展示标题（可选）。"),
      force: booleanSchema("单章正文未变时是否强制重结（默认 false）。"),
      fromChapter: numberSchema("范围补结算起始章（含）。"),
      toChapter: numberSchema("范围补结算结束章（含）。"),
      source: enumSchema(["accepted-resources", "chapter-files"], "范围补结算正文来源（默认 accepted-resources）。"),
      dryRun: booleanSchema("范围补结算仅扫描不落库（默认 false）。"),
      purgeTransient: booleanSchema("范围重结算前清掉旧的瞬时噪声事件（默认 false）。"),
    },
    required: ["bookId"],
    additionalProperties: false,
  },

  // ─── 4. 专项与工作流（8） ─────────────────────────────────────────────────
  "character.inspect": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      action: enumSchema(
        ["consistency", "arc_status", "arc_sync", "voice_read", "voice_draft"],
        "操作：consistency 出场与人设一致检查 | arc_status 角色弧线状态 | arc_sync 同步章节弧线 | voice_read 读声线 | voice_draft 生成声线草稿。",
      ),
      entryId: stringSchema("voice_read/voice_draft：角色经纬条目 ID。"),
      characterName: stringSchema("角色名（各 action 通用）。"),
      chapterNumber: numberSchema("arc_sync：章节号。"),
      chapterRange: chapterRangeSchema,
      mode: enumSchema(["append", "rebuild"], "arc_sync：模式（默认 append）。"),
      stagnantThreshold: numberSchema("arc_status：停滞告警阈值章数（不填按本书节奏档案「角色弧停滞线」换算）。"),
      expectedVersion: numberSchema("voice_draft：voice_read 返回的版本号。"),
      dialogueSamples: arraySchema("voice_draft：角色对白原句样本。", { type: "string" }),
      scanChapters: numberSchema("voice_draft：扫描近几章对白（默认 10）。"),
      useModel: booleanSchema("voice_draft：是否用当前会话模型增补。"),
    },
    required: ["bookId", "action"],
    additionalProperties: false,
  },
  "style.manage": {
    type: "object",
    properties: {
      action: enumSchema(
        ["index", "preview", "start", "status", "cancel", "adopt", "consolidate", "negative_override"],
        "操作：index 索引参考文件 | preview 预览切章 | start 后台启动/续跑蒸馏（立即返回 jobId，不要重复调用）| status 查进度与待审条目（可 waitSeconds 等待）| cancel 停止后台批次（作者要求时）| adopt 采纳规则/范文 | consolidate 规则瘦身 | negative_override 置顶负反馈硬约束。",
      ),
      filePath: relativeBookFileSchema("参考文件相对路径（index/preview/start）。"),
      sourceName: stringSchema("参考来源名。"),
      text: stringSchema("直接传入的参考正文。"),
      chapters: arraySchema("已切分章节数组。", styleChapterItemSchema),
      splitPattern: stringSchema("章节标题正则。"),
      listFilesOnly: booleanSchema("index：仅列出参考文件。"),
      offset: numberSchema("index：分页起点。"),
      limit: numberSchema("index：分页条数。"),
      chapterList: arraySchema("抽样章号列表。", { type: "number" }),
      fromChapter: numberSchema("起始章号。"),
      toChapter: numberSchema("结束章号。"),
      jobId: stringSchema("蒸馏任务 ID（start 续跑/status/adopt）。"),
      maxBatches: numberSchema("start：本次后台最多处理几批（缺省全部待处理批次）。"),
      retryFailed: booleanSchema("start：重试失败批次。"),
      waitSeconds: numberSchema("status：任务处理中时最多等待秒数（0–60，默认 0），有批次结束或任务停下即返回。"),
      itemOffset: numberSchema("status：待审规则/范文分页起点（默认 0）。"),
      itemLimit: numberSchema("status：待审规则/范文每页条数（默认 30，最多 100）。"),
      ruleIds: arraySchema("adopt：作者确认采纳的规则 ID。", { type: "string" }),
      sampleIds: arraySchema("adopt：作者确认采纳的范文 ID。", { type: "string" }),
      expectedVersion: stringSchema("adopt：status 返回的版本号（无预设传空串）。"),
      role: enumSchema(["primary_voice", "register_overlay"], "adopt：主文风或局部语域插件。"),
      triggerTags: arraySchema("adopt：语域插件触发标签。", { type: "string" }),
      forbiddenSourceTerms: arraySchema("adopt：原著专名黑名单。", { type: "string" }),
      maxRules: numberSchema("consolidate：归约条数上限（1–12）。"),
      feedbackText: stringSchema("negative_override：作者口头纠偏原话。"),
    },
    required: ["action"],
    additionalProperties: false,
  },
  "mechanism.distill": {
    type: "object",
    properties: {
      action: enumSchema(["extract", "list", "update", "delete", "recall"], "操作：extract | list | update | delete | recall。"),
      sourceTitle: stringSchema("extract：参考书名。"),
      filePath: relativeBookFileSchema("extract：参考文件相对路径。"),
      text: stringSchema("extract：参考正文。"),
      chapterRange: chapterRangeSchema,
      chapterList: arraySchema("extract：抽样章号（建议 ≤8 章）。", { type: "number" }),
      extraForbiddenTerms: arraySchema("extract：额外禁用的原著专名。", { type: "string" }),
      cardId: stringSchema("update/delete：机制卡 ID。"),
      name: stringSchema("update：机制名。"),
      readerDesire: stringSchema("update：读者爽点期待。"),
      emotionChain: stringSchema("update：情绪兑现链。"),
      triggerAndPayoff: stringSchema("update：触发与兑现闭环。"),
      abstractSlots: arraySchema("update：抽象槽位列表。", {
        type: "object",
        properties: { slot: stringSchema("槽位名。"), roleDescription: stringSchema("功能说明。") },
        required: ["slot", "roleDescription"],
        additionalProperties: false,
      }),
      forbiddenSourceTerms: arraySchema("update：原著专名黑名单。", { type: "string" }),
      tags: arraySchema("标签列表。", { type: "string" }),
      status: enumSchema(["needs-review", "confirmed"], "update：审核状态。"),
      query: stringSchema("recall：检索意图。"),
      maxCards: numberSchema("recall：返回上限（默认 4）。"),
    },
    required: ["action"],
    additionalProperties: false,
  },
  "book.import": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      action: enumSchema(
        ["import_chapters", "dissect", "reading_list_books", "reading_begin", "reading_window", "reading_save", "lookup_paragraph", "search_evidence", "evidence_log", "compare", "safe_reference", "practice_open", "practice_draft", "practice_review", "practice_sessions", "practice_session", "practice_ime_dict"],
        "操作：import_chapters 切章导入旧书 | dissect 拆解已有正文抽取经纬草稿 | reading_list_books 列全局共享拆书库 | reading_begin 开精读会话并下发《精读方法卡》 | reading_window 调原文窗口 | reading_save 提交段级批注落盘 | lookup_paragraph 按[章-段]回读查证 | search_evidence 全书关键词取证 | evidence_log 查证据档案 | compare 零正文横评（先取账本，带 draft 再熔断校验） | safe_reference 生成防洗稿安全素材卡 | practice_open 开一道练笔题（只出题不写正文） | practice_draft 存作者稿并下发双视角看稿协议 | practice_review 交看稿结果（宿主结构校验：两视角+各一追问+只改一件事，不合格打回） | practice_sessions 练笔历史 | practice_session 单次练笔详情与前后稿对照 | practice_ime_dict 导出输入法词库（搜狗/QQ 拼音或 Rime）。",
      ),
      // import_chapters
      content: stringSchema("import_chapters：待导入文本（与 filePath 二选一）。"),
      filePath: relativeBookFileSchema("import_chapters：书根内相对文件路径（与 content 二选一）。"),
      sourceName: stringSchema("import_chapters：来源名称。"),
      splitPattern: stringSchema("import_chapters：章节标题正则。"),
      maxChapters: numberSchema("import_chapters：最大导入章数（默认 500，最高 6000）。"),
      autoSettle: booleanSchema("import_chapters：导入后自动结算记忆（默认 true）。"),
      extractBrief: booleanSchema("import_chapters：导入后抽取草案（默认 true）。"),
      applyDissectDraft: booleanSchema("import_chapters：写入草案文件（默认 false）。"),
      // dissect
      fromChapter: numberSchema("dissect：起始章（默认 1）。"),
      toChapter: numberSchema("dissect：结束章（默认最新章）。"),
      targets: arraySchema("dissect：抽取目标 characters|world|hooks|summaries|style|stages|all（仅传 [\"stages\"] 时只跑换地图舞台候选分析，不写其他经纬草稿）。", { type: "string" }),
      purpose: stringSchema("dissect：拆书目的（写后续/同人/改编/AI漫剧剧本）。"),
      apply: booleanSchema("dissect：是否写入经纬草稿（默认 false）。"),
      settle: booleanSchema("dissect：是否同步结算叙事记忆（默认 false）。"),
      // 精读/取证/横评/素材卡共用
      bookTitle: stringSchema("拆书库书名（精读/取证/素材卡必填，先在拆书功能里建库）；practice_open：参照书（命中且已精读时附脱敏素材卡）。"),
      bookTitles: arraySchema("compare：横评书名列表（2–6 本）。", { type: "string" }),
      ordinal: numberSchema("章号。reading_window/reading_save/lookup_paragraph 必填。"),
      ordinals: arraySchema("reading_begin：指定精读章号清单（省略按漏斗）；reading_window：批量调取章号（≤8）。", { type: "number" }),
      stopAt: numberSchema("reading_begin：精读停止章（默认全书）。"),
      resume: booleanSchema("reading_begin：恢复既有会话进度（默认 false）。"),
      funnel: booleanSchema("reading_begin：长书是否启用千章漏斗抽样（默认 true）。"),
      segmentFrom: numberSchema("lookup_paragraph：起始段号。"),
      segmentTo: numberSchema("lookup_paragraph：结束段号（单次 ≤60 段）。"),
      query: stringSchema("search_evidence：全书检索关键词（专名/关键物/原句片段，≥2 字）。"),
      annotations: arraySchema(
        "reading_save：逐段批注数组，覆盖窗口内每一个段号。每项 {paragraphIndex, note, isLoadBearing?, keySentence?, readerSense?}——note ≤400 字先写事再写判断；承重段总数 ≤ max(2,⌈N/9⌉)；keySentence ≤30 字须原文一字不差；readerSense 写读者此刻以为什么/想问什么。",
        {
          type: "object",
          properties: {
            paragraphIndex: numberSchema("段号（本章窗口内）。"),
            note: stringSchema("段级批注：这段发生了什么、作者做了什么、为什么有效。"),
            isLoadBearing: booleanSchema("承重段标记（两步删减法选出，有硬上限）。"),
            keySentence: stringSchema("关键句：该段原文连续半句，一字不差含标点。"),
            readerSense: stringSchema("读者体感：读者此刻以为什么、想问什么。"),
          },
          required: ["paragraphIndex", "note"],
          additionalProperties: false,
        },
      ),
      review: {
        type: "object",
        description: "reading_save：章级总评（各项 ≤30 字）。",
        properties: {
          mainline: stringSchema("主线：谁要什么、谁挡着、结果如何。"),
          turningPoint: stringSchema("章级转折。"),
          hook: stringSchema("章末钩子类型与内容。"),
          valueShift: stringSchema("价值翻转 A → B。"),
          temperature: stringSchema("温度曲线：→ 连接的 3–10 个短词。"),
          conclusion: stringSchema("从本章带走的写法经验（带立场的提炼，非读后感）。"),
        },
        required: ["mainline", "conclusion"],
        additionalProperties: false,
      },
      forceOverwriteUserEdits: booleanSchema("reading_save：显式确认覆盖作者手改过的精读产物（自动留存 .bak，默认 false 拒绝覆盖）。"),
      draft: stringSchema("compare：横评草稿全文（带它调用即做野生数字熔断校验）；practice_open/practice_draft：作者练笔稿原文（≤30000 字，练笔正文永远作者写）。"),
      techniqueCut: stringSchema("safe_reference：技法结构切口一句话（如「先抑后扬：压制三拍再兑现」）。"),
      beats: arraySchema("safe_reference：节奏节拍列表（按推进顺序）。", { type: "string" }),
      material: stringSchema("safe_reference：示范素材原文（≤3000 字，将脱敏为槽位词）。"),
      entities: arraySchema("safe_reference：额外补充的原书专名（人名/宗门/功法等）。", { type: "string" }),
      // 刻意练笔工坊（practice_*）：出题、交稿、看稿校验——NO_GHOSTWRITING，正文永远作者写
      topic: stringSchema("practice_open：作者自选的练笔主题/情境（可空，空则纯按种子题轮换）。"),
      techniqueHint: stringSchema("practice_open：想练的技法提示（如「开篇钩子」「潜文本」）。"),
      practiceSessionId: stringSchema("practice_draft/practice_review/practice_session 必填：本书练笔编号，取 practice_open 返回的 practiceSessionId 或 practice_sessions 列表项的 id。"),
      practiceReview: {
        type: "object",
        description: "practice_review：双视角看稿结果，宿主做结构校验。editorView/authorView 各含 verdict/points/followUp，oneThingToChange 恰好一件。",
        properties: {
          editorView: {
            type: "object",
            description: "网文责编视角：读者会不会划走、钩子爽点、节奏密度、手机屏体感。",
            properties: {
              verdict: stringSchema("总体判断。"),
              points: arraySchema("具体观察（落到稿子具体位置）。", { type: "string" }),
              followUp: stringSchema("追问作者的一个问题。"),
            },
            required: ["verdict", "followUp"],
            additionalProperties: false,
          },
          authorView: {
            type: "object",
            description: "原作者视角：人物动机、特此性细节、潜文本、情绪落点。",
            properties: {
              verdict: stringSchema("总体判断。"),
              points: arraySchema("具体观察（落到稿子具体位置）。", { type: "string" }),
              followUp: stringSchema("追问作者的一个问题。"),
            },
            required: ["verdict", "followUp"],
            additionalProperties: false,
          },
          oneThingToChange: stringSchema("下一稿只改这一件事：恰好一件，一句话说清改哪里、往哪个方向改。"),
        },
        required: ["editorView", "authorView", "oneThingToChange"],
        additionalProperties: false,
      },
      format: enumSchema(["sogou", "rime"], "practice_ime_dict：词库格式。sogou 纯词 txt（仓库无拼音依赖，词 + 空拼音退化格式）| rime dict.yaml。"),
    },
    required: ["bookId", "action"],
    additionalProperties: false,
  },
  "market.radar": {
    type: "object",
    properties: {
      action: enumSchema(["ranks", "scan", "query", "sample"], "操作：ranks 查榜单清单 | scan 扫描公开榜单 | query 查询历史快照与分析 | sample 采样番茄公开样章指标。"),
      platform: enumSchema(["qidian", "fanqie", "all"], "平台：qidian | fanqie | all。"),
      rankTypes: arraySchema("scan：榜单键列表。", { type: "string" }),
      rankType: stringSchema("query：榜单键过滤。"),
      maxPages: numberSchema("scan：最多翻页数（1–5）。"),
      fromDate: stringSchema("query：起始日期 YYYY-MM-DD。"),
      toDate: stringSchema("query：结束日期 YYYY-MM-DD。"),
      analyze: booleanSchema("query：是否生成题材/标题/字数分析。"),
      categories: arraySchema("题材过滤列表。", { type: "string" }),
      limit: numberSchema("每榜条数上限（最高 200）。"),
      fanqieBookId: stringSchema("sample：番茄公开书籍 ID（非当前作品）。"),
      maxChapters: numberSchema("sample：采样章数（默认 3，最多 3）。"),
    },
    required: ["action"],
    additionalProperties: false,
  },
  "skills.manage": {
    type: "object",
    properties: {
      action: enumSchema(
        ["list", "preview", "enable", "disable", "recommend", "check_compliance"],
        "操作：list 浏览写作技能市场与已启用清单 | preview 查看单个技能完整内容 | enable 启用技能到本书 | disable 从本书停用技能 | recommend 按建书设定推荐 | check_compliance 按已启用技能校验章节正文。",
      ),
      scope: enumSchema(["available", "enabled"], "list：available 查看全部市场技能（默认）| enabled 仅看本书已启用技能。"),
      kind: stringSchema("list：按分类筛选（opening/pacing/character/plot/prose/revision/platform/workflow）。"),
      query: stringSchema("list：按关键词搜索技能名、描述或标签。"),
      slug: stringSchema("preview：按技能 slug 查看完整内容。"),
      skillId: stringSchema("preview/enable/disable：单个技能 ID 或 slug。"),
      skillIds: arraySchema("enable/disable：要启用或停用的技能 ID / slug 列表。", { type: "string" }),
      maxCount: numberSchema("recommend：最多推荐条数（默认 6）。"),
      content: stringSchema("check_compliance：待检查的章节正文。"),
      chapterNumber: numberSchema("check_compliance：章节序号（可选）。"),
    },
    required: ["action"],
    additionalProperties: false,
  },
  "workflow.step": {
    type: "object",
    properties: {
      action: enumSchema(
        ["current", "list_runs", "inspect_run", "read_artifact", "submit", "blocker", "pause", "resume", "cancel", "retry_step", "jump_to", "approve", "reject"],
        "操作：current 读当前工序 | list_runs 查本书最近运行 | inspect_run 按 runId 查任意运行与产物索引 | read_artifact 按 runId+candidateId/stepId 分页读产物全文 | submit 提交产物 | blocker 报告阻塞 | pause/resume/cancel/retry_step/jump_to 控制运行 | approve/reject 确认或打回由叙述者把关的工序。",
      ),
      runId: stringSchema("inspect_run / read_artifact：目标运行 ID（省略时取当前活跃或最近一次运行）。"),
      candidateId: stringSchema("read_artifact：候选产物 ID。"),
      offset: numberSchema("read_artifact：读取字符偏移量（默认 0）。"),
      limit: numberSchema("list_runs：返回条数（默认 20）；read_artifact：读取字符数（默认 40000，传 0 读全部）。"),
      runRevision: numberSchema("当前运行版本号（submit/blocker 必填；控制类动作省略时自动取最新）。"),
      stepId: stringSchema("目标工序 ID（并行分支、read_artifact、jump_to、approve/reject 时指定）。"),
      kind: enumSchema(["scene-spec", "prose", "audit", "outline", "scene-deduction", "other"], "submit：产物类别。"),
      outcome: stringSchema("submit：分支工序的提交结果。"),
      payload: workflowStepPayloadSchema,
      payloadJson: stringSchema("submit：产物载荷 JSON 字符串。"),
      what: stringSchema("blocker：发生了什么。"),
      why: stringSchema("blocker：为什么卡住。"),
      suggestion: stringSchema("blocker：建议如何处理。"),
      reason: stringSchema("pause / reject：原因或打回意见。"),
      note: stringSchema("resume / jump_to / approve / reject：说明或意见。"),
      resetFromStepId: stringSchema("resume：暂停期间改动上游依赖时，指定从哪道工序起作废旧候选并重跑。"),
    },
    required: ["action"],
    additionalProperties: false,
  },
  "workflow.manage": {
    type: "object",
    properties: {
      target: enumSchema(["recipe", "agent"], "操作对象：recipe 工作流方案（默认）| agent 本书子代理帮手。"),
      action: enumSchema(
        ["list", "get", "versions", "diff", "create", "copy", "edit", "distill", "rollback", "label", "set_head", "set_default", "start", "proposal", "discard_proposal", "open_drawio", "sync_drawio"],
        "操作：list / get / versions / diff / create / copy / edit / distill / rollback / label / set_head / set_default / start / proposal / discard_proposal / open_drawio（导出 draw.io XML）/ sync_drawio（从 XML 同步回工作流）。已发布方案的 edit/sync_drawio 生成提议草稿，作者接受后生效。",
      ),
      recipeId: stringSchema("recipe：方案 ID（start 省略时用本书默认工作流）。"),
      agentId: stringSchema("agent：子代理 ID（如 nf-writer 或本书自定义 id）。"),
      newId: stringSchema("copy：复制生成的新 ID。"),
      copyFrom: stringSchema("copy/create/edit：复制来源 ID。"),
      rev: numberSchema("get / label / set_head / start：指定版本号（0 表示出厂版）。"),
      fromRev: numberSchema("diff / copy：源版本号（0 表示出厂版）。"),
      toRev: numberSchema("diff：目标版本号（省略取 head）。"),
      targetRev: numberSchema("rollback：要回退到的目标版本号（0 表示出厂版）。"),
      base_revision: numberSchema("recipe edit/sync_drawio 必填：读取返回的 revision。不一致时返回 stale/user_edited。"),
      expectedRevision: numberSchema("rollback：期望的账本修订号；recipe edit 的旧字段名，改用 base_revision。"),
      status: enumSchema(["draft", "published"], "recipe create/edit：草稿或直接发布（发布需结构无错）。"),
      name: stringSchema("新建/复制名称（agent 时也作 nameZh）。"),
      note: stringSchema("改动说明（edit 建议/帮手必填，写入版本历史）。"),
      label: stringSchema("里程碑标签名（label 传空清空）。"),
      ops: arraySchema(
        "recipe edit/create：图编辑指令数组（add_node / update_node / remove_node / connect / disconnect / set_meta）。",
        workflowGraphOpSchema,
      ),
      patch: {
        type: "object",
        description: "agent create/edit：帮手字段补丁。",
        properties: {
          nameZh: stringSchema("中文显示名。"),
          description: stringSchema("职责说明。"),
          prompt: stringSchema("完整角色提示词。"),
          tools: arraySchema("工具白名单。", { type: "string" }),
          defaultModel: stringSchema("默认模型（留空跟随主会话）。"),
        },
        additionalProperties: true,
      },
      steps: arraySchema("recipe distill：沉淀工序列表。", {
        type: "object",
        properties: {
          label: stringSchema("工序名称。"),
          kind: stringSchema("工序类型。"),
          tools: arraySchema("工具列表。", { type: "string" }),
          skills: arraySchema("技能列表。", { type: "string" }),
          agentId: stringSchema("执行帮手 ID。"),
        },
        additionalProperties: true,
      }),
      fromMessageRange: arraySchema("recipe distill：来源会话消息起止 ID（2 元素数组）。", { type: "string" }),
      chapterNumber: numberSchema("start：目标章节号。"),
      xml: stringSchema("sync_drawio：未压缩 draw.io mxfile XML。"),
    },
    required: ["action"],
    additionalProperties: false,
  },
  "media.manage": {
    type: "object",
    properties: {
      bookId: stringSchema("书籍 ID。"),
      action: enumSchema(
        ["list_providers", "list_assets", "generate", "bind_entity"],
        "操作：list_providers 查已配置多模态端点 | list_assets 查本书媒体资产 | generate 生成图片/视频（须作者确认；世界地图须带 planToken） | bind_entity 将资产绑定到角色/地点/地图层级。",
      ),
      kind: enumSchema(["image", "video", "audio", "storyboard-frame"], "媒体类别（generate 默认 image；list_assets 可选过滤）。"),
      capability: enumSchema(["text-to-image", "image-to-image", "image-to-video", "text-to-video"], "generate：能力类型（默认 text-to-image）。"),
      title: stringSchema("generate：资产标题。"),
      prompt: stringSchema("generate：画面提示词（严禁传 base64）。"),
      negativePrompt: stringSchema("generate：负面提示词（可选）。"),
      style: stringSchema("generate：画风描述（可选）。"),
      providerId: stringSchema("generate：指定媒体 Provider ID（省略自动选择）。"),
      size: stringSchema("generate：尺寸（如 1024x1024）。"),
      aspectRatio: stringSchema("generate：比例（如 16:9 / 3:4）。"),
      quality: stringSchema("generate：画质档位（可选）。"),
      seed: numberSchema("generate：随机种子（可选）。"),
      referenceAssetId: stringSchema("generate：参考图的合法 assetId（图生图/图生视频使用，禁传 base64）。"),
      planToken: stringSchema("generate：世界地图制图方案令牌（由 jingwei.write action=map mapAction=propose_cartography_plan 签发）。"),
      waitForCompletion: booleanSchema("generate：是否等待生成完成（默认 true）。"),
      assetId: stringSchema("bind_entity：目标媒体资产 ID。"),
      scope: enumSchema(["workflow-step", "world-map-layer", "character", "location", "scene", "chapter", "free"], "list_assets：按绑定范围过滤。"),
      entityId: stringSchema("list_assets：按绑定实体 ID 过滤。"),
      boundEntityRef: {
        type: "object",
        description: "generate / bind_entity：资产归属实体引用。",
        properties: {
          scope: enumSchema(["workflow-step", "world-map-layer", "character", "location", "scene", "chapter", "free"], "实体范围。"),
          entityId: stringSchema("实体 ID（如角色经纬 ID 或地图层级 ID）。"),
          subId: stringSchema("子标识（可选）。"),
        },
        required: ["scope", "entityId"],
        additionalProperties: false,
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
  "writing.method": {
    type: "object",
    properties: {
      action: enumSchema(
        ["list", "get", "set", "pace", "suggest", "inspire"],
        "list 可选写作法 | get 当前写作法、层问题、本章三问、节奏锚点与本书节奏档位 | set 切换（作者确认后）| pace 设本书节奏档位（作者确认后）| suggest 某层给方向 | inspire 按进度给灵感；suggest/inspire 只建议不写入。",
      ),
      methodId: stringSchema("set：写作法 id。"),
      pace: enumSchema(["brisk", "standard", "slow-burn", "custom"], "pace：brisk 快节奏爽文 | standard 标准 | slow-burn 慢热长线 | custom 恢复已保留的自定义节奏。"),
      layerId: stringSchema("suggest：层 id，缺省当前层。"),
      chapterNumber: numberSchema("章号，缺省下一章。"),
      note: stringSchema("作者的想法或卡点。"),
    },
    required: ["action"],
    additionalProperties: false,
  },
};

/**
 * 面向模型的精简 schema：
 * 下游工具（chapter.preflight / chapter.commit / chapter.audit）的 sceneSpec 由服务端按章缓存、
 * 可完全省略；不再导出空 properties 对象（会触发 Gemini 兼容网关塞入必填占位键 reason 导致校验冲突）。
 * 服务端 validationInputSchema 仍保留完整 sceneSpec 校验以兼容测试与显式传入。
 */
const SCENE_SPEC_OMIT_MODEL_TOOLS: readonly string[] = ["chapter.preflight", "chapter.commit", "chapter.audit"];

/**
 * 模型面 schema 的嵌套对象骨架化：只保留少量提示键 + additionalProperties: true，
 * 完整枚举/字段结构由服务端 validationInputSchema 校验并返回中文错误。
 * 详细写法文档在内置技能 nf-world-map（地图）与各写作技能里，按需加载。
 */
/** 递归剥离 description（模型面瘦身用；服务端完整 schema 不受影响）。 */
function stripDescriptions(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripDescriptions);
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === "description") continue;
      out[key] = stripDescriptions(value);
    }
    return out;
  }
  return node;
}

function slimObject(schema: unknown, keepKeys: readonly string[]): Record<string, unknown> {
  const node = schema as Record<string, unknown>;
  const props = (node.properties ?? {}) as Record<string, unknown>;
  const slimProps: Record<string, unknown> = {};
  for (const key of keepKeys) {
    if (props[key]) slimProps[key] = stripDescriptions(props[key]);
  }
  // 网关约束：object 必须有非空 properties，保底塞入一个提示键。
  if (Object.keys(slimProps).length === 0) {
    slimProps._ = { type: "string", description: "占位键：请按技能文档传完整字段。" };
  }
  return {
    type: "object",
    ...(typeof node.description === "string" ? { description: node.description } : {}),
    properties: slimProps,
    additionalProperties: true,
  };
}

/** jingwei.write 模型面瘦身：嵌套对象只留必填/核心键，省下的枚举与示例见 nf-world-map 技能与服务端校验报错。 */
const JINGWEI_WRITE_MODEL_SLIMS: Readonly<Record<string, readonly string[]>> = {
  streetArea: ["countryCode", "city", "street"],
  belief: [],
  location: ["name", "kind", "parent"],
  route: ["from", "to", "distance", "terrain"],
  map: ["name", "scaleTier", "kind"],
  wrap: ["name", "scaleTier", "kind"],
  place: ["location", "mapId", "pos"],
  voyage: ["fromLocationId", "toLocationId", "departChapter"],
  stage: ["name", "chapterRange"],
  rebuild: ["mapId", "kind"],
  pos: ["u", "v", "lat", "lon", "x", "y", "z"],
  stack: ["order", "layerKind", "label"],
  entries: [],
};

/**
 * 模型面保留的顶层标量键：覆盖最常用的设定写入与地图协作参数。
 * 低频/废弃兼容键（entryKey、stagingId/stagingDecision、fieldsJson/fieldsPatchJson、
 * scopeLocationId、expectedRevision、summaryMd、relatedEntryIds、visibility 等）不发给模型——
 * 服务端 validationInputSchema 仍完整接收，老会话与技能文档里的用法不受影响。
 */
const JINGWEI_WRITE_MODEL_SCALARS: readonly string[] = [
  "bookId", "action", "streetArea", "revisionId", "title", "contentMd", "category", "layer",
  "aliases", "tags", "fields", "entryId", "mode", "confirmCanonEdit", "reason", "source",
  "evidence", "status", "entries",
  "sourceName", "targetName", "relationType", "description", "chapterNumber",
  "fieldKey", "oldValue", "newValue", "fieldsPatch",
  "name", "kind", "goal", "relatedEntryTitles", "evidenceNote",
  "mapAction", "belief", "mapId", "scaleTier", "mapKind", "aspectMode", "pos", "stack",
  "includeLocationIds", "style", "label", "assetId", "activate",
  "location", "route", "map", "wrap", "place", "voyage", "stage", "rebuild",
  "child", "parent", "base_revision", "ops", "overridePinned", "versionId",
];

/** 低频键的 description 在模型面省略：键名本身已自解释，用法见技能文档与服务端报错。 */
const JINGWEI_WRITE_MODEL_NO_DESC: readonly string[] = [
  "revisionId", "aliases", "tags", "mode", "status", "source", "evidence",
  "fieldKey", "oldValue", "newValue", "name", "kind", "goal", "relatedEntryTitles", "evidenceNote",
  "mapId", "scaleTier", "mapKind", "aspectMode", "includeLocationIds", "style", "label",
  "assetId", "activate", "child", "parent", "overridePinned", "versionId",
];

function slimJingweiWriteSchema(schema: ToolInputSchema): ToolInputSchema {
  const properties: Record<string, unknown> = {};
  for (const key of JINGWEI_WRITE_MODEL_SCALARS) {
    const value = schema.properties[key];
    if (!value) continue;
    if (key === "entries") {
      // 批量条目：键名与顶层同义，模型面省略逐字段展开，只保留数组与单条骨架。
      const items = (value as Record<string, unknown>).items as Record<string, unknown>;
      properties[key] = {
        type: "array",
        description: "批量写入多条设定（最多 20 条）；每条字段含义同顶层同名参数，完整校验在服务端。",
        items: slimObject(items, ["action", "title", "contentMd", "category", "layer", "entryId", "reason"]),
      };
      continue;
    }
    const slimKeys = JINGWEI_WRITE_MODEL_SLIMS[key];
    if (slimKeys) {
      properties[key] = slimObject(value, slimKeys);
      continue;
    }
    properties[key] = JINGWEI_WRITE_MODEL_NO_DESC.includes(key) ? stripDescriptions(value) : value;
  }
  return { ...schema, properties };
}

function toModelFacingSchema(name: string, schema: ToolInputSchema): ToolInputSchema {
  let result = schema;
  if (SCENE_SPEC_OMIT_MODEL_TOOLS.includes(name) && schema.properties.sceneSpec) {
    const { sceneSpec: _omitted, ...restProperties } = schema.properties;
    result = { ...schema, properties: restProperties };
  }
  if (name === "jingwei.write") {
    result = slimJingweiWriteSchema(result);
  }
  if (name === "workflow.step") {
    // payload 里的 sceneSpec/deduction 完整结构与 chapter.blueprint 同源（那边展开过一次）；
    // 模型面省略 sceneSpec 并把 deduction 骨架化，服务端完整校验不变。
    const payload = result.properties.payload as Record<string, unknown> | undefined;
    if (payload) {
      const props = { ...(payload.properties as Record<string, unknown>) };
      delete props.sceneSpec;
      if (props.deduction) props.deduction = slimObject(props.deduction, ["premiseRef", "survivorPick"]);
      result = {
        ...result,
        properties: {
          ...result.properties,
          payload: { ...payload, properties: props },
        },
      };
    }
  }
  return result;
}

/** 模型看到的 schema；与 NOVEL_TOOL_SCHEMAS（服务端校验用的完整 schema）不同的工具才另给一份。 */
export function getModelFacingToolSchema(name: string): ToolInputSchema | undefined {
  const schema = NOVEL_TOOL_SCHEMAS[name];
  return schema ? toModelFacingSchema(name, schema) : undefined;
}
