import { createHash } from "node:crypto";
import { getStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core";
import { AppError, ValidationError } from "@vivy1024/narrafork-runtime-bridge";
import { updateBookConfig } from "../../../novel-plugin/src/engine/book-config/book-config-lock";
import { createJingweiPremiseRepository } from "../../../novel-plugin/src/engine/jingwei/repositories/premise-repo";
import { createBookRepository } from "../../../novel-plugin/src/engine/jingwei/repositories/book-repo";
import { chapterSummaryKey } from "../../../novel-plugin/src/engine/jingwei/entry-identity";
import { handleMemorySettleChapter } from "../../../novel-plugin/src/handlers/memory-settle-chapter";
import { readChapterAnnotations, saveChapterAnnotations } from "../../../novel-plugin/src/engine/chapter-annotations/store";
import { findLedgerEntryByTitle, upsertLedgerEntry, type LedgerWriteInput } from "../../../novel-plugin/src/handlers/jingwei-ledger-store";
import { novelForkProductBookService, type ProductActor } from "./book-provision";

/** 原创示例与代码均按仓库 MIT 许可证发布；没有网络、Provider 或 LLM 调用。 */
export const SAMPLE_BOOK_TITLE = "雾港巡夜人";
const SEED_ID = "fog-harbor-v1";
const PREMISE = "修钟学徒接下雾港夜巡的差事，却发现每晚敲响的旧钟，都在替一位尚未死去的人报丧。";

export const SAMPLE_CHAPTERS = [
  {
    number: 1,
    title: "停摆的雾钟",
    summary: "修钟学徒林岚接下夜巡差事，老陈让他把铜哨挂在左腕。林岚关窗时伤了虎口，停摆十七年的雾钟突然敲响，遇难栏浮出他的名字，他请苏晚先别盖章。",
    events: [
      { eventType: "character_state_changed", subject: "林岚", predicate: "伤势", object: "虎口裂开", evidenceText: "他虎口裂开，血顺着钳柄滴进袖子。" },
      { eventType: "timeline_advanced", subject: "雾钟", predicate: "重新敲响", object: "十一点四十七分", evidenceText: "旧钟的分针走了一格，指向十一点四十七分。隔了十七年的第一记钟声压下来" },
    ],
    content: `# 第1章 停摆的雾钟

　　林岚把耳朵贴上钟壳时，里面有人敲了三下。

　　不是齿轮。齿轮坏了十七年，钟摆底下的灰连耗子脚印都没有。那三下却很清楚，两短一长，和铺子里欠账的人敲后门一样。

　　“听见什么了？”老陈站在梯子下，提灯的手稳得出奇。

　　“耗子。”

　　“那就别应。”

　　林岚慢慢挪开脸。他接这份夜巡差事，只因雾务司肯预支两个月工钱。母亲的药不能再赊，修钟铺的房东也已经收走了柜台。招工告示上只有三条规矩：不捡海边的鞋，不替雾里的人开门，钟响以后记下名字。没说停了十七年的钟会自己敲。

　　老陈把一枚铜哨递上来。哨口缺了个小角，红绳拴得发黑。

　　“挂左腕。右手留着拿灯。”

　　林岚照做，结打了两遍。老陈伸手试了试松紧，指腹擦过他的腕骨，很凉。

　　“吹了你就来？”

　　“吹了，至少我知道去哪儿找。”

　　“找人，还是找鞋？”

　　老陈没接这句话，转身把灯搁上窗台。灯光一低，钟壳底部露出一条亮痕。林岚用指甲刮了刮，刮出一点新铜屑。有人刚拆过底盖。

　　他没出声，先把那点铜屑抹进衣袋。旧钟外面挂着雾务司的封条，拆它的人要么胆大，要么不怕那身灰制服。

　　楼下传来靴跟声。女人在门口停住，湿斗篷上缀着巡官的银扣。老陈把灯提起来，挡住了钟底。

　　“苏巡官，今夜轮不到你。”

　　“东栈桥少了一个搬盐的。”苏晚抖开名册，“昨夜谁当值？”

　　“我。”

　　“钟响过没有？”

　　“没响。”

　　林岚扶梯的手停了一下。旧钟里那三记敲击还贴在耳骨上。他看向老陈，老人只管拿拇指擦灯罩，一小块水渍擦了又擦。

　　苏晚把名册放在桌上。纸页翻到今夜，值夜栏里填着“林岚”，笔画尚湿。紧挨着它的遇难栏也有字，给墨团涂住了，只剩个木字旁。

　　“谁先填的？”林岚问。

　　“问你师父。”

　　“他不是我师父。我今天才来。”

　　苏晚看了老陈一眼，没再问，把名册撕下一页折好，塞进袖口。林岚注意到，她撕走的是昨天，不是今天。

　　潮水撞上塔基，整座木梯轻轻一颤。老陈脸色变了，伸手去关窗。窗闩却卡住，一截湿漉漉的麻绳从窗缝滑进来，绳末拴着一只鞋。

　　鞋尖朝里。

　　“别碰！”苏晚一把扣住林岚的肩。

　　林岚没动那鞋。他看的是窗外。塔窗离海面足有六丈，麻绳却笔直垂着，不往下坠，像是有人站在雾里，把它一点点递了进来。

　　鞋底粘着盐粒，鞋帮缝了半朵红花。林岚认得那针脚，东栈桥的搬盐人常拿破鞋来换修钟铺的废铜钉。昨天下午，那人还笑着说，等这一趟结了钱，给闺女买根糖麻花。

　　“他姓什么？”林岚问。

　　苏晚没回答。她手里那半张纸已经捏皱了。

　　老陈拔出短刀，隔着灯柄割断麻绳。鞋落地前，他用空木箱扣住。箱底立刻响起抓挠声，一下接一下，挠得木屑往外飞。

　　“后退，灯别灭。”

　　林岚抢过窗台上的铁钳，横插进窗闩，双手压下去。窗户合拢的一瞬，有东西在外面撞了一下。他虎口裂开，血顺着钳柄滴进袖子。

　　箱子不响了。

　　三个人站在钟楼里，只听见灯芯噼啪。苏晚先松开林岚的肩，拿帕子裹住他的手。帕子角上有一点焦痕。

　　“看清了吗？”她压低声音。

　　“绳子上面没有人。”

　　“我问鞋。”

　　“左脚的。”

　　苏晚闭了闭眼，把那半张名册又往袖里推深一寸。

　　头顶传来一声脆响。林岚抬头，旧钟的分针走了一格，指向十一点四十七分。隔了十七年的第一记钟声压下来，窗玻璃上的水珠一齐震碎。

　　老陈从怀里摸出一只表，没打开，又塞了回去。

　　苏晚摊开今夜那页名册。遇难栏的墨团正在褪色，木字旁后面，一笔一画浮出一个“岚”。

　　林岚伸手压住纸页。

　　“先别盖章。”他说，“我还在这儿。”
`,
  },
  {
    number: 2,
    title: "第三盏防风灯",
    summary: "三人在栈桥遇见模仿搬盐人的蓑衣人。林岚遮灯逼退影子，苏晚取得刻着“更三”的铜牌，与钟底铜屑一同收好。海里传来两短一长的哨声，老陈警告林岚别答应。",
    events: [
      { eventType: "character_state_changed", subject: "苏晚", predicate: "取得", object: "更三铜牌", evidenceText: "苏晚蹲下，从袜子里挑出一片窄铜牌。牌上刻着“更三”" },
      { eventType: "world_fact_introduced", subject: "更三铜牌", predicate: "背面刻有", object: "钟纹", evidenceText: "牌上刻着“更三”，背面压着一个小小的钟纹。" },
    ],
    content: `# 第2章 第三盏防风灯

　　“你还在这儿，不等于天亮也在。”

　　苏晚把印章倒扣在桌面上，推开林岚压住名册的手。红泥粘在他裂开的虎口边，像又添了一道伤。

　　老陈已经穿好雨衣。他提起自己的防风灯，又把窗台那盏塞给林岚，灯罩烫得林岚换了两次手。

　　“带他去哪儿？”苏晚问。

　　“验灯。新巡夜人第一晚都得走。”

　　“那张纸上上一回写的是谁？”

　　老陈扣雨衣的手指笨了半拍。苏晚把倒扣的章装回皮袋，跟着出了门。

　　塔外的石阶滑得站不住。林岚用右手举灯，左手摸着栏杆下行，腕上的铜哨不时碰上铁锈。老陈听见那声音，就回头看一眼。他走得很快，到了坡底却又停住，等林岚靠近。

　　栈桥尽头亮着第三盏灯。

　　灯下站着一个穿蓑衣的人，背对他们。灯柄上绑着白布，布条纹丝不动。可林岚脚下的积水都往海边斜，风分明很大。

　　“那里还有人当值？”他问。

　　“没有第三个人。”老陈说。

　　苏晚已经越过他们，抽出腰间的短棍。棍头包铜，敲在桥栏上，发出三记闷响。那人没有回头，手中的灯却往上提了一点。

　　“雾务司验夜，报名。”

　　蓑衣里传出牙齿打颤的声音。

　　“巡官，是我。我鞋丢了，你帮我找找。”

　　林岚的灯晃了一下。昨天下午，搬盐人也是这个嗓子，带点含混的鼻音，像永远没把话说完。

　　苏晚伸出一条胳膊，拦住林岚。

　　“他闺女叫什么？”她问。

　　“我鞋丢了。”

　　“她在榆钱巷等你。叫什么？”

　　蓑衣人慢慢转过来。脸藏在帽沿底下，胸口却鼓起两处，一上一下，像有两张嘴隔着草叶抢话。

　　老陈扯住苏晚后领，往后一拽。第三盏灯猛地亮了，桥面上伸出一条细长的影子，越过苏晚刚才站的位置，一直贴到林岚鞋尖。

　　林岚抬脚，那影子也抬起一角。

　　“别让它学会走路。”老陈说。

　　林岚站住了。盐水漫过鞋底，冷意沿着袜子爬。他想起铺子里验走时的土办法，坏表的指针会追着磁石转，不能使劲扳，得先移开磁石。

　　他低头看灯。自己的灯火偏黄，老陈那盏发红，第三盏却白得没有边。那条影子不是蓑衣人的，根子落在自己灯底。

　　“把我的灯遮住。”

　　“灭了就没路了。”老陈攥紧他后背。

　　“没说灭。”

　　林岚解下外衣，罩住灯背，留一条窄口对准桥栏。影子收窄，贴着栏杆往海里滑。蓑衣人向前迈了一步，草叶里落出两颗带血的牙。

　　苏晚立即抓住机会，短棍挑起桥边的引船绳，横扫过去。第三盏灯被绳子缠住，摔在木板上。灯罩没碎，里面却滚出一团黑线，拼命往板缝里钻。

　　老陈踩住灯柄，往黑线浇了半壶灯油，手伸向林岚。

　　“借个火。”

　　林岚把灯递过去。火沿油迹烧开，蓑衣一层层塌下，下面空空的，只有一双湿袜子。

　　苏晚蹲下，从袜子里挑出一片窄铜牌。牌上刻着“更三”，背面压着一个小小的钟纹。

　　“司里去年已经停用了这种牌。”她说。

　　“前年。”老陈纠正。

　　苏晚抬头看他：“你记得很清楚。”

　　老陈拿鞋底碾了碾剩下的火，没有答话。林岚从衣袋里取出钟底刮来的铜屑，放到铜牌边上。两种铜都是灰黄的，划痕里却泛着一样的新红。

　　“塔上有人换过零件。你们要找搬盐的，先找拆钟的人。”

　　苏晚把铜牌和铜屑包在一处，没再赶他回塔。她给他重新系好外衣，打结时避开了受伤的手。

　　海里忽然响了一声哨。

　　两短，一长。

　　林岚低头摸住左腕，铜哨还在。红绳勒着皮肉，哨口的缺角硌在指尖。他从没吹过这东西。

　　老陈望着栈桥底下，嘴唇动了动。

　　“别答应。”

　　这次林岚听清了，老人说的不是“别应”，而是“别答应”。像水底刚有人提过一个条件。
`,
  },
  {
    number: 3,
    title: "守塔人的旧怀表",
    summary: "回塔后苏晚说今夜没盖准归印。老陈承认十七年前交出第三盏灯，林岚发现怀表里的乳牙由黑线连着雾钟。他收起怀表，窗外浮出孩子的手，名册上又出现了陈长生的名字。",
    events: [
      { eventType: "world_fact_introduced", subject: "乳牙", predicate: "通过黑线牵动", object: "雾钟", evidenceText: "那是一颗孩子的乳牙，牙根上拴着几乎看不见的黑线。线从表轴里伸进去，林岚往外拉一点，楼上的雾钟就轻轻响一下。" },
      { eventType: "character_state_changed", subject: "林岚", predicate: "保管", object: "老陈的旧怀表", evidenceText: "林岚扣紧背盖，把怀表放进自己衣袋" },
    ],
    content: `# 第3章 守塔人的旧怀表

　　回塔以后，老陈先给炉子添煤，煤铲撞了炉门两次，都没倒进去。

　　林岚接过铲子。他的右手一碰铁柄就疼，索性用左手，把煤推进火里。苏晚反锁了门，将那片更牌压在桌上。

　　“更三不是灯号。”她说，“是值夜人的号。十七年前，塔里编到第三个人。”

　　“那你带名册来，还问昨夜是谁？”

　　“我想听他自己说。”

　　老陈蹲在炉前，烤着一双并不湿的手。火光把他的影子折在墙角，那影子比人矮一截，像个跪着的小孩。

　　苏晚没有催。她拿出昨天撕下的纸，摊平，遇难栏写着搬盐人的全名。后面多了一个林岚在今夜名册上见过的小印，圆印里刻着“准归”。

　　“归到哪儿？”林岚问。

　　“库房没有解释。我查过十七年的旧册，每逢雾钟响，就有一个人准归。活着的名字写上去，第二天家里便只剩一只鞋。”

　　“那还盖？”

　　苏晚把皮袋推到炉边，铜印从袋口滚出来。

　　“所以我今晚没盖。”

　　老陈终于起身，手伸进胸前的袋子。林岚以为他要拿刀，往后让了一步，铜哨在右腕上晃出一道暗光。

　　老人取出来的是那只怀表。

　　银壳磨得露铜，表链断了，用两圈细铁丝绞在一起。他按了三次表冠，盖子才弹开。长针短针叠在一处，指着十一点四十七分。

　　“坏了多久？”林岚问。

　　“十七年。”

　　林岚不再问，把表接过来。表盖内侧贴着半张旧照片，只有一个小孩的肩膀和一只抓着衣领的手。缺的那半边撕得很齐，不像受潮掉的。

　　“你儿子？”

　　“徒弟。”

　　苏晚移开了看印章的目光。

　　老陈拿起桌上的更牌，拇指正好盖住那个“三”字：“他来时比你小。头一夜，听见雾里有人叫他娘。他娘在岸上卖鱼，嗓子哑，叫一声能传半条街。那孩子听见就跑。”

　　“你没拉住？”

　　“我拉住了。”老人把更牌放下，“是我松的手。”

　　炉里一块煤炸开。林岚把表盖合上，等老陈往下说。老人却伸手来拿表，指节抵在桌沿，指甲缝里的黑灰怎么也擦不净。

　　“他们说，把第三盏灯交出去，雾就退。我照做了。”

　　“谁说？”苏晚问。

　　“水底下的。跟今晚一样，先吹哨。”

　　林岚没把表还他。他卸下背盖，取出怀里的修表针，拨开早已干结的油泥。摆轮没有锈，游丝也没断，轮轴中间却卡着一点硬物。

　　他用针尖挑了两次，挑出一粒乳白色的东西。

　　苏晚把灯挪近。

　　那是一颗孩子的乳牙，牙根上拴着几乎看不见的黑线。线从表轴里伸进去，林岚往外拉一点，楼上的雾钟就轻轻响一下。

　　老陈猛地抓住他的手。

　　“别拉完。”

　　林岚停下。老人的手掌一直在抖，抖得连那根黑线也跟着颤。他把针平放在桌上，等老人松手，才问：“他还在灯下面？”

　　老陈点头，点得极慢。

　　苏晚把炉边的铜印捡回来，用帕子包住。这回林岚看见了，帕子角上的焦痕，是个没烧完的钟纹。

　　“你也有家里人在册上？”他问。

　　“先管活着的。”她把帕子收起，“明天查档，得有人能作证。老陈，你跟我走。”

　　老人看了一眼窗，又看了一眼表。林岚顺着他的目光，发现玻璃外浮着一只手，食指轻轻抵住窗缝，指节细小，还带着没退净的婴儿肥。

　　表针忽然往回跳了一格。

　　林岚扣紧背盖，把怀表放进自己衣袋，朝苏晚伸出手。

　　“给我看今夜那页。”

　　纸上他的名字淡了一些，后头却挤进了新的三个字。写字的人像是嫌地方窄，最后一笔拖出了遇难栏，直抵老陈的指尖。

　　陈长生。

　　老陈把手缩回袖子，低低地笑了一声。

　　“这回总算写对了。”
`,
  },
] as const;

const BLUEPRINTS = [
  { number: 1, title: SAMPLE_CHAPTERS[0].title, goal: "林岚接下夜巡，确认停钟仍能杀人", conflict: "缺钱的新巡夜人撞上守塔人的隐瞒", outcome: "救下自己一时，名册却浮出他的名字", hook: "林岚的遇难登记", status: "done" },
  { number: 2, title: SAMPLE_CHAPTERS[1].title, goal: "查明栈桥上的第三盏灯", conflict: "熟人的声音诱人接近，灯影却开始模仿林岚", outcome: "用遮光破局，取得旧更牌与同材质铜屑", hook: "水底吹响相同的铜哨", status: "done" },
  { number: 3, title: SAMPLE_CHAPTERS[2].title, goal: "迫使老陈交代十七年前的交易", conflict: "修表必须触动维系旧债的黑线", outcome: "发现乳牙与停钟相连，名册改写为陈长生", hook: "窗外孩子的手与老陈真名", status: "done" },
  { number: 4, title: "不盖章的天明", goal: "在天明前证明旧账能被拒绝，而非转给下一个人", conflict: "雾务司收册人要补盖准归印；苏晚必须在保住职务与留下证据之间选择", outcome: "待写：以旧更牌、乳牙和无印名册共同验证规则，拒绝献上老陈或林岚，先救下窗外的孩子", hook: "预留长线：苏晚帕子上的钟纹与她撕走的旧册来历", status: "planned", scenes: ["钟楼对质：收册人要求盖印，林岚提出无印名字不构成准归", "窗前验债：老陈承认松手，林岚以铜哨引导孩子辨认自己的灯，不再替他作决定", "黎明开门：苏晚保全原册、拒绝补印，回收准归印伏笔；帕子钟纹留到下一卷"], continuity: "检查铜哨左右腕：第1、2章均为左腕，第3章出现右腕；可用涟漪检查找出并统一。怀表现由林岚保管，乳牙仍连着黑线，不可直接写成剪断。" },
] as const;

const OUTLINE = `# 雾港巡夜人 · 立书大纲\n\n一句话卖点：${PREMISE}\n\n题材：悬疑奇幻；节奏档位：标准；有限第三人称，跟随林岚。\n\n## 第一卷：潮声与旧钟\n\n卷目标：查清雾钟与准归名册的交易，拒绝用下一个人的命替旧债。章号区间：1–4。\n\n## 章清单\n\n${BLUEPRINTS.map((chapter) => `### 第${chapter.number}章 ${chapter.title}（${chapter.status === "done" ? "正文已完成" : "待写"}）\n\n- 目标：${chapter.goal}\n- 冲突：${chapter.conflict}\n- 结果：${chapter.outcome}\n- 章末钩子：${chapter.hook}${"scenes" in chapter ? `\n- 场景：${chapter.scenes.join("；")}\n- 连续性：${chapter.continuity}` : ""}`).join("\n\n")}\n\n卷末状态：林岚与苏晚成为共同保全证据的搭档，老陈不再独自遮掩旧案；苏晚的家事暂不揭晓。\n`;

const SEED_ENTRIES: ReadonlyArray<Omit<LedgerWriteInput, "bookId">> = [
  { category: "outline", title: "卷纲", contentMd: OUTLINE, fields: { volumes: [{ id: "fog-volume-1", title: "潮声与旧钟", chapterRange: { from: 1, to: 4 }, goal: "查明旧钟交易，拒绝转嫁人命", status: "active", targetChapters: 4, controllingIdea: "只有承认旧债并拒绝把代价转嫁给无辜者，才可能从循环里救人。", mainlineBeats: BLUEPRINTS.map((chapter) => ({ id: `fog-beat-${chapter.number}`, title: chapter.goal, status: chapter.status === "done" ? "done" : "planned" })) }] } },
  ...BLUEPRINTS.map((chapter): Omit<LedgerWriteInput, "bookId"> => ({ category: "outline", title: `第${chapter.number}章 ${chapter.title}`, contentMd: `${chapter.goal}\n\n冲突：${chapter.conflict}\n\n结果：${chapter.outcome}\n\n钩子：${chapter.hook}${"scenes" in chapter ? `\n\n场景：${chapter.scenes.join("\n")}\n\n连续性：${chapter.continuity}` : ""}`, fields: { ...chapter, chapterNumber: chapter.number, volumeId: "fog-volume-1" } })),
  { category: "characters", title: "林岚", contentMd: "修钟学徒，新任巡夜人。为母亲药钱接夜巡，不逞勇，不信空话，习惯先验物证。右手虎口在第1章受伤。铜哨最初系左腕；旧怀表在第3章交到他手里。对老陈从戒备到逼他承担，对苏晚从被审问到合作。", fields: { role: "主角", motivation: "挣钱救母并活过第一夜", skills: "修钟、辨铜、遮光验影", currentLocation: "雾港灯塔" } },
  { category: "characters", title: "老陈", contentMd: "真名陈长生，雾港守塔人。十七年前为退雾把徒弟的第三盏灯交出，此后一直藏着卡有乳牙的怀表。不肯用说教替自己辩护，心虚时擦灯罩、摸怀表。第3章成为名册的新目标。", fields: { role: "守塔人", secret: "曾亲手松开徒弟的手", currentState: "旧案已承认，遇难栏出现真名" } },
  { category: "characters", title: "苏晚", contentMd: "雾务司巡官。重证据、说话短，不拿巡官身份吓唬穷人。发现名册规律后拒盖准归印，撕走旧册保全证据。帕角留有钟纹焦痕，家事留待后续，不能在第4章一口气揭完。", fields: { role: "雾务司巡官", motivation: "保住活人、查清准归旧案", currentState: "携带未盖印的名册与旧更牌" } },
  { category: "locations", title: "雾港灯塔", contentMd: "石基木梯，钟楼窗离海面六丈。雾钟停了十七年；敲响时名册出现活人的姓名。塔下栈桥在大风中常有第三盏白灯。炉子、钟底新铜屑、窗闩、名册桌共同组成可反复验证的封闭现场。", fields: { type: "核心地点", features: ["钟楼", "栈桥", "炉火", "六丈高窗"] } },
  { category: "rules", title: "让怪异服从物证", contentMd: "只跟随林岚的感官写，不替雾里的人解释动机。每次破局必须依靠已经出现的物证与主动选择，禁止临时添加万能法术。对话不替作者总结主题，章末落在具体物件或未完动作。", fields: { scope: "全书", priority: "hard" } },
  { category: "foreshadowing", title: "未盖下的准归印", contentMd: "第1章林岚要求先别盖章，第3章苏晚明确拒盖。第4章应通过无印名册与旧物证验证：写名不是生效，盖印才完成转债；不可再拿无辜者抵命。", fields: { status: "planted", plantedChapter: 1, targetChapter: 4, targetRange: "4-4", progress: "苏晚已拒盖今夜名册", evidence: "先别盖章" } },
  { category: "foreshadowing", title: "苏晚帕角的钟纹", contentMd: "第1章受伤包扎时出现帕角焦痕，第3章显出未烧完的钟纹。说明苏晚与旧案有私人关联，下一卷再揭示，当前不要误写成已回收。", fields: { status: "planted", plantedChapter: 1, targetRange: "6-8", progress: "钟纹已显露，私人旧事未知" } },
];

export interface SampleBookResult { bookId: string; created: boolean; title: string }
type SampleBooks = Pick<typeof novelForkProductBookService, "create" | "getTrustedBookConfiguration" | "createWorkspaceChapter" | "saveWorkspaceResource" | "writeWorkspaceFile" | "readWorkspaceFile">;

/** 只注入既有领域服务用于隔离测试；生产始终经过正规建书与逐次访问校验。 */
export function createSampleBookSeeder(deps: { books?: SampleBooks; storage?: () => StorageDatabase } = {}) {
  const books = deps.books ?? novelForkProductBookService;
  const storage = deps.storage ?? getStorageDatabase;
  const pending = new Map<string, Promise<SampleBookResult>>();

  async function seed(actor: ProductActor): Promise<SampleBookResult> {
    if (!actor.userId?.trim()) throw new ValidationError("当前登录用户无效，请重新登录后创建示例作品。");
    const bookId = `sample-fog-harbor-${createHash("sha256").update(actor.userId).digest("hex").slice(0, 24)}`;
    // actor / 受控路径 / Runtime owner / narrator / Git 初始化均由同一个公开建书入口负责。
    const operation = await books.create(actor, `sample-book:${SEED_ID}`, {
      bookId, title: SAMPLE_BOOK_TITLE, genre: "悬疑奇幻", language: "zh", platform: "other", chapterWordCount: 1500, targetChapters: 8,
      projectInit: { source: "new", managedByNovelFork: true },
    });
    if (operation.state !== "ready") throw new AppError("示例作品尚未准备完成，请稍后再点一次重试；已有进度会保留。", 503, "SAMPLE_BOOK_NOT_READY");
    const { root, config } = await books.getTrustedBookConfiguration(operation.bookId, actor);
    const marker = config.sampleBookSeed as { id?: string; complete?: boolean } | undefined;
    if (marker?.id === SEED_ID && marker.complete) return { bookId: operation.bookId, created: false, title: String(config.title ?? SAMPLE_BOOK_TITLE) };

    const premiseRepository = createJingweiPremiseRepository(storage());
    if (!await premiseRepository.getByBook(operation.bookId)) {
      const timestamp = new Date();
      await premiseRepository.create({
        id: `sample-premise:${operation.bookId}`, bookId: operation.bookId, logline: PREMISE,
        themeJson: JSON.stringify(["承担旧债，而非转嫁代价"]), tone: "冷雾里的市井悬疑，克制、具体、留白",
        targetReaders: "偏爱物证推理、民俗奇幻与人物困局的读者", uniqueHook: "修钟手艺能查验报丧旧钟，拒盖一枚印章可能保住活人",
        genreTagsJson: JSON.stringify(["悬疑", "奇幻"]), createdAt: timestamp, updatedAt: timestamp,
      });
    }
    // 先建权威卷纲，章节服务据此选择正确卷目录。重入时不改作者已编辑的经纬。
    for (const entry of SEED_ENTRIES) {
      const entryKey = `sample:${SEED_ID}:${entry.category}:${entry.title}`;
      if (!findLedgerEntryByTitle(storage(), operation.bookId, entry.category, entry.title, entryKey)) {
        upsertLedgerEntry(storage(), { ...entry, bookId: operation.bookId, entryKey, expectedVersion: 0, changedBy: "sample-book-seed", reason: "内置原创 MIT 示例" });
      }
    }
    for (const chapter of SAMPLE_CHAPTERS) {
      const { resource } = await books.createWorkspaceChapter(operation.bookId, { title: chapter.title, chapterNumber: chapter.number }, actor);
      // 创建接口复用已有章；中断后只填空壳，不覆盖保存过的正文。
      if (!resource.content.replace(/^#[^\n]*(?:\n|$)/u, "").trim()) {
        const expectedHash = resource.metadata.chapterContentHash;
        if (typeof expectedHash !== "string") throw new Error("示例章节缺少版本基准，为避免覆盖新稿已停止写入，请重新打开示例作品。");
        await books.saveWorkspaceResource(operation.bookId, resource.id, chapter.content, actor, { expectedHash });
      } else if (resource.content !== chapter.content) {
        // 中断期间作者改过的章节不能套用示例原稿的事件或摘要。
        continue;
      }

      // 固定原稿自带逐章标注，不调用模型；仍由正式结算核验证据、归约事实并登记正文指纹。
      const db = storage();
      const settled = await handleMemorySettleChapter({
        bookId: operation.bookId, bookRoot: root, storage: db, chapterNumber: chapter.number, title: chapter.title,
        llmExtractor: async ({ content }) => {
          if (content !== chapter.content) throw new Error("示例原稿已变化，无法应用内置事件。");
          return chapter.events.map((event) => ({ ...event, source: "settle", confidence: 1 }));
        },
      });
      if (!settled.alreadySettled && (settled.settlement?.status !== "completed" || !settled.settlement.autoApplied)) {
        throw new AppError(`示例第${chapter.number}章结算未完成，请重新打开示例作品重试。${settled.summary}`, 503, "SAMPLE_BOOK_SETTLEMENT_FAILED");
      }
      const title = `第${chapter.number}章`;
      const entryKey = chapterSummaryKey(chapter.number);
      if (!findLedgerEntryByTitle(db, operation.bookId, "chapter-summaries", title, entryKey)) {
        upsertLedgerEntry(db, {
          bookId: operation.bookId, category: "chapter-summaries", title, entryKey, contentMd: chapter.summary,
          fields: { chapterNumber: chapter.number, title: chapter.title, summary: chapter.summary },
          expectedVersion: 0, changedBy: "sample-book-seed", reason: "内置原创 MIT 示例",
        });
      }
    }
    const bookRepository = createBookRepository(storage());
    const currentBook = await bookRepository.getById(operation.bookId);
    if (currentBook && currentBook.currentChapter < SAMPLE_CHAPTERS.length) {
      await bookRepository.update(operation.bookId, { currentChapter: SAMPLE_CHAPTERS.length, updatedAt: new Date() });
    }
    const snapshot = await readChapterAnnotations(root, 1);
    if (snapshot.revision === "missing") {
      const { resource } = await books.createWorkspaceChapter(operation.bookId, { chapterNumber: 1 }, actor);
      const timestamp = new Date().toISOString();
      const notes = [
        { id: "sample-annotation-clock", quote: "那三下却很清楚，两短一长", text: "保留“两短一长”，它要与第2章水底铜哨呼应；可把后半句欠账比喻再压短，让敲击更紧。", kind: "instruction" as const },
        { id: "sample-annotation-wrist", quote: "挂左腕。右手留着拿灯。", text: "这是铜哨的连续性锚点。请统一检查前三章左右腕：第3章有一处变化没有交代，按本条旁批统一修改时补正。", kind: "instruction" as const },
      ].filter((note) => resource.content.includes(note.quote)).map((note) => ({ ...note, quoteOffset: resource.content.indexOf(note.quote), createdAt: timestamp, updatedAt: timestamp }));
      await saveChapterAnnotations(root, 1, { annotations: notes, baseRevision: snapshot.revision });
    }
    // 这些 Markdown 仅是经纬导出/作者说明，后续业务仍读取经纬权威条目。
    const files: Array<[string, string, string | null]> = [
      ["story/volume_outline.md", OUTLINE, "# 分卷大纲"],
      ["story/author_intent.md", `# 作者意图\n\n${PREMISE}\n\n原创 MIT 示例《雾港巡夜人》，正文与设定允许复制、修改与再创作。\n\n三章已完成；第4章章纲位于经纬“大纲”，可用来测试续写。阅读、编辑与浏览无需 API Key；实际 AI 续写、按批注修改与涟漪分析仍需配置模型。\n\n连续性练习：铜哨在前三章有一处左右腕变化，可自行找出。\n`, "# 作者意图"],
      ["story/current_state.md", "# 当前状态\n\n已完成第1–3章。三人回到雾港灯塔，林岚保管旧怀表，乳牙与黑线尚未分离；苏晚保全未盖印的名册，老陈真名出现在遇难栏。第4章待写，章纲在经纬。\n", "# 当前状态\n\n尚未写入章节。"],
    ];
    for (const [path, content, scaffold] of files) {
      let existing: string | null = null;
      try { existing = (await books.readWorkspaceFile(operation.bookId, path, actor)).content; }
      catch (error) {
        const missing = error instanceof ValidationError && error.message === "workspace path does not exist";
        if (!missing && (!(error instanceof AppError) || error.statusCode !== 404)) throw error;
      }
      if (existing === null || existing.trim() === scaffold) await books.writeWorkspaceFile(operation.bookId, path, content, actor, existing === null ? "create" : "overwrite");
    }
    await updateBookConfig(root, (current) => {
      if (!current || current.id !== operation.bookId) throw new ValidationError("示例作品配置与可信绑定不一致，已停止写入。");
      return { ...current, status: "active", pacingPreset: "standard", license: "MIT", sampleBookSeed: { id: SEED_ID, complete: true }, updatedAt: new Date().toISOString() };
    });
    return { bookId: operation.bookId, created: true, title: SAMPLE_BOOK_TITLE };
  }

  return (actor: ProductActor): Promise<SampleBookResult> => {
    const current = pending.get(actor.userId);
    if (current) return current.then((result) => ({ ...result, created: false }));
    const work = seed(actor);
    pending.set(actor.userId, work);
    const clear = () => { if (pending.get(actor.userId) === work) pending.delete(actor.userId); };
    void work.then(clear, clear);
    return work;
  };
}

export const seedSampleBook = createSampleBookSeeder();
