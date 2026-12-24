/** When the page is read back after a click or an arrow key: soon at first, then less often, for about five seconds. */
export const READ_AFTER_MS: readonly number[] = [450, 400, 600, 900, 1_300, 1_800];

interface Read { readonly selection: { readonly capturedAt: string } | null }

/**
 * The selection a click made. The click reaches the page over a stream, so on a busy machine a first reading may find nothing
 * yet, or still the selection from before it. Neither is what was clicked: read again. Null when none came, or when another
 * click took this one's place.
 */
export async function readSelection<T extends Read>(read: () => Promise<T>, before: string | null, current: () => boolean, wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms))): Promise<T | null> {
  for (const pause of READ_AFTER_MS) {
    await wait(pause);
    if (!current()) return null;
    const answer = await read();
    if (!current()) return null;
    if (answer.selection !== null && answer.selection.capturedAt !== before) return answer;
  }
  return null;
}
