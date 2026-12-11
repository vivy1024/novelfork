/**
 * 立书与大纲规律胶囊库的契约。
 *
 * ── 为什么这个库必须是手写 checked-in 的数据 ──
 * 让运行时 AI 把写作规律现场「蒸」出来的路已被证伪：
 * 没配 API key 就完全不能用；同一份材料两次蒸出的规律不一样，作者无从判断该信哪次；
 * 而「教人怎么写」的功能里，这种不确定性是致命的。
 * 提炼只需要做一次，做完写死：作者看到的规律永远是同一套，可审核、可追溯、可修改。
 *
 * ── 胶囊与模板的差别 ──
 * 模板绑题材（「修炼体系分几个境界」换成都市就废）；
 * 胶囊只问跨题材的那一层（「成长必须分出读者能分辨的阶段」——
 * 玄幻的境界突破和都市的公司做大在这一层是同一件事）。
 *
 * ── NO_GHOSTWRITING 纪律 ──
 * aiCoachPrompt 只许追问，绝不替作者改稿、不出示范段落、不给「你可以这样写」。
 * 软件的角色是提问者，稿子永远是作者的。
 */

/** 胶囊适用阶段。立书五步 + 大纲三层（全局/段落/开篇）。 */
export type CapsuleStage =
	| "story-core" // 立书第一步：一句话故事核与卖点承诺
	| "protagonist" // 立书第二步：主角的欲望、伤口与压力下的选择
	| "relationship-web" // 立书第三步：核心人物关系网
	| "volume-beats" // 立书第四步：卷纲节拍与价值翻转
	| "chapter-scenes" // 立书第五步：章纲场景与呼吸
	| "outline-global" // 大纲铁律：全书层面
	| "outline-section" // 大纲铁律：单段情节
	| "outline-opening"; // 大纲铁律：开篇第一章

export const CAPSULE_STAGE_LABEL: Readonly<Record<CapsuleStage, string>> = {
	"story-core": "第一步 · 故事核与卖点",
	protagonist: "第二步 · 主角",
	"relationship-web": "第三步 · 人物关系网",
	"volume-beats": "第四步 · 卷纲节拍",
	"chapter-scenes": "第五步 · 章纲场景",
	"outline-global": "大纲铁律 · 全书层面",
	"outline-section": "大纲铁律 · 单段情节",
	"outline-opening": "大纲铁律 · 开篇第一章",
};

/** 立书五步的顺序（界面与检查都按这个推进）。 */
export const BOOK_CREATION_STAGES: readonly CapsuleStage[] = [
	"story-core",
	"protagonist",
	"relationship-web",
	"volume-beats",
	"chapter-scenes",
];

/** 单条规律胶囊。 */
export interface CraftCapsule {
	readonly id: string;
	readonly stage: CapsuleStage;
	/**
	 * 大白话标题，默认只露这一行，零黑话。
	 * 评判标准：不写网文的普通人能看懂在要求什么（「每段戏散场时要给后面留点东西」，
	 * 而不是「结构性交付义务」）。
	 */
	readonly title: string;
	/**
	 * 违反这条会怎样坏掉。
	 *
	 * 作者的收获全在这个字段：只给要求不给后果，下次遇到新情况还是不会判断。
	 */
	readonly whyItBreaks: string;
	/**
	 * 自查三问：怎么看出自己违反了这条。没配模型的作者靠这个离线自查。
	 * 固定三条——少了查不全，多了没人看。
	 */
	readonly selfCheckQuestions: readonly [string, string, string];
	/**
	 * 给 AI 教练的提问指令（不是成品问题，由它结合作者已写的题材现场组织问法）。
	 * 纪律：只追问，绝不替作者写稿。
	 */
	readonly aiCoachPrompt: string;
}

/** 按阶段取胶囊，顺序与写作推进一致。 */
export function capsulesByStage(all: readonly CraftCapsule[], stage: CapsuleStage): readonly CraftCapsule[] {
	return all.filter((capsule) => capsule.stage === stage);
}

export function findCapsule(all: readonly CraftCapsule[], id: string): CraftCapsule | null {
	return all.find((capsule) => capsule.id === id) ?? null;
}
