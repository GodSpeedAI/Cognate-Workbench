/**
 * The one way the browser chooses a workspace: a row, the first-run chooser and each tab of Add workspace go through it.
 *
 * The server records the choice, and the `workspaces` projection brings it back a moment later. Until then the chosen
 * workspace is already the current one here. What a person writes or sends in that moment must not go to the workspace
 * they left.
 */
import { useCognate } from "@godspeedai/cognate-react";
import { useEffect, useSyncExternalStore } from "react";
import type { WorkspaceRow } from "../sidebarView.ts";

type Client = ReturnType<typeof useCognate>;
interface Choice {
  chosen: WorkspaceRow | undefined;
  /** Counts choices: only the answer to the last one applies. */
  asked: number;
  pending: boolean;
  readonly listeners: Set<() => void>;
}
const choices = new WeakMap<object, Choice>();
function choiceOf(client: Client): Choice {
  let choice = choices.get(client);
  if (!choice) choices.set(client, (choice = { chosen: undefined, asked: 0, pending: false, listeners: new Set() }));
  return choice;
}
function put(choice: Choice, chosen: WorkspaceRow | undefined): void {
  choice.chosen = chosen;
  for (const listener of choice.listeners) listener();
}

/** Chooses the workspace `input` names. A `known` row is current from the click on, a new one from the server's answer on. */
export async function chooseWorkspace(
  client: Client,
  input: { readonly path: string; readonly worldId?: string },
  options: { readonly known?: WorkspaceRow; readonly capability?: string } = {},
): Promise<void> {
  const choice = choiceOf(client);
  const asked = ++choice.asked;
  choice.pending = true;
  if (options.known) put(choice, options.known);
  try {
    const made = (await client.invoke(options.capability ?? "workspace.select", input as never)) as unknown as {
      readonly workspaceId: string; readonly root: string; readonly title?: string; readonly executionWorldId: string;
    };
    if (asked !== choice.asked) return;
    choice.pending = false;
    put(choice, options.known ?? {
      id: made.workspaceId,
      root: made.root,
      title: made.title ?? made.root.split("/").filter(Boolean).pop() ?? made.workspaceId,
      executionWorldId: made.executionWorldId,
    });
  } catch (error) {
    if (asked === choice.asked) {
      choice.pending = false;
      put(choice, undefined);
    }
    throw error;
  }
}

/** The workspace chosen here, until the projection's current workspace (`recordedId`) next changes. */
export function useChosenWorkspace(recordedId: string | undefined): WorkspaceRow | undefined {
  const choice = choiceOf(useCognate());
  useEffect(() => {
    if (!choice.pending) put(choice, undefined);
  }, [choice, recordedId]);
  return useSyncExternalStore(
    (listener) => {
      choice.listeners.add(listener);
      return () => choice.listeners.delete(listener);
    },
    () => choice.chosen,
    () => choice.chosen,
  );
}
