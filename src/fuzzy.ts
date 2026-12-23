/**
 * Fuzzy match score, higher is better, `undefined` when the query is not a subsequence of the text.
 * Substring hits beat scattered subsequences; word-start and early hits beat late ones.
 */
export function fuzzyScore(query: string, text: string): number | undefined {
  const q = query.trim().toLowerCase();
  if (q.length === 0) return 0;
  const t = text.toLowerCase();
  const at = t.indexOf(q);
  if (at >= 0) {
    const wordStart = at === 0 || /[\s/\-_.]/.test(t[at - 1] ?? "");
    return 1000 - at + (wordStart ? 200 : 0) - Math.min(t.length - q.length, 100) / 10;
  }
  let score = 0;
  let from = 0;
  let previous = -2;
  for (const ch of q) {
    const idx = t.indexOf(ch, from);
    if (idx < 0) return undefined;
    score += 10 - Math.min(idx - from, 8);
    if (idx === previous + 1) score += 6;
    if (idx === 0 || /[\s/\-_.]/.test(t[idx - 1] ?? "")) score += 8;
    previous = idx;
    from = idx + 1;
  }
  return score;
}
