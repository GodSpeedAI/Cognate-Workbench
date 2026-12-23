// A handed-over step is written down the moment it arrives, in a record of its own that nothing else writes to,
// so the sender can tell "Workbench has it" from "it never got here" without waiting for the work to be admitted.
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import type { Json } from "@godspeedai/cognate-events";
import type { HandoffOrigin } from "./handoffOrigin.ts";

export interface HandoffArrival {
  readonly actorId: string;
  readonly at: string;
  readonly origin?: HandoffOrigin;
  /** Why it was not started, once that is known. */
  readonly refused?: string;
}

const threadOf = (step: string): string => `handoff-arrival:${step}`;

export async function readArrival(service: RuntimeService, caller: Caller, step: string): Promise<{ readonly arrival: HandoffArrival | null; readonly version: number }> {
  const found = await service.readSharedState(caller, { threadId: threadOf(step) });
  return { arrival: found.version === 0 ? null : (found.state as unknown as HandoffArrival), version: found.version };
}

export async function writeArrival(service: RuntimeService, caller: Caller, step: string, arrival: HandoffArrival): Promise<void> {
  const { version } = await readArrival(service, caller, step);
  await service.updateSharedState(caller, {
    threadId: threadOf(step),
    update: { snapshot: arrival as unknown as Json },
    expectedVersion: version,
    idempotencyKey: `${threadOf(step)}:${version}:${arrival.at}:${arrival.refused ?? ""}`.slice(0, 500),
  });
}
