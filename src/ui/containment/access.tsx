// What agents may do in the folder in front of the person: the inspection both the composer and the folder pickers read,
// the choice made when a folder is added, and the "Read only" that stands where the access mode would claim more.
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { SetupDialog, type Invoke } from "./SetupDialog.tsx";

export type ContainmentInspection = {
  readonly executionPosture?: "contained" | "uncontained-local";
  readonly configured: boolean;
  readonly platformSupported: boolean;
  readonly reason?: string;
  readonly problem?: string;
  readonly unavailableWorlds?: readonly string[];
  readonly limits?: { readonly timeoutMs: number; readonly maxOutputBytes: number };
};

export const sandboxReady = (inspection: ContainmentInspection | undefined): boolean =>
  inspection?.configured === true && inspection.platformSupported === true;

/** Which connection to the server the page is on; it changes when the stream is lost. Forms below the provider read it. */
const ConnectionContext = createContext(0);
export const useServerConnection = (): number => useContext(ConnectionContext);

/** The server's latest answer, or none: a failed refresh or a new connection leaves nothing known, because the server
 *  that answers next may not be the one that answered before. */
export function useContainmentInspection(invoke: Invoke, connection = 0): { readonly inspection: ContainmentInspection | undefined; readonly error: string | undefined; readonly refresh: () => void } {
  const [answer, setAnswer] = useState<{ readonly connection: number; readonly inspection?: ContainmentInspection; readonly error?: string }>({ connection });
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    let active = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    void invoke("execution.containment.inspect", {}).then((result) => {
      if (active) setAnswer({ connection, inspection: result as ContainmentInspection });
    }).catch((err: unknown) => {
      if (!active) return;
      setAnswer({ connection, error: err instanceof Error ? err.message : String(err) });
      // Messages are held until this is known, so one lost answer must not hold them for good.
      again = setTimeout(() => setAsked((n) => n + 1), 2000);
    });
    return () => { active = false; clearTimeout(again); };
  }, [invoke, asked, connection]);
  const current = answer.connection === connection ? answer : undefined;
  return { inspection: current?.inspection, error: current?.error, refresh: useCallback(() => setAsked((n) => n + 1), []) };
}

export interface ReadOnlyState {
  /** `unknown` until the server has answered; `unavailable` when a sandboxed folder's sandbox cannot run. */
  readonly kind: "unknown" | "read-only" | "unavailable";
  /** One short sentence: what is so about agents here. */
  readonly reason: string;
  readonly folder?: string;
}

/** What stands in the way of Workbench's own agent in a folder on this computer, or nothing when the access mode can
 *  be offered as it is. */
export function readOnlyState(input: {
  readonly inspection: ContainmentInspection | undefined;
  readonly failed?: boolean;
  readonly external: boolean;
  readonly worldId: string | undefined;
  readonly folder: string | undefined;
}): ReadOnlyState | undefined {
  const { inspection, failed, external, worldId = "local", folder } = input;
  if (external) return undefined;
  const local = worldId === "local";
  if (!local && !worldId.startsWith("contained-")) return undefined;
  const at = folder ? { folder } : {};
  if (failed) return { kind: "unknown", reason: "Couldn't check what agents may do here.", ...at };
  if (!inspection) return { kind: "unknown", reason: "Checking what agents may do here…", ...at };
  if (local) return inspection.executionPosture === "uncontained-local" ? undefined : { kind: "read-only", reason: "Agents can't run commands or change files here.", ...at };
  if (inspection.problem) return { kind: "unavailable", reason: inspection.problem, ...at };
  if (!sandboxReady(inspection)) return { kind: "unavailable", reason: "The sandbox isn't set up, so agents can't work here.", ...at };
  return inspection.unavailableWorlds?.includes(worldId)
    ? { kind: "unavailable", reason: "This folder was protected with earlier sandbox settings. Protect it again so agents can work here.", ...at }
    : undefined;
}

/** How a folder is labelled in lists: never "sandboxed" or "read only" before the server has said so. */
export function folderState(inspection: ContainmentInspection | undefined, failed: boolean, worldId: string | undefined): ReadOnlyState["kind"] | undefined {
  return readOnlyState({ inspection, failed, external: false, worldId, folder: undefined })?.kind;
}

interface AccessValue {
  readonly state: ReadOnlyState | undefined;
  readonly setUp: () => void;
  readonly checkAgain: () => void;
}
const AccessContext = createContext<AccessValue>({ state: undefined, setUp: () => undefined, checkAgain: () => undefined });

export function AccessProvider({ state, connection = 0, invoke, onProtect, onChanged, children }: {
  readonly state: ReadOnlyState | undefined;
  readonly connection?: number;
  readonly invoke: Invoke;
  readonly onProtect: (folder: string) => Promise<void>;
  readonly onChanged: () => void;
  readonly children: ReactNode;
}) {
  const [settingUp, setSettingUp] = useState<{ readonly folder?: string }>();
  const setUp = useCallback(() => setSettingUp(state?.folder ? { folder: state.folder } : {}), [state?.folder]);
  return (
    <AccessContext.Provider value={{ state, setUp, checkAgain: onChanged }}>
      <ConnectionContext.Provider value={connection}>{children}</ConnectionContext.Provider>
      {settingUp && (
        <SetupDialog invoke={invoke} {...settingUp} onProtect={onProtect} onClose={() => { setSettingUp(undefined); onChanged(); }} />
      )}
    </AccessContext.Provider>
  );
}

const HEADINGS = { "read-only": "Read only", unavailable: "Not available", unknown: "Unknown" } as const;

/** Shows the access-mode control, or what is really so, with the way out, when that control would claim more. */
export function AccessSlot({ children }: { readonly children: ReactNode }) {
  const { state, setUp, checkAgain } = useContext(AccessContext);
  if (!state) return <>{children}</>;
  return (
    <span className="access-readonly">
      <strong>{HEADINGS[state.kind]}</strong>
      <span className="access-reason" role="status">{state.reason}</span>
      {state.kind === "unknown"
        ? <button type="button" className="access-set-up" onClick={checkAgain}>Check again</button>
        : <button type="button" className="access-set-up" onClick={setUp}>Let agents edit safely</button>}
    </span>
  );
}
