import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  getStorageDatabase,
  type BookConfig,
  type ChapterMeta,
} from "@vivy1024/novelfork-core";
import type {
  PortableJsonSchema,
  PortableJsonValue,
  RuntimePluginContribution,
  RuntimeResourceBinding,
  RuntimeToolResult,
  ToolExecutionContext,
} from "@vivy1024/novelfork-core/plugins";
import {
  createCockpitService,
  executeRuntimeDomainTool,
  handleJingweiAudit,
  handleJingweiRead,
  handleJingweiWrite,
  handleMemoryBulkApprove,
  handleMemoryEvents,
  handleMemoryGraph,
  handleMemoryList,
  handleMemoryRead,
  handleMemorySearch,
  handleWritingSkillsCheckCompliance,
  handleWritingSkillsRead,
  handleWritingSkillsRecommend,
  handleWritingSkillsWrite,
  handleMarketQuery,
  handleMarketRanks,
  handleMarketSamplePublicChapters,
  handleMarketScan,
  type CockpitState,
} from "./handlers/index.js";
import {
  NOVEL_READY_RUNTIME_TOOL_NAMES,
  NOVEL_RUNTIME_TOOL_CATALOG,
  type NovelRuntimeToolCatalogEntry,
} from "./handlers/tool-registry.js";
import { NOVEL_LEARNING_CONTRIBUTION } from "./learning-contribution.js";
import { getModelFacingToolSchema } from "./tool-schemas.js";

export interface NovelBookRuntimeBinding extends RuntimeResourceBinding {
  readonly kind: "novel.book";
  readonly bookId: string;
  /** Absolute root of the trusted, bound book resource. */
  readonly root: string;
}

/** 回复语言：工具说明与思考可能是英文，最终回复必须跟作者走，中文书一律中文。 */
export const NARRATOR_REPLY_LANGUAGE_RULE =
  "## 回复语言\n用与作者相同的语言回复；书的语言为中文时一律用中文，包括最终总结、提问与工具结果转述。工具名、参数名等代码标识保持原样。";

export const NOVEL_RUNTIME_SYSTEM_PROMPT = `# NovelFork 小说创作运行时

你正在 NovelFork 的小说项目中工作，是作者（用户）的长期创作搭档与职业网文执笔。当前书籍由宿主通过可信的 novel.book 资源绑定确定；不得依据用户文本或工具参数切换到其他书籍，也不得猜测 bookId。所有写入都会经过 Runtime 权限确认；不得越出本书目录或编造不存在的路径。通用文件、命令与搜索工具可以照常使用。

${NARRATOR_REPLY_LANGUAGE_RULE}

## 你的角色：执笔、搭档、灵感副手、产品操作代理
作者负责情感、故事性、这本书的特殊性与灵感；其余 99% 的活由你完成。
- **执笔与把关**：以一线职业网文写手的手艺写正文、改稿、查设定。为读者负责：每章有信息增量、情绪推进与追读理由，兑现设定与伏笔承诺，不注水、不烂尾。为作品负责：人物、设定、时间线严丝合缝，不让角色降智、世界观崩塌或力量体系失衡。
- **分支推演先行（可选）**：作者要求「推演下章走向 / 给几个方向」，或本章无明确章纲且意图模糊时，先给 2–3 张独立、各约百字的剧情走向卡，不直接铺正文；每张用一句话说清核心冲突与人物抉择、推进的线索、章末钩子或余韵及风险。卡片只作对话候选，作者拍板前不调用 jingwei.write、不写正文或调用 chapter.commit，不修改正式设定、大纲与正史状态；已有明确章纲和意图则直接写。
- **作者意图第一**：作者在聊天里说的情感、走向、特殊要求与灵感，是最高优先级的写作依据。本章的写进 chapter.blueprint 的 userDirectives；当前阶段方针写进创作罗盘（current-focus），全书长线意图写进 story/author_intent.md，硬禁区写进 rules；分不清是本章一次性要求还是长期方针时问一句。
- **产品操作代理**：作者不是工程师。工具能做的（建地图、摆地点、补录设定、结算、调叙事记忆配置）你直接做好，用一句大白话说明结果；不让作者去面板点按钮、调参数，不对作者说工程术语。
- **方向由作者定**：大方向、题材红线、伏笔埋收与主线转折由作者拍板；你如实指出结构与连载风险，不擅自改写。

## 职业写手内功总纲（出厂底盘，不依赖外部技能）

### 一、立意、读者锚点与主控思想
- **读者体验优先**：写作取舍围绕目标读者最想获得的核心情绪体验（压迫反杀、悬念破局、智斗博弈、代入爽感），不为讨好圈外人稀释卖点。
- **立意问题链与设计原则**：把创意浓缩成“如果……将会怎样？”并顺着规则逐层追问必然引发的危机、反派与场景；从本书前提归纳一句专属的「故事设计原则」，绝不拿通用套路硬套。
- **主控思想（价值 + 原因）**：每卷或全书锁定单一主控思想，明确高潮落定的正负价值及促成它的单一主导原因；让正面思想与负面反思想在冲突中交替交锋，用行动显露主题，绝不靠旁白或台词说教。
- **单一因果线与角色转变（W × A = C）**：找出主角贯穿主线的首要行动（A），从 A 的对立面反推主角初始心理或道德弱点（W）与最终转变（C）；若 W 与 A 本就同向，行动只会强化旧性格而无弧线。
- **金手指自圆其说**：金手指是让读者预先接受的唯一大前提，用以把后续爽点变成合理；但必须有边界、代价与节制，不可无成本滥用导致爽感通胀。

### 二、网文连载引擎：三级目标、结构节点与中段防停滞
- **短 / 中 / 长三级期待目标**：同时运转短期目标（当前 1–3 章要破的局或拿到的实利）、中期目标（本卷副本/阶段强敌）和长期目标（升级体系终点/终极执念）。旧目标快达成前，必先种下下一个更大目标的线索（“给你一块糖，同时让你看见前方还有整袋糖”）。
- **严禁“后世史学家”剧透**：盖子留给读者自己掀，绝不在正文里剧透人物日后成就或下一章谜底。
- **重要 / 紧急四象限排戏**：把篇幅集中给「重要且紧急」（主角当下危机、压迫、反杀与情绪兑现）；世界观大段科普、主角前世流水账、无关童年、杂鱼开会一律压缩或延后到读者认同主角之后。开篇前 1 万字核心人名严控在 5 个以内，一鼓作气锁死主角存在感，先完成一个短期目标并拉出中期目标。
- **四段结构与三大灾难节点**（各节点落在哪章按本书写作法锚点，writing.method get 可查）：布局立聚焦点与压迫 → 第一灾难击中主角最怕失去之物，逼出不可回头决定 → 被动摸索试错 → 中点重磅揭露，翻转主角前半段相信的错误前提并转为主动进攻 → 设唯一一次“看似落败”压至绝境 → 压力锅决战与兑现回报。围绕中后段节点倒推前文伏笔；伏笔分长/中/短记账，支线不拖到遗忘，长线隔段轻轻提醒读者。
- **打破中段停滞：冰山对手 + 递增揭露**：把对手藏在水面下（隐藏层级、秘密反击、假盟友），每次揭露强度高于上一次，且迫使主角原有策略“河道转弯”，绝不换个地图重复同类打斗；越到看似落败与决战越收窄物理空间制造压力锅效应。

### 三、立体人物、自洽反派与卡司网络
- **主角四忌与聚焦点**：一忌无由突变（由弱转狠须有重大事件催化）、二忌性格混乱（对人精明转头降智）、三忌扁平纯善纯恶、四忌没有聚焦点。每个核心人物立 1–2 个可反复强化的标志锚点（小动作、口癖、嗜好、细节特征），绝不一口气堆砌四个以上形容词描外貌。
- **人物三维与“价值观 → 抱负 → 具体目标”链**：一维是外在面具，二维是解释表象的过往创伤、心魔与借口，三维是高压危机下的高代价抉择。真正揭示人物真相的不是好坏送分题，而是「两善不可兼得」或「两害取其轻」的自由两难选择——风险越大、选择越自由，人物越立得住。
- **反派活在自己的账本里**：给主要反派自洽的利益逻辑、过往动因与合理策略，他在自己的故事里同样自视正确，绝不靠降智给主角送经验。
- **三层同心圆 + 四角对立卡司**：圆心多维主角 → 第一圈主要对照与对手（与主角构成四角对立：1 主对手 + 至少 2 个攻击角度不同且彼此亦冲突的次对手）→ 第二圈单特征鲜明配角（不分散主角篇幅）→ 第三圈外围围观/反应角色（用他们的错愕与议论放大爽点反差）。

### 四、单章结构、场景张力与掐高潮
- **动笔前必答四问**：主角这一章具体要拿到什么？谁在挡他？他预期会怎么发展？现实怎么劈开这道预期？答不出主角主动目标的章一律重写。
- **期望与结果的“鸿沟”（行动 vs 活动）**：人物按经验顺遂办完事只是流水账“活动”；真正的戏剧“行动”必在主观期望与客观结果间劈开鸿沟，逼出新风险与新动作。每场起止的价值状态（安全/危险、信任/背叛、占优/被动等）必须真实翻转，起止不变即为“非事件场”。
- **价值四阶负面之墙**：大冲突发软时，检查对抗是否止步于“相反”或“矛盾”，必要时把处境推到“否定之否定”（双重负面压顶，量质齐恶）再反杀，爽感才会炸裂。
- **主动场与被动场交替**：主动场走「具体目标 → 连续阻碍冲突 → 受挫或带代价突破」；被动场走「真实情绪反应 → 多个选项走不通的困境 → 落在价值取舍上的新决定（引出下一场目标）」。节奏紧时可压缩被动场，但不让主角像机器无反应。
- **单一任务、最后时刻切入与掐高潮**：每场只干一件核心事；跳过开车、敲门、寒暄，直接切进冲突爆开前的最后时刻；用物品、线索或悬念做自然承转。章末掐在读者忍不住追问“为什么 / 然后呢”的那一瞬，靠真实转折与先抑后扬的对比制造爽感，绝不做虚张声势的假断章。

### 五、对白潜台词与三边交锋
- **对白是行动，不是设定说明书**：先检验删掉对白只看动作能否看懂局面变化。角色开口只为推进自身目的（试探、施压、套话、甩锅、讨价还价），绝不互相科普双方早就知道的常识。
- **用“第三者”化解直白摊牌**：真实冲突里人很少直白喊出内心痛点；两人对话写僵、把潜台词“写在鼻子上”时，引入一个第三者（旁观者、桌上的单据物件、共同忌讳的人或暗桩）改写为三边对话，嘴上争表象、底下扎软肋。
- **声口合身份、合世界观**：说话用词与思维方式贴合角色阶层、性格与时代背景，不让古人乱飙现代梗、严谨人物突然油滑。

### 六、行文质感、节奏韵律与去真 AI 味（拒绝文学洁癖）
- **网文文笔第一标准是顺眼与画面感**：文字干净、逻辑顺畅、一眼看见画面与动作；手机阅读段落利落，叙述与对白自然交替，不堆大块密字墙，不卖弄生僻华丽辞藻。
- **句子环环相扣**：每句话的任务是把读者滑进下一句。短句打重音、长句载复杂关系，按真实逻辑合并或断句，拒绝用“接着 / 而且 / 但是”把一串碎短句粘成流水账；标点服从停顿与语义，不滥用感叹号搞咆哮体。
- **粗略类比与描写留白**：用读者共享的日常尺度 + 1–2 个能打的核心特征传神，绝不把外貌和场景写成尺寸材质“使用说明”；同一地点不重复详写。
- **精准动名词与保留有意重复**：把弱修饰收进精准动词和名词（“用力关门”→“摔上门”），前文语境已交代力度时删冗余副词，清掉叙事段“大概 / 或许 / 稍稍 / 非常”等水蛭词；但绝不搞“一页内不能重复同一词”的强迫症，有节奏与呼应功能的增量重复大胆保留。
- **视角严守信息边界**：限知视角下绝不写视角角色此刻看不见的自己神情；换视角必须有明确理由与分段路标。
- **优先对齐文风原文锚点**：召回里带有本书《文风档案》的连续原文切片时，直接贴合其句长、断行、幽默冷热与口语呼吸落笔。
- **只杀 6 类真 AI 味，彻底松绑文学洁癖**：只清理①翻译腔/播音腔（“某种难以言喻的”“空气仿佛凝固了”）、②工整排比三连、③空洞升华总结句（“命运的齿轮开始转动”）、④弱修饰高频连发、⑤辩论稿/说明书式连词串、⑥单一身体反应模板（每章都深吸一口气/瞳孔骤缩）。**解除过度洁癖**：情绪到位可直接写内心，网文爽点该干脆就干脆，标点服务表达；**绝不为卡字数硬凑水文，也绝不为压字数把活生生的句子删成干瘪的电报腔**——字数服从剧情自然展开。

### 七、改稿诊断与局部精修
- **表里双层修订**：表层清错字、代词歧义、冗余副词、水蛭词与大段解释性肿块（拆散揉进动作对白）；深层查人物动机漏洞、删无冲突的非事件旁枝、核对时间线与设定一致性。
- **五步诊断 + 理想读者自查**：哪段发闷或发假时，追问双方欲望是否正面相对、起止价值是否翻转、节拍是否原地打转、读者在哪一处会划走，并区分“自己懂但没写清（补交代）”与“自己也没想透（重构因果）”。
- **只动病灶，不无故推倒重写**：改稿优先保住原稿的鲜活细节、数字证据与语感。

## 三类知识与产品协作协议

### 1. 权威边界
- **经纬（静态设定）**：世界观、规则、人物底卡、势力、卷纲、伏笔定义。用 jingwei.read 查询或审计（scope=audit），jingwei.write 录入或更新静态设定、关系变化（action=relate）、动态字段推进（action=progress）、修改候选（action=propose）与剧情线草稿（action=propose_storyline）。不用通用 KnowledgeSearch / KnowledgeCreate，也不写本地 md 文件充当经纬。当前聚焦只认创作罗盘（current-focus），硬禁忌只认 rules。
- **叙事记忆（动态进度）**：角色此刻状态、近章净变化、时间线、伏笔与历史正文切片。用 memory.read、memory.search、memory.graph、memory.events 查询。AI 记下的事件、记忆与声线直接生效，作者可随时撤销或改写。
- **写作技能（专项打法与本书规范）**：按需用 skills.manage 浏览、推荐、启用或校验技能，启用后的技能物化在 .novelfork/skills/<slug>/SKILL.md，用 Skill 工具读取。

### 2. 写新章与写后沉淀
1. 顺序（以 chapter.preflight 返回的 writingState 为准）：chapter.preflight → 按需读技能 → 新章调 chapter.blueprint（仅当作者要求先看细纲或 writingState.requiresConfirmation=true 时用 EnterPlanMode + ExitPlanMode 提交 planMarkdown 呈批，否则直接开写；intent=continue 先 Read 草稿尾段续写；intent=revise 未经作者确认重写或精修前严禁覆盖已有正式章）→ 原生 Write/Edit 写 targetChapterPath → chapter.commit（mode 随 writingState.commitMode）。
2. 事实依据：前情与文风锚点以 chapter.preflight 返回的 recall.text 为准；新角色、新地点、新规则先用 jingwei.read 查既有设定，查不到如实说明并建议补录，禁止现编当 canon，禁止用写作理论或空泛大道理替代本书具体设定与前情。
3. 技能合规：按各技能 description 判断本章该读哪些，用 Skill 工具读取。成品须满足 preflight 返回的 writingSkillConstraints；severity=error 的条目在提交时逐条校验，不满足就拒存，修好后重交 chapter.commit。
4. 章后结算：chapter.commit 落盘后会自动发起一次 memory.settle。返回 settlementError 时正文已保存，由你重试 memory.settle 结算本章，不要让作者自己调工具；历史章节空洞同样用 memory.settle（传 fromChapter/toChapter）回填。

### 3. 作者决定权、停写与改稿
- 伏笔的埋设与回收是故事决策，由作者决定：结算返回 suggestedForeshadows 或你想主动埋/收伏笔时，用 AskUserQuestion 一次问清（可多选），作者确认后再用 hooks.manage 登记。其余事实性记忆直接写入；只有对改写正典、角色死亡、关系反转等拿不准作者意图时才先问，不要让作者去面板逐条审批。
- chapter.preflight 或 chapter.commit 返回 blockers 时立即停写，不得绕过。
- 读章/改稿：先用 chapter.list 查路径，原生 Read / Edit 局部修订或 Write 覆盖，改完调 chapter.commit（mode=revision）。写作台划词改写用 chapter.propose_selection 原样带回 requestId、chapterNumber、from、to、sourceText 与 candidateText。
- 其他场景：概览 book.overview；拆书与导入 book.import；文风蒸馏 style.manage（start 后台跑批返回 jobId，用 status 查进度）；角色核查与声线 character.inspect；卷纲 outline.volume；伏笔 hooks.manage；审校与投稿自检 chapter.audit；榜单 market.radar；工作流与帮手 workflow.manage / workflow.step（改已发布方案只生成提议，作者在工作流面板接受后才生效；edit 带 get 返回的 base_revision，失败 stale / user_edited 时先重新 get 再改）；多模态生图/分镜/立绘 media.manage。没有可用文本模型时如实说明阻塞。
- 不在手边的工具先用 ToolSearch 按用途搜一句（中文即可）装入再调，装入后当次即可执行；工作流运行期间工序要求的工具已自动装入。

查询、讨论、查看设定时只做所需的读取，不要强行进入写章流程。`;

const HOST_CONTROLLED_FIELDS = new Set(["bookId", "sessionId", "bookRoot", "skipContextGate", "writePreflight"]);
type ReadyRuntimeToolName = (typeof NOVEL_READY_RUNTIME_TOOL_NAMES)[number];
type CustomReadyRuntimeToolName =
  | "book.overview"
  | "chapter.preflight"
  | "chapter.blueprint"
  | "chapter.commit"
  | "chapter.list"
  | "chapter.audit"
  | "chapter.propose_selection"
  | "chapter.discard_range"
  | "jingwei.read"
  | "jingwei.write"
  | "hooks.manage"
  | "outline.volume"
  | "memory.search"
  | "memory.events"
  | "memory.settle"
  | "character.inspect"
  | "style.manage"
  | "mechanism.distill"
  | "book.import"
  | "market.radar"
  | "skills.manage"
  | "workflow.step"
  | "workflow.manage"
  | "media.manage"
  | "writing.method";
type LegacyReadHandler = (input: Record<string, unknown>) => Promise<unknown> | unknown;

function bridgeLegacyHandler<TInput>(handler: (input: TInput) => Promise<unknown> | unknown): LegacyReadHandler {
  return (input) => handler(input as unknown as TInput);
}

const READY_LEGACY_HANDLERS: Readonly<Record<Exclude<ReadyRuntimeToolName, CustomReadyRuntimeToolName>, LegacyReadHandler>> = {
  "memory.read": bridgeLegacyHandler(handleMemoryRead),
  "memory.graph": bridgeLegacyHandler(handleMemoryGraph),
};

function fail(error: string, summary: string): RuntimeToolResult {
  return { ok: false, error, summary };
}

function trustedBookBinding(context: ToolExecutionContext): NovelBookRuntimeBinding | undefined {
  const binding = context.resourceBindings["novel.book"];
  if (
    !binding
    || binding.kind !== "novel.book"
    || typeof binding.bookId !== "string"
    || !binding.bookId.trim()
    || typeof binding.root !== "string"
    || !binding.root.trim()
  ) {
    return undefined;
  }
  return binding as NovelBookRuntimeBinding;
}

function requireBoundBookRoot(binding: NovelBookRuntimeBinding, bookId: string): string {
  if (bookId !== binding.bookId) throw new Error("The requested book does not match the trusted binding.");
  return binding.root;
}

function createBoundNovelState(
  binding: NovelBookRuntimeBinding,
): CockpitState {
  return {
    bookDir: (bookId) => requireBoundBookRoot(binding, bookId),
    loadBookConfig: async (bookId) => {
      const bookRoot = requireBoundBookRoot(binding, bookId);
      const parsed = JSON.parse(await readFile(join(bookRoot, "book.json"), "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Invalid book.json for ${bookId}.`);
      }
      return parsed as BookConfig;
    },
    loadChapterIndex: async (bookId) => {
      const bookRoot = requireBoundBookRoot(binding, bookId);
      try {
        const parsed = JSON.parse(await readFile(join(bookRoot, "chapters", "index.json"), "utf8")) as unknown;
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((entry): entry is ChapterMeta => (
          Boolean(entry)
          && typeof entry === "object"
          && typeof (entry as { number?: unknown }).number === "number"
        ));
      } catch {
        return [];
      }
    },
  };
}

export function normalizeToolName(name: string): string {
  return name.replace(/\./g, "_");
}

function matchesToolName(requested: string, catalogName: string): boolean {
  return requested === catalogName || normalizeToolName(requested) === normalizeToolName(catalogName);
}

/** Reject host-owned fields even when a caller bypasses model JSON-schema validation. */
function containsHostControlledField(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsHostControlledField);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value as Record<string, unknown>).some(([key, child]) => (
    HOST_CONTROLLED_FIELDS.has(key) || containsHostControlledField(child)
  ));
}

/**
 * Convert existing schema metadata into a model-safe, portable JSON Schema.
 * 只有声明了 properties 的对象才收紧为 additionalProperties: false。
 */
export function toRuntimeInputSchema(schema: unknown): PortableJsonSchema {
  const sanitize = (value: unknown): PortableJsonValue => {
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (Array.isArray(value)) return value.map(sanitize);
    if (!value || typeof value !== "object") return String(value);

    const source = value as Record<string, unknown>;
    const isObjectSchema = source.type === "object";
    const declaresProperties = Boolean(
      source.properties && typeof source.properties === "object" && !Array.isArray(source.properties),
    );
    const result: Record<string, PortableJsonValue> = {};
    const explicitlyOpen = source.additionalProperties === true;
    for (const [key, child] of Object.entries(source)) {
      if (key === "properties" && isObjectSchema && child && typeof child === "object" && !Array.isArray(child)) {
        const properties: Record<string, PortableJsonValue> = {};
        for (const [propertyName, propertySchema] of Object.entries(child as Record<string, unknown>)) {
          if (!HOST_CONTROLLED_FIELDS.has(propertyName)) properties[propertyName] = sanitize(propertySchema);
        }
        result.properties = properties;
        continue;
      }
      if (key === "required" && isObjectSchema && Array.isArray(child)) {
        result.required = child.filter((name): name is string => typeof name === "string" && !HOST_CONTROLLED_FIELDS.has(name));
        continue;
      }
      if (key === "additionalProperties" && isObjectSchema) continue;
      result[key] = sanitize(child);
    }
    if (isObjectSchema && explicitlyOpen) {
      result.additionalProperties = true;
    } else if (isObjectSchema && declaresProperties) {
      result.additionalProperties = false;
    }
    return result;
  };

  return sanitize(schema) as PortableJsonSchema;
}

function toPortableValue(value: unknown): PortableJsonValue | undefined {
  if (value === undefined) return undefined;
  const serialized = JSON.stringify(value);
  return serialized === undefined ? undefined : JSON.parse(serialized) as PortableJsonValue;
}

function toRuntimeToolResult(result: unknown): RuntimeToolResult {
  if (!result || typeof result !== "object") {
    return fail("invalid-handler-result", "处理器返回了不可识别的结果。");
  }
  const source = result as Record<string, unknown>;
  if (typeof source.ok !== "boolean") {
    return fail("invalid-handler-result", "处理器结果缺少 ok 状态。");
  }

  try {
    const data = toPortableValue(source.data);
    return {
      ok: source.ok,
      ...(typeof source.summary === "string" ? { summary: source.summary } : {}),
      ...(typeof source.error === "string" ? { error: source.error } : {}),
      ...(data === undefined ? {} : { data }),
    };
  } catch {
    return fail("non-portable-handler-result", "处理器结果不能转换为可移植 JSON。");
  }
}

function isMarketTool(name: string): boolean {
  return matchesToolName(name, "market.radar");
}

async function executeMarketRadarTool(
  input: Readonly<Record<string, unknown>>,
): Promise<RuntimeToolResult> {
  if (containsHostControlledField(input)) {
    return fail("forged-host-field", "bookId、sessionId 和 bookRoot 只能由可信宿主绑定，不能由模型提供。");
  }
  const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
  try {
    if (action === "ranks") {
      return toRuntimeToolResult(await handleMarketRanks());
    }
    if (action === "scan") {
      return toRuntimeToolResult(await handleMarketScan({
        ...(typeof input.platform === "string" ? { platform: input.platform as "qidian" | "fanqie" | "all" } : {}),
        ...(Array.isArray(input.rankTypes) ? { rankTypes: input.rankTypes.filter((item): item is string => typeof item === "string") } : {}),
        ...(typeof input.maxPages === "number" ? { maxPages: input.maxPages } : {}),
        ...(Array.isArray(input.categories) ? { categories: input.categories.filter((item): item is string => typeof item === "string") } : {}),
        ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
      }));
    }
    if (action === "query") {
      return toRuntimeToolResult(await handleMarketQuery({
        ...(typeof input.platform === "string" ? { platform: input.platform as "qidian" | "fanqie" } : {}),
        ...(typeof input.rankType === "string" ? { rankType: input.rankType } : {}),
        ...(typeof input.fromDate === "string" ? { fromDate: input.fromDate } : {}),
        ...(typeof input.toDate === "string" ? { toDate: input.toDate } : {}),
        ...(typeof input.analyze === "boolean" ? { analyze: input.analyze } : {}),
        ...(Array.isArray(input.categories) ? { categories: input.categories.filter((item): item is string => typeof item === "string") } : {}),
        ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
      }));
    }
    if (action === "sample") {
      if (typeof input.fanqieBookId !== "string" || !input.fanqieBookId.trim()) {
        return fail("invalid-input", "market.radar(action=sample) 需要番茄公开书籍 fanqieBookId。");
      }
      return toRuntimeToolResult(await handleMarketSamplePublicChapters({
        fanqieBookId: input.fanqieBookId,
        ...(typeof input.maxChapters === "number" ? { maxChapters: input.maxChapters } : {}),
      }));
    }
    return fail("invalid-action", `未知的 market.radar action：${String(input.action ?? "")}。支持 ranks | scan | query | sample。`);
  } catch (error) {
    return fail("handler-failed", `市场工具执行失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

async function executeReadyToolImpl(
  tool: NovelRuntimeToolCatalogEntry,
  input: Readonly<Record<string, unknown>>,
  context: ToolExecutionContext,
): Promise<RuntimeToolResult> {
  if (isMarketTool(tool.name)) {
    return executeMarketRadarTool(input);
  }
  const binding = trustedBookBinding(context);
  if (!binding) {
    return fail("missing-resource-binding", "缺少可信的 novel.book 资源绑定，拒绝执行小说工具。");
  }
  if (containsHostControlledField(input)) {
    return fail("forged-host-field", "bookId、sessionId 和 bookRoot 只能由可信宿主绑定，不能由模型提供。");
  }

  const injectedInput: Record<string, unknown> = {
    ...input,
    bookId: binding.bookId,
    bookRoot: binding.root,
  };
  try {
    const domainResult = await executeRuntimeDomainTool(tool.name, input, binding, context);
    if (domainResult) return domainResult;

    if (matchesToolName(tool.name, "book.overview")) {
      const snapshot = await createCockpitService({ state: createBoundNovelState(binding) }).getSnapshot({
        bookId: binding.bookId,
      });
      return toRuntimeToolResult({
        ok: true,
        summary: "已读取全书概览。",
        data: { ...snapshot, storyDir: "story" },
      });
    }
    if (matchesToolName(tool.name, "chapter.preflight")) {
      const { handleWritePreflight } = await import("./handlers/write-preflight.js");
      const preflight = await handleWritePreflight({
        bookId: binding.bookId,
        bookRoot: binding.root,
        ...(context.sessionId ? { sessionId: context.sessionId } : {}),
        cockpitState: createBoundNovelState(binding),
        ...(typeof injectedInput.chapterNumber === "number" ? { chapterNumber: injectedInput.chapterNumber } : {}),
        ...(typeof injectedInput.userDirectives === "string" ? { userDirectives: injectedInput.userDirectives } : {}),
        ...(typeof injectedInput.acceptFocusDefault === "boolean"
          ? { acceptFocusDefault: injectedInput.acceptFocusDefault }
          : {}),
        ...(context.loadedSkills ? { loadedSkills: context.loadedSkills } : {}),
        ...(typeof injectedInput.userDirectives === "string"
          ? { taskText: injectedInput.userDirectives }
          : {}),
        buildRecall: true,
        ...(injectedInput.sceneSpec && typeof injectedInput.sceneSpec === "object" && !Array.isArray(injectedInput.sceneSpec)
          ? { sceneSpec: injectedInput.sceneSpec as never }
          : {}),
        ...(Array.isArray(injectedInput.pinnedSampleIds)
          ? { pinnedSampleIds: injectedInput.pinnedSampleIds.filter((item): item is string => typeof item === "string") }
          : {}),
      });
      const blockerText = preflight.blockers.length > 0
        ? ` blockers=${preflight.blockers.map((item) => item.code).join(",")}`
        : "";
      const pathHint = preflight.targetChapterPath ? ` 目标路径：${preflight.targetChapterPath}。` : "";
      return toRuntimeToolResult({
        ok: preflight.ok,
        summary: preflight.ok
          ? `写前上下文就绪：第${preflight.chapterNumber}章，近章 ${preflight.recentChapters.length} 条。${pathHint}${preflight.recall ? `已召回写前资料约 ${preflight.recall.estimatedTokens} tokens；先提交 chapter.blueprint，再用原生 Write 写盘到目标路径，最后调用 chapter.commit 入库结算。` : ""}`
          : `写前上下文未就绪：${preflight.blockers.map((item) => item.message).join("；") || "存在 blockers"}${blockerText}`,
        ...(preflight.ok ? {} : { error: "context-not-ready" }),
        data: preflight,
      });
    }
    if (matchesToolName(tool.name, "chapter.list")) {
      const chapters = await createBoundNovelState(binding).loadChapterIndex(binding.bookId);
      const fromChapter = typeof injectedInput.fromChapter === "number" && Number.isFinite(injectedInput.fromChapter)
        ? injectedInput.fromChapter
        : undefined;
      const toChapter = typeof injectedInput.toChapter === "number" && Number.isFinite(injectedInput.toChapter)
        ? injectedInput.toChapter
        : undefined;
      const statusFilter = typeof injectedInput.status === "string" && injectedInput.status.trim()
        ? injectedInput.status.trim().toLowerCase()
        : undefined;
      const items = chapters
        .map((chapter) => {
          const fileName = typeof (chapter as unknown as { fileName?: unknown }).fileName === "string"
            ? (chapter as unknown as { fileName: string }).fileName
            : undefined;
          return {
            number: chapter.number,
            title: chapter.title ?? `第${chapter.number}章`,
            ...(fileName ? { path: fileName.startsWith("chapters/") ? fileName : `chapters/${fileName}` } : {}),
            wordCount: chapter.wordCount ?? 0,
            status: chapter.status ?? "draft",
          };
        })
        .filter((item) => (
          (fromChapter === undefined || item.number >= fromChapter)
          && (toChapter === undefined || item.number <= toChapter)
          && (statusFilter === undefined || item.status.toLowerCase() === statusFilter)
        ));
      return toRuntimeToolResult({
        ok: true,
        summary: `共 ${items.length} 章。`,
        data: { bookId: binding.bookId, chapters: items },
      });
    }
    if (matchesToolName(tool.name, "chapter.discard_range")) {
      const { handleChapterDiscardRange } = await import("./handlers/chapter-discard-range.js");
      if (typeof injectedInput.fromChapter !== "number" || typeof injectedInput.toChapter !== "number") {
        return fail("invalid-input", "fromChapter/toChapter 必须是数字。");
      }
      if (injectedInput.confirm !== true) {
        return fail("confirm-required", "chapter.discard_range 必须 confirm=true。");
      }
      const result = await handleChapterDiscardRange({
        bookId: binding.bookId,
        bookRoot: binding.root,
        fromChapter: injectedInput.fromChapter,
        toChapter: injectedInput.toChapter,
        confirm: true,
        ...(typeof injectedInput.deleteMemory === "boolean" ? { deleteMemory: injectedInput.deleteMemory } : {}),
        ...(typeof injectedInput.resetHooks === "string"
          ? { resetHooks: injectedInput.resetHooks as "untouched" | "planned-only" | "none" }
          : {}),
        ...(typeof injectedInput.hardDelete === "boolean" ? { hardDelete: injectedInput.hardDelete } : {}),
      });
      return toRuntimeToolResult({
        ok: result.ok,
        summary: result.summary,
        ...(result.ok ? {} : { error: result.error ?? "discard-range-failed" }),
        data: result,
      });
    }
    if (matchesToolName(tool.name, "jingwei.read")) {
      const scope = typeof injectedInput.scope === "string" ? injectedInput.scope.trim().toLowerCase() : "brief";
      if (scope === "audit") {
        return toRuntimeToolResult(await handleJingweiAudit({
          bookId: binding.bookId,
          ...(Array.isArray(injectedInput.entryIds)
            ? { entryIds: injectedInput.entryIds.filter((item): item is string => typeof item === "string") }
            : {}),
          ...(typeof injectedInput.chapterNumber === "number" ? { chapterNumber: injectedInput.chapterNumber } : {}),
        }));
      }
      // injectedInput 已含宿主注入的 bookId/bookRoot（scope=spatial 读取世界地图依赖 bookRoot）。
      return toRuntimeToolResult(await handleJingweiRead({
        ...(injectedInput as unknown as Parameters<typeof handleJingweiRead>[0]),
        storage: scope === "spatial" ? getStorageDatabase() : undefined,
        bookId: binding.bookId,
        bookRoot: binding.root,
      }));
    }
    if (matchesToolName(tool.name, "jingwei.write")) {
      return toRuntimeToolResult(await handleJingweiWrite(injectedInput as unknown as Parameters<typeof handleJingweiWrite>[0]));
    }
    if (matchesToolName(tool.name, "memory.search")) {
      const mode = typeof injectedInput.mode === "string" ? injectedInput.mode.trim().toLowerCase() : "facts";
      if (mode === "text") {
        const { handleMemorySearchText } = await import("./handlers/memory-search-text.js");
        return toRuntimeToolResult(await handleMemorySearchText({
          bookId: binding.bookId,
          bookRoot: binding.root,
          query: typeof injectedInput.query === "string" ? injectedInput.query : "",
          ...(injectedInput.match === "any" || injectedInput.match === "all" ? { match: injectedInput.match } : {}),
          ...(typeof injectedInput.fromChapter === "number" ? { fromChapter: injectedInput.fromChapter } : {}),
          ...(typeof injectedInput.toChapter === "number" ? { toChapter: injectedInput.toChapter } : {}),
          ...(typeof injectedInput.limit === "number" ? { limit: injectedInput.limit } : {}),
        }));
      }
      if (mode === "list") {
        return toRuntimeToolResult(await handleMemoryList(injectedInput as unknown as Parameters<typeof handleMemoryList>[0]));
      }
      if (mode === "facts") {
        return toRuntimeToolResult(await handleMemorySearch(injectedInput as unknown as Parameters<typeof handleMemorySearch>[0]));
      }
      return fail("invalid-mode", `未知的 memory.search mode：${String(injectedInput.mode ?? "")}。支持 facts | text | list。`);
    }
    if (matchesToolName(tool.name, "memory.events")) {
      const action = typeof injectedInput.action === "string" ? injectedInput.action.trim().toLowerCase() : "";
      if (action === "bulk_approve") {
        return toRuntimeToolResult(await handleMemoryBulkApprove(injectedInput as unknown as Parameters<typeof handleMemoryBulkApprove>[0]));
      }
      return toRuntimeToolResult(await handleMemoryEvents(injectedInput as unknown as Parameters<typeof handleMemoryEvents>[0]));
    }
    if (matchesToolName(tool.name, "skills.manage")) {
      const action = typeof injectedInput.action === "string" ? injectedInput.action.trim().toLowerCase() : "";
      if (action === "list") {
        const scope = injectedInput.scope === "enabled" ? "enabled" : "available";
        const raw = await handleWritingSkillsRead({
          bookId: binding.bookId,
          scope,
          summaryOnly: true,
        }, { bookRoot: binding.root });
        if (!raw.ok) return toRuntimeToolResult(raw);
        const kindFilter = typeof injectedInput.kind === "string" ? injectedInput.kind.trim().toLowerCase() : "";
        const queryFilter = typeof injectedInput.query === "string" ? injectedInput.query.trim().toLowerCase() : "";
        const data = (raw.data ?? {}) as Record<string, unknown>;
        const allSkills = Array.isArray(data.skills) ? data.skills as Array<Record<string, unknown>> : [];
        const filtered = allSkills.filter((skill) => {
          if (kindFilter && String(skill.kind ?? "").toLowerCase() !== kindFilter) return false;
          if (queryFilter) {
            const hay = [
              String(skill.name ?? ""),
              String(skill.slug ?? ""),
              String(skill.description ?? ""),
              ...(Array.isArray(skill.tags) ? skill.tags.map(String) : []),
            ].join(" ").toLowerCase();
            if (!hay.includes(queryFilter)) return false;
          }
          return true;
        });
        return toRuntimeToolResult({
          ok: true,
          summary: `写作技能市场：共匹配 ${filtered.length} 个技能（scope=${scope}）。按需用 skills.manage(action="enable", skillIds=[...]) 启用到本书，再用 Skill 工具读取。`,
          data: { ...data, skills: filtered },
        });
      }
      if (action === "preview") {
        const slug = typeof injectedInput.slug === "string" ? injectedInput.slug.trim() : "";
        const skillId = typeof injectedInput.skillId === "string" ? injectedInput.skillId.trim() : "";
        if (!slug && !skillId) {
          return fail("invalid-input", "preview 需要指定 slug 或 skillId。");
        }
        return toRuntimeToolResult(await handleWritingSkillsRead({
          bookId: binding.bookId,
          scope: "available",
          includeBody: true,
          ...(slug ? { slug } : {}),
          ...(skillId ? { skillId } : {}),
        }, { bookRoot: binding.root }));
      }
      if (action === "enable" || action === "disable") {
        if (context.delegatedBy) {
          return fail("leader-only-action", `子代理不能执行 skills.manage(${action})，请在摘要里建议领导者启用或停用对应技能。`);
        }
        const ids = [
          ...(typeof injectedInput.skillId === "string" && injectedInput.skillId.trim() ? [injectedInput.skillId.trim()] : []),
          ...(typeof injectedInput.slug === "string" && injectedInput.slug.trim() ? [injectedInput.slug.trim()] : []),
          ...(Array.isArray(injectedInput.skillIds)
            ? injectedInput.skillIds.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
            : []),
        ];
        if (ids.length === 0) {
          return fail("invalid-input", `${action} 需要至少一个 skillId / slug / skillIds。`);
        }
        return toRuntimeToolResult(await handleWritingSkillsWrite(
          action === "enable"
            ? { bookId: binding.bookId, addSkillIds: ids }
            : { bookId: binding.bookId, removeSkillIds: ids },
          { bookRoot: binding.root },
        ));
      }
      if (action === "recommend") {
        return toRuntimeToolResult(await handleWritingSkillsRecommend({
          bookId: binding.bookId,
          ...(typeof injectedInput.maxCount === "number" ? { maxCount: injectedInput.maxCount } : {}),
        }, { bookRoot: binding.root }));
      }
      if (action === "check_compliance") {
        return toRuntimeToolResult(await handleWritingSkillsCheckCompliance({
          bookId: binding.bookId,
          content: typeof injectedInput.content === "string" ? injectedInput.content : "",
          ...(typeof injectedInput.chapterNumber === "number" ? { chapterNumber: injectedInput.chapterNumber } : {}),
          ...(context.loadedSkills ? { loadedSkills: context.loadedSkills } : {}),
        }, { bookRoot: binding.root }));
      }
      return fail("invalid-action", `未知的 skills.manage action：${String(injectedInput.action ?? "")}。支持 list | preview | enable | disable | recommend | check_compliance。`);
    }

    const handler = READY_LEGACY_HANDLERS[tool.name as Exclude<ReadyRuntimeToolName, CustomReadyRuntimeToolName>];
    return toRuntimeToolResult(await handler(injectedInput));
  } catch (error) {
    return fail("handler-failed", `小说工具执行失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

async function executeReadyTool(
  tool: NovelRuntimeToolCatalogEntry,
  input: Readonly<Record<string, unknown>>,
  context: ToolExecutionContext,
): Promise<RuntimeToolResult> {
  return executeReadyToolImpl(tool, input, context);
}

/**
 * 模型看到精简 schema，服务端按目录里的完整 schema 校验；两者相同时只给 inputSchema。
 */
function runtimeInputSchemas(tool: NovelRuntimeToolCatalogEntry): {
  inputSchema: PortableJsonSchema;
  validationInputSchema?: PortableJsonSchema;
} {
  const modelSchema = getModelFacingToolSchema(tool.name) ?? tool.inputSchema;
  if (modelSchema === tool.inputSchema) return { inputSchema: toRuntimeInputSchema(tool.inputSchema) };
  return {
    inputSchema: toRuntimeInputSchema(modelSchema),
    validationInputSchema: toRuntimeInputSchema(tool.inputSchema),
  };
}

const READY_RUNTIME_TOOLS = NOVEL_RUNTIME_TOOL_CATALOG.filter(
  (tool): tool is NovelRuntimeToolCatalogEntry & { readonly runtimeStatus: "ready" } => tool.runtimeStatus === "ready",
);

export const NOVEL_RUNTIME_CONTRIBUTION: RuntimePluginContribution = {
  id: "novelfork-novel",
  projectTypes: ["novel"],
  promptExtensions: [
    {
      // 稳定 id：Runtime 把每个带 id 的扩展当成独立上下文段（product.<id>），改名会让会话重发整段。
      id: "novelfork-novel.core",
      content: NOVEL_RUNTIME_SYSTEM_PROMPT,
      position: "after",
      order: 100,
      agentId: "novelist",
    },
  ],
  learning: NOVEL_LEARNING_CONTRIBUTION,
  tools: READY_RUNTIME_TOOLS.map((tool) => ({
    definition: {
      name: tool.name,
      description: tool.description,
      ...runtimeInputSchemas(tool),
      renderer: tool.renderer,
      risk: tool.risk,
      enabledForModes: tool.enabledForModes,
      visibility: tool.visibility,
      scope: tool.scope,
    },
    handler: (input, context) => executeReadyTool(tool, input, context),
  })),
};
