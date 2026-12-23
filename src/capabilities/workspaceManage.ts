// `workspace.rename` / `workspace.delete`: client-invoke capabilities for the sidebar's per-workspace
// actions menu (usage pass U3, reference-behavior-matrix.md §12's "Workspace actions" — Rename /
// Delete workspace). Same shape as `workspace.select` / `settings.change*`: the handler validates
// against the live `workspaces` projection and starts a deterministic `agent.config` run whose
// `workspace.renamed` / `workspace.deleted` event the projection folds — the durable event log, not
// component memory, owns the workspace list. Deleting a workspace removes its record (and, if it was
// current, the current pointer) and archives its sessions (J-WS-delete); their events stay in history untouched.
import { liveRunsIn } from "./containedWorkspace.ts";
import { randomUUID } from "node:crypto";
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { AGENT_CONFIG } from "../agents/agentConfig.ts";

export interface WorkspaceManageInput {
  readonly workspaceId: string;
  readonly title?: string;
}

export function workspaceManageComponent(options: {
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  /** A deleted workspace is unknown at once: no session starts in it, and choosing its directory again adds it again. */
  readonly forgetWorkspace?: (workspaceId: string) => void;
  readonly semanticRefs: { readonly rename: SemanticRef | undefined; readonly remove: SemanticRef | undefined };
}): Component {
  const renameContract = { id: "workspace.rename", version: "1.0.0", semanticRef: options.semanticRefs.rename };
  const deleteContract = { id: "workspace.delete", version: "1.0.0", semanticRef: options.semanticRefs.remove };
  return {
    id: "workspace:manage",
    provides: [renameContract, deleteContract],
    activate(fiber) {
      const knownWorkspaces = async () => {
        const rows = (await options.getService().readProjection(options.systemCaller, { name: "workspaces" })).rows;
        return new Set(rows.filter((r) => r.key.startsWith("record/")).map((r) => r.key.slice("record/".length)));
      };
      fiber.provide(renameContract, async (rawInput) => {
        const input = rawInput as WorkspaceManageInput;
        const title = typeof input.title === "string" ? input.title.trim() : "";
        if (!title) throw new Error("workspace.rename: a non-empty title is required");
        if (!(await knownWorkspaces()).has(input.workspaceId)) throw new Error(`workspace.rename: unknown workspace ${input.workspaceId}`);
        await options.getService().startRun(options.systemCaller, {
          agent: AGENT_CONFIG,
          input: { kind: "workspace.renamed", workspaceId: input.workspaceId, title },
          idempotencyKey: randomUUID(),
        });
        return { ok: true };
      });
      fiber.provide(deleteContract, async (rawInput) => {
        const input = rawInput as WorkspaceManageInput;
        if (!(await knownWorkspaces()).has(input.workspaceId)) throw new Error(`workspace.delete: unknown workspace ${input.workspaceId}`);
        // A run would go on in the folder with nothing left that shows or stops it, also after the folder is added again.
        if ((await liveRunsIn(options.getService(), options.systemCaller, input.workspaceId)).length > 0) {
          throw new Error("workspace.delete: an agent is still working or waiting for your answer in this folder. Stop it first, then remove the workspace.");
        }
        // J-WS-delete: the workspace's live sessions are archived with it (reversible, nothing
        // removed from history), so they leave the working list instead of lingering orphaned.
        const sessions = (await options.getService().readProjection(options.systemCaller, { name: "sessions" })).rows;
        const archiveSessionIds = sessions
          .filter((r) => {
            const v = r.value as { readonly workspaceId?: unknown; readonly archived?: unknown };
            return v.workspaceId === input.workspaceId && v.archived !== true;
          })
          .map((r) => r.key.slice(r.key.indexOf("/") + 1));
        await options.getService().startRun(options.systemCaller, {
          agent: AGENT_CONFIG,
          input: { kind: "workspace.deleted", workspaceId: input.workspaceId, archiveSessionIds },
          idempotencyKey: randomUUID(),
        });
        options.forgetWorkspace?.(input.workspaceId);
        return { ok: true };
      });
    },
  };
}
