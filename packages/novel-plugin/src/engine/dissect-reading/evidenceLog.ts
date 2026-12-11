/**
 * 精读《证据档案》：跨章引用查证台账（纯函数部分）。
 *
 * 模型通过 lookup_paragraph / search_evidence 实际调取过的非本章 [章-段] 原文自动记入档案；
 * 提交精读批注时凡是提到没查证过的跨章位置，一票否决打回。
 * 档案是人类可读的 Markdown（作者在编辑器里可以直接审阅、删除——删掉的行下一轮校验即失效）：
 *
 *   ## 搜索命中
 *   - [442-25] 佛怒唐莲 ｜ 命中片段（80 字以内）
 *   ## 回读登记
 *   - [441] 段 1-52
 */

/** 搜索命中区行数上限，超出按 FIFO 淘汰（文件顺序即时间序）。 */
export const EVIDENCE_HIT_LIMIT = 300;

export interface EvidenceHit {
  readonly ordinal: number;
  readonly segment: number;
  readonly query: string;
  readonly snippet: string;
}

export interface EvidenceReread {
  readonly ordinal: number;
  readonly first: number;
  readonly last: number;
}

export interface EvidenceLog {
  readonly hits: readonly EvidenceHit[];
  readonly rereads: readonly EvidenceReread[];
}

const HIT_LINE = /^-\s*\[(\d{1,5})-(\d{1,4})\]\s*(.+?)\s*｜\s*(.*)$/;
const REREAD_LINE = /^-\s*\[(\d{1,5})\]\s*段\s*(\d+)\s*[–—-]\s*(\d+)\s*$/;

export function emptyEvidenceLog(): EvidenceLog {
  return { hits: [], rereads: [] };
}

export function parseEvidenceLog(content: string): EvidenceLog {
  const hits: EvidenceHit[] = [];
  const rereads: EvidenceReread[] = [];
  for (const line of String(content ?? "").split("\n")) {
    const hit = HIT_LINE.exec(line.trim());
    if (hit) {
      hits.push({ ordinal: Number(hit[1]), segment: Number(hit[2]), query: hit[3]!.trim(), snippet: (hit[4] ?? "").trim() });
      continue;
    }
    const reread = REREAD_LINE.exec(line.trim());
    if (reread) {
      rereads.push({ ordinal: Number(reread[1]), first: Number(reread[2]), last: Number(reread[3]) });
    }
  }
  return { hits, rereads };
}

export function serializeEvidenceLog(log: EvidenceLog, meta: { bookTitle: string }): string {
  const lines: string[] = [
    "# 证据档案",
    "",
    `> 《${meta.bookTitle}》精读跨章引用的查证台账：搜索命中与回读过的位置。删除某行后，对应引用下一轮保存即失效。`,
    "",
    "## 搜索命中",
    "",
  ];
  for (const hit of log.hits) {
    lines.push(`- [${hit.ordinal}-${hit.segment}] ${hit.query} ｜ ${hit.snippet}`);
  }
  lines.push("", "## 回读登记", "");
  for (const reread of log.rereads) {
    lines.push(`- [${reread.ordinal}] 段 ${reread.first}–${reread.last}`);
  }
  return `${lines.join("\n")}\n`;
}

/** 引用校验：章段是否在证据里。segment 0 表示只引章——章内任意命中或回读都算数。 */
export function hasEvidence(log: EvidenceLog, ordinal: number, segment: number): boolean {
  const chapterSeen = log.hits.some((hit) => hit.ordinal === ordinal) || log.rereads.some((reread) => reread.ordinal === ordinal);
  if (!chapterSeen) return false;
  if (segment === 0) return true;
  if (log.hits.some((hit) => hit.ordinal === ordinal && hit.segment === segment)) return true;
  return log.rereads.some((reread) => reread.ordinal === ordinal && segment >= reread.first && segment <= reread.last);
}

/** 追加搜索命中：按 章:段 去重（已存在则更新并移到末尾），超上限淘汰最旧的。 */
export function appendEvidenceHits(
  log: EvidenceLog,
  additions: readonly { ordinal: number; segment: number; query: string; snippet: string }[],
): EvidenceLog {
  const hits = [...log.hits];
  for (const addition of additions) {
    const index = hits.findIndex((hit) => hit.ordinal === addition.ordinal && hit.segment === addition.segment);
    if (index >= 0) hits.splice(index, 1);
    hits.push({
      ordinal: addition.ordinal,
      segment: addition.segment,
      query: addition.query.slice(0, 80),
      snippet: addition.snippet.slice(0, 80),
    });
  }
  while (hits.length > EVIDENCE_HIT_LIMIT) hits.shift();
  return { hits, rereads: log.rereads };
}

/** 追加回读范围：与同章已有范围重叠或相邻（间隙 ≤2 段）时合并，避免行数膨胀。 */
export function appendEvidenceReread(log: EvidenceLog, ordinal: number, first: number, last: number): EvidenceLog {
  const others = log.rereads.filter((reread) => reread.ordinal !== ordinal);
  let mergedFirst = first;
  let mergedLast = last;
  for (const reread of log.rereads) {
    if (reread.ordinal !== ordinal) continue;
    if (reread.first <= mergedLast + 2 && reread.last >= mergedFirst - 2) {
      mergedFirst = Math.min(mergedFirst, reread.first);
      mergedLast = Math.max(mergedLast, reread.last);
    } else {
      others.push(reread);
    }
  }
  others.push({ ordinal, first: mergedFirst, last: mergedLast });
  others.sort((a, b) => a.ordinal - b.ordinal || a.first - b.first);
  return { hits: log.hits, rereads: others };
}

/** 把整本日志包成质量门禁需要的判定谓词。 */
export function evidencePredicate(log: EvidenceLog): (ordinal: number, segment: number) => boolean {
  return (ordinal, segment) => hasEvidence(log, ordinal, segment);
}

/** 拒绝时递证据：找出与这次引用相关的命中行（同章优先，其次关键词出现在批注文本里的）。 */
export function findRelevantHits(
  log: EvidenceLog,
  annotationsText: string,
  citedOrdinals: readonly number[],
  cap = 5,
): EvidenceHit[] {
  const relevant: EvidenceHit[] = [];
  const seen = new Set<string>();
  const push = (hit: EvidenceHit) => {
    const key = `${hit.ordinal}:${hit.segment}`;
    if (seen.has(key) || relevant.length >= cap) return;
    seen.add(key);
    relevant.push(hit);
  };
  for (const hit of log.hits) if (citedOrdinals.includes(hit.ordinal)) push(hit);
  for (const hit of log.hits) if (hit.query && annotationsText.includes(hit.query)) push(hit);
  return relevant;
}
