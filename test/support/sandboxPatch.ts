// A workspace, the sandbox's copy of it and the change set between them, without a sandbox.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { syncCopy, type Snapshot } from "../../src/agents/harness/governed/copy.ts";
import { GovernedHarness } from "../../src/agents/harness/governed/host.ts";
import { computePatch } from "../../src/agents/harness/governed/patch.ts";

export async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

export const gitInit = (cwd: string, ...args: string[][]): void => {
  for (const command of [["init", "-q"], ...args]) {
    const r = Bun.spawnSync(["git", "-c", "user.email=a@b", "-c", "user.name=a", "-c", "protocol.file.allow=always", ...command], { cwd });
    if (!r.success) throw new Error(`git ${command.join(" ")}: ${r.stderr.toString()}`);
  }
};

export async function sandbox(files: Record<string, string> = {}) {
  const top = await mkdtemp(join(tmpdir(), "gov-tree-"));
  const root = join(top, "ws");
  const directory = join(top, "sandboxes");
  const session = join(directory, createHash("sha256").update("s1").digest("hex").slice(0, 32));
  const copy = join(session, "copy");
  await mkdir(root, { recursive: true });
  await mkdir(copy, { recursive: true });
  await writeTree(root, files);
  let snapshot: Snapshot = {};
  const sync = async () => {
    const synced = await syncCopy(root, copy, snapshot);
    snapshot = synced.snapshot;
    return synced;
  };
  /** Sync, let `edit` play the sandbox, and return the change set with what applies it. */
  const propose = async (edit: (copy: string) => Promise<void>) => {
    const synced = await sync();
    await edit(copy);
    const computed = (await computePatch({ root, copy, snapshot: synced.snapshot, readOnly: synced.listing.readOnly, repositories: synced.listing.repositories, withheld: synced.listing.withheld, store: join(session, "patches"), identity: { runId: "r1", sessionId: "s1", workspaceId: "w1" } }))!;
    const { patch } = computed;
    const request = { sessionId: "s1", patchId: patch.id, patchDigest: patch.patchDigest, baseDigest: patch.baseDigest };
    const dir = join(session, "patches", patch.id);
    const host = new GovernedHarness({ directory } as never);
    return { patch, dir, request, host, apply: (over: Record<string, string> = {}, run = "r1", at = root) => host.apply({ ...request, ...over }, run, at) };
  };
  return { top, root, copy, directory, sync, propose, done: () => rm(top, { recursive: true, force: true }) };
}
