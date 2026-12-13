// Shared admission fence (SEA-Forge#145 thread 17): `rlm.invoke` child admission and
// `case.escalate` gauntlet reservation must check the parent ceiling against the same committed
// state. The Workbench host is single-process (the documented posture for run admission), so a
// keyed in-process mutex is the one fence both paths can hold across their check-and-commit
// sections: the child path holds the parent key from its remaining-budget computation until the
// runtime admission returns; the gauntlet path holds the parent key (plus its case/reservation
// keys) from its child-reservation fold until its billing CAS commits. Keys are always acquired
// in sorted order, so nested acquisition cannot deadlock by inversion. Cross-process gauntlet
// claims remain safe through the billing CAS recompute (reserveGauntletCall); a cross-process
// child-vs-gauntlet race is outside the single-process admission posture and remains documented
// in the #145 status record rather than silently claimed.
const tails = new Map<string, Promise<void>>();

async function withKey<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => mine);
  tails.set(key, tail);
  try {
    await previous;
    return await fn();
  } finally {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  }
}

/** Run `fn` holding every key in `keys` (deduplicated, acquired in sorted order). */
export async function withAdmissionFence<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
  const sorted = [...new Set(keys)].sort();
  const run = (index: number): Promise<T> => (index >= sorted.length ? fn() : withKey(sorted[index]!, () => run(index + 1)));
  return run(0);
}

/** The fence key both admission paths share for one parent Assignment (all attempts serialize;
 * attempt scoping lives in the booking folds, not the fence). */
export function parentAdmissionKey(assignmentId: string): string {
  return `parent:${assignmentId}`;
}
