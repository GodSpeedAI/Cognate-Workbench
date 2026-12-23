// What the coding agent knows in this conversation: the instruction files in use, the summary of earlier
// context, a turn that stopped short, and the step budget preference.
import { useEffect, useState } from "react";
import { useCognate, useProjection } from "@godspeedai/cognate-react";
import type { SessionContextRow } from "../../projections/sessionContext.ts";
import { isToolStepBudget, MAX_TOOL_STEPS_LIMIT } from "../../settings.ts";

export function useSessionContext(sessionId: string | undefined): SessionContextRow | undefined {
  const rows = useProjection("session-context");
  if (!sessionId) return undefined;
  return rows?.map((r) => r.value as unknown as SessionContextRow).find((v) => v.sessionId === sessionId);
}

const sizeLabel = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`);

export function InstructionsInUse({ sessionId }: { readonly sessionId: string | undefined }) {
  const files = useSessionContext(sessionId)?.instructions ?? [];
  if (files.length === 0) return null;
  return (
    <section className="wb-instructions" aria-label="Instructions in use">
      <p className="cf-h">Instructions in use</p>
      <ul>
        {files.map((f) => (
          <li key={f.path}>
            <span className="wb-instructions-path">{f.path}</span>
            <span className="wb-instructions-size" title={`Content fingerprint ${f.digest.slice(0, 12)}`}>
              {sizeLabel(f.size)}
              {f.truncated ? ", cut to fit" : ""}
            </span>
          </li>
        ))}
      </ul>
      <p className="wb-instructions-note">Guidance from these files. They do not grant permission.</p>
    </section>
  );
}

/** The single line that opens the summary of earlier context. */
export function ContextSummaryLine({ sessionId }: { readonly sessionId: string | undefined }) {
  const compaction = useSessionContext(sessionId)?.compaction;
  if (!compaction) return null;
  return compaction.summary ? (
    <details className="wb-context-summary">
      <summary>Earlier context summarised</summary>
      <pre>{compaction.summary}</pre>
    </details>
  ) : (
    <p className="wb-context-summary" role="note">{compaction.note}</p>
  );
}

export function ContinueTurn({ sessionId, busy, onContinue }: { readonly sessionId: string | undefined; readonly busy: boolean; readonly onContinue: () => void }) {
  const paused = useSessionContext(sessionId)?.paused;
  if (!paused || busy) return null;
  return (
    <div className="wb-continue">
      <span>{paused === "step-budget" ? "Stopped at the step limit. The task is not finished." : "Stopped because it was repeating itself. The task is not finished."}</span>
      <button type="button" onClick={onContinue}>Continue</button>
    </div>
  );
}

export function ToolBudgetInput({ value, onSave }: { readonly value: number; readonly onSave: (next: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const next = Number(text);
  const valid = isToolStepBudget(next);
  const commit = () => {
    if (valid && next !== value) onSave(next);
    else if (!valid) setText(String(value));
  };
  return (
    <input
      className="wb-step-budget"
      type="number"
      min={1}
      max={MAX_TOOL_STEPS_LIMIT}
      step={1}
      aria-label="Tool steps per turn"
      aria-invalid={!valid}
      value={text}
      onChange={(e) => setText(e.currentTarget.value)}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === "Enter") commit(); }}
    />
  );
}

/** Asks the agent to summarise the earlier context now, with an optional focus. */
export function CompactNow(props: { readonly sessionId: string | undefined; readonly busy: boolean }) {
  // Keyed, so what was typed for one session is never sent to another.
  return <CompactForm key={props.sessionId ?? ""} {...props} />;
}

function CompactForm({ sessionId, busy }: { readonly sessionId: string | undefined; readonly busy: boolean }) {
  const client = useCognate();
  const row = useSessionContext(sessionId);
  const [focus, setFocus] = useState("");
  const [error, setError] = useState<string>();
  if (!sessionId || !row?.context) return null;
  return (
    <form
      className="wb-compact"
      onSubmit={(e) => {
        e.preventDefault();
        setError(undefined);
        void client
          .invoke("session.compact", { sessionId, ...(focus.trim() ? { focus: focus.trim() } : {}) } as never)
          .then(() => setFocus(""))
          .catch((err) => setError(err instanceof Error ? err.message : String(err)));
      }}
    >
      <label>
        Keep in focus (optional)
        <input value={focus} onChange={(e) => setFocus(e.currentTarget.value)} />
      </label>
      <button type="submit" disabled={busy}>Summarise earlier context</button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
