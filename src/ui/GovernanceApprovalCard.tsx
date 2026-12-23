// A run waiting on SEA-Forge (P02): a consequential agent action escalated to the external authority.
// The action has NOT run. The operator's decision goes to SEA-Forge on the operator's behalf; the run
// resumes only if SEA-Forge records the approval.

import { describeApproval } from "./ApprovalBar.tsx";
import { HarnessPatchReview } from "./HarnessPatchReview.tsx";
import type { ToolEntry } from "../toolTimeline.ts";

/** The calls the approval can be about: begun, without an outcome, and of the kind it names. */
export function heldCalls(entries: readonly ToolEntry[], capability: string | undefined): readonly ToolEntry[] {
  return entries.filter((e) => e.status === "running" && capability === `tool.${e.tool}`);
}

const lines = (value: unknown, sign: string) => (typeof value === "string" && value ? value.split("\n").map((line) => `${sign}${line}`) : []);

function HeldCall({ entry }: { readonly entry: ToolEntry }) {
  const { args } = entry;
  // Only these are described by one argument; of any other call, and of whatever else was sent, everything is shown.
  const plain = entry.tool === "bash" || entry.tool === "edit" || entry.tool === "write";
  const { question, subject, where, unknown } = plain ? describeApproval(entry) : { question: `Allow ${entry.tool}?`, subject: "", where: "", unknown: Object.keys(args).length === 0 };
  const told = plain ? (entry.tool === "bash" ? ["command", "description", "cwd", "workdir"] : ["file_path", "old_string", "new_string", "content"]) : [];
  const rest = Object.entries(args).filter(([name, value]) => !told.includes(name) && value !== undefined && !(plain && value === false));
  const change = !plain || entry.tool === "bash" ? [] : [...lines(args.old_string, "-"), ...lines(args.new_string ?? args.content, "+")];
  return (
    <>
      <p className="approval-question">{question}</p>
      {subject && <pre className="approval-subject" tabIndex={0}>{subject}</pre>}
      {change.length > 0 && (
        <pre className="approval-subject" tabIndex={0} aria-label="Proposed change">
          {change.map((line, i) => <span key={i} className={line.startsWith("+") ? "diff-add" : "diff-del"}>{`${line}\n`}</span>)}
        </pre>
      )}
      {rest.length > 0 && (
        <pre className="approval-subject" tabIndex={0} aria-label="Also sent with it">
          {rest.map(([name, value]) => `${name}: ${typeof value === "string" ? value : JSON.stringify(value)}\n`)}
        </pre>
      )}
      {where && <p className="approval-where">in {where}</p>}
      {unknown && <p role="note">The agent did not say what this call will do. Reject it if you are not sure.</p>}
    </>
  );
}

export function GovernanceApprovalCard({
  approvalId,
  capability,
  calls = [],
  sessionId,
  busy,
  error,
  onDecide,
  onStop,
}: {
  readonly approvalId: string;
  readonly capability?: string | undefined;
  /** What it may be about, see `heldCalls`. */
  readonly calls?: readonly ToolEntry[] | undefined;
  readonly sessionId?: string | undefined;
  readonly busy: boolean;
  readonly error?: string | undefined;
  readonly onDecide: (resolution: "approved" | "rejected") => void;
  /** End the whole turn. Rejecting refuses only this action, and the agent goes on. */
  readonly onStop?: (() => void) | undefined;
}) {
  const patch = capability === "harness.patch.apply" && sessionId ? sessionId : undefined;
  return (
    <section className="experts-review" aria-label="Action awaiting SEA-Forge approval">
      <h4>Action awaiting approval</h4>
      {patch ? (
        <>
          <p>The agent changed files in its sandboxed copy. SEA-Forge, the external authority, requires your approval before they reach your files.</p>
          <HarnessPatchReview sessionId={patch} />
        </>
      ) : (
        <>
        <p>
          {capability ? <>The agent asked to run <strong>{capability}</strong>. </> : <>The agent asked to run a consequential action. </>}
          SEA-Forge, the external authority, requires your approval. The action has not run, and the run is waiting.
        </p>
        {calls.length > 1 && <p role="note">The agent began {calls.length} such calls at once. This approval is for one of them, and it is not known which.</p>}
        {calls.map((entry) => <HeldCall key={entry.toolCallId} entry={entry} />)}
        {calls.length === 0 && <p role="note">What the action will do is not known here. Reject it if you are not sure.</p>}
        </>
      )}
      <p className="settings-description">SEA-Forge approval <code>{approvalId}</code></p>
      <div className="modal-actions">
        {onStop && <button type="button" disabled={busy} onClick={onStop}>Stop the turn</button>}
        <button type="button" disabled={busy} onClick={() => onDecide("rejected")}>
          Reject
        </button>
        <button type="button" className="btn-primary" disabled={busy} onClick={() => onDecide("approved")}>
          {busy ? "Recording…" : "Approve"}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

/** The SEA-Forge approval id and the escalated capability, from a `governance-approval` continuation. */
export function governanceApprovalOf(continuation: { readonly condition?: unknown; readonly payload?: unknown }): { approvalId: string; capability?: string } | undefined {
  const approvalId = (continuation.condition as { approvalId?: unknown } | null | undefined)?.approvalId;
  if (typeof approvalId !== "string") return undefined;
  for (const source of [continuation.payload, continuation.condition]) {
    const capability = (source as { capability?: unknown } | null | undefined)?.capability;
    if (typeof capability === "string") return { approvalId, capability };
  }
  return { approvalId };
}
