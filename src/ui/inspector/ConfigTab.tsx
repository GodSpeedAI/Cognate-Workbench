import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
// Config inspector tab: edit the Cognate configuration file with a JSON pre-check and versioned apply.
import { CopyIcon, GearIcon } from "../icons.tsx";
import { InspectorTab, useInspector } from "../shell/Inspector.tsx";
import { CodeView } from "./CodeView.tsx";
import type { Invoke } from "./FilesTab.tsx";

interface ConfigFile { readonly path: string; readonly exists: boolean; readonly text: string; readonly version: string; readonly readOnlyKeys: readonly string[] }
interface Notice { readonly kind: "ok" | "error"; readonly message: string; readonly line?: number; readonly conflict?: boolean }

/** Parse the message out of `invocation of X failed: {"kind":...,"message":"..."}`. */
export function refusalMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const i = raw.indexOf("{");
  if (i >= 0) {
    try {
      const m = (JSON.parse(raw.slice(i)) as { message?: unknown }).message;
      if (typeof m === "string") return m;
    } catch { /* not JSON */ }
  }
  return raw;
}

/** Locate a JSON syntax error as line/column, or undefined when the text parses. */
export function jsonProblem(text: string): { message: string; line: number; column: number } | undefined {
  try { JSON.parse(text); return undefined; } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    let line = 1, column = 1;
    const lc = /line (\d+) column (\d+)/i.exec(msg);
    const pos = /position (\d+)/.exec(msg);
    if (lc) { line = Number(lc[1]); column = Number(lc[2]); }
    else if (pos) {
      const before = text.slice(0, Number(pos[1]));
      line = before.split("\n").length; column = Number(pos[1]) - before.lastIndexOf("\n");
    } else { const lines = text.split("\n"); line = lines.length; column = (lines[lines.length - 1]?.length ?? 0) + 1; }
    return { message: msg, line, column };
  }
}

/** Shorten a long path in the middle ("/home/me/…/cognate.config.json") so both ends stay readable. */
export function middleEllipsis(path: string, max = 38): string {
  if (path.length <= max) return path;
  const tail = Math.ceil((max - 1) * 0.6);
  return `${path.slice(0, max - 1 - tail)}…${path.slice(path.length - tail)}`;
}

const SHOW_FILE = "workbench:show-config-file";
/** Asks for the file itself: the tab folds it away, and whoever asked for it by name should not have to unfold it. */
export const showConfigFile = (): void => { window.dispatchEvent(new Event(SHOW_FILE)); };

export function ConfigTab({ invoke, lead }: { readonly invoke: Invoke; readonly lead?: ReactNode }) {
  const [file, setFile] = useState<ConfigFile | undefined>(undefined);
  const [draft, setDraft] = useState("");
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<Notice | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [unfolded, setUnfolded] = useState(false);
  const fileRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const show = () => { setUnfolded(true); requestAnimationFrame(() => fileRef.current?.scrollIntoView({ block: "start" })); };
    window.addEventListener(SHOW_FILE, show);
    return () => window.removeEventListener(SHOW_FILE, show);
  }, []);

  const load = useCallback(async (keepNotice = false) => {
    setLoadError(undefined);
    try {
      const r = (await invoke("config.file.read", {})) as ConfigFile;
      setFile(r); setDraft(r.text);
      if (!keepNotice) setNotice(undefined);
    } catch (e) { setLoadError(refusalMessage(e)); }
  }, [invoke]);
  const inspector = useInspector();
  const shown = inspector.open && inspector.tab === "config";
  // Read the file only once the tab is shown (and keep the draft across tab switches afterwards).
  useEffect(() => { if (shown && !file) void load(); }, [shown, file, load]);

  const dirty = file !== undefined && draft !== file.text;
  // Unsaved words and news about them open the file. After that it folds and opens as the person says.
  useEffect(() => { if (dirty || notice) setUnfolded(true); }, [dirty, notice]);
  const save = async () => {
    if (!file || saving || !dirty) return;
    const bad = jsonProblem(draft);
    if (bad) { setNotice({ kind: "error", message: `Invalid JSON at line ${bad.line}, column ${bad.column}: ${bad.message}`, line: bad.line }); return; }
    setSaving(true);
    try {
      const r = (await invoke("config.file.apply", { text: draft, expectedVersion: file.version })) as { applied: string[]; ignored: string[] };
      await load(true);
      const ignored = r.ignored?.length ? `. Ignored: ${r.ignored.join(", ")}` : "";
      setNotice({ kind: "ok", message: `Saved. Applied: ${r.applied?.length ? r.applied.join(", ") : "nothing changed"}${ignored}` });
    } catch (e) {
      const message = refusalMessage(e);
      const m = /line (\d+),? column (\d+)/i.exec(message);
      setNotice({ kind: "error", message, ...(m ? { line: Number(m[1]) } : {}), conflict: /version|changed|conflict|stale/i.test(message) });
    } finally { setSaving(false); }
  };

  let body;
  if (loadError) {
    body = <div className="ci-callout ci-danger" role="alert">{loadError} <button type="button" className="ci-link" onClick={() => void load()}>Retry</button></div>;
  } else if (!file) {
    body = <p className="ci-note">Loading configuration…</p>;
  } else {
    body = (
      <div className="cfg">
        <div className="cfg-head">
          <span className="cfg-path" title={file.path}>{middleEllipsis(file.path)}</span>
          <button type="button" className="icon-btn" aria-label="Copy configuration path" title={copied ? "Copied" : "Copy path"} onClick={() => { void navigator.clipboard?.writeText(file.path).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => undefined); }}><CopyIcon width="14" height="14" /></button>
          <span className={`cfg-status${file.exists ? "" : " cfg-status-new"}`}>{file.exists ? "On disk" : "Not yet written"}</span>
        </div>
        <CodeView label="Configuration JSON" text={draft} onChange={(t) => { setDraft(t); if (notice?.kind === "error") setNotice(undefined); }} onSave={() => void save()} errorLine={notice?.kind === "error" ? notice.line : undefined} />
        {notice && (
          <div className={`ci-callout ${notice.kind === "ok" ? "ci-ok" : "ci-danger"}`} role={notice.kind === "ok" ? "status" : "alert"}>
            {notice.message}
            {notice.line !== undefined && notice.kind === "error" && <span> (line {notice.line})</span>}
            {notice.conflict && <button type="button" className="ci-link" onClick={() => void load()}>Reload (discards edits)</button>}
          </div>
        )}
        <p className="ci-note cfg-hint">{file.readOnlyKeys.length ? `${file.readOnlyKeys.join(", ")} are shown for reference and are not applied when you save. ` : ""}Ctrl/Cmd+S saves.</p>
        <div className="cfg-actions">
          <span className="cfg-dirty" aria-live="polite">{dirty ? "Unsaved changes" : ""}</span>
          <button type="button" className="cfg-btn" disabled={!dirty || saving} onClick={() => { setDraft(file.text); setNotice(undefined); }}>Revert</button>
          <button type="button" className="cfg-btn cfg-btn-primary" disabled={!dirty || saving} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</button>
        </div>
      </div>
    );
  }
  return <InspectorTab id="config" label="Config" icon={<GearIcon />} order={50}>{lead && <div className="cfg-lead">{lead}</div>}<details ref={fileRef} className="cfg-file" open={unfolded} onToggle={(e) => setUnfolded(e.currentTarget.open)}><summary>Configuration file</summary>{body}</details></InspectorTab>;
}
