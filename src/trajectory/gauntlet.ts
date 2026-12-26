// A Gauntlet run as a trajectory, read from the run's own durable export (`gauntlet export --run <id>`). The Gauntlet
// decides what is settled; this only shows what it recorded. Workbench adds nothing to a run and never judges one.
import type { Trajectory, ThingState } from "@godspeedai/cognate-ui-astryx/trajectory";
import { Builder, finish, line, obj, str } from "./builder.ts";

type Row = Readonly<Record<string, unknown>>;
export interface GauntletExport { readonly rows: readonly Row[]; /** Lines that could not be read. */ readonly bad: number; readonly runId: string; readonly intent: string; readonly at?: number }
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
/** The Gauntlet records whole seconds. */
const time = (v: unknown): number | undefined => { const n = num(v); return n === undefined ? undefined : n * 1000; };
/** Its ledger counts money in millionths of a dollar. */
const MICRO = 1_000_000;

/** Reads an export line by line. One bad line costs that line, and is counted; it never costs the run. */
export function parseGauntlet(text: string): GauntletExport {
  const rows: Row[] = [];
  let bad = 0;
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    try { const row = obj(JSON.parse(raw)); if (str(row.record)) rows.push(row); else bad++; } catch { bad++; }
  }
  const run = rows.find((r) => r.record === "run"), id = str(run?.run_id) || str(obj(rows.find((r) => r.record === "role_invocation")?.payload).run_id);
  return { rows, bad, runId: id, intent: str(run?.intent), ...(time(run?.created_at) === undefined ? {} : { at: time(run?.created_at)! }) };
}

const END: Readonly<Record<string, readonly [ThingState, string]>> = {
  settled: ["done", "Everything asked for was settled"], blocked: ["blocked", "Blocked"], budget_exhausted: ["stopped", "The budget ran out"],
  escalated: ["blocked", "Handed to a person"], aborted: ["stopped", "Stopped"], inconclusive: ["unknown", "It could not be decided"],
};
const DONE: Readonly<Record<string, ThingState>> = { completed: "done", failed: "failed", timed_out: "failed", cancelled: "stopped" };
const ROLE: Readonly<Record<string, string>> = { builder: "Builder", critic: "Critic", verifier: "Verifier", orchestrator: "Orchestrator", scout: "Scout" };

export function gauntletState(x: GauntletExport): ThingState {
  const end = x.rows.findLast((r) => str(obj(r.body).kind) === "run_terminal");
  return end ? END[str(obj(end.body).state)]?.[0] ?? "unknown" : "unknown";
}

/** Puts a run into a trajectory. `inside` is the thing that started it, when that is known. Returns the run's own thing. */
export function putGauntlet(b: Builder, x: GauntletExport, inside: string, terms?: { claims: string[]; models: Set<string> }): string {
  const { rows } = x, events = rows.filter((r) => r.record === "event").sort((p, q) => (num(p.offset) ?? 0) - (num(q.offset) ?? 0)), payloads = (kind: string) => rows.filter((r) => r.record === kind).map((r) => ({ at: time(r.at), p: obj(r.payload) }));
  const id = `run:${x.runId}`, record = (offset?: unknown) => ({ runId: x.runId, ...(num(offset) === undefined ? {} : { eventId: `offset ${String(offset)}` }) });
  const terminal = events.findLast((e) => str(obj(e.body).kind) === "run_terminal"), [state, words] = terminal ? END[str(obj(terminal.body).state)] ?? ["unknown" as const, "It ended in a way this view does not know"] : ["unknown" as const, ""];
  const checkpoints = rows.filter((r) => r.record === "checkpoint").sort((p, q) => (num(p.seq) ?? 0) - (num(q.seq) ?? 0)), spent = obj(checkpoints.at(-1)?.budget_spent), start = x.at ?? time(events[0]?.at), last = time(events.at(-1)?.at);
  const controller = b.actor({ id: "gauntlet:controller", name: "Gauntlet", kind: "system" });
  b.thing({
    id, kind: "run", title: `Gauntlet run: ${line(x.intent, 160) || x.runId}`, state, actor: controller, inside, record: record(), ...(words ? { note: words } : {}), ...(start === undefined ? {} : { start }), ...(terminal && last !== undefined ? { end: last } : {}),
    facts: [["Rounds", String(num(spent.rounds) ?? "not known")], ["Reference", `${str(rows.find((r) => r.record === "run")?.reference_id) || "not known"}`], ["Reference digest", str(rows.find((r) => r.record === "run")?.reference_digest).slice(0, 23) || "not known"]],
  });
  if (!rows.some((r) => r.record === "run")) b.gap(`${id}:head`, "The export does not hold the start of this run.", id);
  if (!terminal) b.gap(`${id}:end`, "The export does not say how this run ended. It may still have been going when it was written.", id);
  if (x.bad) b.gap(`${id}:bad`, `${x.bad} ${x.bad === 1 ? "line" : "lines"} of the export could not be read.`, id);

  const claims = new Map(payloads("verification_record").map(({ p }) => [str(p.unit_id), str(p.claim)])), units = new Set<string>();
  for (const c of checkpoints) for (const u of Array.isArray(c.unit_states) ? c.unit_states : []) if (Array.isArray(u) && str(u[0])) units.add(str(u[0]));
  for (const unit of claims.keys()) units.add(unit);
  for (const unit of units) {
    // The export names every requirement and spells out those that were checked. The others keep their number.
    const claim = claims.get(unit);
    b.thing({ id: `requirement:${x.runId}:${unit}`, kind: "requirement", title: claim ? line(claim, 200) : `Requirement ${unit}`, note: unit, inside: id });
    b.link(id, "requires", `requirement:${x.runId}:${unit}`, "declared");
    terms?.claims.push(claim || `Requirement ${unit}`);
  }

  const unitOf = new Map<string, string>(), ended = new Map<string, { state: string; at?: number }>();
  for (const e of events) { const y = obj(e.body); if (y.kind === "unit_dispatch") unitOf.set(str(y.invocation_id), str(y.unit_id)); if (y.kind === "invocation_terminal") ended.set(str(y.invocation_id), { state: str(y.state), ...(time(e.at) === undefined ? {} : { at: time(e.at)! }) }); }
  const calls = new Map(payloads("role_invocation").map(({ p }) => [str(p.id), p])), before = new Map<string, string>();
  const spend = (at: number) => { const c = checkpoints.find((y) => (num(y.event_log_offset) ?? -1) >= at); return c ? { now: obj(c.budget_spent), was: obj(checkpoints[checkpoints.indexOf(c) - 1]?.budget_spent) } : undefined; };
  let current: string | undefined;
  for (const e of events) {
    const y = obj(e.body), at = time(e.at), offset = num(e.offset) ?? 0;
    switch (y.kind) {
      case "invocation_admitted": {
        const call = str(y.invocation_id), p = calls.get(call), role = str(p?.role) || "agent", unit = unitOf.get(call), stop = ended.get(call);
        // What closed the round is its next checkpoint; the Gauntlet writes an end of its own only for what went wrong.
        const close = events.find((z) => (num(z.offset) ?? 0) > offset && str(obj(z.body).kind) === "checkpoint_written"), model = str(p?.model), runner = str(p?.runner);
        const who = b.actor({ id: `gauntlet:${role}`, name: ROLE[role] ?? role, kind: "agent", ...(model ? { model } : {}) });
        if (model) terms?.models.add(model);
        const cost = spend(offset), tokens = cost && (num(cost.now.tokens) ?? 0) - (num(cost.was.tokens) ?? 0), usd = cost && (num(cost.now.cost_usd) ?? 0) - (num(cost.was.cost_usd) ?? 0), end = stop?.at ?? time(close?.at);
        current = b.thing({
          id: `run:${call}`, kind: "run", title: `${role === "builder" ? "" : `${ROLE[role] ?? role}, `}${role === "builder" ? "R" : "r"}ound ${String(num(p?.iteration_no) ?? "not known")}: ${unit ? line(claims.get(unit) || unit, 160) : "the run"}`,
          state: stop ? DONE[stop.state] ?? "unknown" : close ? "done" : terminal ? "unknown" : "running", actor: who, inside: id, record: record(e.offset), ...(at === undefined ? {} : { start: at }), ...(end === undefined ? {} : { end }),
          ...(tokens ? { tokens } : {}), ...(usd ? { costUsd: usd / MICRO } : {}), ...(stop && stop.state !== "completed" ? { note: `The ${ROLE[role]?.toLowerCase() ?? role} ${stop.state === "timed_out" ? "ran out of time" : stop.state}` } : {}),
          facts: [["Role", ROLE[role] ?? role], ...(runner ? [["Runner", runner] as const] : []), ["Round", String(num(p?.iteration_no) ?? "not known")], ...(str(p?.tier) ? [["Isolation", str(p?.tier)] as const] : []), ...(str(p?.permissions) ? [["Access", str(p?.permissions)] as const] : [])],
        });
        b.link(id, "delegated", current, "observed", { eventId: String(offset), ...(at === undefined ? {} : { at }) });
        if (!p) b.gap(`${current}:who`, "The export does not say who did this.", current);
        if (unit) { b.link(`requirement:${x.runId}:${unit}`, "asked", current, "observed"); const was = before.get(`${role}:${unit}`); if (was) b.link(current, "follows", was, "observed"); before.set(`${role}:${unit}`, current); }
        break;
      }
      case "evidence_produced": {
        const eid = b.thing({ id: `evidence:${x.runId}:${offset}`, kind: "evidence", title: str(y.locator).split("/").at(-1) || "Evidence", note: str(y.locator), state: "done", inside: current ?? id, record: record(offset), ...(at === undefined ? {} : { start: at, end: at }), facts: [["Content", str(y.evidence).slice(0, 23)]] });
        if (current) b.link(current, "returned", eid, "inferred", { why: "It was the work under way when this was recorded. The export does not name the maker.", ...(at === undefined ? {} : { at }) });
        break;
      }
    }
  }
  const evidence = (digest: string, until: number | undefined) => [...b.things.values()].findLast((t) => t.id.startsWith(`evidence:${x.runId}:`) && t.facts?.[0]?.[1] === digest.slice(0, 23) && (until === undefined || (t.start ?? 0) <= until));
  for (const { at, p } of payloads("verification_record")) {
    const tool = obj(p.instrument), outcome = str(p.outcome).toUpperCase(), unit = `requirement:${x.runId}:${str(p.unit_id)}`, when = time(p.produced_at) ?? at;
    const who = b.actor({ id: `gauntlet:instrument:${str(tool.name)}`, name: str(tool.name).replace(/^gauntlet-/, "") || "Instrument", kind: "system" });
    const vid = b.thing({
      id: `check:${str(p.verification_ref)}`, kind: "check", title: `Check: ${line(str(p.claim), 160) || str(p.unit_id)}`, state: outcome === "PASS" ? "done" : outcome === "FAIL" ? "failed" : "unknown", actor: who, inside: id, record: record(), note: outcome === "PASS" ? "It holds" : outcome === "FAIL" ? "It does not hold" : "It could not be decided",
      ...(when === undefined ? {} : { start: when, end: when }), facts: [["Instrument", `${str(tool.name)} ${str(tool.version)}`.trim()], ["Same answer every time", tool.deterministic === true ? "Yes" : tool.deterministic === false ? "No" : "Not known"], ["How", str(p.detail)]],
    });
    b.link(vid, outcome === "PASS" ? "supports" : outcome === "FAIL" ? "contradicts" : "checked", unit, "observed", when === undefined ? {} : { at: when });
    const seen = evidence(str(p.evidence_ref), when);
    if (seen) b.link(vid, "cites", seen.id, "observed"); else b.gap(`${vid}:evidence`, "What this check looked at is not in the export.", vid);
  }
  for (const s of rows.filter((r) => r.record === "settlement")) {
    const e = events.find((y) => num(y.offset) === num(s.event_log_offset)), at = time(e?.at), unit = str(s.unit_id);
    const sid = b.thing({ id: `settlement:${x.runId}:${unit}`, kind: "settlement", title: `Settled: ${line(claims.get(unit) || unit, 160)}`, state: "done", actor: controller, inside: id, record: record(s.event_log_offset), ...(at === undefined ? {} : { start: at, end: at }) });
    b.link(sid, "settled", `requirement:${x.runId}:${unit}`, "observed");
    if (b.things.has(`check:${str(s.verification)}`)) b.link(sid, "cites", `check:${str(s.verification)}`, "observed");
  }
  payloads("correction_selection").forEach(({ at, p }, n) => {
    const chosen = obj(p.chosen), other = (Array.isArray(p.rejected) ? p.rejected : []).map(obj), refs = Array.isArray(chosen.unit_refs) ? chosen.unit_refs.map(str) : [], next = [...b.things.values()].filter((t) => t.kind === "run" && t.inside === id && (t.start ?? 0) >= (at ?? 0) && refs.some((u) => unitOf.get(t.id.slice(4)) === u)).sort((q, r) => (q.start ?? 0) - (r.start ?? 0))[0];
    const did = b.thing({ id: `decision:${x.runId}:${n}`, kind: "decision", title: `Chose to ${line(str(chosen.summary), 80) || "go on"}`, state: "done", actor: controller, inside: id, record: record(), ...(at === undefined ? {} : { start: at, end: at }), note: other.length ? `Over ${other.length === 1 ? "one other way" : `${other.length} other ways`}` : "The only way open",
      got: [...(Array.isArray(p.trace) ? p.trace : []).map((t) => `${str(obj(t).dimension)}: ${str(obj(t).note)}`), ...other.map((o) => `Not chosen: ${str(obj(o.correction).summary) || str(o.summary)}${str(o.reason) ? `, because ${str(o.reason)}` : ""}`)].join("\n") });
    b.link(id, "decided", did, "observed", at === undefined ? {} : { at });
    if (next) b.link(did, "asked", next.id, "inferred", { why: "It is the next work on what was chosen." });
  });
  return id;
}

/** A run on its own, when nothing in Workbench started it. */
export function gauntletTrajectory(id: string, x: GauntletExport, workspace?: string): Trajectory {
  const b = new Builder(), terms = { claims: [] as string[], models: new Set<string>() };
  b.thing({ id: "purpose", kind: "purpose", title: line(x.intent, 160) || `Gauntlet run ${x.runId}`, ...(x.intent ? { sent: x.intent } : {}) });
  const run = putGauntlet(b, x, "purpose", terms);
  b.link(run, "serves", "purpose", "declared");
  const t = b.things.get(run)!;
  return finish(b, { id, title: line(x.intent, 100) || `Gauntlet run ${x.runId}`, state: t.state ?? "unknown", terms: { objective: x.intent || "Not in the export", acceptance: terms.claims, models: [...terms.models].sort(), mode: "gauntlet", ...(workspace ? { workspace } : {}) } });
}
