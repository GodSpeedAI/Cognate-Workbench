// What the page knows about steered instructions: the server's record of each, and, until that record is seen, the
// words themselves, kept in the browser so that nothing typed depends on this page staying open.
import { useCallback, useEffect, useRef, useState } from "react";
import type { CognateClient } from "@godspeedai/cognate-client";
import type { SteerRecord } from "../workbench/steerRecords.ts";

/** Words the server has not been seen to have. */
const UNSENT = "cognate.steers.unsent";
/** Instructions this tab sent or saw waiting: it sends them on when a run ends without them. Others it only shows. */
const MINE = "cognate.steers.mine";
/** How long words may stay unconfirmed before the person is told it is not known. */
const UNKNOWN_AFTER_MS = 8_000;
const RUN_ENDED = new Set(["run.completed", "run.failed", "run.cancelled"]);
const LOOK_AGAIN = new Set(["workbench.steer.changed", "workbench.steer.consumed", ...RUN_ENDED]);

export interface SteerWordsOut {
  readonly id: string;
  readonly sessionId: string;
  readonly text: string;
  readonly framed: string;
  readonly writtenFor: string;
  /** The run it is steered into; empty when it is to become a turn. */
  readonly into: string;
}

export interface SteerView {
  readonly id: string;
  readonly sessionId: string;
  readonly text: string;
  readonly version: number;
  readonly status: "sending" | "pending" | "applied" | "returned" | "unknown";
  readonly mine: boolean;
  readonly writtenFor: string;
}

function stored<T>(storage: () => Storage, key: string): T[] {
  try {
    return JSON.parse(storage().getItem(key) ?? "[]") as T[];
  } catch {
    return [];
  }
}
function keep(storage: () => Storage, key: string, value: readonly unknown[]) {
  try {
    storage().setItem(key, JSON.stringify(value));
  } catch { /* no storage: it lasts as long as the page */ }
}

export function useSteers(client: CognateClient, sessionId: string) {
  const [records, setRecords] = useState<readonly SteerRecord[]>([]);
  const [unsent, setUnsent] = useState(() => stored<SteerWordsOut & { readonly at: number }>(() => localStorage, UNSENT));
  const [mine, setMine] = useState(() => new Set(stored<string>(() => sessionStorage, MINE)));
  const [now, setNow] = useState(Date.now);
  const unsentRef = useRef(unsent);
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;

  const setWords = useCallback((change: (all: typeof unsent) => typeof unsent) => {
    // Other tabs keep theirs in the same place: what they added since is taken along, never written over.
    const kept = stored<(typeof unsent)[number]>(() => localStorage, UNSENT);
    unsentRef.current = change([...unsentRef.current, ...kept.filter((k) => !unsentRef.current.some((u) => u.id === k.id))]);
    setUnsent(unsentRef.current);
    keep(() => localStorage, UNSENT, unsentRef.current);
  }, []);
  const claimAsMine = useCallback((ids: readonly string[]) => {
    setMine((known) => {
      if (ids.every((id) => known.has(id))) return known;
      const next = new Set([...known, ...ids]);
      keep(() => sessionStorage, MINE, [...next]);
      return next;
    });
  }, []);

  const refresh = useCallback(async () => {
    const asked = sessionRef.current;
    if (!asked) return;
    const { records: found } = (await client.invoke("steer.list", { sessionId: asked } as never)) as unknown as { readonly records: readonly SteerRecord[] };
    if (sessionRef.current !== asked) return;
    setRecords(found);
    setWords((all) => (all.some((u) => u.sessionId === asked && found.some((r) => r.id === u.id)) ? all.filter((u) => u.sessionId !== asked || !found.some((r) => r.id === u.id)) : all));
    claimAsMine(found.filter((r) => r.state === "waiting").map((r) => r.id));
  }, [client, setWords, claimAsMine]);

  useEffect(() => {
    setRecords([]);
    let retry: ReturnType<typeof setTimeout> | undefined;
    const look = () => { void refresh().catch(() => { clearTimeout(retry); retry = setTimeout(look, 2_000); }); };
    // Listening before asking, so nothing that changes in between is missed.
    const stop = client.subscribe({}, (event) => { if (LOOK_AGAIN.has(event.eventType)) look(); });
    look();
    return () => { stop(); clearTimeout(retry); };
  }, [client, sessionId, refresh]);

  useEffect(() => {
    const due = unsent.map((u) => u.at + UNKNOWN_AFTER_MS).filter((at) => at > now);
    if (due.length === 0) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, Math.min(...due) - Date.now()));
    return () => clearTimeout(timer);
  }, [unsent, now]);

  const act = useCallback(async (capability: string, input: object) => {
    try {
      await client.invoke(capability, input as never);
      await refresh();
    } catch (error) {
      // The words stay where they are; the record says what happened, once it can be read.
      console.error(`${capability} failed`, error);
    }
  }, [client, refresh]);

  const put = useCallback((words: SteerWordsOut) => {
    claimAsMine([words.id]);
    setWords((all) => [...all.filter((u) => u.id !== words.id), { ...words, at: Date.now() }]);
    setNow(Date.now());
    void act("steer.put", words);
  }, [act, claimAsMine, setWords]);

  const views: SteerView[] = [];
  for (const r of records) {
    // Once a turn of its own carries it, it is part of the conversation like any message.
    if (r.state === "withdrawn" || (r.boundary === "turn" && r.state !== "unknown")) continue;
    const status = r.state === "waiting" || r.state === "claimed" ? "pending" : r.state === "taken" ? "applied" : r.state;
    views.push({ id: r.id, sessionId: r.sessionId, text: r.text, version: r.version, status, mine: mine.has(r.id), writtenFor: r.writtenFor ?? "native" });
  }
  for (const u of unsent) {
    if (u.sessionId !== sessionId || records.some((r) => r.id === u.id)) continue;
    views.push({ id: u.id, sessionId: u.sessionId, text: u.text, version: 0, writtenFor: u.writtenFor, status: now - u.at < UNKNOWN_AFTER_MS ? "sending" : "unknown", mine: true });
  }

  return {
    steers: views,
    put,
    /** Into a run, or (with none) to become a turn. */
    resend: useCallback((id: string, into: string) => {
      claimAsMine([id]);
      const words = unsentRef.current.find((u) => u.id === id);
      if (words) put({ ...words, into });
      else void act("steer.resend", { sessionId: sessionRef.current, id, into });
    }, [act, put, claimAsMine]),
    withdraw: useCallback((id: string, text: string) => {
      void act("steer.withdraw", { sessionId: sessionRef.current, id, text }).then(() => setWords((all) => all.filter((u) => u.id !== id)));
    }, [act, setWords]),
  };
}
