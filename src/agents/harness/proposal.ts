// What a CLI agent's edit would change, for the approval the person answers. The agent names the paths, so
// nothing is read that the agent's own read tool could not read: beneath the workspace, a regular file,
// within a bound, without ever waiting on it.
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { PathEscapeError } from "@godspeedai/cognate-execution";
import { readTextUpTo } from "../../capabilities/agentPorts.ts";
import { containedLocalWorld } from "../../localContainment.ts";
import { simpleDiff, TOOL_OUTPUT_LIMIT } from "./types.ts";

const MAX_COMPARED_BYTES = 1_000_000;

export interface ProposedChange {
  readonly path: string;
  readonly oldText: string;
  readonly newText: string;
}

export interface Proposal {
  /** Every file the request names, as shown to the person. */
  readonly files: readonly string[];
  readonly diff: string;
  /** What the person has to be told because the diff does not say it. */
  readonly notes: readonly string[];
  /** The whole change to a file sent by its new content, for the finished call. */
  readonly full?: string;
}

const inside = (root: string, path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** Whether the closest thing that exists on the way to `path` lies in the workspace. A link that leads nowhere does not. */
async function leadsInside(root: string, path: string): Promise<boolean> {
  const realRoot = await realpath(root);
  for (let at = path; ; at = dirname(at)) {
    if (await lstat(at).then(() => true, () => false)) {
      const real = await realpath(at).catch(() => undefined);
      return real !== undefined && inside(realRoot, real);
    }
    if (dirname(at) === at) return false;
  }
}

/**
 * The one file a path means to the system, links followed, whether or not it exists yet. Undefined where
 * that is in doubt: ".." after a link or after what is not there, a link leading nowhere, a path through a file.
 */
export async function systemName(cwd: string, named: string): Promise<string | undefined> {
  // Not normalised first: "link/.." is not where it started.
  const whole = isAbsolute(named) ? named : `${cwd}${sep}${named}`;
  let at = parse(whole).root;
  for (const part of whole.slice(at.length).split(sep === "/" ? "/" : /[\\/]/)) {
    if (part === "" || part === ".") continue;
    if (part !== "..") at = join(at, part);
    else if ((await lstat(at).catch(() => undefined))?.isDirectory()) at = dirname(at);
    else return undefined;
  }
  const missing: string[] = [];
  for (;;) {
    const found = await lstat(at).then(() => true, (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? false : undefined));
    if (found === undefined) return undefined;
    if (found) {
      const real = await realpath(at).catch(() => undefined);
      return real === undefined ? undefined : join(real, ...missing);
    }
    missing.unshift(basename(at));
    at = dirname(at);
  }
}

/** The file as it is now; `outside` when it is not the workspace's, `unreadable` when it cannot be compared. */
async function current(cwd: string, named: string): Promise<{ readonly text: string } | "outside" | "unreadable"> {
  const { fileSystem } = containedLocalWorld();
  try {
    const path = fileSystem.resolve(cwd, named);
    if (!(await leadsInside(cwd, path))) return "outside";
    return { text: await readTextUpTo(fileSystem, path, MAX_COMPARED_BYTES) };
  } catch (error) {
    if (error instanceof PathEscapeError) return "outside";
    return (error as { code?: string }).code === "ENOENT" ? { text: "" } : "unreadable";
  }
}

export async function describeProposal(options: {
  readonly cwd: string;
  /** Paths named without a change shown for them. */
  readonly named: readonly string[];
  /** Changes the agent sent as old and new text. */
  readonly changes: readonly ProposedChange[];
  /** A file the agent sent by its new content only. */
  readonly whole?: { readonly path: string; readonly content: string };
}): Promise<Proposal> {
  const { cwd, changes, whole } = options;
  const files = new Map<string, string>();
  for (const path of [...changes.map((c) => c.path), ...options.named, ...(whole ? [whole.path] : [])]) {
    const abs = resolve(cwd, path);
    files.set(abs, inside(resolve(cwd), abs) ? relative(cwd, abs) || "." : abs);
  }
  const changed = new Map<string, ProposedChange[]>();
  for (const change of changes) {
    const abs = resolve(cwd, change.path);
    const of = changed.get(abs);
    if (of) of.push(change);
    else changed.set(abs, [change]);
  }
  const sections: { readonly name: string; readonly text: string }[] = [];
  const outside: string[] = [];
  const unshown: string[] = [];
  let full: string | undefined;
  for (const [abs, name] of files) {
    const now = await current(cwd, abs);
    if (now === "outside") outside.push(name);
    const given = changed.get(abs);
    if (given) {
      for (const change of given) sections.push({ name, text: simpleDiff(name, change.oldText, change.newText, 3) });
    } else if (whole && resolve(cwd, whole.path) === abs && typeof now === "object") {
      sections.push({ name, text: simpleDiff(name, now.text, whole.content, 3) });
      full = simpleDiff(name, now.text, whole.content);
    } else unshown.push(name);
  }
  // Only whole sections are shown, so a part of a change is never taken for all of it.
  let diff = "";
  for (const { name, text } of sections) {
    const next = diff ? `${diff}\n${text}` : text;
    if (/… \[truncated \d+ chars\]$/.test(text) || next.length > TOOL_OUTPUT_LIMIT) unshown.push(name);
    else diff = next;
  }
  const notes = [
    outside.length ? `Outside the workspace (not read by Workbench): ${outside.join(", ")}.` : "",
    unshown.length ? `Not shown here in full: ${[...new Set(unshown)].join(", ")}. Approving covers it too.` : "",
  ].filter(Boolean);
  return { files: [...files.values()], diff, notes, ...(full === undefined ? {} : { full }) };
}
