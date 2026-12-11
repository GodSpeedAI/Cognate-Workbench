// #221 Lane C: the operator act that pins a criterion's scoring instrument. Approving goes
// through the same operator-only `task.criterion.approve` capability the service tests call —
// the server validates the instrument argv shape and refuses while the task runs; this form
// only collects the pin (criterion, instrument identity/revision/executable/controlled inputs,
// material under test, requirement source) and surfaces the capability's own refusal text via
// the cockpit notice. Controlled inputs are one argv entry per line (an entry may contain
// spaces; it still travels as a single argv element).
import { useState } from "react";
import type { ApprovedCriterionView } from "../../workbench/criterion.ts";
import type { AcceptanceCriterion } from "../../workbench/types.ts";
import { MenuSelect } from "../shell/MenuSelect.tsx";

export interface CriterionApprovalFormProps {
  readonly taskId: string;
  readonly criteria: readonly AcceptanceCriterion[];
  readonly approvedCriterion?: ApprovedCriterionView;
  /** Task is RUNNING (the server refuses approval then) — the form disables itself. */
  readonly locked: boolean;
  readonly act: {
    call<T = unknown>(capability: string, input: unknown, ok?: string): Promise<T | undefined>;
  };
}

export function CriterionApprovalForm({ taskId, criteria, approvedCriterion, locked, act }: CriterionApprovalFormProps) {
  const firstRequired = criteria.find((c) => c.required) ?? criteria[0];
  const [criterionIdPick, setCriterionId] = useState("");
  // The form mounts before any criterion exists (null render), so the pick starts empty and the
  // first required criterion becomes the effective selection once criteria arrive. A stored pick
  // is honored only while that criterion still exists (acceptance edits can remove it).
  const criterionId = (criterionIdPick && criteria.some((c) => c.id === criterionIdPick) ? criterionIdPick : firstRequired?.id) || "";
  const [identity, setIdentity] = useState("");
  const [revision, setRevision] = useState("rev-1");
  const [executable, setExecutable] = useState("");
  const [inputsText, setInputsText] = useState("");
  const [materialIdentity, setMaterialIdentity] = useState("");
  const [materialRevision, setMaterialRevision] = useState("");
  const [requirementSource, setRequirementSource] = useState("");
  const [pending, setPending] = useState(false);

  const controlledInputs = inputsText.split("\n").map((line) => line.replace(/\r$/, "")).filter((line) => line !== "");
  const canApprove = !locked
    && !pending
    && criterionId.trim() !== ""
    && identity.trim() !== ""
    && executable.trim() !== ""
    && materialIdentity.trim() !== ""
    && materialRevision.trim() !== ""
    && requirementSource.trim() !== "";
  // No controlled-inputs requirement: the server accepts an empty argv tail (e.g. `./verify`
  // with no arguments) and validates each supplied entry.

  if (criteria.length === 0) return null;

  return (
    <form
      className="wb-section wb-criterion-approval"
      aria-label="Approve criterion"
      onSubmit={(e) => {
        e.preventDefault();
        if (!canApprove) return;
        setPending(true);
        void act.call("task.criterion.approve", {
          taskId,
          criterionId,
          requirementSource: requirementSource.trim(),
          instrument: {
            identity: identity.trim(),
            revision: revision.trim() || "rev-1",
            executable: executable.trim(),
            controlledInputs,
            materialUnderTest: { identity: materialIdentity.trim(), revision: materialRevision.trim() },
          },
        }, "Criterion approved.").finally(() => setPending(false));
      }}
    >
      <div className="wb-section-head">
        <h3>Approve criterion</h3>
        <span className="wb-hint">Pin the scoring instrument for this revision. The operator act is recorded; later changes need a new approval.</span>
      </div>
      {approvedCriterion && (
        <p className="wb-muted" aria-label="Currently approved criterion">
          Approved: {approvedCriterion.criterionId}@{approvedCriterion.criterionRevision} by {approvedCriterion.approver}
        </p>
      )}
      <div className="wb-field">
        <label htmlFor="wb-approve-criterion">Criterion</label>
        <MenuSelect
          id="wb-approve-criterion"
          ariaLabel="Criterion"
          value={criterionId}
          options={criteria.map((c) => ({ value: c.id, label: `${c.id} — ${c.description}` }))}
          onPick={setCriterionId}
          disabled={locked}
          variant="field"
          placement="down"
        />
      </div>
      <div className="wb-field">
        <label htmlFor="wb-approve-instrument-identity">Instrument identity</label>
        <input id="wb-approve-instrument-identity" value={identity} onChange={(e) => setIdentity(e.currentTarget.value)} disabled={locked} placeholder="instrument:config-migrate-check" />
      </div>
      <div className="wb-field">
        <label htmlFor="wb-approve-instrument-revision">Instrument revision</label>
        <input id="wb-approve-instrument-revision" value={revision} onChange={(e) => setRevision(e.currentTarget.value)} disabled={locked} />
      </div>
      <div className="wb-field">
        <label htmlFor="wb-approve-executable">Instrument executable</label>
        <input id="wb-approve-executable" value={executable} onChange={(e) => setExecutable(e.currentTarget.value)} disabled={locked} placeholder="python3" />
      </div>
      <div className="wb-field">
        <label htmlFor="wb-approve-controlled-inputs">Controlled inputs (one per line)</label>
        <textarea id="wb-approve-controlled-inputs" value={inputsText} onChange={(e) => setInputsText(e.currentTarget.value)} disabled={locked} rows={3} />
      </div>
      <div className="wb-field">
        <label htmlFor="wb-approve-material-identity">Material identity</label>
        <input id="wb-approve-material-identity" value={materialIdentity} onChange={(e) => setMaterialIdentity(e.currentTarget.value)} disabled={locked} placeholder="material:config.json" />
      </div>
      <div className="wb-field">
        <label htmlFor="wb-approve-material-revision">Material revision</label>
        <input id="wb-approve-material-revision" value={materialRevision} onChange={(e) => setMaterialRevision(e.currentTarget.value)} disabled={locked} placeholder="rev-2-edited" />
      </div>
      <div className="wb-field">
        <label htmlFor="wb-approve-requirement-source">Requirement source</label>
        <input id="wb-approve-requirement-source" value={requirementSource} onChange={(e) => setRequirementSource(e.currentTarget.value)} disabled={locked} placeholder="issue:221" />
      </div>
      <div className="wb-btn-row">
        <button type="submit" className="wb-btn primary" disabled={!canApprove} aria-busy={pending}>
          {pending ? "Approving…" : "Approve criterion"}
        </button>
        {locked && <span className="wb-muted">A criterion cannot be approved while the task is running.</span>}
      </div>
    </form>
  );
}
