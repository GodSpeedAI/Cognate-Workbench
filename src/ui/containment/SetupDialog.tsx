// "Let agents edit safely": says what the sandbox does, shows the program Workbench found, and records that the person
// trusts it. Then, for an open folder, moves that folder into the sandbox.
import { useCallback, useEffect, useRef, useState } from "react";
import type { ContainmentMeasurement } from "../../capabilities/containmentAdmin.ts";
import { capabilityErrorMessage } from "../models/providerCatalog.ts";
import { DialogHeader } from "../shell/DialogHeader.tsx";
import { useModalFocus } from "../shell/useModalFocus.ts";

export type Invoke = (capability: string, input: unknown) => Promise<unknown>;

const elsewhere = (platform: string): string =>
  platform === "win32"
    ? "Sandboxed editing needs Linux. On Windows, run Workbench inside WSL, or add your WSL distribution as a place to work."
    : "Sandboxed editing needs Linux, so it isn't available on this computer yet. You can add a Linux computer over SSH as a place to work.";

export function SetupDialog({ invoke, folder, onProtect, onClose }: {
  readonly invoke: Invoke;
  /** The open folder to move into the sandbox; absent while a folder is still being chosen. */
  readonly folder?: string;
  readonly onProtect?: (folder: string) => Promise<void>;
  /** Called on every way out, so whoever opened it can look again. */
  readonly onClose: () => void;
}) {
  const [found, setFound] = useState<ContainmentMeasurement>();
  const [trusted, setTrusted] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string>();
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, onClose);

  const check = useCallback(async () => {
    setBusy(true);
    setError(undefined);
    setTrusted(false);
    try { setFound((await invoke("containment.measure", {})) as ContainmentMeasurement); }
    catch (err) { setError(capabilityErrorMessage(err)); }
    finally { setBusy(false); }
  }, [invoke]);
  useEffect(() => { void check(); }, [check]);

  const finish = async (trust: boolean) => {
    setBusy(true);
    setError(undefined);
    try {
      if (trust) await invoke("containment.attest", { executablePath: found!.executablePath, binarySha256: found!.binarySha256, ...(found!.version ? { version: found!.version } : {}) });
      if (folder && onProtect) await onProtect(folder);
      onClose();
    } catch (err) {
      setError(capabilityErrorMessage(err));
      setBusy(false);
    }
  };

  const ready = found?.configured === true;
  const canTrust = found !== undefined && !ready && (found.usable || found.unverified === true) && !found.attestRefusal;
  return (
    <div className="modal-backdrop modal-backdrop-stacked">
      <div className="modal containment-dialog" role="dialog" aria-modal="true" aria-labelledby="containment-heading" tabIndex={-1} ref={dialogRef}>
        <DialogHeader title="Let agents edit safely" titleId="containment-heading" closeLabel="sandbox setup" onClose={onClose} />
        <p className="settings-description">
          Agents run commands and edit files inside a sandbox that sees only the folder you open and the system's programs.
          No network, and nothing else in your home folder. The Workbench app itself is not sandboxed.
        </p>
        {folder && <p className="settings-description">Folder: <code>{folder}</code>. Your conversations in it stay with it.</p>}
        {!found && !error && <p role="status">Checking this computer…</p>}
        {found && found.platform !== "linux" && !ready && <p role="status">{elsewhere(found.platform)}</p>}
        {found?.problem && <p role="alert" className="form-error">{found.problem}</p>}
        {found && found.platform === "linux" && !ready && !found.usable && !found.unverified && (
          <div role="status">
            <p>{found.reason}</p>
            {found.install && (
              <>
                <p className="settings-description">{found.install.note} Run this yourself in a terminal, then check again.</p>
                <pre className="containment-commands" tabIndex={0} aria-label="Commands to run">{found.install.commands.join("\n")}</pre>
              </>
            )}
          </div>
        )}
        {found && !ready && found.attestRefusal && <p role="status">{found.attestRefusal}</p>}
        {canTrust && (
          <>
            <p>Workbench found this sandbox program (bubblewrap):</p>
            <dl className="containment-facts">
              <dt>Program</dt><dd>{found.executablePath}</dd>
              <dt>Version</dt><dd>{found.version ?? "checked after you trust it"}</dd>
              <dt>From</dt><dd>{found.source}</dd>
              <dt>SHA-256</dt><dd>{found.binarySha256}</dd>
            </dl>
            {found.unverified && (
              <p>Workbench has not run it: it is in a folder your account can change. Trust it only if you installed it; it is checked then.</p>
            )}
            <label className="containment-trust">
              <input type="checkbox" checked={trusted} onChange={(e) => setTrusted(e.target.checked)} />
              I installed this program and trust it
            </label>
          </>
        )}
        {error && <p role="alert" className="form-error">{error}</p>}
        <div className="modal-actions">
          <button type="button" onClick={onClose}>Cancel</button>
          {found && !ready && !canTrust && <button type="button" disabled={busy} onClick={() => void check()}>Check again</button>}
          {canTrust && (
            <button type="button" className="btn-primary" disabled={busy || !trusted} onClick={() => void finish(true)}>
              {folder ? "Trust it and protect this folder" : "Trust it"}
            </button>
          )}
          {ready && folder && (
            <button type="button" className="btn-primary" disabled={busy} onClick={() => void finish(false)}>Protect this folder</button>
          )}
        </div>
      </div>
    </div>
  );
}
