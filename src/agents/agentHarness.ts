// `agent.harness`: one run per user turn, executed by an external agent-harness CLI the Session is
// bound to (`session.harness.bind`). Same input shape as `agent.coding` so a UI swaps only the agent
// id. Deterministic: every CLI interaction is the recorded capability `harness.turn.advance`
// (src/capabilities/harness.ts); on replay the recorded results are reused and no process starts.
//
// Output is mapped onto the domain events the native agent emits, so the transcript, tool timeline
// and approval bar render it unchanged:
//   text                -> run.invocation.progress {kind:"text"} (live, from the capability) and one
//                          final `message.completed`
//   tool started/done   -> tool.call.started / tool.call.completed / tool.call.failed
//   permission request  -> tool.approval.requested + a `tool-approval` human_approval continuation
//                          -> tool.approval.decided, then the decision is sent to the CLI
//   usage               -> workbench.usage.recorded (tokens; cost unknown)
//   CLI session id      -> harness.session.recorded (resume on the next turn)
//   error / limit / exit-> turn.failed {code, message} and a failed run
//
// NOT provided for an external CLI (stated, not hidden): per-tool `authority.check`, containment of
// the CLI's tool effects, protected-evidence blocking, and settlement as `agent.coding`. Under
// SEA-Forge governance the CLI runs in a sandbox instead, and only its patch is decided and applied
// (governedPatch.ts).
import type { AccessChoice } from "../accessRecords.ts";
import { withinTurn } from "../effectGate.ts";
import { mayActUnder, sessionAccess } from "./accessGate.ts";
import type { Json } from "@godspeedai/cognate-events";
import { nowUses } from "../capabilities/sessionAgentGate.ts";
import { InvocationFailedError, type AgentDefinition, type RunContext } from "@godspeedai/cognate-runtime-api";
import type { AdvanceResult } from "./harness/sessions.ts";
import type { HarnessEvent, ToolCategory } from "./harness/types.ts";
import type { HarnessResolved } from "../capabilities/harness.ts";
import { GOVERNED_POSTURE } from "../capabilities/harness.ts";
import { settlePatch } from "./governedPatch.ts";
import { RULED, rule, type RuledWhen } from "./rules.ts";

export const AGENT_HARNESS = "agent.harness";
const MAX_ADVANCES = 5000;

export interface AgentHarnessInput {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly message: string;
  /** The agent the person wrote the message for; a start without it is not a person's turn. */
  readonly writtenFor?: string;
  /** What the turn was submitted under, as `agent.coding` takes it. */
  readonly mode?: string;
  readonly accessChoice?: string;
}

export type KeepFiles = (input: { readonly workspaceId: string; readonly taskId?: string }, runId: string) => Promise<void>;

export interface AgentHarnessDeps {
  /** Keeps a copy of the workspace's files for this turn, so that the person can rewind to it. */
  readonly keepFiles?: KeepFiles;
  /** The session's access choices as they are now. Absent, no CLI is started or sent anything. */
  readonly accessChoices?: (tenant: string, sessionId: string) => Promise<readonly AccessChoice[]>;
  /** What a new session gets. */
  readonly defaultAccess?: () => Promise<string>;
}

/** Native-looking args so the existing tool labels (`Reading files · path`) work. */
function nativeArgs(category: ToolCategory | undefined, args: Record<string, unknown>, harnessTool: string): Record<string, unknown> {
  const out: Record<string, unknown> = { ...args, harnessTool };
  const s = (v: unknown): string => (typeof v === "string" ? v : "");
  if (category === "read" || category === "edit") {
    const path = s(args.file_path) || s(args.path) || s(args.notebook_path);
    if (path) out.file_path = path;
  }
  if (category === "bash" && !s(args.command)) out.command = s(args.cmd) || s(args.value);
  return out;
}

export function diffLines(diff: string): string[] {
  // A file header is `---`, `+++`, `@@` in a row. "-- x" changed to "++ y" looks the same without the `@@`.
  const lines = diff.split("\n");
  const headerAt = (i: number): boolean => Boolean(lines[i]?.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ") && lines[i + 2]?.startsWith("@@"));
  // With one file the header says nothing the card does not; with more, each part has to be named.
  const several = new Set(lines.filter((_, i) => headerAt(i))).size > 1;
  return lines.flatMap((l, i) => {
    if (headerAt(i)) return several ? [` === ${l.slice(4)}`] : [];
    if (l.startsWith("@@") || headerAt(i - 1)) return [];
    return [/^[+\- ]/.test(l) ? l : ` ${l}`];
  });
}

function nativeResult(category: ToolCategory | undefined, args: Record<string, unknown>, ev: Extract<HarnessEvent, { kind: "tool.completed" }>): Json {
  const file = typeof args.file_path === "string" && args.file_path ? args.file_path : (/^\+\+\+ (.+)$/m.exec(ev.diff ?? "")?.[1] ?? "");
  if (category === "edit") {
    const lines = ev.diff ? diffLines(ev.diff) : [];
    return { file_path: file, replacements: 1, diffLines: lines, additions: lines.filter((l) => l.startsWith("+")).length, deletions: lines.filter((l) => l.startsWith("-")).length, summary: ev.result } as unknown as Json;
  }
  if (category === "bash") return { command: String(args.command ?? ""), exitCode: ev.exitCode ?? null, stdout: ev.result, stderr: "", timedOut: false } as unknown as Json;
  if (category === "read") return { file_path: file, content: ev.result } as unknown as Json;
  return { summary: ev.result } as unknown as Json;
}

export const createAgentHarness = (deps: AgentHarnessDeps = {}): AgentDefinition => ({
  id: AGENT_HARNESS,
  version: "1.0.0",
  async run(input, ctx: RunContext) {
    return withinTurn(async (decide) => {
    const { sessionId, workspaceId, message, mode, accessChoice, writtenFor } = input as unknown as AgentHarnessInput;
    const defaultAccess = accessChoice === undefined && mode === undefined ? deps.defaultAccess : undefined;
    const access = sessionAccess({
      choice: accessChoice,
      mode,
      fallback: defaultAccess ? ((await ctx.step("access-default", async () => (await defaultAccess()) as Json)) as string) : undefined,
      chosen: async () => ((await ctx.invoke("session.access.chosen", { sessionId } as unknown as Json)) as unknown as { readonly choices: readonly AccessChoice[] }).choices,
    });
    // Fixes where the choices that bind this run start.
    await access.now();
    decide(mayActUnder(access, deps.accessChoices, ctx.tenant, sessionId));
    const binding = (await ctx.invoke("session.harness.resolve", { sessionId } as unknown as Json)) as unknown as HarnessResolved;
    // What Workbench has to tell the person about this turn; a turn that fails still says it.
    let notices = "";
    const fail = async (code: string, reason: string): Promise<never> => {
      const text = notices ? `${reason}\n\n${notices.trim()}` : reason;
      await ctx.emit("turn.failed", { code, message: text } as unknown as Json);
      throw new Error(text);
    };
    if (!binding.harnessId) return fail("HARNESS_NOT_BOUND", "This session is not bound to an external harness. Choose one, or send the message to the native agent.");

    // The turn runs the agent it was written for or none: the binding may have changed since it was accepted.
    if (writtenFor !== undefined && binding.harnessId !== writtenFor) return fail("AGENT_CHANGED", nowUses(binding.harnessId));

    const { steerId } = input as unknown as { readonly steerId?: string };
    if (typeof steerId === "string") {
      const { won } = (await ctx.invoke("steer.claim", { sessionId, boundary: "turn", offered: [{ id: steerId, text: message, writtenFor: binding.harnessId }] } as unknown as Json)) as unknown as { readonly won: readonly unknown[] };
      if (won.length === 0) {
        const text = "This message was not given to the agent: it already has it, or it was written for another agent.";
        await ctx.emit("message.completed", { sessionId, workspaceId, text });
        return { text };
      }
    }
    await ctx.step("files-checkpoint", async () => {
      await deps.keepFiles?.({ workspaceId }, ctx.runId).catch(() => {});
      return null;
    });
    await ctx.emit("session.turn.started", {
      sessionId, workspaceId, message,
      harness: { id: binding.harnessId, label: binding.label ?? binding.harnessId, permissionMode: binding.permissionMode ?? "ask", posture: binding.posture ?? "harness-bridged-approvals" },
    } as unknown as Json);

    const started = new Map<string, { category: ToolCategory | undefined; args: Record<string, unknown>; name: string }>();
    let text = "";
    let patch: Extract<HarnessEvent, { kind: "patch" }> | undefined;
    const call = async (payload: Record<string, unknown>): Promise<AdvanceResult> => {
      try {
        return (await ctx.invoke("harness.turn.advance", payload as unknown as Json)) as unknown as AdvanceResult;
      } catch (error) {
        if (error instanceof InvocationFailedError) {
          const failure = (error as unknown as { failure?: { message?: string } }).failure;
          return fail("HARNESS_UNAVAILABLE", failure?.message ?? error.message);
        }
        throw error;
      }
    };

    const asked = new Set<string>(), refused = new Set<string>(), sandboxed = binding.posture === GOVERNED_POSTURE;
    /** The rules in force, asked about one step of the outside agent. Steps of a kind the rules do not know are not held up. */
    const ruled = (when: RuledWhen, id: string, category: ToolCategory | undefined, args: Record<string, unknown>, approved?: boolean) =>
      category && RULED.has(category) ? rule(ctx, when, { call: { id, name: category }, args, workspaceId, sessionId, ...(sandboxed ? { contained: true } : {}), ...(approved === undefined ? {} : { approved }) }) : undefined;
    let against: string | undefined, went = false;
    /** Steps the agent began without asking so far. One that is only new may still ask a moment later. */
    const quiet = new Map<string, "new" | "older" | "did" | "tried">();
    /** Steps that were answered with no. The same step done all the same is as much against the rules as not asking. */
    const denied = new Map<string, string>();
    /** They are judged the moment that is clear, and never shown as if a rule had let them through. Not asking where a person
     *  has to say yes is as much against a rule as doing what is refused. An edit in a sandbox changed only the agent's own
     *  copy, and the change set is judged later. */
    const judgeQuiet = async (): Promise<void> => {
      for (const [id, how] of quiet) {
        if (how === "new") { quiet.set(id, "older"); continue; }
        quiet.delete(id);
        const info = started.get(id)!, said = await ruled(how === "tried" ? "tried" : "seen", id, info.category, info.args);
        if (how !== "tried" && said && said.outcome !== "allow" && !(sandboxed && info.category === "edit")) against ??= said.words;
      }
    };

    let result = await call({ op: "start", sessionId, workspaceId, message, harnessId: binding.harnessId });
    for (let n = 0; n < MAX_ADVANCES; n++) {
      const approvals: Extract<HarnessEvent, { kind: "approval" }>[] = [];
      for (const ev of result.events) {
        switch (ev.kind) {
          case "session":
            await ctx.emit("harness.session.recorded", { sessionId, harnessId: binding.harnessId, remoteSessionId: ev.id } as unknown as Json);
            break;
          case "text":
            text += ev.text;
            break;
          case "tool.started": {
            started.set(ev.id, { category: ev.category, args: nativeArgs(ev.category, ev.args, ev.name), name: ev.name });
            await ctx.emit("tool.call.started", { sessionId, toolCallId: ev.id, tool: ev.category ?? ev.name, args: started.get(ev.id)!.args } as unknown as Json);
            if (!asked.has(ev.id)) quiet.set(ev.id, "new");
            break;
          }
          case "tool.completed": {
            const info = started.get(ev.id);
            if (quiet.has(ev.id)) quiet.set(ev.id, "did");
            if (denied.has(ev.id)) { against ??= denied.get(ev.id); went = true; }
            refused.delete(ev.id); denied.delete(ev.id);
            // An answer counts for one step. The same name used again is a new step.
            asked.delete(ev.id);
            await ctx.emit("tool.call.completed", { sessionId, toolCallId: ev.id, tool: info?.category ?? ev.name, // An edit inside the sandbox changed only the copy: no diff, so it is not counted among the files
            // changed. What reaches the files is reported by the change set.
            result: binding.posture === GOVERNED_POSTURE && info?.category === "edit" ? { file_path: info.args.file_path ?? "", summary: ev.result } : nativeResult(info?.category, info?.args ?? {}, ev) } as unknown as Json);
            break;
          }
          case "tool.failed": {
            const info = started.get(ev.id);
            // A command can have changed something before it failed. An edit that failed changed nothing.
            if (quiet.has(ev.id)) quiet.set(ev.id, info?.category === "edit" ? "tried" : "did");
            // Refused, and begun all the same: that it failed after does not undo it.
            if (denied.has(ev.id) && ev.ran && info?.category !== "edit") { against ??= denied.get(ev.id); went = true; }
            // The agent only knows that it heard no. Why is already on record.
            asked.delete(ev.id); denied.delete(ev.id);
            if (refused.delete(ev.id)) break;
            await ctx.emit("tool.call.failed", { sessionId, toolCallId: ev.id, tool: info?.category ?? ev.name, error: ev.error } as unknown as Json);
            break;
          }
          case "usage":
            await ctx.emit("workbench.usage.recorded", { sessionId, record: { taskId: "", kind: "model", executor: `harness:${binding.harnessId}`, inputTokens: ev.inputTokens, outputTokens: ev.outputTokens } } as unknown as Json);
            break;
          case "approval":
            approvals.push(ev);
            asked.add(ev.toolCallId);
            quiet.delete(ev.toolCallId);
            break;
          case "context":
            await ctx.emit("harness.context.reported", { sessionId, harnessId: binding.harnessId, used: ev.used, size: ev.size } as unknown as Json);
            break;
          case "status":
            break;
          case "notice":
            notices += `${ev.text}\n\n`;
            text += `${ev.text}\n\n`;
            break;
          case "patch":
            patch = ev;
            break;
          case "patch.refused":
            text += `\n\n${ev.reason}`;
            break;
        }
      }

      await judgeQuiet();
      if (against !== undefined) {
        await call({ op: "stop", sessionId, workspaceId });
        for (const a of approvals) await ctx.emit("tool.call.failed", { sessionId, toolCallId: a.toolCallId, tool: a.category ?? a.tool, error: "Not run: the agent was stopped." } as unknown as Json);
        return fail("RULE_BROKEN", `${binding.label ?? "The agent"} did something against a rule here, ${went ? "although the answer was no" : "without asking first"}, so it was stopped. ${against} ${sandboxed ? "It worked on a copy, so your files are unchanged." : "What it had already done is still in your files."}`);
      }
      if (result.stop === "permission") {
        const responses: { requestId: string; approved: boolean }[] = [];
        for (const a of approvals) {
          if (!started.has(a.toolCallId)) {
            started.set(a.toolCallId, { category: a.category, args: nativeArgs(a.category, a.args, a.tool), name: a.tool });
            await ctx.emit("tool.call.started", { sessionId, toolCallId: a.toolCallId, tool: a.category ?? a.tool, args: started.get(a.toolCallId)!.args } as unknown as Json);
          }
          // What it asks for is what will run. What it announced before may have been less.
          const args = { ...started.get(a.toolCallId)!.args, ...Object.fromEntries(Object.entries(nativeArgs(a.category, a.args, a.tool)).filter(([, v]) => v !== undefined && v !== "")) };
          started.set(a.toolCallId, { category: a.category ?? started.get(a.toolCallId)!.category, args, name: a.tool });
          const category = started.get(a.toolCallId)!.category, before = await ruled("asked", a.toolCallId, category, args);
          if (before?.outcome === "refuse") {
            // Nobody is asked about what the rules refuse. The agent hears no, and can go on another way.
            await ctx.emit("tool.call.failed", { sessionId, toolCallId: a.toolCallId, tool: a.category ?? a.tool, error: `Refused by a rule in force: ${before.words}` } as unknown as Json);
            refused.add(a.toolCallId); denied.set(a.toolCallId, before.words);
            notices += `A rule in force refused a step of ${binding.label ?? "the agent"}: ${before.words}\n\n`;
            text += `A rule in force refused a step: ${before.words}\n\n`;
            responses.push({ requestId: a.requestId, approved: false });
            continue;
          }
          await ctx.emit("tool.approval.requested", { sessionId, toolCallId: a.toolCallId, tool: a.category ?? a.tool, permission: a.permission, justification: a.justification, args: nativeArgs(a.category, a.args, a.tool), ...(a.diff ? { diffLines: diffLines(a.diff) } : {}) } as unknown as Json);
          const decision = (await ctx.waitFor(`approve:${a.requestId}`, {
            type: "tool-approval",
            condition: { kind: "human_approval" },
            payload: { toolCallId: a.toolCallId, tool: a.category ?? a.tool, args: started.get(a.toolCallId)!.args, permission: a.permission, justification: a.justification } as unknown as Json,
          })) as unknown as { readonly approved: boolean };
          await ctx.emit("tool.approval.decided", { sessionId, toolCallId: a.toolCallId, approved: decision.approved } as unknown as Json);
          // A yes from a person answers a rule that asks for one. It does not answer a rule that refuses.
          // They are asked in any case: rules may have changed while the question waited.
          const after = decision.approved ? await ruled("answered", a.toolCallId, category, args, true) : undefined;
          if (!decision.approved || after?.outcome === "refuse") denied.set(a.toolCallId, after?.words ?? "You had said no to it.");
          responses.push({ requestId: a.requestId, approved: decision.approved && after?.outcome !== "refuse" });
        }
        result = await call({ op: "respond", sessionId, workspaceId, responses });
        if (result.error?.code === "SESSION_LOST") {
          // The agent was waiting for these answers and never got them, so none of the steps ran.
          for (const a of approvals) await ctx.emit("tool.call.failed", { sessionId, toolCallId: a.toolCallId, tool: a.category ?? a.tool, error: "Not run: the agent stopped before it got your answer." } as unknown as Json);
          return fail("SESSION_LOST", `${binding.label ?? "The agent"} stopped before it got your answer, so the step you were asked about did not run. Earlier changes are still in your files.`);
        }
        continue;
      }
      if (result.stop === "yield") {
        result = await call({ op: "continue", sessionId, workspaceId });
        continue;
      }
      if (result.stop === "failed") {
        // What the sandbox did before it stopped is still offered for a decision.
        if (patch) {
          text += await settlePatch(ctx, { sessionId, workspaceId, agent: binding.label ?? binding.harnessId }, patch);
          await ctx.emit("message.completed", { sessionId, workspaceId, text } as unknown as Json);
        }
        return fail(result.error?.code ?? "FAILED", result.error?.message ?? "The external CLI failed.");
      }
      // completed or cancelled: the run ends with what was streamed.
      break;
    }
    if (patch) text += await settlePatch(ctx, { sessionId, workspaceId, agent: binding.label ?? binding.harnessId }, patch);
    await ctx.emit("message.completed", { sessionId, workspaceId, text } as unknown as Json);
    return { text };
    });
  },
});
