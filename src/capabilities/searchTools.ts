// `tool.grep` / `tool.glob`: read-only search over the workspace's own execution world. They walk with the
// filesystem capabilities (no process), so they work where commands are refused. Symbolic links are never
// followed: the walk cannot leave the workspace root.
import { lineMatcher, MatchTimeout, type LineMatch } from "./lineMatcher.ts";

export const MAX_GREP_MATCHES = 200;
export const MAX_GLOB_RESULTS = 500;
export const MAX_SEARCH_FILES = 5_000;
export const MAX_FILE_BYTES = 1024 * 1024;
const MAX_LINE = 500;
export const SEARCH_TIME_MS = 15_000;
/** Lines are matched in batches, so one slow process or message covers many small files. */
const BATCH_LINES = 20_000;
const BATCH_CHARS = 4_000_000;
export interface SearchLimits {
  readonly timeoutMs?: number;
  /** The ripgrep to use; null searches without it. */
  readonly rg?: string | null;
  /** The call's own signal: a cancelled call ends its search. */
  readonly signal?: AbortSignal;
}
/** Not walked into; a `path` that names one (or goes into one) is searched. */
const SKIPPED_DIRS = new Set([".git", ".hg", ".svn", "node_modules", "target", "dist", ".venv", "__pycache__", ".next", ".cache"]);

export interface SearchIo {
  resolve(path: string): Promise<string>;
  list(path: string): Promise<readonly { readonly name: string; readonly kind: string }[]>;
  stat(path: string): Promise<{ readonly kind: string; readonly size?: number } | null | undefined>;
  read(path: string): Promise<string>;
}

export interface GrepInput {
  readonly pattern: string;
  readonly path?: string;
  readonly glob?: string;
  readonly case_insensitive?: boolean;
  readonly limit?: number;
}
export interface SearchResult {
  readonly text: string;
  readonly count: number;
  readonly truncated: boolean;
}

interface Found { readonly rel: string; readonly abs: string }

const join = (dir: string, name: string) => (dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`);

/** The starting point, reached one listed entry at a time so a symbolic link is refused rather than followed. */
async function start(io: SearchIo, tool: string, path: string | undefined): Promise<{ readonly rel: string; readonly abs: string; readonly file: boolean }> {
  let abs = await io.resolve(".");
  const target = await io.resolve(path && path.trim() ? path : ".");
  if (target === abs) return { rel: "", abs, file: false };
  const parts = target.slice(abs.length).split(/[\\/]+/).filter(Boolean);
  let file = false;
  for (let i = 0; i < parts.length; i++) {
    const entry = (await io.list(abs)).find((e) => e.name === parts[i]);
    if (!entry) throw new Error(`${tool}: no such file or folder: ${path}`);
    if (entry.kind !== "file" && entry.kind !== "directory") throw new Error(`${tool}: ${path} goes through a symbolic link or special file, which search does not follow`);
    abs = join(abs, entry.name);
    file = entry.kind === "file";
  }
  return { rel: parts.join("/"), abs, file };
}

async function walk(io: SearchIo, from: { rel: string; abs: string; file: boolean }, visit: (file: Found) => Promise<boolean>): Promise<{ readonly capped: boolean }> {
  if (from.file) {
    await visit(from);
    return { capped: false };
  }
  const queue: Found[] = [from];
  let files = 0;
  while (queue.length > 0) {
    const dir = queue.shift()!;
    let entries;
    try { entries = await io.list(dir.abs); } catch { continue; }
    for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      const child = { rel: dir.rel ? `${dir.rel}/${entry.name}` : entry.name, abs: join(dir.abs, entry.name) };
      if (entry.kind === "directory") {
        if (!SKIPPED_DIRS.has(entry.name)) queue.push(child);
      } else if (entry.kind === "file") {
        if (++files > MAX_SEARCH_FILES) return { capped: true };
        if (!(await visit(child))) return { capped: false };
      }
    }
  }
  return { capped: false };
}

/** A long line, cut to the part that holds the match. `column` counts from 1. */
function shown(line: string, column: number): string {
  if (line.length <= MAX_LINE) return line;
  const from = Math.max(0, Math.min(column - 1 - MAX_LINE / 5, line.length - MAX_LINE));
  return `${line.slice(from, from + MAX_LINE)} […line cut, ${line.length} characters; shown from character ${from + 1}]`;
}

/** A glob without a slash matches the file name anywhere, as in ripgrep. Bun's matcher is native and
 *  does not backtrack without bound, as a glob turned into a regular expression can. */
function globber(pattern: string): (rel: string) => boolean {
  const glob = new Bun.Glob(pattern);
  return (rel) => glob.match(pattern.includes("/") ? rel : rel.slice(rel.lastIndexOf("/") + 1));
}

export async function grep(io: SearchIo, input: GrepInput, limits: SearchLimits = {}): Promise<SearchResult> {
  if (typeof input.pattern !== "string" || !input.pattern) throw new Error("tool.grep: pattern is required");
  try {
    new RegExp(input.pattern);
  } catch (error) {
    throw new Error(`tool.grep: pattern is not a valid regular expression (${error instanceof Error ? error.message : String(error)})`);
  }
  const limit = Math.max(1, Math.min(MAX_GREP_MATCHES, Math.floor(Number(input.limit) || MAX_GREP_MATCHES)));
  const timeoutMs = limits.timeoutMs ?? SEARCH_TIME_MS;
  const deadline = Date.now() + timeoutMs;
  const from = await start(io, "tool.grep", input.path);
  const wanted = input.glob && !from.file ? globber(input.glob) : undefined;
  limits.signal?.throwIfAborted();
  const matcher = lineMatcher(input.pattern, input.case_insensitive === true, limits.rg);
  const abort = () => matcher.close();
  limits.signal?.addEventListener("abort", abort, { once: true });
  const matches: string[] = [];
  let truncated = false;
  let timedOut = false;
  let skippedLarge = 0;
  let lines: string[] = [];
  let origin: string[] = [];
  let chars = 0;
  let cutLines = false;
  const flush = async (): Promise<boolean> => {
    if (lines.length === 0) return true;
    let found: readonly LineMatch[];
    try {
      // One more than there is room for, so that leaving some out is known.
      found = await matcher.match(lines, deadline, limit - matches.length + 1);
    } catch (error) {
      if (!(error instanceof MatchTimeout)) throw error;
      timedOut = true;
      return false;
    }
    for (const { index, column } of found) {
      if (matches.length >= limit) { truncated = true; return false; }
      // Matched whole; only what is shown is shortened.
      const line = lines[index]!;
      if (line.length > MAX_LINE) cutLines = true;
      matches.push(`${origin[index]}: ${shown(line, column)}`);
    }
    lines = [];
    origin = [];
    chars = 0;
    return true;
  };
  let capped = false;
  try {
    let stopped = false;
    ({ capped } = await walk(io, from, async (file) => {
      limits.signal?.throwIfAborted();
      if (Date.now() >= deadline) { timedOut = true; stopped = true; return false; }
      if (wanted && !wanted(file.rel)) return true;
      const stat = await io.stat(file.abs).catch(() => null);
      if (!stat) return true;
      if ((stat.size ?? 0) > MAX_FILE_BYTES) { skippedLarge++; return true; }
      let text: string;
      try { text = await io.read(file.abs); } catch (error) {
        if (error instanceof Error && error.message.includes("is not loaded")) skippedLarge++;
        return true;
      }
      // It can have grown since its size was asked.
      if (Buffer.byteLength(text) > MAX_FILE_BYTES) { skippedLarge++; return true; }
      if (text.includes("\0")) return true;
      for (const [i, line] of text.split("\n").entries()) {
        lines.push(line);
        chars += line.length;
        origin.push(`${file.rel}:${i + 1}`);
      }
      if (lines.length < BATCH_LINES && chars < BATCH_CHARS) return true;
      stopped = !(await flush());
      return !stopped;
    }));
    if (!stopped) await flush();
    limits.signal?.throwIfAborted();
  } catch (error) {
    // Closing the matcher is how an abort ends a match, so say why rather than that it closed.
    limits.signal?.throwIfAborted();
    throw error;
  } finally {
    limits.signal?.removeEventListener("abort", abort);
    matcher.close();
  }
  const slow = `the search stopped after ${Math.round(timeoutMs / 100) / 10} seconds: the pattern is too slow or there is too much to search. Use a simpler pattern or a smaller path`;
  if (timedOut && matches.length === 0) throw new Error(`tool.grep: ${slow}`);
  const notes = [
    timedOut ? `[incomplete: ${slow}]` : "",
    truncated ? `[truncated: only the first ${limit} matches are shown; narrow the pattern, path or glob]` : "",
    capped ? `[truncated: stopped after ${MAX_SEARCH_FILES} files; search a smaller path]` : "",
    cutLines ? `[lines over ${MAX_LINE} characters are cut to the part that holds the match]` : "",
    skippedLarge ? `[${skippedLarge} file(s) over 1 MB were not searched]` : "",
  ].filter(Boolean);
  return { text: [...(matches.length ? matches : ["No matches."]), ...notes].join("\n"), count: matches.length, truncated: truncated || capped || timedOut };
}

export async function glob(io: SearchIo, input: { readonly pattern: string; readonly path?: string }): Promise<SearchResult> {
  if (typeof input.pattern !== "string" || !input.pattern) throw new Error("tool.glob: pattern is required");
  const from = await start(io, "tool.glob", input.path);
  const wanted = globber(input.pattern);
  const found: string[] = [];
  let truncated = false;
  const { capped } = await walk(io, from, async (file) => {
    const local = from.rel && !from.file ? file.rel.slice(from.rel.length + 1) : file.rel;
    if (!wanted(local)) return true;
    if (found.length >= MAX_GLOB_RESULTS) { truncated = true; return false; }
    found.push(file.rel);
    return true;
  });
  const note = truncated || capped ? [`[truncated: the list is incomplete; narrow the pattern or path]`] : [];
  return { text: [...(found.length ? found : ["No files match."]), ...note].join("\n"), count: found.length, truncated: truncated || capped };
}
