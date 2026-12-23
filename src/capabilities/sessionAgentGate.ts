// A turn names the agent it was written for. It starts only while its session still has that agent: a
// change of agent and the start of a turn take the same per-session turn, so neither can slip between.
import { ServiceError, type Caller, type RuntimeService } from "@godspeedai/cognate-runtime-api";
import { findHarness } from "../agents/harness/catalog.ts";
import type { SessionHarnessBindingRow } from "../projections/sessionHarnessBindings.ts";
import { keyedQueue } from "../serialised.ts";

export const inSessionTurn = keyedQueue();

/** Messages their page was told started nothing. A start of one that is still on its way is refused when it gets here. */
const givenUp = new Set<string>();
export const giveUp = (messageId: string): void => void givenUp.add(messageId);

/** `agent` is a harness id or "native". Said both by the check before a turn starts and by the run itself. */
export const nowUses = (agent: string): string =>
  `Your message was not sent: this session now uses ${findHarness(agent)?.label ?? "Cognate (native)"}, not the agent it was written for.`;

/** `writtenFor` in the input of a turn is "native" or a harness id. A start without it is not a person's turn. */
export function withSessionAgent<T extends RuntimeService>(service: T, reader: Caller): T {
  const boundTo = async (sessionId: string): Promise<string> => {
    const rows = (await service.readProjection(reader, { name: "session-harness-bindings" })).rows;
    const row = rows.find((r) => r.key === sessionId || r.key.endsWith(`/${sessionId}`))?.value as unknown as SessionHarnessBindingRow | undefined;
    return row?.harnessId && findHarness(row.harnessId) ? row.harnessId : "native";
  };
  return {
    ...service,
    async startRun(caller: Caller, request: Parameters<RuntimeService["startRun"]>[1]) {
      const input = request.input as { sessionId?: unknown; writtenFor?: unknown; messageId?: unknown } | null;
      const sessionId = input?.sessionId;
      const writtenFor = input?.writtenFor;
      if ((request.agent !== "agent.coding" && request.agent !== "agent.harness") || writtenFor === undefined || typeof sessionId !== "string") {
        return service.startRun(caller, request);
      }
      return inSessionTurn(sessionId, async () => {
        const bound = await boundTo(sessionId);
        // The correlation id is how a later change of agent sees that this run is active.
        if (writtenFor !== bound || (request.agent === "agent.harness") !== (bound !== "native") || request.correlationId !== `session:${sessionId}`) {
          throw new ServiceError("failed_precondition", nowUses(bound));
        }
        if (typeof input?.messageId === "string" && givenUp.has(input.messageId)) {
          throw new ServiceError("failed_precondition", "Your message was not sent: its page was already told so.");
        }
        return service.startRun(caller, request);
      });
    },
  } as T;
}
