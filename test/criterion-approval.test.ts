// The operator approves how a Task is judged (#211). Intent and proposed criteria stay editable
// drafts; the operator adopts the first effective criterion and pins its scoring instrument, and
// every later revision needs approval again. An agent may draft a criterion or instrument but
// cannot approve one, and an agent-written pass is an assertion, never a closure.
//
// The approved snapshot's digest is computed from the authenticated record source with the
// contract's shared encoding (`jcs-nfc-v1`), so a run can pin exactly the revision it was judged
// under and a later edit cannot stand in for an earlier acceptance.
import { describe, expect, test } from "bun:test";
import {
  approvedCriterionDigest,
  approvingCriterionFor,
  adoptCriterion,
  proposeCriterion,
  toApprovedCriterionView,
  APPROVED_CRITERION_VERSION,
  type CriterionDeclaration,
  type CriterionInstrument,
  type RecordRef,
} from "../src/workbench/criterion.ts";
import { canonicalizeJcsNfc, jcsNfcSha256, CGE_DIGEST_ALGORITHM, JCS_NFC_ENCODING } from "../src/cognitive/canonical.ts";

const OPERATOR = { id: "principal:operator-alice", kind: "user" };
const AGENT = { id: "wb-agent:coding", kind: "agent", runId: "run-1" };

const TASK: RecordRef = { owner: "cognate-workbench", kind: "task", identity: "task:config-migrate", revision: "rev-1" };
const CONTRACT_REVISION = "rev-2";
const criterionRef = (revision: string): RecordRef => ({ owner: "cognate-workbench", kind: "criterion", identity: "crit:config-parses", revision });

const DECLARATION: CriterionDeclaration = {
  kind: "test",
  expectedProperty: "config.json parses and schemaVersion === 2 with name preserved",
  units: "boolean",
  requiredStatus: "required",
  measurementInputs: ["config.json"],
  effectiveInvocation: "bun test test/config-parse.test.ts",
  containmentScope: "linux-bubblewrap:workspace-only",
  unobservedLimits: ["network egress"],
};

const INSTRUMENT: CriterionInstrument = {
  identity: "instrument:json-check",
  revision: "rev-1",
  executable: "bun@1.4.0 test test/config-parse.test.ts",
  controlledInputs: ["test/config-parse.test.ts", "node_modules (frozen outside the editable material)"],
  materialUnderTest: { identity: "material:config.json", revision: "rev-1" },
};

const adoptInput = (revision = "rev-1", instrument: CriterionInstrument = INSTRUMENT) => ({
  task: TASK,
  contractRevision: CONTRACT_REVISION,
  criterion: criterionRef(revision),
  declaration: DECLARATION,
  instrument,
  approvalRef: `approval:op-${revision}`,
  requirementSource: "issue:GodSpeedAI/Cognate-Workbench#211",
});

describe("approved criterion adoption", () => {
  test("adopting the first criterion records an approved snapshot with its approver, approval, task + contract revision, criterion identity and digest, and requirement source", () => {
    const approved = adoptCriterion(adoptInput(), OPERATOR);
    expect(approved.snapshot.version).toBe(APPROVED_CRITERION_VERSION);
    expect(approved.snapshot.approvingPrincipal).toBe(OPERATOR.id);
    expect(approved.snapshot.approvalRef).toBe("approval:op-rev-1");
    expect(approved.snapshot.task).toEqual(TASK);
    expect(approved.snapshot.contractRevision).toBe(CONTRACT_REVISION);
    expect(approved.snapshot.criterion.identity).toBe("crit:config-parses");
    expect(approved.snapshot.requirementSource).toBe("issue:GodSpeedAI/Cognate-Workbench#211");

    // The digest is computed from the authenticated record source with the contract's encoding.
    expect(approved.digest.algorithm).toBe(CGE_DIGEST_ALGORITHM);
    expect(approved.digest.encoding).toBe(JCS_NFC_ENCODING);
    expect(approved.digest.source).toEqual({ owner: "cognate-workbench", kind: "approved_criterion_snapshot", identity: "crit:config-parses", revision: "rev-1" });
    // Recomputing independently reproduces exactly the recorded digest.
    expect(jcsNfcSha256(approved.snapshot)).toBe(approved.digest.sha256);
    expect(approvedCriterionDigest(approved.snapshot).sha256).toBe(approved.digest.sha256);
  });

  test("a changed declaration changes the digest; an empty criterion identity is refused", () => {
    const base = adoptCriterion(adoptInput(), OPERATOR);
    const changed = adoptCriterion({ ...adoptInput(), declaration: { ...DECLARATION, units: "string" } }, OPERATOR);
    expect(changed.digest.sha256).not.toBe(base.digest.sha256);

    const empty = { ...adoptInput(), criterion: { ...criterionRef("rev-1"), identity: "" } };
    expect(() => adopted(empty)).toThrow(/authenticated record source/);
  });

  test("an agent may draft a criterion and instrument but cannot adopt one", () => {
    const proposal = proposeCriterion(adoptInput(), AGENT);
    expect(proposal.status).toBe("proposed");
    expect(proposal.proposedBy).toBe(AGENT.id);
    expect(() => adoptCriterion(adoptInput(), AGENT)).toThrow(/direct operator/);
    expect(() => adoptCriterion(adoptInput(), { id: "operator", kind: "user", runId: "run-2" })).toThrow(/direct operator/);
  });

  test("a later criterion or instrument revision is unusable until approved, and the earlier approval stays readable", () => {
    const first = adoptCriterion(adoptInput("rev-1"), OPERATOR);
    const approvals = [first];

    // A run that used rev-1 still resolves its approval.
    expect(
      approvingCriterionFor(approvals, { criterionId: "crit:config-parses", criterionRevision: "rev-1", criterionDigest: first.digest.sha256, instrumentDigest: jcsNfcSha256(INSTRUMENT) }),
    ).toBe(first);

    // A later criterion revision has no approval yet: unusable for settlement.
    const later = adoptInput("rev-2", { ...INSTRUMENT, revision: "rev-2" });
    expect(
      approvingCriterionFor(approvals, { criterionId: "crit:config-parses", criterionRevision: "rev-2", criterionDigest: jcsNfcSha256(later), instrumentDigest: jcsNfcSha256(later.instrument) }),
    ).toBeUndefined();

    // An instrument-only change under the same criterion revision also fails to match.
    expect(
      approvingCriterionFor(approvals, { criterionId: "crit:config-parses", criterionRevision: "rev-1", criterionDigest: first.digest.sha256, instrumentDigest: jcsNfcSha256({ ...INSTRUMENT, executable: "tampered" }) }),
    ).toBeUndefined();

    // Re-approving the revision makes it usable; the earlier approval is still on record.
    const second = adoptCriterion(later, OPERATOR);
    expect(approvingCriterionFor([first, second], { criterionId: "crit:config-parses", criterionRevision: "rev-2", criterionDigest: second.digest.sha256, instrumentDigest: jcsNfcSha256(later.instrument) })).toBe(second);
    expect(approvals).toContain(first);
  });

  test("the surfaced view carries the approved criterion, its digest and its approver", () => {
    const view = toApprovedCriterionView(adoptCriterion(adoptInput(), OPERATOR));
    expect(view).toMatchObject({
      criterionId: "crit:config-parses",
      criterionRevision: "rev-1",
      instrumentId: "instrument:json-check",
      algorithm: CGE_DIGEST_ALGORITHM,
      encoding: JCS_NFC_ENCODING,
      approver: OPERATOR.id,
      approvalRef: "approval:op-rev-1",
      requirementSource: "issue:GodSpeedAI/Cognate-Workbench#211",
      requirementKind: "test",
      requiredStatus: "required",
    });
    expect(view.digest).toHaveLength(64);
  });
});

function adopted(input: Parameters<typeof adoptCriterion>[0]) {
  return adoptCriterion(input, OPERATOR);
}
