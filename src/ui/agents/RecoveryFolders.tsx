// Earlier versions of files that agents' changes replaced or deleted. Shown in Settings, Agents, only
// when there are some; removed only when the person says so.
import { useCallback, useEffect, useState } from "react";
import type { Removed, RecoveryEntry } from "../../agents/harness/governed/recovery.ts";
import { useCognate } from "@godspeedai/cognate-react";

const size = (bytes: number): string => bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;

export function RecoveryFolders() {
  const client = useCognate();
  const [entries, setEntries] = useState<readonly RecoveryEntry[]>([]);
  const [asking, setAsking] = useState<string>();
  const [error, setError] = useState<string>();
  const [kept, setKept] = useState<readonly string[]>([]);
  const load = useCallback(async (): Promise<void> => {
    try { setEntries(((await client.invoke("harness.recovery.list", {} as never)) as unknown as { entries: RecoveryEntry[] }).entries); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }, [client]);
  useEffect(() => { void load(); }, [load]);
  const remove = async (id: string): Promise<void> => {
    setError(undefined);
    setKept([]);
    try { setKept(((await client.invoke("harness.recovery.remove", { id } as never)) as unknown as Removed).kept); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    setAsking(undefined);
    await load();
  };
  if (!entries.length && !error && !kept.length) return null;
  return (
    <section aria-label="Earlier file versions">
      <h3>Earlier file versions</h3>
      <p className="settings-subtitle">What a sandboxed agent's applied changes replaced or deleted. Kept until you remove it.</p>
      {error && <p role="alert" className="form-error">{error}</p>}
      {kept.length > 0 && (
        <div role="alert" className="form-error">
          Not deleted, because these are no longer what Workbench set aside:
          {kept.map((path) => <div key={path}><code style={{ overflowWrap: "anywhere" }}>{path}</code></div>)}
        </div>
      )}
      <ul className="agent-list">
        {entries.map((entry) => (
          <li key={entry.id} className="agent-card">
            <div className="agent-head">
              <span className="agent-name">{entry.workspace}</span>
              <span className="agent-pill">{entry.files} {entry.files === 1 ? "file" : "files"}, {size(entry.bytes)}</span>
            </div>
            <dl className="agent-facts">
              <dt>Applied</dt>
              <dd>{new Date(entry.at).toLocaleString()}</dd>
              <dt>Kept in</dt>
              <dd>{entry.folders.map((folder) => <div key={folder}><code style={{ overflowWrap: "anywhere" }}>{folder}</code></div>)}</dd>
            </dl>
            {asking === entry.id ? (
              <p className="agent-toolbar">
                <button type="button" className="danger-btn" onClick={() => void remove(entry.id)}>Delete {entry.files === 1 ? "this file" : "these files"} for good</button>
                <button type="button" onClick={() => setAsking(undefined)}>Keep</button>
              </p>
            ) : (
              <p className="agent-toolbar"><button type="button" aria-label={`Remove earlier versions for ${entry.workspace}`} onClick={() => setAsking(entry.id)}>Remove…</button></p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
