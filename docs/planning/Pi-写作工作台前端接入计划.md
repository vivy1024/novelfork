**版本**: v0.1.1
**创建日期**: 2026-12-13
**更新日期**: 2026-12-13
**状态**: planned
**文档类型**: planning

# Pi 前端任务单｜世界地图、人物记忆、大纲伏笔

**给 Pi：请执行本文件中的前端工作，交付代码、测试和浏览器证据，不要只返回另一份计划。** 先完整阅读仓库根 [CLAUDE.md](../../CLAUDE.md) 和 [DESIGN.md](../../DESIGN.md) 中适用的设计规范，再检查 `git status --short`、目标文件的差异及未跟踪文件。以当前磁盘为准，不要从 HEAD 整体覆盖文件。每阶段做完再进下一阶段；卡在数据契约时先做能独立完成的部分。

## 一、目标与边界

作者写到一座断桥，从正文打开人物卡，查看此人在当前章知道什么，定位到桥，核实相关伏笔，再从证据回到正文。**全程同一本书、同一个工作台，右侧 AI 会话不重建，未保存正文不丢。** 断桥只是验收示例，不是要写进产品的数据。

- Pi 独占前端改动：`packages/novel-plugin/src/pages/writing-workbench/` 内相关组件、展示适配与就近测试。需要改 Studio 宿主时仅改与本任务直接相关的前端入口或测试，先列出文件。不要另做独立站、第二个工作台或复制一套导航。
- 另一端负责领域数据、路由、权限、投影算法、后端契约与集成回归。Pi 不改 `engine/`、`handlers/`、`routes/`、`core`、Bridge、Product Runtime、Runtime 物化树、数据库、生成文件、依赖或锁文件。现有客户端和共享类型先只读；需要改契约时交接，勿让两端同时编辑同一文件。
- 本轮范围 B1–B3。B4 拆书练笔、B5 文学审读只保留现状；不新增入口、不恢复机械评分、不重做稿纸排版。不要改实验室来冒充正式接入。未经要求不提交、不推送、不复原任何已有修改。

## 二、先看现有实现

下表路径相对 `packages/novel-plugin/src/pages/writing-workbench/`。正式组件已经存在，先复用真实链路，再移植交互。实验室仅供参考，不能让正式包依赖样书、沙盒 fetch、实验 CSS 或实验 URL。

| 任务 | 正式落点 | 对照原型 |
|---|---|---|
| 中栏与返回 | `ide/IdeWorkbench.tsx` 的 `center-overlay-body`、`handleJumpToChapter`、`handleOpenMapEntry`、`handleOpenWorldMap` | 原型的证据跳转，不搬实验顶栏 |
| B1 世界地图 | `world-studio/WorldMapStudio.tsx` → `WorldAtlasShell.tsx`、`useWorldAtlasController.ts`、`WorldAtlasInspector.tsx`、`atlas-layout.ts`、`ChapterScrubber.tsx` | `world-studio/Shanghai2077AtlasLab.tsx`、`Shanghai2077LabPanels.tsx` |
| B2 角色与设定 | `LoreCompanion.tsx`、`JingweiEntryEditor.tsx`、`character-kernel-client.ts`、`useNarrativeStructure` | 仓库根下 `packages/studio/src/story-lab/CharacterMemoryLab.tsx`、`EvidenceDrawer.tsx` |
| B3 大纲与伏笔 | `StoryProgressionCanvas.tsx`、`ForeshadowCenterPanel.tsx`、已有卷纲视图 | 仓库根下 `packages/studio/src/story-lab/OutlineForeshadowLab.tsx` |

## 三、按顺序实施

### P0｜先打通一条实际导航链路

1. 保留中栏 `world-map`、`lore`、`outline-fullscreen` 三个既有目标和稿纸保活机制。「创作实验室」是设计来源，不再增加一个含相同功能的总入口。既有侧栏快捷入口指向同一份详情。
2. 优先复用 `focusEntryId`、`openCardRequest`、`initialView`、`onOpenEntry`、`onOpenChapter`。按需把原句参数透传到 `handleJumpToChapter(chapterNumber, quote)`，旧调用仍可只传章号。重复打开同一条目用既有 `seq` 机制。不要把人物 ID 当经纬条目 ID，或用同名字符串猜地点。
3. 区分「回到稿纸」和「查看原文」：前者回到原选区与滚动位置，后者有明确目标才跳章、高亮。只有章号就只跳章；原句已改或有歧义，提示未能精确定位，不乱选第一处。跨章沿用已有脏稿保护，保存失败留在原处。
4. 仅保存必要的界面上下文（来源、选择、章号、视角、布局、视口）；书切换清空旧上下文并丢弃迟到请求。不得缓存一份可编辑事实库。先用真实条目验证「正文 → 卡片 → 返回原稿」并补回归测试。

### P1｜一张地图，两个工作方式

- 在正式地图工具条放「沉浸浏览 / 证据对照」切换，不展示甲乙、样书、面积调试或演示预设。与作者/读者/角色视角、编辑/回放/试演分开。默认沉浸，记住每本书的布局偏好，沿用原有分栏宽度机制。
- **沉浸浏览**：地图铺满可用中栏，目录、时间轴收成轻量控件。选中地点或路线才浮出相关详情，关闭归还焦点。浮层不能压住地球工具、缩放、来源署名及返回操作。
- **证据对照**：空间足够时右侧常驻可拖宽栏，地图实际让出宽度；切回此模式默认重新展开。复用检查器，编辑时仍能访问属性、保存、撤销及版本，不叠第二条侧栏。空间不足按容器宽度用抽屉，保留明显的「第 N 章 · 证据」入口。不可用全屏宽度假定中栏很宽。
- 复用同一个控制器和尽可能稳定的画布节点；切换只改变布局，不丢地图层级、缩放中心、当前选择、章号、视角或未保存地图。保留中文地名默认值和语言选择，作品地点不随底图翻译。回放、试演、离线地球遵守正式壳已有可用条件。
- 证据跟随选中对象，不固定显示某座桥。作者视角仅在确有授权数据时对照「客观事实 / 读者已知 / 角色认知」并显示出处。读者、角色只显示各自本章投影，加载中、无权限、失败均不能短暂显示全书资料。缺少比较数据就展示可用证据，不用前端推算谁误信了什么。

### P2｜人物记忆接入现有角色卡

- 保留分类、检索、改名、编辑和保存。详情以「当前设定、经历与证据、知情范围」分区，先展示可读摘要，再展开来源。区分经纬设定、记忆事件和角色主观看法。关系、最近出场、地点、证据按真实返回值呈现。
- `LoreCompanion` 当前读取整书事实与角色内核，这不等于历史投影。按章回看必须使用已有受限投影；没有就隐藏回看入口、列出缺口，不能把现在的结果标成过去。加载失败与确实没有记录分开展示。
- 从卡片定位地图只使用已有明确绑定；无绑定不给误导按钮。来源能回到原章，重复点击可重新定位。受限视角跳转不能借作者详情绕开可见性；目标不支持同等限制时不开放该跳转。

### P3｜大纲与伏笔联动

- 保留「大纲总览 / 伏笔中心」两页及 `normalizeStoryProgressionView` 的旧深链兼容。总览按卷、章逐级展开，当前章醒目；缩放时保留选择。无大纲、空卷、长篇多卷都能使用，不把实验室固定章节数搬进来。
- 伏笔中心沿用现有阶段与筛选，选中后对照埋设、推进、回收及可用原文。经纬 `outline`、`foreshadowing` 为权威源，记忆仅供佐证；不在前端另算逾期阈值，不让 AI 建议自动改变回收状态。
- 有真实绑定才显示相关人物、地点和回看原文。复用 P0 导航与 P1 证据展示，不另起状态库。AI 操作只走现有 `onSendToNarrator`，由用户显式触发，只带允许显示的必要上下文。

## 四、正式后端契约（Pi 接入必读）

以下均为 `GET /api/books/:bookId/` 下的相对路径。使用工作台现有认证请求，路径段单独编码，查询用 `URLSearchParams`。区分本书地图 ID、叙事实体 ID 和经纬条目 ID，不互相拼接。下列视角是作者工作台内的内容裁剪，不是替代书籍访问权限的身份凭证。请求键至少含书、目标、章号、视角、角色、分页；切换立即清空旧结果，拒绝迟到响应。失败不回退作者接口。

### B1：地点或路线证据

- `world-map/evidence?locationId=…&observer=author&asOfChapter=4`。路线改传 `routeId=…`（地图 edge.id），两者严格二选一。`observer` 必传 `author`、`reader` 或 `character`；角色另传 `pov=角色实体ID`（优先用 ID）。后两者必须传正整数 `asOfChapter`，作者不传表示全书。无效组合 400；不存在或当前视角不可见同为 404。
- 返回 `{ok,target,observer,asOfChapter,current,records,nextOffset}`。`current` 是此对象各观察者当前有效的认知，不代表全部客观事实；没有记录就显示未知。`records` 为最近在前的证据，每页最多 50 项，`nextOffset` 非 null 时用 `offset` 续取，翻页只追加 records。`kind=belief` 的 `observer` 为 `objective`、`reader` 或 `{characterId}`；`claim` 为 `{routeId,passable}` 或 `{locationId,state}`。用 `summary` 和 `chapterNumber` 展示，作者可按 `eventId` 关联当前记录与历史。其他 `kind=event|fact|pin` 是地点记忆，不是角色已知的信息。
- 作者另有 `locationLinks:[{locationId,entryId}]`（地点本身或路线端点）、`characterEntryIds:string[]`（地点已绑定的到访人物，不是当前在场断言）；全书作者另有 `foreshadowEntryIds:string[]`（明确关联这些地点的伏笔）。读者和角色只有本视角裁剪后的认知及可选 `disclosure`，不能从全书投影补详情或原句。正式实现见 [world-evidence.ts](../../packages/novel-plugin/src/engine/world-map/world-evidence.ts)。

### B2：人物知情

- `narrative-memory/knowledge?perspective=pov&entryId=…&chapter=4`；也可用 `entityId` 代替 `entryId`。角色必须提供正整章号和唯一 ID。`status=ok` 时 `knows[]` 使用 `subject/predicate/object/category`，`chapter` 是获知章，不一定是来源章。`status=empty` 读 `explanation`，不区分未知角色和无可见事实。角色没有原文权限，不能用来源章另取全文展示。
- 作者使用 `perspective=author`，保留原 `state/knows/unaware`，作者不传章号表示至今。`unaware` 是写作提醒，不是角色亲自说过的话。作者定位用 `sourceChapter`，不要把 `evidence` 当作 `quote`。见 [knowledge.ts](../../packages/novel-plugin/src/routes/knowledge.ts)。

### B3：伏笔证据

- `narrative-structure/foreshadowing/:entryId/evidence?chapter=4`，仅作者，`entryId` 取 `foreshadows[].entryId`，不是 `debt:…`；不传 `chapter` 查全书。返回 `evidence[]`（`chapterNumber`、`source=jingwei|event`、`stage=planted|progressed|triggered|resolved|reference`）和 `relatedEntries[]`（`entryId`、`category=characters|locations`、可选 `title`）。`reference` 仅表示出处；不要根据列表覆盖伏笔状态。按章只返回有时间依据的关联，不回填无日期标题。见 [foreshadow-evidence.ts](../../packages/novel-plugin/src/engine/narrative-taxonomy/foreshadow-evidence.ts)。

**原文跳转约定**：只在作者视角且 `chapterAvailable === true` 时开放。B1/B3 用 `chapterNumber`，B2 用 `sourceChapter`。有 `quote` 才精确高亮；没有只打开对应章。即使后端已核验，打开时若正文已改仍要重新校验。`chapterAvailable` 缺省或为 false 时仅展示来源，不发起跳转。

缺口按以下格式直接回报给用户转交另一端：`模块｜触发操作｜已核实的客户端/类型及已有字段｜缺少的最小字段和 ID 语义｜章号/视角/权限约束｜缺失时的 UI｜待验证用例`。不要造 URL、伪造成功、吞错当空数据或把演示数据放入正式页面。允许测试夹具，不允许生产回退到夹具。缺接口不阻塞其余可做部分，未接通项单列。

### 后端验证与前端待验

- 后端定向回归：小说插件 12 个测试文件共 156 项通过；产品网关 15 项通过。两包类型检查通过。覆盖按章与视角裁剪、跨书和跨账号拒绝、改稿失效、分页结论一致、普通提及不算回收、唯一引句与缺章降级。用例见 [地图](../../packages/novel-plugin/src/routes/world-map.test.ts)、[人物](../../packages/novel-plugin/src/routes/knowledge.test.ts)、[伏笔](../../packages/novel-plugin/src/routes/narrative-structure.test.ts)、[网关](../../packages/novelfork-product-runtime/src/routes/product-gateway.test.ts)。
- Pi 联调重点：事实第 2 章发生、第 4 章才得知；第 3 章角色不可见，作者仍有 `unaware` 提醒，第 4 章转入 `knows`，作者原文回到第 2 章。先打开作者证据，再切角色或另一本书，确认旧引句和跳转按钮立即消失。以上后端测试不替代已登录 Studio 的浏览器验收。

## 五、交付与验收

- 沿用五套书房主题和语义令牌，检查明暗两态、键盘焦点、Esc 逐层关闭、减少动效。高频控件热区至少 32px。不新增主题分支，不改生成 CSS。地图按需加载，切换布局不得重复注册监听或让编辑器重建。
- 测试：补齐或扩展现有同名测试，至少覆盖布局切换不丢选择、窄屏证据抽屉、无投影不泄露、切书旧响应不回填、同目标重复定位、脏稿往返、原句失效和旧深链。运行下列命令并报告实际结果；新增测试也要单独跑。全仓 `verify:changed`、生产构建及 Runtime 故障归另一端，不并发重复跑。

```bash
export NOVELFORK_NO_BROWSER=1 NODE_OPTIONS=--max-old-space-size=8192
pnpm --dir packages/novel-plugin exec vitest run WorldMapStudio.test.tsx OfflineEarthView.test.tsx LoreCompanion.test.tsx StoryProgressionCanvas.test.tsx IdeWorkbench.test.tsx
pnpm --dir packages/novel-plugin run typecheck
pnpm --dir packages/studio run typecheck
```

- 真机验证仅用隔离数据。先确认两端口未占用；占用则换一对空闲端口。下面两条在**两个 Git Bash 终端**分别从仓库根执行；不要接入日常实例。用已认证的隔离 Studio 打开正式书籍工作台，使用临时书的真实保存与回读链路，不用实验页截图替代。无账号权限就回报，不在文档、日志中写凭据。结束仅关闭自己启动的实例、清理自己的临时目录。

```bash
NOVELFORK_NO_BROWSER=1 bun scripts/start-isolated-verify.ts --port=43279
NOVELFORK_NO_BROWSER=1 NOVELFORK_RUNTIME_PORT=43279 pnpm --dir packages/studio exec vite --host 127.0.0.1 --port 5294 --strictPort
```

| 验收操作 | 通过标准 |
|---|---|
| 在稿纸输入未保存文字，依次打开人物、地图、伏笔并返回 | 同章文字、选区、滚动和右侧会话保留；显式跳章除外 |
| 同一地点连续切换两种布局，拖宽证据栏再刷新 | 浮层与分栏区别清晰，切换不重置视口，偏好按书恢复 |
| 前后章切换，作者切读者或角色，模拟慢请求及无权限 | 旧内容立即隐藏，不暴露未来事实，不展示无权原句 |
| 两本书有同名人物，分别打开卡片、地图、伏笔 | 不串书，不猜关联；无证据、无绑定、失效引用均有可理解的退路 |
| 1440、1280、1024、390px，另拖动工作台两侧分栏 | 以中栏可用宽度响应，工具可达，无横向溢出，窄屏抽屉可关闭 |

**交付回报**：按 P0–P3 列出完成和未完成、改动文件、真实数据来源、测试命令及结果、隔离浏览器截图路径（至少同地点两种布局、人物、伏笔和窄屏）、待另一端接手的契约缺口。区分「代码完成」「实测通过」「被接口阻塞」。不声称未经实测的功能已接通。
