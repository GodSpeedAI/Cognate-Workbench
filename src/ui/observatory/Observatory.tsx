// The Trajectory view: every piece of work on record, and one of them opened. It reads through `trajectory.*` and changes
// nothing by looking. What a person can do here goes through the same capabilities as everywhere else.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useCognate, useProjection } from "@godspeedai/cognate-react";
import { TrajectoryList, TrajectoryView, type TrajectoryTab } from "@godspeedai/cognate-ui-astryx/trajectory-view";
import { type Link, type Thing, type Trajectory, type TrajectorySummary } from "@godspeedai/cognate-ui-astryx/trajectory";
import type { ExpertState } from "../../experts/types.ts";
import { capabilityErrorMessage } from "../models/providerCatalog.ts";
import { Answer, WorkActions } from "./WorkActions.tsx";
import { Reuse } from "./Reuse.tsx";
import { ExportMenu } from "./ExportMenu.tsx";
import { ChainStrip } from "../assurance/Chain.tsx";
import type { Chain } from "../../trajectory/chain.ts";

/** Waits until things have been quiet for a moment: a running agent records many events a second. It never waits long, because
 *  other work may keep the records busy for hours. */
function useQuiet<T>(value: T, ms: number): T {
  const [seen, setSeen] = useState(value);
  const since = useRef(0);
  useEffect(() => { const now = Date.now(); if (!since.current) since.current = now; const timer = setTimeout(() => { since.current = 0; setSeen(value); }, Math.max(0, Math.min(ms, since.current + ms * 4 - now))); return () => clearTimeout(timer); }, [value, ms]);
  return seen;
}

export function Observatory({ id, onPick, openFile, openSession, openAssignment, openTask, openAssurance, fork, onCanvas }: {
  readonly id: string | undefined;
  readonly onPick: (id: string | undefined) => void;
  readonly openFile: (path: string, workspaceId: string | undefined) => void;
  readonly openSession: (sessionId: string) => void;
  readonly openAssignment: (assignmentId: string) => void;
  readonly openTask: (taskId: string) => void;
  readonly openAssurance: (at: string) => void;
  readonly fork: (sessionId: string, beforeRunId: string, words: string) => void;
  /** Opens the canvas, where what was kept can be placed and carried on to an artifact. */
  readonly onCanvas: () => void;
}) {
  const client = useCognate(), trace = useProjection("session-trace"), experts = useProjection("experts"), bench = useProjection("workbench");
  const state = useMemo(() => experts?.find((r) => r.key === "current" || r.key.endsWith("/current"))?.value as ExpertState | undefined, [experts]);
  const moved = useQuiet(useMemo(() => ({ trace, experts, bench }), [trace, experts, bench]), 500);
  const [all, setAll] = useState<readonly TrajectorySummary[]>(), [t, setT] = useState<Trajectory>(), [chain, setChain] = useState<Chain>(), [problem, setProblem] = useState(""), [again, setAgain] = useState(0), [tab, setTab] = useState<TrajectoryTab>("story");
  const wanted = useRef(id);
  wanted.current = id;
  const whole = useCallback(async (which: string) => (await client.invoke("trajectory.read", { id: which } as never)) as unknown as { trajectory: Trajectory; chain: Chain }, [client]);
  const read = useCallback(async (which: string) => (await whole(which)).trajectory, [whole]);
  useEffect(() => {
    let on = true;
    client.invoke("trajectory.list", {} as never).then((r) => on && setAll((r as unknown as { trajectories: TrajectorySummary[] }).trajectories), (e) => on && !id && setProblem(capabilityErrorMessage(e)));
    return () => { on = false; };
  }, [client, moved, again, id]);
  useEffect(() => {
    if (!id) { setT(undefined); setProblem(""); return; }
    let on = true;
    whole(id).then((next) => { if (on) { setT(next.trajectory); setChain(next.chain); setProblem(""); } }, (e) => { if (on && wanted.current === id) setProblem(capabilityErrorMessage(e)); });
    return () => { on = false; };
  }, [id, moved, again, whole]);

  const open = useCallback((where: NonNullable<Thing["open"]>) => {
    if (where.kind === "file") openFile(where.ref, t?.terms.workspace);
    else if (where.kind === "conversation") openSession(where.ref);
    else if (where.kind === "assignment") openAssignment(where.ref);
    else if (where.kind === "assurance") openAssurance(where.ref);
    else openTask(where.ref);
  }, [t, openFile, openSession, openAssignment, openTask, openAssurance]);
  const correct = useCallback(async (link: Link, verdict: "confirmed" | "rejected") => {
    try { await client.invoke("trajectory.correct", { id: wanted.current, linkId: link.id, verdict } as never); setAgain((n) => n + 1); } catch (e) { throw new Error(capabilityErrorMessage(e)); }
  }, [client]);
  const step = useCallback(async (record: NonNullable<Thing["record"]>) => (await client.invoke("trajectory.step", record as never)) as unknown as { sent?: string; got?: string }, [client]);

  if (!id) return <TrajectoryList all={all} problem={problem} onPick={onPick} retry={() => { setProblem(""); setAgain((n) => n + 1); }} />;
  const now = t?.id === id ? t : undefined;
  return (
    <div className="observatory">
      <nav className="obs-back"><button type="button" onClick={() => onPick(undefined)}>All trajectories</button>{now && <span>{id?.startsWith("assignment:") && <button type="button" onClick={() => openAssurance(`work:${id.slice("assignment:".length)}`)}>Check it</button>}<ExportMenu id={id} /></span>}</nav>
      {now && chain?.id === id && !id.startsWith("check:") && <ChainStrip chain={chain} />}
      <TrajectoryView
        trajectory={now} loading={!now && !problem} problem={now ? "" : problem} retry={() => { setProblem(""); setAgain((n) => n + 1); }}
        {...(all ? { all } : {})} read={read} open={open} step={step} correct={correct} tab={tab} onTab={setTab}
        fork={(x) => { const talk = id.startsWith("session:") ? id.slice(8) : now?.things.find((y) => y.id === x.inside && y.kind === "conversation")?.id.slice(8); if (talk && x.record?.runId) fork(talk, x.record.runId, x.sent ?? ""); }}
        act={(x) => (x.id.startsWith("assignment:") ? <WorkActions assignment={state?.assignments[x.id.slice(11)]} state={state} /> : x.kind === "decision" ? <Answer key={x.id} thing={x} /> : null)}
        reuse={now && <Reuse id={id} moved={moved} onCanvas={onCanvas} />}
      />
    </div>
  );
}
