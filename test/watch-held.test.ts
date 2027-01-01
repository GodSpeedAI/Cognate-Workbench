// The check for held release checks: a yes only for what a release always does, and a person for everything else.
import { expect, test } from "bun:test";
import { buildRunReport, evaluateAdoption, leaves, recordedAgreement, strange, told, type Changed, type Held } from "../scripts/watch-held.ts";

const file = (filename: string, patch: string | undefined, status = "modified"): Changed => ({ filename, status, ...(patch === undefined ? {} : { patch }) });
const version = (name: string): Changed => file(name, '@@ -1,3 +1,3 @@\n {\n-  "version": "1.2.3",\n+  "version": "1.3.0",\n }');
const manifest = file(".release-please-manifest.json", '-  ".": "1.2.3"\n+  ".": "1.3.0"');
const held = (over: Partial<Held> = {}): Held => ({ repo: "o/r", number: 7, author: "github-actions[bot]", from: "o/r", branch: "release-please--branches--main", sha: "a1", newest: "a1", files: [file("CHANGELOG.md", "+## 1.3.0\n+* anything"), version("package.json"), manifest], runs: [1, 2], link: "https://example.test/7", ...over });

test("versions and the changelog are familiar", () => {
  expect(strange(held())).toBeNull();
  expect(strange(held({ files: [file("Cargo.lock", '@@\n name = "a"\n-version = "0.9.0"\n+version = "0.10.0"\n@@\n name = "b"\n-version = "0.9.0"\n+version = "0.10.0"'), file(".github/release-please-manifest.json", '-{".":"0.9.0"}\n+{".":"0.10.0"}')] }))).toBeNull();
  expect(told(held()).facts).toMatchObject({ familiar: "yes", request: 7, runs: 2 });
});
test("a dependency's version is not the project's", () => {
  const released = (...files: Changed[]) => strange(held({ files: [manifest, ...files] }));
  expect(released(file("Cargo.toml", '@@\n [package]\n-version = "1.2.3"\n+version = "1.3.0"'), file("crates/a/Cargo.toml", '-b = { path = "../b", version = "1.2.3" }\n+b = { path = "../b", version = "1.3.0" }'))).toBeNull();
  for (const f of [
    file("package.json", '-    "left-pad": "1.3.0",\n+    "left-pad": "9.9.9",'),
    // The same step as the release, on someone else's package.
    file("package.json", '-    "left-pad": "1.2.3",\n+    "left-pad": "1.3.0",'),
    file("package.json", '-{"version":"1.2.3","dependencies":{"left-pad":"1.2.3"}}\n+{"version":"1.3.0","dependencies":{"left-pad":"1.3.0"}}'),
    file("Cargo.toml", '-serde = "1.2.3"\n+serde = "1.3.0"'),
    file("Cargo.toml", '-serde = { version = "1.2.3" }\n+serde = { version = "1.3.0" }'),
    file("pyproject.toml", '-    "requests" = "2.31.0"\n+    "requests" = "2.99.0"'),
    // A `version` key that does not take the released step, as in a dependency's own table.
    file("Cargo.toml", '-version = "1.0.1"\n+version = "1.0.999"'),
  ]) expect(released(f), f.patch).toContain("not the one being released");
  expect(strange(held({ files: [version("package.json")] })), "no manifest says what is released").toContain("not the one being released");
});
test("the table a version sits in says whose it is", () => {
  const released = (...files: Changed[]) => strange(held({ files: [manifest, ...files] }));
  const toml = (table: string, indent = "") => file("Cargo.toml", `@@ -1,3 +1,3 @@\n ${table}\n-${indent}version = "1.2.3"\n+${indent}version = "1.3.0"`);
  for (const t of ["[package]", "[workspace.package]", "[project]", "[tool.poetry]"]) expect(released(toml(t)), t).toBeNull();
  expect(released(toml("[package]", "  "))).toBeNull();
  // The same tables, quoted or spaced. A dot inside quotes is part of one name, not two.
  for (const t of ['["package"]', "['project']", "[workspace . package]", '[tool."poetry"]']) expect(released(toml(t)), t).toBeNull();
  for (const t of ['["workspace.package"]', '["tool.poetry"]', '[dependencies."package"]']) expect(released(toml(t)), t).toContain("not the one being released");
  for (const t of ["[dependencies.serde]", "[workspace.dependencies.serde]", "[target.'cfg(unix)'.dependencies.serde]", "[dev-dependencies.serde]"]) {
    expect(released(toml(t)), t).toContain("not the one being released");
    expect(released(toml(t, "  ")), t).toContain("not the one being released");
  }
  // The table is not in sight, here or in the hunk before: whose version it is cannot be told.
  expect(released(file("Cargo.toml", '@@ -1,2 +1,2 @@\n [package]\n name = "a"\n@@ -20,1 +20,1 @@\n-version = "1.2.3"\n+version = "1.3.0"'))).toContain("not the one being released");
  const locked = (source: string) => file("Cargo.lock", `@@\n [[package]]\n name = "serde"\n-version = "1.2.3"\n+version = "1.3.0"${source}`);
  expect(released(locked('\n \n [[package]]\n name = "x"\n source = "registry+https://a.test/index"'))).toBeNull();
  expect(released(locked('\n source = "registry+https://a.test/index"'))).toContain("not the one being released");
  expect(released(file("uv.lock", '@@\n name = "a"\n-version = "1.2.3"\n+version = "1.3.0"\n source = { editable = "." }'))).toBeNull();
  expect(released(file("uv.lock", '@@\n name = "requests"\n-version = "1.2.3"\n+version = "1.3.0"\n source = { registry = "https://a.test/simple" }'))).toContain("not the one being released");
  expect(released(file("package-lock.json", '@@\n     "node_modules/left-pad": {\n-      "version": "1.2.3",\n+      "version": "1.3.0",'))).toContain("not the one being released");
});
test("a prefixed version is the same step", () => {
  expect(strange(held({ files: [manifest, file("version.txt", "-v1.2.3\n+v1.3.0")] }))).toBeNull();
});
test("a line that gains or loses a version is more than a version", () => {
  for (const patch of ['-    "left-pad": "1.2.3"\n+    "left-pad": "0"', '-    "left-pad": "0"\n+    "left-pad": "1.3.0"'])
    expect(strange(held({ files: [manifest, file("package.json", patch)] })), patch).toContain("more than a version");
});
test("anything else goes to a person, and says why", () => {
  const cases: [string, Partial<Held>][] = [
    ["did not open it", { author: "somebody" }], ["did not open it", { branch: "fix/x" }], ["another copy", { from: "x/r" }], ["no longer the newest", { newest: "b2" }],
    ["could not be read", { files: null }], ["changes nothing", { files: [] }], ["too much", { files: Array.from({ length: 300 }, (_, n) => version(`p${n}/package.json`)) }],
    ["changes .github/workflows/ci.yml", { files: [version("package.json"), file(".github/workflows/ci.yml", '-  version: "1.2.3"\n+  version: "1.3.0"')] }],
    ["changes scripts/build.sh", { files: [file("scripts/build.sh", "-1.0.0\n+1.0.1")] }],
    ["changes package.json", { files: [file("package.json", '+{"version":"1.0.0"}', "added")] }],
    ["too large to be read", { files: [file("Cargo.lock", undefined)] }],
    // A version, and with it a script that would run in the checks.
    ["more than a version", { files: [file("package.json", '-  "version": "1.2.3",\n+  "version": "1.3.0",\n+  "postinstall": "x",')] }],
    ["more than a version", { files: [file("package.json", '-  "test": "a 1.2.3"\n+  "test": "b 1.3.0"')] }],
    // Another package, a wider range or another source under the same name.
    ["more than a version", { files: [file("package.json", '-  "left": "^1.2.3"\n+  "left": "^2.0.0"')] }],
    ["more than a version", { files: [file("package.json", '-  "left": "https://a.test/left-1.2.3.tgz"\n+  "left": "https://a.test/left-9.9.9.tgz"')] }],
    ["more than a version", { files: [file("package.json", '-  "a": "1.2.3"\n+  "a": "1.2.3"')] }],
  ];
  for (const [why, over] of cases) { expect(strange(held(over)), why).toContain(why); expect(told(held(over)).facts.familiar).toBe("no"); }
});
test("nothing is started unless the terms in force leave familiar ones to the check", () => {
  const expiresAt = "2999-01-01T00:00:00Z", watch = (when: string | null) => [{ kind: "event", type: "checks.held", when }];
  expect(leaves({ status: "active", terms: { expiresAt, watches: watch("familiar = no") } })).toBe(true);
  for (const d of [null, undefined, {}, { status: "paused", terms: { expiresAt, watches: watch("familiar = no") } }, { status: "active", terms: { expiresAt: "2020-01-01T00:00:00Z", watches: watch("familiar = no") } }, { status: "active", terms: { watches: watch("familiar = no") } }, { status: "active", terms: { expiresAt, watches: watch("familiar = yes") } }, { status: "active", terms: { expiresAt, watches: watch("familiar != no") } }, { status: "active", terms: { expiresAt, watches: watch(null) } }]) expect(leaves(d as never)).toBe(false);
});
test("evaluateAdoption requires human approval, matching digest, active unexpired duty, and familiar = no watch", () => {
  const expiresAt = "2999-01-01T00:00:00Z";
  const good = {
    mandateId: "m-1",
    status: "active",
    expiresAt,
    approvedBy: "owner",
    approvedAt: "2026-12-28T00:00:00Z",
    approvedDigest: "sha256:abc",
    terms: { watches: [{ kind: "event", source: "github", type: "checks.held", when: "familiar = no" }] },
  };
  expect(evaluateAdoption(good, "sha256:abc")).toEqual({
    adopted: true,
    receipt: {
      mandateId: "m-1",
      approvedBy: "owner",
      approvedAt: "2026-12-28T00:00:00Z",
      approvedDigest: "sha256:abc",
      expiresAt,
    },
  });
  expect(evaluateAdoption({ ...good, approvedBy: null }).adopted).toBe(false);
  expect(evaluateAdoption({ ...good, approvedBy: "agent" }).adopted).toBe(false);
  expect(evaluateAdoption({ ...good, approvedBy: "system" }).adopted).toBe(false);
  expect(evaluateAdoption({ ...good, approvedBy: "agent:bot" }).adopted).toBe(false);
  expect(evaluateAdoption({ ...good, approvedBy: "expert:e1" }).adopted).toBe(false);
  expect(evaluateAdoption(good, "sha256:wrong").adopted).toBe(false);
  expect(evaluateAdoption({ ...good, expiresAt: "2020-01-01T00:00:00Z" }).adopted).toBe(false);
  expect(evaluateAdoption({ ...good, terms: { watches: [{ kind: "event", source: "github", type: "checks.held" }] } }).adopted).toBe(false);
});
test("recordedAgreement separates delegation agreement from conservative escalations and unanswered requests", () => {
  const fam = held({ sha: "f1", newest: "f1" });
  const unfamRs = held({ sha: "u1", newest: "u1", files: [file("domainforge-core/tests/golden.rs", "-a\n+b")] });
  const unfamSh = held({ sha: "u2", newest: "u2", files: [file("scripts/ci.sh", "-a\n+b")] });
  // 1. Unanswered rows (null/undefined) never count toward answered, delegatedAnswered, agreed, or minAnswered.
  const onlyUnanswered = Array.from({ length: 12 }, (_, i) => ({
    held: held({ sha: `x${i}`, newest: `x${i}` }),
    humanDecision: i % 2 === 0 ? null : undefined,
  }));
  expect(recordedAgreement(onlyUnanswered, 10)).toEqual({
    answered: 0,
    unanswered: 12,
    delegatedAnswered: 0,
    agreed: 0,
    disagreed: 0,
    escalated: 0,
    sufficient: false,
  });
  // 2. 10 familiar approvals + 1 unfamiliar approval (conservative escalation) + 1 unfamiliar decline + 3 unanswered.
  const ok = [
    ...Array.from({ length: 9 }, (_, i) => ({ held: held({ sha: `a${i}`, newest: `a${i}` }), humanDecision: "approve" as const })),
    { held: fam, humanDecision: "approve" as const },
    { held: unfamRs, humanDecision: "approve" as const },
    { held: unfamSh, humanDecision: "decline" as const },
    ...onlyUnanswered.slice(0, 3),
  ];
  expect(recordedAgreement(ok, 10)).toEqual({
    answered: 12,
    unanswered: 3,
    delegatedAnswered: 10,
    agreed: 10,
    disagreed: 0,
    escalated: 2,
    sufficient: true,
  });
  // 3. Conservative escalations cannot satisfy minAnswered.
  const tooFewDelegated = [
    ...Array.from({ length: 9 }, (_, i) => ({ held: held({ sha: `b${i}`, newest: `b${i}` }), humanDecision: "approve" as const })),
    { held: unfamRs, humanDecision: "approve" as const },
    { held: unfamSh, humanDecision: "decline" as const },
    { held: unfamSh, humanDecision: "approve" as const },
  ];
  expect(recordedAgreement(tooFewDelegated, 10)).toEqual({
    answered: 12,
    unanswered: 0,
    delegatedAnswered: 9,
    agreed: 9,
    disagreed: 0,
    escalated: 3,
    sufficient: false,
  });
  // 4. A single familiar decline (false auto-start) fails sufficiency.
  expect(recordedAgreement([...ok, { held: held({ sha: "f2", newest: "f2" }), humanDecision: "decline" as const }], 10)).toEqual({
    answered: 13,
    unanswered: 3,
    delegatedAnswered: 11,
    agreed: 10,
    disagreed: 1,
    escalated: 2,
    sufficient: false,
  });
});
test("buildRunReport records revision, adoption receipt, burden counts, settlement outcomes, and rollback", () => {
  const report = buildRunReport({
    workbenchRevision: "c346eb7",
    recordedAt: "2026-12-28T20:00:00Z",
    mode: "rolled_back",
    adoptionReceipt: { mandateId: "m-1", approvedBy: "owner", approvedAt: "2026-12-28T19:00:00Z", approvedDigest: "sha256:abc", expiresAt: "2999-01-01T00:00:00Z" },
    burden: { heldEvents: 4, questionsAsked: 3, familiarAutoStarted: 1, unfamiliarAsked: 1 },
    matters: [
      { id: "one", outcome: "settled", settledBy: "operator" },
      { id: "two", outcome: "auto_started", settledBy: "watch-held" },
      { id: "three", outcome: "settled", settledBy: "operator" },
      { id: "four", outcome: "unsettled", settledBy: null },
    ],
    rollback: { withdrawnAt: "2026-12-28T19:30:00Z", previousDigest: "sha256:abc", freshEventAskedAgain: true, autoStartsAfterWithdrawal: 0 },
  });
  expect(report.workbenchRevision).toBe("c346eb7");
  expect(report.mode).toBe("rolled_back");
  expect(report.adoptionReceipt?.approvedBy).toBe("owner");
  expect(report.burden).toEqual({ heldEvents: 4, questionsAsked: 3, familiarAutoStarted: 1, unfamiliarAsked: 1 });
  expect(report.settlement.settledCount).toBe(2);
  expect(report.settlement.unsettledCount).toBe(1);
  expect(report.settlement.settledBy).toEqual(["operator"]);
  expect(report.rollback).toEqual({ withdrawnAt: "2026-12-28T19:30:00Z", previousDigest: "sha256:abc", freshEventAskedAgain: true, autoStartsAfterWithdrawal: 0 });
});
