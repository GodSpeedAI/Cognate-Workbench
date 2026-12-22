// Public projection `session-harness-bindings` (J-HARNESS-session): one durable row per session
// that names the external harness CLI the session runs through. Keyed `${tenant}/${sessionId}`;
// `harnessId: null` is an explicit return to the native agent. Truth is the `session.harness.bound`
// event (recorded by the validated `session.harness.bind` capability) plus the agent-emitted
// `harness.session.recorded` (the CLI's own session id, used to resume the next turn). Rows are
// derived and rebuildable.
import type { Projection } from "@godspeedai/cognate-projections";
import { findHarness, type HarnessPostureLabel, isPermissionMode, postureFor } from "../agents/harness/catalog.ts";

export interface SessionHarnessBindingRow {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly harnessId: string | null;
  readonly permissionMode?: string;
  readonly model?: string;
  readonly posture?: string;
  readonly resumeId?: string;
  /** Context window use, as the CLI last reported it. */
  readonly context?: { readonly used: number; readonly size: number };
}


/**
 * The posture a binding actually confers, derived from the verified catalog entry and the mode — never taken from the
 * emitter. `postureFor` is the one place the label is decided (`catalog.ts:249`), and a payload string is an assertion:
 * the same reason plan state is keyed on the established session rather than on `payload.sessionId` (SLP-CW-1).
 *
 * `undefined` when the harness is not in the catalog: an unknown harness has no verified posture, and inventing one from
 * the payload is exactly what this refuses. A binding for a harness this build does not know simply carries no posture,
 * which reads as "not established" rather than as a claim.
 */
function verifiedPosture(harnessId: string | null, permissionMode: unknown): HarnessPostureLabel | undefined {
  if (!harnessId) return undefined;
  const entry = findHarness(harnessId);
  if (!entry) return undefined;
  // A mode this entry does not offer is not verifiable, so it confers no posture. Defaulting it to "ask" would
  // under-report containment for a binding that was actually "full" — the one direction a security label must never
  // fail in.
  if (!isPermissionMode(entry, permissionMode)) return undefined;
  return postureFor(entry, permissionMode);
}

export const sessionHarnessBindingsProjection: Projection = {
  name: "session-harness-bindings",
  version: "1.2.0",
  apply(event, state) {
    if (event.eventType !== "session.harness.bound" && event.eventType !== "harness.session.recorded" && event.eventType !== "harness.context.reported") return [];
    const p = event.payload as Record<string, unknown>;
    if (typeof p.sessionId !== "string") return [];
    const key = `${event.tenant}/${p.sessionId}`;
    const existing = state.get(key) as SessionHarnessBindingRow | undefined;
    if (event.eventType === "harness.session.recorded") {
      if (!existing || existing.harnessId !== p.harnessId || typeof p.remoteSessionId !== "string") return [];
      return [{ key, value: { ...existing, resumeId: p.remoteSessionId } }];
    }
    if (event.eventType === "harness.context.reported") {
      if (!existing || existing.harnessId !== p.harnessId || typeof p.used !== "number" || typeof p.size !== "number") return [];
      return [{ key, value: { ...existing, context: { used: p.used, size: p.size } } }];
    }
    if (typeof p.workspaceId !== "string") return [];
    const harnessId = typeof p.harnessId === "string" ? p.harnessId : null;
    // A new harness (or native) never inherits another CLI's session id.
    const keepResume = existing && existing.harnessId === harnessId ? existing.resumeId : undefined;
    return [{
      key,
      value: {
        sessionId: p.sessionId,
        workspaceId: p.workspaceId,
        harnessId,
        ...(harnessId && typeof p.permissionMode === "string" ? { permissionMode: p.permissionMode } : {}),
        ...(harnessId && typeof p.model === "string" ? { model: p.model } : {}),
        ...(verifiedPosture(harnessId, p.permissionMode) ? { posture: verifiedPosture(harnessId, p.permissionMode) } : {}),
        ...(keepResume ? { resumeId: keepResume } : {}),
      },
    }];
  },
};
