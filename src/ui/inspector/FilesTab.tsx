// Files inspector tab: thin Cognate Workbench adapter over the shared @godspeedai/cognate-ui-astryx
// ExplorerPane: browsing, saving, creating, renaming and deleting through `workspace.file*`
// capabilities in the workspace's own execution world, excerpt anchoring, and opening at a line.
import { useCallback, useMemo, useRef, useState } from "react";
import { capabilityErrorMessage } from "../models/providerCatalog.ts";
import { FolderIcon } from "../icons.tsx";
import { InspectorEmpty, InspectorTab, useInspector } from "../shell/Inspector.tsx";
import { useDeviceFiles, type FileSelection, type Passage } from "@godspeedai/cognate-ui-astryx/composition";
import {
  ExplorerPane,
  READ_ONLY_CAPABILITIES,
  type ExplorerCapabilities,
  type ExplorerEntry,
  type ExplorerFileContent,
  type ExplorerFsPort,
  type ExplorerOpenRequest,
  type ExplorerRoot,
} from "@godspeedai/cognate-ui-astryx/explorer";

const EDIT_CAPABILITIES: ExplorerCapabilities = { read: true, write: true, createFile: true, createDirectory: true, rename: true, delete: true, move: true };

/** A file to show in the tab, optionally at a line. */
export interface FileRequest {
  readonly workspaceId: string;
  readonly path: string;
  readonly line?: number;
  readonly resource?: import("@godspeedai/cognate-ui-astryx/composition").ViewerRequest["resource"];
  readonly passage?: Passage | undefined;
}

/** Capability errors name the capability first; the person only needs the sentence after it. */
const plain = (error: unknown): Error => new Error(capabilityErrorMessage(error).replace(/^.*?workspace\.[\w.]+:\s*/, ""));

function revealLine(container: HTMLElement | null, line: number, attempts = 40): void {
  const row = container?.querySelector<HTMLElement>(`.cv-line[data-line="${line - 1}"]`);
  if (!row) {
    if (attempts > 0) setTimeout(() => revealLine(container, line, attempts - 1), 50);
    return;
  }
  row.scrollIntoView({ block: "center" });
  row.classList.add("wb-line-hit");
}

export type Invoke = (capability: string, input: unknown) => Promise<unknown>;
export type { FileSelection };

function environmentBadgeFor(executionWorldId: string | undefined): string | undefined {
  if (!executionWorldId || executionWorldId === "local") return undefined;
  const lower = executionWorldId.toLowerCase();
  if (lower.startsWith("ssh")) return "SSH";
  if (lower.startsWith("wsl")) return "WSL";
  if (lower.includes("contain") || lower.includes("bwrap")) return "Contained";
  return executionWorldId;
}

export function FilesTab({
  invoke,
  workspaceId,
  workspaceName,
  workspaceRoot,
  executionWorldId,
  fileRequest,
  onHighlight,
  writable,
  discuss,
}: {
  /** The workspace's files are on this machine, so they can be changed. */
  writable?: boolean;
  executionWorldId?: string | undefined;
  workspaceRoot?: string | undefined;
  discuss?: ((q: string) => void) | undefined;
  onHighlight?: ((selection: FileSelection) => void) | undefined;
  readonly fileRequest?: FileRequest;
  readonly invoke: Invoke;
  readonly workspaceId: string | undefined;
  readonly workspaceName?: string | undefined;
}) {
  const deviceFiles = useDeviceFiles(
    fileRequest?.workspaceId === workspaceId ? fileRequest : undefined,
    onHighlight,
    discuss,
  );
  const inspector = useInspector();
  const shown = inspector.open && inspector.tab === "files";

  const envId = executionWorldId ?? "local";
  const envLabel = environmentBadgeFor(executionWorldId);

  const roots = useMemo<readonly ExplorerRoot[]>(() => {
    const list: ExplorerRoot[] = [];
    if (workspaceId) {
      list.push({
        id: workspaceId,
        name: workspaceName ?? "Workspace",
        environmentId: envId,
        environmentLabel: envLabel,
        rootPath: workspaceRoot,
        readOnly: !writable,
        capabilities: writable ? EDIT_CAPABILITIES : READ_ONLY_CAPABILITIES,
      });
    }
    return list;
  }, [workspaceId, workspaceName, envId, envLabel, workspaceRoot, writable]);

  const container = useRef<HTMLDivElement>(null);
  const [deleted, setDeleted] = useState<{ workspaceId: string; path: string; trashId: string; changed?: boolean | undefined }>();
  const [undoError, setUndoError] = useState<string>();
  const pendingLine = useRef<{ path: string; line: number }>(undefined);

  const workspaceFs = useMemo<ExplorerFsPort>(
    () => {
      const call = (capability: string, input: object) => invoke(capability, input).catch((error: unknown) => { throw plain(error); });
      return {
        async list(root, relPath) {
          const res = (await call(
            "workspace.files.list",
            relPath ? { workspaceId: root.id, path: relPath } : { workspaceId: root.id },
          )) as { entries: ExplorerEntry[]; truncated?: boolean };
          return { entries: res.entries, truncated: res.truncated };
        },
        async read(root, relPath) {
          const data = (await call("workspace.file.read", { workspaceId: root.id, path: relPath })) as ExplorerFileContent;
          const wanted = pendingLine.current;
          if (wanted?.path === relPath) {
            pendingLine.current = undefined;
            requestAnimationFrame(() => revealLine(container.current, wanted.line));
          }
          return data;
        },
        async write(root, relPath, content, expectedVersion) {
          return (await call("workspace.file.write", { workspaceId: root.id, path: relPath, text: content, expectedVersion })) as { version: string };
        },
        async createFile(root, relPath, content) {
          await call("workspace.file.create", { workspaceId: root.id, path: relPath, text: content ?? "" });
        },
        async createDirectory(root, relPath) {
          await call("workspace.file.create", { workspaceId: root.id, path: relPath, kind: "directory" });
        },
        async rename(root, path, to) {
          await call("workspace.file.rename", { workspaceId: root.id, path, to });
        },
        async delete(root, path, _kind, expectedVersion) {
          const res = (await call("workspace.file.delete", { workspaceId: root.id, path, ...(expectedVersion ? { expectedVersion } : {}) })) as { trashId: string; changed?: boolean };
          setUndoError(undefined);
          setDeleted({ workspaceId: root.id, path, trashId: res.trashId, changed: res.changed });
        },
      };
    },
    [invoke],
  );

  const undoDelete = useCallback(async () => {
    if (!deleted) return;
    try {
      await invoke("workspace.file.restore", { workspaceId: deleted.workspaceId, trashId: deleted.trashId });
      // A later deletion may have taken this one's place while it was being put back.
      setDeleted((current) => (current?.trashId === deleted.trashId ? undefined : current));
      // The shared Explorer re-lists only on request.
      container.current?.querySelector<HTMLButtonElement>('[aria-label="Refresh Explorer"]')?.click();
    } catch (error) {
      setUndoError(plain(error).message);
    }
  }, [deleted, invoke]);

  // The Explorer opens each request object once, so one request keeps one object, also when its workspace is left and reopened.
  const requests = useRef(new WeakMap<object, ExplorerOpenRequest>());
  const openRequest = useMemo<ExplorerOpenRequest | undefined>(() => {
    if (!fileRequest || fileRequest.workspaceId !== workspaceId) return undefined;
    const known = requests.current.get(fileRequest);
    if (known) return known;
    const request: ExplorerOpenRequest = {
      rootId: fileRequest.resource?.rootId ?? fileRequest.passage?.source.rootId ?? fileRequest.workspaceId,
      environmentId: fileRequest.resource?.environmentId ?? fileRequest.passage?.source.environmentId ?? envId,
      path: fileRequest.path,
      passage: fileRequest.passage,
    };
    requests.current.set(fileRequest, request);
    // Replaces any line still waiting from an earlier request.
    pendingLine.current = fileRequest.line ? { path: fileRequest.path, line: fileRequest.line } : undefined;
    return request;
  }, [fileRequest, workspaceId, envId]);

  return (
    <InspectorTab id="files" label="Files" icon={<FolderIcon />} order={40}>
      <div className="wb-files" ref={container}>
      {deleted && deleted.workspaceId === workspaceId && (
        <div className="wb-files-undo" role="status">
          <span>{undoError ?? (deleted.changed ? `${deleted.path} had changed and a new file took its name. The changed one is in the trash.` : `Moved ${deleted.path} to the trash.`)}</span>
          <button type="button" onClick={() => void undoDelete()}>Undo delete</button>
          <button type="button" aria-label="Dismiss" onClick={() => setDeleted(undefined)}>×</button>
        </div>
      )}
      <ExplorerPane
        roots={roots}
        fs={workspaceFs}
        active={shown}
        persistenceKey={workspaceId ? `wb:${envId}:${workspaceId}` : undefined}
        openRequest={openRequest}
        onHighlight={onHighlight}
        onDiscuss={discuss}
        devicePane={deviceFiles.pane}
        deviceDirty={deviceFiles.dirty}
        emptyState={<InspectorEmpty title="No workspace selected" hint="Pick a workspace to browse its files." />}
        reloadSignal={deviceFiles.changes.length}
      />
      </div>
    </InspectorTab>
  );
}
