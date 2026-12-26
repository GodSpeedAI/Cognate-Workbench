// Tool capabilities for `agent.coding`'s tool loop (T7): `tool.read`, `tool.edit`, `tool.bash`,
// `tool.run_code`.
//
// These are the model-facing tools and they have not changed shape: the model still calls
// `read`/`edit`/`bash`/`run_code`. What changed (Remote Workspaces, tranches T2–T4) is where they
// execute. This file no longer touches `node:fs` or `Bun.spawn`; it requires the framework-owned
// `filesystem.*` / `process.exec` capabilities from `@godspeedai/cognate-execution` and delegates every
// operation to the provider for the workspace's `executionWorldId`. A local workspace and an SSH
// workspace take the exact same code path here; only the provider differs.
//
// Output is not streamed through `HandlerContext.progress`: these calls are made from inside
// `agent.coding`'s `ctx.invoke`, which already records the call and its result as a
// `run.invocation` event — a second progress channel would just duplicate that.
export { PathEscapeError } from "@godspeedai/cognate-execution";
import { sandboxHint } from "../containment/hints.ts";
import { lineDiff } from "../lineDiff.ts";
import { glob, grep, type GrepInput, type SearchIo, type SearchResult, MAX_FILE_BYTES } from "./searchTools.ts";
import type { ExecInput, ExecResult, ReadInput, ReadResult, ResolveInput, ResolveResult, WriteInput } from "@godspeedai/cognate-execution";
import type { CapabilityLease, Component, HandlerContext, SemanticRef } from "@godspeedai/cognate-kernel-api";

const MAX_OUTPUT = 20_000;
export const MAX_READ_LINES = 2_000;
export const MAX_READ_CHARS = 50_000;
export const MAX_READ_FILE_BYTES = 8 * 1024 * 1024;

/** Head and tail: the first lines say what ran, the last ones say how it ended. */
export function cap(text: string): string {
  if (text.length <= MAX_OUTPUT) return text;
  const half = MAX_OUTPUT / 2;
  return `${text.slice(0, half)}\n…[cut ${text.length - MAX_OUTPUT} characters from the middle]…\n${text.slice(-half)}`;
}

/** The lines asked for, with a note whenever something was left out. Only those lines are split off. */
export function sliceLines(text: string, offset?: number, limit?: number): { readonly content: string; readonly truncated: boolean } {
  const end = text.length > 0 && text.endsWith("\n") ? text.length - 1 : text.length;
  let total = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < end; i = text.indexOf("\n", i + 1)) total++;
  const first = Math.max(1, Math.floor(Number(offset) || 1));
  const count = Math.max(1, Math.min(MAX_READ_LINES, Math.floor(Number(limit) || MAX_READ_LINES)));
  if (first === 1 && total <= count && text.length <= MAX_READ_CHARS) return { content: text, truncated: false };
  if (first > total) return { content: `[no lines from ${first}: the file has ${total} lines]`, truncated: false };
  let at = 0;
  for (let line = 1; line < first; line++) at = text.indexOf("\n", at) + 1;
  let chars = 0;
  let cutInsideLine = false;
  const shown: string[] = [];
  while (shown.length < count && first + shown.length <= total) {
    const newline = text.indexOf("\n", at);
    const stop = newline === -1 || newline > end ? end : newline;
    if (chars + (stop - at) > MAX_READ_CHARS) {
      if (shown.length === 0) { shown.push(text.slice(at, at + MAX_READ_CHARS)); cutInsideLine = true; }
      break;
    }
    chars += stop - at + 1;
    shown.push(text.slice(at, stop));
    at = stop + 1;
  }
  const last = first + shown.length - 1;
  const truncated = last < total || cutInsideLine;
  const note = truncated
    ? `\n[cut: showing lines ${first}-${last} of ${total}${cutInsideLine ? `, line ${first} shortened` : ""}; call read with offset ${last + 1} for more]`
    : "";
  return { content: `${shown.join("\n")}${note}`, truncated };
}

/**
 * Invoke one framework execution capability through the lease this component resolved at
 * activation. A failure (including `PathEscapeError` from the containment boundary) is rethrown as
 * the original error so the outer `tool.<name>` invocation fails with it.
 */
async function delegate<I, O>(lease: CapabilityLease, input: I, ctx: HandlerContext): Promise<O> {
  const result = await lease.invoke(input, ctx);
  if (result.ok) return result.value as O;
  const failure = result.failure;
  if (failure.kind === "failed") throw failure.error;
  throw new Error(`execution capability ${lease.contract.id} failed: ${failure.kind}`);
}

// -- tool.read ---------------------------------------------------------------------------------
export interface ToolReadInput {
  readonly workspaceRoot: string;
  /** The execution world that owns `workspaceRoot` (`@godspeedai/cognate-execution`). Defaults to `local`. */
  readonly executionWorldId?: string;
  readonly file_path: string;
  /** 1-based first line. */
  readonly offset?: number;
  readonly limit?: number;
}
export interface ToolReadResult {
  readonly file_path: string;
  readonly content: string;
  readonly truncated?: boolean;
}

// -- tool.edit ---------------------------------------------------------------------------------
export interface ToolEditInput {
  readonly workspaceRoot: string;
  /** The execution world that owns `workspaceRoot` (`@godspeedai/cognate-execution`). Defaults to `local`. */
  readonly executionWorldId?: string;
  readonly file_path: string;
  readonly old_string: string;
  readonly new_string: string;
  readonly replace_all?: boolean;
}
export interface ToolEditResult {
  readonly file_path: string;
  readonly replacements: number;
  /** Unified-diff-style lines (` ` unchanged, `-` removed, `+` added) for the UI's diff view
   *  (`10-file-change-collapsed`/`-expanded`). A simple common-prefix/suffix line diff — enough for
   *  this reconstruction's single/few-line replacements, not a general diff algorithm. */
  readonly diffLines: readonly string[];
  readonly additions: number;
  readonly deletions: number;
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = 0;
  for (;;) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) break;
    count++;
    index = found + needle.length;
  }
  return count;
}

// -- tool.bash ---------------------------------------------------------------------------------
export interface ToolBashInput {
  readonly workspaceRoot: string;
  /** The execution world that owns `workspaceRoot` (`@godspeedai/cognate-execution`). Defaults to `local`. */
  readonly executionWorldId?: string;
  readonly command: string;
  readonly description?: string;
  readonly timeoutMs?: number;
}
export interface ToolBashResult {
  readonly command: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

// -- tool.run_code -----------------------------------------------------------------------------
// The reference's `run_code` (dsh-tools `packages/core/tools/src/ptc.ts`) executes a JS snippet in
// a sandbox that exposes a `tools` object (e.g. `tools.bash(...)`) and can request an elevated
// `sandbox_permissions` level, which is what triggers approval (see `approvalGate.ts`). This
// reconstruction gives `code` a small, original harness — not copied from the reference — that
// defines `tools.bash` in terms of this same `tool.bash` execution path, then runs the snippet as
// an `bun -e` subprocess with `cwd` = the workspace root.
export interface ToolRunCodeInput {
  readonly workspaceRoot: string;
  /** The execution world that owns `workspaceRoot` (`@godspeedai/cognate-execution`). Defaults to `local`. */
  readonly executionWorldId?: string;
  readonly code: string;
  readonly description?: string;
  readonly sandbox_permissions?: string;
  readonly justification?: string;
  readonly timeoutMs?: number;
}
export interface ToolRunCodeResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

const RUN_CODE_HARNESS = (code: string) => `
const tools = {
  bash: async ({ command }) => {
    const proc = Bun.spawn(["bash", "-lc", command], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const exitCode = await proc.exited;
    return { stdout, stderr, exitCode };
  },
};
(async () => {
${code}
})().catch((e) => { console.error(String(e && e.message ? e.message : e)); process.exitCode = 1; });
`;

/** Every `tool.<name>` capability this app publishes, mounted as one component. */
/** A contained command that failed for lack of network or a program says so after its own output. */
function explained(worldId: string, result: { readonly exitCode: number; readonly stdout: string; readonly stderr: string }): string {
  const hint = worldId.startsWith("contained-") ? sandboxHint(result) : undefined;
  return hint ? `${result.stderr}${result.stderr && !result.stderr.endsWith("\n") ? "\n" : ""}${hint}` : result.stderr;
}

export function toolCapabilitiesComponent(semanticRef?: SemanticRef): Component {
  const contract = (name: string) => ({ id: `tool.${name}`, version: "1.0.0", semanticRef });
  return {
    id: "tools:all",
    provides: [contract("read"), contract("edit"), contract("bash"), contract("run_code"), contract("grep"), contract("glob")],
    requires: {
      resolve: { capability: "filesystem.resolve" },
      replace: { capability: "filesystem.replaceText" },
      exec: { capability: "process.exec" },
      create: { capability: "filesystem.createText" },
      readUpTo: { capability: "filesystem.readTextUpTo" },
      list: { capability: "filesystem.list" },
      stat: { capability: "filesystem.stat" },
    },
    activate(fiber) {
      const dep = fiber.dependencies;
      const world = (input: { readonly executionWorldId?: string }) => input.executionWorldId ?? "local";
      const resolvePath = async (input: ToolReadInput | ToolEditInput, ctx: HandlerContext): Promise<string> => {
        const out = await delegate<ResolveInput, ResolveResult>(dep.resolve!, { worldId: world(input), root: input.workspaceRoot, path: input.file_path }, ctx);
        return out.path;
      };

      /** Files are read whole. A huge one is refused from its size, and again from what was actually read, since it
       *  can change in between; the world that reads it stops at its own bound. */
      const readWhole = async (worldId: string, path: string, ctx: HandlerContext): Promise<{ readonly content: string } | { readonly large: string }> => {
        const refused = (size: number) => ({ large: `the file is ${(size / 1024 / 1024).toFixed(1)} MB, over the ${MAX_READ_FILE_BYTES / 1024 / 1024} MB limit; if commands are available, print the lines you need with bash (sed -n)` });
        const size = (await delegate<{ worldId: string; path: string }, { stat: { size?: number } | null }>(dep.stat!, { worldId, path }, ctx)).stat?.size ?? 0;
        if (size > MAX_READ_FILE_BYTES) return refused(size);
        let content: string;
        try {
          ({ content } = await delegate<ReadInput & { limit: number }, ReadResult>(dep.readUpTo!, { worldId, path, limit: MAX_READ_FILE_BYTES }, ctx));
        } catch (error) {
          if (error instanceof Error && error.message.includes("is not loaded")) return refused(MAX_READ_FILE_BYTES + 1);
          throw error;
        }
        return Buffer.byteLength(content) > MAX_READ_FILE_BYTES ? refused(Buffer.byteLength(content)) : { content };
      };

      fiber.provide(contract("read"), async (rawInput, ctx): Promise<ToolReadResult> => {
        const input = rawInput as ToolReadInput;
        const path = await resolvePath(input, ctx);
        const { stat } = await delegate<{ worldId: string; path: string }, { stat: { kind: string } | null }>(dep.stat!, { worldId: world(input), path }, ctx);
        // Agents often open the folder first. What is in it is the useful answer.
        if (stat?.kind === "directory") {
          const { entries } = await delegate<{ worldId: string; path: string }, { entries: readonly { name: string; kind: string }[] }>(dep.list!, { worldId: world(input), path }, ctx);
          const names = entries.map((e) => (e.kind === "directory" ? `${e.name}/` : e.name)).sort();
          return { file_path: input.file_path, ...sliceLines(names.length ? `This is a folder. It holds:\n${names.join("\n")}` : "This is an empty folder.", input.offset, input.limit) };
        }
        const out = await readWhole(world(input), path, ctx);
        if ("large" in out) return { file_path: input.file_path, content: `[not read: ${out.large}]`, truncated: true };
        return { file_path: input.file_path, ...sliceLines(out.content, input.offset, input.limit) };
      });

      const searchIo = (input: { readonly workspaceRoot: string; readonly executionWorldId?: string }, ctx: HandlerContext): SearchIo => {
        const worldId = world(input);
        return {
          resolve: async (path) => (await delegate<ResolveInput, ResolveResult>(dep.resolve!, { worldId, root: input.workspaceRoot, path }, ctx)).path,
          list: async (path) => (await delegate<{ worldId: string; path: string }, { entries: readonly { name: string; kind: string }[] }>(dep.list!, { worldId, path }, ctx)).entries,
          stat: async (path) => (await delegate<{ worldId: string; path: string }, { stat: { kind: string; size?: number } | null }>(dep.stat!, { worldId, path }, ctx)).stat,
          read: async (path) => (await delegate<ReadInput & { limit: number }, ReadResult>(dep.readUpTo!, { worldId, path, limit: MAX_FILE_BYTES }, ctx)).content,
        };
      };
      type Scoped = { readonly workspaceRoot: string; readonly executionWorldId?: string };
      fiber.provide(contract("grep"), async (rawInput, ctx): Promise<SearchResult> => grep(searchIo(rawInput as Scoped, ctx), rawInput as GrepInput, ctx.signal ? { signal: ctx.signal } : {}));
      fiber.provide(contract("glob"), async (rawInput, ctx): Promise<SearchResult> => glob(searchIo(rawInput as Scoped, ctx), rawInput as { pattern: string; path?: string }));

      /** `edit` with an empty old_string: a new file, its folders included. Never over an existing one. */
      const createFile = async (input: ToolEditInput, worldId: string, path: string, ctx: HandlerContext): Promise<ToolEditResult> => {
        try {
          await delegate<{ worldId: string; root: string; path: string; content: string }, unknown>(dep.create!, { worldId, root: input.workspaceRoot, path, content: input.new_string }, ctx);
        } catch (error) {
          if (error instanceof Error && error.name === "FileExistsError") throw new Error(`tool.edit: ${input.file_path} already exists — read it, then pass the text to replace as old_string`);
          throw error;
        }
        return { file_path: input.file_path, replacements: 0, ...lineDiff("", input.new_string) };
      };

      fiber.provide(contract("edit"), async (rawInput, ctx): Promise<ToolEditResult> => {
        const input = rawInput as ToolEditInput;
        const path = await resolvePath(input, ctx);
        const worldId = world(input);
        if (input.old_string === "") return createFile(input, worldId, path, ctx);
        const found = await readWhole(worldId, path, ctx);
        if ("large" in found) throw new Error(`tool.edit: not edited, ${found.large}`);
        const current = found.content;
        const occurrences = countOccurrences(current, input.old_string);
        if (occurrences === 0) throw new Error(`tool.edit: old_string not found in ${input.file_path} — read the file again and copy the text exactly, including whitespace`);
        if (occurrences > 1 && !input.replace_all) {
          throw new Error(`tool.edit: old_string is not unique in ${input.file_path} (${occurrences} matches) — provide more context or set replace_all`);
        }
        const next = input.replace_all
          ? current.split(input.old_string).join(input.new_string)
          : current.replace(input.old_string, input.new_string);
        await delegate<WriteInput & { root: string; read: string }, unknown>(dep.replace!, { worldId, root: input.workspaceRoot, path, content: next, read: current }, ctx);
        const diff = lineDiff(current, next);
        return { file_path: input.file_path, replacements: input.replace_all ? occurrences : 1, ...diff };
      });

      fiber.provide(contract("bash"), async (rawInput, ctx): Promise<ToolBashResult> => {
        const input = rawInput as ToolBashInput;
        const r = await delegate<ExecInput, ExecResult>(
          dep.exec!,
          { worldId: world(input), argv: ["bash", "-lc", input.command], cwd: input.workspaceRoot, ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }) },
          ctx,
        );
        return { command: input.command, exitCode: r.exitCode, stdout: cap(r.stdout), stderr: cap(explained(world(input), r)), timedOut: r.timedOut };
      });

      fiber.provide(contract("run_code"), async (rawInput, ctx): Promise<ToolRunCodeResult> => {
        const input = rawInput as ToolRunCodeInput;
        const r = await delegate<ExecInput, ExecResult>(
          dep.exec!,
          { worldId: world(input), argv: ["bun", "-e", RUN_CODE_HARNESS(input.code)], cwd: input.workspaceRoot, ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }) },
          ctx,
        );
        return { exitCode: r.exitCode, stdout: cap(r.stdout), stderr: explained(world(input), { ...r, stderr: cap(r.stderr) }), timedOut: r.timedOut };
      });
    },
  };
}
