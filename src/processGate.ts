// Whether an agent turn may start a process is asked where the process is started, so no caller can start
// one on an answer it got earlier. The turn says how to ask; code outside a turn is not affected.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ExecutionWorldProvider, ExecutionWorldRegistry } from "@godspeedai/cognate-execution";

type MayStart = () => Promise<boolean>;

// Made on first use: the page bundles the agent's tool definitions, and with them this file, where there is
// no such thing to construct.
let store: AsyncLocalStorage<{ mayStart: MayStart }> | undefined;
const turns = () => (store ??= new AsyncLocalStorage());

export class StartRefusedError extends Error {
  override readonly name = "StartRefusedError";
  constructor() {
    super("the person chose Read Only, so no process is started");
  }
}

/** Runs a turn. Nothing starts until the turn has said how to ask. */
export async function withinTurn<T>(work: (decide: (mayStart: MayStart) => void) => Promise<T>): Promise<T> {
  const turn: { mayStart: MayStart } = { mayStart: async () => false };
  try {
    return await turns().run(turn, () => work((mayStart) => { turn.mayStart = mayStart; }));
  } finally {
    // Something long-lived set up during the turn must not stay bound by it.
    turn.mayStart = async () => true;
  }
}

export const mayStartNow = async (): Promise<boolean> => (await turns().getStore()?.mayStart()) ?? true;

export async function assertMayStart(): Promise<void> {
  if (!(await mayStartNow())) throw new StartRefusedError();
}

/** Every world the registry hands out asks before it starts anything. */
export function gatedRegistry<R extends ExecutionWorldRegistry>(registry: R): R {
  const gated = new WeakMap<ExecutionWorldProvider, ExecutionWorldProvider>();
  const gate = (world: ExecutionWorldProvider): ExecutionWorldProvider => {
    const { fileSystem } = world;
    return {
      ...world,
      process: {
        async exec(spec, options) {
          await assertMayStart();
          return world.process.exec(spec, options);
        },
      },
      // Another machine's files are written by running a command there.
      fileSystem: world.kind === "local" ? fileSystem : {
        ...fileSystem,
        async writeText(path, content) {
          await assertMayStart();
          return fileSystem.writeText(path, content);
        },
      },
    };
  };
  return {
    ...registry,
    get(worldId) {
      const world = registry.get(worldId);
      let view = gated.get(world);
      if (!view) gated.set(world, (view = gate(world)));
      return view;
    },
  };
}
