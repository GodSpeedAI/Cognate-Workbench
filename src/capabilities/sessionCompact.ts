// `session.compact`: the person asks for the earlier context to be summarised now. It is an ordinary turn
// with the `/compact` command, so it is recorded and replayed like any other.
import { randomUUID } from "node:crypto";
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { operatorOnly } from "../workbench/operatorGuard.ts";

export interface SessionCompactInput {
  readonly sessionId: string;
  readonly focus?: string;
}

export function sessionCompactComponent(options: {
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  readonly semanticRef: SemanticRef | undefined;
}): Component {
  const contract = { id: "session.compact", version: "1.0.0", semanticRef: options.semanticRef };
  return {
    id: "session:compact",
    provides: [contract],
    activate(fiber) {
      fiber.provide(contract, async (rawInput, ctx) => {
        await operatorOnly(ctx, "session.compact");
        const input = rawInput as SessionCompactInput;
        if (typeof input.sessionId !== "string" || !input.sessionId.trim()) throw new Error("session.compact: a non-empty sessionId is required");
        const focus = typeof input.focus === "string" ? input.focus.trim().slice(0, 500) : "";
        const service = options.getService();
        const rows = (await service.readProjection(options.systemCaller, { name: "sessions" })).rows;
        const session = rows.find((r) => r.key.slice(r.key.indexOf("/") + 1) === input.sessionId)?.value as { readonly workspaceId?: string } | undefined;
        if (!session?.workspaceId) throw new Error(`session.compact: unknown session ${input.sessionId}`);
        const run = await service.startRun({ actor: ctx.actor, tenant: ctx.tenant ?? options.systemCaller.tenant }, {
          agent: "agent.coding",
          input: { sessionId: input.sessionId, workspaceId: session.workspaceId, message: focus ? `/compact ${focus}` : "/compact" },
          idempotencyKey: randomUUID(),
          correlationId: `session:${input.sessionId}`,
        });
        return { runId: run.runId };
      });
    },
  };
}
