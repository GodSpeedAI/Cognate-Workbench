// Public projection `sandboxed-roots`: every folder that was ever opened to agents in a sandbox.
// Never removed (not even on disconnect): the sandbox could write that folder's Git settings, so
// host Git must not read it afterwards (`capabilities/workspaceGit.ts`).
import type { Json } from "@godspeedai/cognate-events";
import type { Projection } from "@godspeedai/cognate-projections";

export interface SandboxedRootRow { readonly root: string; readonly worldId: string }

export const sandboxedRootsProjection: Projection = {
  name: "sandboxed-roots",
  version: "1.0.0",
  apply(event) {
    if (event.eventType !== "execution.world.connected") return [];
    const p = event.payload as { readonly worldId?: unknown; readonly connection?: { readonly kind?: unknown; readonly workspaceRoot?: unknown } };
    const root = p.connection?.workspaceRoot;
    if (p.connection?.kind !== "linux-bubblewrap" || typeof root !== "string" || typeof p.worldId !== "string") return [];
    const row: SandboxedRootRow = { root, worldId: p.worldId };
    return [{ key: `${event.tenant}/sandboxed/${p.worldId}`, value: row as unknown as Json }];
  },
};
