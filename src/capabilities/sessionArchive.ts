// `session.setArchived` (T11, J-SESSION-archive): durable, reversible archiving of a conversation.
// Same shape as `workspace.rename` / `workspace.delete`: validate against the live `sessions`
// projection, then start a deterministic `agent.config` run whose `session.archived` event the
// projection folds — the event log owns the flag, not component memory.
//
// Archiving is deliberately *not* deletion: no turn, run or event is removed, and the projection row
// itself survives, so an archived conversation is fully restorable and its history reopens intact.
import { NotShownYet, recordFact } from "../workbench/record.ts";
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";

export interface SessionArchiveInput {
  readonly sessionId: string;
  readonly archived: boolean;
  /** Deleted is archived and no longer listed. The record stays, and `archived: false` brings it back. */
  readonly deleted?: boolean;
}

export function sessionArchiveComponent(options: {
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  readonly semanticRef: SemanticRef | undefined;
  /** J-PREVIEW-register: ended sessions stop the previews they own (injected, not imported). */
  readonly onArchived?: (sessionId: string, archived: boolean) => Promise<unknown>;
}): Component {
  const contract = { id: "session.setArchived", version: "1.0.0", semanticRef: options.semanticRef };
  return {
    id: "session:archive",
    provides: [contract],
    activate(fiber) {
      fiber.provide(contract, async (rawInput) => {
        const input = rawInput as SessionArchiveInput;
        if (typeof input.archived !== "boolean") {
          throw new Error("session.setArchived: archived must be a boolean");
        }
        if (input.deleted !== undefined && (typeof input.deleted !== "boolean" || (input.deleted && !input.archived))) {
          throw new Error("session.setArchived: a deleted session is an archived one (deleted: true needs archived: true)");
        }
        if (typeof input.sessionId !== "string" || input.sessionId.trim().length === 0) {
          throw new Error("session.setArchived: a non-empty sessionId is required");
        }
        const rows = (await options.getService().readProjection(options.systemCaller, { name: "sessions" })).rows;
        const known = new Set(rows.map((r) => r.key.slice(r.key.indexOf("/") + 1)));
        if (!known.has(input.sessionId)) {
          throw new Error(`session.setArchived: unknown session ${input.sessionId}`);
        }
        const status = (rows.find((r) => r.key.slice(r.key.indexOf("/") + 1) === input.sessionId)?.value as { readonly lastStatus?: string } | undefined)?.lastStatus;
        if (input.deleted && (status === "running" || status === "waiting")) {
          throw new Error("session.setArchived: this conversation is still working; stop it before deleting it");
        }
        let behind: NotShownYet | undefined;
        await recordFact(options.getService(), options.systemCaller, { kind: "session.archived", sessionId: input.sessionId, archived: input.archived, ...(input.deleted ? { deleted: true } : {}) })
          .catch((error: unknown) => { if (!(error instanceof NotShownYet)) throw error; behind = error; });
        // What the session had running ends once it is on record, whether that shows already or not. That is a matter of its own:
        // when it fails, the session is archived all the same.
        if (input.archived) await Promise.resolve(options.onArchived?.(input.sessionId, true)).catch((error: unknown) => {
          throw new Error(`The session is archived, but not everything it had running could be stopped (${error instanceof Error ? error.message : "unknown reason"}).`, { cause: error });
        });
        if (behind) throw behind;
        return { ok: true, sessionId: input.sessionId, archived: input.archived, ...(input.deleted ? { deleted: true } : {}) };
      });
    },
  };
}
