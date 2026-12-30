// Reads one trajectory out of the durable records: a conversation, an Expert's objective with everything delegated
// under it, or a Task with all work done for it. This is a read. It writes nothing, starts nothing and guesses nothing
// silently: what is not recorded becomes a gap, and what is worked out says so on its link.
import { WITHDRAWN } from "../auth/live.ts";
import type { StoredEvent } from "@godspeedai/cognate-events";
import type { Caller, RunView, RuntimeService } from "@godspeedai/cognate-runtime-api";
import type { Actor, Basis, Gap, Link, LinkKind, Thing, ThingState, Trajectory, TrajectorySummary } from "@godspeedai/cognate-ui-astryx/trajectory";
import { sessionRuns } from "../capabilities/sessionRuns.ts";
import type { Assignment, ExpertState } from "../experts/types.ts";
import type { SubagentRow } from "../projections/subagents.ts";
import { gauntletState, gauntletTrajectory, putGauntlet } from "./gauntlet.ts";
import type { GauntletSource, Place } from "./gauntletSource.ts";
import { redact } from "../workbench/gitReview.ts";
import { Builder, cut, finish, line, ms, obj, say, str, type TrajectoryCorrection } from "./builder.ts";
export type { TrajectoryCorrection } from "./builder.ts";
import type { EvidenceEntry } from "../workbench/types.ts";
import type { TaskRecord } from "../workbench/state.ts";
import type { CheckRow } from "../assurance/standing.ts";
import { LEVEL_WORDS, STANDING_WORDS } from "../assurance/words.ts";
import type { Standing, Verdict } from "../assurance/types.ts";
import type { TerminalCommand } from "../capabilities/terminal.ts";
import { findHarness } from "../agents/harness/catalog.ts";

/** Tools in the words of what they do. */
const TOOL: Readonly<Record<string, string>> = {
  read: "Read", edit: "Edit", write: "Write", bash: "Run a command", run_code: "Run code", team_delegate: "Give out work", team_message: "Send a message", team_member: "Adjust team workers", team_ask: "Ask another team", organization_overview: "Look at the organization", expert_return: "Return the result",
  expert_memory_read: "Look in memory", expert_memory_write: "Keep in memory", subagent: "Start a subagent", web_fetch: "Open a web page", web_search: "Search the web",
};
/** A failure as a person would say it, out of the envelope the runtime puts around it. */
export function plain(error: string): string {
  const refused = /\{"kind":"denied".*\}/s.exec(error)?.[0];
  if (refused) try {
    const { reason, message, policyId } = JSON.parse(refused) as { readonly reason?: unknown; readonly message?: unknown; readonly policyId?: string };
    const why = str(reason) || str(message);
    // Without an answer from the one who decides, nothing goes ahead. That is not the same as a no.
    const silent = /^sea-forge unreachable: (.*)$/s.exec(why)?.[1];
    if (silent) return `Stopped, because SEA-Forge could not be asked: ${silent}`;
    return `${policyId === "sea-forge" ? "SEA-Forge" : "A rule here"} did not allow this${why ? `: ${why}` : ""}`;
  } catch { /* told the ordinary way below */ }
  const message = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(error)?.[1];
  let words = error;
  if (message) try { words = JSON.parse(`"${message}"`) as string; } catch { /* keep the whole text */ }
  return words.replace(/^(?:Error: )+/, "").replace(/^Invocation of \S+ failed: /, "");
}

/** A Gauntlet run Workbench started, as the `workbench` projection keeps it. */
interface StartedRun { readonly id: string; readonly caseId?: string; readonly workspacePath?: string; readonly assignmentId?: string; readonly runId?: string; readonly gauntletRunId?: string; readonly intent?: string; readonly tokensSpent?: number; readonly costUsd?: number; readonly outcome?: string; readonly cause?: string; readonly at?: string; readonly end?: string }
const startedState = (s: StartedRun): ThingState => (!s.outcome ? "running" : s.outcome === "ok" ? "done" : s.outcome === "failed" || s.outcome === "spawn-refused" ? "failed" : "unknown");

/** A conversation as the `sessions` projection keeps it. */
interface SessionRow { readonly id: string; readonly workspaceId: string; readonly title: string; readonly lastStatus?: string; readonly updatedAt?: string; readonly archived?: boolean }

const WHOLE = 65_536;
const PERSON = "person:operator", AGENT = "agent:workbench";


/** Commands whose only purpose is to look at the result of work. Their meaning is read off the command, so it is inferred. */
const CHECK = /(?:^|[\s;&|(])(?:bun (?:run )?(?:test|typecheck)|npm (?:t|test|run (?:test|lint|typecheck))|pnpm (?:test|lint)|yarn (?:test|lint)|pytest|python3? -m (?:pytest|unittest)|cargo (?:test|clippy|check)|go (?:test|vet)|just (?:test|check|verify)[\w-]*|make (?:test|check)|vitest|jest|tsc|eslint|ruff|mypy|node --test)(?=$|[\s;&|)])/;
const RUN_STATE: Readonly<Record<string, ThingState>> = { completed: "done", failed: "failed", cancelled: "stopped", running: "running", waiting: "blocked", queued: "waiting" };
const WORK_STATE: Readonly<Record<Assignment["status"], ThingState>> = { queued: "waiting", running: "running", waiting: "blocked", completed: "done", failed: "failed", cancelled: "stopped", "reconciliation-required": "blocked" };


type Work = { readonly run: RunView; readonly actor: string; readonly inside: string; readonly title?: string; readonly workspaceId?: string };
const fileId = (workspaceId: string | undefined, path: string): string => `file:${workspaceId ?? ""}:${path}`;
/** A path as the workspace names it, whichever way the tool was given it. */
const pathOf = (v: unknown): string => str(v).replace(/^\/workspace\//, "").replace(/^\.\//, "");

async function readRun(b: Builder, service: RuntimeService, caller: Caller, work: Work): Promise<void> {
  const { run, workspaceId } = work, id = `run:${run.runId}`;
  let actor = work.actor;
  const events: StoredEvent[] = [];
  for await (const event of service.events(caller, { runId: run.runId })) events.push(event);
  const first = events[0], last = events.at(-1);
  if (last) b.through = Math.max(b.through, last.position);
  const ended = events.findLast((e) => ["run.completed", "run.failed", "run.cancelled"].includes(e.eventType));
  const state = RUN_STATE[run.status] ?? "unknown";
  b.thing({
    id, kind: "run", title: work.title ?? "Work", state, actor, inside: work.inside, record: { runId: run.runId },
    ...(first ? { start: ms(first.recordedAt) } : {}), ...(ended ? { end: ms(ended.recordedAt) } : {}),
    ...(run.error ? { note: line(plain(run.error)) } : {}),
    facts: [["Agent", run.agent], ["Correlation", run.correlationId], ["Started by", run.startedBy], ...(ended?.eventType === "run.cancelled" && (ended.payload as { reason?: unknown } | null)?.reason === WITHDRAWN && (ended.metadata as { cancelledBy?: unknown } | null)?.cancelledBy !== run.startedBy ? [["Access", "Withdrawn"] as const] : [])],
  });
  b.link(work.inside, "performed", id, "observed", { eventId: first?.eventId, at: ms(first?.recordedAt) });
  // A message has no event of its own: it is as old as the run it started.
  const asked = b.things.get(work.inside);
  if (asked?.kind === "message" && first) b.thing({ ...asked, start: ms(first.recordedAt), end: ms(first.recordedAt) });
  if (!first) b.gap(`${id}:empty`, "This run has no recorded events.", id);
  else if (!ended && !["running", "waiting", "queued"].includes(run.status)) b.gap(`${id}:end`, "The end of this run was not recorded.", id);

  const rules: (() => void)[] = [], steps = new Map<string, string>(), given = new Map<string, Record<string, unknown>>();
  let before = ms(first?.recordedAt), asks = 0;
  for (const e of events) {
    const at = ms(e.recordedAt), p = obj(e.payload), record = { runId: run.runId, eventId: e.eventId };
    const kindOf = (e.eventType.startsWith("tool.call.") ? str(p.toolCallId) : "") || e.eventId;
    if (e.erasure) { b.gap(`${e.eventId}:erased`, "One step was erased, and only the fact that it existed is left.", id); continue; }
    switch (e.eventType) {
      case "session.turn.started": before = at; break;
      case "harness.session.recorded": {
        // Which outside agent did the work is told by the run itself, not by what the conversation uses today.
        const outside = str(p.harnessId);
        actor = b.actor({ id: `harness:${outside}`, name: findHarness(outside)?.label ?? outside, kind: "agent" });
        b.thing({ ...b.things.get(id)!, actor }); break;
      }
      case "run.invocation": {
        // An Expert's call carries its frozen route beside the request.
        const given = obj(p.input), input = given.request ? obj(given.request) : given, result = obj(p.result), failure = obj(p.failure);
        // Only calls to a model carry messages. Other recorded calls are Workbench's own bookkeeping.
        if (!Array.isArray(input.messages) || !("tools" in input)) break;
        const usage = obj(result.usage), said = str(obj(result.message).content), calls = Array.isArray(result.toolCalls) ? result.toolCalls : [], failed = Object.keys(failure).length > 0;
        const rid = `request:${e.eventId}`, model = str(result.model), known = typeof usage.inputTokens === "number";
        if (model) b.actor({ ...b.actors.get(actor)!, model });
        b.thing({
          id: rid, kind: "request", title: failed ? "The model did not answer" : said ? line(said, 90) : calls.length ? `Chose ${calls.map((c) => str(obj(c).name)).join(", ")}` : "Empty answer",
          state: failed ? "failed" : "done", start: before, end: at, actor, inside: id, record,
          ...(failed ? { note: line(str(failure.message)) } : {}),
          ...(known ? { tokensIn: usage.inputTokens as number, tokensOut: Number(usage.outputTokens ?? 0) } : {}),
          ...(typeof obj(result.accounting).configuredCostUsd === "number" ? { costUsd: obj(result.accounting).configuredCostUsd as number } : {}),
          sent: cut(say(obj(input.messages.at(-1)).content)), got: cut([said, ...calls.map((c) => `${str(obj(c).name)}(${say(obj(c).arguments)})`)].filter(Boolean).join("\n\n")),
          facts: [["Answer", String(++asks)], ...(model ? [["Model", model] as const] : []), ["Messages sent", String(input.messages.length)]],
        });
        b.link(id, "used", rid, "observed", { eventId: e.eventId, at });
        if (!known && !failed) b.gap(`${id}:usage`, "The model did not report how many tokens it used.", id);
        before = at; break;
      }
      case "tool.call.started": {
        const args = obj(p.args), tool = str(p.tool), command = str(args.command) || str(args.code), check = tool === "bash" && CHECK.test(command), tid = `${check ? "check" : "tool"}:${run.runId}:${kindOf}`;
        steps.set(kindOf, tid); given.set(kindOf, args);
        const path = pathOf(args.file_path ?? args.path ?? args.filePath);
        b.thing({
          id: tid, kind: check ? "check" : "tool", title: command ? line(command, 90) : path ? `${TOOL[tool] ?? tool} ${path}` : tool === "team_delegate" && str(args.purpose) ? `Give out: ${line(str(args.purpose), 80)}` : TOOL[tool] ?? tool, state: "running", start: at, actor, inside: id, record,
          sent: cut(say(p.args)), facts: [["Tool", tool]],
        });
        b.link(id, "used", tid, "observed", { eventId: e.eventId, at });
        break;
      }
      case "tool.call.completed": case "tool.call.failed": {
        const tid = steps.get(kindOf);
        if (!tid) { b.gap(`${e.eventId}:start`, "A tool answered, but the call itself was not recorded.", id); break; }
        const had = b.things.get(tid)!, result = obj(p.result), exit = typeof result.exitCode === "number" ? result.exitCode : undefined;
        const bad = e.eventType === "tool.call.failed" || (exit !== undefined && exit !== 0);
        const output = e.eventType === "tool.call.failed" ? plain(str(p.error)) : result.stdout !== undefined || result.stderr !== undefined ? [str(result.stdout), str(result.stderr)].filter(Boolean).join("\n") : str(result.content) || str(result.text) || say(p.result);
        b.thing({ ...had, state: bad ? "failed" : "done", end: at, got: cut(output), ...(bad ? { note: line(output) || `Ended with ${exit}` } : {}), ...(exit === undefined ? {} : { facts: [...(had.facts ?? []), ["Exit code", String(exit)]] }) });
        const tool = str(p.tool), args = given.get(kindOf) ?? {};
        const path = pathOf(args.file_path ?? result.file_path ?? args.path);
        if (path && !bad && (tool === "read" || tool === "edit" || tool === "write")) {
          const fid = b.thing({ id: fileId(workspaceId, path), kind: "file", title: path.split("/").at(-1)!, note: path, open: { kind: "file", ref: path } });
          b.link(tid, tool === "read" ? "read" : "changed", fid, "observed", { eventId: e.eventId, at });
        }
        before = at; break;
      }
      case "subagent.spawned": b.link(steps.get(str(p.toolCallId)) ?? id, "delegated", `run:${str(p.childRunId)}`, "observed", { eventId: e.eventId, at }); break;
      case "run.governance.escalated": case "tool.approval.requested": {
        // What it is about is the step that waits. The record of the question itself only names the permission.
        const call = str(p.toolCallId), about = b.things.get(steps.get(call) ?? "") ?? [...b.things.values()].findLast((x) => x.kind === "tool" && x.inside === id && x.state === "running"), asked = str(p.approvalId);
        const did = b.thing({ id: `decision:${e.eventId}`, kind: "decision", title: about ? `Asks to do: ${about.title}` : "Asks a person for approval", state: "waiting", start: at, actor, inside: id, record, ...(about?.sent ? { sent: about.sent } : {}), facts: [...(asked ? [["Approval", asked] as const] : []), ...(call ? [["Call", call] as const] : []), ...(str(p.capability) ? [["Permission", str(p.capability)] as const] : [])] });
        b.link(id, "asked", did, "observed", { eventId: e.eventId, at }); break;
      }
      case "tool.approval.decided": case "continuation.resolved": case "continuation.cancelled": case "continuation.resumed": {
        // A run also goes on when other things it waited for arrive. Only an answer to a question closes one.
        const input = obj(p.input), approval = str(input.approvalId);
        if (e.eventType === "continuation.resumed" && !approval && typeof input.approved !== "boolean") break;
        const call = str(p.toolCallId), waits = [...b.things.values()].filter((x) => x.kind === "decision" && x.inside === id && x.state === "waiting"), open = waits.findLast((x) => call && x.facts?.some(([k, v]) => k === "Call" && v === call)) ?? (approval ? waits.find((x) => x.facts?.some(([k, v]) => k === "Approval" && v === approval)) : call ? undefined : waits.at(-1));
        if (open) b.thing({ ...open, state: "done", end: at, note: line(say(input.state ?? input.approved ?? p.decision ?? p.approved ?? p.value ?? p.reason ?? e.eventType)) });
        // A no means that the step it was about did not take place, however its own end reads.
        const no = [input.approved, p.approved].includes(false) || /^(?:rejected|denied|refused)$/i.test(str(input.state) || str(p.decision)), about = no && open ? b.things.get(steps.get(open.facts?.find(([k]) => k === "Call")?.[1] ?? "") ?? "") : undefined;
        if (about) b.thing({ ...about, facts: [...(about.facts ?? []), ["Not done", "Refused"]] });
        before = at; break;
      }
      case "authority.decision.recorded": {
        if (p.point === "assurance") { rules.push(() => putRule(b, e.eventId, p, { id, at, actor, record }, steps.get(str(obj(p.assurance).toolCallId)))); break; }
        const verdict = str(p.decision) || str(p.outcome), refused = /den|refus|reject/i.test(verdict + str(p.reasonCode) + String(p.allowed === false ? "denied" : ""));
        if (!refused) break;
        const not = b.things.get(steps.get(str(p.decisionId)) ?? "");
        if (not) b.thing({ ...not, facts: [...(not.facts ?? []), ["Not done", "Refused"]] });
        const did = b.thing({ id: `decision:${e.eventId}`, kind: "decision", title: `Refused: ${str(p.capability) || str(p.action) || "an action"}`, state: "failed", start: at, end: at, actor, inside: id, record, note: line(str(p.reason) || str(p.reasonCode)) });
        b.link(id, "decided", did, "observed", { eventId: e.eventId, at }); break;
      }
      case "model.request.retried": b.gap(`${id}:retried`, "The connection to the model failed at least once and was tried again.", id); break;
      case "run.artifact": {
        // What an Expert returned is shown as its handoff, so the raw copy would only say it twice.
        if (work.inside.startsWith("assignment:")) break;
        const aid = b.thing({ id: `evidence:${str(p.artifactId) || e.eventId}`, kind: "evidence", title: str(p.name) || "A kept result", state: "done", start: at, record, note: line(str(p.artifactId)) });
        b.link(id, "returned", aid, "observed", { eventId: e.eventId, at }); break;
      }
    }
  }
  // Nothing goes on in a run that has ended. A question that waited was stopped with it, and so was the step it was about. How
  // any other step ended that has no end on record is not known.
  const waited = new Set([...b.things.values()].flatMap((x) => (x.kind === "decision" && x.state === "waiting" && x.record?.runId === run.runId ? [steps.get(x.facts?.find(([k]) => k === "Call")?.[1] ?? "") ?? ""] : [])));
  if (ended) for (const x of [...b.things.values()]) if (x.record?.runId === run.runId && x.id !== id && (x.state === "running" || (x.kind === "decision" && x.state === "waiting"))) b.thing({ ...x, state: x.kind === "tool" && !waited.has(x.id) ? "unknown" : "stopped" });
  // The rules may have been asked before the step itself was written down, so they are tied to it once all steps are known.
  for (const put of rules) put();
}

const CHECK_STATE: Readonly<Record<Standing, ThingState>> = { holds: "done", made: "done", violated: "failed", failed: "failed", open: "unknown", unsupported: "blocked", unavailable: "blocked", "over-budget": "stopped", stopped: "stopped" };
const checkTitle = (c: CheckRow): string => line(`${c.subjectName}: ${c.propositions.length === 1 ? c.propositions[0]!.title : `${c.tool?.name ?? c.target}, ${c.propositions.length ? `${c.propositions.length} questions` : c.target}`}`, 110);
const SAID: Readonly<Record<string, readonly [string, ThingState]>> = { refused: ["Refused by a rule", "failed"], asked: ["A rule asks for a person", "done"], "allowed-by-person": ["Allowed after a person said yes", "done"], noted: ["A rule was noted, and nothing held up", "done"], broken: ["Went ahead against a rule", "failed"] };
/** What the rules in force said about a step. When none had anything against it, that is a fact of the step and not a step of its own. */
function putRule(b: Builder, eventId: string, p: Record<string, unknown>, at: { readonly id: string; readonly at: number | undefined; readonly actor: string | undefined; readonly record: Thing["record"] }, step = ""): void {
  const a = obj(p.assurance), v = a.verdict as Verdict | undefined, said = SAID[str(p.outcome)];
  if (!v) return;
  if (!said) { const x = b.things.get(step); if (x) b.thing({ ...x, facts: [...(x.facts ?? []), ["Rules", "Asked. None stands against it"]] }); return; }
  const did = b.thing({ id: `decision:${eventId}`, kind: "decision", title: said[0], state: said[1], ...(at.at === undefined ? {} : { start: at.at, end: at.at }), actor: at.actor, inside: at.id, record: at.record, note: line(v.words), open: { kind: "assurance", ref: `decision:${str(p.decisionId)}` },
    facts: [["Step", v.asked.action.replace(/^tool\./, "")], ["Outcome", str(p.outcome)], ...v.findings.flatMap((f): [string, string][] => [["Rule", f.rule ?? f.words], ["Pack", `${f.pack} (${f.mode}, ${f.scope.name ?? f.scope.kind})`], ["Fingerprint", f.hash.slice(0, 23)]]), ...v.facts.map((f): [string, string] => [f.path, `${String(f.value)}, ${f.source_class === "manual_approval" ? "said by a person" : "seen by Workbench"}`])] });
  b.link(at.id, "decided", did, "observed", { eventId, at: at.at });
  if (b.things.has(step)) b.link(did, "decided", step, "observed", { eventId, at: at.at });
}
/** A check as a piece of work: what was asked, the tool that ran, what it said about each question, and the files. */
function putCheck(b: Builder, c: CheckRow, purpose: string): void {
  const at = ms(c.at), end = at === undefined ? undefined : at + c.ms, tool = c.tool?.name ?? "DomainForge", who = b.actor({ id: `tool:${tool}`, name: tool, kind: "system" });
  const ran = b.thing({ id: `run:${c.id}`, kind: "run", title: `${tool}${c.tool?.version ? ` ${c.tool.version}` : ""}`, state: CHECK_STATE[c.standing], ...(at === undefined ? {} : { start: at, end }), actor: who, inside: purpose, note: c.words, open: { kind: "assurance", ref: `check:${c.id}` },
    facts: [["Form", c.target], ["Reaches", LEVEL_WORDS[c.level]], ...(c.pack ? [["Pack", c.pack] as const] : []), ["Model", c.modelHash.slice(0, 23)], ["Output", c.outputHash.slice(0, 23)], ...(c.tool?.hash ? [["Tool", c.tool.hash.slice(0, 23)] as const] : [])] });
  b.link(purpose, "asked", ran, "observed", { at });
  for (const x of c.propositions) {
    const q = b.thing({ id: `requirement:${c.id}:${x.id}`, kind: "requirement", title: x.title, inside: purpose }), f = b.thing({ id: `evidence:${c.id}:${x.id}`, kind: "evidence", title: x.words, state: CHECK_STATE[x.standing], ...(end === undefined ? {} : { start: end }), actor: who, inside: ran, facts: [["Answer", STANDING_WORDS[x.standing]]] });
    b.link(ran, "returned", f, "observed", { at: end });
    if (x.standing === "holds" || x.standing === "violated") b.link(f, x.standing === "holds" ? "supports" : "contradicts", q, "observed", { at: end }); else b.gap(`${c.id}:${x.id}`, `“${x.title}” is not settled: ${x.words}`, q);
  }
  for (const s of c.steps ?? []) { const t = b.thing({ id: `trace:${c.id}:${s.n}`, kind: "finding", title: s.words, state: "failed", ...(end === undefined ? {} : { start: end + s.n }), inside: ran, note: Object.entries(s.held).map(([k, v]) => `${k}: ${v}`).join(", ") }); if (s.n > 1) b.link(`trace:${c.id}:${s.n - 1}`, "follows", t, "observed"); else b.link(ran, "returned", t, "observed"); }
}

/** Commands a person typed, as steps of their own. The terminal says what ran and how it ended, and nothing more. */
function putCommands(b: Builder, r: Records, commands: readonly TerminalCommand[], inside: string): void {
  const actor = b.actor({ id: PERSON, name: "You", kind: "person" });
  for (const terminalId of new Set(commands.map((c) => c.terminalId))) {
    const mine = commands.filter((c) => c.terminalId === terminalId).sort((x, y) => x.seq - y.seq), row = r.terminals.find((x) => x.sessionId === terminalId), last = mine.at(-1)!;
    const id = b.thing({ id: `run:terminal:${terminalId}`, kind: "run", title: `Terminal${row?.workspaceLabel ? ` in ${row.workspaceLabel}` : ""}`, state: "done", start: ms(mine[0]!.at), end: ms(last.at)! + last.ms, actor, inside, note: `${mine.length} ${mine.length === 1 ? "command" : "commands"} typed by hand` });
    b.link(inside, "performed", id, "observed", { at: ms(mine[0]!.at) });
    // The numbers run on. A missing one is a command whose record was lost or has moved out of reach.
    // They start at one, so a missing beginning shows as well.
    if (new Set(r.commands.filter((c) => c.terminalId === terminalId && c.seq <= last.seq).map((c) => c.seq)).size < last.seq) b.gap(`${id}:unread`, "Some commands of this terminal are not at hand any more, and it is not known whether they were part of this.", id);
    for (const p of row?.pauses ?? []) if (!p.recording) b.gap(`${id}:pause:${p.at}`, "Recording was paused for a while in this terminal.", id);
    for (const c of mine) {
      const start = ms(c.at), check = !!c.text && CHECK.test(c.text), tid = `${check ? "check" : "tool"}:terminal:${c.id}`, bad = c.exitCode !== undefined && c.exitCode !== 0;
      b.thing({ id: tid, kind: check ? "check" : "tool", title: c.text === undefined ? "A command that was left out of the record" : line(c.text, 90), state: c.exitCode === undefined ? "unknown" : bad ? "failed" : "done", start, end: start! + c.ms, actor, inside: id, ...(c.text === undefined ? {} : { sent: cut(c.text) }), ...(bad ? { note: `Ended with ${c.exitCode}` } : {}),
        facts: [["Tool", "terminal"], ["Folder", c.cwd], ...(c.exitCode === undefined ? [] : [["Exit code", String(c.exitCode)] as const]), ["Output", "Not kept"], ...(c.rules && !c.rules.noted ? [["Rules", "Asked. None stands against it"] as const] : []), ...(c.agent ? [["Not seen", `What ${c.agent} did after it was started by hand`] as const] : [])] });
      b.link(id, "used", tid, "observed", { at: start });
      const said = c.rules?.noted ? r.said.get(c.rules.decisionId) : undefined;
      if (said) putRule(b, `typed:${c.id}`, said, { id, at: start, actor, record: undefined }, tid);
    }
  }
}

const rows = async (service: RuntimeService, caller: Caller, name: string) => (await service.readProjection(caller, { name })).rows;
async function records(service: RuntimeService, caller: Caller) {
  const [experts, bench, subagents, sessions, bound, places] = await Promise.all(["experts", "workbench", "subagents", "sessions", "session-task-bindings", "workspaces"].map((name) => rows(service, caller, name)));
  const read = <T>(all: typeof bench, prefix: string): readonly T[] => (all ?? []).flatMap((r) => (r.key.startsWith(prefix) ? [r.value as unknown as T] : []));
  return {
    experts: experts?.find((r) => r.key === "current")?.value as unknown as ExpertState | undefined,
    started: read<StartedRun>(bench, "gauntlet-run/"), checks: read<CheckRow>(bench, "assurance/check/"),
    places: (places ?? []).flatMap((x): Place[] => { const root = (x.value as { root?: unknown } | null)?.root; return x.key.startsWith("record/") && typeof root === "string" ? [{ id: x.key.slice(7), root }] : []; }),
    tasks: read<TaskRecord>(bench, "task/"), evidence: read<EvidenceEntry>(bench, "evidence/"), commands: read<TerminalCommand>(bench, "terminal-command/"), terminals: read<TerminalRecord>(bench, "terminal/"),
    said: new Map((bench ?? []).flatMap((x) => (x.key.startsWith("decision/") ? [[x.key.slice(9), x.value as unknown as Record<string, unknown>] as const] : []))), corrections: read<TrajectoryCorrection>(bench, "trajectory-correction/"),
    subagents: (subagents ?? []).map((r) => r.value as unknown as SubagentRow), sessions: (sessions ?? []).map((r) => r.value as unknown as SessionRow),
    bound: (bound ?? []).map((r) => r.value as unknown as { readonly sessionId: string; readonly taskId: string | null }),
  };
}
interface TerminalRecord { readonly sessionId: string; readonly workspaceId?: string; readonly workspaceLabel?: string; readonly status: string; readonly pauses?: readonly { readonly recording: boolean; readonly at: string }[] }
type Records = Awaited<ReturnType<typeof records>>;

/** Everything a person could open, newest first. */
export async function listTrajectories(service: RuntimeService, caller: Caller, gauntlet?: GauntletSource): Promise<readonly TrajectorySummary[]> {
  const r = await records(service, caller), found = await gauntlet?.find(r.places).catch(() => []) ?? [];
  // A run Workbench started is known twice: by its own record, and by the files it left. It is listed once.
  const own = new Set(r.started.flatMap((s) => s.gauntletRunId ?? [])), short = (id: string) => `Gauntlet run ${id.slice(0, 6)}`;
  const named = await Promise.all(found.filter((f) => !own.has(f.runId)).sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).slice(0, 60).map(async (f) => {
    // The list only looks at files that are there. The Gauntlet itself is asked when a run is opened.
    const x = await gauntlet!.read(r.places.find((p) => p.id === f.workspaceId)!, f.runId, true).catch(() => undefined);
    return { id: `gauntlet:${f.workspaceId}:${f.runId}`, title: x?.intent ? line(x.intent, 100) : short(f.runId), state: x ? gauntletState(x) : "unknown", kind: "gauntlet", actors: ["Gauntlet"], workspace: f.workspaceId, ...(f.at === undefined ? {} : { end: f.at }) } satisfies TrajectorySummary;
  }));
  const names = r.experts?.experts ?? {};
  const work = Object.values(r.experts?.assignments ?? {});
  const conversations = r.experts?.conversations ?? {};
  const all: TrajectorySummary[] = [
    ...named,
    ...r.started.map((s): TrajectorySummary => ({ id: `gauntlet:started:${s.id}`, title: s.intent ? line(s.intent, 100) : short(s.gauntletRunId ?? s.id), state: startedState(s), kind: "gauntlet", actors: ["Gauntlet"], ...(ms(s.at) ? { start: ms(s.at) } : {}), ...(ms(s.end) ? { end: ms(s.end) } : {}) })),
    ...r.sessions.filter((s) => !s.archived).map((s): TrajectorySummary => ({ id: `session:${s.id}`, title: s.title || "Untitled conversation", state: RUN_STATE[s.lastStatus ?? ""] ?? "waiting", kind: "conversation", actors: ["Workbench"], workspace: s.workspaceId, ...(ms(s.updatedAt) ? { end: ms(s.updatedAt) } : {}) })),
    ...work.filter((a) => !a.parentId).map((a): TrajectorySummary => {
      const under = work.filter((x) => x.parentId === a.id), c = conversations[a.conversationId];
      return { id: `assignment:${a.id}`, title: line(a.purpose, 100), state: a.settlement?.decision === "accepted" ? "done" : WORK_STATE[a.status], kind: "assignment", workspace: a.workspaceId, actors: [...new Set([a, ...under].map((x) => names[x.expertId]?.name ?? x.expertId))], ...(a.settlement ? { settled: a.settlement.decision } : {}), ...(ms(c?.createdAt) ? { start: ms(c?.createdAt) } : {}), ...(ms(c?.updatedAt) ? { end: ms(c?.updatedAt) } : {}) };
    }),
    ...r.checks.map((c): TrajectorySummary => { const at = ms(c.at); return { id: `check:${c.id}`, title: checkTitle(c), state: CHECK_STATE[c.standing], kind: "verification", actors: [c.tool?.name ?? "DomainForge"], ...(at === undefined ? {} : { start: at, end: at + c.ms }) }; }),
    ...r.terminals.flatMap((x): TrajectorySummary[] => {
      const mine = r.commands.filter((c) => c.terminalId === x.sessionId).sort((p, q) => p.seq - q.seq), last = mine.at(-1);
      return last ? [{ id: `terminal:${x.sessionId}`, title: `Terminal in ${x.workspaceLabel ?? "a workspace"}: ${mine.length} ${mine.length === 1 ? "command" : "commands"}`, state: x.status === "running" ? "running" : "done", kind: "task", actors: ["You"], ...(x.workspaceId ? { workspace: x.workspaceId } : {}), start: ms(mine[0]!.at), end: ms(last.at)! + last.ms }] : [];
    }),
    ...r.tasks.map((t): TrajectorySummary => ({ id: `task:${t.id}`, title: t.title, state: t.status === "BLOCKED" ? "blocked" : t.status === "RUNNING" ? "running" : t.status === "ACCEPTED" || t.status === "OPERATIONALIZED" ? "done" : "waiting", kind: "task", actors: [], workspace: t.workspaceId })),
  ];
  return all.sort((a, b) => (b.end ?? b.start ?? 0) - (a.end ?? a.start ?? 0));
}

function putTask(b: Builder, r: Records, taskId: string, purpose: string | undefined): string | undefined {
  const task = r.tasks.find((t) => t.id === taskId);
  if (!task) { b.gap(`task:${taskId}`, "The task this work names is not in the records."); return undefined; }
  const id = b.thing({ id: `task:${taskId}`, kind: "task", title: task.title, note: task.status.toLowerCase().replaceAll("_", " "), open: { kind: "task", ref: taskId } });
  if (purpose) b.link(id, "serves", purpose, "declared");
  for (const c of task.contract.acceptance ?? []) {
    const cid = b.thing({ id: `requirement:${taskId}:${c.id}`, kind: "requirement", title: c.description, note: c.required ? "Required" : "Optional", inside: id });
    b.link(id, "requires", cid, "declared");
  }
  for (const e of r.evidence.filter((x) => x.taskId === taskId)) {
    // What an agent says about its own work is an assertion. It is shown, and it closes nothing.
    const eid = b.thing({ id: `evidence:${e.id}`, kind: "evidence", title: e.summary, state: e.status === "pass" ? "done" : e.status === "fail" ? "failed" : "unknown", note: e.assertion ? "An agent said so about its own work" : `Recorded as ${e.kind}`, ...(e.source ? { facts: [["Source", e.source]] } : {}) });
    // What is still pending shows nothing yet, for or against.
    if (e.criterionId && e.status !== "pass" && e.status !== "fail") b.link(eid, "cites", `requirement:${taskId}:${e.criterionId}`, "observed");
    else if (e.criterionId) b.link(eid, e.status === "fail" ? "contradicts" : "supports", `requirement:${taskId}:${e.criterionId}`, e.assertion ? "proposed" : "observed", e.assertion ? { why: "The agent that did the work reported this. Nobody else has looked." } : {});
    else b.link(eid, "cites", id, "observed");
  }
  return id;
}

async function readSession(b: Builder, service: RuntimeService, caller: Caller, r: Records, sessionId: string, purpose: string): Promise<void> {
  const row = r.sessions.find((s) => s.id === sessionId), id = b.thing({ id: `session:${sessionId}`, kind: "conversation", title: row?.title || "Conversation", open: { kind: "conversation", ref: sessionId } });
  b.link(id, "serves", purpose, "declared");
  const agent = b.actor({ id: AGENT, name: "Workbench agent", kind: "agent" }), person = b.actor({ id: PERSON, name: "You", kind: "person" });
  const runs = (await sessionRuns(service, caller, sessionId)).filter((run) => run.agent === "agent.coding" || run.agent === "agent.harness");
  let previous: string | undefined;
  await each(runs, async (run) => {
    const input = obj(run.input), said = str(input.message), mid = `message:${run.runId}`;
    if (said) { b.thing({ id: mid, kind: "message", title: line(said, 90), sent: cut(said), actor: person, inside: id, record: { runId: run.runId } }); b.link(id, "asked", mid, "observed"); }
    // Until an outside agent has said who it is, it is only known not to be Workbench's own.
    await readRun(b, service, caller, { run, actor: run.agent === "agent.harness" ? b.actor({ id: "harness:unknown", name: "Outside agent", kind: "agent" }) : agent, inside: said ? mid : id, title: "Answer", workspaceId: row?.workspaceId });
  });
  for (const run of runs) { if (previous && RUN_STATE[run.status] !== "stopped" && b.things.get(previous)?.state === "failed") b.link(`run:${run.runId}`, "follows", previous, "inferred", { why: "It is the next turn after a failed one in the same conversation." }); previous = `run:${run.runId}`; }
  const own = new Set(runs.map((run) => run.runId));
  await each(r.subagents.filter((s) => own.has(s.parentRunId)), async (s) => {
    const child = await service.getRun(caller, { runId: s.childRunId }).catch(() => undefined);
    if (!child) { b.gap(`run:${s.childRunId}`, `The records of the subagent “${s.title}” could not be read.`, `run:${s.parentRunId}`); return; }
    const who = b.actor({ id: `agent:${s.childRunId}`, name: s.title || "Subagent", kind: "agent" });
    await readRun(b, service, caller, { run: child, actor: who, inside: `run:${s.parentRunId}`, title: s.title || "Subagent", workspaceId: row?.workspaceId });
  });
}

async function readAssignment(b: Builder, service: RuntimeService, caller: Caller, r: Records, state: ExpertState, root: Assignment, purpose: string): Promise<void> {
  const person = b.actor({ id: PERSON, name: "You", kind: "person" }), all = Object.values(state.assignments);
  const under = (a: Assignment): Assignment[] => [a, ...all.filter((x) => x.parentId === a.id).flatMap(under)], work = under(root);
  const team = root.teamId ? state.teams[root.teamId] : undefined;
  if (team) {
    b.thing({ id: `team:${team.id}`, kind: "team", title: team.name, note: `${team.members.length} members, ${team.lifecycle}` });
    b.link(`team:${team.id}`, "serves", purpose, "declared");
  }
  // Work that came back waits for a person until the whole it belongs to is accepted. Then nothing about it is left to decide.
  const settled = (a: Assignment): boolean => a.settlement?.decision === "accepted" || (root.settlement?.decision === "accepted" && a.status === "reconciliation-required" && a.handoff?.disposition === "result");
  for (const a of work) {
    const e = state.experts[a.expertId], name = a.execution.definition?.name ?? e?.name ?? a.expertId, who = b.actor({ id: `expert:${a.expertId}`, name, kind: "expert", ...(a.execution.route?.model ? { model: a.execution.route.model } : {}) });
    b.thing({ id: who, kind: "expert", title: name, ...(e ? { note: line(e.definition.specialization) } : {}) });
    if (team) b.link(`team:${team.id}`, "member", who, "declared");
    const id = b.thing({
      id: `assignment:${a.id}`, kind: "assignment", title: line(a.purpose, 90), state: settled(a) ? "done" : WORK_STATE[a.status], actor: who, sent: cut(a.purpose), open: { kind: "assignment", ref: a.id },
      ...(a.parentId ? { inside: `assignment:${a.parentId}` } : {}), ...(a.handoff ? { got: cut(a.handoff.output) } : {}),
      facts: [["Access", a.mode], ["Tools", a.execution.tools.join(", ") || "None"], ["Try", String(a.attempt)], ...(a.stepId ? [["Step", a.stepId] as const] : []), ...(a.execution.definition?.version ? [["Definition", `version ${a.execution.definition.version}`] as const] : [])],
    });
    if (a.parentId) b.link(`assignment:${a.parentId}`, "delegated", id, "observed"); else b.link(id, "serves", purpose, "declared");
    b.link(id, "assigned", who, "observed");
    if (a.reviews) b.link(id, "verifies", `assignment:${a.reviews}`, "declared", { why: "It was set up to check that work." });
    a.acceptance.forEach((words, n) => { const cid = b.thing({ id: `requirement:${a.id}:${n}`, kind: "requirement", title: words, inside: id }); b.link(id, "requires", cid, "declared"); });
    if (a.taskId && a === root) { const t = putTask(b, r, a.taskId, undefined); if (t) b.link(id, "serves", t, "declared"); }
  }
  await each(work, async (a) => {
    const tries = Array.from({ length: a.attempt }, (_, n) => n + 1);
    let previous: string | undefined;
    for (const n of tries) {
      const run = (await service.listRuns(caller, { correlationId: `expert:${a.id}:${n}` })).find((x) => x.agent === "agent.expert");
      if (!run) { if (n < a.attempt || a.runId) b.gap(`assignment:${a.id}:${n}`, `Try ${n} has no recorded run.`, `assignment:${a.id}`); continue; }
      await readRun(b, service, caller, { run, actor: `expert:${a.expertId}`, inside: `assignment:${a.id}`, title: n === 1 ? "First try" : `Try ${n}`, workspaceId: a.workspaceId });
      if (previous) b.link(`run:${run.runId}`, "follows", previous, "observed");
      previous = `run:${run.runId}`;
    }
  });
  for (const a of work) {
    const id = `assignment:${a.id}`, runs = [...b.things.values()].filter((x) => x.kind === "run" && x.inside === id), start = Math.min(...runs.flatMap((x) => x.start ?? [])), end = Math.max(...runs.flatMap((x) => x.end ?? []));
    b.thing({ ...b.things.get(id)!, ...(Number.isFinite(start) ? { start } : {}), ...(Number.isFinite(end) && runs.every((x) => x.end) ? { end } : {}) });
    const h = a.handoff, reqs = a.acceptance.map((_, n) => `requirement:${a.id}:${n}`);
    if (h) {
      const hid = b.thing({ id: `evidence:handoff:${a.id}:${a.attempt}`, kind: "evidence", title: { result: "Returned a result", abstained: "Chose not to answer", declined: "Declined the work", failed: "Returned a failure" }[h.disposition], state: h.disposition === "result" ? "done" : "failed", actor: `expert:${a.expertId}`, note: line(plain(h.failures[0] ?? h.uncertainties[0] ?? h.output)), got: cut([h.output, ...h.uncertainties.map((x) => `Not certain: ${x}`), ...(h.claims ?? []).map((x) => `Said, not on record: ${x}`), ...h.failures.map((x) => `Failed: ${plain(x)}`), ...h.followUp.map((x) => `Still to do: ${x}`)].join("\n\n")), ...(Number.isFinite(end) ? { start: end, end } : {}) });
      b.link(id, "returned", hid, "observed");
      // The return speaks for the work it came from. For each requirement it is the worker's own word.
      for (const q of reqs) {
        if (h.disposition !== "result" || h.failures.length) b.link(hid, "contradicts", q, "observed");
        else b.link(hid, "supports", q, "proposed", { why: "The one who did the work says so. Nobody else has looked." });
      }
      if (a.reviews) {
        const checked = all.find((x) => x.id === a.reviews), verdict = a.verdict;
        // A checker who opened nothing and ran nothing has only an opinion.
        const looked = [...b.things.values()].some((x) => (x.kind === "tool" || x.kind === "check") && x.state === "done" && runs.some((run) => run.id === x.inside) && ["read", "bash", "run_code"].includes(x.facts?.find(([k]) => k === "Tool")?.[1] ?? ""));
        const how = looked ? {} : { why: "They were asked to check it, but nothing recorded shows that they looked." }, basis = looked ? "observed" : "proposed";
        for (const [n] of (checked?.acceptance ?? []).entries()) {
          if (verdict === "holds") b.link(hid, "supports", `requirement:${a.reviews}:${n}`, basis, how);
          else if (verdict === "fails") b.link(hid, "contradicts", `requirement:${a.reviews}:${n}`, basis, how);
        }
        // The last round speaks for what the person asked. What an earlier round found stays with that round's work.
        const whole = all.find((x) => x.id === a.covers), given = state.conversations[a.conversationId]?.assignmentIds ?? [], last = whole && given.flatMap((x) => state.assignments[x] ?? []).filter((x) => x.covers === whole.id && x.verdict).at(-1);
        if (whole && last?.id === a.id) for (const n of (whole.asked ?? []).keys()) {
          if (verdict === "holds") b.link(hid, "supports", `requirement:${whole.id}:${n}`, basis, how);
          else if (verdict === "fails") b.link(hid, "contradicts", `requirement:${whole.id}:${n}`, basis, { why: how.why ?? "The check covers everything asked for together. What did not hold is in its words." });
        }
      }
    }
    for (const [key, effect] of Object.entries(a.effects ?? {})) if (/UNKNOWN|DISPATCHING/.test(effect.state)) b.gap(`${id}:effect:${key}`, `It is not known whether ${effect.tool} took effect. A person has to look before this can go on.`, id);
    const by = (who: string) => (who === "system" ? "system" : person);
    if (a.review) { const vid = b.thing({ id: `decision:review:${a.id}`, kind: "decision", title: { accept: "Reviewed: accept", revision: "Reviewed: needs changes", escalate: "Reviewed: passed on" }[a.review.verdict], state: a.review.verdict === "accept" ? "done" : "failed", actor: by(a.review.by), note: line(a.review.rationale) }); b.link(vid, "decided", id, "observed"); for (const ref of a.review.evidence) { const to = b.things.has(ref) ? ref : `run:${ref.replace(/^run:/, "")}`; if (b.things.has(to)) b.link(vid, "cites", to, "observed"); } }
    if (a.settlement) { const sid = b.thing({ id: `settlement:${a.id}`, kind: "settlement", title: a.settlement.decision === "accepted" ? "Accepted" : "Sent back", state: a.settlement.decision === "accepted" ? "done" : "failed", actor: by(a.settlement.by), note: line(a.settlement.rationale) }); b.link(sid, "settled", id, "observed"); if (a.settlement.decision === "accepted") for (const q of reqs) b.link(sid, "settled", q, "observed"); }
  }
  for (const m of Object.values(state.messages).filter((x) => work.some((a) => (x.targetAssignmentId && a.id === x.targetAssignmentId) || (x.visibility === "addressed" && x.assignmentId && a.id === x.assignmentId)))) {
    const from = m.sender.kind === "human" ? person : `expert:${m.sender.id}`;
    const mid = b.thing({ id: `message:${m.id}`, kind: "message", title: line(m.text, 90), sent: cut(m.text), actor: from, state: m.inboxStatus === "incorporated" ? "done" : m.inboxStatus === "pending" || m.inboxStatus === "queued" ? "waiting" : "stopped", note: m.inboxStatus === "incorporated" ? "Read by the expert" : m.inboxStatus === "late" ? "Arrived after the work had ended" : m.visibility === "addressed" ? `Addressed to ${state.experts[m.recipientId]?.name ?? m.recipientId}` : undefined });
    const target = m.targetAssignmentId && work.some((a) => a.id === m.targetAssignmentId) ? `assignment:${m.targetAssignmentId}` : m.assignmentId && work.some((a) => a.id === m.assignmentId) ? `assignment:${m.assignmentId}` : undefined;
    if (target) b.link(mid, "told", target, "observed");
  }
}
/** Eight at a time: enough to be quick, few enough not to crowd out a running agent. */
async function each<T>(all: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...all];
  await Promise.all(Array.from({ length: Math.min(8, queue.length) }, async () => { for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item); }));
}

/** Puts in a run Workbench started: what Workbench recorded about it, and inside that the Gauntlet's own account when it can be read. */
async function putStarted(b: Builder, r: Records, s: StartedRun, inside: string, gauntlet: GauntletSource | undefined, terms?: { claims: string[]; models: Set<string> }): Promise<string> {
  const id = b.thing({
    id: `run:${s.id}`, kind: "run", title: s.intent ? `Handed to the Gauntlet: ${line(s.intent, 80)}` : "Handed to the Gauntlet", state: startedState(s), inside, actor: b.actor({ id: "gauntlet:controller", name: "Gauntlet", kind: "system" }), ...(ms(s.at) ? { start: ms(s.at) } : {}), ...(ms(s.end) ? { end: ms(s.end) } : {}),
    ...(s.cause ? { note: line(s.cause) } : {}), facts: [["Case", s.caseId ?? "not known"], ...(s.tokensSpent === undefined ? [] : [["Tokens", s.tokensSpent.toLocaleString("en-US")] as const])],
  });
  b.link(inside, "delegated", id, "observed", { at: ms(s.at) });
  const place = r.places.find((p) => p.root === s.workspacePath), x = place && s.gauntletRunId ? await gauntlet?.read(place, s.gauntletRunId).catch(() => undefined) : undefined;
  if (x) b.link(id, "performed", putGauntlet(b, x, id, terms), "observed");
  else if (s.outcome !== "spawn-refused") b.gap(`${id}:own`, s.gauntletRunId ? "The Gauntlet's own record of this run could not be read, so its rounds and checks are not shown." : "The Gauntlet has not said yet which run this is, so its rounds and checks are not shown.", id);
  return id;
}

export async function readTrajectory(service: RuntimeService, caller: Caller, id: string, gauntlet?: GauntletSource): Promise<Trajectory> {
  const r = await records(service, caller), b = new Builder();
  const colon = id.indexOf(":");
  const [kind, key] = colon >= 0 ? [id.slice(0, colon), id.slice(colon + 1)] : (r.experts?.assignments[id] ? ["assignment", id] : ["", id]);
  const state = r.experts, purpose = "purpose", models = new Set<string>();
  const assignments = Object.values(state?.assignments ?? {});
  let overall: ThingState | undefined, title = "", root: Assignment | undefined, acceptance: readonly string[] = [], workspace: string | undefined, mode: string | undefined;
  if (kind === "session") {
    const row = r.sessions.find((s) => s.id === key);
    if (!row) throw new Error("There is no such conversation in the records.");
    title = row.title || "Conversation"; workspace = row.workspaceId;
    b.thing({ id: purpose, kind: "purpose", title });
    const taskId = r.bound.find((x) => x.sessionId === key)?.taskId;
    if (taskId) { putTask(b, r, taskId, purpose); acceptance = r.tasks.find((t) => t.id === taskId)?.contract.acceptance?.map((c) => c.description) ?? []; }
    await readSession(b, service, caller, r, key, purpose);
    await each(r.started.filter((s) => s.runId && b.things.has(`run:${s.runId}`)), async (s) => { await putStarted(b, r, s, `run:${s.runId}`, gauntlet); });
    const said = [...b.things.values()].filter((x) => x.kind === "message").sort((x, y) => (x.start ?? 0) - (y.start ?? 0))[0];
    if (said?.sent) b.thing({ id: purpose, kind: "purpose", title: said.title, sent: said.sent });
  } else if (kind === "assignment") {
    root = state?.assignments[key];
    if (!root || !state) throw new Error("There is no such objective in the records.");
    title = line(root.purpose, 100); acceptance = root.acceptance; workspace = root.workspaceId; mode = root.mode;
    b.thing({ id: purpose, kind: "purpose", title, sent: cut(root.purpose) });
    await readAssignment(b, service, caller, r, state, root, purpose);
    await each(r.started.filter((s) => s.assignmentId && b.things.has(`assignment:${s.assignmentId}`)), async (s) => { await putStarted(b, r, s, `assignment:${s.assignmentId}`, gauntlet); });
    for (const c of r.checks.filter((x) => x.subject.kind === "work" && x.subject.id === key)) putCheck(b, c, purpose);
  } else if (kind === "task") {
    const task = r.tasks.find((t) => t.id === key);
    if (!task) throw new Error("There is no such task in the records.");
    title = task.title; acceptance = (task.contract.acceptance ?? []).map((c) => c.description); workspace = task.workspaceId;
    b.thing({ id: purpose, kind: "purpose", title: task.contract.goal?.outcome || title });
    putTask(b, r, key, purpose);
    for (const s of r.bound.filter((x) => x.taskId === key)) await readSession(b, service, caller, r, s.sessionId, purpose);
    if (state) for (const a of assignments.filter((x) => x.taskId === key && !x.parentId)) await readAssignment(b, service, caller, r, state, a, purpose);
  } else if (kind === "gauntlet") {
    const [where, run] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
    if (where !== "started") {
      const place = r.places.find((p) => p.id === where), x = place && (await gauntlet?.read(place, run));
      if (!x) throw new Error("The Gauntlet's record of this run could not be read. Put its export in .gauntlet/exports, or install the Gauntlet here.");
      return finishWith(gauntletTrajectory(id, x, where), r);
    }
    const s = r.started.find((y) => y.id === run), claims: string[] = [];
    if (!s) throw new Error("There is no such Gauntlet run in the records.");
    title = s.intent ? line(s.intent, 100) : "Gauntlet run"; workspace = r.places.find((p) => p.root === s.workspacePath)?.id; mode = "gauntlet"; acceptance = claims;
    b.thing({ id: purpose, kind: "purpose", title, ...(s.intent ? { sent: s.intent } : {}) });
    await putStarted(b, r, s, purpose, gauntlet, { claims, models });
    if (!s.outcome) overall = "running"; else overall = startedState(s);
  } else if (kind === "terminal") {
    const row = r.terminals.find((x) => x.sessionId === key), mine = r.commands.filter((c) => c.terminalId === key);
    if (!row || !mine.length) throw new Error("There are no recorded commands of this terminal.");
    title = `Commands typed in ${row.workspaceLabel ?? "a workspace"}`; workspace = row.workspaceId; overall = row.status === "running" ? "running" : "done";
    b.thing({ id: purpose, kind: "purpose", title }); putCommands(b, r, mine, purpose);
  } else if (kind === "check") {
    const c = r.checks.find((x) => x.id === key); if (!c) throw new Error("There is no such check in the records.");
    title = checkTitle(c); overall = CHECK_STATE[c.standing]; acceptance = c.propositions.map((x) => x.title); if (c.tool) models.add(`${c.tool.name} ${c.tool.version}`.trim());
    b.thing({ id: purpose, kind: "purpose", title }); putCheck(b, c, purpose);
    if (c.standing === "over-budget" || c.standing === "unavailable" || c.standing === "stopped" || c.standing === "unsupported") b.gap(`${c.id}:end`, c.words, `run:${c.id}`);
  } else throw new Error("This is not something a trajectory can start from.");

  // What a person typed for this work belongs to it, beside what the agents did.
  if (["session", "assignment", "task"].includes(kind)) { const typed = r.commands.filter((c) => c.serves?.kind === kind && c.serves.id === key); if (typed.length) putCommands(b, r, typed, purpose); }

  for (const a of b.actors.values()) if (a.model) models.add(a.model);
  const all = [...b.things.values()], live = all.find((x) => x.state === "running" || x.state === "blocked" || x.state === "waiting"), last = all.filter((x) => x.kind === "run").sort((x, y) => (x.start ?? 0) - (y.start ?? 0)).at(-1);
  const team = root?.teamId ? state?.teams[root.teamId] : undefined;
  return finish(b, {
    id, title, state: overall ? overall : root ? (root.settlement?.decision === "accepted" ? "done" : WORK_STATE[root.status]) : live ? live.state! : (last?.state ?? "waiting"),
    terms: { objective: str(b.things.get(purpose)?.sent) || title, acceptance, models: [...models].sort(), ...(workspace ? { workspace } : {}), ...(mode ? { mode } : {}), ...(team ? { team: team.name } : {}), ...(root?.arrangement ? { arrangement: root.arrangement.words } : {}) },
  }, r.corrections);
}

/** One recorded step in full, for a person who opens it. Secrets are taken out here too. */
export async function readStep(service: RuntimeService, caller: Caller, runId: string, eventId: string): Promise<{ readonly sent: string; readonly got: string }> {
  let step: StoredEvent | undefined, answer: StoredEvent | undefined;
  for await (const e of service.events(caller, { runId })) {
    if (e.eventId === eventId) step = e;
    else if (step?.eventType === "tool.call.started" && /^tool\.call\.(completed|failed)$/.test(e.eventType) && obj(e.payload).toolCallId === obj(step.payload).toolCallId) answer = e;
  }
  if (!step) throw new Error("This step is not in the records.");
  const p = obj(step.payload), whole = (v: unknown) => cut(say(v), WHOLE);
  // An Expert's call carries its frozen route beside the request.
  const asked = obj(p.input), request = asked.request ? obj(asked.request) : asked;
  return step.eventType === "run.invocation" ? { sent: whole(request.messages), got: whole(p.result ?? p.failure) } : { sent: whole(p.args ?? step.payload), got: whole(obj(answer?.payload).result ?? obj(answer?.payload).error) };
}

/** A run read whole still carries what a person corrected about it. */
function finishWith(t: Trajectory, r: Records): Trajectory {
  const fixed = new Map(r.corrections.filter((c) => c.trajectoryId === t.id).map((c) => [c.linkId, c]));
  return fixed.size ? { ...t, links: t.links.map((l) => { const c = fixed.get(l.id); return c ? { ...l, corrected: { by: c.by, at: c.at, verdict: c.verdict, ...(c.reason ? { reason: c.reason } : {}) } } : l; }) } : t;
}
