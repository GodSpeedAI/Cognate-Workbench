// Review gate: submission, review surface, and acceptance state for task review and approval.
// Three modes: submit-for-review (with blockers if any), ready-for-review consequential surface, or accepted.

import { useState } from "react";
import type { TaskStatus, Invariant } from "../../workbench/types.ts";
import type { CriterionOutcome, ReviewOverride, ReviewOverrideUnsettledCriterion, TaskDispositionRecord } from "../../workbench/outcomeProjection.ts";

interface ReviewCardProps {
  readonly status: TaskStatus;
  readonly intent: string;
  readonly invariants: readonly Invariant[];
  readonly changed: readonly string[];
  readonly evidence: { readonly closed: number; readonly total: number; readonly failed: number };
  /** #217: per-criterion ladder state from the one fold; when present it replaces the counts above. */
  readonly criteria?: readonly CriterionOutcome[];
  /** #217: disposition is accept while a required criterion is below Settled. */
  readonly acceptedNotSettled?: boolean;
  /** #218: fold-derived plain-acceptance readiness; false disables plain Accept (override only). */
  readonly acceptanceReady?: boolean;
  /** #218: the server-derived unsettled criteria shown when plain acceptance is refused. */
  readonly unsettledCriteria?: readonly ReviewOverrideUnsettledCriterion[];
  /** #218: the frozen override recorded on the standing acceptance disposition. */
  readonly override?: ReviewOverride;
  /** #218 (AC6): prior dispositions, newest last, kept visible across cycles. */
  readonly dispositions?: readonly TaskDispositionRecord[];
  readonly economics: string;
  readonly remaining: readonly string[];
  readonly blockers: readonly string[];
  readonly canDecide: boolean;
  readonly onRequestReview: () => void;
  readonly onAccept: (note: string) => void;
  readonly onAcceptOverride?: (note: string, reason: string) => void;
  readonly onRework: (note: string) => void;
}

function UnsettledList({ criteria }: { criteria: readonly ReviewOverrideUnsettledCriterion[] }) {
  return (
    <ul className="wb-list">
      {criteria.map((c) => (
        <li key={c.criterionId}>
          <span className="wb-mono">{c.criterionId}</span> ({c.kind ?? "criterion"}) — not settled
          {c.rung ? ` · ${c.rung}` : ""}
          {c.exit ? ` · ${c.exit.kind}` : ""}
        </li>
      ))}
    </ul>
  );
}

function DispositionHistory({ dispositions }: { dispositions: readonly TaskDispositionRecord[] }) {
  if (dispositions.length === 0) return null;
  return (
    <div className="wb-review-section">
      <h4>Review history</h4>
      <ul className="wb-list">
        {dispositions.map((d, idx) => (
          <li key={d.decisionId ?? `${d.decision}-${idx}`}>
            <span className="wb-mono">{d.decision}</span>
            {d.note ? `: ${d.note}` : ""}
            {d.override ? " — accepted, not settled (override)" : ""}
            {d.override ? `: ${d.override.reason}` : ""}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ReviewCard({
  status,
  intent,
  invariants,
  changed,
  evidence,
  criteria,
  acceptedNotSettled,
  acceptanceReady,
  unsettledCriteria,
  override,
  dispositions,
  economics,
  remaining,
  blockers,
  canDecide,
  onRequestReview,
  onAccept,
  onAcceptOverride,
  onRework,
}: ReviewCardProps) {
  const [reviewNote, setReviewNote] = useState("");
  const [overrideReason, setOverrideReason] = useState("");

  if (status === "ACCEPTED" || status === "OPERATIONALIZED") {
    return (
      <section className="wb-section">
        <p>Accepted by a reviewer.</p>
        {acceptedNotSettled && <p className="wb-review-override">accepted, not settled</p>}
        {override && (
          <>
            <p>
              Override reason: {override.reason}
            </p>
            {override.unsettledCriteria.length > 0 && (
              <>
                <p>Accepted although not settled:</p>
                <UnsettledList criteria={override.unsettledCriteria} />
              </>
            )}
          </>
        )}
        {dispositions && <DispositionHistory dispositions={dispositions} />}
      </section>
    );
  }

  if (status === "READY_FOR_REVIEW") {
    return (
      <div
        className="wb-consequential"
        role="region"
        aria-label="Review gate"
      >
        <div className="wb-section-head">
          <h3>Ready for review</h3>
        </div>

        <div className="wb-review-sections">
          <div className="wb-review-section">
            <h4>Intent</h4>
            <p>{intent}</p>
          </div>

          {invariants.length > 0 && (
            <div className="wb-review-section">
              <h4>Invariants</h4>
              <ul className="wb-list">
                {invariants.map((inv) => (
                  <li key={inv.id}>
                    <span className="wb-mono">{inv.kind}:</span> {inv.statement}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="wb-review-section">
            <h4>Changes</h4>
            {changed.length === 0 ? (
              <p className="wb-muted">No files reported</p>
            ) : (
              <ul className="wb-list">
                {changed.map((file, idx) => (
                  <li key={idx}>{file}</li>
                ))}
              </ul>
            )}
          </div>

          <div className="wb-review-section">
            <h4>Evidence</h4>
            {criteria ? (
              <>
                <ul className="wb-list">
                  {criteria.map((c) => (
                    <li key={c.criterionId}>
                      <span className="wb-mono">{c.criterionId}</span>: {c.rung ?? "no rung"}
                      {c.exit ? ` (${c.exit.kind})` : ""}
                      {c.settled ? " · settled" : " · not settled"}
                    </li>
                  ))}
                </ul>
                {acceptedNotSettled && <p className="wb-review-override">accepted, not settled</p>}
              </>
            ) : (
              <p>
                <strong>{evidence.closed}</strong> of{" "}
                <strong>{evidence.total}</strong> criteria closed
                {evidence.failed > 0 && (
                  <>
                    {", "}
                    <strong>{evidence.failed}</strong> failed
                  </>
                )}
              </p>
            )}
          </div>

          <div className="wb-review-section">
            <h4>Economics</h4>
            <p>{economics}</p>
          </div>

          <div className="wb-review-section">
            <h4>Remaining</h4>
            {remaining.length === 0 ? (
              <p className="wb-muted">Nothing declared</p>
            ) : (
              <ul className="wb-list">
                {remaining.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {dispositions && <DispositionHistory dispositions={dispositions} />}

        {acceptanceReady === false && (
          <div className="wb-review-blockers" role="status">
            <p>Plain acceptance is refused — these required criteria are not settled:</p>
            {unsettledCriteria && unsettledCriteria.length > 0 ? (
              <UnsettledList criteria={unsettledCriteria} />
            ) : (
              <p className="wb-muted">The settled-evidence row has not loaded yet.</p>
            )}
            <p className="wb-muted">
              Accepting now requires the explicit override below. It records the reason and
              these criteria, and stays honest: accepted, not settled.
            </p>
          </div>
        )}

        <div className="wb-review-controls">
          <div className="wb-field">
            <label htmlFor="reviewer-note">Reviewer note</label>
            <textarea
              id="reviewer-note"
              value={reviewNote}
              onChange={(e) => setReviewNote(e.currentTarget.value)}
              placeholder="Optional note for the worker"
            />
          </div>

          {acceptanceReady === false && onAcceptOverride && (
            <div className="wb-field">
              <label htmlFor="reviewer-override-reason">Override reason (required)</label>
              <textarea
                id="reviewer-override-reason"
                value={overrideReason}
                onChange={(e) => setOverrideReason(e.currentTarget.value)}
                placeholder="Why accept although these criteria are not settled?"
              />
            </div>
          )}

          <div className="wb-btn-row">
            <button
              className="wb-btn primary"
              onClick={() => onAccept(reviewNote)}
              disabled={!canDecide || acceptanceReady === false}
            >
              Accept
            </button>
            {acceptanceReady === false && onAcceptOverride && (
              <button
                className="wb-btn"
                onClick={() => onAcceptOverride(reviewNote, overrideReason)}
                disabled={!canDecide || !overrideReason.trim()}
              >
                Accept as override
              </button>
            )}
            <button
              className="wb-btn"
              onClick={() => onRework(reviewNote)}
              disabled={!canDecide}
            >
              Request rework
            </button>
            {!canDecide && (
              <span className="wb-muted">
                Only a person can accept work. Sign in as the operator to
                decide.
              </span>
            )}
          </div>
        </div>
      </div>
    );
  }

  // BACKLOG, BRIEFING, READY, RUNNING, BLOCKED, REWORK
  return (
    <section className="wb-section">
      <h3>Review</h3>

      {blockers.length > 0 && (
        <div className="wb-review-blockers">
          <p>Not ready for review:</p>
          <ul className="wb-list">
            {blockers.map((blocker, idx) => (
              <li key={idx}>{blocker}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="wb-btn-row">
        <button
          className="wb-btn primary"
          onClick={onRequestReview}
          disabled={blockers.length > 0}
        >
          Submit for review
        </button>
        {blockers.length > 0 && (
          <span className="wb-muted">
            Resolve blockers to submit
          </span>
        )}
      </div>
    </section>
  );
}
