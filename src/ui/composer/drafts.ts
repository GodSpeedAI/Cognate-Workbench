// What is typed while a new session is being made belongs to that session, so it is written into a
// draft of its own from the moment the session is asked for from an empty box. The draft left behind keeps what it had,
// including anything that was still on its way to it.
import { useRef, useState } from "react";

export interface Draft {
  readonly get: () => string;
  readonly set: (next: string) => void;
}

/** Move what was typed into `from` to `to`, after anything already waiting there. */
function move(from: Draft, to: Draft): void {
  const typed = from.get();
  if (!typed) return;
  from.set("");
  to.set([to.get(), typed].filter(Boolean).join("\n"));
}

/** A draft that can hand over: afterwards, whatever still reads or writes it uses the one that took its text. */
function handingOver<D extends Draft>(own: D) {
  let heir: D | undefined;
  return {
    draft: { ...own, get: () => (heir ?? own).get(), set: (text: string) => (heir ?? own).set(text) } as D,
    handOver(to: D): void {
      move(own, to);
      heir = to;
    },
  };
}

export function useArrivingDraft<D extends Draft>(make: () => D) {
  const [arriving, setArriving] = useState<{ readonly from: D; readonly draft: D }>();
  const busy = useRef(false);
  return {
    /** The draft to show and type into where `own` would be. */
    shown: (own: D): D => (arriving?.from === own ? arriving.draft : own),
    /**
     * A new session was asked for from `from`. The returned function hands what was typed since to the
     * new session's draft, or back to `from` when there is none; only its first call does anything.
     * Undefined when one is already on its way.
     */
    begin(from: D): ((to?: D) => void) | undefined {
      if (busy.current) return undefined;
      busy.current = true;
      const { draft, handOver } = handingOver(make());
      // Words still unsent stay in view until the new session is there.
      if (!from.get()) setArriving({ from, draft });
      let settled = false;
      return (to) => {
        if (settled) return;
        settled = true;
        busy.current = false;
        handOver(to ?? from);
        setArriving(undefined);
      };
    },
  };
}
