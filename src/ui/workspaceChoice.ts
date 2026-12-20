/**
 * The one way the browser chooses a workspace: a row, the first-run chooser and each tab of Add workspace go through it.
 *
 * The server records the choice, and the `workspaces` projection brings it back a moment later. Until then the chosen
 * workspace is already the current one here. What a person writes or sends in that moment must not go to the workspace
 * they left.
 *
 * Only the server knows in which order choices, deletions and other windows' choices were recorded. So a choice made
 * here counts exactly until the projection names it among the recorded ones; from then on the projection decides.
 */
import { useCognate, useProjection } from "@godspeedai/cognate-react";
import { useSyncExternalStore } from "react";
import type { WorkspaceRow } from "../sidebarView.ts";

type Client = ReturnType<typeof useCognate>;
interface Choices {
  /** The listed workspace that was clicked last, while the server has not answered. */
  readonly asking?: WorkspaceRow | undefined;
  /** What the server took, in the order it was asked. */
  readonly taken: readonly { readonly asked: number; readonly choiceId: string; readonly workspace: WorkspaceRow }[];
}
interface Store { choices: Choices; asked: number; readonly listeners: Set<() => void> }
const stores = new WeakMap<object, Store>();
function storeOf(client: Client): Store {
  let store = stores.get(client);
  if (!store) stores.set(client, (store = { choices: { taken: [] }, asked: 0, listeners: new Set() }));
  return store;
}
function put(store: Store, change: Partial<Choices>): void {
  store.choices = { ...store.choices, ...change };
  for (const listener of store.listeners) listener();
}

/** Chooses the workspace `input` names. A `known` row is current from the click on, a new one from the server's answer on. */
export async function chooseWorkspace(
  client: Client,
  input: { readonly path: string; readonly worldId?: string },
  options: { readonly known?: WorkspaceRow; readonly capability?: string } = {},
): Promise<void> {
  const store = storeOf(client);
  const asked = ++store.asked;
  put(store, { asking: options.known });
  try {
    const made = (await client.invoke(options.capability ?? "workspace.select", input as never)) as unknown as {
      readonly workspaceId: string; readonly root: string; readonly title?: string; readonly executionWorldId: string; readonly choiceId: string;
    };
    const workspace = options.known ?? {
      id: made.workspaceId,
      root: made.root,
      title: made.title ?? made.root.split("/").filter(Boolean).pop() ?? made.workspaceId,
      executionWorldId: made.executionWorldId,
    };
    const taken = [...store.choices.taken, { asked, choiceId: made.choiceId, workspace }].sort((a, b) => a.asked - b.asked);
    put(store, { taken: taken.slice(-8) });
  } finally {
    if (asked === store.asked) put(store, { asking: undefined });
  }
}

/** The workspace chosen here that the projection does not know of yet, if there is one. */
export function useChosenWorkspace(): WorkspaceRow | undefined {
  const store = storeOf(useCognate());
  const recorded = useProjection("workspaces")?.find((row) => row.key === "choices")?.value as readonly string[] | undefined;
  const choices = useSyncExternalStore(
    (listener) => {
      store.listeners.add(listener);
      return () => store.listeners.delete(listener);
    },
    () => store.choices,
    () => store.choices,
  );
  return choices.asking ?? choices.taken.findLast((choice) => !recorded?.includes(choice.choiceId))?.workspace;
}
