// Putting the files back as they were when a message was sent. A copy is taken at the start of each
// turn; going back discards what is there now and restores the copy, both by the acts the Changes tab
// already uses, so nothing is destroyed: what was there is itself a point to go back to. Ignored
// files and files removed from the index are never copied or written.
import type { ExecutionWorldProvider } from "@godspeedai/cognate-execution";
import { mustGit, runGit } from "./gitOps.ts";
import { gitDiscard, gitInTheWay, gitRestore, gitSave, gitState } from "./gitReview.ts";

/** The files at one moment: the commit that was checked out and, if any were changed, their saved copy. */
export interface FilesPoint {
  readonly directory: string;
  readonly head: string;
  readonly ref?: string;
  /** Files removed from the index then, which the copy therefore does not hold. */
  readonly left?: readonly string[];
  /** A change was there that the copy could not hold: it cannot be rewound to. */
  readonly omitted?: true;
  /** The ignore rules then, which decide the files a rewind handles. */
  readonly rules: string;
  /** On a way back: everything as the rewind left it, to tell whether work was done since. */
  readonly after?: string;
}

/** Done, with the way back; or nothing changed, because going there would discard later work. */
export type Rewound = { readonly undo: FilesPoint; readonly confirm?: undefined } | { readonly confirm: true; readonly undo?: undefined };

/** A rewind that failed after it began to change files, with the way back to how they were. */
export class RewindError extends Error {
  constructor(message: string, readonly undo: FilesPoint) { super(message); }
}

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
  // A message's copy has no `after`, so it never asks: the person confirmed the rewind itself.
  return await rewindTo(provider, directory, JSON.parse(kept.stdout) as FilesPoint) as { readonly undo: FilesPoint };
}

/** Go to `point`, and say how to get back. Everything that could stop it is checked before the
 *  first write, and each check refuses with nothing changed. A way back asks first (`confirmed`)
 *  when anything it could alter changed after it was given. */
export async function rewindTo(provider: ExecutionWorldProvider, directory: string, point: FilesPoint, confirmed = false): Promise<Rewound> {
  const refuse = (why: string) => new Error(`${why} Nothing was changed.`);
  if (point.directory !== directory) throw refuse("That copy is of another folder.");
  const head = mustGit(await runGit(provider, directory, ["rev-parse", "HEAD"]), "reading the repository").stdout.trim();
  if (head !== point.head) throw refuse("A commit was made or the branch changed since then.");
  if (point.ref && !(await runGit(provider, directory, ["rev-parse", "--verify", "--quiet", `${point.ref}^{commit}`])).ok) throw refuse("No copy of the files was kept for that moment.");
  const now = await gitState(provider, directory);
  if (point.omitted) throw refuse("The copy from then does not hold every change (a renamed file whose old name was used again, or a file only marked to be added).");
  if (now.omitted) throw refuse("A renamed file's old name is used again, or a file is only marked to be added: sort that out first.");
  const then = point.left ?? [];
  const differ = [...now.left.filter(path => !then.includes(path)), ...then.filter(path => !now.left.includes(path))];
  if (differ.length) throw refuse(`${differ.join(", ")}: removed from Git's index or put back since then.`);
  if (now.rules !== point.rules) throw refuse("The ignore rules changed since then.");
  const blocked = point.ref ? await gitInTheWay(provider, directory, point.ref, now.files) : undefined;
  if (blocked !== undefined) throw refuse(`'${blocked}' is in the way: it is ignored, or is now a folder.`);
  if (point.after !== undefined && point.after !== now.digest && !confirmed) return { confirm: true };

  const kept = now.left.length ? { left: now.left } : {};
  let ref: string | undefined;
  let writing = false;
  try {
    const discarded = now.files.length
      ? await gitDiscard(provider, directory, now.files.map(file => ({ path: file.path, fingerprint: file.fingerprint })), saved => { ref = saved; })
      : undefined;
    // A file Git or the restore left as it was is a failed rewind, not a note.
    const incomplete = (notes: readonly string[]) => new Error(`The rewind is incomplete: ${notes.join(" ")}${ref ? ` What was there before is saved as ${ref}.` : ""}`);
    if (discarded?.notes?.length) throw incomplete(discarded.notes);
    if (point.ref) {
      writing = true;
      let notes: readonly string[] | undefined;
      try {
        notes = (await gitRestore(provider, directory, point.ref)).notes;
      } catch (error) {
        if (!ref) throw error;
        let back: readonly string[] = [];
        try {
          back = (await gitRestore(provider, directory, ref)).notes ?? [];
        } catch (again) {
          back = [(again as Error).message];
        }
        if (back.length) throw incomplete([(error as Error).message, ...back]);
        // Everything is back as it was, so there is nothing to undo.
        ref = undefined;
        writing = false;
        throw error;
      }
      if (notes?.length) throw incomplete(notes);
    }
    const { digest } = await gitState(provider, directory);
    return { undo: { directory, head, ...(ref ? { ref } : {}), ...kept, rules: now.rules, after: digest } };
  } catch (error) {
    if (!ref && !writing) throw error;
    // Described as it is now, so that the way back is not refused for what the failure left.
    const after = await gitState(provider, directory).catch(() => undefined);
    throw new RewindError((error as Error).message, {
      directory, head, ...(ref ? { ref } : {}),
      ...(after?.left.length ? { left: after.left } : {}),
      rules: after?.rules ?? now.rules,
      after: after?.digest ?? "",
    });
  }
}
