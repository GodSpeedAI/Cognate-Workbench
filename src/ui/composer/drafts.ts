// A page without a session has an identity of its own from the moment it is up. Its draft, the one making of
// its session and what is sent from it hang on that: none of it can reach another page.
import { useRef, useState } from "react";
import type { HarnessChoice } from "../agents/useHarness.ts";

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

export interface Page<D> {
  /** Also the request id of its session, so asking again gives the same one. */
  readonly id: string;
  readonly workspaceId: string;
  /** Its `destination` is set while the session is being made. */
  readonly draft: D;
  /** New session was pressed for it, and the agent then chosen for it. */
  asked?: boolean;
  choice?: HarnessChoice;
  /** Its session is being made, by a first message or by New session: undefined when that is under way already. */
  begin(by: "message" | "press"): Arriving<D> | undefined;
  /** A first message is what is making its session. */
  readonly sending: boolean;
}

export function usePages<D extends Draft>(make: (workspace: string, first: boolean) => D, workspaceId: string) {
  /** The page without a session of each workspace; one whose session is there is forgotten. */
  const pages = useRef(new Map<string, Page<D>>());
  // The page New session put up. It can be another workspace's while that one is still being chosen.
  const opened = useRef<{ readonly page: Page<D>; readonly from: string }>(undefined);
  const current = useRef(workspaceId);
  current.current = workspaceId;
  const [, setChanged] = useState(0);
  const changed = () => setChanged((n) => n + 1);

  /** Only the first page of a workspace takes up what an earlier load left: a later one stands beside it. */
  const met = useRef(new Set<string>());
  const create = (workspace: string): Page<D> => {
    let making: { readonly by: "message" | "press"; readonly destination: Promise<Destination | undefined>; failed?: boolean } | undefined;
    const { draft, handOver } = handingOver(make(workspace, !met.current.has(workspace)), () => making?.destination);
    met.current.add(workspace);
    const page: Page<D> = {
      id: crypto.randomUUID(),
      workspaceId: workspace,
      draft,
      get sending() {
        return making?.by === "message" && !making.failed;
      },
      begin(by) {
        if (making && !making.failed) return undefined;
        let settle!: (destination?: Destination) => void;
        making = { by, destination: new Promise((resolve) => (settle = resolve)) };
        changed();
        return {
          arrive(to, destination) {
            handOver(to);
            if (pages.current.get(workspace) === page) pages.current.delete(workspace);
            if (opened.current?.page === page) opened.current = undefined;
            settle(destination);
            changed();
          },
          fail() {
            // A page New session put up takes nothing until that is tried again: what is sent stays in its box.
            if (by === "press") making!.failed = true;
            else making = undefined;
            settle();
            changed();
          },
        };
      },
    };
    return page;
  };
  const of = (workspace: string): Page<D> => {
    let page = pages.current.get(workspace);
    if (!page) pages.current.set(workspace, (page = create(workspace)));
    return page;
  };
  /** The page on screen when no session is open. */
  const shown = (): Page<D> => {
    const up = opened.current;
    return up && (current.current === up.page.workspaceId || current.current === up.from) ? up.page : of(current.current);
  };
  return {
    shown,
    of,
    /** New session was asked for in this workspace: its page is up from here on. */
    open(workspace: string): Page<D> {
      // A first message already has the page that was there: this is another one.
      if (pages.current.get(workspace)?.sending) pages.current.delete(workspace);
      const page = of(workspace);
      page.asked = true;
      opened.current = { page, from: current.current };
      changed();
      return page;
    },
    /** The page New session put up, while it is the one on screen. */
    opened: (): Page<D> | undefined => (opened.current?.page === shown() ? opened.current!.page : undefined),
    /** The person opened a session: its own draft is shown from here on. */
    leave(): void {
      opened.current = undefined;
    },
    choose(page: Page<D>, choice: HarnessChoice): void {
      page.choice = choice;
      changed();
    },
  };
}
