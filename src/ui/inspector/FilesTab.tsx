// Files inspector tab: thin Cognate Workbench adapter over the shared @godspeedai/cognate-ui-astryx
// ExplorerPane. Preserves operator-only read-only workspace browsing (`workspace.files.list` /
// `workspace.file.read`), execution-world identity (local, contained, SSH, WSL), Freeform & Flow
// excerpt anchoring, and browser-authorized local device editing (`useDeviceFiles`).
import { useMemo, useRef } from "react";
import { FolderIcon } from "../icons.tsx";
import { InspectorEmpty, InspectorTab, useInspector } from "../shell/Inspector.tsx";
import { useDeviceFiles, type FileSelection, type Passage } from "@godspeedai/cognate-ui-astryx/composition";
import {
  ExplorerPane,
  READ_ONLY_CAPABILITIES,
  type ExplorerEntry,
  type ExplorerFileContent,
  type ExplorerFsPort,
  type ExplorerOpenRequest,
  type ExplorerRoot,
} from "@godspeedai/cognate-ui-astryx/explorer";

export type Invoke = (capability: string, input: unknown) => Promise<unknown>;
export type { FileSelection };

function environmentBadgeFor(executionWorldId: string | undefined, local: boolean | undefined): string | undefined {
  if (!executionWorldId || executionWorldId === "local") return local === false ? "Remote" : undefined;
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
  local,
  discuss,
}: {
  local?: boolean;
  executionWorldId?: string | undefined;
  workspaceRoot?: string | undefined;
  discuss?: ((q: string) => void) | undefined;
  onHighlight?: ((selection: FileSelection) => void) | undefined;
  readonly fileRequest?: {
    workspaceId: string;
    path: string;
    resource?: import("@godspeedai/cognate-ui-astryx/composition").ViewerRequest["resource"];
    passage?: Passage | undefined;
  };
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

  const envId = executionWorldId ?? (local === false ? "remote" : "local");
  const envLabel = environmentBadgeFor(executionWorldId, local);

  const roots = useMemo<readonly ExplorerRoot[]>(() => {
    const list: ExplorerRoot[] = [];
    if (workspaceId) {
      list.push({
        id: workspaceId,
        name: workspaceName ?? "Workspace",
        environmentId: envId,
        environmentLabel: envLabel,
        rootPath: workspaceRoot,
        readOnly: true,
        capabilities: READ_ONLY_CAPABILITIES,
      });
    }
    return list;
  }, [workspaceId, workspaceName, envId, envLabel, workspaceRoot]);

  const workspaceFs = useMemo<ExplorerFsPort>(
    () => ({
      async list(root, relPath) {
        const res = (await invoke(
          "workspace.files.list",
          relPath ? { workspaceId: root.id, path: relPath } : { workspaceId: root.id },
        )) as { entries: ExplorerEntry[]; truncated?: boolean };
        return { entries: res.entries, truncated: res.truncated };
      },
      async read(root, relPath) {
        const data = (await invoke("workspace.file.read", {
          workspaceId: root.id,
          path: relPath,
        })) as ExplorerFileContent;
        return { ...data, readOnly: true };
      },
    }),
    [invoke],
  );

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
    return request;
  }, [fileRequest, workspaceId, envId]);

  return (
    <InspectorTab id="files" label="Files" icon={<FolderIcon />} order={40}>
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
        onEditReadOnlyLocal={
          local && deviceFiles.canEdit
            ? async (file) => Boolean(await deviceFiles.editFile({ name: file.name, text: file.text }))
            : undefined
        }
        emptyState={<InspectorEmpty title="No workspace selected" hint="Pick a workspace to browse its files." />}
        reloadSignal={deviceFiles.changes.length}
      />
    </InspectorTab>
  );
}
