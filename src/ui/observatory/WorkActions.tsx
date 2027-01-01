// What a person can do about work given to an Expert, where they are looking at it. Each button is a Team capability
// with its own checks: nothing here decides whether it is allowed.
import { useState } from "react";
import { useContinuations, useCognate } from "@godspeedai/cognate-react";
import type { Thing } from "@godspeedai/cognate-ui-astryx/trajectory";
import type { Assignment, ExpertState } from "../../experts/types.ts";
import { capabilityErrorMessage } from "../models/providerCatalog.ts";

const LIVE = ["queued", "running", "waiting"];
export function WorkActions({ assignment: a, state }: { readonly assignment: Assignment | undefined; readonly state: ExpertState | undefined }) {
  const client = useCognate(), [words, setWords] = useState(""), [busy, setBusy] = useState(""), [said, setSaid] = useState<{ readonly bad?: boolean; readonly text: string }>(), [asking, setAsking] = useState<"message" | "accept" | "revision">();
  if (!a || !state) return null;
  const live = LIVE.includes(a.status), root = !a.parentId, name = state.experts[a.expertId]?.name ?? a.expertId;
  const under = Object.values(state.assignments).filter((x) => x.parentId === a.id && (x.parentAttempt ?? 1) === a.attempt);
  const act = async (what: string, work: () => Promise<unknown>, done: string) => {
    setBusy(what); setSaid(undefined);
    try { await work(); setSaid({ text: done }); setAsking(undefined); setWords(""); } catch (e) { setSaid({ bad: true, text: capabilityErrorMessage(e) }); }
    setBusy("");
  };
  const call = (capability: string, input: Record<string, unknown>) => client.invoke(capability, { requestId: crypto.randomUUID(), ...input } as never);
  const send = () => act("message", () => call("team.inbox.send", { assignmentId: a.id, text: words }), `${name} reads this at the next step.`);
  // A review names what it rests on: the returned work under this objective, and what each check ran.
  const evidence = [a, ...under].flatMap((x) => (x.handoff?.runId ? [`run:${x.handoff.runId}`] : []));
  const settle = (accepted: boolean) => act("settle", async () => {
    if (!a.review || a.review.verdict !== (accepted ? "accept" : "revision")) await call("team.review", { assignmentId: a.id, verdict: accepted ? "accept" : "revision", rationale: words, evidence });
    await call("team.settle", { assignmentId: a.id, decision: accepted ? "accepted" : "revision", rationale: words, evidence });
  }, accepted ? "Accepted." : "Sent back.");
  return (
    <div className="obs-act">
      <div className="tj-acts">
        {live && a.teamId && a.status !== "queued" && <button type="button" onClick={() => setAsking(asking === "message" ? undefined : "message")} aria-expanded={asking === "message"}>{`Message ${name}`}</button>}
        {live && <button type="button" disabled={!!busy} onClick={() => void act("stop", () => call("team.cancel", { assignmentId: a.id, attempt: a.attempt }), root ? "Stopped, with everything given out under it." : "Stopped.")}>{busy === "stop" ? "Stopping…" : "Stop"}</button>}
        {!live && root && a.handoff && a.humanDecision?.decision !== "accepted" && <button type="button" onClick={() => setAsking(asking === "accept" ? undefined : "accept")} aria-expanded={asking === "accept"}>Accept…</button>}
        {!live && root && a.handoff && !a.humanDecision && <button type="button" onClick={() => setAsking(asking === "revision" ? undefined : "revision")} aria-expanded={asking === "revision"}>Send back…</button>}
        {(a.status === "failed" || a.status === "cancelled") && root && <button type="button" disabled={!!busy || a.attempt >= 3} title={a.attempt >= 3 ? "This was tried three times. Give a new objective instead." : undefined} onClick={() => void act("retry", () => call("team.retry", { assignmentId: a.id, attempt: a.attempt, surface: "workbench" }), "Trying again. The earlier try stays on record.")}>Try again</button>}
      </div>
      {asking && (
        <form onSubmit={(e) => { e.preventDefault(); if (words.trim()) void (asking === "message" ? send() : settle(asking === "accept")); }}>
          <textarea autoFocus rows={3} value={words} onChange={(e) => setWords(e.target.value)} aria-label={asking === "message" ? `Message to ${name}` : "Why"} placeholder={asking === "message" ? "What should they know?" : asking === "accept" ? "What you saw that makes this right" : "What has to change"} />
          <div><button type="submit" className="is-main" disabled={!words.trim() || !!busy}>{busy ? "Sending…" : asking === "message" ? "Send" : asking === "accept" ? "Accept" : "Send back"}</button><button type="button" onClick={() => setAsking(undefined)}>Cancel</button></div>
        </form>
      )}
      {said && <p role={said.bad ? "alert" : "status"} className={said.bad ? "tj-problem" : "tj-quiet"}>{said.text}</p>}
    </div>
  );
}

/** The answer to a step that waits for a person, given where the question is seen. A question SEA-Forge asked goes back to
 *  SEA-Forge. One that Workbench asked, by its own limits or by a rule in force, goes on in the run that waits. */
export function Answer({ thing }: { readonly thing: Thing }) {
  const client = useCognate(), [busy, setBusy] = useState(false), [said, setSaid] = useState<{ readonly bad?: boolean; readonly text: string }>(), approvalId = thing.facts?.find(([k]) => k === "Approval")?.[1];
  const { open, resolve } = useContinuations(thing.state === "waiting" && !approvalId ? thing.record?.runId : undefined), step = thing.facts?.find(([k]) => k === "Call")?.[1];
  // Only the question shown here is answered here. The run may already wait with another one.
  const wait = open.find((c) => c.type === "tool-approval" && step !== undefined && (c.payload as { readonly toolCallId?: unknown } | undefined)?.toolCallId === step);
  if (thing.state !== "waiting" || (!approvalId && !wait && !said)) return null;
  const answer = async (resolution: "approved" | "rejected") => {
    setBusy(true); setSaid(undefined);
    try { if (approvalId) await client.invoke("governance.approval.resolve", { approvalId, resolution } as never); else await resolve(wait!.id, "resume", { approved: resolution === "approved" }); setSaid({ text: resolution === "approved" ? "Allowed. The work goes on." : "Refused. The agent is told, and goes on without it." }); } catch (e) { setSaid({ bad: true, text: capabilityErrorMessage(e) }); }
    setBusy(false);
  };
  return (
    <div className="obs-act">
      <p>Nothing has happened yet. The work waits for your answer.</p>
      <form onSubmit={(e) => { e.preventDefault(); void answer("approved"); }}><div><button type="submit" className="is-main" disabled={busy || (!!said && !said.bad)}>Allow this once</button><button type="button" disabled={busy || (!!said && !said.bad)} onClick={() => void answer("rejected")}>Refuse</button></div></form>
      {said && <p role={said.bad ? "alert" : "status"} className={said.bad ? "tj-problem" : "tj-quiet"}>{said.text}</p>}
    </div>
  );
}
