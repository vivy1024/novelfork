export interface ParagraphDiffHunk {
  readonly id: string;
  readonly originalStart: number;
  readonly originalLines: readonly string[];
  readonly revisedLines: readonly string[];
}

function proseLines(text: string): string[] {
  // 网文通常每个自然段占一行；空行也保留，混合采纳时不吞掉段间空白。
  return text ? text.replace(/\r\n?/gu, "\n").split("\n") : [];
}

export function computeParagraphDiffHunks(original: string, revised: string): ParagraphDiffHunk[] {
  const before = proseLines(original);
  const after = proseLines(revised);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd--;
    afterEnd--;
  }
  if (beforeEnd === start && afterEnd === start) return [];

  const hunks: ParagraphDiffHunk[] = [];
  const addHunk = (from: number, to: number, revisedFrom: number, revisedTo: number) => {
    if (from === to && revisedFrom === revisedTo) return;
    hunks.push({
      id: `hunk-${hunks.length + 1}`,
      originalStart: from,
      originalLines: before.slice(from, to),
      revisedLines: after.slice(revisedFrom, revisedTo),
    });
  };
  const rows = beforeEnd - start;
  const columns = afterEnd - start;
  // 长章整篇换稿时不分配无界的二次方内存；保留相同首尾，中间作为一处供手动合并。
  if ((rows + 1) * (columns + 1) > 2_000_000) {
    addHunk(start, beforeEnd, start, afterEnd);
    return hunks;
  }
  const width = columns + 1;
  const lcs = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = columns - 1; j >= 0; j--) {
      const cell = i * width + j;
      lcs[cell] = before[start + i] === after[start + j]
        ? 1 + lcs[cell + width + 1]!
        : Math.max(lcs[cell + width]!, lcs[cell + 1]!);
    }
  }

  let from = start;
  let revisedFrom = start;
  let i = 0;
  let j = 0;
  while (i < rows && j < columns) {
    if (before[start + i] === after[start + j]) {
      addHunk(from, start + i, revisedFrom, start + j);
      from = start + ++i;
      revisedFrom = start + ++j;
    } else if (lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!) {
      i++;
    } else {
      j++;
    }
  }
  addHunk(from, beforeEnd, revisedFrom, afterEnd);
  return hunks;
}

export function applyParagraphDiffHunks(
  original: string,
  hunks: readonly ParagraphDiffHunk[],
  accepts: (id: string) => boolean,
): string {
  const before = proseLines(original);
  const result: string[] = [];
  let cursor = 0;
  for (const hunk of hunks) {
    if (!accepts(hunk.id)) continue;
    result.push(...before.slice(cursor, hunk.originalStart), ...hunk.revisedLines);
    cursor = hunk.originalStart + hunk.originalLines.length;
  }
  result.push(...before.slice(cursor));
  return result.join("\n");
}
