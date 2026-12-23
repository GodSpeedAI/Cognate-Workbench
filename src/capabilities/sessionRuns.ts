// The runs a conversation is made of: its own, after those it was forked with.
import type { Caller, RunView, RuntimeService } from "@godspeedai/cognate-runtime-api";

/** What a fork took over: the finished turns of `sessionId` up to where it left that conversation. Fixed when it is made.
 *  Work such a turn left running in the background still reports to the fork as well: its answer belongs to the turn. */
export interface ForkedFrom {
  readonly sessionId: string;
  readonly runIds: readonly string[];
}

export const isTurn = (run: Pick<RunView, "agent">): boolean => run.agent === "agent.coding" || run.agent === "agent.harness";

/** Oldest first. The fork is read from the run that recorded the session, so it needs no projection to have caught up. */
export async function sessionRuns(service: RuntimeService, caller: Caller, sessionId: string): Promise<readonly RunView[]> {
  const own = await service.listRuns(caller, { correlationId: `session:${sessionId}` });
  const made = own.find((run) => (run.input as { readonly kind?: unknown } | null)?.kind === "session.created")?.input as { readonly forkedFrom?: ForkedFrom } | undefined;
  if (!made?.forkedFrom) return own;
  const taken = await Promise.all(made.forkedFrom.runIds.map((runId) => service.getRun(caller, { runId })));
  return [...taken, ...own];
}

/** The turns a fork takes: all that have ended, or those before `beforeRunId`. */
export async function turnsToFork(service: RuntimeService, caller: Caller, sessionId: string, beforeRunId?: string): Promise<ForkedFrom> {
  const turns = (await sessionRuns(service, caller, sessionId)).filter(isTurn);
  const end = beforeRunId === undefined ? turns.length : turns.findIndex((run) => run.runId === beforeRunId);
  if (end < 0) throw new Error("session.create: that message is not in the conversation to fork");
  const ended = turns.slice(0, end).filter((run) => run.status === "completed" || run.status === "failed" || run.status === "cancelled");
  return { sessionId, runIds: ended.map((run) => run.runId) };
}
