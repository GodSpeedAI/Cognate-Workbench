// The sandbox's change set under SEA-Forge governance.
//
//   harness.patch.apply  run-only. Because it is a capability, the runtime asks SEA-Forge before this
//                        code runs (the digests travel as claims); an escalation parks the run until a
//                        person decides. It applies only the change set this run made.
//   harness.patch.show   operator-only: the files and diffs the person is being asked about.
import type { Json } from "@godspeedai/cognate-events";
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import type { GovernedHarness, PatchRequest } from "../agents/harness/governed/host.ts";
import { operatorOnly } from "../workbench/operatorGuard.ts";

export const PATCH_APPLY = "harness.patch.apply";
export const PATCH_SHOW = "harness.patch.show";

export function harnessPatchComponent(options: {
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  readonly governed: GovernedHarness | undefined;
  readonly semanticRefs: Readonly<Record<string, SemanticRef | undefined>>;
}): Component {
  const contract = (id: string) => ({ id, version: "1.0.0", semanticRef: options.semanticRefs[id] });
  const apply = contract(PATCH_APPLY);
  const show = contract(PATCH_SHOW);
  const governed = (): GovernedHarness => {
    if (!options.governed) throw new Error("There are no sandboxed changes: SEA-Forge governance is off.");
    return options.governed;
  };
  const rootOf = async (workspaceId: string): Promise<string> => {
    const rows = (await options.getService().readProjection(options.systemCaller, { name: "workspaces" })).rows;
    const value = rows.find((r) => r.key === `record/${workspaceId}`)?.value as { readonly root?: unknown } | undefined;
    if (typeof value?.root !== "string") throw new Error(`unknown workspace ${workspaceId}`);
    return value.root;
  };
  return {
    id: "harness:patch",
    provides: [apply, show],
    activate(fiber) {
      fiber.provide(apply, async (raw, ctx) => {
        if (!ctx.runId) throw new Error(`${PATCH_APPLY}: only the run that made a change set may apply it`);
        const input = raw as PatchRequest & { readonly workspaceId: string };
        return governed().apply(input, ctx.runId, await rootOf(input.workspaceId)) as unknown as Json;
      });
      fiber.provide(show, async (raw, ctx) => {
        await operatorOnly(ctx, PATCH_SHOW);
        const { sessionId } = raw as { readonly sessionId?: unknown };
        if (typeof sessionId !== "string" || !sessionId) throw new Error(`${PATCH_SHOW}: a sessionId is required`);
        return { patch: governed().latest(sessionId) ?? null } as unknown as Json;
      });
    },
  };
}
