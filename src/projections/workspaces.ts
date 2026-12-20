// Public projection `workspaces`: one key per `WorkspaceRecord` plus a `current` pointer.
// Usage pass U3 adds the sidebar's Rename/Delete actions: `workspace.renamed` rewrites the
// record's title in place; `workspace.deleted` deletes the record row and — if it was the current
// pointer — the pointer too (a `null` value deletes a projection key), which drops the UI back to
// the no-workspace state. Deleted workspaces' sessions' events stay in history untouched.
// #222 (v1.3.0): `workspace.settlement.cutover` / `.paused` add `settlementWriter` +
// `writerEpoch` to the record, monotonically — a stale or duplicate boundary delivery is a
// no-op, so the epoch never decreases (R6) and duplicate delivery has no second effect. Rows
// written before 1.3.0 carry neither field: absent means the legacy writer at epoch 0, which
// keeps pre-cutover rows byte-identical for adjacent readers (AC1).
import type { Json } from "@godspeedai/cognate-events";
import type { Projection } from "@godspeedai/cognate-projections";

interface WorkspaceRow {
  readonly id: string;
  readonly root: string;
  readonly title: string;
  readonly executionWorldId: string;
  readonly settlementWriter?: string;
  readonly writerEpoch?: number;
}

function writerWrites(event: { readonly tenant: string; readonly payload: unknown }, state: { get(key: string): Json | undefined }, mode: "converged" | "paused") {
  const payload = event.payload as { readonly workspaceId: string; readonly epoch: number };
  const key = `${event.tenant}/record/${payload.workspaceId}`;
  const existing = state.get(key) as WorkspaceRow | undefined;
  if (!existing) return [];
  const epoch = payload.epoch;
  if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch <= (existing.writerEpoch ?? 0)) return [];
  return [{ key, value: { ...existing, settlementWriter: mode, writerEpoch: epoch } as unknown as Json }];
}

/** How many recorded choices the `choices` row keeps. A browser only looks for the few it has just made. */
const CHOICES_KEPT = 32;

export const workspacesProjection: Projection = {
  name: "workspaces",
  version: "1.4.0",
  apply(event, state) {
    if (event.eventType === "workspace.added") {
      const payload = event.payload as { readonly workspaceId: string; readonly root: string; readonly title: string; readonly executionWorldId: string };
      return [
        {
          key: `${event.tenant}/record/${payload.workspaceId}`,
          value: { id: payload.workspaceId, root: payload.root, title: payload.title, executionWorldId: payload.executionWorldId },
        },
        { key: `${event.tenant}/deleted/${payload.workspaceId}`, value: null },
      ];
    }
    if (event.eventType === "workspace.selected") {
      const payload = event.payload as { readonly workspaceId: string };
      // `choices` names the runs that recorded the last choices, so a browser can tell whether `current` already
      // takes its own choice into account (src/ui/workspaceChoice.ts).
      const choices = (state.get(`${event.tenant}/choices`) ?? []) as string[];
      return [
        { key: `${event.tenant}/current`, value: payload.workspaceId },
        ...(event.runId ? [{ key: `${event.tenant}/choices`, value: [...choices, event.runId].slice(-CHOICES_KEPT) }] : []),
      ];
    }
    if (event.eventType === "workspace.renamed") {
      const payload = event.payload as { readonly workspaceId: string; readonly title: string };
      const key = `${event.tenant}/record/${payload.workspaceId}`;
      const existing = state.get(key) as { readonly id: string; readonly root: string; readonly title: string; readonly executionWorldId: string } | undefined;
      if (!existing) return [];
      return [{ key, value: { ...existing, title: payload.title } }];
    }
    if (event.eventType === "workspace.settlement.cutover") return writerWrites(event, state, "converged");
    if (event.eventType === "workspace.settlement.paused") return writerWrites(event, state, "paused");
    if (event.eventType === "workspace.deleted") {
      const payload = event.payload as { readonly workspaceId: string };
      const current = state.get(`${event.tenant}/current`);
      const writes: { key: string; value: Json | null }[] = [
        { key: `${event.tenant}/record/${payload.workspaceId}`, value: null },
        // Kept until it is added again: a missing record alone can also mean that the list has not caught up.
        { key: `${event.tenant}/deleted/${payload.workspaceId}`, value: true },
      ];
      if (current === payload.workspaceId) writes.push({ key: `${event.tenant}/current`, value: null });
      return writes;
    }
    return [];
  },
};
