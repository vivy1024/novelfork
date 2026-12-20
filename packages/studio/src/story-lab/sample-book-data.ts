import type { EvidenceRef, FactStatus, SampleBookSnapshot, SampleChapter } from "./types";

/**
 * 隔离样书《雾港巡夜人》前端独立快照。
 * 来源：packages/novelfork-product-runtime/src/services/sample-book-seed.ts（MIT 原创示例，不引入后端代码）。
 */

const CH1_CONTENT = `# 第1章 停摆的雾钟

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

　　“先别盖章。”他说，“我还在这儿。”`;

const CH2_CONTENT = `# 第2章 第三盏防风灯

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

　　这次林岚听清了，老人说的不是“别应”，而是“别答应”。像水底刚有人提过一个条件。`;

const CH3_CONTENT = `# 第3章 守塔人的旧怀表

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

　　“这回总算写对了。”`;

const CH4_PLANNED_CONTENT = `# 第4章 不盖章的天明（规划纲要 · 尚未撰写正文）

目标：在天明前证明旧账能被拒绝，而非转给下一个人。
冲突：雾务司收册人要补盖准归印；苏晚必须在保住职务与留下证据之间选择。
预期结果：待写：以旧更牌、乳牙和无印名册共同验证规则，拒绝献上老陈或林岚，先救下窗外的孩子。
预留钩子：预留长线：苏晚帕子上的钟纹与她撕走的旧册来历。

规划场景：
1. 钟楼对质：收册人要求盖印，林岚提出无印名字不构成准归。
2. 窗前验债：老陈承认松手，林岚以铜哨引导孩子辨认自己的灯，不再替他作决定。
3. 黎明开门：苏晚保全原册、拒绝补印，回收准归印伏笔；帕子钟纹留到下一卷。

连续性提醒：
检查铜哨左右腕：第1、2章均为左腕，第3章出现右腕；可用涟漪检查找出并统一。怀表现由林岚保管，乳牙仍连着黑线，不可直接写成剪断。`;

function splitParagraphs(content: string): string[] {
  return content
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
}

export const SAMPLE_CHAPTERS: readonly SampleChapter[] = [
  {
    number: 1,
    title: "停摆的雾钟",
    status: "occurred",
    content: CH1_CONTENT,
    paragraphs: splitParagraphs(CH1_CONTENT),
    goal: "林岚接下夜巡，确认停钟仍能杀人",
    conflict: "缺钱的新巡夜人撞上守塔人的隐瞒",
    outcome: "救下自己一时，名册却浮出他的名字",
    hook: "林岚的遇难登记",
  },
  {
    number: 2,
    title: "第三盏防风灯",
    status: "occurred",
    content: CH2_CONTENT,
    paragraphs: splitParagraphs(CH2_CONTENT),
    goal: "查明栈桥上的第三盏灯",
    conflict: "熟人的声音诱人接近，灯影却开始模仿林岚",
    outcome: "用遮光破局，取得旧更牌与同材质铜屑",
    hook: "水底吹响相同的铜哨",
  },
  {
    number: 3,
    title: "守塔人的旧怀表",
    status: "occurred",
    content: CH3_CONTENT,
    paragraphs: splitParagraphs(CH3_CONTENT),
    goal: "迫使老陈交代十七年前的交易",
    conflict: "修表必须触动维系旧债的黑线",
    outcome: "发现乳牙与停钟相连，名册改写为陈长生",
    hook: "窗外孩子的手与老陈真名",
  },
  {
    number: 4,
    title: "不盖章的天明",
    status: "planned",
    content: CH4_PLANNED_CONTENT,
    paragraphs: splitParagraphs(CH4_PLANNED_CONTENT),
    goal: "在天明前证明旧账能被拒绝，而非转给下一个人",
    conflict: "雾务司收册人要补盖准归印；苏晚必须在保住职务与留下证据之间选择",
    outcome: "待写：以旧更牌、乳牙和无印名册共同验证规则，拒绝献上老陈或林岚，先救下窗外的孩子",
    hook: "预留长线：苏晚帕子上的钟纹与她撕走的旧册来历",
    scenes: [
      "钟楼对质：收册人要求盖印，林岚提出无印名字不构成准归",
      "窗前验债：老陈承认松手，林岚以铜哨引导孩子辨认自己的灯，不再替他作决定",
      "黎明开门：苏晚保全原册、拒绝补印，回收准归印伏笔；帕子钟纹留到下一卷",
    ],
    continuityNote:
      "检查铜哨左右腕：第1、2章均为左腕，第3章出现右腕；怀表现由林岚保管，乳牙仍连着黑线，不可直接写成剪断。",
  },
];

export const SAMPLE_BOOK: SampleBookSnapshot = {
  id: "sample-fog-harbor-v1",
  title: "雾港巡夜人",
  premise: "修钟学徒接下雾港夜巡的差事，却发现每晚敲响的旧钟，都在替一位尚未死去的人报丧。",
  genre: "悬疑奇幻",
  tone: "冷雾里的市井悬疑，克制、具体、留白",
  volumeTitle: "第一卷：潮声与旧钟",
  chapters: SAMPLE_CHAPTERS,
  rules: [
    {
      id: "rule-evidence",
      title: "让怪异服从物证",
      summary: "只跟随林岚的感官写，不替雾里的人解释动机；每次破局必须依靠已经出现的物证与主动选择。",
    },
    {
      id: "rule-restraint",
      title: "对话克制与物件落点",
      summary: "对话不替作者总结主题，章末落在具体物件或未完动作。",
    },
    {
      id: "rule-continuity",
      title: "物证与身体连续性",
      summary: "铜哨左右腕需统一（第1、2章左腕，第3章出现右腕误差）；怀表现由林岚保管，乳牙仍连黑线不可直接剪断。",
    },
  ],
};

// ── B2：人物与记忆数据 ──

export interface CharacterMemoryItem {
  id: string;
  text: string;
  status: FactStatus;
  kind: "goal" | "location" | "known" | "misbelief" | "gap";
  evidence?: EvidenceRef;
}

export interface CharacterRelationShift {
  targetName: string;
  stance: string;
  status: FactStatus;
  evidence?: EvidenceRef;
}

export interface CharacterChapterSnapshot {
  chapterNumber: number;
  chapterStatus: "occurred" | "planned";
  location: string;
  locationStatus: FactStatus;
  locationEvidence?: EvidenceRef;
  goal: string;
  goalStatus: FactStatus;
  goalEvidence?: EvidenceRef;
  relations: CharacterRelationShift[];
  knownFacts: CharacterMemoryItem[];
  misbeliefs: CharacterMemoryItem[];
  noEvidenceGaps: CharacterMemoryItem[];
}

export interface CharacterDossier {
  id: string;
  name: string;
  alias?: string;
  role: string;
  tagline: string;
  emblemGlyph: string;
  accentVar: string;
  snapshots: Record<number, CharacterChapterSnapshot>;
}

export const CHARACTER_DOSSIERS: readonly CharacterDossier[] = [
  {
    id: "lin-lan",
    name: "林岚",
    role: "主角 · 修钟学徒 / 新任巡夜人",
    tagline: "不逞勇，不信空话，习惯先验物证。",
    emblemGlyph: "钟",
    accentVar: "var(--chart-1)",
    snapshots: {
      1: {
        chapterNumber: 1,
        chapterStatus: "occurred",
        location: "雾港灯塔 · 钟楼",
        locationStatus: "occurred",
        locationEvidence: {
          chapterNumber: 1,
          quote: "林岚把耳朵贴上钟壳时，里面有人敲了三下。",
          label: "第1章 · 钟楼现场",
          status: "occurred",
        },
        goal: "挣预支工钱替母亲抓药，并在第一夜活下来",
        goalStatus: "occurred",
        goalEvidence: {
          chapterNumber: 1,
          quote: "他接这份夜巡差事，只因雾务司肯预支两个月工钱。母亲的药不能再赊",
          label: "第1章 · 接差动机",
          status: "occurred",
        },
        relations: [
          {
            targetName: "老陈",
            stance: "高度戒备：察觉其隐瞒钟响与钟底新铜屑",
            status: "occurred",
            evidence: {
              chapterNumber: 1,
              quote: "他看向老陈，老人只管拿拇指擦灯罩，一小块水渍擦了又擦。",
              label: "第1章 · 擦灯罩",
              status: "occurred",
            },
          },
          {
            targetName: "苏晚",
            stance: "被审问但获其出手阻拦与包扎",
            status: "occurred",
            evidence: {
              chapterNumber: 1,
              quote: "苏晚先松开林岚的肩，拿帕子裹住他的手。帕子角上有一点焦痕。",
              label: "第1章 · 帕子包扎",
              status: "occurred",
            },
          },
        ],
        knownFacts: [
          {
            id: "ll-1-k1",
            kind: "known",
            status: "occurred",
            text: "旧钟内有“两短一长”三记敲击，且钟底有新铜屑（刚被拆过）。",
            evidence: {
              chapterNumber: 1,
              quote: "林岚用指甲刮了刮，刮出一点新铜屑。有人刚拆过底盖。",
              label: "第1章 · 新铜屑",
              status: "occurred",
            },
          },
          {
            id: "ll-1-k2",
            kind: "known",
            status: "occurred",
            text: "铜哨系在左腕；关窗时右手虎口裂开；遇难栏墨团褪色后浮出“岚”。",
            evidence: {
              chapterNumber: 1,
              quote: "挂左腕。右手留着拿灯。",
              label: "第1章 · 左腕铜哨",
              status: "occurred",
            },
          },
        ],
        misbeliefs: [
          {
            id: "ll-1-m1",
            kind: "misbelief",
            status: "occurred",
            text: "最初以为遇难栏被涂黑只是老陈乱填或误写，尚未理解“准归印”的生效机制。",
            evidence: {
              chapterNumber: 1,
              quote: "“谁先填的？”林岚问。",
              label: "第1章 · 追问名册",
              status: "occurred",
            },
          },
        ],
        noEvidenceGaps: [
          {
            id: "ll-1-g1",
            kind: "gap",
            status: "no_evidence",
            text: "林岚母亲所患具体病症、修钟铺原址与东家姓名：原文未提供证据，不予补造。",
          },
        ],
      },
      2: {
        chapterNumber: 2,
        chapterStatus: "occurred",
        location: "雾港灯塔外石阶 → 东栈桥",
        locationStatus: "occurred",
        locationEvidence: {
          chapterNumber: 2,
          quote: "栈桥尽头亮着第三盏灯。",
          label: "第2章 · 栈桥验灯",
          status: "occurred",
        },
        goal: "查明栈桥第三盏白灯的破绽并保命返回",
        goalStatus: "occurred",
        goalEvidence: {
          chapterNumber: 2,
          quote: "林岚解下外衣，罩住灯背，留一条窄口对准桥栏。影子收窄，贴着栏杆往海里滑。",
          label: "第2章 · 遮光破局",
          status: "occurred",
        },
        relations: [
          {
            targetName: "苏晚",
            stance: "初步协同破局：配合引船绳打落第三盏灯并共同比对铜屑",
            status: "occurred",
            evidence: {
              chapterNumber: 2,
              quote: "苏晚把铜牌和铜屑包在一处，没再赶他回塔。她给他重新系好外衣，打结时避开了受伤的手。",
              label: "第2章 · 共同收证",
              status: "occurred",
            },
          },
          {
            targetName: "老陈",
            stance: "确认其隐瞒了前年停用的“更三”铜牌与水底条件",
            status: "occurred",
            evidence: {
              chapterNumber: 2,
              quote: "这次林岚听清了，老人说的不是“别应”，而是“别答应”。像水底刚有人提过一个条件。",
              label: "第2章 · 别答应",
              status: "occurred",
            },
          },
        ],
        knownFacts: [
          {
            id: "ll-2-k1",
            kind: "known",
            status: "occurred",
            text: "影子根源在自己防风灯下，遮光收窄可逼退；“更三”铜牌划痕与钟底铜屑同材质。",
            evidence: {
              chapterNumber: 2,
              quote: "两种铜都是灰黄的，划痕里却泛着一样的新红。",
              label: "第2章 · 同材质铜屑",
              status: "occurred",
            },
          },
          {
            id: "ll-2-k2",
            kind: "known",
            status: "occurred",
            text: "水底响起“两短一长”哨声，此时铜哨仍牢牢系在林岚左腕。",
            evidence: {
              chapterNumber: 2,
              quote: "林岚低头摸住左腕，铜哨还在。",
              label: "第2章 · 左腕确认",
              status: "occurred",
            },
          },
        ],
        misbeliefs: [
          {
            id: "ll-2-m1",
            kind: "misbelief",
            status: "occurred",
            text: "见到蓑衣人声音酷似搬盐人时一度动摇，险些上前；经苏晚追问闺女名字才识破模仿。",
            evidence: {
              chapterNumber: 2,
              quote: "昨天下午，搬盐人也是这个嗓子，带点含混的鼻音，像永远没把话说完。",
              label: "第2章 · 误认声音",
              status: "occurred",
            },
          },
        ],
        noEvidenceGaps: [
          {
            id: "ll-2-g1",
            kind: "gap",
            status: "no_evidence",
            text: "搬盐人闺女的真实姓名与下落：原文仅提“在榆钱巷等你”，无姓名证据。",
          },
        ],
      },
      3: {
        chapterNumber: 3,
        chapterStatus: "occurred",
        location: "雾港灯塔 · 炉火旁",
        locationStatus: "occurred",
        locationEvidence: {
          chapterNumber: 3,
          quote: "回塔以后，老陈先给炉子添煤，煤铲撞了炉门两次，都没倒进去。",
          label: "第3章 · 回塔添煤",
          status: "occurred",
        },
        goal: "查清怀表机关与十七年前旧案，接管怀表与名册核验",
        goalStatus: "occurred",
        goalEvidence: {
          chapterNumber: 3,
          quote: "林岚扣紧背盖，把怀表放进自己衣袋，朝苏晚伸出手。",
          label: "第3章 · 保管怀表",
          status: "occurred",
        },
        relations: [
          {
            targetName: "老陈",
            stance: "从防备到直面其愧疚，强硬扣下怀表不再由他独自遮掩",
            status: "occurred",
            evidence: {
              chapterNumber: 3,
              quote: "林岚没把表还他。他卸下背盖，取出怀里的修表针",
              label: "第3章 · 拆验怀表",
              status: "occurred",
            },
          },
          {
            targetName: "苏晚",
            stance: "发现她帕角焦痕是未烧完的钟纹，察觉其私人隐情但选择先合作",
            status: "occurred",
            evidence: {
              chapterNumber: 3,
              quote: "这回林岚看见了，帕子角上的焦痕，是个没烧完的钟纹。",
              label: "第3章 · 帕角钟纹",
              status: "occurred",
            },
          },
        ],
        knownFacts: [
          {
            id: "ll-3-k1",
            kind: "known",
            status: "occurred",
            text: "怀表轴心卡着孩子乳牙，连着黑线直通楼上雾钟；拉动黑线会触发钟响。",
            evidence: {
              chapterNumber: 3,
              quote: "那是一颗孩子的乳牙，牙根上拴着几乎看不见的黑线。线从表轴里伸进去，林岚往外拉一点，楼上的雾钟就轻轻响一下。",
              label: "第3章 · 乳牙黑线",
              status: "occurred",
            },
          },
          {
            id: "ll-3-k2",
            kind: "known",
            status: "occurred",
            text: "今夜名册上“林岚”淡去，挤进老陈真名“陈长生”；窗外浮现孩子的手。",
            evidence: {
              chapterNumber: 3,
              quote: "纸上他的名字淡了一些，后头却挤进了新的三个字。",
              label: "第3章 · 名册改写",
              status: "occurred",
            },
          },
        ],
        misbeliefs: [
          {
            id: "ll-3-m1",
            kind: "misbelief",
            status: "occurred",
            text: "老陈伸手入怀时，林岚误以为他要拔刀；实际取出的是旧怀表。（另注意：此处原文写作“铜哨在右腕上晃出一道暗光”，与前两章左腕存在连续性误差）",
            evidence: {
              chapterNumber: 3,
              quote: "林岚以为他要拿刀，往后让了一步，铜哨在右腕上晃出一道暗光。",
              label: "第3章 · 误判+右腕误差",
              status: "occurred",
            },
          },
        ],
        noEvidenceGaps: [
          {
            id: "ll-3-g1",
            kind: "gap",
            status: "no_evidence",
            text: "苏晚帕角钟纹对应的具体亲属身份：苏晚未正面回答，第3章无实证。",
          },
        ],
      },
      4: {
        chapterNumber: 4,
        chapterStatus: "planned",
        location: "雾港灯塔 · 钟楼与窗前（规划）",
        locationStatus: "planned",
        locationEvidence: {
          chapterNumber: 4,
          quote: "钟楼对质：收册人要求盖印，林岚提出无印名字不构成准归。",
          label: "第4章规划 · 场景1",
          status: "planned",
        },
        goal: "在天明前证明无印名字不构成准归，用铜哨引导窗外孩子辨认自己的灯",
        goalStatus: "planned",
        goalEvidence: {
          chapterNumber: 4,
          quote: "林岚以铜哨引导孩子辨认自己的灯，不再替他作决定。",
          label: "第4章规划 · 场景2",
          status: "planned",
        },
        relations: [
          {
            targetName: "苏晚",
            stance: "规划成为共同保全证据的搭档",
            status: "planned",
            evidence: {
              chapterNumber: 4,
              quote: "苏晚保全原册、拒绝补印，回收准归印伏笔",
              label: "第4章规划 · 场景3",
              status: "planned",
            },
          },
        ],
        knownFacts: [
          {
            id: "ll-4-k1",
            kind: "known",
            status: "planned",
            text: "规划状态：怀表仍由林岚保管，乳牙仍连黑线，不可直接写成剪断。",
            evidence: {
              chapterNumber: 4,
              quote: "怀表现由林岚保管，乳牙仍连着黑线，不可直接写成剪断。",
              label: "第4章规划 · 连续性约束",
              status: "planned",
            },
          },
        ],
        misbeliefs: [],
        noEvidenceGaps: [
          {
            id: "ll-4-g1",
            kind: "gap",
            status: "no_evidence",
            text: "第4章正文尚未撰写，一切对话细节与收册人外貌均属“无证据”，不得当作已发生事实。",
          },
        ],
      },
    },
  },
  {
    id: "lao-chen",
    name: "老陈",
    alias: "陈长生",
    role: "守塔人 · 十七年旧案当事人",
    tagline: "不肯用说教替自己辩护，心虚时擦灯罩、摸怀表。",
    emblemGlyph: "表",
    accentVar: "var(--chart-4)",
    snapshots: {
      1: {
        chapterNumber: 1,
        chapterStatus: "occurred",
        location: "雾港灯塔 · 钟楼梯下",
        locationStatus: "occurred",
        locationEvidence: {
          chapterNumber: 1,
          quote: "老陈站在梯子下，提灯的手稳得出奇。",
          label: "第1章 · 梯下提灯",
          status: "occurred",
        },
        goal: "遮掩旧钟异动与钟底拆痕，让新巡夜人按旧规矩应付过去",
        goalStatus: "occurred",
        goalEvidence: {
          chapterNumber: 1,
          quote: "老陈把灯提起来，挡住了钟底。",
          label: "第1章 · 遮挡钟底",
          status: "occurred",
        },
        relations: [
          {
            targetName: "林岚",
            stance: "教导规矩但隐瞒真相，递出缺角铜哨",
            status: "occurred",
            evidence: {
              chapterNumber: 1,
              quote: "老陈把一枚铜哨递上来。哨口缺了个小角，红绳拴得发黑。",
              label: "第1章 · 递铜哨",
              status: "occurred",
            },
          },
          {
            targetName: "苏晚",
            stance: "回避质询，否认昨夜钟响",
            status: "occurred",
            evidence: {
              chapterNumber: 1,
              quote: "“钟响过没有？”“没响。”",
              label: "第1章 · 否认钟响",
              status: "occurred",
            },
          },
        ],
        knownFacts: [
          {
            id: "lc-1-k1",
            kind: "known",
            status: "occurred",
            text: "随身藏着一只旧怀表；雾钟响起后摸表却未打开。",
            evidence: {
              chapterNumber: 1,
              quote: "老陈从怀里摸出一只表，没打开，又塞了回去。",
              label: "第1章 · 摸表未开",
              status: "occurred",
            },
          },
        ],
        misbeliefs: [
          {
            id: "lc-1-m1",
            kind: "misbelief",
            status: "occurred",
            text: "认为只要不回应、不掀开旧账，就能把这一夜拖过去。",
            evidence: {
              chapterNumber: 1,
              quote: "“那就别应。”",
              label: "第1章 · 消极回避",
              status: "occurred",
            },
          },
        ],
        noEvidenceGaps: [
          {
            id: "lc-1-g1",
            kind: "gap",
            status: "no_evidence",
            text: "第1章此时尚未披露老陈真名（陈长生）与徒弟旧事，此时无直接文本证据。",
          },
        ],
      },
      2: {
        chapterNumber: 2,
        chapterStatus: "occurred",
        location: "东栈桥",
        locationStatus: "occurred",
        locationEvidence: {
          chapterNumber: 2,
          quote: "老陈踩住灯柄，往黑线浇了半壶灯油，手伸向林岚。",
          label: "第2章 · 烧毁黑线",
          status: "occurred",
        },
        goal: "带林岚验灯并防止第三盏灯的影子学会走路",
        goalStatus: "occurred",
        goalEvidence: {
          chapterNumber: 2,
          quote: "“别让它学会走路。”老陈说。",
          label: "第2章 · 制止灯影",
          status: "occurred",
        },
        relations: [
          {
            targetName: "苏晚",
            stance: "危急时出手拽回苏晚，但因脱口纠正“前年停用”暴露知情",
            status: "occurred",
            evidence: {
              chapterNumber: 2,
              quote: "“司里去年已经停用了这种牌。”她说。“前年。”老陈纠正。",
              label: "第2章 · 脱口纠正",
              status: "occurred",
            },
          },
        ],
        knownFacts: [
          {
            id: "lc-2-k1",
            kind: "known",
            status: "occurred",
            text: "听出栈桥下两短一长哨声是水底在“提条件”，警告林岚“别答应”。",
            evidence: {
              chapterNumber: 2,
              quote: "“别答应。”",
              label: "第2章 · 警告条件",
              status: "occurred",
            },
          },
        ],
        misbeliefs: [
          {
            id: "lc-2-m1",
            kind: "misbelief",
            status: "occurred",
            text: "误以为林岚要把灯完全熄灭，急忙阻止“灭了就没路了”。",
            evidence: {
              chapterNumber: 2,
              quote: "“灭了就没路了。”老陈攥紧他后背。",
              label: "第2章 · 误解遮光",
              status: "occurred",
            },
          },
        ],
        noEvidenceGaps: [
          {
            id: "lc-2-g1",
            kind: "gap",
            status: "no_evidence",
            text: "究竟是谁刚拆过钟底底盖：第2章虽比对出同材质铜屑，但原文未明言拆钟者就是老陈，属待证。",
          },
        ],
      },
      3: {
        chapterNumber: 3,
        chapterStatus: "occurred",
        location: "雾港灯塔 · 炉前",
        locationStatus: "occurred",
        locationEvidence: {
          chapterNumber: 3,
          quote: "老陈蹲在炉前，烤着一双并不湿的手。",
          label: "第3章 · 炉前烤手",
          status: "occurred",
        },
        goal: "交出旧怀表并承认十七年前松手的旧债",
        goalStatus: "occurred",
        goalEvidence: {
          chapterNumber: 3,
          quote: "“我拉住了。”老人把更牌放下，“是我松的手。”",
          label: "第3章 · 承认松手",
          status: "occurred",
        },
        relations: [
          {
            targetName: "十七年前徒弟",
            stance: "曾为退雾交出第三盏灯，背负十七年愧疚",
            status: "occurred",
            evidence: {
              chapterNumber: 3,
              quote: "“他们说，把第三盏灯交出去，雾就退。我照做了。”",
              label: "第3章 · 十七年交易",
              status: "occurred",
            },
          },
        ],
        knownFacts: [
          {
            id: "lc-3-k1",
            kind: "known",
            status: "occurred",
            text: "真名陈长生；遇难栏改写为自己名字时反而释然低笑“这回总算写对了”。",
            evidence: {
              chapterNumber: 3,
              quote: "“这回总算写对了。”",
              label: "第3章 · 认命低笑",
              status: "occurred",
            },
          },
        ],
        misbeliefs: [
          {
            id: "lc-3-m1",
            kind: "misbelief",
            status: "occurred",
            text: "以为自己顶上遇难栏、用命抵债就是“写对了”，尚未相信旧账能被拒绝。",
            evidence: {
              chapterNumber: 3,
              quote: "老陈把手缩回袖子，低低地笑了一声。",
              label: "第3章 · 以命抵债误信",
              status: "occurred",
            },
          },
        ],
        noEvidenceGaps: [
          {
            id: "lc-3-g1",
            kind: "gap",
            status: "no_evidence",
            text: "老陈当年加入雾务司的具体年份与家庭背景：原文无证据。",
          },
        ],
      },
      4: {
        chapterNumber: 4,
        chapterStatus: "planned",
        location: "雾港灯塔 · 窗前（规划）",
        locationStatus: "planned",
        locationEvidence: {
          chapterNumber: 4,
          quote: "窗前验债：老陈承认松手，林岚以铜哨引导孩子辨认自己的灯",
          label: "第4章规划 · 场景2",
          status: "planned",
        },
        goal: "不再独自遮掩旧案，也不被当作替代品献出",
        goalStatus: "planned",
        goalEvidence: {
          chapterNumber: 4,
          quote: "拒绝献上老陈或林岚，先救下窗外的孩子。",
          label: "第4章规划 · 预期结果",
          status: "planned",
        },
        relations: [],
        knownFacts: [],
        misbeliefs: [],
        noEvidenceGaps: [
          {
            id: "lc-4-g1",
            kind: "gap",
            status: "no_evidence",
            text: "第4章尚未成文，老陈面对收册人的具体表态暂无原文证据。",
          },
        ],
      },
    },
  },
  {
    id: "su-wan",
    name: "苏晚",
    role: "雾务司巡官",
    tagline: "重证据、说话短，不拿巡官身份吓唬穷人。",
    emblemGlyph: "印",
    accentVar: "var(--chart-2)",
    snapshots: {
      1: {
        chapterNumber: 1,
        chapterStatus: "occurred",
        location: "雾港灯塔 · 钟楼",
        locationStatus: "occurred",
        locationEvidence: {
          chapterNumber: 1,
          quote: "女人在门口停住，湿斗篷上缀着巡官的银扣。",
          label: "第1章 · 巡官登塔",
          status: "occurred",
        },
        goal: "核查东栈桥搬盐人失踪案，保全昨日名册页",
        goalStatus: "occurred",
        goalEvidence: {
          chapterNumber: 1,
          quote: "林岚注意到，她撕走的是昨天，不是今天。",
          label: "第1章 · 撕走旧页",
          status: "occurred",
        },
        relations: [
          {
            targetName: "林岚",
            stance: "警觉审视但第一时间扣肩救人、赠帕包扎",
            status: "occurred",
            evidence: {
              chapterNumber: 1,
              quote: "“别碰！”苏晚一把扣住林岚的肩。",
              label: "第1章 · 拦阻碰鞋",
              status: "occurred",
            },
          },
        ],
        knownFacts: [
          {
            id: "sw-1-k1",
            kind: "known",
            status: "occurred",
            text: "已掌握昨日搬盐人失踪与左脚鞋的关联，暗中收起昨日名册。",
            evidence: {
              chapterNumber: 1,
              quote: "苏晚闭了闭眼，把那半张名册又往袖里推深一寸。",
              label: "第1章 · 藏起旧册",
              status: "occurred",
            },
          },
        ],
        misbeliefs: [
          {
            id: "sw-1-m1",
            kind: "misbelief",
            status: "occurred",
            text: "初到钟楼时误以为老陈是林岚师父。",
            evidence: {
              chapterNumber: 1,
              quote: "“问你师父。”“他不是我师父。我今天才来。”",
              label: "第1章 · 误认师徒",
              status: "occurred",
            },
          },
        ],
        noEvidenceGaps: [
          {
            id: "sw-1-g1",
            kind: "gap",
            status: "no_evidence",
            text: "苏晚帕角焦痕的来历：第1章仅见“有一点焦痕”，无来源证据。",
          },
        ],
      },
      2: {
        chapterNumber: 2,
        chapterStatus: "occurred",
        location: "雾港灯塔 → 东栈桥",
        locationStatus: "occurred",
        locationEvidence: {
          chapterNumber: 2,
          quote: "苏晚已经越过他们，抽出腰间的短棍。",
          label: "第2章 · 栈桥验夜",
          status: "occurred",
        },
        goal: "押阵验灯，用闺女名字识破假搬盐人并收缴物证",
        goalStatus: "occurred",
        goalEvidence: {
          chapterNumber: 2,
          quote: "“她在榆钱巷等你。叫什么？”",
          label: "第2章 · 盘问识破",
          status: "occurred",
        },
        relations: [
          {
            targetName: "林岚",
            stance: "认可其冷静观察，收下铜牌与铜屑并替他系好外衣",
            status: "occurred",
            evidence: {
              chapterNumber: 2,
              quote: "她给他重新系好外衣，打结时避开了受伤的手。",
              label: "第2章 · 信任加深",
              status: "occurred",
            },
          },
        ],
        knownFacts: [
          {
            id: "sw-2-k1",
            kind: "known",
            status: "occurred",
            text: "倒扣印章未盖；在湿袜中挑出刻有“更三”与钟纹的停用铜牌。",
            evidence: {
              chapterNumber: 2,
              quote: "苏晚蹲下，从袜子里挑出一片窄铜牌。牌上刻着“更三”，背面压着一个小小的钟纹。",
              label: "第2章 · 缴获更三牌",
              status: "occurred",
            },
          },
        ],
        misbeliefs: [
          {
            id: "sw-2-m1",
            kind: "misbelief",
            status: "occurred",
            text: "记错铜牌停用年份（以为去年停用，被老陈纠正为前年）。",
            evidence: {
              chapterNumber: 2,
              quote: "“司里去年已经停用了这种牌。”她说。“前年。”老陈纠正。",
              label: "第2章 · 停用年份误差",
              status: "occurred",
            },
          },
        ],
        noEvidenceGaps: [
          {
            id: "sw-2-g1",
            kind: "gap",
            status: "no_evidence",
            text: "苏晚在雾务司内的上级与同僚情况：原文未提及，无证据。",
          },
        ],
      },
      3: {
        chapterNumber: 3,
        chapterStatus: "occurred",
        location: "雾港灯塔 · 钟楼桌边",
        locationStatus: "occurred",
        locationEvidence: {
          chapterNumber: 3,
          quote: "苏晚反锁了门，将那片更牌压在桌上。",
          label: "第3章 · 反锁逼问",
          status: "occurred",
        },
        goal: "摊开十七年旧册规律，拒盖准归印并带老陈明早查档作证",
        goalStatus: "occurred",
        goalEvidence: {
          chapterNumber: 3,
          quote: "“所以我今晚没盖。”",
          label: "第3章 · 明确拒印",
          status: "occurred",
        },
        relations: [
          {
            targetName: "老陈",
            stance: "要求其明天一同查档作证，不再纵容私下隐瞒",
            status: "occurred",
            evidence: {
              chapterNumber: 3,
              quote: "“明天查档，得有人能作证。老陈，你跟我走。”",
              label: "第3章 · 要求作证",
              status: "occurred",
            },
          },
        ],
        knownFacts: [
          {
            id: "sw-3-k1",
            kind: "known",
            status: "occurred",
            text: "查过十七年旧册：每逢雾钟响就有一人“准归”，活着写名盖印，次日只剩一只鞋。",
            evidence: {
              chapterNumber: 3,
              quote: "我查过十七年的旧册，每逢雾钟响，就有一个人准归。活着的名字写上去，第二天家里便只剩一只鞋。",
              label: "第3章 · 十七年规律",
              status: "occurred",
            },
          },
        ],
        misbeliefs: [],
        noEvidenceGaps: [
          {
            id: "sw-3-g1",
            kind: "gap",
            status: "no_evidence",
            text: "帕角未烧完的钟纹究竟涉及苏晚哪位家人：她以“先管活着的”回避，当前无实证（规划留到下一卷）。",
          },
        ],
      },
      4: {
        chapterNumber: 4,
        chapterStatus: "planned",
        location: "雾港灯塔（规划）",
        locationStatus: "planned",
        locationEvidence: {
          chapterNumber: 4,
          quote: "苏晚必须在保住职务与留下证据之间选择。",
          label: "第4章规划 · 核心冲突",
          status: "planned",
        },
        goal: "保全原册、拒绝向收册人补盖准归印",
        goalStatus: "planned",
        goalEvidence: {
          chapterNumber: 4,
          quote: "黎明开门：苏晚保全原册、拒绝补印，回收准归印伏笔",
          label: "第4章规划 · 场景3",
          status: "planned",
        },
        relations: [],
        knownFacts: [],
        misbeliefs: [],
        noEvidenceGaps: [
          {
            id: "sw-4-g1",
            kind: "gap",
            status: "no_evidence",
            text: "苏晚家事刻意留待下一卷，第4章规划明确要求“不要一口气揭完”。",
          },
        ],
      },
    },
  },
];

// ── B3：大纲与伏笔数据 ──

export interface CausalNode {
  id: string;
  chapterNumber: number;
  title: string;
  summary: string;
  track: "main" | "sub_chen" | "long_su";
  status: FactStatus;
  causes: string[];
  evidence?: EvidenceRef;
}

export interface ForeshadowItem {
  id: string;
  title: string;
  plantedChapter: number;
  payoffTarget: string;
  status: "occurred_payoff" | "planted_planned" | "planted_unresolved" | "continuity_bug";
  factStatus: FactStatus;
  plantedNote: string;
  currentProgress: string;
  plantedEvidence: EvidenceRef;
  progressEvidence?: EvidenceRef;
}

export const CAUSAL_NODES: readonly CausalNode[] = [
  {
    id: "n-ch1-knock",
    chapterNumber: 1,
    title: "旧钟两短一长敲击 + 钟底新铜屑",
    summary: "停摆十七年的旧钟内响起人声般的敲击，林岚刮下新铜屑并藏入衣袋。",
    track: "main",
    status: "occurred",
    causes: ["n-ch2-copper"],
    evidence: {
      chapterNumber: 1,
      quote: "那三下却很清楚，两短一长，和铺子里欠账的人敲后门一样。",
      label: "第1章 · 钟内敲击",
      status: "occurred",
    },
  },
  {
    id: "n-ch1-name",
    chapterNumber: 1,
    title: "雾钟响起，遇难栏浮出“林岚”",
    summary: "左脚鞋事件后旧钟走格敲响，遇难栏墨团褪色浮出林岚名字，林岚压住纸页“先别盖章”。",
    track: "main",
    status: "occurred",
    causes: ["n-ch3-seal", "n-ch4-confront"],
    evidence: {
      chapterNumber: 1,
      quote: "“先别盖章。”他说，“我还在这儿。”",
      label: "第1章 · 拒盖起点",
      status: "occurred",
    },
  },
  {
    id: "n-ch1-scar",
    chapterNumber: 1,
    title: "苏晚帕角焦痕与撕走旧页",
    summary: "苏晚撕走昨日名册塞入袖口，替林岚包扎时露出帕角焦痕。",
    track: "long_su",
    status: "occurred",
    causes: ["n-ch3-handkerchief"],
    evidence: {
      chapterNumber: 1,
      quote: "苏晚先松开林岚的肩，拿帕子裹住他的手。帕子角上有一点焦痕。",
      label: "第1章 · 帕角焦痕",
      status: "occurred",
    },
  },
  {
    id: "n-ch2-copper",
    chapterNumber: 2,
    title: "栈桥遮光破局 + 缴获“更三”铜牌",
    summary: "林岚以外衣遮灯逼退灯影，从湿袜挑出“更三”铜牌，划痕与钟底铜屑同材质。",
    track: "main",
    status: "occurred",
    causes: ["n-ch3-watch"],
    evidence: {
      chapterNumber: 2,
      quote: "牌上刻着“更三”，背面压着一个小小的钟纹。",
      label: "第2章 · 更三铜牌",
      status: "occurred",
    },
  },
  {
    id: "n-ch2-whistle",
    chapterNumber: 2,
    title: "水底两短一长哨声与“别答应”",
    summary: "水底吹响与钟内敲击同节奏的哨声，老陈失口吐露水底在提条件。",
    track: "sub_chen",
    status: "occurred",
    causes: ["n-ch3-watch"],
    evidence: {
      chapterNumber: 2,
      quote: "海里忽然响了一声哨。两短，一长。",
      label: "第2章 · 水底哨声",
      status: "occurred",
    },
  },
  {
    id: "n-ch3-seal",
    chapterNumber: 3,
    title: "苏晚揭示“准归”印并明确拒盖",
    summary: "昨日搬盐人名册盖有“准归”圆印，苏晚查明十七年规律，确认今晚未盖印。",
    track: "main",
    status: "occurred",
    causes: ["n-ch4-confront"],
    evidence: {
      chapterNumber: 3,
      quote: "“所以我今晚没盖。”",
      label: "第3章 · 拒盖准归印",
      status: "occurred",
    },
  },
  {
    id: "n-ch3-watch",
    chapterNumber: 3,
    title: "旧怀表乳牙黑线 + 名册改写“陈长生”",
    summary: "老陈承认十七年前松手交出徒弟；林岚拆表见乳牙连黑线直通雾钟，名册改写为老陈真名。",
    track: "sub_chen",
    status: "occurred",
    causes: ["n-ch4-window"],
    evidence: {
      chapterNumber: 3,
      quote: "那是一颗孩子的乳牙，牙根上拴着几乎看不见的黑线。",
      label: "第3章 · 乳牙黑线",
      status: "occurred",
    },
  },
  {
    id: "n-ch3-handkerchief",
    chapterNumber: 3,
    title: "帕角焦痕显露为未烧完的钟纹",
    summary: "苏晚用帕子包铜印时显出钟纹，但拒绝透露家事（规划留待下一卷）。",
    track: "long_su",
    status: "occurred",
    causes: [],
    evidence: {
      chapterNumber: 3,
      quote: "这回林岚看见了，帕子角上的焦痕，是个没烧完的钟纹。",
      label: "第3章 · 钟纹显露",
      status: "occurred",
    },
  },
  {
    id: "n-ch4-confront",
    chapterNumber: 4,
    title: "钟楼对质：收册人要求补盖准归印（规划）",
    summary: "林岚提出无印名字不构成准归；苏晚在职务与证据之间抉择并拒绝补印。",
    track: "main",
    status: "planned",
    causes: ["n-ch4-window"],
    evidence: {
      chapterNumber: 4,
      quote: "钟楼对质：收册人要求盖印，林岚提出无印名字不构成准归。",
      label: "第4章规划 · 对质",
      status: "planned",
    },
  },
  {
    id: "n-ch4-window",
    chapterNumber: 4,
    title: "窗前验债：拒绝转嫁人命，救下孩子（规划）",
    summary: "老陈承认松手，林岚以铜哨引导窗外孩子辨认自己的灯；乳牙黑线不可草率剪断。",
    track: "sub_chen",
    status: "planned",
    causes: [],
    evidence: {
      chapterNumber: 4,
      quote: "窗前验债：老陈承认松手，林岚以铜哨引导孩子辨认自己的灯，不再替他作决定。",
      label: "第4章规划 · 验债",
      status: "planned",
    },
  },
];

export const FORESHADOW_ITEMS: readonly ForeshadowItem[] = [
  {
    id: "fs-seal",
    title: "未盖下的准归印",
    plantedChapter: 1,
    payoffTarget: "第4章（规划回收）",
    status: "planted_planned",
    factStatus: "planned",
    plantedNote: "第1章林岚压住名册要求“先别盖章”，第3章苏晚揭示“准归”圆印并确认今晚未盖。",
    currentProgress: "已发生至拒盖；计划在第4章验证“写名不生效、盖印才转债”。",
    plantedEvidence: {
      chapterNumber: 1,
      quote: "“先别盖章。”他说，“我还在这儿。”",
      label: "第1章 · 埋设",
      status: "occurred",
    },
    progressEvidence: {
      chapterNumber: 3,
      quote: "“所以我今晚没盖。”",
      label: "第3章 · 推进",
      status: "occurred",
    },
  },
  {
    id: "fs-rhythm",
    title: "“两短一长”信号呼应",
    plantedChapter: 1,
    payoffTarget: "第2章已呼应 / 第4章铜哨引导（规划）",
    status: "occurred_payoff",
    factStatus: "occurred",
    plantedNote: "第1章旧钟壳内敲响“两短一长”，第2章栈桥下海面响起同节奏哨声。",
    currentProgress: "已完成跨章声学呼应，确立水底与旧钟的同一来源。",
    plantedEvidence: {
      chapterNumber: 1,
      quote: "那三下却很清楚，两短一长，和铺子里欠账的人敲后门一样。",
      label: "第1章 · 钟内敲击",
      status: "occurred",
    },
    progressEvidence: {
      chapterNumber: 2,
      quote: "海里忽然响了一声哨。两短，一长。",
      label: "第2章 · 水底哨声",
      status: "occurred",
    },
  },
  {
    id: "fs-handkerchief",
    title: "苏晚帕角的钟纹焦痕",
    plantedChapter: 1,
    payoffTarget: "第6–8章（下一卷 · 当前无实证）",
    status: "planted_unresolved",
    factStatus: "no_evidence",
    plantedNote: "第1章包扎时出现焦痕，第3章显露为未烧完的钟纹，暗示苏晚私人旧事。",
    currentProgress: "尚未回收，且明确禁止在第4章提前揭晓；目前无亲属身份实证。",
    plantedEvidence: {
      chapterNumber: 1,
      quote: "帕子角上有一点焦痕。",
      label: "第1章 · 初现焦痕",
      status: "occurred",
    },
    progressEvidence: {
      chapterNumber: 3,
      quote: "这回林岚看见了，帕子角上的焦痕，是个没烧完的钟纹。",
      label: "第3章 · 显露钟纹",
      status: "occurred",
    },
  },
  {
    id: "fs-wrist-bug",
    title: "连续性锚点：铜哨左腕 / 右腕偏移",
    plantedChapter: 1,
    payoffTarget: "待修订统一（第3章存在误差）",
    status: "continuity_bug",
    factStatus: "occurred",
    plantedNote: "第1章明确“挂左腕。右手留着拿灯”，第2章复核“低头摸住左腕”。",
    currentProgress: "第3章误写为“铜哨在右腕上晃出一道暗光”，属于样书内置连续性检错题。",
    plantedEvidence: {
      chapterNumber: 1,
      quote: "挂左腕。右手留着拿灯。",
      label: "第1章 · 左腕锚点",
      status: "occurred",
    },
    progressEvidence: {
      chapterNumber: 3,
      quote: "铜哨在右腕上晃出一道暗光。",
      label: "第3章 · 右腕误差",
      status: "occurred",
    },
  },
];

// ── B4：拆书与练笔数据 ──

export interface DeconstructTechnique {
  id: string;
  chapterNumber: number;
  title: string;
  category: "物证破局" | "对话留白" | "声学伏笔" | "连续性锚点";
  quote: string;
  analysis: string;
  transferRule: string;
}

export const DECONSTRUCT_TECHNIQUES: readonly DeconstructTechnique[] = [
  {
    id: "tech-1",
    chapterNumber: 1,
    title: "具体声响替代心理说明",
    category: "声学伏笔",
    quote: "那三下却很清楚，两短一长，和铺子里欠账的人敲后门一样。",
    analysis: "不写“林岚感到一阵诡异的恐惧”，而用“两短一长”和“欠账敲后门”的市井经验锚定听觉，同时为第2章水底哨声埋下可核验的节奏。",
    transferRule: "练笔时用可测量的声响、温度或触感代替抽象情绪词。",
  },
  {
    id: "tech-2",
    chapterNumber: 1,
    title: "短句动作代替立场宣言",
    category: "对话留白",
    quote: "“先别盖章。”他说，“我还在这儿。”",
    analysis: "章末不总结主题，直接落在“压住纸页”的物理动作与一句短对话上，把生死博弈压缩进一枚印章。",
    transferRule: "章末或段末尽量落在具体物件或未完动作上，不替读者总结道理。",
  },
  {
    id: "tech-3",
    chapterNumber: 2,
    title: "职业手艺驱动破局（让怪异服从物证）",
    category: "物证破局",
    quote: "林岚解下外衣，罩住灯背，留一条窄口对准桥栏。影子收窄，贴着栏杆往海里滑。",
    analysis: "利用主角修钟学徒“验走时、移开磁石”的职业直觉，推导出影子根源在灯底，用外衣遮光破局，拒绝临时发明万能法术。",
    transferRule: "破局手段必须来自前文已出场的物件或人物本职手艺。",
  },
  {
    id: "tech-4",
    chapterNumber: 3,
    title: "身体与物件连续性锚点",
    category: "连续性锚点",
    quote: "林岚以为他要拿刀，往后让了一步，铜哨在右腕上晃出一道暗光。",
    analysis: "前两章铜哨始终在左腕（右手留着拿灯且第1章右手虎口受伤），此处误写为右腕。拆书时应把这类高频道具标记为连续性锚点。",
    transferRule: "续写或改写时，必须核对道具所在位置与角色伤势（右手虎口裂开、铜哨在左腕、怀表在林岚衣袋）。",
  },
];

export interface PracticePrompt {
  id: string;
  title: string;
  chapterRef: number;
  constraintSummary: string;
  starterDraft: string;
}

export const PRACTICE_PROMPTS: readonly PracticePrompt[] = [
  {
    id: "prac-ch4-confront",
    title: "练笔 A｜第4章场景1：钟楼对质（无印不生效）",
    chapterRef: 4,
    constraintSummary:
      "跟随林岚感官；用已出现的物证（更三铜牌 / 无印名册 / 怀表）反驳收册人；铜哨需在左腕；不可剪断乳牙黑线；避免直白说教。",
    starterDraft:
      "收册人把铜印往桌沿一磕，墨盒震开一条缝。林岚左手按住名册边角，左腕上的铜哨抵着木面，发出一声轻响。\n\n“字写上去了，印没落。”林岚把那片刻着“更三”的铜牌推到灯下，“十七年前的旧账，你拿什么证明今晚该换人？”",
  },
  {
    id: "prac-ch3-fix",
    title: "练笔 B｜第3章局部精修：修正铜哨左右腕并强化压迫感",
    chapterRef: 3,
    constraintSummary:
      "保留老陈摸出怀表的悬念，将“右腕”修正为“左腕”，并与林岚右手虎口伤势保持一致。",
    starterDraft:
      "老陈终于起身，手伸进胸前的袋子。林岚右手虎口还在抽痛，下意识往后让了一步，左腕上的铜哨擦过门框，晃出一道暗光。",
  },
];
