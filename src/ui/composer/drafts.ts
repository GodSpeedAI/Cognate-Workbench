// What is typed while a new session is being made belongs to that session, so it is written into a
// draft of its own from the moment the session is asked for from an empty box. The draft left behind keeps what it had,
// including anything that was still on its way to it.
import { useRef, useState } from "react";

/** A session that was being made, once it is open. */
export interface Destination {
  readonly sessionId: string;
  /** The agent the session was to have (null, the native one); undefined when that is not known. */
  readonly agent: string | null | undefined;
}

export interface Draft {
  readonly get: () => string;
  readonly set: (next: string) => void;
  /**
   * Only on the draft of a session still being made: that session once it is open, or undefined
   * when there is none. What is sent from this draft goes there, never to the session left behind.
   */
  readonly destination?: Promise<Destination | undefined>;
}

/** Move what was typed into `from` to `to`, after anything already waiting there. */
function move(from: Draft, to: Draft): void {
  const typed = from.get();
  if (!typed) return;
  from.set("");
  to.set([to.get(), typed].filter(Boolean).join("\n"));
}

/** A draft that can hand over: afterwards, whatever still reads or writes it uses the one that took its text. */
function handingOver<D extends Draft>(own: D, destination: Draft["destination"]) {
  let heir: D | undefined;
  return {
    draft: { ...own, destination, get: () => (heir ?? own).get(), set: (text: string) => (heir ?? own).set(text) } as D,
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
     * Its `opened` says which session messages sent meanwhile go to, once that one is on screen.
     * Undefined when one is already on its way.
     */
    begin(from: D): (((to?: D) => void) & { readonly opened: (destination?: Destination) => void }) | undefined {
      if (busy.current) return undefined;
      busy.current = true;
      let opened!: (destination?: Destination) => void;
      const destination = new Promise<Destination | undefined>((resolve) => (opened = resolve));
      const { draft, handOver } = handingOver(make(), destination);
      // Words still unsent stay in view until the new session is there.
      if (!from.get()) setArriving({ from, draft });
      let settled = false;
      return Object.assign((to?: D) => {
        if (settled) return;
        settled = true;
        busy.current = false;
        handOver(to ?? from);
        setArriving(undefined);
        if (!to) opened();
      }, { opened });
    },
  };
}
