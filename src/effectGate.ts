// An agent turn changes the world only through the doors named here. Whether it still may is asked at the
// door, after every wait that comes before it, so nothing acts on an answer given earlier. The turn says how
// to ask; code outside a turn is not affected.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ExecutionWorldProvider, ExecutionWorldRegistry } from "@godspeedai/cognate-execution";
import type { CreatingFileSystem } from "./capabilities/agentPorts.ts";

/** The doors, what each is asked before, and what a refusal at it says did not happen. */
export const DOORS = {
  /** Before a process starts: local, contained or remote. */
  process: "no process is started",
  /** Inside whatever commits a write: before bytes are put under a name in the workspace, or one is removed. */
  file: "no file is changed",
  /** Before a tool call is sent to a running plugin or MCP server. */
  server: "nothing is sent to the server",
  /** Before a bound CLI agent is started or sent anything. */
  agent: "the CLI agent is not started or sent anything",
} as const;
export type Door = keyof typeof DOORS;

export type MayAct = () => Promise<boolean>;

// Made on first use: the page bundles the agent's tool definitions, and with them this file, where there is
// no such thing to construct.
let store: AsyncLocalStorage<{ mayAct: MayAct }> | undefined;
const turns = () => (store ??= new AsyncLocalStorage());

export class EffectRefusedError extends Error {
  override readonly name = "EffectRefusedError";
  constructor(door: Door) {
    super(`the person chose Read Only, so ${DOORS[door]}`);
  }
}

/** Runs a turn. It can do nothing until it has said how to ask. */
export async function withinTurn<T>(work: (decide: (mayAct: MayAct) => void) => Promise<T>): Promise<T> {
  const turn: { mayAct: MayAct } = { mayAct: async () => false };
  try {
    return await turns().run(turn, () => work((mayAct) => { turn.mayAct = mayAct; }));
  } finally {
    // Something long-lived set up during the turn must not stay bound by it.
    turn.mayAct = async () => true;
  }
}

/** The current turn's question, for a door that is passed later from outside it. An answer that cannot be had
 *  is no. */
export function turnQuestion(): MayAct | undefined {
  const ask = turns().getStore()?.mayAct;
  return ask && (() => ask().catch(() => false));
}

export const mayActNow = async (): Promise<boolean> => (await turnQuestion()?.()) ?? true;

export async function assertMayAct(door: Door): Promise<void> {
  if (!(await mayActNow())) throw new EffectRefusedError(door);
}

/** `writeText` as providers take it; the released port does not name the third argument, and ignores it. */
interface Sending {
  writeText(path: string, content: string, options: { readonly beforeSend: () => Promise<void> }): Promise<void>;
}

/** For a provider that waits before it sends (SSH connecting): it asks again once it has. */
function askAgain(door: Door): () => Promise<void> {
  const ask = turnQuestion();
  return async () => {
    if (ask && !(await ask())) throw new EffectRefusedError(door);
  };
}

/** Every world the registry hands out asks before it starts anything. */
export function gatedRegistry<R extends ExecutionWorldRegistry>(registry: R): R {
  const gated = new WeakMap<ExecutionWorldProvider, ExecutionWorldProvider>();
  const gate = (world: ExecutionWorldProvider): ExecutionWorldProvider => {
    const { fileSystem } = world;
    const { createText, replaceText } = fileSystem as CreatingFileSystem;
    return {
      ...world,
      process: {
        async exec(spec, options) {
          await assertMayAct("process");
          const asking = { ...options, beforeSend: askAgain("process") };
          const result = await world.process.exec(spec, asking);
          // Stopped, perhaps before anything was sent, a provider can answer with no exit status. That is
          // no outcome of the command, so no caller gets to read it as one.
          if (result.exitCode === -1) options?.signal?.throwIfAborted();
          return result;
        },
      },
      // This machine's files ask where the write is committed (`localContainment.ts`). A sandbox or another
      // machine writes by running a command of its own, and this is the last place before it.
      fileSystem: world.kind === "local" ? fileSystem : {
        ...fileSystem,
        async writeText(path, content) {
          await assertMayAct("file");
          return (fileSystem as Sending).writeText(path, content, { beforeSend: askAgain("file") });
        },
        ...(createText ? {
          async createText(path: string, content: string) {
            await assertMayAct("file");
            return createText.call(fileSystem, path, content);
          },
        } : {}),
        ...(replaceText ? {
          async replaceText(path: string, content: string, read: string) {
            await assertMayAct("file");
            return replaceText.call(fileSystem, path, content, read);
          },
        } : {}),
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
