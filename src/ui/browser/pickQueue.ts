import { STEPS_AT_ONCE, type InspectStep } from "../../browser/inspectScript.ts";

export interface PickQueue {
  readonly add: (step: InspectStep) => void;
  /** Steps taken before this wait for it: inspecting is being turned on. */
  readonly ready: () => void;
  /** Another session, inspecting turned off, or a dismissed card: what is still waited for has no place to go. */
  readonly stop: () => void;
}

/** What the person does to an inspected page, asked of the server one request at a time and in order. Steps made meanwhile go together. */
export function pickQueue<T>(io: { readonly ask: (steps: readonly InspectStep[]) => Promise<T>; readonly show: (answer: T) => void; readonly failed: (error: Error) => void }): PickQueue {
  let waiting: InspectStep[] = [];
  let turn = 0;
  let asking = false;
  let open = false;
  const run = async (): Promise<void> => {
    if (asking || !open) return;
    asking = true;
    while (open && waiting.length > 0) {
      const mine = turn;
      const steps = waiting.slice(0, STEPS_AT_ONCE);
      waiting = waiting.slice(STEPS_AT_ONCE);
      try {
        const answer = await io.ask(steps);
        // The person is further on already: showing this one would put it under their hands and take it away again.
        if (turn === mine && waiting.length === 0) io.show(answer);
      } catch (error) {
        if (turn === mine) io.failed(error as Error);
      }
    }
    asking = false;
  };
  return {
    add(step) {
      waiting.push(step);
      void run();
    },
    ready() {
      open = true;
      void run();
    },
    stop() {
      turn += 1;
      waiting = [];
    },
  };
}
