/** 原作专名命中只作为人工复核线索，不据此认定抄袭或自动改稿。 */
export interface ReferenceProperNounLeak {
  noun: string;
  count: number;
  sampleQuotes: string[];
}

export function detectReferenceProperNounLeaks(params: {
  chapterText: string;
  referenceProperNouns: readonly string[];
  bookAllowedNouns: readonly string[];
}): ReferenceProperNounLeak[] {
  const { chapterText, referenceProperNouns, bookAllowedNouns } = params;
  if (!chapterText || referenceProperNouns.length === 0) return [];
  const allowed = new Set(bookAllowedNouns.map((noun) => noun.trim()).filter(Boolean));
  const nouns = new Set(referenceProperNouns.map((noun) => noun.trim())
    .filter((noun) => Array.from(noun).length >= 2 && !allowed.has(noun)));
  const leaks: ReferenceProperNounLeak[] = [];
  for (const noun of nouns) {
    let count = 0;
    const quotes = new Set<string>();
    let offset = chapterText.indexOf(noun);
    while (offset !== -1) {
      count += 1;
      if (quotes.size < 3) quotes.add(sentenceFragment(chapterText, offset, noun.length));
      offset = chapterText.indexOf(noun, offset + noun.length);
    }
    if (count > 0) leaks.push({ noun, count, sampleQuotes: [...quotes] });
  }
  return leaks;
}

function sentenceFragment(text: string, offset: number, nounLength: number): string {
  const boundary = /[。！？.!?\r\n]/;
  let start = offset;
  let end = offset + nounLength;
  // 只取命中附近的原句片段，避免无标点长章把全部正文塞进报告。
  while (start > 0 && offset - start < 80 && !boundary.test(text[start - 1]!)) start -= 1;
  while (end < text.length && end - offset - nounLength < 80 && !boundary.test(text[end]!)) end += 1;
  if (end < text.length && /[。！？.!?]/.test(text[end]!)) end += 1;
  return text.slice(start, end).trim();
}
