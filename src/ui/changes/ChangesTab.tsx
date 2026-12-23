// The inspector's Changes tab: the workspace's real changes (or the Task checkout's), with review,
// commit, discard, push and pull request. State lives here so the badge counts, and what the person
// ticked and wrote is kept, while another tab is showing. Edits the agent reported are the fallback
// where there is no repository.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { EditSummary } from "../../reviewPatch.ts";
import type { ChangedFile, CommitResult, GitStatus, PullRequestResult, PushResult } from "../../workbench/gitReview.ts";
import { FileIcon, BranchIcon } from "../icons.tsx";
import { InspectorEmpty, InspectorTab, useInspector } from "../shell/Inspector.tsx";
import { changeRequest, matchPath, maySecret, patchRows, readReviewed, reasonOf, writeReviewed, type PatchRow } from "./changesModel.ts";

export type Invoke = (capability: string, input: unknown) => Promise<unknown>;
export interface AgentEdit { readonly summary: EditSummary; readonly turn: number }

type Status = GitStatus & { readonly directory: string; readonly checkout: boolean; readonly programs?: { readonly id: string; readonly commands: readonly string[] } };
type Loaded = { readonly scope: string; readonly status?: Status; readonly stale?: boolean; readonly error?: string };
type Confirm = NonNullable<Extract<PushResult, { ok: false }>["confirm"]>;
type Note = { readonly confirm?: Confirm; readonly bad?: boolean; readonly text: string; readonly detail?: string; readonly link?: { readonly href: string; readonly label: string } };

/** What the person has done in one repository of one workspace and Task, kept while the app is open. */
interface Draft {
  /** What they ticked or unticked; every other file is ticked unless it may hold a secret. */
  readonly ticks: ReadonlyMap<string, boolean>;
  readonly message: string;
  readonly pull?: { readonly branch: string; readonly title: string; readonly body: string; readonly draft: boolean } | undefined;
  readonly note?: Note | undefined;
  /** The last discard that can still be brought back. */
  readonly undo?: { readonly ref: string; readonly path: string } | undefined;
  readonly busy?: string | undefined;
}
const NEW_DRAFT: Draft = { ticks: new Map(), message: "" };
type Update = (change: (draft: Draft) => Partial<Draft>) => void;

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

  // The repository's own programs the person agreed to run, until the app is closed. They run only
  // for what the person starts: a program can change while its command stays the same.
  const agreed = useRef(new Map<string, string>());
  // The diff last asked for, answered or not. Coming back to the tab shows it instead of asking again.
  const kept = useRef<KeptDiff>(undefined);
  const call = useCallback(<T,>(capability: string, input: Record<string, unknown> = {}, automatic = false): Promise<T> => {
    const { workspaceId: id, taskId: task, scope: at } = target.current;
    const programs = automatic ? undefined : agreed.current.get(at);
    return invoke(capability, { workspaceId: id, ...(task ? { taskId: task } : {}), ...(programs ? { programs } : {}), ...input }) as Promise<T>;
  }, [invoke]);

  // `by` is the workspace and Task where the person asked for this; without one, or once another is
  // on screen, it is an automatic read.
  const refresh = useCallback(async (by?: string): Promise<Status | undefined> => {
    const { workspaceId: id, scope: asked } = target.current;
    if (!id) return undefined;
    const mine = ++sequence.current;
    const automatic = by !== asked;
    try {
      const status = await call<Status>("workspace.git.status", {}, automatic);
      // What was read with the person's agreement stays on screen, marked as not read again.
      if (mine === sequence.current) setLoaded(now => automatic && status.programs && now.scope === asked && now.status?.repository ? { ...now, stale: true } : { scope: asked, status });
      // A newer read may have overtaken this one; whoever asked still gets their answer.
      return asked === target.current.scope ? status : undefined;
    } catch (error) {
      if (mine === sequence.current) setLoaded({ scope: asked, error: reasonOf(error) });
      return undefined;
    }
  }, [call]);

  useEffect(() => { void refresh(); }, [refresh, scope, runSignal, shown]);
  const refreshHere = useCallback(() => refresh(scope), [refresh, scope]);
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
  const programs = current.status?.programs;
  const allow = (id: string) => {
    agreed.current.set(scope, id);
    void refreshHere();
  };
  const repository = current.status?.repository ? current.status : undefined;
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(new Map());
  const draftKey = repository ? `${scope}:${repository.directory}` : "";
  // Bound to its own key, so an act that ends after the person moved on lands where it began.
  const update = useCallback<Update>(change => setDrafts(all => {
    const draft = all.get(draftKey) ?? NEW_DRAFT;
    return new Map(all).set(draftKey, { ...draft, ...change(draft) });
  }), [draftKey]);

  // A followed edit link opens that file's real diff; the reported edit only where there is none.
  const [selected, setSelected] = useState<string>();
  const [recorded, setRecorded] = useState<object>();
  useEffect(() => setSelected(undefined), [scope]);
  useEffect(() => {
    if (!openRequest) return;
    let live = true;
    void refreshHere().then(status => {
      if (!live) return;
      const path = status?.repository ? matchPath(openRequest.summary.file_path, status.directory, status.files.map(file => file.path)) : undefined;
      if (path === undefined) setRecorded(openRequest);
      else { setSelected(path); onCloseAgentEdit(); }
    });
    return () => { live = false; };
  }, [openRequest, refreshHere, onCloseAgentEdit]);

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
      {current.stale && repository && (
        <div className="ch"><p className="ch-note" role="status">This list may be out of date. This repository runs its own programs when Git reads files, so it is read again only when you press Refresh.</p></div>
      )}
      {openRequest && recorded === openRequest ? renderAgentEdit() : repository ? (
        <Repository
          key={draftKey}
          scope={draftKey}
          draft={drafts.get(draftKey) ?? NEW_DRAFT}
          update={update}
          status={repository}
          checkout={repository.checkout}
          selected={selected}
          onSelect={setSelected}
          call={call}
          refresh={refreshHere}
          kept={kept}
          onAsk={onAsk}
        />
      ) : (
        <div className="inspector-pane">
          {current.error && <div className="ch"><p className="ch-note bad" role="alert">{current.error} <button type="button" className="ch-btn" onClick={() => void refreshHere()}>Retry</button></p></div>}
          {programs && (
            <div className="ch">
              <div className="ch-note" role="status">This repository's own settings run these programs on this computer when Git reads or writes its files. Allow them only if you trust the repository.
                <pre>{programs.commands.join("\n")}</pre>
              </div>
              <button type="button" className="ch-btn" onClick={() => allow(programs.id)}>Allow and show changes</button>
            </div>
          )}
          {editList || (!current.error && !programs && (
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

function Repository({ scope, draft, update, status, checkout, selected, onSelect, call, refresh, kept, onAsk }: {
  /** The workspace, Task and folder: what is marked as reviewed belongs to all three. */
  readonly scope: string;
  readonly draft: Draft;
  readonly update: Update;
  readonly status: Extract<Status, { repository: true }>;
  readonly checkout: boolean;
  readonly selected: string | undefined;
  readonly onSelect: (path: string | undefined) => void;
  readonly call: <T>(capability: string, input?: Record<string, unknown>) => Promise<T>;
  readonly refresh: () => Promise<unknown>;
  readonly kept: { current: KeptDiff };
  readonly onAsk: (text: string) => void;
}) {
  const { ticks, message, pull, note, undo, busy } = draft;
  const [reviewed, setReviewed] = useState(() => readReviewed(scope));

  const secret = (file: ChangedFile) => (file.state === "untracked" || file.state === "added" || file.state === "renamed") && maySecret(file.path);
  const ticked = (file: ChangedFile) => file.state !== "conflicted" && (ticks.get(file.path) ?? !secret(file));
  const included = status.files.filter(ticked).map(({ path, fingerprint }) => ({ path, fingerprint }));
  const choosable = status.files.filter(file => file.state !== "conflicted");
  const allTicked = choosable.length > 0 && choosable.every(ticked);
  const allByDefault = choosable.every(file => ticked(file) || secret(file));
  const open = status.files.find(file => file.path === selected);
  const reviewedCount = status.files.filter(file => reviewed[file.path] === file.fingerprint).length;
  // The version of the open file whose patch is on screen: it is not committed until that is current.
  const [onScreen, setOnScreen] = useState<{ readonly path: string; readonly fingerprint: string }>();
  const patchPending = open !== undefined && ticked(open) && !(onScreen?.path === open.path && onScreen.fingerprint === open.fingerprint);
  const commitBlocked = busy !== undefined || !message.trim() || included.length === 0 || patchPending;
  const setPull = (next: Draft["pull"]) => update(() => ({ pull: next }));

  const mark = (file: ChangedFile, on: boolean) => {
    const next = { ...reviewed };
    if (on) next[file.path] = file.fingerprint;
    else delete next[file.path];
    setReviewed(next);
    writeReviewed(scope, next);
  };

  // Every act: one at a time, its real outcome shown, the list read again.
  const act = async (name: string, run: () => Promise<Note>) => {
    if (busy) return;
    update(() => ({ busy: name, note: undefined }));
    try {
      const next = await run();
      update(() => ({ note: next }));
    } catch (error) {
      update(() => ({ note: { bad: true, text: reasonOf(error) } }));
    }
    await refresh();
    update(() => ({ busy: undefined }));
  };

  const commit = () => {
    if (commitBlocked) return;
    void act("commit", async () => {
      const result = await call<CommitResult>("workspace.git.commit", { files: included, message });
      if (!result.ok) return { bad: true, text: result.reason, detail: result.output };
      // Words typed while the commit ran are the next message.
      update(now => now.message === message ? { message: "" } : {});
      return { text: [`Committed ${result.commit}: ${result.subject}${result.unsigned ? " (not signed: signing keys stay outside the sandbox)" : ""}`, ...result.notes ?? []].join(" ") };
    });
  };
  const discard = ({ path, fingerprint }: ChangedFile) => void act("discard", async () => {
    const result = await call<{ ref: string; notes?: readonly string[] }>("workspace.git.discard", { files: [{ path, fingerprint }] });
    update(() => ({ undo: { ref: result.ref, path } }));
    return { text: [`Discarded ${path}. A copy is saved as ${result.ref}.`, ...result.notes ?? []].join(" ") };
  });
  const restore = (ref: string) => void act("undo", async () => {
    const result = await call<{ paths: readonly string[]; notes?: readonly string[] }>("workspace.git.discard", { undo: ref });
    // With something left as it is, the saved copy is still needed.
    if (!result.notes) update(() => ({ undo: undefined }));
    return { text: [`Restored ${result.paths.join(", ")}.`, ...result.notes ?? []].join(" ") };
  });
  const push = (confirm?: Confirm) => void act("push", async () => {
    const result = await call<PushResult>("workspace.git.push", confirm ? { branch: status.branch ?? "", head: confirm.commit, confirm: confirm.key } : { branch: status.branch ?? "", head: status.head });
    if (!result.ok && result.confirm) return { text: result.reason, confirm: result.confirm };
    if (!result.ok) return { bad: true, text: result.reason, detail: result.message };
    return { text: [`Pushed ${result.sha.slice(0, 7)} to ${result.remote}/${result.branch}.`, ...result.notes ?? []].join(" "), detail: result.message };
  });
  const createPull = () => void act("pull", async () => {
    const result = await call<PullRequestResult>("workspace.git.pullRequest", { ...pull });
    if (!result.ok) return { bad: true, text: result.reason, ...(result.compareUrl ? { link: { href: result.compareUrl, label: "Open the compare page" } } : {}) };
    update(now => now.pull === pull ? { pull: undefined } : {});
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
                  checked={allTicked}
                  ref={box => { if (box) box.indeterminate = !allTicked && choosable.some(ticked); }}
                  // Back and forth between nothing and the usual choice, which leaves secrets out.
                  onChange={() => update(() => ({ ticks: new Map(allByDefault ? status.files.map(file => [file.path, false] as const) : []) }))}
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
                    onChange={event => {
                      const on = event.target.checked;
                      update(now => ({ ticks: new Map(now.ticks).set(file.path, on) }));
                    }}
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
            scope={scope}
            kept={kept}
            call={call}
            reviewed={reviewed[open.path] === open.fingerprint}
            onReviewed={on => mark(open, on)}
            onDiscard={() => discard(open)}
            onShown={setOnScreen}
            refresh={refresh}
            busy={busy !== undefined}
            onAsk={onAsk}
          />
        )}

        {note && (
          <div className={note.bad ? "ch-note bad" : "ch-note"} role={note.bad ? "alert" : "status"}>
            {note.text}
            {note.link && <> <a href={note.link.href} target="_blank" rel="noreferrer">{note.link.label}</a></>}
            {note.confirm && (
              <>
                <dl className="ch-destination">
                  <dt>Host</dt><dd>{note.confirm.host}</dd>
                  <dt>Repository</dt><dd>{note.confirm.repository}</dd>
                  <dt>Branch</dt><dd>{note.confirm.branch}</dd>
                  <dt>Address</dt><dd>{note.confirm.url}</dd>
                  <dt>Commit</dt><dd>{note.confirm.commit.slice(0, 7)}</dd>
                </dl>
                <button type="button" className="ch-btn ch-primary" disabled={busy !== undefined} onClick={() => push(note.confirm)}>Push to this destination</button>
              </>
            )}
            {note.detail && <pre>{note.detail}</pre>}
          </div>
        )}

        {undo && (
          <div className="ch-actions">
            <span className="ch-muted">The discarded changes to {undo.path} are saved.</span>
            <button type="button" className="ch-btn" disabled={busy !== undefined} onClick={() => restore(undo.ref)}>Undo</button>
          </div>
        )}

        {status.files.length > 0 && (
          <div className="ch-form">
            <textarea
              aria-label="Commit message"
              placeholder="Commit message"
              rows={3}
              value={message}
              onChange={event => {
                const value = event.target.value;
                update(() => ({ message: value }));
              }}
              onKeyDown={event => {
                if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  event.stopPropagation();
                  commit();
                }
              }}
            />
            <div className="ch-actions">
              <button type="button" className="ch-btn ch-primary" disabled={commitBlocked} onClick={commit}>
                {busy === "commit" ? "Committing…" : `Commit ${included.length} ${included.length === 1 ? "file" : "files"}`}
              </button>
              <span className="ch-muted">Ctrl+Enter</span>
            </div>
          </div>
        )}

        <div className="ch-actions">
          <button type="button" className="ch-btn" disabled={busy !== undefined || !status.branch || !status.head} onClick={() => push()}>{busy === "push" ? "Pushing…" : "Push"}</button>
          <button
            type="button"
            className="ch-btn"
            aria-expanded={pull !== undefined}
            disabled={busy !== undefined || !status.branch}
            onClick={() => setPull(pull ? undefined : { branch: status.branch!, title: status.lastSubject, body: "", draft: false })}
          >
            Create pull request
          </button>
        </div>
        {pull && (
          <form className="ch-form" onSubmit={event => { event.preventDefault(); createPull(); }}>
            <input type="text" aria-label="Pull request title" placeholder="Title" value={pull.title} onChange={event => setPull({ ...pull, title: event.target.value })} />
            <textarea aria-label="Pull request description" placeholder="Description" rows={3} value={pull.body} onChange={event => setPull({ ...pull, body: event.target.value })} />
            {pull.branch !== status.branch && (
              <p className="ch-note bad" role="alert">
                {`This was written for '${pull.branch}'; ${status.branch ? `'${status.branch}'` : "no branch"} is checked out now. `}
                {status.branch && <button type="button" className="ch-btn" onClick={() => setPull({ ...pull, branch: status.branch! })}>{`Use it for '${status.branch}'`}</button>}
              </p>
            )}
            <div className="ch-actions">
              <label><input type="checkbox" checked={pull.draft} onChange={event => setPull({ ...pull, draft: event.target.checked })} /> Draft</label>
              <button type="submit" className="ch-btn ch-primary" disabled={busy !== undefined || !pull.title.trim() || pull.branch !== status.branch}>{busy === "pull" ? "Creating…" : "Create"}</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

type KeptDiff = { readonly key: string; readonly answer: Promise<Loadable> } | undefined;
type Loadable = { readonly fingerprint?: string; readonly rows?: readonly PatchRow[]; readonly truncated?: boolean; readonly binary?: boolean; readonly error?: string };

function Diff({ file, scope, kept, call, reviewed, onReviewed, onDiscard, onShown, refresh, onAsk, busy }: {
  readonly file: ChangedFile;
  readonly scope: string;
  readonly kept: { current: KeptDiff };
  readonly call: <T>(capability: string, input?: Record<string, unknown>) => Promise<T>;
  readonly reviewed: boolean;
  readonly onReviewed: (on: boolean) => void;
  readonly onDiscard: () => void;
  /** The version whose patch is on screen. */
  readonly onShown: (shown: { readonly path: string; readonly fingerprint: string }) => void;
  readonly refresh: () => Promise<unknown>;
  readonly onAsk: (text: string) => void;
  readonly busy: boolean;
}) {
  const [diff, setDiff] = useState<Loadable>({});
  const [range, setRange] = useState<{ readonly from: number; readonly to: number }>();
  const [asking, setAsking] = useState(false);
  const [comment, setComment] = useState("");

  // A patch read while the file was being written is asked for again, a few times.
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setRange(undefined);
    const key = JSON.stringify([scope, file.path, file.fingerprint, file.binary]);
    const again = attempt === 0 && kept.current?.key === key;
    if (!again) {
      kept.current = {
        key,
        answer: call<{ fingerprint: string; patch: string; truncated: boolean; binary: boolean }>("workspace.git.diff", { path: file.path }).then(
          result => ({ fingerprint: result.fingerprint, rows: patchRows(result.patch), truncated: result.truncated, binary: result.binary }),
          error => ({ error: reasonOf(error) }),
        ),
      };
    }
    void kept.current!.answer.then(read => {
      if (!live) return;
      const changed = read.fingerprint !== undefined && read.fingerprint !== file.fingerprint;
      // Asking again starts Git, which coming back to the tab must not do.
      setDiff(changed && again ? { error: "This file changed while its diff was being read." } : read);
      onShown({ path: file.path, fingerprint: read.fingerprint ?? file.fingerprint });
      if (changed && !again && attempt < 3) void refresh().then(() => { if (live) setAttempt(attempt + 1); });
    });
    return () => { live = false; };
  }, [call, file.path, file.fingerprint, file.binary, attempt]);

  // Only the patch of the version listed is shown, marked or discarded.
  const current = diff.fingerprint === file.fingerprint;
  const rows = current ? diff.rows ?? [] : [];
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
        <label><input type="checkbox" checked={reviewed} disabled={!current} onChange={event => onReviewed(event.target.checked)} /> Reviewed</label>
        <span className="ch-spacer" />
        <button type="button" className="ch-btn" aria-expanded={asking} onClick={() => setAsking(!asking)}>Ask for a change</button>
        <button type="button" className="ch-btn" disabled={busy || !(current || diff.error) || file.folder === true || file.state === "conflicted"} onClick={onDiscard}>Discard</button>
      </div>
      {asking && (
        <form className="ch-form ch-diff-bar" onSubmit={event => { event.preventDefault(); send(); }}>
          <span className="ch-muted">{chosen.length ? `About ${chosen.length} selected ${chosen.length === 1 ? "line" : "lines"}` : "About the whole file. Select line numbers to point at lines."}</span>
          <textarea aria-label="What should change" autoFocus rows={2} value={comment} onChange={event => setComment(event.target.value)} />
          <div className="ch-actions"><button type="submit" className="ch-btn ch-primary" disabled={!comment.trim()}>Add to message</button></div>
        </form>
      )}
      {diff.error ? <p className="ch-note bad" role="alert">{diff.error} <button type="button" className="ch-btn" onClick={() => setAttempt(attempt + 1)}>Try again</button></p>
        : !current ? <p className="ch-diff-bar ch-muted">Loading…</p>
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
      {current && diff.truncated && <p className="ch-diff-bar ch-muted">This diff is too large to show in full.</p>}
    </section>
  );
}
