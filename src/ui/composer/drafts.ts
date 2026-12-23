// From the moment a new session is asked for, the box is that session's own: what is sent from it waits for
// the session and goes nowhere else.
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
function handingOver<D extends Draft>(own: D, destination: () => Draft["destination"]) {
  let heir: D | undefined;
  return {
    draft: Object.defineProperty({ ...own, get: () => (heir ?? own).get(), set: (text: string) => (heir ?? own).set(text) }, "destination", { get: destination }) as D,
    handOver(to: D): void {
      move(own, to);
      heir = to;
    },
  };
}

export interface Arriving<D> {
  /** The session is there: what was typed goes to its draft, and what was sent waits no longer. */
  arrive(to: D, destination: Destination): void;
  /** No session came of it: what was sent goes back into the box, which stays for another try. */
  fail(): void;
}

export function useArrivingDraft<D extends Draft>(make: () => D) {
  const [shown, setShown] = useState<D>();
  const current = useRef<{ readonly draft: D; readonly handOver: (to: D) => void; settle: (destination?: Destination) => void; renew: () => void; failed: boolean }>(undefined);
  return {
    /** The new session's draft while its page is up, else undefined. */
    shown,
    /** A new session was asked for, or asked for again. Undefined when one is already on its way. */
    begin(): Arriving<D> | undefined {
      let entry = current.current;
      if (entry && !entry.failed) return undefined;
      let settle!: (destination?: Destination) => void;
      const promise = () => new Promise<Destination | undefined>((resolve) => (settle = resolve));
      if (entry) {
        entry.failed = false;
      } else {
        let destination: Promise<Destination | undefined>;
        const { draft, handOver } = handingOver(make(), () => destination);
        entry = { draft, handOver, settle: () => {}, renew: () => {}, failed: false };
        current.current = entry;
        entry.renew = () => {
          destination = promise();
          entry!.settle = settle;
        };
      }
      entry.renew();
      const mine = entry;
      setShown(mine.draft);
      return {
        arrive(to, destination) {
          mine.handOver(to);
          mine.settle(destination);
          if (current.current !== mine) return;
          current.current = undefined;
          setShown(undefined);
        },
        fail() {
          mine.failed = true;
          mine.settle();
        },
      };
    },
    /** The person opened another session: its own draft is shown from here on. */
    leave(): void {
      setShown(undefined);
    },
  };
}
