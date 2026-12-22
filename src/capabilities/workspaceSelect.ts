// `workspace.select`: validates the chosen root in the selected execution world, derives a stable
// workspace id from (world, root), then starts `agent.config` to durably record `workspace.added` +
// `workspace.selected` (new workspace) or just `workspace.selected` (already known).
//
// The root is canonicalized and validated by the world's provider, not by this handler — so a
// remote root is a POSIX path the provider owns, and an unknown/unreachable world fails the select
// rather than silently falling back to the local machine.
import { createHash, randomUUID } from "node:crypto";
import type { ExecutionWorldRegistry } from "@godspeedai/cognate-execution";
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { AGENT_CONFIG } from "../agents/agentConfig.ts";
import { requireOperator } from "../workbench/operatorGuard.ts";

export interface WorkspaceSelectInput {
  readonly path: string;
  /** Which execution world owns this root. Defaults to `local` (existing behaviour). */
  readonly worldId?: string;
  /** Says the person was told agents are read only here. Refused where that would not be true. */
  readonly agents?: "read-only";
}

/** Stable workspace identity: the same root in two different worlds is two different workspaces. */
export function workspaceIdFor(worldId: string, root: string): string {
  return createHash("sha256").update(`${worldId}\u0000${root}`).digest("hex").slice(0, 16);
}

/** The open workspace on this folder whose world `accepts` takes; the exact world is preferred by the caller's order. */
export async function workspaceForRoot(
  service: RuntimeService,
  caller: Caller,
  root: string,
  accepts: (executionWorldId: string) => boolean,
): Promise<{ readonly id: string; readonly executionWorldId: string } | undefined> {
  const rows = (await service.readProjection(caller, { name: "workspaces" })).rows;
  const found = rows.flatMap((row) => {
    const value = row.value as { readonly id?: unknown; readonly root?: unknown; readonly executionWorldId?: unknown } | null;
    return value && typeof value.id === "string" && value.root === root && typeof value.executionWorldId === "string" && accepts(value.executionWorldId)
      ? [{ id: value.id, executionWorldId: value.executionWorldId }]
      : [];
  });
  return found[0];
}

function titleFor(root: string, worldId: string): string {
  return root.split("/").filter(Boolean).pop() ?? worldId;
}

export function workspaceSelectComponent(options: {
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  readonly getKnownWorkspaceIds: () => ReadonlySet<string>;
  /** Synchronously note a validated workspace id the moment it is selected — the projection fold
   *  is asynchronous, so this keeps "does this workspace exist?" answerable without a race for
   *  capabilities invoked immediately after a select (J-SESSION-draft's session.create). */
  readonly noteKnownWorkspace?: (workspaceId: string) => void;
  /** The execution worlds this app can place a workspace in. */
  readonly registry: ExecutionWorldRegistry;
  /** The app's own data home (where the event store lives). A workspace that overlaps it is refused: the containment
   *  claim rests on only the workspace being writable inside a contained world, so a workspace that contains the store
   *  would hand the agent the event log, the projections and the runtime config (SLP default 22). */
  readonly dataHome?: string;
  /** Whether opening a contained folder as "read only" may move it back to the local world. Only where that takes
   *  power away (the contained posture); elsewhere the contained workspace is opened as it is. */
  readonly localIsReadOnly?: boolean;
  readonly semanticRef?: SemanticRef;
}): Component {
  return {
    id: "workspace:select",
    provides: [{ id: "workspace.select", version: "1.0.0", semanticRef: options.semanticRef }],
    activate(fiber) {
      fiber.provide({ id: "workspace.select", version: "1.0.0", semanticRef: options.semanticRef }, async (rawInput, ctx) => {
        // SLP (default 8): selecting a workspace registers it in the caller-chosen world — a
        // governing-context act (the contained-workspace select is guarded the same way). Refused
        // (and recorded) from inside any run.
        const service = options.getService();
        await requireOperator(ctx, "workspace.select", async (event) => {
          await service.startRun(options.systemCaller, {
            agent: AGENT_CONFIG,
            input: { kind: "workbench.recorded", events: [event] } as never,
            idempotencyKey: randomUUID(),
          });
        });
        const input = rawInput as WorkspaceSelectInput;
        if (!input.path) throw new Error("workspace.select: path is required");
        const worldId = input.worldId ?? "local";
        if (input.agents !== undefined && (input.agents !== "read-only" || worldId !== "local" || options.localIsReadOnly !== true)) {
          throw new Error("workspace.select: this server runs agents without a sandbox, so the folder was not opened as read only");
        }
        // Unknown world -> WorldUnavailableError. There is no local fallback.
        const provider = options.registry.get(worldId);
        const root = provider.fileSystem.resolve(input.path, ".");
        const stat = await provider.fileSystem.stat(root);
        if (!stat || stat.kind !== "directory") throw new Error(`workspace.select: not a directory in world ${worldId}: ${root}`);
        // SLP (default 22): fail closed on overlap rather than trusting the operator to pick a good path. Both
        // directions are checked — a workspace above the data home contains it, and a workspace inside it is contained
        // by it — because either way the writable bind would cover the store.
        if (options.dataHome && containsDataHome(root, options.dataHome)) {
          throw new Error(`workspace.select: ${root} overlaps the app data home (${options.dataHome}) — the workspace must not contain the event store, the projections or the runtime config, because a contained world may write only the workspace`);
        }
        // One folder is one workspace: reopening it, or choosing how agents may use it, keeps its sessions.
        const sameMachine = (world: string) => world === "local" || world.startsWith("contained-");
        const row = (await workspaceForRoot(service, options.systemCaller, root, (world) => world === worldId))
          ?? (sameMachine(worldId) ? await workspaceForRoot(service, options.systemCaller, root, sameMachine) : undefined);
        const moved = row !== undefined && row.executionWorldId !== worldId;
        const keepContained = moved && worldId === "local" && options.localIsReadOnly !== true;
        const selectedWorldId = keepContained ? row.executionWorldId : worldId;
        const workspaceId = row?.id ?? workspaceIdFor(worldId, root);
        // Order matters: decide "add vs reselect" from the set BEFORE noting the id, or every
        // select would look like a reselect and never record `workspace.added`.
        const isNew = !options.getKnownWorkspaceIds().has(workspaceId) || (moved && !keepContained);
        options.noteKnownWorkspace?.(workspaceId);
        const { runId: choiceId } = await service.startRun(options.systemCaller, {
          agent: AGENT_CONFIG,
          input: isNew
            ? { kind: "workspace.added", workspaceId, root, title: titleFor(root, worldId), executionWorldId: worldId }
            : { kind: "workspace.selected", workspaceId },
          idempotencyKey: randomUUID(),
        });
        return { ok: true, workspaceId, root, executionWorldId: selectedWorldId, choiceId };
      });
    },
  };
}

/** True when `root` is the data home or contains it — the case that matters, because a contained world may write only
 *  the workspace, so a workspace that contains the store hands it the event log. The converse is deliberately allowed: a
 *  workspace *inside* the data home but outside the store writes nothing the store owns, and refusing it would forbid
 *  layouts that are perfectly contained (the real-bubblewrap suite selects exactly such a workspace). Textual on
 *  purpose: no filesystem access and no symlink resolution, so the guard cannot itself fail open on a remote world. */
export function containsDataHome(root: string, dataHome: string): boolean {
  const norm = (p: string) => (p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p);
  const within = (parent: string, child: string) => child === parent || child.startsWith(parent === "/" ? "/" : parent + "/");
  return within(norm(root), norm(dataHome));
}
