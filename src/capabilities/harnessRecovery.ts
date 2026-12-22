// The earlier file versions that applying a sandbox's changes set aside. Only the person sees and removes
// them; nothing here depends on governance being on now.
//
//   harness.recovery.list    operator-only
//   harness.recovery.remove  operator-only: deletes what one change set set aside
import type { Json } from "@godspeedai/cognate-events";
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import { listRecovery, removeRecovery } from "../agents/harness/governed/recovery.ts";
import { operatorOnly } from "../workbench/operatorGuard.ts";

export const RECOVERY_LIST = "harness.recovery.list";
export const RECOVERY_REMOVE = "harness.recovery.remove";

export function harnessRecoveryComponent(options: { readonly directory: string; readonly semanticRefs: Readonly<Record<string, SemanticRef | undefined>> }): Component {
  const contract = (id: string) => ({ id, version: "1.0.0", semanticRef: options.semanticRefs[id] });
  const list = contract(RECOVERY_LIST);
  const remove = contract(RECOVERY_REMOVE);
  return {
    id: "harness:recovery",
    provides: [list, remove],
    activate(fiber) {
      fiber.provide(list, async (_raw, ctx) => {
        await operatorOnly(ctx, RECOVERY_LIST);
        return { entries: await listRecovery(options.directory) } as unknown as Json;
      });
      fiber.provide(remove, async (raw, ctx) => {
        await operatorOnly(ctx, RECOVERY_REMOVE);
        const { id } = raw as { readonly id?: unknown };
        if (typeof id !== "string") throw new Error(`${RECOVERY_REMOVE}: an id is required`);
        return (await removeRecovery(options.directory, id)) as unknown as Json;
      });
    },
  };
}
