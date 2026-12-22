// One line diff for every file change the Workbench shows: native tools and external agents alike.
// Trims the common prefix and suffix, so a one-line edit reads as +1 -1 whatever the file size.
export interface LineDiff {
  readonly diffLines: readonly string[];
  readonly additions: number;
  readonly deletions: number;
}

/** `context` limits the unchanged lines kept on each side; absent keeps them all. */
export function lineDiff(oldText: string, newText: string, context = Number.POSITIVE_INFINITY): LineDiff {
  const oldLines = oldText === "" ? [] : oldText.split("\n");
  const newLines = newText === "" ? [] : newText.split("\n");
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const removed = oldLines.slice(prefix, oldEnd);
  const added = newLines.slice(prefix, newEnd);
  return {
    diffLines: [
      ...oldLines.slice(Math.max(0, prefix - context), prefix).map((l) => ` ${l}`),
      ...removed.map((l) => `-${l}`),
      ...added.map((l) => `+${l}`),
      ...oldLines.slice(oldEnd, oldEnd + context).map((l) => ` ${l}`),
    ],
    additions: added.length,
    deletions: removed.length,
  };
}
