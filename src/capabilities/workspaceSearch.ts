// `workspace.files.search` (J-WS-files-find): find a file by name, or a line by its text. Operator only.
//
// In a Git repository Git decides what counts as a file (tracked plus untracked, ignored excluded);
// elsewhere a bounded walk skips dependency and build folders. Git is run with argument arrays. For
// files of this machine it is the operator's own process (as the operator terminal is), with the
// repository's hooks and file monitor switched off so that searching never runs repository code.
// Other worlds run it through their execution-world provider.
import { opendir, realpath } from "node:fs/promises";
import * as nodePath from "node:path";
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import { fuzzyScore } from "../fuzzy.ts";
import { operatorOnly } from "../workbench/operatorGuard.ts";
import { readInside, walkTree, type WalkEntry } from "./workspaceWalk.ts";
import { type LineMatch, MatcherClosed, MatchTimeout, lineMatcher } from "./lineMatcher.ts";
import { absolute, isWorkspaceTrash, readable, scopeFor, underOrEqual, type Scope, type ScopeOptions } from "./workspaceScope.ts";

const CAPABILITY = "workspace.files.search";
export const MAX_FILES = 20_000;
const MAX_NAME_RESULTS = 200;
const DEFAULT_NAME_RESULTS = 50;
const MAX_MATCHES = 1000;
const DEFAULT_MATCHES = 200;
const MAX_LINE = 300;
const MAX_QUERY = 500;
const MAX_WALK_FILE = 512 * 1024;
const MAX_OUTPUT = 4 * 1024 * 1024;
const MATCH_BATCH_LINES = 5_000;
const MAX_QUEUED_FOLDERS = 10_000;
const MAX_WALK_ENTRIES = 100_000;
// Lines wait in memory until their batch is matched.
const MATCH_BATCH_BYTES = 8 * 1024 * 1024;
const TIME_LIMIT_MS = 10_000;
/** A file list younger than this is used as it is; an older one is rebuilt first. */
const LIST_TTL_MS = 30_000;
const SKIPPED_DIRS = new Set([".git", ".hg", ".svn", "node_modules", "target", "dist", ".venv", "__pycache__", ".next", ".cache"]);
const GIT = ["git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.quotepath=off", "-c", "grep.fullName=false", "-c", "submodule.recurse=false", "-c", "protocol.allow=never"];

export interface SearchInput {
  readonly workspaceId?: unknown;
  readonly mode?: unknown;
  readonly query?: unknown;
  readonly regex?: unknown;
  readonly caseSensitive?: unknown;
  readonly limit?: unknown;
  /** Rebuild the file list before matching names. */
  readonly refresh?: unknown;
}
export interface ContentMatch {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly text: string;
}
export type SearchResult =
  | { readonly mode: "name"; readonly files: readonly { readonly path: string }[]; readonly truncated: boolean }
  | { readonly mode: "content"; readonly matches: readonly ContentMatch[]; readonly truncated: boolean };

interface FileList {
  readonly paths: readonly string[];
  readonly truncated: boolean;
  readonly git: boolean;
  readonly at: number;
}

interface Run {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly cut: boolean;
}

export function rankPaths(paths: readonly string[], query: string, limit: number): { readonly files: { readonly path: string }[]; readonly truncated: boolean } {
  const q = query.trim();
  if (!q) return { files: paths.slice(0, limit).map((path) => ({ path })), truncated: paths.length > limit };
  const scored: { path: string; score: number }[] = [];
  for (const path of paths) {
    const onName = fuzzyScore(q, path.slice(path.lastIndexOf("/") + 1));
    const score = onName === undefined ? fuzzyScore(q, path) : onName + 500;
    if (score !== undefined) scored.push({ path, score });
  }
  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length || (a.path < b.path ? -1 : 1));
  return { files: scored.slice(0, limit).map(({ path }) => ({ path })), truncated: scored.length > limit };
}

/** A long line is cut to a window that still shows the match. */
function excerpt(line: string, column: number): string {
  const text = line.replace(/\r$/, "");
  if (text.length <= MAX_LINE) return text;
  const start = Math.max(0, column - 1 - 60);
  return `${start > 0 ? "…" : ""}${text.slice(start, start + MAX_LINE)}${start + MAX_LINE < text.length ? "…" : ""}`;
}

export function workspaceSearchComponent(options: ScopeOptions & { readonly semanticRef?: SemanticRef }): Component & { invalidate(workspaceId: string): void } {
  const contract = { id: CAPABILITY, version: "1.0.0", semanticRef: options.semanticRef };
  const lists = new Map<string, FileList>();
  /** How often each workspace changed, to tell a listing that was overtaken. */
  const changes = new Map<string, number>();
  const running = new Map<string, AbortController>();

  /** The operator's own Git process; stops reading once there is more output than can be shown. */
  async function hostGit(cwd: string, args: readonly string[], signal: AbortSignal | undefined, maxRecords?: number): Promise<Run> {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))) as Record<string, string>;
    const proc = Bun.spawn([...GIT, ...args], { cwd, env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C.UTF-8" }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    let cut = false;
    const stop = () => proc.kill("SIGKILL");
    const timer = setTimeout(() => { cut = true; stop(); }, TIME_LIMIT_MS);
    signal?.addEventListener("abort", stop, { once: true });
    try {
      const chunks: Uint8Array[] = [];
      let size = 0;
      let records = 0;
      for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
        chunks.push(chunk);
        size += chunk.length;
        if (maxRecords !== undefined) for (const byte of chunk) if (byte === 10) records++;
        if (size > MAX_OUTPUT || (maxRecords !== undefined && records > maxRecords)) { cut = true; stop(); break; }
      }
      const stderr = await new Response(proc.stderr as ReadableStream).text();
      return { stdout: Buffer.concat(chunks).toString("utf8"), stderr, exitCode: await proc.exited, cut };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    }
  }

  async function git(scope: Scope, args: readonly string[], signal: AbortSignal | undefined, maxRecords?: number): Promise<Run> {
    try {
      if (scope.host) return await hostGit(scope.root, args, signal, maxRecords);
      const result = await scope.provider.process.exec({ argv: [...GIT, ...args], cwd: scope.root, timeoutMs: TIME_LIMIT_MS }, signal ? { signal } : undefined);
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, cut: result.timedOut };
    } catch (error) {
      if (signal?.aborted) throw error;
      // No Git in this world: the caller walks instead.
      return { stdout: "", stderr: error instanceof Error ? error.message : String(error), exitCode: 127, cut: false };
    }
  }

  function hidden(scope: Scope, rel: string): boolean {
    const parts = rel.split("/");
    if (isWorkspaceTrash(parts[0]!) || parts.includes("..") || parts.includes(".git")) return true;
    return scope.host && options.protectedHome !== undefined && underOrEqual(nodePath, absolute(scope, rel), options.protectedHome);
  }

  async function readContained(scope: Scope, abs: string): Promise<string | undefined> {
    if (!scope.host) {
      const size = (await scope.provider.fileSystem.stat(abs))?.size;
      return size === undefined || size > MAX_WALK_FILE ? undefined : scope.provider.fileSystem.readText(abs);
    }
    return readInside(abs, async (real) => underOrEqual(nodePath, real, await realpath(scope.root))
      && !(options.protectedHome && underOrEqual(nodePath, real, await realpath(options.protectedHome).catch(() => options.protectedHome!))), MAX_WALK_FILE);
  }

  /** A host folder's entries as they are read, not all at once. */
  async function* hostEntries(dir: string): AsyncIterable<WalkEntry> {
    for await (const e of await opendir(dir)) yield { name: e.name, kind: e.isDirectory() ? "directory" : e.isFile() ? "file" : "other" };
  }

  const walk = (scope: Scope, deadline: number): Promise<{ paths: string[]; truncated: boolean }> =>
    walkTree(
      (dir) => (scope.host ? hostEntries(absolute(scope, dir)) : scope.provider.fileSystem.list(absolute(scope, dir))),
      (rel, entry) => hidden(scope, rel) || (entry.kind === "directory" && SKIPPED_DIRS.has(entry.name)),
      { files: MAX_FILES, folders: MAX_QUEUED_FOLDERS, entries: MAX_WALK_ENTRIES, deadline },
    );

  async function fileList(scope: Scope, workspaceId: string, refresh: boolean, signal: AbortSignal | undefined): Promise<FileList> {
    const cached = lists.get(workspaceId);
    if (cached && !refresh && Date.now() - cached.at < LIST_TTL_MS) return cached;
    const asked = changes.get(workspaceId);
    const listed = await git(scope, ["ls-files", "-co", "--exclude-standard", "-z"], signal);
    let next: FileList;
    if (listed.exitCode === 0 || listed.cut) {
      const deleted = await git(scope, ["ls-files", "-d", "-z"], signal);
      const gone = new Set(deleted.stdout.split("\0"));
      const all = [...new Set(listed.stdout.split("\0").slice(0, -1))].filter((p) => p !== "" && !p.endsWith("/") && !gone.has(p) && !hidden(scope, p));
      next = { paths: all.slice(0, MAX_FILES), truncated: listed.cut || all.length > MAX_FILES, git: true, at: Date.now() };
    } else {
      next = { ...(await walk(scope, Date.now() + TIME_LIMIT_MS)), git: false, at: Date.now() };
    }
    // Something changed while Git was listing: this answer may lack it, so it is not kept.
    if (changes.get(workspaceId) === asked) lists.set(workspaceId, next);
    return next;
  }

  async function gitGrep(scope: Scope, query: string, regex: boolean, caseSensitive: boolean, limit: number, signal: AbortSignal): Promise<{ matches: ContentMatch[]; truncated: boolean }> {
    const grep = (flavour: string) => git(scope, [
      "grep", "--untracked", "-n", "--column", "-I", "-z", "--no-color", "--no-textconv",
      ...(caseSensitive ? [] : ["-i"]), flavour, "-e", query, "--", ".",
    ], signal, limit * 2);
    let run = await grep(regex ? "-P" : "-F");
    // Git built without PCRE still knows POSIX extended expressions.
    if (regex && run.exitCode > 1 && !run.cut && /USE_LIBPCRE|Perl-compatible|cannot use/i.test(run.stderr)) run = await grep("-E");
    if (run.exitCode > 1 && !run.cut) {
      const reason = run.stderr.split("\n")[0]?.replace(/^fatal:\s*/, "") ?? "";
      throw new Error(regex ? `${CAPABILITY}: that regular expression is not valid - ${reason}` : `${CAPABILITY}: the search failed - ${reason}`);
    }
    const matches: ContentMatch[] = [];
    let truncated = run.cut;
    // path NUL line NUL column NUL text newline: the path may hold a newline itself, so the NULs are read first.
    for (let at = 0; ;) {
      const ends: number[] = [];
      for (let from = at; ends.length < 3; from = ends.at(-1)! + 1) {
        const end = run.stdout.indexOf("\0", from);
        if (end < 0) break;
        ends.push(end);
      }
      if (ends.length < 3) break;
      const [path, line, byteColumn] = [run.stdout.slice(at, ends[0]), run.stdout.slice(ends[0]! + 1, ends[1]), run.stdout.slice(ends[1]! + 1, ends[2])];
      const newline = run.stdout.indexOf("\n", ends[2]! + 1);
      at = newline < 0 ? run.stdout.length : newline + 1;
      const text = run.stdout.slice(ends[2]! + 1, newline < 0 ? undefined : newline);
      if (hidden(scope, path)) continue;
      if (matches.length >= limit) { truncated = true; break; }
      // Git counts the column in bytes.
      const column = Buffer.from(text, "utf8").subarray(0, Number(byteColumn) - 1).toString("utf8").length + 1;
      matches.push({ path, line: Number(line), column, text: excerpt(text, column) });
    }
    return { matches, truncated };
  }

  async function walkGrep(scope: Scope, list: FileList, query: string, regex: boolean, caseSensitive: boolean, limit: number, signal: AbortSignal): Promise<{ matches: ContentMatch[]; truncated: boolean }> {
    let pattern: RegExp;
    try {
      pattern = new RegExp(regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseSensitive ? "" : "i");
    } catch (error) {
      throw new Error(`${CAPABILITY}: that regular expression is not valid - ${(error as Error).message}`);
    }
    const deadline = Date.now() + TIME_LIMIT_MS;
    const matches: ContentMatch[] = [];
    let truncated = list.truncated;
    // A person's regular expression can backtrack for minutes, so it never runs on this thread.
    const matcher = regex ? lineMatcher(query, !caseSensitive) : undefined;
    let lines: string[] = [];
    let origins: { path: string; line: number }[] = [];
    let held = 0;
    // A newer search ends this one's matcher at once instead of leaving it to its time limit.
    const stop = () => matcher?.close();
    signal.addEventListener("abort", stop);
    /** Match the lines gathered so far; false when there is no room or time for more. */
    const flush = async (): Promise<boolean> => {
      let found: readonly LineMatch[];
      try {
        // One more than there is room for, to know that something was left out.
        const room = limit - matches.length + 1;
        if (matcher) found = await matcher.match(lines, deadline, room);
        else {
          const literal: LineMatch[] = [];
          for (let index = 0; index < lines.length && literal.length < room; index++) {
            const match = pattern.exec(lines[index]!);
            if (match) literal.push({ index, column: match.index + 1 });
          }
          found = literal;
        }
      } catch (error) {
        if (!(error instanceof MatchTimeout || error instanceof MatcherClosed)) throw error;
        truncated = true;
        return false;
      }
      for (const { index, column } of found) {
        if (matches.length >= limit) { truncated = true; return false; }
        const text = lines[index]!;
        matches.push({ ...origins[index]!, column, text: excerpt(text, column) });
      }
      lines = [];
      origins = [];
      held = 0;
      return true;
    };
    try {
      for (const path of list.paths) {
        if (signal.aborted) break;
        if (Date.now() > deadline) return { matches, truncated: true };
        const abs = absolute(scope, path);
        let content: string | undefined;
        try {
          content = await readContained(scope, abs);
        } catch {
          continue;
        }
        if (content === undefined) { truncated = true; continue; }
        if (content.includes("\0")) continue;
        held += Buffer.byteLength(content);
        // A line at a time, matched in pieces: a file of nothing but newlines is half a million lines.
        for (let start = 0, line = 1; start <= content.length; line++) {
          const newline = content.indexOf("\n", start);
          const end = newline < 0 ? content.length : newline;
          lines.push(content.slice(start, end));
          origins.push({ path, line });
          start = end + 1;
          if (lines.length >= MATCH_BATCH_LINES && !(await flush())) return { matches, truncated };
        }
        if (held >= MATCH_BATCH_BYTES && !(await flush())) return { matches, truncated };
      }
      if (!signal.aborted) await flush();
      return { matches, truncated };
    } finally {
      signal.removeEventListener("abort", stop);
      matcher?.close();
    }
  }

  return {
    id: "workspace:search",
    provides: [contract],
    invalidate: (workspaceId) => { lists.delete(workspaceId); changes.set(workspaceId, (changes.get(workspaceId) ?? 0) + 1); },
    activate(fiber) {
      fiber.provide(contract, async (rawInput, ctx): Promise<SearchResult> => {
        await operatorOnly(ctx, CAPABILITY);
        const input = (rawInput ?? {}) as SearchInput;
        if (input.mode !== "name" && input.mode !== "content") throw new Error(`${CAPABILITY}: mode must be "name" or "content"`);
        if (typeof input.query !== "string" || input.query.length > MAX_QUERY || input.query.includes("\0") || input.query.includes("\n")) {
          throw new Error(`${CAPABILITY}: give a single-line search of at most ${MAX_QUERY} characters`);
        }
        const scope = await scopeFor(options, CAPABILITY, input.workspaceId);
        const workspaceId = input.workspaceId as string;
        const bounded = (fallback: number, max: number) =>
          typeof input.limit === "number" && Number.isInteger(input.limit) && input.limit > 0 ? Math.min(input.limit, max) : fallback;
        try {
          if (input.mode === "name") {
            const list = await fileList(scope, workspaceId, input.refresh === true, undefined);
            const ranked = rankPaths(list.paths, input.query, bounded(DEFAULT_NAME_RESULTS, MAX_NAME_RESULTS));
            return { mode: "name", files: ranked.files, truncated: ranked.truncated || list.truncated };
          }
          // A newer text search of this workspace makes the running one worthless.
          running.get(workspaceId)?.abort();
          const controller = new AbortController();
          running.set(workspaceId, controller);
          try {
            if (input.query === "") return { mode: "content", matches: [], truncated: false };
            const list = await fileList(scope, workspaceId, false, controller.signal);
            const limit = bounded(DEFAULT_MATCHES, MAX_MATCHES);
            const args = [input.query, input.regex === true, input.caseSensitive === true, limit, controller.signal] as const;
            const found = list.git ? await gitGrep(scope, ...args) : await walkGrep(scope, list, ...args);
            if (controller.signal.aborted) throw new Error(`${CAPABILITY}: replaced by a newer search`);
            return { mode: "content", ...found };
          } finally {
            if (running.get(workspaceId) === controller) running.delete(workspaceId);
          }
        } catch (error) {
          if (error instanceof Error && error.message.startsWith(CAPABILITY)) throw error;
          throw readable(CAPABILITY, error);
        }
      });
    },
  };
}
