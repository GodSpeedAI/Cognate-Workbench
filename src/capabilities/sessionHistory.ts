// `session.history`: closes over `runtime.service` (cognate-api.md §3 "History" row). Folds prior
// completed `agent.coding` runs in correlation `session:<id>` into `ModelMessage[]`. Invoked via
// `ctx.invoke` from `agent.coding`, so the fold itself is recorded and replayable.
//
// T10 (J-F-delegation): the `subagent` tool is fire-and-forget (reference-behavior-matrix.md §6.4) —
// the parent turn that spawned a child never waits on it and so cannot report the child's result as
// *its own* tool result. Per this tranche's correction, the result still "returns to the parent"
// durably, just one turn later: for each parent run in this session, any subagent it spawned that
// has since completed (the `subagents` projection, keyed `${parentRunId}/${toolCallId}`) is folded
// in as a synthetic `user`-role context message right after that run's own turn, so the *next* turn's
// model call sees the completed child's answer.
import { sessionRuns } from "./sessionRuns.ts";
import type { ModelMessage } from "@godspeedai/cognate-capabilities";
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { RuntimeService } from "@godspeedai/cognate-runtime-api";
import { applyToolEvent, runFailureMessage, settledSteps, type ToolEntry } from "../toolTimeline.ts";
import type { SubagentRow } from "../projections/subagents.ts";
import { modelHistory } from "./modelHistory.ts";

export interface SessionHistoryInput {
  readonly sessionId: string;
  /** Exclude this run (the run currently asking for history — it has no output yet). */
  readonly excludeRunId?: string;
  /** UI only: tag each message with its run's durable event ids (for deep links). Never set for model context. */
  readonly includeEventIds?: boolean;
  /** The agent's own view: earlier turns with their tool calls and results (`modelHistory.ts`). */
  readonly forModel?: boolean;
}

/** Text kept per tool result when a session is reopened; the full record stays in the event log. */
const STEP_TEXT_LIMIT = 8_192;

/** What a reopened turn shows beyond its words. Only returned with `includeEventIds`. */
export interface TurnRecord {
  /** The turn a person's message started: where a fork can leave the conversation. */
  readonly runId?: string;
  readonly at?: string;
  readonly tookMs?: number;
  readonly status?: "completed" | "failed" | "cancelled";
  readonly error?: { readonly code?: string; readonly message?: string };
  readonly steps?: readonly ToolEntry[];
}

function clipStep(step: ToolEntry): ToolEntry {
  const result = step.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return typeof result === "string" && result.length > STEP_TEXT_LIMIT ? { ...step, result: result.slice(0, STEP_TEXT_LIMIT) } : step;
  return { ...step, result: Object.fromEntries(Object.entries(result).map(([k, v]) => [k, typeof v === "string" && v.length > STEP_TEXT_LIMIT ? `${v.slice(0, STEP_TEXT_LIMIT)}\n… [shortened]` : v])) };
}

export function sessionHistoryComponent(getService: () => RuntimeService, semanticRef?: SemanticRef): Component {
  return {
    id: "session:history",
    provides: [{ id: "session.history", version: "1.0.0", semanticRef }],
    activate(fiber) {
      fiber.provide({ id: "session.history", version: "1.0.0", semanticRef }, async (rawInput, ctx) => {
        const input = rawInput as SessionHistoryInput;
        const service = getService();
        const caller = { actor: ctx.actor, tenant: ctx.tenant ?? "local" };
        if (input.forModel) return modelHistory(service, caller, input);
        const runs = await sessionRuns(service, caller, input.sessionId);
        const subagentRows = (await service.readProjection(caller, { name: "subagents" })).rows;
        // Critic round-4 P1-3: the UI's "N turns M steps" footer counter (`App.tsx`'s `sessionSteps`)
        // must read the same for a session reopened from history (`openSession` -> this capability)
        // as it does for a turn that just finished live in-memory (`useToolTimeline(...).length + 1`,
        // reference/observations/aria's "0 tools -> 1 step" rule). Since history discards the live
        // `ToolEntry[]`, re-derive the same count from this run's own recorded `tool.call.started`
        // events instead of leaving it unset (which rendered "0 steps").
        const messages: (ModelMessage & { readonly stepCount?: number; readonly eventIds?: readonly string[]; readonly anchorPosition?: number } & TurnRecord)[] = [];
        // Event ids are for the UI's deep links only (`includeEventIds`); the model context never carries them.
        const withIds = input.includeEventIds === true;
        for (const run of runs) {
          if (run.runId === input.excludeRunId) continue;
          if (run.agent !== "agent.coding" && run.agent !== "agent.harness") continue;
          const completedText = run.status === "completed" ? (run.output as { readonly text?: string })?.text : undefined;
          let toolCallCount = 0;
          const eventIds: string[] = [];
          // Per-message anchor positions (#219 review): the user message anchors at the turn's
          // first event and the assistant message at its completion event — never the run-wide
          // span both messages share via eventIds. Preserved on the message itself so ordering
          // survives conversation-record retention.
          let firstPosition: number | undefined;
          let turnPosition: number | undefined;
          let completedPosition: number | undefined;
          let lastPosition: number | undefined;
          const steps = new Map<string, ToolEntry>();
          let startedAt: string | undefined;
          let endedAt: string | undefined;
          let spoken = "";
          let error: TurnRecord["error"];
          if (withIds || typeof completedText === "string") {
            for await (const event of service.events(caller, { runId: run.runId })) {
              if (event.eventType === "tool.call.started") toolCallCount += 1;
              if (withIds) {
                eventIds.push(event.eventId);
                startedAt ??= event.occurredAt;
                endedAt = event.occurredAt;
                applyToolEvent(steps, event);
                if (event.eventType === "message.completed") spoken = String((event.payload as { text?: unknown }).text ?? "");
                if (event.eventType === "turn.failed") error = event.payload as TurnRecord["error"];
                if (event.eventType === "run.failed") error ??= { code: "", message: runFailureMessage(event.payload) };
                if (typeof event.position === "number") {
                  firstPosition ??= event.position;
                  lastPosition = event.position;
                  if (event.eventType === "session.turn.started") turnPosition = event.position;
                  if (event.eventType === "message.completed") completedPosition = event.position;
                }
              }
            }
          }
          const ids = withIds ? { eventIds } : {};
          const runInput = run.input as { readonly message?: string };
          if (typeof runInput?.message === "string") messages.push({ role: "user", content: runInput.message, ...ids, ...(withIds ? { runId: run.runId } : {}), ...(startedAt ? { at: startedAt } : {}), ...(withIds && (turnPosition ?? firstPosition) !== undefined ? { anchorPosition: turnPosition ?? firstPosition } : {}) });
          const ended = run.status === "failed" || run.status === "cancelled";
          const turn: TurnRecord = withIds && startedAt && endedAt
            ? { at: endedAt, tookMs: Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)), status: ended ? run.status as "failed" | "cancelled" : "completed", ...(error ? { error } : {}), steps: (ended ? settledSteps([...steps.values()]) : [...steps.values()]).map(clipStep) }
            : {};
          // Shown to the person only: the model's history is built from completed turns.
          if (withIds && ended) messages.push({ role: "assistant", content: spoken, stepCount: toolCallCount + 1, ...ids, ...turn, ...(lastPosition !== undefined ? { anchorPosition: lastPosition } : {}) });
          if (typeof completedText === "string") messages.push({ role: "assistant", content: completedText, stepCount: toolCallCount + 1, ...ids, ...turn, ...(withIds && (completedPosition ?? lastPosition) !== undefined ? { anchorPosition: completedPosition ?? lastPosition } : {}) });
          const children = subagentRows
            .filter((r) => r.key.startsWith(`${run.runId}/`))
            .map((r) => r.value as unknown as SubagentRow)
            .filter((r) => r.status === "completed");
          for (const child of children) {
            messages.push({ role: "user", content: `Subagent "${child.title}" completed: ${child.output ?? ""}` });
          }
        }
        return messages;
      });
    },
  };
}
