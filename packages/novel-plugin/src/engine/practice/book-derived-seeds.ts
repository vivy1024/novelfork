import { createHash } from "node:crypto";
import { open, opendir } from "node:fs/promises";
import {
  DISSECT_LIBRARY,
  DissectLibraryError,
  resolveConfinedDissectPath,
  requireDissectBook,
  type DissectBookKind,
} from "../dissect-library/dissect-library.js";
import type { PracticeSeedPrompt } from "./prompt-seeds.js";

export interface BookDerivedSeed extends PracticeSeedPrompt {
  readonly referenceBookTitle: string;
  readonly referenceBookKind: DissectBookKind;
  /** 只含报告名称、章号及结构指标，不含原句、章节标题或模型自由文本。 */
  readonly source: string;
  readonly ordinal?: number;
}

// 报告混有原文和模型摘引，不能靠替换专名脱敏。只允许匹配到的写法选择练习，绝不拼回命中片段。
const drills = {
  dialogue: [/对白推进|对话推进|潜台词|潜文本|话外音/u, "对白推进", "写两人商议一件小事，一人借问价打探消息，另一人用改价避答。让每次接话都改变谈判条件。", "300–500 字；只写一个场景；不直接说明任何一方的意图。"],
  pressure: [/冲突密集|冲突升级|步步紧逼|层层加码|压抑.{0,6}释放/u, "冲突加码", "写一次本来十拿九稳的交接。人物每解决一个麻烦，就得承担更贵的代价，最后只能放弃原计划。", "400–600 字；至少两次加码；第二次阻力必须由第一次选择造成。"],
  transition: [/叙述推进与过渡|场景过渡|转场/u, "动作转场", "写一次从人群到独处的转场。让一个动作在离开前起头，到新场景才完成，借它带出人物态度的变化。", "250–450 字；只换一次地点；不用时间跳转提示或心理总结。"],
  hook: [/疑问钩|章末悬念|断章点|章末钩子(?!候选)|突变 \/ 情绪拉扯/u, "章末留扣", "写一次如愿以偿，让最初的问题有明确答案，再用最后一个动作暴露这份答案的新麻烦。", "300–500 字；结尾不出现问句；新麻烦必须与刚刚的收获有关。"],
  gap: [/信息缺口|信息差|延迟揭示|延迟揭晓/u, "信息差", "写一个人替另一个人保守秘密，却让读者先看出他保护错了人。把证据藏在两次不一致的回应里。", "300–500 字；固定一个人物视角；真相不由旁白说明。"],
  reversal: [/反转|翻转|先抑后扬|欲扬先抑/u, "预期反转", "写一次看似帮忙的举动。先让人欠下人情，再让同一个举动成为对方不得不拒绝的理由。", "350–550 字；转折前必须出现可回看的线索；结尾不增加新人物。"],
  clue: [/伏笔|埋线|草蛇灰线|前后呼应/u, "伏笔回收", "让一件日用品第一次出现时只解决眼前的小麻烦，第二次出现时改变人物对一件旧事的判断。", "300–600 字；同一物件出现两次；不靠补叙解释其用途。"],
  tempo: [/短句|长短句|句长变化/u, "句长与节奏", "写一段限时办事的过程。先从容交代手上的步骤，再让阻碍打断动作，最后用一句较长的话卸下紧张。", "250–400 字；中段连续三个短句；不许直接写紧张或着急。"],
  opening: [/开篇钩子|开局悬念|开门见山|开篇切入点/u, "开篇设疑", "写一件每天都在重复的小事，今天只有一个环节被人刻意跳过，让读者比当事人先察觉异常。", "300–500 字；开头三句内出现异常；只给线索，不解释原因。"],
} as const;

type Drill = keyof typeof drills;

/** 只取定长窗口。千章以上的超大索引不读全量，改用报告和抽样章节。 */
async function readSample(root: string, path: string, bytes = 24 * 1024, complete = false): Promise<string> {
  const file = await open(await resolveConfinedDissectPath(root, path), "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!file) return "";
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (complete && stat.size > bytes)) return "";
    const buffer = new Uint8Array(Math.min(stat.size, bytes));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return new TextDecoder().decode(buffer.subarray(0, bytesRead));
  } finally {
    await file.close();
  }
}

async function deriveForBook(root: string, title: string, requestedKind?: DissectBookKind): Promise<BookDerivedSeed[]> {
  const { folder, meta, kind } = await requireDissectBook(root, title, requestedKind).catch((error: unknown) => {
    // 保留旧客户端的题源错误文案，不回退到其他书种或通用题库。
    if (error instanceof DissectLibraryError && error.status === 404) {
      throw new DissectLibraryError("拆书库里没有这本参考书，请刷新后重选。", 404);
    }
    if (error instanceof DissectLibraryError && error.status === 409) {
      throw new DissectLibraryError("个人库中有同名小说和知识书，无法确定题源。请指定书种后重新选题。", 409);
    }
    throw error;
  });
  const seeds = new Map<Drill, BookDerivedSeed>();
  const validOrdinal = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= meta.totalChapters;
  function add(key: Drill, report: string, ordinal?: number, metric?: number) {
    if (seeds.has(key) || (ordinal !== undefined && !validOrdinal(ordinal))) return;
    const [, technique, task, base] = drills[key];
    let evidence: string = technique;
    let constraints: string = base;
    if (metric && Number.isSafeInteger(metric) && metric > 0) {
      if (key === "dialogue" && metric <= 100) {
        evidence = `对白占比 ${metric}%`;
        constraints += `对白篇幅控制在 ${Math.max(0, metric - 10)}%–${Math.min(100, metric + 10)}%，其余只写动作。`;
      } else if (key === "pressure" && metric <= 100) {
        evidence = `张力 ${metric}/100`;
        constraints += metric >= 80 ? "让最后一次选择当场无法撤回。" : "给人物留一条代价更高的退路。";
      } else if (key === "hook") {
        evidence = `章末钩子候选 ${metric} 处`;
        constraints += metric > 1 ? "前面可设多处疑点，最后只留一个未解。" : "只留一处信息缺口。";
      } else if (key === "tempo" && metric <= 1000) {
        evidence = `平均句长 ${metric} 字`;
        constraints += `让中段短句的句长低于开头和结尾，写完对照参考章的平均句长（${metric} 字）检查节奏变化。`;
      }
    }
    const location = ordinal ? `第${ordinal}${kind === "knowledge" ? "节" : "章"} · ` : "";
    const source = `${report} · ${location}${evidence}`;
    const prompt = `练习「${source}」：${task}`;
    const hash = createHash("sha256").update(JSON.stringify([title, kind, meta.sourceHash, key, prompt, constraints])).digest("hex");
    seeds.set(key, { id: `book-${hash.slice(0, 24)}`, referenceBookTitle: title, referenceBookKind: kind, technique, prompt, constraints, source, ...(ordinal ? { ordinal } : {}) });
  }

  function scanReport(name: string, text: string, chapter?: number) {
    for (const line of text.split(/\r?\n/u)) {
      // 跳过引用、自动报告的通用提示及章节首尾切片，只取技法列或分析中的手法标签。
      if (/^(?:>|# |《|## 缺口、延迟与章末钩子线索|借鉴冲突组织|[-*] 末段未检测|[-*] 「|[-*] \*\*(?:开篇切入|章末收束))/u.test(line)) continue;
      const cells = line.startsWith("|") ? line.split("|").map((cell) => cell.trim()) : null;
      if (cells && (!/^\d+$/u.test(cells[1] ?? "") || name === "拆书报告")) continue;
      const feature = cells ? cells[2] ?? "" : line;
      const ordinal = chapter ?? (kind === "knowledge" ? Number(cells?.[6]?.match(/第(\d+)节/u)?.[1]) || undefined
        : cells ? Number(cells[1]) : Number(line.match(/第\s*(\d+)\s*章/u)?.[1]) || undefined);
      for (const key of Object.keys(drills) as Drill[]) {
        if (!drills[key][0].test(feature)) continue;
        const metric = key === "dialogue" ? feature.match(/高对白推进（(\d{1,3})%）/u)?.[1]
          : key === "pressure" ? feature.match(/高冲突密集段（张力 (\d{1,3})）/u)?.[1] : undefined;
        add(key, name, ordinal, metric ? Number(metric) : undefined);
      }
    }
  }

  const reports = kind === "knowledge" ? ["方法论清单", "本书精华"] : ["技法库", "情绪与钩子", "拆书报告"];
  for (const name of reports) scanReport(name, await readSample(root, `${folder}/报告/${name}.md`));
  if (kind === "novel") {
    const raw = await readSample(root, `${folder}/_chapters.json`, 1024 * 1024, true);
    const index = raw ? JSON.parse(raw) : null;
    if (Array.isArray(index?.chapters) && (!meta.sourceHash || index.sourceHash === meta.sourceHash)) {
      for (const row of index.chapters) {
        if (!validOrdinal(row?.number) || row.anomaly === "notice") continue;
        const n = row.number;
        if (Number.isFinite(row.dialogueRatio) && row.dialogueRatio >= 0.35 && row.dialogueRatio <= 1) add("dialogue", "章节结构", n, Math.round(row.dialogueRatio * 100));
        if (Number.isInteger(row.tension) && row.tension >= 60 && row.tension <= 100) add("pressure", "章节结构", n, row.tension);
        if (Number.isSafeInteger(row.hookCount) && row.hookCount > 0) add("hook", "章节结构", n, row.hookCount);
        if (Number.isFinite(row.avgSentenceLength) && row.avgSentenceLength > 0 && row.avgSentenceLength <= 1000) add("tempo", "章节结构", n, Math.round(row.avgSentenceLength));
      }
    }
    const sample = new Set([...(Array.isArray(meta.refinedChapters) ? meta.refinedChapters.slice(0, 2) : []), 1, meta.totalChapters]);
    for (const n of sample) {
      if (!validOrdinal(n)) continue;
      const chapter = await readSample(root, `${folder}/逐章拆解/第${n}章.md`);
      scanReport("逐章拆解", chapter, n);
      // 超大索引跳过时，仍可使用已抽样章节的量化底稿，不重切原文。
      const length = Number(chapter.match(/\*\*平均句长\*\*：(\d+(?:\.\d+)?) 字/u)?.[1]);
      if (length > 0 && length <= 1000) add("tempo", "逐章拆解", n, Math.round(length));
    }
  }
  return [...seeds.values()];
}

/** 指定时直达该书；默认只枚举当前个人库的少量一级目录，不走跨书共享扫描或全库目录树。 */
export async function listBookDerivedSeeds(root: string, title?: string, requestedKind?: DissectBookKind): Promise<BookDerivedSeed[]> {
  if (title !== undefined) return deriveForBook(root, title.trim(), requestedKind);
  if (requestedKind !== undefined) throw new DissectLibraryError("指定题源书种时请同时指定参考书名。");
  const result: BookDerivedSeed[] = [];
  for (const [kind, directory] of [["novel", "小说"], ["knowledge", "知识书"]] as const) {
    let dir;
    try {
      dir = await opendir(await resolveConfinedDissectPath(root, `${DISSECT_LIBRARY}/${directory}`));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    let scanned = 0;
    for await (const entry of dir) {
      if (++scanned > 4) break;
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      try {
        result.push(...(await deriveForBook(root, entry.name, kind)).slice(0, 2));
      } catch (error) {
        if (!(error instanceof DissectLibraryError || error instanceof SyntaxError)) throw error;
      }
    }
  }
  return result;
}
