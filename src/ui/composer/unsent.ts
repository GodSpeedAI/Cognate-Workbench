// What the person has written and no agent has yet: the words in each box, the queue, and what is on its way.
// Kept by the tab, so a reload or a discarded tab brings it back, and gone when the tab is closed.
import type { QueuedMessage } from "../../steerQueue.ts";
import type { Outgoing } from "../outgoing.ts";

const BOX = "cognate.unsent.box:";
const QUEUE = "cognate.unsent.queue";
const GOING = "cognate.unsent.going";

/** Left its box or the queue, and has not started a turn as far as this tab knows. */
export interface Going extends Pick<Outgoing, "id" | "sessionId" | "text"> {
  readonly workspaceId: string;
  /** The server may have been asked to start it. */
  readonly asked: boolean;
}

export function unsentWords(storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">) {
  const read = <T,>(key: string): readonly T[] => {
    try {
      const value: unknown = JSON.parse(storage().getItem(key) ?? "[]");
      return Array.isArray(value) ? value as T[] : [];
    } catch {
      return [];
    }
  };
  const write = (key: string, value: string | undefined) => {
    try {
      if (value === undefined) storage().removeItem(key);
      else storage().setItem(key, value);
    } catch { /* no storage: it lasts as long as the page */ }
  };
  const list = (key: string, value: readonly unknown[]) => write(key, value.length ? JSON.stringify(value) : undefined);
  return {
    box: (name: string): string => {
      try {
        return storage().getItem(BOX + name) ?? "";
      } catch {
        return "";
      }
    },
    /** `before` is what this box last held: a box that empties leaves the words of another one under its name. */
    keepBox(name: string, text: string, before: string): void {
      if (text) write(BOX + name, text);
      else if (this.box(name) === before) write(BOX + name, undefined);
    },
    queue: () => read<QueuedMessage>(QUEUE),
    /** What was steered has a record on the server and comes back from there. */
    keepQueue: (queue: readonly QueuedMessage[]): void => list(QUEUE, queue.filter((m) => !m.steerId)),
    going: () => read<Going>(GOING),
    keepGoing: (message: Going): void => list(GOING, [...read<Going>(GOING).filter((m) => m.id !== message.id), message]),
    settled: (id: string): void => list(GOING, read<Going>(GOING).filter((m) => m.id !== id)),
  };
}

export const unsent = unsentWords(() => sessionStorage);
