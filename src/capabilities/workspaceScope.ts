// What every workspace-file capability shares: resolving a workspace to its execution world and root,
// and the path rules that keep a relative path inside that root.
import { realpath } from "node:fs/promises";
import * as nodePath from "node:path";
import type { ExecutionWorldProvider, ExecutionWorldRegistry } from "@godspeedai/cognate-execution";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";

export interface ScopeOptions {
  readonly registry: ExecutionWorldRegistry;
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  /** The Workbench's own application home - never browseable. */
  readonly protectedHome?: string;
}

export interface Scope {
  readonly provider: ExecutionWorldProvider;
  readonly root: string;
  readonly api: typeof nodePath.posix;
  readonly local: boolean;
  /** The workspace's files are files of this machine (a local or a sandboxed world). */
  readonly host: boolean;
}

const HOST_KINDS = new Set(["local", "linux-bubblewrap"]);

export async function scopeFor(options: ScopeOptions, capability: string, workspaceId: unknown): Promise<Scope> {
  if (typeof workspaceId !== "string" || workspaceId === "") throw new Error(`${capability}: workspaceId is required`);
  const rows = (await options.getService().readProjection(options.systemCaller, { name: "workspaces" })).rows;
  const record = rows.find((r) => r.key === `record/${workspaceId}` || r.key.endsWith(`/record/${workspaceId}`))?.value as
    | { readonly root: string; readonly executionWorldId: string }
    | undefined;
  if (!record) throw new Error(`${capability}: unknown workspace ${workspaceId} - select the workspace first`);
  if (!options.registry.has(record.executionWorldId)) throw new Error(`${capability}: the workspace's execution world (${record.executionWorldId}) is not connected`);
  const provider = options.registry.get(record.executionWorldId);
  const host = HOST_KINDS.has(provider.kind);
  const api: typeof nodePath.posix = host ? nodePath : nodePath.posix;
  if (host && options.protectedHome && underOrEqual(nodePath, record.root, options.protectedHome)) {
    throw new Error(`${capability}: the Workbench's own application folder is protected and cannot be browsed`);
  }
  return { provider, root: record.root, api, local: provider.kind === "local", host };
}

/** Where deleted files go when the Workbench's own trash is on another filesystem. */
export const WORKSPACE_TRASH = ".wb-trash";
/** Also the names used when a folder that is not ours already has the plain one. */
export const isWorkspaceTrash = (name: string): boolean => /^\.wb-trash(-[0-9a-f-]{36})?$/.test(name);

/** Validate a relative path and return its normalised "/"-separated form ("" = root). */
export function cleanRelative(capability: string, raw: unknown, allowEmpty: boolean): string {
  const value = raw === undefined || raw === null ? "" : raw;
  if (typeof value !== "string") throw new Error(`${capability}: path must be a string relative to the workspace root`);
  if (value.includes("\0")) throw new Error(`${capability}: the path is not valid`);
  const windows = process.platform === "win32"; // elsewhere "\\" and ":" are ordinary characters of a name
  if (value.startsWith("/") || value.startsWith("~") || (windows && /^(\\|[A-Za-z]:)/.test(value))) {
    throw new Error(`${capability}: absolute paths are not allowed - give a path relative to the workspace root`);
  }
  const parts: string[] = [];
  for (const part of value.split(windows ? /[\\/]+/ : /\/+/)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) throw new Error(`${capability}: the path leaves the workspace root and is refused`);
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  if (parts[0] === ".git") throw new Error(`${capability}: the .git folder is not browseable`);
  if (parts[0] !== undefined && isWorkspaceTrash(parts[0])) throw new Error(`${capability}: deleted files are restored with Undo, not opened here`);
  if (parts.length === 0 && !allowEmpty) throw new Error(`${capability}: a file path is required`);
  return parts.join("/");
}

export const absolute = (scope: Scope, rel: string): string => (rel === "" ? scope.root : scope.api.join(scope.root, ...rel.split("/")));

/** Host files only: refuse a path whose real location is outside the real root. */
export async function assertRealContained(options: ScopeOptions, capability: string, scope: Scope, abs: string): Promise<void> {
  if (!scope.host) return;
  let realRoot: string;
  let real: string;
  try {
    realRoot = await realpath(scope.root);
    real = await realpath(abs);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new Error(`${capability}: no such file or folder in the workspace`);
    throw readable(capability, error);
  }
  if (!underOrEqual(nodePath, real, realRoot)) throw new Error(`${capability}: the path resolves outside the workspace root (symbolic link) and is refused`);
  if (options.protectedHome && underOrEqual(nodePath, real, options.protectedHome)) {
    throw new Error(`${capability}: the Workbench's own application folder is protected and cannot be browsed`);
  }
}

export function readable(capability: string, error: unknown): Error {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return new Error(`${capability}: no such file or folder in the workspace`);
  if (code === "EACCES" || code === "EPERM") return new Error(`${capability}: the operator account lacks permission for that path`);
  if (code === "EEXIST" || code === "ENOTEMPTY") return new Error(`${capability}: something with that name already exists`);
  return new Error(`${capability}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
}

export function underOrEqual(api: typeof nodePath.posix, path: string, parent: string): boolean {
  const rel = api.relative(api.resolve(parent), api.resolve(path));
  return rel === "" || (!(rel === ".." || rel.startsWith(`..${api.sep}`)) && !api.isAbsolute(rel));
}
