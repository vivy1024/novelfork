---
id: nf-world-map
name: 世界地图与换图
description: 作者要搭分层世界地图、规划跨尺度地点与叠层、请 AI 绘制底图、管理剧情舞台卡或评估是否需要换地图时使用。先读分层地图树现状，再按尺度绑定图种、直接落盘快照，并标明可随时撤销。
kind: workflow
mode: manual
version: 1.0.0
tags:
  - 世界地图
  - 空间设定
  - 换地图
  - 舞台卡
---

# 世界地图与换图

## 一、核心原则

1. **先读后写**：动任何地图或地点前，先用 `jingwei_read`（`scope="spatial"`, `spatialAction="tree"` 或 `"overview"`）摸清当前地图树、已有图种、已落位地点与待放置托盘，不盲建重复图层或重复地点。
2. **尺度绑定图种**：每张图在创建时由空间尺度（`scaleTier`）绑定固定图种（`kind`），创建后不来回切模式：
   - 银河 / 星系（`galaxy` / `star-system`）→ 3D 星图（`star-map-3d`）
   - 星球（`planet`）→ 3D 星球（`planet-3d`）
   - 大陆 / 区域（`continent` / `region`）→ 图片地图（`picture-2d`）或地形图（`terrain-2d`）
   - 城镇 / 建筑地点（`city` / `site`）→ 手绘平面图（`sketch-2d`）或图片地图（`picture-2d`）
   - 同一地点的叠层（地表、地下、秘境、洞天、口袋空间等）→ `sketch-2d` 或 `picture-2d`，通过 `stack` 区分层次；从父图进入下级地域是「钻入」（`parentMapId` + `representsLocationId`），不要把钻入和叠层混为一谈。
3. **不乱编坐标**：判断不清位置的新地点先不写死坐标，让它留在待放置托盘里；能明确相对位置或经纬度时再用 `jingwei_write`（`action="map"`, `mapAction="place_location"`）落位。
4. **直接生效、留快照、可撤销**：建图（`create_map` / `wrap_root_map`）、落位（`place_location`）、路线与航程（`upsert_route` / `upsert_voyage`）、舞台卡（`upsert_stage`）、保存底图版本（`save_map_version`）和图层重建（`rebuild_layer`）直接执行并自动落盘历史快照；写入后用一句话告知改动摘要及已保留撤销快照。如果建错了图种，走 `rebuild_layer` 把旧图迁进归档回收站，而非删掉重来。
5. **尊重否决记忆**：作者撤销或否决过的建图判断、换地图候选，不再反复提出。

## 二、底图绘制流程

为某张图准备或更新 AI 底图时，按以下顺序走：

1. **查层级与地名**：调用 `jingwei_read`（`scope="spatial"`, `spatialAction="read_scope"`, 传目标 `scopeLocationId` 或 `mapId`），确认当前图种、已有版本、已落位地点和托盘下级地点。
2. **理清纳入清单与画风**：确定要画进图的授权地点 ID 白名单与贴合题材的画风说明（写实地域、水墨山河、手绘舆图等画风只写在本次版本提示词里，不改变图种）。
3. **签发制图方案令牌**：调用 `jingwei_write`（`action="map"`, `mapAction="propose_cartography_plan"`），明确白名单地名「逐字准确、各出现一次、不新增未授权地名」。
4. **生成图片资产**：携带签发出的 `planToken` 调用 `media_manage`（`action="generate"`）出图；若为星球贴图，提示词明确要求等距圆柱 2:1 展开。
5. **落盘新版本**：拿到就绪的 `assetId` 后，调用 `jingwei_write`（`action="map"`, `mapAction="save_map_version"`）直接保存并启用该版本。
6. **诚实汇报核验清单**：保存后随版本自动生成状态为 `uncertain` 的地名核验表；严禁声称「已看图确认地名无误」，应客观说明本次纳入的预期地名数量，方便作者在地图版本抽屉中逐项勾选核验。
7. **迭代改图**：需要调整构图或画风时，保留旧版本，直接再走一轮存为新版本，不覆盖历史记录。

## 三、剧情舞台卡与换地图评估

长篇推进到新卷或境界/势力圈跨档时，按「换图升级 + 莲花图」思路整理舞台：

1. **拆书找候选**：先用 `book_import`（`action="dissect"`, `targets=["stages"]`）或读取卷纲 `outline_volume`，识别主角位置子树切换、新地点集中出现、大境界跨档、势力圈更替和卷边界等换图信号；拿不准是否独立成图时宁可列出候选，不强行合并不同地图的剧情。
2. **建构舞台卡**：用 `jingwei_write`（`action="map"`, `mapAction="upsert_stage"`）维护每个舞台的起止章节、关联地图、主角境界、战力上下限、主要势力、核心修炼资源、升级路径、阶段对手与配套收获。只写舞台核心字段，不把整段卷纲正文复制到地图里。
3. **莲花图与回原图钩子**：若主线在核心主城与多个外围副本之间往返，将核心舞台标为 `hub`、分支舞台标为 `petal` 并指回 `hubStageId`。换新地图时，主动检查是否留有回到旧地图的因果理由（`returnHook`），避免一换图就把旧配角与前期情感线全数清零。
4. **在顶层上方补一层**：前期先从当前故事所在的区域或星球起步；后续推进到更高尺度（例如从地球跨向太阳系或星域）时，使用 `jingwei_write`（`action="map"`, `mapAction="wrap_root_map"`）在原根图上方补一层，原图与坐标保持无损。

## 四、空间体检与航程约束

- 写前或改稿核对路程时，用 `jingwei_read`（`scope="spatial"`, `spatialAction="path"` 或 `"audit"`）查可达性、耗时与跨章空间矛盾。
- 涉及跨星球或星际移动时，登记航线（`terrain="route-space"` 或 `"jump"`，跃迁须写显式耗时）与航程（`upsert_voyage`）；未设置飞船航速且未登记耗时时不做凭空推测，只客观提示缺失参数。
