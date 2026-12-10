/**
 * DoneLadder (#217): the outcome ladder for one Task, read from the `task-outcomes`
 * fold — the highest rung established by an attributed record, the exit standing
 * beside it (if any), the basis refs behind it, and the human-disposition override
 * label. Props are the fold's row fields, never a client-computed level.
 */

import type { OutcomeExit, OutcomeRung } from "../../workbench/outcomeProjection.ts";

export interface DoneLadderProps {
  readonly rung?: OutcomeRung;
  readonly exit?: OutcomeExit;
  readonly basis?: string;
  /** True when a human accepted while a required criterion is below Settled. */
  readonly acceptedNotSettled?: boolean;
}

const STAGES: readonly OutcomeRung[] = ["Proposed", "Authorised", "Attempted", "Observed", "Verified", "Settled", "Disposed"];

export function DoneLadder({ rung, exit, basis, acceptedNotSettled }: DoneLadderProps) {
  const reachedIndex = rung === undefined ? -1 : STAGES.indexOf(rung);

  return (
    <div className="wb-doneLadder">
      <ol
        aria-label="How done is this task"
        className="wb-doneLadder-stages"
      >
        {STAGES.map((stage, index) => {
          const isReached = index <= reachedIndex;
          const isHighest = index === reachedIndex;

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
      <p className="wb-muted wb-doneLadder-explanation">
        The rung is the highest stage established by an attributed record. An
        agent-written pass is an assertion and never advances it; a human disposition
        is recorded independently of settlement.
      </p>
    </div>
  );
}
