// Earlier versions of files that agents' changes replaced or deleted. Shown in Settings, Agents, only
// when there are some; removed only when the person says so.
import { useCallback, useEffect, useState } from "react";
import type { Decision, Item, Removed, RecoveryEntry, Stranded } from "../../agents/harness/governed/recovery.ts";
import { useCognate } from "@godspeedai/cognate-react";

const size = (bytes: number): string => bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;

export function RecoveryFolders() {
  const client = useCognate();
  const [entries, setEntries] = useState<readonly RecoveryEntry[]>([]);
  const [stranded, setStranded] = useState<readonly Stranded[]>([]);
  /** What the person is being asked about, as it was when they asked: that is what gets deleted. */
  const [asking, setAsking] = useState<{ readonly id: string; readonly items?: readonly Item[]; readonly item?: string; readonly digest?: string | undefined }>();
  const [error, setError] = useState<string>();
  const [kept, setKept] = useState<readonly string[]>([]);
  const load = useCallback(async (): Promise<void> => {
    try {
      const found = (await client.invoke("harness.recovery.list", {} as never)) as unknown as { entries: RecoveryEntry[]; stranded: Stranded[] };
      setEntries(found.entries);
      setStranded(found.stranded);
    }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }, [client]);
  useEffect(() => { void load(); }, [load]);
  const remove = async (id: string, items: readonly Item[]): Promise<void> => {
    setError(undefined);
    setKept([]);
    try { setKept(((await client.invoke("harness.recovery.remove", { id, items } as never)) as unknown as Removed).kept); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    setAsking(undefined);
    await load();
  };
  const settle = async (id: string, decision: Decision): Promise<void> => {
    setError(undefined);
    try { await client.invoke("harness.recovery.settle", { id, ...decision } as never); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    setAsking(undefined);
    await load();
  };
  /** Reached by the link in a reply: bring the section into view. */
  const reveal = useCallback((section: HTMLElement | null): void => {
    if (!section || location.hash !== "#earlier-versions") return;
    section.scrollIntoView();
    history.replaceState(history.state, "", location.pathname + location.search);
  }, []);
  if (!entries.length && !stranded.length && !error && !kept.length) return null;
  return (
    <section aria-label="Earlier file versions" ref={reveal}>
      <h3>Earlier file versions</h3>
      <p className="settings-subtitle">What a sandboxed agent's applied changes replaced or deleted. Kept until you remove it.</p>
      {error && <p role="alert" className="form-error">{error}</p>}
      {kept.length > 0 && (
        <div role="alert" className="form-error">
          Not deleted, because these are no longer what Workbench set aside:
          {kept.map((path) => <div key={path}><code style={{ overflowWrap: "anywhere" }}>{path}</code></div>)}
        </div>
      )}
      {stranded.length > 0 && (
        <ul className="agent-list" aria-label="Left over from an unfinished removal">
          {stranded.map((file) => (
            <li key={file.id} className="agent-card">
              <div className="agent-head">
                <code style={{ overflowWrap: "anywhere" }}>{file.from}</code>
                {file.bytes !== undefined && <span className="agent-pill">{size(file.bytes)}</span>}
              </div>
              {file.item ? (
                <>
                  <p className="settings-subtitle">A removal did not finish. The file is safe in <code style={{ overflowWrap: "anywhere" }}>{file.item}</code></p>
                  <p className="agent-toolbar">
                    <button type="button" onClick={() => void settle(file.id, { action: "put-back" })}>Put back</button>
                    {asking?.id === file.id && asking.item
                      ? <button type="button" className="danger-btn" onClick={() => void settle(file.id, { action: "delete", item: asking.item!, digest: asking.digest })}>Delete this file for good</button>
                      : <button type="button" onClick={() => setAsking({ id: file.id, item: file.item!, digest: file.digest })}>Delete…</button>}
                  </p>
                </>
              ) : (
                <>
                  <p className="settings-subtitle">A removal did not finish, and the file cannot be found now, perhaps because its drive is not connected. Last known as:</p>
                  {file.names.map((name) => <div key={name} className="settings-subtitle"><code style={{ overflowWrap: "anywhere" }}>{name}</code></div>)}
                  <p className="agent-toolbar">
                    {asking?.id === file.id
                      ? <button type="button" className="danger-btn" onClick={() => void settle(file.id, { action: "dismiss" })}>Stop listing this file</button>
                      : <button type="button" onClick={() => setAsking({ id: file.id })}>Dismiss…</button>}
                  </p>
                </>
              )}
            </li>
          ))}
        </ul>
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
            {asking?.id === entry.id && asking.items ? (
              <p className="agent-toolbar">
                <button type="button" className="danger-btn" onClick={() => void remove(entry.id, asking.items!)}>Delete {asking.items.length === 1 ? "this file" : `these ${asking.items.length} files`} for good</button>
                <button type="button" onClick={() => setAsking(undefined)}>Keep</button>
              </p>
            ) : (
              <p className="agent-toolbar"><button type="button" aria-label={`Remove earlier versions for ${entry.workspace}`} onClick={() => setAsking({ id: entry.id, items: entry.items })}>Remove…</button></p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
