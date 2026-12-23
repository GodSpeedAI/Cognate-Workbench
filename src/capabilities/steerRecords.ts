// The capabilities over the instruction records. Sending, sending again and withdrawing are the person's; claiming
// belongs to the run that is about to give the words to its model, and is recorded as that run's own.
import type { Component, HandlerContext, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { DurableStore } from "@godspeedai/cognate-events";
import { requireOperator } from "../workbench/operatorGuard.ts";
import { SteerRecords, type RunStatus, type SteerWords } from "../workbench/steerRecords.ts";

export const STEER_RECORD_CAPABILITY_IDS = ["steer.put", "steer.list", "steer.resend", "steer.withdraw", "steer.claim"] as const;
export const STEER_OPERATOR_IDS = ["steer.put", "steer.resend", "steer.withdraw"] as const;

export function steerRecordsComponent(options: {
  readonly getStore: () => DurableStore;
  readonly tenant: string;
  readonly runStatus: RunStatus;
  readonly refs: Readonly<Record<string, SemanticRef | undefined>>;
}): Component {
  const provides = STEER_RECORD_CAPABILITY_IDS.map((id) => ({ id, version: "1.0.0", semanticRef: options.refs[id] }));
  return {
    id: "workbench:steer-records",
    provides,
    activate(fiber) {
      const records = () => new SteerRecords(options.getStore(), options.tenant, options.runStatus);
      const provide = <I>(id: (typeof STEER_RECORD_CAPABILITY_IDS)[number], handler: (input: I, ctx: HandlerContext) => Promise<unknown>) =>
        fiber.provide(provides.find((c) => c.id === id)!, handler as never);
      const session = (input: { sessionId?: unknown }): string => {
        if (typeof input.sessionId !== "string" || !input.sessionId) throw new Error("steer: a sessionId is required");
        return input.sessionId;
      };
      const words = (input: SteerWords): SteerWords => {
        if (typeof input.id !== "string" || !input.id || typeof input.text !== "string" || !input.text.trim()) throw new Error("steer: an id and words are required");
        return { id: input.id, text: input.text, ...(input.framed ? { framed: input.framed } : {}), ...(input.writtenFor ? { writtenFor: input.writtenFor } : {}) };
      };
      const operator = <I extends { sessionId: string }>(id: (typeof STEER_OPERATOR_IDS)[number], handler: (input: I) => Promise<unknown>) =>
        provide<I>(id, async (input, ctx) => {
          await requireOperator(ctx, id);
          return { record: (await handler(input)) ?? null };
        });
      operator<SteerWords & { sessionId: string; into?: string }>("steer.put", (input) => records().put(session(input), words(input), input.into ?? ""));
      operator<{ sessionId: string; id: string; into?: string }>("steer.resend", (input) => records().resend(session(input), input.id, input.into ?? ""));
      operator<SteerWords & { sessionId: string }>("steer.withdraw", (input) => records().withdraw(session(input), words(input)));
      provide<{ sessionId: string }>("steer.list", async (input) => ({ records: await records().list(session(input)) }));
      provide<{ sessionId: string; boundary: string; offered?: readonly SteerWords[] }>("steer.claim", async (input, ctx) => {
        if (!ctx.runId) throw new Error("steer.claim: only a run can claim an instruction");
        return { won: await records().claim(session(input), ctx.runId, input.boundary, (input.offered ?? []).map(words)) };
      });
    },
  };
}
