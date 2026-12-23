// What a person sees of steps handed over from Horizon: where each came from and the way back, the list
// of them beside the sessions, and the `#handoffs/…` link that opens the place where the work is.
import { useCognate, useProjection } from "@godspeedai/cognate-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { handoffOrigin, type HandoffOrigin } from "../../assignments/handoffOrigin.ts";
import type { HandoffState } from "../../assignments/handoffState.ts";
import type { HandoffStatus } from "../../capabilities/caseHandoffStatus.ts";
import type { ExpertState } from "../../experts/types.ts";
import { parseHandoffHash, stepOfAssignment, type HandoffLink } from "../handoffLink.ts";

export const HANDOFF_STATE_WORDS: Record<HandoffState, string> = {
  "not-found": "Not found",
  queued: "Waiting to start",
  working: "Working",
  waiting: "Waiting for you",
  answered: "Answered",
  failed: "Failed",
  stopping: "Stopping",
  cancelled: "Cancelled",
  uncertain: "Outcome not known",
};

export function HandoffOriginBanner({ origin }: { readonly origin: unknown }) {
  const safe = handoffOrigin(origin);
  const shown = useRef<HTMLDivElement>(null);
  // A link from Horizon lands on the step's own words, not at the top of a long page.
  useEffect(() => { shown.current?.scrollIntoView?.({ block: "start" }); }, [safe?.stepTitle]);
  if (!safe) return null;
  return (
    <div className="handoff-origin" ref={shown}>
      <p>Step from Horizon: <strong>{safe.caseTitle || "Case"}</strong> / <strong>{safe.stepTitle}</strong></p>
      {safe.returnUrl && <a href={safe.returnUrl} rel="noreferrer">Back to the case{safe.caseTitle ? ` “${safe.caseTitle}”` : ""}<span> ({new URL(safe.returnUrl).host})</span></a>}
    </div>
  );
}

/** The banner for a session that was admitted to do a handed-over step. */
export function SessionHandoffOrigin({ sessionId }: { readonly sessionId: string | undefined }) {
  const rows = useProjection("session-assignment-bindings");
  const origin = rows?.map((row) => row.value as unknown as { sessionId?: string; origin?: HandoffOrigin }).find((row) => sessionId && row.sessionId === sessionId)?.origin;
  return <HandoffOriginBanner origin={origin} />;
}

type Invoke = (capability: string, input: never) => Promise<unknown>;

async function readStatuses(client: { invoke: Invoke }, handoffs: readonly HandoffLink[]): Promise<HandoffStatus[]> {
  return ((await client.invoke("case.handoff.status", { handoffs } as never)) as { handoffs: HandoffStatus[] }).handoffs;
}

const ENDED: ReadonlySet<HandoffState> = new Set(["answered", "failed", "cancelled"]);

/** Steps an expert was given. A step given to a session is already in the session list, under its own name. */
export function HandoffList({ onOpen }: { readonly onOpen: (conversationId: string) => void }) {
  const client = useCognate();
  const rows = useProjection("experts");
  const state = rows?.find((row) => row.key === "current")?.value as unknown as ExpertState | undefined;
  const steps = useMemo(
    () => Object.values(state?.assignments ?? {})
      .flatMap((assignment) => {
        const step = stepOfAssignment(assignment.id);
        const origin = handoffOrigin(assignment.execution.origin);
        return step && origin ? [{ ...step, origin, id: assignment.id, conversationId: assignment.conversationId, status: assignment.status }] : [];
      })
      .reverse()
      .slice(0, 50),
    [state],
  );
  const [states, setStates] = useState<Record<string, HandoffState>>({});
  const seen = steps.map((step) => `${step.id}:${step.status}`).join("|");
  useEffect(() => {
    if (steps.length === 0) return;
    let live = true;
    readStatuses(client as unknown as { invoke: Invoke }, steps.map(({ caseId, planItemId }) => ({ caseId, planItemId }))).then(
      (read) => { if (live) setStates(Object.fromEntries(read.map((entry) => [`assign:${entry.caseId}:${entry.planItemId}`, entry.state]))); },
      // The list still names the steps; their state is simply not shown.
      () => { if (live) setStates({}); },
    );
    return () => { live = false; };
  }, [client, seen]);
  if (steps.length === 0) return null;
  // What has ended needs nothing here: it folds away, so the sessions below stay in view.
  const ended = steps.filter((step) => ENDED.has(states[step.id]!));
  const list = (some: typeof steps) => (
    <ul>
      {some.map((step) => (
        <li key={step.id}>
          <button type="button" onClick={() => onOpen(step.conversationId)}>
            <span className="handoff-list-title">{step.origin.stepTitle}</span>
            <span className="handoff-list-state">{states[step.id] ? HANDOFF_STATE_WORDS[states[step.id]!] : ""}</span>
          </button>
        </li>
      ))}
    </ul>
  );
  return (
    <section className="handoff-list" aria-label="Steps from Horizon">
      <h2>Steps from Horizon</h2>
      {ended.length < steps.length && list(steps.filter((step) => !ended.includes(step)))}
      {ended.length > 0 && <details><summary>{ended.length} ended</summary>{list(ended)}</details>}
    </section>
  );
}

/** Follows `#handoffs/<case>/<step>` to the session or conversation doing it; says so when there is none. */
export function useHandoffLink(open: { readonly session: (sessionId: string) => void; readonly conversation: (conversationId: string) => void }): string | undefined {
  const client = useCognate();
  const [missing, setMissing] = useState<string>();
  const opener = useRef(open);
  opener.current = open;
  useEffect(() => {
    let latest = "";
    const apply = async () => {
      const hash = window.location.hash;
      const link = parseHandoffHash(hash);
      latest = hash;
      setMissing(undefined);
      if (!link) return;
      try {
        const [entry] = await readStatuses(client as unknown as { invoke: Invoke }, [link]);
        if (latest !== hash) return;
        if (!entry?.place) setMissing("That step was not found in this Workbench.");
        else if ("sessionId" in entry.place) opener.current.session(entry.place.sessionId);
        else opener.current.conversation(entry.place.conversationId);
      } catch {
        if (latest === hash) setMissing("That step could not be opened. Reload to try again.");
      }
    };
    void apply();
    window.addEventListener("hashchange", apply);
    return () => window.removeEventListener("hashchange", apply);
  }, [client]);
  return missing;
}
