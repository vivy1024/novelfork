/**
 * quiet-chapter 舒缓章反套路保护。
 *
 * ── 解决什么问题 ──
 * 大纲/章纲评估器如果用同一把尺子量所有章，会系统性误伤舒缓章：
 * 战后余韵、日常互动、情感升温、世界风物展开这些章节，按「章末大反转/突袭黑影/倒计时危机」
 * 的标准去要求，等于逼着作者在每章结尾都塞爆炸——读者的呼吸被打碎，
 * 抒情场景被催成注水悬疑。这就是「套路化评估」最经典的误伤。
 *
 * ── 判据来源（手写，非 AI 蒸馏） ──
 * 1. 斯怀特 Scene ↔ Sequel 呼吸律：冲突场景（Scene）之后必须有反应场景（Sequel——
 *    消化后果、权衡抉择、定下新目标）。Sequel 不是水章，它是呼吸的另一半；
 *    用 Scene 的标准评估 Sequel 是范畴错误。
 * 2. 契诃夫特此性细节（the particularity）：抒情章的价值不在情节推进，
 *    而在只有这本书这个人物这一刻才有的那个细节——茶凉了的温度、没说出口的那半句话。
 *    评估它们要看细节是否特此、潜文本是否有张力、情绪落点是否准。
 *
 * ── 用法 ──
 * 评估器先问「这章的意图是什么」。意图落入 QUIET_INTENTS 之一，
 * 禁止套用冲突章的硬要求（章末反转/突袭/倒计时），
 * 评估标准自动切换为 QUIET_CRITERIA 的三件套。
 */
import type { CraftCapsule } from "./types.js";

/** 舒缓章意图（判据输入，不是评估结果）。 */
export type QuietChapterIntent =
	| "daily-interaction" // 日常互动
	| "aftermath" // 战后/事件后余韵
	| "bonding" // 情感升温
	| "world-texture"; // 世界风物展开

export const QUIET_INTENT_LABEL: Readonly<Record<QuietChapterIntent, string>> = {
	"daily-interaction": "日常互动",
	aftermath: "战后余韵",
	bonding: "情感升温",
	"world-texture": "世界风物展开",
};

export const QUIET_INTENTS: readonly QuietChapterIntent[] = [
	"daily-interaction",
	"aftermath",
	"bonding",
	"world-texture",
];

/**
 * 冲突章硬要求里，对舒缓章必须禁止的三件套。
 * 评估器输出这三类要求时，若章意图为舒缓章，判定为误伤并拒绝该评估。
 */
export const FORBIDDEN_FOR_QUIET = [
	"章末大反转",
	"突袭黑影",
	"倒计时危机",
] as const;

/** 舒缓章的三件套评估标准（替代冲突章尺子）。 */
export const QUIET_CRITERIA = {
	/** 特此性细节：有没有只有这本书这个人物这一刻才有的那个细节。 */
	particularDetail: "特此性细节",
	/** 潜文本张力：表面平静之下，没说出口的东西有没有张力。 */
	subtextTension: "潜文本张力",
	/** 情绪落点：章末读者的情绪有没有落在作者想要的位置上。 */
	emotionalLanding: "情绪落点",
} as const;

export type QuietCriterion = keyof typeof QUIET_CRITERIA;

/**
 * 判断章意图是否为舒缓章。接受自由文本意图（作者或章纲填的），
 * 用关键词归并——认不出的一律不当舒缓章（宁可按冲突章标准严评，不可放水）。
 */
export function resolveQuietIntent(intentText: string | null | undefined): QuietChapterIntent | null {
	if (!intentText?.trim()) return null;
	const text = intentText.trim();
	if (/日常|互动|闲|相处|同居|同行|逛街|用饭|吃饭|茶|闲聊/iu.test(text)) return "daily-interaction";
	if (/余韵|战后|事后|善后|余波|疗伤|休整|收拾|葬礼|祭拜/iu.test(text)) return "aftermath";
	if (/升温|情愫|心动|告白|和解|交心|感情|羁绊|亲密关系/iu.test(text)) return "bonding";
	if (/风物|风土|世情|风俗|风土人情|集市|节庆|世界观展开|民俗|景色/iu.test(text)) return "world-texture";
	return null;
}

export function isQuietChapter(intentText: string | null | undefined): boolean {
	return resolveQuietIntent(intentText) !== null;
}

/**
 * 反套路保护判据：输入章意图与评估器给出的要求/建议文本，
 * 判定该评估是否误伤了舒缓章。
 *
 * 返回 null 表示无误伤（冲突章随便评，或舒缓章的评估已合规）；
 * 返回对象表示误伤成立：哪些违禁要求命中、应当切换到什么标准。
 */
export function detectQuietChapterViolation(
	intentText: string | null | undefined,
	evaluationText: string | null | undefined,
): {
	readonly intent: QuietChapterIntent;
	readonly hitRequirements: readonly string[];
	readonly shouldUseCriteria: typeof QUIET_CRITERIA;
	readonly reason: string;
} | null {
	const intent = resolveQuietIntent(intentText);
	if (!intent) return null;
	if (!evaluationText?.trim()) return null;
	const hits: string[] = [];
	// 三件套违禁词的同义形态都拦：反转/突袭/黑影/倒计时/危机/悬念钩子强加。
	const patterns: ReadonlyArray<{ readonly label: string; readonly regex: RegExp }> = [
		{ label: "章末大反转", regex: /章末.{0,12}反转|结尾.{0,8}反转|末段.{0,8}反转/iu },
		{ label: "突袭黑影", regex: /突袭|黑影|杀机|刺客|袭击|埋伏|遇袭/iu },
		{ label: "倒计时危机", regex: /倒计时|危机降临|大难临头|末日|时限.{0,6}危机|陡然生变|节外生枝|横生波澜/iu },
		{ label: "强行悬念钩", regex: /必须.{0,8}悬念|应当.{0,8}钩子|需要.{0,8}钩子|加上.{0,4}悬念|制造悬念/iu },
	];
	for (const { label, regex } of patterns) {
		if (regex.test(evaluationText)) hits.push(label);
	}
	if (hits.length === 0) return null;
	return {
		intent,
		hitRequirements: hits,
		shouldUseCriteria: QUIET_CRITERIA,
		reason:
			`本章意图是「${QUIET_INTENT_LABEL[intent]}」（舒缓章），评估却按冲突章标准要求${hits.map((hit) => `「${hit}」`).join("、")}——` +
			"这是用错了尺子。舒缓章的工作不是制造新危机，而是消化、沉淀、让人物和世界活过来；" +
			`请改用三件套评估：${QUIET_CRITERIA.particularDetail}、${QUIET_CRITERIA.subtextTension}、${QUIET_CRITERIA.emotionalLanding}。`,
	};
}

/** 舒缓章保护本身的胶囊（并入章纲场景步）。 */
export const QUIET_CHAPTER_CAPSULE: CraftCapsule = {
	id: "quiet-chapter-protection",
	stage: "chapter-scenes",
	title: "喘息章别硬塞爆炸，它的好坏另有一把尺子",
	whyItBreaks:
		"按「每章结尾都要炸」的套路评所有章，会把抒情章逼成注水悬疑：茶还没凉就闯进来一个黑影。读者刚被高潮喂饱，正需要跟着人物消化后果、咂摸滋味——这个空当不是偷懒，是呼吸。斯怀特把呼吸律写成 Scene ↔ Sequel：没有 Sequel 的连续高潮，读者会麻；而 Sequel 的好坏不看危机，看三样东西——特此性细节（只有这本书这个人物这一刻才有的细节）、潜文本张力（表面平静下没说出口的东西）、情绪落点（章末读者的情绪落没落在该落的位置）。",
	selfCheckQuestions: [
		"这章是舒缓章的话，它的特此性细节是什么——换成别的书别的人物还成立吗？",
		"表面平静之下，有没有没说出口的东西在拽着读者？",
		"章末读者的情绪，落在我想要的位置上了吗，还是被一个硬塞的危机打断了？",
	],
	aiCoachPrompt:
		"先确认本章意图：若是日常互动/战后余韵/情感升温/世界风物展开，禁止要求章末反转、突袭、倒计时危机；改用三件套追问——特此性细节是什么、潜文本张力在哪里、情绪落点准不准。若作者自己给舒缓章加了硬危机，追问这场危机是否服务于消化与沉淀，还是只是「觉得该加点料」。",
};
