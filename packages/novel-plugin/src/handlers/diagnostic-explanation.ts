/**
 * 诊断人话层 —— 所有拦截/告警都必须给出「发生了什么 / 为什么要看 / 建议怎么做」。
 *
 * 纪律：前端与叙述者不得按 code 自造文案，一律读 explanation。
 * 参考 neuro-book WorldIssue：code 只用于去重与统计，展示走结构化解释。
 */

export interface DiagnosticExplanation {
  /** 客观发生了什么（不带评价） */
  readonly whatHappened: string;
  /** 为什么值得关注（影响什么） */
  readonly whyItMatters: string;
  /** 建议的下一步动作（具体到工具或操作） */
  readonly suggestedAction: string;
}

export interface ExplainedDiagnostic<TCode extends string = string> {
  readonly code: TCode;
  readonly message: string;
  readonly explanation: DiagnosticExplanation;
  /** persistent=数据层问题，修好前会反复出现；advisory=一次性提醒 */
  readonly kind: "persistent" | "advisory";
}

type ExplanationTemplate = DiagnosticExplanation & { readonly kind: ExplainedDiagnostic["kind"] };

/** 写前硬门与告警的解释表。 */
const PREFLIGHT_EXPLANATIONS: Record<string, ExplanationTemplate> = {
  "missing-directive": {
    kind: "persistent",
    whatHappened: "本次没有拿到可用的本章目标：既没有用户一句指示，设定里也没有可用的本章焦点或大纲。",
    whyItMatters: "没有明确目标时，模型只能靠猜或用写作理论填字数，写出来的章节大概率跑偏且难修。",
    suggestedAction: "给一句本章要发生什么（至少 8 个字），或先在设定与地图里写好本章焦点/大纲后再做写前检查。",
  },
  "empty-recent-progress": {
    kind: "persistent",
    whatHappened: "这本书已有正式章节，但近章摘要与时间线记忆都是空的。",
    whyItMatters: "写手看不到前文事实，会自行编造前情，导致与已发布章节冲突。",
    suggestedAction: "先让叙述者补结算近章记忆；若这些章是废稿，先清掉空进度再写。",
  },
  "high-risk-pending": {
    kind: "persistent",
    whatHappened: "存在高风险的待确认叙事事件。",
    whyItMatters: "这些事件尚未成为可信事实；若直接续写，可能把未确认设定当既定事实用。",
    suggestedAction: "不影响继续写；拿不准作者意图时由叙述者用 AskUserQuestion 一次问清，作者也可在面板随时核对或撤销。",
  },
  "book-not-found": {
    kind: "persistent",
    whatHappened: "无法读取当前书籍的驾驶舱数据。",
    whyItMatters: "缺少书籍元数据时无法判断进度、卷纲与平台，写前检查不可信。",
    suggestedAction: "确认书籍绑定正常；必要时在「我的作品」重新校验绑定。",
  },
  "book-config-unreadable": {
    kind: "persistent",
    whatHappened: "本书的 book.json 存在，但内容无法解析为配置。",
    whyItMatters: "写作依赖书籍配置（字数目标、平台、门禁开关）；配置不可读时继续写会绕过这些门禁。",
    suggestedAction: "检查 book.json 是否为合法 JSON（可从备份恢复），修复后重试写章。",
  },
  "style-disabled": {
    kind: "advisory",
    whatHappened: "本书没有启用任何写作技能，文风通道是空的。",
    whyItMatters: "缺少文风约束时，语言容易向模型默认腔调漂移，出现 AI 味。",
    suggestedAction: "在写作技能面板启用 1–2 个技法，或新建一条文风技能后再写。",
  },
  "hooks-overdue": {
    kind: "advisory",
    whatHappened: "有到期或临近到期的伏笔尚未处理。",
    whyItMatters: "长期悬置的伏笔会让读者感到承诺未兑现；越拖越难自然回收。",
    suggestedAction: "在本章安排推进或兑现，或在伏笔条目里更新其状态与期限。",
  },
  "volume-focus-missing": {
    kind: "advisory",
    whatHappened: "大纲里没有设置卷纲。",
    whyItMatters: "缺少本卷目标时，中盘容易失去方向，章节各自为战。",
    suggestedAction: "先生成卷纲草案，确认后再写入。",
  },
  "volume-range-drift": {
    kind: "advisory",
    whatHappened: "要写的章号不在当前卷的章号区间内。",
    whyItMatters: "卷纲与实际进度已脱节。带着错卷的目标写下去，本章会服务于错误的主线，卷末收束时对不上；写章会被拦住，这一次会白跑。",
    suggestedAction: "把覆盖该章号的卷设为当前卷，或修正卷区间后再写。",
  },
  "platform-target-mismatch": {
    kind: "advisory",
    whatHappened: "本书设定的章目标字数不在目标平台的建议区间内。",
    whyItMatters: "章长明显偏离平台习惯会影响读者留存与推荐表现。",
    suggestedAction: "在书籍设置里调整每章目标字数，或改用更匹配的平台设置。",
  },
  "short-directive": {
    kind: "advisory",
    whatHappened: "本章指示过短，不足以约束写作方向。",
    whyItMatters: "太短的指示等于没有目标，模型会自行补足意图。",
    suggestedAction: "补一句具体的本章目标：谁、要做什么、结果指向哪。",
  },
  "focus-default-only": {
    kind: "advisory",
    whatHappened: "本次没有用户指示，已用设定里的本章焦点生成了默认目标。",
    whyItMatters: "默认目标可能与你当下的意图不同，写完再改成本更高。",
    suggestedAction: "确认这个默认目标，或补一句自己的指示。",
  },
  "empty-chapter-summary": {
    kind: "advisory",
    whatHappened: "设定里还没有章节摘要。",
    whyItMatters: "写前只能依赖叙事记忆事件，前情颗粒度更粗。",
    suggestedAction: "拆书入库或做一次章后结算，把章摘要补齐。",
  },
  "skills-not-acknowledged": {
    kind: "advisory",
    whatHappened: "本章相关的写作技能里，有一部分当前会话还没有实际读过。",
    whyItMatters: "这只是告知，不阻断写章：入口只看有没有读过，真正把关在保存前——硬性违规会拒绝保存。没读技能不等于写不合规，读了也不等于写得合规。",
    suggestedAction: "先判断哪些技能与本章确实相关，读过后再写。",
  },
  "audit-stale": {
    kind: "advisory",
    whatHappened: "有章节在审计之后又被修改过，现有审计结论已经不对应当前正文。",
    whyItMatters: "那些章显示「审计通过」，但结论是对修改前的正文得出的，问题可能仍然存在。",
    suggestedAction: "对这些章重新做一次审计，再据新结论决定是否修订。",
  },
  "spatial-continuity": {
    kind: "advisory",
    whatHappened: "世界地图的角色位置锚点之间存在空间连续性矛盾。",
    whyItMatters: "角色在无法通行的时间里跨越两地、走进唯一通路被封锁的地点，或毫无交代地进入敌对势力腹地，读者会立刻出戏；带着矛盾继续写，后面的章节会把错误越滚越大。",
    suggestedAction: "打开世界地图核对相关角色的位置锚点：要么在正文里补一段合理的行程交代（绕行、传送阵、被俘押送等），要么修正锚点或正文；核对完再决定本章怎么写。",
  },
  "critical-recall-channel-failed": {
    kind: "persistent",
    whatHappened: "写前召回时硬设定通道超时或出错，召回包里没有硬设定与本书规则。",
    whyItMatters: "硬约束是不可违背的设定底线；它缺席时写出来的正文极有可能写崩设定，且往往要整章返工。",
    suggestedAction: "重新做一次写前检查再试；持续失败时检查本书数据是否可读、适当减小召回范围，恢复前不要写本章正文。",
  },
  "recall-channel-degraded": {
    kind: "advisory",
    whatHappened: "写前召回包比应有内容薄：有的召回通道超时或出错，或部分关键卡片因预算不足被裁掉。",
    whyItMatters: "缺失的通道内容（人物状态、伏笔、事实或联想检索）不会进入写作上下文，正文可能接不上前文或漏推进伏笔。",
    suggestedAction: "不阻断写章，但建议先重新做一次写前检查；召回预算是内置固定值不能调大，反复出现时请精简条目内容。",
  },
};

const FALLBACK: ExplanationTemplate = {
  kind: "advisory",
  whatHappened: "检测到一个需要关注的问题。",
  whyItMatters: "它可能影响本章的连续性或发布合规。",
  suggestedAction: "查看详情信息并按提示处理；不确定时先做写前检查或发布检查。",
};

/** 按 code 取解释；未登记的 code 返回兜底解释而不是空。 */
export function explainDiagnostic<TCode extends string>(
  code: TCode,
  message: string,
): ExplainedDiagnostic<TCode> {
  const template = PREFLIGHT_EXPLANATIONS[code] ?? FALLBACK;
  return {
    code,
    message,
    kind: template.kind,
    explanation: {
      whatHappened: template.whatHappened,
      whyItMatters: template.whyItMatters,
      suggestedAction: template.suggestedAction,
    },
  };
}

/** 该 code 是否已登记解释（供契约测试使用）。 */
export function hasDiagnosticExplanation(code: string): boolean {
  return code in PREFLIGHT_EXPLANATIONS;
}

/** 已登记的全部 code。 */
export function listExplainedDiagnosticCodes(): string[] {
  return Object.keys(PREFLIGHT_EXPLANATIONS);
}

/** 把三段式解释拼成作者可读的一整段，前端与叙述者都走这里，避免各写各的。 */
export function formatAuthorExplanation(explanation: DiagnosticExplanation): string {
  return [
    `发生了什么：${explanation.whatHappened}`,
    `为什么要看：${explanation.whyItMatters}`,
    `建议怎么做：${explanation.suggestedAction}`,
  ].join("\n");
}

/**
 * 作者可见文案里不该再出现错误码、工具名或抽取器这类内部词。
 * 机器码仍可走独立的 `code` / `error` 字段，不拼进 explanation。
 */
export function isAuthorFacingDetail(text: string | undefined): boolean {
  const value = text?.trim() ?? "";
  if (!value) return false;
  if (/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+$/i.test(value)) return false;
  if (/\b(generateText|extractor|LLM|force=true|useLlmExtraction|pipeline\.write|memory\.(settle_chapter|settle_range|events|bulk_approve))\b/i.test(value)) return false;
  if (/抽取器|错误码|hash|version\b/i.test(value)) return false;
  return true;
}

/** 叙事事件风险等级 → 解释（供 memory pending 展示）。 */
export function explainNarrativeEventRisk(input: {
  readonly riskLevel: string;
  readonly eventType: string;
  readonly chapterNumber: number;
}): ExplainedDiagnostic {
  const high = input.riskLevel === "high";
  return {
    code: `narrative-event-${input.riskLevel}`,
    message: `第${input.chapterNumber}章抽出一条待确认事件（风险 ${high ? "高" : input.riskLevel === "low" ? "低" : "中"}）。`,
    kind: high ? "persistent" : "advisory",
    explanation: {
      whatHappened: `章后结算从第${input.chapterNumber}章抽出一条待确认事件，风险${high ? "较高" : "不高"}，还没有记成既定事实。`,
      whyItMatters: high
        ? "高风险事件可能改写世界规则或人物设定；未确认就被当事实使用会造成后续大范围冲突。"
        : "未确认事件不会进入写作上下文，相关信息在续写时可能缺失。",
      suggestedAction: high
        ? "核对正文证据后批准或拒绝；若判断有误可直接拒绝并手工补写正确事实。"
        : "确认无误后批准即可，或批量批准同类低风险事件。",
    },
  };
}
