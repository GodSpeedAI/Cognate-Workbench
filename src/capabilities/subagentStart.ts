// `subagent.start`: starts a child `agent.coding` run for the `subagent` tool
// (`agentCoding.ts`, invoked directly via `ctx.invoke("subagent.start", { agent, input, key })` —
// fire-and-forget, reference-behavior-matrix.md §6.4: the parent does not wait on the child). Named
// and shaped after `@godspeedai/cognate-profile-harness`'s own `subagent.start` (`profiles/harness/src/
// index.ts`'s `subagentStartComponent`, which `spawnSubagent` depends on) but not reused directly:
// the packaged version starts the child run with no `correlationId` at all, so a child would fall
// back to whatever the runtime defaults to — this app needs the child correlated as
// `subagent:<parentRunId>:<id>` specifically, both so it is queryable as a subagent run (the
// `subagents` projection parses this correlation back apart) and so it is *excluded* from the
// `sessions` projection's "session:"-only guard (`src/projections/sessions.ts`) — children must not
// appear as top-level sessions.
import type { Json } from "@godspeedai/cognate-events";
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { RuntimeService } from "@godspeedai/cognate-runtime-api";

type SystemActor = { readonly id: string; readonly kind: "system" };

export interface SubagentStartInput {
  readonly agent: string;
  readonly input: Json;
  /** `${parentRunId}:${id}` — exactly the `key` `spawnSubagent` builds and also uses as the child
   *  run's idempotency key. */
  readonly key: string;
}

export function subagentStartComponent(options: {
  readonly getService: () => RuntimeService;
  readonly systemActor: SystemActor;
  readonly semanticRef?: SemanticRef;
}): Component {
  return {
    id: "subagent:start",
    provides: [{ id: "subagent.start", version: "1.0.0", semanticRef: options.semanticRef }],
    activate(fiber) {
      fiber.provide({ id: "subagent.start", version: "1.0.0", semanticRef: options.semanticRef }, async (rawInput, ctx) => {
        const input = rawInput as SubagentStartInput;
        const parentRunId = ctx.runId;
        // `key` is always `${parentRunId}:${id}` (spawnSubagent's own construction) — recover `id`
        // to build this app's `subagent:<parentRunId>:<id>` correlation.
        const prefix = `${parentRunId}:`;
        const id = input.key.startsWith(prefix) ? input.key.slice(prefix.length) : input.key;
        const service = options.getService();
        // Capability-bundles tranche P (§1.1): a subagent child runs under its parent's agent
        // principal — lineage narrows authority (never widens it); the ceiling mechanism arrives
        // with the authority index (T1). The runtime records only the starter's id on the run
        // view, and every expert/subagent lineage principal is an `agent`-kind id by construction
        // (`wb-agent:*`); a parent whose starter id is not in that namespace is an operator- or
        // system-started lineage, and the child derives the responsible coding-agent principal.
        const parentView = await service.getRun({ actor: options.systemActor, tenant: ctx.tenant ?? "local" }, { runId: parentRunId! });
        const parentPrincipalId = parentView.startedBy;
        const childPrincipal = parentPrincipalId.startsWith("wb-agent:")
          ? { id: parentPrincipalId, kind: "agent" as const }
          : { id: "wb-agent:coding", kind: "agent" as const };
        // A child of a run that was frozen at admission keeps that route and task: they are read from the parent run
        // here, never from what the parent's model asked for.
        const frozen = (parentView.input ?? {}) as { readonly route?: unknown; readonly taskId?: unknown; readonly assignmentId?: unknown };
        let childInput = input.input;
        if (frozen.route !== undefined) {
          if (input.agent !== "agent.coding") throw new Error("subagent.start: this run has a frozen model route, which only a coding child can keep");
          const { sessionId, workspaceId, message } = (input.input ?? {}) as { readonly sessionId?: string; readonly workspaceId?: string; readonly message?: string };
          childInput = { sessionId, workspaceId, message, route: frozen.route, assignmentId: frozen.assignmentId, ...(frozen.taskId ? { taskId: frozen.taskId } : {}) } as unknown as Json;
        }
        const view = await service.startRun(
          { actor: childPrincipal, tenant: ctx.tenant ?? "local" },
          { agent: input.agent, input: childInput, idempotencyKey: input.key, correlationId: `subagent:${parentRunId}:${id}` },
        );
        return { runId: view.runId };
      });
    },
  };
}
