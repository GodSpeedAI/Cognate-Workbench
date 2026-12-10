// Acceptance criteria table and evidence ledger: what must stay true and what is proven.
// Serves the Review gate (V-004 acceptance evidence review).

import { useState } from "react";
import type { EvidenceKind } from "../../workbench/types.ts";
import type { ApprovedCriterionView } from "../../workbench/criterion.ts";
import type { LedgerRow, LedgerGroup } from "../../workbench/ledger.ts";
import type { CriterionOutcome } from "../../workbench/outcomeProjection.ts";
import { MenuSelect } from "../shell/MenuSelect.tsx";

interface LedgerPanelProps {
  readonly rows: readonly LedgerRow[];
  readonly groups: readonly LedgerGroup[];
  /** #217: per-criterion ladder state from the one fold, when the outcome row is available. */
  readonly outcomeCriteria?: readonly CriterionOutcome[];
  /** #211: the operator-approved criterion, its digest and its approver, when one was adopted. */
  readonly approvedCriterion?: ApprovedCriterionView;
  readonly locked?: boolean;
  readonly onRecord: (e: {
    readonly kind: EvidenceKind;
    readonly status: "pass" | "fail" | "pending";
    readonly summary: string;
    readonly criterionId?: string;
  }) => void;
  /** #218: direct human close for human-judgment criteria (task.criterion.human-close). */
  readonly onHumanClose?: (criterionId: string) => void;
}

const EVIDENCE_KINDS: readonly EvidenceKind[] = [
  "test",
  "independent-check",
  "journey",
  "audit",
  "integrity",
  "domain",
  "implementation",
  "quality",
  "runtime",
];

export function LedgerPanel({
  rows,
  groups,
  outcomeCriteria,
  approvedCriterion,
  locked,
  onRecord,
  onHumanClose,
}: LedgerPanelProps) {
  const outcomeFor = (criterionId: string): CriterionOutcome | undefined =>
    outcomeCriteria?.find((c) => c.criterionId === criterionId || c.criterionId === criterionId.replace(/^crit:/, ""));
  const [formKind, setFormKind] = useState<EvidenceKind>("test");
  const [formStatus, setFormStatus] = useState<"pass" | "fail" | "pending">(
    "pending"
  );
  const [formCriterion, setFormCriterion] = useState<string>("");
  const [formSummary, setFormSummary] = useState("");

  const handleRecord = () => {
    if (!formSummary.trim()) return;
    onRecord({
      kind: formKind,
      status: formStatus,
      summary: formSummary,
      criterionId: formCriterion || undefined,
    });
    setFormSummary("");
  };

  const canRecord = formSummary.trim().length > 0;

  return (
    <div className="wb-ledger-panel">
      <section className="wb-section">
        <h3>Acceptance and evidence</h3>

        {approvedCriterion && (
          <div className="wb-approved-criterion" aria-label="Approved criterion">
            <p>
              <strong>Approved criterion</strong>{" "}
              <span className="wb-mono">
                {approvedCriterion.criterionId}@{approvedCriterion.criterionRevision}
              </span>{" "}
              · requirement <span className="wb-mono">{approvedCriterion.requirementSource}</span>
            </p>
            <p>
              digest <span className="wb-mono">{approvedCriterion.digest}</span> ({approvedCriterion.encoding})
            </p>
            <p>
              approver <span className="wb-mono">{approvedCriterion.approver}</span> · approval{" "}
              <span className="wb-mono">{approvedCriterion.approvalRef}</span>
            </p>
          </div>
        )}

        {rows.length === 0 ? (
          <p className="wb-empty">
            <strong>No acceptance criteria yet.</strong> Add them in the
            Acceptance field of the contract; without them nothing can be
            proven.
          </p>
        ) : (
          <table className="wb-ledger-table">
            <thead>
              <tr>
                <th scope="col">Criterion</th>
                <th scope="col">Kind</th>
                <th scope="col">Requirement</th>
                <th scope="col">State</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.criterionId}>
                  <td>{row.description}</td>
                  <td>
                    <span className="wb-chip">{row.kind}</span>
                  </td>
                  <td>{row.required ? "required" : "optional"}</td>
                  <td>
                    <span
                      className={`wb-mark ${row.state}`}
                      aria-label={row.state}
                    >
                      {row.state === "closed" && "✓"}
                      {row.state === "failed" && "✗"}
                      {row.state === "open" && "○"}
                      <span className="wb-mark-text">
                        {row.state === "closed" && "closed"}
                        {row.state === "failed" && "failed"}
                        {row.state === "open" && "open"}
                      </span>
                    </span>
                    {(() => {
                      const outcome = outcomeFor(row.criterionId);
                      if (!outcome) {
                        return row.assertions && row.assertions.length > 0 ? (
                          <span className="wb-muted"> · {row.assertions.length} assertion{row.assertions.length > 1 ? "s" : ""}</span>
                        ) : null;
                      }
                      const assertionCount = outcome.assertions.length + outcome.humanAssertions.length;
                      return (
                        <>
                          <span className="wb-outcome-criterion">
                            {" · "}
                            {outcome.rung ?? "no rung"}
                            {outcome.settled ? " · settled" : outcome.verified ? " · verified, not settled" : ""}
                            {outcome.humanClosed ? " · human-closed" : ""}
                            {outcome.exit ? ` · ${outcome.exit.kind}` : ""}
                          </span>
                          {assertionCount > 0 && (
                            <span className="wb-muted"> · {assertionCount} assertion{assertionCount > 1 ? "s" : ""}</span>
                          )}
                        </>
                      );
                    })()}
                    {row.kind === "human" && onHumanClose && !locked && (
                      <span>
                        {" "}
                        <button type="button" className="wb-btn ghost" onClick={() => onHumanClose(row.criterionId)}>
                          Close by human judgment
                        </button>
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="wb-section">
        <h4>Evidence ledger</h4>

        {groups.length === 0 ? (
          <p className="wb-empty">No evidence recorded yet.</p>
        ) : (
          <div className="wb-ledger-groups">
            {groups.map((group) => (
              <div key={group.group} className="wb-ledger-group">
                <h4>{group.group}</h4>
                <ul className="wb-list">
                  {group.marks.map((mark) => (
                    <li key={mark.entryId}>
                      <span
                        className={`wb-mark ${
                          mark.mark === "✓"
                            ? "pass"
                            : mark.mark === "✗"
                              ? "fail"
                              : "open"
                        }`}
                        aria-label={
                          mark.mark === "✓"
                            ? "pass"
                            : mark.mark === "✗"
                              ? "fail"
                              : "pending"
                        }
                      >
                        {mark.mark}
                      </span>
                      {mark.text}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </section>

      {!locked && (
        <section className="wb-section">
          <fieldset className="wb-ledger-form">
            <legend>Record evidence</legend>

            <div className="wb-field">
              <label htmlFor="evidence-kind">Kind</label>
              <MenuSelect
                id="evidence-kind"
                ariaLabel="Kind"
                value={formKind}
                variant="field"
                placement="down"
                options={EVIDENCE_KINDS.map((kind) => ({ value: kind, label: kind }))}
                onPick={(v) => setFormKind(v)}
              />
              <span className="wb-muted">
                Human acceptance is recorded by the reviewer, not here.
              </span>
            </div>

            <div className="wb-field">
              <label htmlFor="evidence-status">Status</label>
              <MenuSelect
                id="evidence-status"
                ariaLabel="Status"
                value={formStatus}
                variant="field"
                placement="down"
                options={[
                  { value: "pass", label: "Pass" },
                  { value: "fail", label: "Fail" },
                  { value: "pending", label: "Pending" },
                ]}
                onPick={(v) => setFormStatus(v)}
              />
            </div>

            <div className="wb-field">
              <label htmlFor="evidence-criterion">Criterion (optional)</label>
              <MenuSelect
                id="evidence-criterion"
                ariaLabel="Criterion (optional)"
                value={formCriterion}
                variant="field"
                placement="down"
                options={[{ value: "", label: "None" }, ...rows.map((row) => ({ value: row.criterionId, label: row.description }))]}
                onPick={(v) => setFormCriterion(v)}
              />
            </div>

            <div className="wb-field">
              <label htmlFor="evidence-summary">Summary</label>
              <textarea
                id="evidence-summary"
                value={formSummary}
                onChange={(e) => setFormSummary(e.currentTarget.value)}
                placeholder="Describe the evidence"
              />
            </div>

            <div className="wb-btn-row">
              <button
                className="wb-btn ghost"
                onClick={handleRecord}
                disabled={!canRecord}
              >
                Record
              </button>
              {!canRecord && (
                <span className="wb-muted">Enter a summary</span>
              )}
            </div>
          </fieldset>
        </section>
      )}
    </div>
  );
}
