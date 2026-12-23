import { useCallback, useEffect, useRef, useState } from "react";
import { approvalNeedsDisclosure, summarizeApproval } from "../approvalSummary.ts";
import type { ToolEntry } from "../toolTimeline.ts";
import { SharedSurface } from "./SharedSurface.tsx";

const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** What a pending call will do, in the person's words: the question, then the exact subject. */
export function describeApproval(entry: Pick<ToolEntry, "tool" | "args" | "approval">): { readonly question: string; readonly subject: string; readonly where: string; readonly unknown: boolean } {
  const { args } = entry;
  const command = text(args.command) || text(args.cmd);
  const path = text(args.file_path) || text(args.path);
  const where = text(args.cwd) || text(args.workdir);
  // These act on other arguments: a "command" sent along with them runs nothing and must not stand in for them.
  if (command && !["edit", "write", "run_code"].includes(entry.tool)) return { question: "Run this command?", subject: command, where, unknown: false };
  if (entry.tool === "edit" || entry.tool === "write") {
    const files = typeof args.files === "string" ? args.files : "";
    return { question: path ? "Change this file?" : "Change files?", subject: path || files, where, unknown: !path && !files && !entry.approval?.diffLines?.length };
  }
  const shown = Object.fromEntries(Object.entries(args).filter(([k]) => !["harnessTool", "kind", "cwd", "workdir"].includes(k)));
  const only = Object.values(shown);
  const subject = only.length === 0 ? "" : only.length === 1 && typeof only[0] === "string" ? only[0] : JSON.stringify(shown, null, 2);
  return { question: `Allow ${text(args.harnessTool) || entry.tool}?`, subject, where, unknown: subject === "" && !entry.approval?.diffLines?.length };
}

/** Docked where the composer sits. Enter allows once, Escape rejects. */
export function ApprovalBar({ entry, onDecide }: { readonly entry: ToolEntry; readonly onDecide: (approved: boolean) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  // Stays true until the bar unmounts, so a double activation cannot resolve one request twice.
  const [deciding, setDeciding] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => { ref.current?.focus(); }, []);
  const decide = useCallback((approved: boolean) => {
    if (deciding) return;
    setDeciding(true);
    onDecide(approved);
  }, [deciding, onDecide]);
  const surface = entry.approval?.surface;
  const { question, subject, where, unknown } = describeApproval(entry);
  const why = text(entry.approval?.justification).trim();
  const summary = summarizeApproval(why);
  const collapsible = approvalNeedsDisclosure(summary, surface !== undefined);
  const diff = entry.approval?.diffLines ?? [];
  return (
    <div
      className="approval-card surface-consequential"
      data-approval-panel
      tabIndex={-1}
      ref={ref}
      onKeyDown={(e) => {
        // A focused button handles its own Enter; the card must not answer for "Reject".
        if (deciding || (e.key === "Enter" && e.target instanceof HTMLButtonElement)) return;
        if (e.key !== "Enter" && e.key !== "Escape") return;
        e.preventDefault();
        decide(e.key === "Enter");
      }}
    >
      <div className="approval-header">
        <span className="approval-dot" aria-hidden="true" />
        <span className="approval-waiting">{deciding ? "Sending your decision…" : "Waiting for approval"}</span>
      </div>
      <div role="group" aria-label="Approval details" className="approval-details">
        {surface ? <SharedSurface surface={surface as never} /> : (
          <>
            <p className="approval-question">{question}</p>
            {subject && <pre className="approval-subject" tabIndex={0}>{subject}</pre>}
            {diff.length > 0 && (
              <pre className="approval-subject" tabIndex={0} aria-label="Proposed change">
                {diff.map((line, i) => <span key={i} className={line.startsWith("+") ? "diff-add" : line.startsWith("-") ? "diff-del" : undefined}>{`${line}\n`}</span>)}
              </pre>
            )}
            {unknown && <p className="approval-unknown" role="note">The agent did not say what this call will do. Reject it if you are not sure.</p>}
            {where && <p className="approval-where">in {where}</p>}
            {why && (
              <p className="approval-why">
                {collapsible && !expanded ? <span className="approval-summary-line" title={why}>{summary.line}</span> : <span className="approval-full-text">{why}</span>}
                {collapsible && <button type="button" className="approval-disclosure" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>{expanded ? "Show less" : "Show full request"}</button>}
              </p>
            )}
          </>
        )}
      </div>
      <div className="approval-actions">
        <button type="button" className="approval-btn approval-reject" disabled={deciding} onClick={() => decide(false)}>Reject</button>
        <button type="button" className="approval-btn approval-allow" disabled={deciding} onClick={() => decide(true)}>Allow once</button>
      </div>
    </div>
  );
}
