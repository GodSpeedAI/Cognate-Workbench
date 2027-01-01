// Putting the files back as they were when a message was sent. A copy is taken at the start of each
// turn; going back discards what is there now and restores the copy, both by the acts the Changes tab
// already uses, so nothing is destroyed: what was there is itself a point to go back to.
import type { ExecutionWorldProvider } from "@godspeedai/cognate-execution";
import { mustGit, runGit } from "./gitOps.ts";
import { gitDiscard, gitRestore, gitSave, gitStatus } from "./gitReview.ts";

/** The files at one moment: the commit that was checked out and, if any were changed, their saved copy. */
export interface FilesPoint { readonly directory: string; readonly head: string; readonly ref?: string }

const CHECKPOINTS = "refs/workbench/checkpoints/";
const IDENTITY = ["-c", "user.name=Workbench", "-c", "user.email=workbench@localhost", "-c", "commit.gpgsign=false"];

const name = (id: string): string => {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(id)) throw new Error("that is not a message");
  return `${CHECKPOINTS}${id}`;
};

/** A copy is taken unasked, so nothing the repository names may run for it. */
const quietly = (provider: ExecutionWorldProvider): ExecutionWorldProvider => ({
  ...provider,
  process: {
    ...provider.process,
    exec: (spec, options) => provider.process.exec(spec.argv[0] === "git" ? { ...spec, argv: ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...spec.argv.slice(1)] } : spec, options),
  },
});

/** Keep a copy for the message `id`. The first copy stands: a run that starts again does not replace it. */
export async function checkpointFiles(world: ExecutionWorldProvider, directory: string, id: string): Promise<void> {
  const provider = quietly(world);
  const ref = name(id);
  if ((await runGit(provider, directory, ["rev-parse", "--verify", "--quiet", ref])).ok) return;
  const point: FilesPoint = { directory, ...(await gitSave(provider, directory)) };
  const commit = mustGit(await runGit(provider, directory, [...IDENTITY, "commit-tree", `${point.head}^{tree}`, "-p", point.head, "-m", JSON.stringify(point)]), "keeping a copy of the files").stdout.trim();
  mustGit(await runGit(provider, directory, ["update-ref", ref, commit, ""]), "keeping a copy of the files");
}

/** Put the files back as they were when message `id` was sent. */
export async function rewindFiles(provider: ExecutionWorldProvider, directory: string, id: string): Promise<{ readonly undo: FilesPoint }> {
  const kept = await runGit(provider, directory, ["log", "-1", "--format=%B", name(id), "--"]);
  if (!kept.ok) throw new Error("No copy of the files was kept for that message.");
  return rewindTo(provider, directory, JSON.parse(kept.stdout) as FilesPoint);
}

/** Go to `point`, and say how to get back. Refused, changing nothing, once the checked-out commit differs. */
export async function rewindTo(provider: ExecutionWorldProvider, directory: string, point: FilesPoint): Promise<{ readonly undo: FilesPoint }> {
  if (point.directory !== directory) throw new Error("That copy is of another folder, so nothing was changed.");
  const head = mustGit(await runGit(provider, directory, ["rev-parse", "HEAD"]), "reading the repository").stdout.trim();
  if (head !== point.head) throw new Error("A commit was made or the branch changed since then, so the files were left as they are.");
  if (point.ref && !(await runGit(provider, directory, ["rev-parse", "--verify", "--quiet", `${point.ref}^{commit}`])).ok) throw new Error("No copy of the files was kept for that moment.");
  const status = await gitStatus(provider, directory);
  if (!status.repository) throw new Error(status.reason);
  if (status.truncated) throw new Error("There are too many changed files to rewind.");
  const ref = status.files.length ? (await gitDiscard(provider, directory, status.files.map(file => ({ path: file.path, fingerprint: file.fingerprint })))).ref : undefined;
  const undo: FilesPoint = { directory, head, ...(ref ? { ref } : {}) };
  if (point.ref) {
    try {
      await gitRestore(provider, directory, point.ref);
    } catch (error) {
      if (ref) await gitRestore(provider, directory, ref);
      throw error;
    }
  }
  return { undo };
}
