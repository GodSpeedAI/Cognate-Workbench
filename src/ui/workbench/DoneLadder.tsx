/**
 * DoneLadder (#217): the outcome ladder for one Task, read from the `task-outcomes`
 * fold — the highest rung established by an attributed record, the exit standing
 * beside it (if any), the basis refs behind it, and the human-disposition override
 * label. Props are the fold's row fields, never a client-computed level.
 *
 * Evidence stages are marked from `evidenceRung` (the fold's evidence progress),
 * while the Disposed stage is marked from the disposition `rung` alone: an unsettled
 * acceptance must never render Verified/Settled as reached. When no outcome row has
 * loaded yet, `unavailable` renders an explicit unavailable state instead of looking
 * like a loaded row with no progress.
 */

import type { OutcomeExit, OutcomeRung, ReviewOverride } from "../../workbench/outcomeProjection.ts";

export interface DoneLadderProps {
  readonly rung?: OutcomeRung;
  /** Evidence progress before the disposition overlay; defaults to `rung` for callers
   *  that pass a single undifferentiated rung. */
  readonly evidenceRung?: OutcomeRung;
  readonly exit?: OutcomeExit;
  readonly basis?: string;
  /** True when a human accepted while a required criterion is below Settled. */
  readonly acceptedNotSettled?: boolean;
  /** #218: the frozen override on the standing disposition — reason and unsettled set render
   *  beside the label, beside whatever the evidence rung later becomes. */
  readonly override?: ReviewOverride;
  /** True when no outcome row has loaded: render unavailable, not an empty ladder. */
  readonly unavailable?: boolean;
}

const STAGES: readonly OutcomeRung[] = ["Proposed", "Authorised", "Attempted", "Observed", "Verified", "Settled", "Disposed"];
const DISPOSED_INDEX = STAGES.indexOf("Disposed");

export function DoneLadder({ rung, evidenceRung, exit, basis, acceptedNotSettled, override, unavailable }: DoneLadderProps) {
  if (unavailable) {
    return (
      <div className="wb-doneLadder">
        <p className="wb-muted wb-doneLadder-unavailable">Outcome unavailable — the ladder has not loaded yet.</p>
      </div>
    );
  }
  const evidenceIndex = evidenceRung !== undefined ? STAGES.indexOf(evidenceRung) : rung === undefined ? -1 : STAGES.indexOf(rung);
  const disposedReached = rung === "Disposed";

  return (
    <div className="wb-doneLadder">
      <ol
        aria-label="How done is this task"
        className="wb-doneLadder-stages"
      >
        {STAGES.map((stage, index) => {
          const isReached = index === DISPOSED_INDEX ? disposedReached : index <= evidenceIndex;
          const isHighest = disposedReached ? index === DISPOSED_INDEX : index === evidenceIndex;

          return (
            <li key={stage} className="wb-doneLadder-stage">
              <span className="wb-mark open">
                {isReached ? "✓" : "○"} {stage}
              </span>
              {isHighest && <span aria-current="step"></span>}
            </li>
          );
        })}
      </ol>
      {exit && (
        <p className="wb-doneLadder-exit">
          {exit.kind}
          {exit.reason ? `: ${exit.reason}` : ""}
        </p>
      )}
      {basis && <p className="wb-muted wb-doneLadder-basis">{basis}</p>}
      {acceptedNotSettled && <p className="wb-doneLadder-override">accepted, not settled</p>}
      {override && (
        <div className="wb-doneLadder-override-detail">
          <p>
            Override: {override.reason}
          </p>
          {override.unsettledCriteria.length > 0 && (
            <ul className="wb-list">
              {override.unsettledCriteria.map((c) => (
                <li key={c.criterionId}>
                  <span className="wb-mono">{c.criterionId}</span> ({c.kind ?? "criterion"}) — not settled
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <p className="wb-muted wb-doneLadder-explanation">
        The rung is the highest stage established by an attributed record. An
        agent-written pass is an assertion and never advances it; a human disposition
        is recorded independently of settlement.
      </p>
    </div>
  );
}
