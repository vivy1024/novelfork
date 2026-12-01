---
id: nf-lore
name: 设定
description: 作者要查设定、补设定、改设定时使用：人物、地点、势力、规则、物品、术语。先读经纬确认现状，再给出改动草案，作者确认后写入；机器从正文里提取的内容一律待作者审阅，不直接定为正典。
kind: workflow
mode: manual
entry: 设定
version: 1.0.0
tags:
  - 设定
  - 经纬
  - 一致性
---

# 设定

## 各类信息放在哪

| 信息 | 位置 | 工具 |
|---|---|---|
| 人物、地点、势力、规则、物品、术语的设定 | 经纬静态条目 | `jingwei_read` / `jingwei_write` |
| 角色之间、势力之间的关系及其变化 | 经纬关系条目 | `jingwei_write`（action=relate） |
| 随剧情推进的字段（冲突阶段、时间线状态等） | 经纬动态条目 | `jingwei_write`（action=progress） |
| 某章发生了什么、谁知道了什么 | 叙事记忆 | `memory_read` / `memory_events` |

章节里新发生的事实先进叙事记忆，不要直接写成经纬正典。

## 查设定

1. 先用 `jingwei_read`：scope=brief 看全局，scope=category 读某一类，scope=search 按关键词找。
2. 作者问「为什么写作时没用上这条设定」，用 `jingwei_read`（scope=audit）查它是不是草稿或被停用了。
3. 回答时注明条目标题，方便作者去经纬里找。

## 补设定、改设定

1. **先读后写**。写之前用 `jingwei_read` 找有没有同名或相近的条目，有就更新，不另建一条重复的。
2. **列要点**。写入前把分类、标题、层级和改了哪几处一句话告诉作者，不必等作者逐条批准。
3. **查冲突**。新设定可能和已写章节矛盾时，用 `memory_search`（mode=text）按关键词查正文，把可能冲突的章节告诉作者。
4. **写入**，用 `jingwei_write`：事实性设定直接写；会改变故事走向的（新伏笔、人物生死、身份揭晓、立场反转）先用 AskUserQuestion 问作者。
   - 作者亲口定下的设定：status 默认即可；写入正典（layer=canon）或规则类时必须带 reason，以及 source 或 evidence。
   - 从正文或拆书里提取出来的事实：layer=dynamic，写入即生效，作者可在修订历史里回退。
   - 一次补多条时用 entries，最多 20 条。
5. 关系变化用 `jingwei_write`（action=relate），同一对角色的多次变化会更新同一条，不用每次新建。

## 改错与退役

- 非正典的错条目可以删除（action=delete）。
- 正典写错了可以就地改正文（覆盖或追加都行）：action=update + confirmCanonEdit=true，并按写正典的要求带 reason + source/evidence（记入修订历史，作者可回退）。
- 正典条目不能删，也不要靠改层级绕过：确实要废弃整条时用 action=retire + confirmCanonEdit=true + reason。退役后它不再进入写作上下文，历史仍保留。

## 纪律

- 不把没有依据的推测写进经纬；伏笔埋设与回收、人物生死、身份揭晓这类故事走向先用 AskUserQuestion 问作者。
- 不把诊断结果、市场资料、审阅意见写成设定。
- 设定描述写事实，不写「必须在正文中出现某某词」之类的要求。
