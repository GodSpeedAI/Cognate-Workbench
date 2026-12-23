// The earlier turns of a session as the model should see them: what was asked, the calls made and their
// results, and, for a turn that did not finish, what is known to have happened. Built from recorded events.
import type { ModelResponse, ToolCall } from "@godspeedai/cognate-capabilities";
import type { Caller, RunView, RuntimeService } from "@godspeedai/cognate-runtime-api";
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import type { ContextMessage } from "../agents/contextCompaction.ts";
import { formatToolResult } from "../agents/toolResults.ts";
import { sessionRuns } from "./sessionRuns.ts";
import type { SubagentRow } from "../projections/subagents.ts";

export const CLOSING_MARKER = "Note from Workbench: the turn is being stopped";
export const COMPACT_COMMAND = /^\/compact(?:\s+([\s\S]*))?$/;

interface Pending {
  readonly call: ToolCall;
  state: "not-started" | "waiting" | "started" | "done";
  text?: string;
}

const describe = (call: ToolCall) => {
  const args = (call.arguments ?? {}) as Record<string, unknown>;
  return `${call.name} ${String(args.file_path ?? args.command ?? args.pattern ?? "").slice(0, 160)}`.trim();
};

/** One turn's events replayed into messages. Gives back what it left of a turn that failed
 *  before the model had answered anything. */
function turnMessages(out: ContextMessage[], run: RunView, events: readonly StoredEvent[], rename: (id: string) => string): readonly ContextMessage[] {
  const input = run.input as { readonly message?: unknown };
  const asked = typeof input?.message === "string" ? input.message : undefined;
  const compaction = asked !== undefined && COMPACT_COMMAND.test(asked);
  if (asked !== undefined && !compaction) out.push({ role: "user", content: asked, person: true });

  let pending = new Map<string, Pending>();
  const finished: string[] = [];
  const unknown: string[] = [];
  let failure: string | undefined;
  let answered: string | undefined;
  /** Instructions given while the run went on, and the ids of those its model has answered. */
  const steers = new Map<ContextMessage, readonly string[]>();
  const taken = new Set<string>();
  // Results follow their assistant message, one per call, so a pair is never half written.
  const flush = () => {
    for (const p of pending.values()) {
      if (p.state === "done") finished.push(describe(p.call));
      if (p.state === "started") unknown.push(describe(p.call));
      const content =
        p.text ??
        (p.state === "started"
          ? "Outcome unknown: this call started but no result was recorded. It may or may not have happened; check before repeating it."
          : p.state === "waiting"
            ? "Not run: it was still waiting for the person's approval."
            : "Not run: the turn ended first.");
      out.push({ role: "tool", content, toolCallId: rename(p.call.id) });
    }
    pending = new Map();
  };
  let calls: readonly ToolCall[] = [];
  for (const event of events) {
    const p = event.payload as Record<string, unknown>;
    if (event.eventType === "run.invocation" && event.metadata?.capability === "model.generate") {
      const request = p.input as { readonly tools?: readonly unknown[]; readonly messages?: readonly { readonly content?: string }[] } | undefined;
      const response = p.result as ModelResponse | undefined;
      // Summaries (no tools) and the closing report are the Workbench's own requests.
      if (!response || !request?.tools?.length || request.messages?.at(-1)?.content?.startsWith(CLOSING_MARKER)) continue;
      flush();
      calls = response.toolCalls;
      const ids = calls.map((c) => c.id);
      if (calls.length === 0) {
        answered = response.message.content ?? "";
        if (answered) out.push({ role: "assistant", content: answered });
        continue;
      }
      const renamed = calls.map((c) => ({ ...c, id: rename(`${c.id}\0new`) }));
      out.push({ role: "assistant", content: response.message.content ?? "", toolCalls: renamed });
      pending = new Map(ids.map((id, i) => [id, { call: { ...calls[i]!, id }, state: "not-started" }]));
    } else if (event.eventType.startsWith("tool.")) {
      const entry = pending.get(String(p.toolCallId));
      if (!entry) continue;
      if (event.eventType === "tool.call.started") entry.state = "started";
      else if (event.eventType === "tool.approval.requested") entry.state = "waiting";
      else if (event.eventType === "tool.approval.decided") entry.state = p.approved ? "started" : "waiting";
      else if (event.eventType === "tool.call.completed") {
        entry.state = "done";
        entry.text = formatToolResult(entry.call.name, p.result as Json);
      } else if (event.eventType === "tool.call.failed") {
        entry.state = "done";
        const error = String(p.error ?? "failed");
        entry.text = error.startsWith("Error:") ? error : `Error: ${error}`;
      }
    } else if (event.eventType === "agent.steer.given" && typeof p.message === "string") {
      flush();
      const given: ContextMessage = { role: "user", content: p.message, person: true };
      steers.set(given, p.ids as readonly string[]);
      out.push(given);
    } else if (event.eventType === "workbench.steer.consumed") {
      for (const id of (p.ids as readonly string[] | undefined) ?? []) taken.add(id);
    } else if (event.eventType === "agent.context.compacted" && Array.isArray(p.messages)) {
      // The run had already replaced everything so far with these.
      for (const entry of pending.values()) if (entry.state === "done") finished.push(describe(entry.call));
      pending = new Map();
      out.length = 0;
      out.push(...(p.messages as ContextMessage[]));
    } else if (event.eventType === "turn.failed") {
      failure = String(p.message ?? "the model request failed");
    }
  }
  flush();
  // What the model never answered goes to it again, as its own message or in a later turn: not twice.
  for (const [given, ids] of steers) if (!ids.every((id) => taken.has(id)) && out.includes(given)) out.splice(out.indexOf(given), 1);

  const text = (run.output as { readonly text?: unknown } | null)?.text;
  if (run.status === "completed") {
    if (!compaction && typeof text === "string" && text && text !== answered) out.push({ role: "assistant", content: text });
    return [];
  }
  if (run.status !== "failed" && run.status !== "cancelled") return [];
  const last = out.at(-1);
  // An agent CLI may have worked without having said so; only the native agent's turns are known to have done nothing.
  // A summary is the Workbench's own request (it offers no tools): it answers nothing the person asked.
  const heard = events.some((e) => {
    const capability = e.eventType === "run.invocation" ? e.metadata?.capability : undefined;
    const { input: request, result } = (e.payload ?? {}) as { readonly input?: { readonly tools?: readonly unknown[]; readonly request?: { readonly tools?: readonly unknown[] } }; readonly result?: unknown };
    const offered = capability === "expert.model.generate" ? request?.request?.tools : capability === "model.generate" ? request?.tools : undefined;
    return result != null && !!offered?.length;
  });
  const unread = !heard && run.agent === "agent.coding" && asked !== undefined && last?.role === "user" && last.person === true && last.content === asked;
  const what = run.status === "cancelled" ? "was interrupted by the person" : `failed because ${failure ?? run.error ?? "of an unknown error"}`;
  const notes = [`Note from Workbench: the previous turn ${what}.`];
  if (finished.length) notes.push(`Calls that finished: ${finished.join("; ")}.`);
  if (unknown.length) notes.push(`Calls whose outcome is unknown (do not assume they did not happen): ${unknown.join("; ")}.`);
  const note: ContextMessage = { role: "user", content: notes.join("\n") };
  out.push(note);
  return unread ? [last, note] : [];
}

export async function modelHistory(service: RuntimeService, caller: Caller, input: { readonly sessionId: string; readonly excludeRunId?: string }): Promise<ContextMessage[]> {
  const runs = await sessionRuns(service, caller, input.sessionId);
  const subagents = (await service.readProjection(caller, { name: "subagents" })).rows;
  const out: ContextMessage[] = [];
  const used = new Set<string>();
  // Providers reject a repeated call id; models do not promise unique ones across turns.
  const rename = (raw: string): string => {
    const fresh = raw.endsWith("\0new");
    const id = fresh ? raw.slice(0, -4) : raw;
    if (!fresh) return latest.get(id) ?? id;
    let next = id;
    for (let n = 2; used.has(next); n++) next = `${id}-${n}`;
    used.add(next);
    latest.set(id, next);
    return next;
  };
  const latest = new Map<string, string>();
  const delivered: ContextMessage[] = [];
  const covered = new Set<string>();
  /** What the last turn left, when it failed before the model had answered. */
  let unread: readonly ContextMessage[] = [];
  for (const run of runs) {
    if (run.agent !== "agent.coding" && run.agent !== "agent.harness") continue;
    // Sent again: the model reads them once, in the turn that asks now, and nothing of the turn that came to nothing.
    if (unread.length && (run.input as { readonly message?: unknown } | null)?.message === unread[0]!.content) for (const m of unread) out.splice(out.indexOf(m), 1);
    unread = [];
    if (run.runId === input.excludeRunId) continue;
    const events: StoredEvent[] = [];
    for await (const event of service.events(caller, { runId: run.runId })) events.push(event);
    unread = turnMessages(out, run, events, rename);
    // A compaction replaced the history with what this run had read. A result that read did not hold
    // is in neither the summary nor what was kept, so it is told again.
    const compacted = events.filter((e) => e.eventType === "agent.context.compacted");
    if (compacted.length > 0) {
      for (const e of compacted) for (const id of (e.payload as { readonly subagents?: readonly string[] }).subagents ?? []) covered.add(id);
      for (const result of delivered) if (!covered.has(result.subagentRun!)) out.push(result);
    }
    for (const row of subagents) {
      if (!row.key.startsWith(`${run.runId}/`)) continue;
      const child = row.value as unknown as SubagentRow;
      if (child.status !== "completed") continue;
      const message: ContextMessage = { role: "user", content: `Subagent "${child.title}" completed: ${child.output ?? ""}`, subagentRun: child.childRunId };
      delivered.push(message);
      out.push(message);
    }
  }
  return out;
}
