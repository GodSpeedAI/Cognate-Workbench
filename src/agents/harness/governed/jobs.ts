// The file work that grows with the workspace: listing, copying, hashing, and the snapshot itself. It runs
// in a worker (jobsWorker.ts), so it never holds the server's thread; the snapshot never crosses back.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { HarnessEvent } from "../types.ts";
import { Dir, Slice } from "./beneath.ts";
import { COPY_LIMITS, maskFolders, syncCopy, type Listing, type Mask, type Snapshot } from "./copy.ts";
import { computePatch, patchEvent, writeJournal, type PatchLimits } from "./patch.ts";

/** What a turn needs to remember about its copy, without the snapshot. */
export type CopyInfo = Pick<Listing, "readOnly" | "repositories" | "withheld" | "unnamed">;

export interface Jobs {
  /** Make the session's copy equal to the workspace and record the snapshot beside it. */
  sync(input: { readonly root: string; readonly session: string }): Promise<CopyInfo>;
  masks(input: { readonly folders: readonly { readonly path: string; readonly descriptor: number }[] }): Promise<{ mounted: string[]; masks: Mask[] }>;
  /** The change set between the copy and the snapshot, stored; undefined when nothing changed. */
  compute(input: { readonly root: string; readonly session: string; readonly copyInfo: CopyInfo; readonly identity: { readonly runId: string; readonly sessionId: string; readonly workspaceId: string }; readonly limits?: Partial<PatchLimits> | undefined }): Promise<HarnessEvent | undefined>;
}

const writeJson = (path: string, value: unknown): void => { writeFileSync(`${path}.tmp`, JSON.stringify(value), { mode: 0o600 }); renameSync(`${path}.tmp`, path); };
const readSnapshot = (session: string): { root: string; snapshot: Snapshot } | undefined => {
  try { return JSON.parse(readFileSync(join(session, "snapshot.json"), "utf8")) as { root: string; snapshot: Snapshot }; } catch { return undefined; }
};

export const jobs: { [K in keyof Jobs]: (input: Parameters<Jobs[K]>[0], signal: AbortSignal) => ReturnType<Jobs[K]> } = {
  async sync({ root, session }, signal) {
    const copy = join(session, "copy");
    const previous = readSnapshot(session);
    if (previous && previous.root !== root) await rm(copy, { recursive: true, force: true });
    mkdirSync(copy, { recursive: true, mode: 0o700 });
    const { snapshot, listing } = await syncCopy(root, copy, previous?.root === root ? previous.snapshot : {}, COPY_LIMITS, signal);
    writeJson(join(session, "snapshot.json"), { root, snapshot });
    return { readOnly: listing.readOnly, repositories: listing.repositories, withheld: listing.withheld, unnamed: listing.unnamed };
  },

  async masks({ folders }, signal) {
    const held = folders.map(({ path, descriptor }) => ({ path, dir: Dir.reopen(descriptor) }));
    try { return await maskFolders(held, new Slice(signal), COPY_LIMITS, signal); }
    finally { for (const { dir } of held) dir.close(); }
  },

  async compute({ root, session, copyInfo, identity, limits }, signal) {
    const previous = readSnapshot(session);
    if (previous?.root !== root) throw new Error("the record of what the agent was given is missing");
    const store = join(session, "patches");
    const computed = await computePatch({ signal, root, copy: join(session, "copy"), snapshot: previous.snapshot, ...copyInfo, store, identity, ...(limits ? { limits } : {}) });
    if (!computed) return undefined;
    const { patch, diffs } = computed;
    writeJson(join(session, "last.json"), { patchId: patch.id });
    if (patch.changes.length === 0) writeJournal(join(store, patch.id), "refused", `nothing could be applied: ${patch.leftOut.map((l) => `${l.path} (${l.reason})`).join(", ")}`.slice(0, 500));
    return patchEvent(patch, diffs);
  },
};
