/** When the page is read back after a click or an arrow key: soon at first, then less often, for about five seconds. */
export const READ_AFTER_MS: readonly number[] = [450, 400, 600, 900, 1_300, 1_800];

interface Read { readonly selection: object | null }
export interface SelectionReader {
  /** A click or an arrow key went to the page. */
  readonly gesture: (clicked: boolean) => void;
  /** Another page, another session or a dismissed card: what is still waited for has no place to go. */
  readonly stop: () => void;
}

/**
 * Reads back what gestures selected. A gesture reaches the page over a stream, so on a busy machine a first reading may find
 * nothing yet. Reading takes the selection out of the page, so there is one reader for all gestures and nothing it took is
 * thrown away: with two gestures under way it shows the first and reads on for the second.
 */
export function selectionReader<T extends Read>(io: { readonly read: () => Promise<T>; readonly show: (answer: T) => void; readonly none: (clicked: boolean) => void; readonly failed: (error: Error) => void; readonly wait?: (ms: number) => Promise<void> }): SelectionReader {
  const wait = io.wait ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  let turn = 0;
  let running = false;
  let waiting = 0;
  let tries = 0;
  let clicked = false;
  const reset = (): void => {
    running = false;
    waiting = 0;
    tries = 0;
    clicked = false;
  };
  const run = async (): Promise<void> => {
    const mine = turn;
    let shown = false;
    try {
      while (waiting > 0 && tries < READ_AFTER_MS.length) {
        await wait(READ_AFTER_MS[tries++]!);
        if (turn !== mine) return;
        const answer = await io.read();
        if (turn !== mine) return;
        if (answer.selection === null) continue;
        io.show(answer);
        shown = true;
        waiting -= 1;
      }
    } catch (error) {
      if (turn !== mine) return;
      reset();
      return io.failed(error as Error);
    }
    const byClick = clicked;
    reset();
    if (!shown) io.none(byClick);
  };
  return {
    gesture(byClick) {
      waiting += 1;
      tries = 0;
      clicked ||= byClick;
      if (running) return;
      running = true;
      void run();
    },
    stop() {
      turn += 1;
      reset();
    },
  };
}
