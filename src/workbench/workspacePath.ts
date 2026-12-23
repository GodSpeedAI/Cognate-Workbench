import { posix } from "node:path";
import { SANDBOX_ROOT } from "./gitSandbox.ts";

export interface WorkspaceRoot { readonly root: string; readonly executionWorldId?: string }
/** A path as it is inside the workspace, however it was spelled: whole on the host, or as the sandbox mounts it.
 *  Protection cannot be sidestepped by writing the path differently. */
export function insideWorkspace(workspace: WorkspaceRoot | undefined, path: string): string {
  const whole = path.startsWith("/") ? posix.normalize(path) : path;
  const roots = [workspace?.root, workspace?.executionWorldId?.startsWith("contained-") ? SANDBOX_ROOT : undefined];
  for (const root of roots) {
    const folder = root?.replace(/\/+$/, "");
    if (folder && whole.startsWith(`${folder}/`)) return whole.slice(folder.length + 1);
  }
  return path;
}
