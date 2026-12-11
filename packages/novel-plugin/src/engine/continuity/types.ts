/**
 * 11 类零 AI 连续性检查引擎的输入/输出契约。
 *
 * 设计约定（与文以载道 continuityChecker 一致的哲学，落到本仓库数据底座上）：
 * 1. 纯规则、毫秒级、完全不调 LLM：同一份数据每次算出同样结果；
 * 2. 只报告不修改：判断哪里该改是作者的事；
 * 3. 输入是与存储无关的纯数据投影（loadContinuityInput 负责从 SQLite / 书籍目录装配），
 *    检查器本身不碰数据库，单测可以全内存构造。
 */

export interface ContinuityQuote {
	readonly chapter: number;
	readonly text: string;
}

/** 参与连续性检查的一条状态记录（事实或状态流水的投影）。 */
export interface ContinuityStateRecord {
	/** 记录 id（事实 id / 流水行 id，豁免指纹的一部分）。 */
	readonly id: string;
	/** 主体（人物 / 物品 / 地点的规范名或实体 id）。 */
	readonly subject: string;
	/** 实体 id（能解析到时），精确匹配用。 */
	readonly subjectEntityId?: string;
	/** 原始字段 / 谓词写法（如「修为」「当前境界」），归一的输入。 */
	readonly rawKey: string;
	/** 值原文。 */
	readonly value: string;
	/** 值来自哪一章。 */
	readonly chapter: number;
	/** 该值原本是什么（有交接语义时，如「从城东到城西」的城东）。 */
	readonly previousValue?: string;
	/** 变化原因（突破 / 跌境 / 重伤等），写了原因的实力变化不算矛盾。 */
	readonly reason?: string;
	/** 来源档位（裁决与透明提示用）。 */
	readonly source: "author" | "explicit-text" | "ai-inferred" | "unknown";
	/** 真实来源原句；来源章可能不同于事实生效章。 */
	readonly quote?: ContinuityQuote;
}

/** 事件投影：某人（agent）在某章对某人/某物（object）做了什么。 */
export interface ContinuityEventRecord {
	readonly id: string;
	readonly chapter: number;
	readonly kind: string;
	/** 行动方（名字或实体 id）。 */
	readonly agent: string;
	readonly agentEntityId?: string;
	readonly predicate: string;
	readonly object: string;
	readonly objectEntityId?: string;
	/** 正文证据（一句话原文）。 */
	readonly evidence?: string;
	/** null 表示已核对正文，但未能确认原句。 */
	readonly quote?: ContinuityQuote | null;
}

/** 场景投影（章内有序）。 */
export interface ContinuitySceneRecord {
	readonly id: string;
	readonly chapter: number;
	readonly ordinal: number;
	readonly title: string;
	/** 出场实体（名字或实体 id）。 */
	readonly characters: readonly string[];
	/** 场景地点（地点实体 id 或名字）。 */
	readonly location?: string;
	readonly pov?: string;
	readonly summary?: string;
	readonly outcome?: string;
}

/** 章出场名单投影：某章里以任何形式出场 / 被提及的实体。 */
export interface ContinuityMentionRecord {
	readonly chapter: number;
	readonly entityId?: string;
	readonly name: string;
	/** 首次命中在正文里的一句话（能拿到时）。 */
	readonly evidence?: string;
	/** 该次提及是否「作为活人行动/说话」（true）还是仅被提及/回忆（false/undefined）。 */
	readonly acting?: boolean;
	readonly quote?: ContinuityQuote | null;
}

/** 伏笔投影。 */
export interface ContinuityForeshadowRecord {
	readonly id: string;
	readonly title: string;
	/** planted / progressed / resolved / abandoned（本仓库 foreshadow-phase 口径）。 */
	readonly status: string;
	readonly plantedChapter?: number;
	/** 最近一次被提及/推进的章号（零提及判定用）。 */
	readonly lastTouchedChapter?: number;
	/** 作者预定的回收章 / 区间终点（expectedPayoffChapter）。 */
	readonly expectedPayoffChapter?: number;
	/** 是否核心悬念（核心悬念在完结书里升级为硬错误）。 */
	readonly core?: boolean;
}

/** 人物关系投影：A 与 B 在某章处于某种关系。 */
export interface ContinuityRelationRecord {
	readonly id: string;
	readonly a: string;
	readonly b: string;
	readonly label: string;
	readonly chapter: number;
	readonly quote?: ContinuityQuote;
}

/** 设定条目上的同义字段投影：同一实体 fields 里的键值对（归一冲突检查的输入）。 */
export interface ContinuityEntityFieldRecord {
	readonly entityId: string;
	readonly entityName: string;
	readonly entityKind: "character" | "item" | "location" | "other";
	/** fields_json 里的键值对（键是原始写法）。 */
	readonly fields: Readonly<Record<string, string>>;
	/** 各键的来源档位（未知时按 unknown）。 */
	readonly fieldSources?: Readonly<Record<string, "author" | "explicit-text" | "ai-inferred" | "unknown">>;
}

export interface ContinuityInput {
	readonly bookId: string;
	/** 全书是否已完结：完结后未回收伏笔 / 未闭合核心悬念从 warning 升级为 error。 */
	readonly completed: boolean;
	/** 当前最大章号。 */
	readonly currentChapter: number;
	/** 伏笔「零提及」判定的章数阈值（来自本书节奏档案）。 */
	readonly dormantChaptersThreshold: number;
	readonly stateRecords: readonly ContinuityStateRecord[];
	readonly events: readonly ContinuityEventRecord[];
	readonly scenes: readonly ContinuitySceneRecord[];
	readonly mentions: readonly ContinuityMentionRecord[];
	readonly foreshadows: readonly ContinuityForeshadowRecord[];
	readonly relations: readonly ContinuityRelationRecord[];
	readonly entityFields: readonly ContinuityEntityFieldRecord[];
}

export type ContinuityIssueKind =
	| "dead-return" // 1. 死亡/退场角色无解释再登场
	| "premature-familiar" // 2. 未登场先熟识 / 提前引用
	| "bilocation" // 3. 同章异地分身
	| "realm-continuity" // 4. 实力/境界倒退或跳变
	| "item-ownership" // 5. 关键物品归属冲突
	| "relation-contradiction" // 6. 人物核心关系矛盾
	| "knowledge-leak" // 7. 知情边界泄密
	| "foreshadow-dormant" // 8. 超期沉睡伏笔
	| "foreshadow-overdue" // 9. 临期/逾期未兑现伏笔
	| "completed-unresolved" // 10. 完结书未回收伏笔/未闭合悬念硬校验
	| "synonym-slot-conflict"; // 11. 同义属性槽位值冲突

export type ContinuitySeverity = "error" | "warning" | "info";

export interface ContinuityIssue {
	readonly kind: ContinuityIssueKind;
	readonly severity: ContinuitySeverity;
	readonly title: string;
	readonly detail: string;
	readonly entity?: string;
	readonly entityId?: string;
	readonly chapter?: number;
	readonly evidence?: string;
	readonly priorQuote?: ContinuityQuote;
	readonly currentQuote?: ContinuityQuote;
	/** 稳定指纹：同一成因每次检查结果一致，豁免按它匹配。 */
	readonly fingerprint: string;
	/** 发生了什么 / 为什么要看 / 建议怎么做；前端与叙述者不得按 kind 自造文案。 */
	readonly explanation: {
		readonly whatHappened: string;
		readonly whyItMatters: string;
		readonly suggestedAction: string;
	};
}

export interface ContinuityExemptionRecord {
	readonly fingerprint: string;
	readonly kind: ContinuityIssueKind;
	/** 豁免原因（必填，如「假死伏笔，第 80 章揭晓」）。 */
	readonly reason: string;
	readonly createdAt: number;
	/** 豁免时的告警标题快照，已豁免列表里展示用（检查引擎演化后指纹仍能被人读懂）。 */
	readonly titleSnapshot?: string;
}

export interface ContinuityReport {
	readonly bookId: string;
	readonly checkedAt: number;
	/** 未豁免的告警（按章号、指纹排序）。 */
	readonly issues: readonly ContinuityIssue[];
	/** 命中豁免、本次仍检出的告警（已豁免列表用）。 */
	readonly exempted: readonly ContinuityIssue[];
	readonly summary: string;
	readonly stats: Readonly<Record<ContinuityIssueKind, number>>;
}
