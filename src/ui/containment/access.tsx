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
  readonly limits?: { readonly timeoutMs: number; readonly maxOutputBytes: number };
};

export const sandboxReady = (inspection: ContainmentInspection | undefined): boolean =>
  inspection?.configured === true && inspection.platformSupported === true;

export function useContainmentInspection(invoke: Invoke): { readonly inspection: ContainmentInspection | undefined; readonly error: string | undefined; readonly refresh: () => void } {
  const [inspection, setInspection] = useState<ContainmentInspection>();
  const [error, setError] = useState<string>();
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    let active = true;
    void invoke("execution.containment.inspect", {}).then((result) => {
      if (active) setInspection(result as ContainmentInspection);
    }).catch((err: unknown) => {
      if (active) setError(err instanceof Error ? err.message : String(err));
    });
    return () => { active = false; };
  }, [invoke, asked]);
  return { inspection, error, refresh: useCallback(() => setAsked((n) => n + 1), []) };
}

export interface ReadOnlyState {
  /** One short sentence: why agents cannot change anything here. */
  readonly reason: string;
  readonly folder?: string;
}

/** Why a folder on this computer is read only to Workbench's own agent, or nothing when it is not. */
export function readOnlyState(input: {
  readonly inspection: ContainmentInspection | undefined;
  readonly external: boolean;
  readonly worldId: string | undefined;
  readonly folder: string | undefined;
}): ReadOnlyState | undefined {
  const { inspection, external, worldId = "local", folder } = input;
  if (external || inspection?.executionPosture === "uncontained-local") return undefined;
  const local = worldId === "local";
  if (!local && !worldId.startsWith("contained-")) return undefined;
  const at = folder ? { folder } : {};
  // Never claim write access before the host has answered.
  if (!inspection) return local ? { reason: "Checking what agents may do here…", ...at } : undefined;
  if (local) return { reason: "Agents can't run commands or change files here.", ...at };
  if (inspection.problem) return { reason: inspection.problem, ...at };
  return sandboxReady(inspection) ? undefined : { reason: "The sandbox isn't set up, so agents can't work here.", ...at };
}

interface AccessValue {
  readonly state: ReadOnlyState | undefined;
  readonly setUp: () => void;
}
const AccessContext = createContext<AccessValue>({ state: undefined, setUp: () => undefined });

export function AccessProvider({ state, invoke, onProtect, onChanged, children }: {
  readonly state: ReadOnlyState | undefined;
  readonly invoke: Invoke;
  readonly onProtect: (folder: string) => Promise<void>;
  readonly onChanged: () => void;
  readonly children: ReactNode;
}) {
  const [settingUp, setSettingUp] = useState<{ readonly folder?: string }>();
  const setUp = useCallback(() => setSettingUp(state?.folder ? { folder: state.folder } : {}), [state?.folder]);
  return (
    <AccessContext.Provider value={{ state, setUp }}>
      {children}
      {settingUp && (
        <SetupDialog invoke={invoke} {...settingUp} onProtect={onProtect} onClose={() => { setSettingUp(undefined); onChanged(); }} />
      )}
    </AccessContext.Provider>
  );
}

/** Shows the access-mode control, or "Read only" with the way out when that control would claim more than is true. */
export function AccessSlot({ children }: { readonly children: ReactNode }) {
  const { state, setUp } = useContext(AccessContext);
  if (!state) return <>{children}</>;
  return (
    <span className="access-readonly">
      <strong>Read only</strong>
      <span className="access-reason" role="status">{state.reason}</span>
      <button type="button" className="access-set-up" onClick={setUp}>Let agents edit safely</button>
    </span>
  );
}
