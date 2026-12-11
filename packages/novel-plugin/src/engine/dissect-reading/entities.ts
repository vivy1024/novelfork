/**
 * 拆书库专名实体扫描（轻量启发式）：供 safe_reference 脱敏使用。
 * 不追求经纬级准确率——脱敏宁可多替换不可漏替换，误伤普通词的成本远低于漏掉主角名。
 */

import type { DissectChapterText } from "./store.js";
import type { SafeReferenceEntity } from "./safeReference.js";

const STOP_WORDS = new Set([
  "心中", "于是", "继续", "轻轻", "缓缓", "默默", "静静", "冷冷", "淡淡", "暗暗", "微微", "哈哈", "呵呵",
  "忽然", "突然", "顿时", "立刻", "连忙", "片刻", "半晌", "良久", "两人", "三人", "众人", "弟子", "长老",
  "掌门", "少年", "少女", "青年", "女子", "男子", "前辈", "师兄", "师姐", "师父", "大人", "点头", "摇头",
]);

/** 跨章扫描专名：括号名物 + 高频人名（至少在 2 章出现才收，降低误伤）。 */
export function scanBookEntities(chapters: readonly DissectChapterText[], sampleLimit = 80): SafeReferenceEntity[] {
  const bracketed = new Map<string, number>();
  const personCounts = new Map<string, Set<number>>();

  const step = Math.max(1, Math.ceil(chapters.length / sampleLimit));
  for (let index = 0; index < chapters.length; index += step) {
    const chapter = chapters[index]!;
    for (const match of chapter.text.matchAll(/《([^》\n]{2,16})》|【([^】\n]{2,16})】|『([^』\n]{2,14})』/g)) {
      const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim();
      if (raw && !STOP_WORDS.has(raw)) bracketed.set(raw, (bracketed.get(raw) ?? 0) + 1);
    }
    for (const match of chapter.text.matchAll(/(?:^|[，。！？；：\s“”‘’（）])([\p{Script=Han}]{2,3})(?=[^”」』\n]{0,12}(?:说道|问道|喝道|笑道|冷笑|叹道|沉声道|低声道|喃喃道|拱手|转身|点了点头|摇了摇头|开口))/gmu)) {
      const name = match[1];
      if (!name || STOP_WORDS.has(name) || /^([\p{Script=Han}])\1/u.test(name)) continue;
      const set = personCounts.get(name) ?? new Set<number>();
      set.add(chapter.ordinal);
      personCounts.set(name, set);
    }
  }

  const entities: SafeReferenceEntity[] = [];
  for (const [name] of [...bracketed.entries()].sort((a, b) => b[1] - a[1]).slice(0, 60)) {
    entities.push({ name, kind: "technique" });
  }
  for (const [name, ordinals] of [...personCounts.entries()].sort((a, b) => b[1].size - a[1].size).slice(0, 40)) {
    if (ordinals.size >= 2) entities.push({ name, kind: "person" });
  }
  return entities;
}
