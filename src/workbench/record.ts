import { randomUUID } from "node:crypto";
import type { Json } from "@godspeedai/cognate-events";
import { ServiceError, type Caller, type RuntimeService } from "@godspeedai/cognate-runtime-api";
import { COGNITIVE_EVENT_TYPES } from "../agents/agentCognitive.ts";
import { AGENT_CONFIG, type AgentConfigInput } from "../agents/agentConfig.ts";

/** The views that show an event, by the start of its type. All that fit count. An empty list says that it is read from the log. */
export const VIEWS: readonly (readonly [string, readonly string[]])[] = [
  ["workbench.", ["workbench"]], ["authority.", ["workbench"]], ["capability.", ["workbench"]],
  ["workbench.checkout.", ["task-checkout-bindings"]],
  ...["workbench.evidence.", "workbench.settlement.", "workbench.review.", "workbench.proof.", "workbench.worker.", "workbench.task.", "session.task."].map((start) => [start, ["task-outcomes"]] as const),
  // The conversation shows these where the work was asked for.
  ...["workbench.evidence.", "workbench.settlement.", "workbench.review."].map((start) => [start, ["conversation"]] as const),
  ["session.", ["sessions"]], ["session.task.", ["session-task-bindings"]], ["session.harness.", ["session-harness-bindings"]], ["session.assignment.", ["session-assignment-bindings"]],
  ["workspace.", ["workspaces"]], ["execution.world.", ["execution-worlds"]],
  ["model.configured", ["provider-routes", "model-config"]], ["provider.deleted", ["provider-routes", "model-config"]],
  ["plugin.", ["plugins"]], ["settings.", ["settings"]], ["onboarding.", ["onboarding"]],
  ...[...COGNITIVE_EVENT_TYPES].map((type) => [type, ["cognitive"]] as const),
  ["browser.", []], ["containment.", []], ["disclosure.", []],
];
export const viewsOf = (types: Iterable<string>): string[] => [...new Set([...types].flatMap((t) => VIEWS.filter(([start]) => t.startsWith(start)).flatMap(([, v]) => v)))];

const pause = (ms: number) => new Promise((go) => setTimeout(go, ms)), ENDED = new Set(["completed", "failed", "cancelled"]);
/** How long a recording may take. It does no work, so it is only this slow when something else holds what it is about. */
const PATIENCE = 6_000;

/** What `agent.config` takes. It checks every field itself, so callers need not dress theirs up as JSON. */
export type Recordable = { readonly kind: AgentConfigInput["kind"]; readonly [field: string]: unknown };

/** It is on record. Only what reads it is behind. */
export class NotShownYet extends Error {}
/** Nothing of it is on record, and nothing will be. It is safe to try again. */
export class NotSaved extends Error {
  constructor(message: string, /** When this try began. */ readonly began?: number) { super(message); }
}
/** Part of it is on record, or it cannot be known yet. Trying again could do it twice, so a person looks first. */
export class SavedInDoubt extends Error {}
/** For whoever only needs it on record, and shows nothing of it: `recordFact(…).catch(shownLater)`. */
export const shownLater = (error: unknown): void => { if (!(error instanceof NotShownYet)) throw error; };

/** The one way in which Workbench writes something down. When it returns, the fact is on record and can be read back, so no page
 *  and no rule that comes next goes by what was there before. When it throws, it says what is certain: `NotSaved`,
 *  `NotShownYet`, or `SavedInDoubt` when neither is.
 *  Recordings have a lane of their own in the runtime (`records` in agentConfig.ts): they never wait for an agent at work, and a
 *  run may record too. */
export async function recordFact(service: RuntimeService, caller: Caller, input: Recordable, about: {
  /** The same key is the same record, however often it is sent, also after a restart. */
  readonly key?: string; readonly correlationId?: string; readonly scopeId?: string; readonly traceparent?: string;
} = {}): Promise<string> {
  const { key, ...rest } = about;
  const under = (idempotencyKey: string) => recordRun(service, caller, { agent: AGENT_CONFIG, input, idempotencyKey, ...rest }, input.kind);
  if (key === undefined) return under(randomUUID());
  // A key also brings back a try that came to nothing, and would do so for ever. Those are passed over, however many there are,
  // and one more is made. That one ends it: a later call passes over it too, so a key never runs out of tries.
  for (let again = 0, asked = Date.now(); ; again++) {
    try { return await under(again === 0 ? key : `${key}:again${again}`); }
    catch (error) { if (!(error instanceof NotSaved) || error.began === undefined || error.began >= asked) throw error; }
  }
}

/** The same for either of the two agents that record. */
export async function recordRun(service: RuntimeService, caller: Caller, request: Omit<Parameters<RuntimeService["startRun"]>[1], "input"> & { readonly input: unknown }, what: string): Promise<string> {
  // What comes from pure code can carry `undefined`, which the log does not take.
  const start = () => service.startRun(caller, { ...request, input: JSON.parse(JSON.stringify(request.input)) as Json });
  const refused = (error: unknown) => error instanceof ServiceError && error.code !== "unavailable" && error.code !== "deadline_exceeded";
  // The answer can be lost after it was accepted. The same key asks for the same run, so asking twice writes nothing twice.
  const { runId } = await start().catch((error: unknown) => { if (refused(error)) throw error; return start(); })
    .catch((error: unknown) => { if (refused(error)) throw error; throw new SavedInDoubt(inDoubt(what), { cause: error }); });
  await onRecord(service, caller, runId, what);
  return runId;
}
const inDoubt = (what: string) => `It is not certain yet whether this was saved (${what}). Reload and look before you try again.`;

/** Waits until what a recording run writes is on record and shown. */
async function onRecord(service: RuntimeService, caller: Caller, runId: string, what: string): Promise<void> {
  const statusOf = async () => (await service.getRun(caller, { runId }).catch(() => undefined))?.status;
  let status = await statusOf();
  for (const end = Date.now() + PATIENCE; !ENDED.has(status ?? "") && Date.now() < end; status = await statusOf()) await pause(10);
  if (!ENDED.has(status ?? "")) {
    // Whoever asked has to know whether it was written down. So it is called off, and counts when it was quicker than that.
    await service.cancelRun(caller, { runId, reason: "recording took too long", idempotencyKey: randomUUID() }).catch(() => {});
    status = await statusOf();
  }
  if (status !== "completed") {
    // Calling it off can fail, and a run can stop halfway. Only a run that ended without writing anything was not saved.
    let began: number | undefined;
    const wrote = async () => {
      for await (const e of service.events(caller, { runId })) {
        if (VIEWS.some(([start]) => e.eventType.startsWith(start))) return true;
        if (e.eventType === "run.started") began = Date.parse(e.occurredAt);
      }
      return false;
    };
    if (!ENDED.has(status ?? "")) throw new SavedInDoubt(inDoubt(what));
    if (await wrote().catch(() => true)) throw new SavedInDoubt(`Only part of this may have been saved (${what}). Reload and look before you try again.`);
    throw new NotSaved(status === "cancelled" ? `This was not saved, because something at work still holds it (${what}). Try again when that is done.` : `This was not saved (${what}).`, began);
  }
  // From here on it is on record, and whatever goes wrong is only about showing it.
  const behind = "This was saved, but it does not show yet. Reload before you go on.";
  try {
    let at = 0; const types = new Set<string>();
    for await (const e of service.events(caller, { runId })) { at = e.position; types.add(e.eventType); }
    await Promise.all(viewsOf(types).map(async (name) => {
      for (const end = Date.now() + PATIENCE; Date.now() < end; await pause(10)) {
        // A runtime without this view has nothing that could be behind.
        const read = await service.readProjection(caller, { name }).catch((e: unknown) => { if (e instanceof ServiceError && e.code === "not_found") return undefined; throw e; });
        if (!read) return;
        const seen = read.checkpoint as { readonly position?: number; readonly status?: string } | null;
        if ((seen?.position ?? 0) >= at) return;
        // A view that has stopped on an error still answers, with what it had before. Waiting does not mend it.
        if (seen?.status === "error") break;
      }
      throw new NotShownYet(behind);
    }));
  } catch (error) {
    throw error instanceof NotShownYet ? error : new NotShownYet(behind, { cause: error });
  }
}

/** For `requireOperator`: what a run was refused goes on record as well. */
export const recordsRefusals = (service: () => RuntimeService, caller: Caller) => async (event: { readonly type: string; readonly payload: unknown }): Promise<void> => {
  await recordFact(service(), caller, { kind: "workbench.recorded", events: [event] });
};
