// What this work could leave behind. Each suggestion says what it was read from and how far that goes. Keeping one
// records it with its evidence; it does not put anything to use.
import { useCallback, useEffect, useState } from "react";
import { useCognate, useProjection } from "@godspeedai/cognate-react";
import { capabilityOf, type Candidate, type CandidateKind, type NotOffered, type Standing } from "../../trajectory/candidates.ts";
import type { ExpertState } from "../../experts/types.ts";
import type { KeptCandidate } from "../../capabilities/trajectory.ts";
import { capabilityErrorMessage } from "../models/providerCatalog.ts";

export const NAME: Readonly<Record<CandidateKind, string>> = { skill: "Way of working", expert: "Expert", team: "Team", contract: "What done means", benchmark: "Benchmark", context: "Reading list", model: "Domain model", revision: "Change to make" };
type Offered = Candidate & { readonly kept: boolean; readonly standing: Standing };
export function Reuse({ id, moved, onCanvas }: { readonly id: string; readonly moved: unknown; readonly onCanvas?: () => void }) {
  const client = useCognate(), [got, setGot] = useState<{ readonly offered: readonly Offered[]; readonly not: readonly NotOffered[]; readonly kept: readonly KeptCandidate[] }>(), [problem, setProblem] = useState(""), [busy, setBusy] = useState(""), [open, setOpen] = useState("");
  const load = useCallback(async () => { try { setGot((await client.invoke("trajectory.candidates", { id } as never)) as unknown as NonNullable<typeof got>); setProblem(""); } catch (e) { setProblem(capabilityErrorMessage(e)); } }, [client, id]);
  useEffect(() => { void load(); }, [load, moved]);
  const keep = async (c: Offered) => { setBusy(c.id); try { await client.invoke("trajectory.keep", { id, candidateId: c.id } as never); await load(); } catch (e) { setProblem(capabilityErrorMessage(e)); } setBusy(""); };
  // Put to use through what already governs it: the capability lifecycle for a way of working, the Expert library for a role.
  const caps = useProjection("workbench"), experts = useProjection("experts"), state = experts?.find((r) => r.key === "current" || r.key.endsWith("/current"))?.value as ExpertState | undefined;
  const role = (c: Offered) => `${state?.experts[c.expert?.expertId ?? ""]?.name ?? "Expert"}, narrowed`;
  const ready = (c: Offered): string => (c.kind === "skill" && caps?.some((r) => r.key.startsWith(`binding/${capabilityOf(c, id).def.id}/`)) ? "Specified as a capability. It is not in use until it was reviewed and tried." : c.expert && Object.values(state?.experts ?? {}).some((e) => e.name === role(c)) ? "Saved as an Expert." : "");
  const setUp = async (c: Offered) => {
    setBusy(c.id);
    try {
      if (c.kind === "skill") { const { def, binding } = capabilityOf(c, id); await client.invoke("skill.register", { def } as never); await client.invoke("skill.bind", { binding } as never); }
      else if (c.expert) { const from = state?.experts[c.expert.expertId]; if (!from) throw new Error("That Expert is no longer here."); const { specialization, instructions, route, contextBudget, maxSteps, budget } = from.definition; await client.invoke("expert.save", { name: role(c), specialization, instructions, route, contextBudget, maxSteps, ...(budget ? { budget } : {}), tools: c.expert.tools } as never); }
      setProblem("");
    } catch (e) { setProblem(capabilityErrorMessage(e)); }
    setBusy("");
  };
  if (!got) return <div className="tjl-empty" role={problem ? "alert" : "status"}><p>{problem || "Looking for what could be used again…"}</p></div>;
  const elsewhere = got.kept.filter((k) => k.trajectoryId !== id);
  return (
    <div className="obs-reuse">
      {problem && <p role="alert" className="tj-problem">{problem}</p>}
      {got.offered.length === 0 && <div className="tjl-empty"><b>Nothing to keep yet</b><p>Not enough was recorded to say what could be used again.</p></div>}
      <ul>{got.offered.map((c) => (
        <li key={c.id}>
          <div className="obs-offer"><div><small>{NAME[c.kind]}</small><b>{c.title}</b><p>{c.why}</p><p className="tj-quiet">{c.standing.words}</p>{ready(c) && <p role="status">{ready(c)}</p>}</div>
            <div className="tj-acts"><button type="button" aria-expanded={open === c.id} onClick={() => setOpen(open === c.id ? "" : c.id)}>{open === c.id ? "Hide" : "Read"}</button>{c.kept && onCanvas && <button type="button" onClick={onCanvas}>Open the canvas</button>}{c.kept && !ready(c) && (c.kind === "skill" || c.expert) && <button type="button" disabled={!!busy} onClick={() => void setUp(c)}>{c.kind === "skill" ? "Specify as a capability" : "Save as an Expert"}</button>}{c.kept ? <span className="obs-kept" role="status">Kept</span> : <button type="button" disabled={!!busy} onClick={() => void keep(c)}>{busy === c.id ? "Keeping…" : "Keep"}</button>}</div></div>
          {open === c.id && <pre tabIndex={0} aria-label={c.title}>{c.body}</pre>}
        </li>
      ))}</ul>
      {got.not.length > 0 && <details><summary>Why nothing else is offered</summary><ul className="obs-not">{got.not.map((n, i) => <li key={i}><b>{NAME[n.kind]}</b> {n.why}</li>)}</ul></details>}
      {elsewhere.length > 0 && <details><summary>{`Kept from other work (${elsewhere.length})`}</summary><ul className="obs-not">{elsewhere.map((k) => <li key={k.id}><b>{k.title}</b> {k.why}</li>)}</ul></details>}
    </div>
  );
}

/** Something kept, as the canvas shows it: what it is, what it says, and the work it was read from. */
export function KeptItem({ kept, onOpen }: { readonly kept: KeptCandidate; readonly onOpen: (trajectoryId: string) => void }) {
  return <div className="obs-kept-item"><small>{NAME[kept.kind]}</small><b>{kept.title}</b><p>{kept.why}</p><pre>{kept.body}</pre><button type="button" onClick={() => onOpen(kept.trajectoryId)}>See the work it came from</button></div>;
}
