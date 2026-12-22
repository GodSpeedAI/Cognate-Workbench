// The inspector's Changes tab: the workspace's real changes (or the Task checkout's), with review,
// commit, discard, push and pull request. State lives here so the badge counts while another tab
// is showing. Edits the agent reported are the fallback where there is no repository.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { EditSummary } from "../../reviewPatch.ts";
import type { ChangedFile, CommitResult, GitStatus, PullRequestResult, PushResult } from "../../workbench/gitReview.ts";
import { FileIcon, BranchIcon } from "../icons.tsx";
import { InspectorEmpty, InspectorTab, useInspector } from "../shell/Inspector.tsx";
import { changeRequest, matchPath, maySecret, patchRows, readReviewed, reasonOf, writeReviewed, type PatchRow } from "./changesModel.ts";

export type Invoke = (capability: string, input: unknown) => Promise<unknown>;
export interface AgentEdit { readonly summary: EditSummary; readonly turn: number }

type Status = GitStatus & { readonly directory: string; readonly checkout: boolean };
type Loaded = { readonly scope: string; readonly status?: Status; readonly error?: string };
type Note = { readonly confirm?: { readonly host: string; readonly repository: string; readonly branch: string; readonly url: string; readonly key: string }; readonly bad?: boolean; readonly text: string; readonly detail?: string; readonly link?: { readonly href: string; readonly label: string }; readonly undo?: string };

const LETTERS: Readonly<Record<ChangedFile["state"], string>> = { modified: "M", added: "A", deleted: "D", renamed: "R", untracked: "U", conflicted: "!" };

export function ChangesTab({ invoke, workspaceId, taskId, runSignal, agentEdits, openRequest, onCloseAgentEdit, onSelectEdit, onAsk, renderAgentEdit }: {
  readonly invoke: Invoke;
  readonly workspaceId: string | undefined;
  readonly taskId: string | undefined;
  /** Changes when a run starts or ends. */
  readonly runSignal: string;
  readonly agentEdits: readonly AgentEdit[];
  /** An "agent edits in this turn" link the person followed. */
  readonly openRequest: { readonly summary: EditSummary; readonly turnNumber: number } | undefined;
  readonly onCloseAgentEdit: () => void;
  readonly onSelectEdit: (edit: AgentEdit) => void;
  /** Puts a message into the composer for the person to send. */
  readonly onAsk: (text: string) => void;
  readonly renderAgentEdit: () => ReactNode;
}) {
  const inspector = useInspector();
  const shown = inspector.open && inspector.tab === "changes";
  const scope = JSON.stringify([workspaceId ?? "", taskId ?? ""]);
  const [loaded, setLoaded] = useState<Loaded>({ scope });
  const sequence = useRef(0);
  const target = useRef({ workspaceId, taskId, scope });
  target.current = { workspaceId, taskId, scope };

  const call = useCallback(<T,>(capability: string, input: Record<string, unknown> = {}): Promise<T> => {
    const { workspaceId: id, taskId: task } = target.current;
    return invoke(capability, { workspaceId: id, ...(task ? { taskId: task } : {}), ...input }) as Promise<T>;
  }, [invoke]);

  const refresh = useCallback(async (): Promise<Status | undefined> => {
    const { workspaceId: id, scope: asked } = target.current;
    if (!id) return undefined;
    const mine = ++sequence.current;
    try {
      const status = await call<Status>("workspace.git.status");
      if (mine === sequence.current) setLoaded({ scope: asked, status });
      // A newer read may have overtaken this one; whoever asked still gets their answer.
      return asked === target.current.scope ? status : undefined;
    } catch (error) {
      if (mine === sequence.current) setLoaded({ scope: asked, error: reasonOf(error) });
      return undefined;
    }
  }, [call]);

  useEffect(() => { void refresh(); }, [refresh, scope, runSignal, shown]);
  useEffect(() => {
    const onFocus = () => { if (document.visibilityState === "visible") void refresh(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [refresh]);

  const current = loaded.scope === scope ? loaded : { scope };
  const repository = current.status?.repository ? current.status : undefined;

  // A followed edit link opens that file's real diff; the reported edit only where there is none.
  const [selected, setSelected] = useState<string>();
  const [recorded, setRecorded] = useState<object>();
  useEffect(() => setSelected(undefined), [scope]);
  useEffect(() => {
    if (!openRequest) return;
    let live = true;
    void refresh().then(status => {
      if (!live) return;
      const path = status?.repository ? matchPath(openRequest.summary.file_path, status.directory, status.files.map(file => file.path)) : undefined;
      if (path === undefined) setRecorded(openRequest);
      else { setSelected(path); onCloseAgentEdit(); }
    });
    return () => { live = false; };
  }, [openRequest, refresh, onCloseAgentEdit]);

  const count = repository ? repository.files.length : agentEdits.length;
  const editList = agentEdits.length > 0 && (
    <>
      <p className="cf-h">File changes in this session</p>
      <ul className="inspector-list">
        {agentEdits.map(edit => (
          <li key={`${edit.turn}-${edit.summary.file_path}`}>
            <button type="button" className="inspector-list-row" onClick={() => onSelectEdit(edit)}>
              <FileIcon aria-hidden="true" />
              <span className="inspector-list-main">{edit.summary.file_path}</span>
              <span className="review-panel-stat">+{edit.summary.additions} -{edit.summary.deletions}</span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );

  return (
    <InspectorTab id="changes" label="Changes" icon={<BranchIcon />} order={20} {...(count > 0 ? { badge: String(count) } : {})}>
      {openRequest && recorded === openRequest ? renderAgentEdit() : repository ? (
        <Repository
          key={`${scope}:${repository.directory}`}
          status={repository}
          checkout={repository.checkout}
          selected={selected}
          onSelect={setSelected}
          call={call}
          refresh={refresh}
          onAsk={onAsk}
        />
      ) : (
        <div className="inspector-pane">
          {current.error && <div className="ch"><p className="ch-note bad" role="alert">{current.error} <button type="button" className="ch-btn" onClick={() => void refresh()}>Retry</button></p></div>}
          {editList || (!current.error && (
            <InspectorEmpty
              title="No changes yet"
              hint={current.status && !current.status.repository ? `${current.status.reason} When the agent edits files in this session, each change opens here as a diff you can review.` : "When files in this workspace change, they show here to review and commit."}
            />
          ))}
        </div>
      )}
    </InspectorTab>
  );
}

function Repository({ status, checkout, selected, onSelect, call, refresh, onAsk }: {
  readonly status: Extract<Status, { repository: true }>;
  readonly checkout: boolean;
  readonly selected: string | undefined;
  readonly onSelect: (path: string | undefined) => void;
  readonly call: <T>(capability: string, input?: Record<string, unknown>) => Promise<T>;
  readonly refresh: () => Promise<unknown>;
  readonly onAsk: (text: string) => void;
}) {
  // What the person ticked or unticked; every other file is ticked unless it may hold a secret.
  const [ticks, setTicks] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [reviewed, setReviewed] = useState(() => readReviewed(status.directory));
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<string>();
  const [note, setNote] = useState<Note>();
  const [pull, setPull] = useState<{ title: string; body: string; draft: boolean }>();

  const secret = (file: ChangedFile) => (file.state === "untracked" || file.state === "added" || file.state === "renamed") && maySecret(file.path);
  const ticked = (file: ChangedFile) => file.state !== "conflicted" && (ticks.get(file.path) ?? !secret(file));
  const included = status.files.filter(ticked).map(file => file.path);
  const open = status.files.find(file => file.path === selected);
  const reviewedCount = status.files.filter(file => reviewed[file.path] === file.fingerprint).length;

  const mark = (file: ChangedFile, on: boolean) => {
    const next = { ...reviewed };
    if (on) next[file.path] = file.fingerprint;
    else delete next[file.path];
    setReviewed(next);
    writeReviewed(status.directory, next);
  };

  // Every act: one at a time, its real outcome shown, the list read again.
  const act = async (name: string, run: () => Promise<Note>) => {
    if (busy) return;
    setBusy(name);
    setNote(undefined);
    try {
      setNote(await run());
    } catch (error) {
      setNote({ bad: true, text: reasonOf(error) });
    }
    await refresh();
    setBusy(undefined);
  };

  const commit = () => {
    if (!message.trim() || included.length === 0) return;
    void act("commit", async () => {
      const result = await call<CommitResult>("workspace.git.commit", { paths: included, message });
      if (!result.ok) return { bad: true, text: result.reason, detail: result.output };
      setMessage("");
      return { text: `Committed ${result.commit}: ${result.subject}${result.unsigned ? " (not signed: signing keys stay outside the sandbox)" : ""}` };
    });
  };
  const discard = (path: string) => void act("discard", async () => {
    const result = await call<{ ref: string }>("workspace.git.discard", { paths: [path] });
    return { text: `Discarded ${path}. A copy is saved as ${result.ref}.`, undo: result.ref };
  });
  const undo = (ref: string) => void act("undo", async () => {
    const result = await call<{ paths: readonly string[] }>("workspace.git.discard", { undo: ref });
    return { text: `Restored ${result.paths.join(", ")}.` };
  });
  const push = (confirm?: string) => void act("push", async () => {
    const result = await call<PushResult>("workspace.git.push", confirm ? { confirm } : {});
    if (!result.ok && result.confirm) return { text: result.reason, confirm: result.confirm };
    if (!result.ok) return { bad: true, text: result.reason, detail: result.message };
    return { text: [`Pushed to ${result.remote}/${result.branch}.`, ...result.notes ?? []].join(" "), detail: result.message };
  });
  const createPull = () => void act("pull", async () => {
    const result = await call<PullRequestResult>("workspace.git.pullRequest", { ...pull });
    if (!result.ok) return { bad: true, text: result.reason, ...(result.compareUrl ? { link: { href: result.compareUrl, label: "Open the compare page" } } : {}) };
    setPull(undefined);
    return { text: result.existing ? "This branch already has a pull request." : "Pull request created.", link: { href: result.url, label: result.url } };
  });

  return (
    <div className="inspector-pane">
      <div className="ch">
        <div className="ch-head">
          <span className="ch-branch">{status.branch || "Detached HEAD"}</span>
          {checkout && <span className="ch-muted">task checkout</span>}
          <span className="ch-muted">{status.upstream ? `${status.ahead} ahead, ${status.behind} behind ${status.upstream}` : "not pushed yet"}</span>
          <span className="ch-spacer" />
          <button type="button" className="ch-btn" onClick={() => void refresh()}>Refresh</button>
        </div>
        <p className="ch-muted">{status.lastSubject ? `Last commit: ${status.lastSubject}` : "No commits yet"}</p>

        {status.files.length === 0 ? (
          <InspectorEmpty title="No changes yet" hint="Nothing differs from the last commit." />
        ) : (
          <>
            <div className="ch-head">
              <label>
                <input
                  type="checkbox"
                  checked={status.files.every(file => ticked(file) || secret(file) || file.state === "conflicted")}
                  onChange={event => setTicks(new Map(event.target.checked ? [] : status.files.map(file => [file.path, false])))}
                />{" "}
                All files
              </label>
              <span className="ch-muted">{reviewedCount} of {status.files.length} reviewed</span>
            </div>
            <ul className="ch-files" aria-label="Changed files">
              {status.files.map(file => (
                <li key={file.path} className={file.path === selected ? "ch-file open" : "ch-file"}>
                  <input
                    type="checkbox"
                    aria-label={`Include ${file.path}`}
                    disabled={file.state === "conflicted"}
                    checked={ticked(file)}
                    onChange={event => setTicks(new Map(ticks).set(file.path, event.target.checked))}
                  />
                  <button type="button" className="ch-open" aria-expanded={file.path === selected} onClick={() => onSelect(file.path === selected ? undefined : file.path)}>
                    <span className={`ch-state ch-state-${file.state}`} title={file.state} aria-label={file.state}>{LETTERS[file.state]}</span>
                    <span className="ch-path">
                      {file.orig ? `${file.orig} → ${file.path}` : file.path}
                      {secret(file) && <span className="ch-warn">May hold a secret</span>}
                    </span>
                    {reviewed[file.path] === file.fingerprint && <span className="ch-muted">Reviewed</span>}
                    <span className="ch-counts">{file.binary ? "binary" : <><span className="ch-add">+{file.additions}</span> <span className="ch-del">-{file.deletions}</span></>}</span>
                  </button>
                </li>
              ))}
            </ul>
            {status.truncated && <p className="ch-muted">Only the first {status.files.length} files are listed.</p>}
          </>
        )}

        {open && (
          <Diff
            key={open.path}
            file={open}
            call={call}
            reviewed={reviewed[open.path] === open.fingerprint}
            onReviewed={on => mark(open, on)}
            onDiscard={() => discard(open.path)}
            busy={busy !== undefined}
            onAsk={onAsk}
          />
        )}

        {note && (
          <div className={note.bad ? "ch-note bad" : "ch-note"} role={note.bad ? "alert" : "status"}>
            {note.text}
            {note.link && <> <a href={note.link.href} target="_blank" rel="noreferrer">{note.link.label}</a></>}
            {note.undo && <> <button type="button" className="ch-btn" disabled={busy !== undefined} onClick={() => undo(note.undo!)}>Undo</button></>}
            {note.confirm && (
              <>
                <dl className="ch-destination">
                  <dt>Host</dt><dd>{note.confirm.host}</dd>
                  <dt>Repository</dt><dd>{note.confirm.repository}</dd>
                  <dt>Branch</dt><dd>{note.confirm.branch}</dd>
                  <dt>Address</dt><dd>{note.confirm.url}</dd>
                </dl>
                <button type="button" className="ch-btn ch-primary" disabled={busy !== undefined} onClick={() => push(note.confirm!.key)}>Push to this destination</button>
              </>
            )}
            {note.detail && <pre>{note.detail}</pre>}
          </div>
        )}

        {status.files.length > 0 && (
          <div className="ch-form">
            <textarea
              aria-label="Commit message"
              placeholder="Commit message"
              rows={3}
              value={message}
              onChange={event => setMessage(event.target.value)}
              onKeyDown={event => {
                if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  event.stopPropagation();
                  commit();
                }
              }}
            />
            <div className="ch-actions">
              <button type="button" className="ch-btn ch-primary" disabled={busy !== undefined || !message.trim() || included.length === 0} onClick={commit}>
                {busy === "commit" ? "Committing…" : `Commit ${included.length} ${included.length === 1 ? "file" : "files"}`}
              </button>
              <span className="ch-muted">Ctrl+Enter</span>
            </div>
          </div>
        )}

        <div className="ch-actions">
          <button type="button" className="ch-btn" disabled={busy !== undefined || !status.branch} onClick={() => push()}>{busy === "push" ? "Pushing…" : "Push"}</button>
          <button
            type="button"
            className="ch-btn"
            aria-expanded={pull !== undefined}
            disabled={busy !== undefined || !status.branch}
            onClick={() => setPull(pull ? undefined : { title: status.lastSubject, body: "", draft: false })}
          >
            Create pull request
          </button>
        </div>
        {pull && (
          <form className="ch-form" onSubmit={event => { event.preventDefault(); createPull(); }}>
            <input type="text" aria-label="Pull request title" placeholder="Title" value={pull.title} onChange={event => setPull({ ...pull, title: event.target.value })} />
            <textarea aria-label="Pull request description" placeholder="Description" rows={3} value={pull.body} onChange={event => setPull({ ...pull, body: event.target.value })} />
            <div className="ch-actions">
              <label><input type="checkbox" checked={pull.draft} onChange={event => setPull({ ...pull, draft: event.target.checked })} /> Draft</label>
              <button type="submit" className="ch-btn ch-primary" disabled={busy !== undefined || !pull.title.trim()}>{busy === "pull" ? "Creating…" : "Create"}</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

type Loadable = { readonly rows?: readonly PatchRow[]; readonly truncated?: boolean; readonly binary?: boolean; readonly error?: string };

function Diff({ file, call, reviewed, onReviewed, onDiscard, onAsk, busy }: {
  readonly file: ChangedFile;
  readonly call: <T>(capability: string, input?: Record<string, unknown>) => Promise<T>;
  readonly reviewed: boolean;
  readonly onReviewed: (on: boolean) => void;
  readonly onDiscard: () => void;
  readonly onAsk: (text: string) => void;
  readonly busy: boolean;
}) {
  const [diff, setDiff] = useState<Loadable>({});
  const [range, setRange] = useState<{ readonly from: number; readonly to: number }>();
  const [asking, setAsking] = useState(false);
  const [comment, setComment] = useState("");

  useEffect(() => {
    let live = true;
    setRange(undefined);
    call<{ patch: string; truncated: boolean; binary: boolean }>("workspace.git.diff", { path: file.path }).then(
      result => { if (live) setDiff({ rows: patchRows(result.patch), truncated: result.truncated, binary: result.binary }); },
      error => { if (live) setDiff({ error: reasonOf(error) }); },
    );
    return () => { live = false; };
  }, [call, file.path, file.fingerprint]);

  const rows = diff.rows ?? [];
  const low = range ? Math.min(range.from, range.to) : -1;
  const high = range ? Math.max(range.from, range.to) : -2;
  const chosen = rows.slice(low < 0 ? 0 : low, high + 1 > 0 ? high + 1 : 0).flatMap(row => row.kind === "hunk" ? [] : [row]);

  const send = () => {
    if (!comment.trim()) return;
    onAsk(changeRequest(file.path, chosen, comment));
    setAsking(false);
    setComment("");
    setRange(undefined);
  };

  return (
    <section className="ch-diff" aria-label={`Changes to ${file.path}`}>
      <div className="ch-diff-bar">
        <label><input type="checkbox" checked={reviewed} onChange={event => onReviewed(event.target.checked)} /> Reviewed</label>
        <span className="ch-spacer" />
        <button type="button" className="ch-btn" aria-expanded={asking} onClick={() => setAsking(!asking)}>Ask for a change</button>
        <button type="button" className="ch-btn" disabled={busy || file.folder === true || file.state === "conflicted"} onClick={onDiscard}>Discard</button>
      </div>
      {asking && (
        <form className="ch-form ch-diff-bar" onSubmit={event => { event.preventDefault(); send(); }}>
          <span className="ch-muted">{chosen.length ? `About ${chosen.length} selected ${chosen.length === 1 ? "line" : "lines"}` : "About the whole file. Select line numbers to point at lines."}</span>
          <textarea aria-label="What should change" autoFocus rows={2} value={comment} onChange={event => setComment(event.target.value)} />
          <div className="ch-actions"><button type="submit" className="ch-btn ch-primary" disabled={!comment.trim()}>Add to message</button></div>
        </form>
      )}
      {diff.error ? <p className="ch-note bad" role="alert">{diff.error}</p>
        : !diff.rows ? <p className="ch-diff-bar ch-muted">Loading…</p>
        : diff.binary ? <p className="ch-diff-bar ch-muted">A binary file: there is no text to show.</p>
        : rows.length === 0 ? <p className="ch-diff-bar ch-muted">No text changes.</p>
        : (
          <div className="ch-rows">
            {rows.map((row, index) => row.kind === "hunk" ? (
              <div key={index} className="ch-hunk">{row.text}</div>
            ) : (
              <div key={index} className={`review-diff-row ${row.kind === "add" ? "diff-add" : row.kind === "del" ? "diff-del" : "diff-ctx"}${index >= low && index <= high ? " ch-selected" : ""}`}>
                <button
                  type="button"
                  className="ch-line"
                  aria-label={row.newNo !== undefined ? `Select line ${row.newNo}` : `Select removed line ${row.oldNo}`}
                  aria-pressed={index >= low && index <= high}
                  onClick={event => {
                    if (event.shiftKey && range) setRange({ from: range.from, to: index });
                    else setRange(low === index && high === index ? undefined : { from: index, to: index });
                  }}
                >
                  {row.newNo ?? row.oldNo}
                </button>
                <span className="review-diff-gutter" aria-hidden="true">{row.kind === "add" ? "+" : row.kind === "del" ? "-" : ""}</span>
                <span className="review-diff-text">{row.text}</span>
              </div>
            ))}
          </div>
        )}
      {diff.truncated && <p className="ch-diff-bar ch-muted">This diff is too large to show in full.</p>}
    </section>
  );
}
