// `workspace.files.list` / `workspace.file.read` (J-WS-files-browse): read-only browsing of a
// selected workspace's files for the inspector's Files tab. Everything goes through the workspace's
// own execution world (local, contained, SSH, WSL) - never the browser machine, never another world.
//
// Guards, enforced server-side:
// - Operator only: a direct human operator may browse; an agent run (ctx.runId) or the system actor
//   may not (agents have their own scoped `tool.read`).
// - Root containment: `path` is relative to the workspace root. Absolute paths, NUL bytes and any
//   `..` that leaves the root after normalisation are refused. On the local world a symlink whose
//   real target is outside the real root is refused (listed as a `symlink` entry, never followed).
// - Protected application home: a workspace root inside the Workbench home is not browseable.
// - Read-only here; saving, creating, renaming and deleting live in workspaceFileEdits.ts.
//   `.git` is hidden from listings and refused on read.
// - Bounded: 500 entries per listing, 512 KiB of text per read (truncate + flag).
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import type { ExecutionWorldRegistry } from "@godspeedai/cognate-execution";
import type { Component, HandlerContext, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { operatorOnly } from "../workbench/operatorGuard.ts";
import { absolute, isWorkspaceTrash, assertRealContained, cleanRelative, readable, scopeFor } from "./workspaceScope.ts";

export const MAX_LIST_ENTRIES = 500;
export const MAX_READ_BYTES = 512 * 1024;

const BINARY_SNIFF_BYTES = 8 * 1024;
/** Files larger than this are not loaded at all (the world port reads whole files). */
const MAX_LOAD_BYTES = 16 * 1024 * 1024;

export interface WorkspaceFilesListInput {
  readonly workspaceId: string;
  /** Relative to the workspace root; default "" (the root). */
  readonly path?: string;
}
export interface WorkspaceFileEntry {
  readonly name: string;
  /** Relative to the workspace root, "/"-separated. */
  readonly path: string;
  readonly kind: "file" | "directory" | "symlink";
  readonly size?: number;
}
export interface WorkspaceFilesListResult {
  readonly workspaceId: string;
  readonly root: string;
  readonly path: string;
  readonly entries: readonly WorkspaceFileEntry[];
  readonly truncated: boolean;
}
export interface WorkspaceFileReadInput {
  readonly workspaceId: string;
  readonly path: string;
}
export interface WorkspaceFileReadResult {
  readonly workspaceId: string;
  readonly path: string;
  readonly size: number;
  readonly text?: string;
  readonly binary: boolean;
  readonly truncated: boolean;
  readonly language?: string;
  /** Identifies the content read; a save or delete names it so a later change is not overwritten. */
  readonly version?: string;
  readonly readOnly?: boolean;
}

export const contentVersion = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const LANGUAGES: Readonly<Record<string, string>> = {
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx",
  json: "json", jsonc: "json", md: "markdown", markdown: "markdown", py: "python", rs: "rust", go: "go", css: "css", scss: "scss",
  html: "html", htm: "html", xml: "xml", svg: "xml", yaml: "yaml", yml: "yaml", toml: "toml", sh: "shell", bash: "shell", zsh: "shell",
  sql: "sql", txt: "text", java: "java", kt: "kotlin", c: "c", h: "c", cpp: "cpp", hpp: "cpp", cs: "csharp", rb: "ruby", php: "php",
  swift: "swift", lua: "lua", ini: "ini", env: "dotenv", sea: "sea", log: "text",
};

export function languageFor(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (lower === "dockerfile") return "dockerfile";
  if (lower === "justfile") return "just";
  if (lower === "makefile") return "makefile";
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return undefined;
  return LANGUAGES[lower.slice(dot + 1)];
}

export function workspaceFilesComponent(options: {
  readonly registry: ExecutionWorldRegistry;
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  /** The Workbench's own application home - never browseable. */
  readonly protectedHome?: string;
  readonly listSemanticRef?: SemanticRef;
  readonly readSemanticRef?: SemanticRef;
}): Component {
  const listContract = { id: "workspace.files.list", version: "1.0.0", semanticRef: options.listSemanticRef };
  const readContract = { id: "workspace.file.read", version: "1.0.0", semanticRef: options.readSemanticRef };

  return {
    id: "workspace:files",
    provides: [listContract, readContract],
    activate(fiber) {
      fiber.provide(listContract, async (rawInput, ctx): Promise<WorkspaceFilesListResult> => {
        const capability = "workspace.files.list";
        await operatorOnly(ctx, capability);
        const input = (rawInput ?? {}) as WorkspaceFilesListInput;
        const scope = await scopeFor(options, capability, input.workspaceId);
        const rel = cleanRelative(capability, input.path, true);
        const abs = absolute(scope, rel);
        await assertRealContained(options, capability, scope, abs);
        let raw;
        try {
          const stat = await scope.provider.fileSystem.stat(abs);
          if (!stat) throw Object.assign(new Error("missing"), { code: "ENOENT" });
          if (stat.kind !== "directory") throw new Error(`${capability}: ${rel || "."} is not a folder`);
          raw = await scope.provider.fileSystem.list(abs);
        } catch (error) {
          if (error instanceof Error && error.message.startsWith(capability)) throw error;
          throw readable(capability, error);
        }
        const visible = raw.filter((e) => !(rel === "" && (e.name === ".git" || isWorkspaceTrash(e.name))));
        const entries = await Promise.all(visible.map(async (e): Promise<WorkspaceFileEntry> => {
          const entryRel = rel === "" ? e.name : `${rel}/${e.name}`;
          const entryAbs = scope.api.join(abs, e.name);
          let symlink = false;
          if (scope.host) symlink = await lstat(entryAbs).then((s) => s.isSymbolicLink(), () => false);
          else symlink = e.kind === "other";
          if (symlink) return { name: e.name, path: entryRel, kind: "symlink" };
          if (e.kind === "directory") return { name: e.name, path: entryRel, kind: "directory" };
          // A sandboxed or remote folder is listed by one command. Asking again for every file would run one each.
          const known = (e as { readonly size?: number }).size;
          if (known !== undefined) return { name: e.name, path: entryRel, kind: "file", size: known };
          const stat = await scope.provider.fileSystem.stat(entryAbs).catch(() => undefined);
          return stat?.size === undefined ? { name: e.name, path: entryRel, kind: "file" } : { name: e.name, path: entryRel, kind: "file", size: stat.size };
        }));
        entries.sort((a, b) => {
          const ad = a.kind === "directory" ? 0 : 1;
          const bd = b.kind === "directory" ? 0 : 1;
          if (ad !== bd) return ad - bd;
          const al = a.name.toLowerCase();
          const bl = b.name.toLowerCase();
          return al < bl ? -1 : al > bl ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
        });
        return {
          workspaceId: input.workspaceId,
          root: scope.root,
          path: rel,
          entries: entries.slice(0, MAX_LIST_ENTRIES),
          truncated: entries.length > MAX_LIST_ENTRIES,
        };
      });

      fiber.provide(readContract, async (rawInput, ctx): Promise<WorkspaceFileReadResult> => {
        const capability = "workspace.file.read";
        await operatorOnly(ctx, capability);
        const input = (rawInput ?? {}) as WorkspaceFileReadInput;
        const scope = await scopeFor(options, capability, input.workspaceId);
        const rel = cleanRelative(capability, input.path, false);
        const abs = absolute(scope, rel);
        await assertRealContained(options, capability, scope, abs);
        const language = languageFor(rel.slice(rel.lastIndexOf("/") + 1));
        let size: number;
        let content: string;
        let bytes: Buffer;
        try {
          const stat = await scope.provider.fileSystem.stat(abs);
          if (!stat) throw Object.assign(new Error("missing"), { code: "ENOENT" });
          if (stat.kind !== "file") throw new Error(`${capability}: ${rel} is not a file`);
          size = stat.size ?? 0;
          if (size > MAX_LOAD_BYTES) {
            return { workspaceId: input.workspaceId, path: rel, size, binary: false, truncated: true, ...(language ? { language } : {}) };
          }
          // The version and the check for UTF-8 are about the file's own bytes, not about decoded text.
          bytes = scope.host ? await readFile(abs) : Buffer.from(await scope.provider.fileSystem.readText(abs), "utf8");
          content = bytes.toString("utf8");
        } catch (error) {
          if (error instanceof Error && error.message.startsWith(capability)) throw error;
          throw readable(capability, error);
        }
        if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
          return { workspaceId: input.workspaceId, path: rel, size, binary: true, truncated: false, ...(language ? { language } : {}) };
        }
        const truncated = bytes.length > MAX_READ_BYTES;
        // Cut on a UTF-8 boundary: decoding a chopped tail yields a replacement char we drop.
        let text = truncated ? new TextDecoder("utf-8").decode(bytes.subarray(0, MAX_READ_BYTES)).replace(/�$/, "") : content;
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
        // Decoding replaces bytes that are not UTF-8: saving that text would destroy them.
        const lossy = !truncated && !isUtf8(bytes);
        return {
          workspaceId: input.workspaceId, path: rel, size, text, binary: false, truncated,
          version: contentVersion(bytes),
          readOnly: truncated || lossy || !scope.host,
          ...(language ? { language } : {}),
        };
      });
    },
  };
}
