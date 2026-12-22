// What became of a steer is read from its run's record, never from what this page happens to have seen: the run records
// each steer it takes up by id, before the event that ends it.
import { useCallback, useEffect, useRef, useState } from "react";
import type { CognateClient } from "@godspeedai/cognate-client";
import { markConsumed, settleRun, type SteerAttempt } from "../steerQueue.ts";

/** Kept for the tab, so a reload does not lose a steer whose fate is not yet known. */
const KEY = "cognate.steers";
/** How long a run that is over may take to show its record before the person is told it is not known. */
const UNKNOWN_AFTER_MS = 8_000;
const RUN_ENDED = new Set(["run.completed", "run.failed", "run.cancelled"]);

const open = (a: SteerAttempt): boolean => a.status === "pending" || a.status === "unknown";

function load(): readonly SteerAttempt[] {
  try {
    return JSON.parse(sessionStorage.getItem(KEY) ?? "[]") as SteerAttempt[];
  } catch {
    return [];
  }
}

export function useSteerRecord(options: {
  readonly client: CognateClient;
  /** Whether the attempt's run is still going, so that no verdict is expected yet. */
  readonly isLive: (attempt: SteerAttempt) => boolean;
  /** The run ended and its record does not show these as taken up. */
  readonly onUnused: (attempts: readonly SteerAttempt[]) => void;
}) {
  const [attempts, setAttempts] = useState(load);
  const ref = useRef(attempts);
  const set = useCallback((next: readonly SteerAttempt[]) => {
    if (next === ref.current) return;
    ref.current = next;
    setAttempts(next);
    try {
      sessionStorage.setItem(KEY, JSON.stringify(next.filter((a) => open(a) || a.status === "applied")));
    } catch { /* no storage: the attempts last as long as the page */ }
  }, []);
  const onUnused = useRef(options.onUnused);
  onUnused.current = options.onUnused;

  const { client } = options;
  const watched = useRef(new Map<string, () => void>());
  useEffect(() => {
    for (const { runId } of attempts.filter(open)) {
      if (watched.current.has(runId)) continue;
      watched.current.set(runId, () => {});
      // The run's events from its first one: those already committed come first.
      watched.current.set(runId, client.subscribe({ runId }, (event) => {
        // An attempt marked unknown is settled like a pending one once the record can be read.
        const asPending = ref.current.map((a) => (a.runId === runId && a.status === "unknown" ? { ...a, status: "pending" as const } : a));
        if (event.eventType === "workbench.steer.consumed") {
          const ids = (event.payload as { readonly ids?: readonly string[] }).ids ?? [];
          const next = markConsumed(asPending, ids);
          if (next !== asPending) set(next);
        } else if (RUN_ENDED.has(event.eventType)) {
          const { attempts: settled, unapplied } = settleRun(asPending, runId);
          if (unapplied.length === 0) return;
          set(settled);
          onUnused.current(unapplied);
        }
      }));
    }
  }, [attempts, client, set]);
  useEffect(() => () => { for (const stop of watched.current.values()) stop(); watched.current.clear(); }, [client]);

  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const { isLive } = options;
  useEffect(() => {
    for (const attempt of attempts) {
      // A write the server never acknowledged is in doubt whatever its run is doing.
      const waiting = attempt.status === "pending" && (!attempt.accepted || !isLive(attempt));
      const timer = timers.current.get(attempt.id);
      if (waiting && timer === undefined) {
        timers.current.set(attempt.id, setTimeout(() => {
          timers.current.delete(attempt.id);
          set(ref.current.map((a) => (a.id === attempt.id && a.status === "pending" ? { ...a, status: "unknown" as const } : a)));
        }, UNKNOWN_AFTER_MS));
      } else if (!waiting && timer !== undefined) {
        clearTimeout(timer);
        timers.current.delete(attempt.id);
      }
    }
  });
  useEffect(() => () => { for (const timer of timers.current.values()) clearTimeout(timer); timers.current.clear(); }, []);

  return {
    attempts,
    add: useCallback((attempt: SteerAttempt) => set([...ref.current, attempt]), [set]),
    /** The server has the write; `again` when the person sent an attempt in doubt a second time. */
    accept: useCallback((id: string) => set(ref.current.map((a) => (a.id === id ? { ...a, accepted: true } : a))), [set]),
    again: useCallback((id: string) => set(ref.current.map((a) => (a.id === id ? { ...a, status: "pending" as const, accepted: false } : a))), [set]),
    /** The person has decided about it: send again, or discard. */
    drop: useCallback((id: string) => set(ref.current.filter((a) => a.id !== id)), [set]),
  };
}
