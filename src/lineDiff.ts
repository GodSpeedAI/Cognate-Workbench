// One line diff for every file change the Workbench shows: native tools and external agents alike.
export interface LineDiff {
  readonly diffLines: readonly string[];
  readonly additions: number;
  readonly deletions: number;
}

/** Above this many cells the changed middle is shown as one replaced block instead of being aligned. */
const ALIGN_LIMIT = 4_000_000;

const split = (text: string): string[] => (text === "" ? [] : text.split("\n"));

/** Longest-common-subsequence alignment of two line lists, as diff lines. */
function align(a: readonly string[], b: readonly string[]): string[] {
  if (a.length === 0 || b.length === 0 || a.length * b.length > ALIGN_LIMIT) return [...a.map((l) => `-${l}`), ...b.map((l) => `+${l}`)];
  const width = b.length + 1;
  const lengths = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lengths[i * width + j] = a[i] === b[j] ? lengths[(i + 1) * width + j + 1]! + 1 : Math.max(lengths[(i + 1) * width + j]!, lengths[i * width + j + 1]!);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { out.push(` ${a[i]}`); i++; j++; }
    else if (i < a.length && (j === b.length || lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!)) out.push(`-${a[i++]}`);
    else out.push(`+${b[j++]}`);
  }
  return out;
}

/** `context` limits the unchanged lines kept around each change; a gap is marked ` ⋮`. Absent keeps all. */
export function lineDiff(oldText: string, newText: string, context = Number.POSITIVE_INFINITY): LineDiff {
  const a = split(oldText);
  const b = split(newText);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  const all = [...a.slice(0, prefix).map((l) => ` ${l}`), ...align(a.slice(prefix, a.length - suffix), b.slice(prefix, b.length - suffix)), ...a.slice(a.length - suffix).map((l) => ` ${l}`)];
  const count = (sign: string): number => all.filter((l) => l.startsWith(sign)).length;
  const stats = { additions: count("+"), deletions: count("-") };
  if (!Number.isFinite(context)) return { diffLines: all, ...stats };
  const keep = new Uint8Array(all.length);
  all.forEach((l, i) => { if (!l.startsWith(" ")) keep.fill(1, Math.max(0, i - context), i + context + 1); });
  const diffLines: string[] = [];
  all.forEach((l, i) => { if (keep[i]) { if (diffLines.length > 0 && !keep[i - 1]) diffLines.push(" ⋮"); diffLines.push(l); } });
  return { diffLines, ...stats };
}
