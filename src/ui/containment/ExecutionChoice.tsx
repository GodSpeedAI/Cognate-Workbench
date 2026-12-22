// How agents may use a folder being added: sandboxed editing when the computer is ready for it, else read only.
import { useCallback, useEffect, useId, useState } from "react";
import { SetupDialog, type Invoke } from "./SetupDialog.tsx";
import { sandboxReady, useContainmentInspection, useServerConnection, type ContainmentInspection } from "./access.tsx";

const limitsText = (inspection: ContainmentInspection | undefined): string => inspection?.limits
  ? ` A command is stopped after ${Math.ceil(inspection.limits.timeoutMs / 1000)} seconds or ${(inspection.limits.maxOutputBytes / (1024 * 1024)).toFixed(1)} MiB of output.`
  : "";

export function useExecutionChoice(invoke: Invoke) {
  const { inspection, error, refresh } = useContainmentInspection(invoke, useServerConnection());
  const [chosen, setChosen] = useState<"local" | "contained">();
  const uncontained = inspection?.executionPosture === "uncontained-local";
  const ready = sandboxReady(inspection);
  const mode: "local" | "contained" = chosen ?? (ready && !uncontained ? "contained" : "local");
  // What "local" means depends on the server, so nothing is offered before it has said.
  const known = inspection !== undefined;
  return { inspection, error, refresh, ready, known, uncontained, mode, setMode: useCallback((next: "local" | "contained") => setChosen(next), []) };
}

export function ExecutionChoice({ invoke, choice }: { readonly invoke: Invoke; readonly choice: ReturnType<typeof useExecutionChoice> }) {
  const { inspection, error, refresh, ready, known, uncontained, mode, setMode } = choice;
  const [settingUp, setSettingUp] = useState(false);
  // The first-run chooser and the Add workspace dialog can both be on the page; each is its own radio group.
  const id = useId();
  // A dialog that closed may have changed the answer.
  useEffect(() => { if (!settingUp) refresh(); }, [settingUp, refresh]);
  // Plain words first: the host's own reason is for logs, not for this form.
  const reason = error ?? inspection?.problem ??
    (!inspection ? "Checking this computer…"
      : !inspection.platformSupported ? "Sandboxed editing needs Linux, so it isn't available on this computer."
        : !inspection.configured ? "Sandboxed editing isn't set up on this computer yet."
          : inspection.reason ?? "");
  return (
    <fieldset className="workspace-execution-choice">
      <legend>What may agents do in this folder?</legend>
      <label>
        <input type="radio" name={`${id}mode`} value="contained" checked={mode === "contained"} disabled={!ready} aria-describedby={`${id}status`} onChange={() => setMode("contained")} />
        Run commands and edit files, inside a sandbox
      </label>
      <label>
        <input type="radio" name={`${id}mode`} value="local" checked={known && mode === "local"} disabled={!known} onChange={() => setMode("local")} />
        {!known ? "Without a sandbox (checking what that means here)" : uncontained ? "Local · uncontained — agents run commands and write files on this computer as you" : "Read only for agents"}
      </label>
      <p id={`${id}status`} className="settings-description" role="status" aria-live="polite">
        {ready
          ? `The sandbox sees this folder and the system's programs, with no network. It is checked when you open the folder. The Workbench app itself is not sandboxed.${limitsText(inspection)}`
          : reason}
      </p>
      {inspection && !ready && <button type="button" className="access-set-up" onClick={() => setSettingUp(true)}>Let agents edit safely</button>}
      {error !== undefined && <button type="button" className="access-set-up" onClick={refresh}>Check again</button>}
      {settingUp && <SetupDialog invoke={invoke} onClose={() => setSettingUp(false)} />}
    </fieldset>
  );
}
