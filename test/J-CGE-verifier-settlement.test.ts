// J-CGE-verifier-settlement (#215): run the APPROVED verifier contained and reconcile SEA-Forge's
// criterion decision with the per-operation receipts.
//
// Dual mode, labelled separately:
//   - FIXTURE (always runs): a fake SEA-Forge socket (settlement_packet + a criterion decision
//     computed from the presented chain the way SEA-Forge's evaluator reads it), a stub SXR CLI
//     (env-style binary capturing the observed-ingest candidate envelope), a stub RealityTrace CLI
//     (the corroborated packet's verify lifecycle, #221), and a fake contained registry provider
//     returning a showing. Fixture-grade: proves the Workbench seams (selection, contained launch
//     shape, signed candidate, packet corroboration, presentation, idempotent retry, card
//     rendering), NOT real SEA/SXR agreement — the live test below is the real-stack claim.
//   - LIVE (gated): `liveSettlementTest` style (SEA_FORGE_SERVER_BIN / REALITYTRACE_BIN + the
//     bwrap gate). NOT_RUN (skipped) when the binaries/attestation are absent; fails instead of
//     skipping under COGNATE_REQUIRE_SEA_STACK=1. Its cell configures RealityTrace corroboration
//     on SEA-Forge (startLiveCell) and, since #221 S0, provisions a per-cell WP-33 host signer +
//     trusted emitters (startLiveCell `provisionSigner`), so the observation qualifies live and
//     the live assertions require SEA-Forge's accepted criterion decision. This is the #221 S0
//     probe (SEA main pin in scripts/setup-sea-stack.sh, RealityTrace 0.6.0): it currently fails
//     at criterion-bound run.start admission — see the BLOCKER note above the live test.
import { chmod, mkdtemp, readFile, rm, writeFile, symlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "bun:test";
import { createSettlementOrchestrator, SETTLEMENT_RECORDED, SETTLEMENT_EVIDENCE } from "../src/settlement/orchestrator.ts";
import { adoptCriterion, readApprovedCriterionView, toApprovedCriterionView, validateInstrumentArgv, type CriterionInstrument } from "../src/workbench/criterion.ts";
import {
  canonicalSxrJson,
  ed25519PublicKeyBase64,
  signEd25519Seed,
  signerFromSeed,
  stripEmitter,
  type ObservationSigner,
} from "../src/settlement/sxrSigning.ts";
import { buildCriterionObservationCandidate, predictedObservationId, SxrIngestCli, sxrIngestFromEnv } from "../src/settlement/sxrIngest.ts";
import { numericAttemptFor } from "../src/settlement/criterionChain.ts";
import { liveSettlementTest, until, gitWorkspace } from "./liveSettlement.ts";
import { writeJourneyManifest } from "./support/cge221Manifest.ts";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { bootAimock } from "./helpers.ts";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { randomUUID } from "node:crypto";

const WORLD = `world:workbench@sha256:${"a".repeat(64)}`;
const INSTRUMENT: CriterionInstrument = {
  identity: "instrument:json-check",
  revision: "rev-1",
  executable: "bun",
  controlledInputs: ["test", "test/config-parse.test.ts"],
  materialUnderTest: { identity: "material:config.json", revision: "rev-1" },
};

// Independent instrument digest: sha256 over the canonical bytes of the pinned instrument
// record {identity, revision} (the #214 binding convention), computed from a literal here.
const INSTRUMENT_DIGEST_HEX = createHash("sha256").update('{"identity":"instrument:json-check","revision":"rev-1"}').digest("hex");

function approveView(taskId: string, material = INSTRUMENT.materialUnderTest.identity) {
  const approved = adoptCriterion(
    {
      task: { owner: "cognate-workbench", kind: "task", identity: `task:${taskId}`, revision: "rev-1" },
      contractRevision: "rev-2",
      criterion: { owner: "cognate-workbench", kind: "criterion", identity: "crit:ac-1", revision: "rev-1" },
      declaration: {
        kind: "test", expectedProperty: "config parses", units: "boolean", requiredStatus: "required",
        measurementInputs: ["config.json"], effectiveInvocation: "bun test", containmentScope: "linux-bubblewrap", unobservedLimits: [],
      },
      instrument: { ...INSTRUMENT, materialUnderTest: { identity: material, revision: "rev-1" } },
      approvalRef: "approval:test-215",
      requirementSource: "issue:test#215",
    },
    { id: "operator", kind: "user" },
  );
  return { approved, view: toApprovedCriterionView(approved) };
}

// ---------------------------------------------------------------------------------------------
// Signer golden vectors: literals are the sxr WP-33 golden vectors (sxr-observed/tests/wp33.rs
// at origin/main), computed independently in Rust (RFC 8032 deterministic Ed25519 over the
// canonical bytes). The TS signer must match them byte-for-byte.
// ---------------------------------------------------------------------------------------------
const GOLDEN_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const GOLDEN_EVENT = {
  world_ref: "world:sop@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  semantic_ref: "sop::Step",
  declaration_key: "concept:6ba7b810-9dad-51d1-80b4-00c04fd430c8",
  actor: { principal: "p1", role: "clerk" },
  operation: "approve",
  resource: "invoice-1",
  context: { case_id: "case1", plan_item_id: "step1", episode_ref: "episode:case1:step1:1@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
  correlation: { case_id: "case1" },
  authority: { decision_id: "not_required" },
  outcome: { status: "succeeded" },
  source: { system: "sea-forge", record_id: "r1", sequence: 1, recorded_at: "2026-11-14T10:00:00Z" },
  executor_provenance: "program",
  kind: "evaluated",
  expectation_refs: ["question:q1"],
};
const GOLDEN_REFS = {
  attempt: "attempt:op-2", criterion: "crit:config-parses", expectation: "question:q1",
  instrument: "instrument:json-check", invocation: "inv:op-2", run: "run:42", showing: "showing:op-2",
};
const GOLDEN_EVENT_CANONICAL = "{\"actor\":{\"principal\":\"p1\",\"role\":\"clerk\"},\"authority\":{\"decision_id\":\"not_required\"},\"context\":{\"case_id\":\"case1\",\"episode_ref\":\"episode:case1:step1:1@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"plan_item_id\":\"step1\"},\"correlation\":{\"case_id\":\"case1\"},\"declaration_key\":\"concept:6ba7b810-9dad-51d1-80b4-00c04fd430c8\",\"executor_provenance\":\"program\",\"expectation_refs\":[\"question:q1\"],\"kind\":\"evaluated\",\"operation\":\"approve\",\"outcome\":{\"status\":\"succeeded\"},\"resource\":\"invoice-1\",\"semantic_ref\":\"sop::Step\",\"source\":{\"record_id\":\"r1\",\"recorded_at\":\"2026-11-14T10:00:00Z\",\"sequence\":1,\"system\":\"sea-forge\"},\"world_ref\":\"world:sop@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"}";
const GOLDEN_EVENT_SIG_B64 = "+Q3VkJWpKXlakkXCPd+BguHKtPgniyzdQy9Iy4c/B1Eb9FZ1mGkP/2KblN029GjnSEu2dGy0CqASlHTVkKlQBQ==";
const GOLDEN_BINDING_CANONICAL = "{\"event\":{\"actor\":{\"principal\":\"p1\",\"role\":\"clerk\"},\"authority\":{\"decision_id\":\"not_required\"},\"context\":{\"case_id\":\"case1\",\"episode_ref\":\"episode:case1:step1:1@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"plan_item_id\":\"step1\"},\"correlation\":{\"case_id\":\"case1\"},\"declaration_key\":\"concept:6ba7b810-9dad-51d1-80b4-00c04fd430c8\",\"executor_provenance\":\"program\",\"expectation_refs\":[\"question:q1\"],\"kind\":\"evaluated\",\"operation\":\"approve\",\"outcome\":{\"status\":\"succeeded\"},\"resource\":\"invoice-1\",\"semantic_ref\":\"sop::Step\",\"source\":{\"record_id\":\"r1\",\"recorded_at\":\"2026-11-14T10:00:00Z\",\"sequence\":1,\"system\":\"sea-forge\"},\"world_ref\":\"world:sop@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"},\"references\":{\"attempt\":\"attempt:op-2\",\"criterion\":\"crit:config-parses\",\"expectation\":\"question:q1\",\"instrument\":\"instrument:json-check\",\"invocation\":\"inv:op-2\",\"run\":\"run:42\",\"showing\":\"showing:op-2\"},\"scope\":\"sxr.observation_references_binding.v1\"}";
const GOLDEN_BINDING_SIG_B64 = "Yy5OQpucWnQviCBr6s3HOcYD6umyz3hSppVpZCRgxO5X4J1byISfZcGxVLcvW9JAwQWxuTjOsSeWgaRq56zLDw==";
const GOLDEN_PUBLIC_KEY_B64 = "ebVWLo/mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ=";

describe("#215 signer matches the sxr WP-33 golden vectors byte-exactly", () => {
  test("canonical event bytes, event signature, binding payload/signature and public key", () => {
    expect(canonicalSxrJson(stripEmitter({ ...GOLDEN_EVENT, emitter: { signature: { key_id: "x", alg: "ed25519", sig: "y" } } }))).toBe(GOLDEN_EVENT_CANONICAL);
    expect(Buffer.from(signEd25519Seed(GOLDEN_SEED, GOLDEN_EVENT_CANONICAL)).toString("base64")).toBe(GOLDEN_EVENT_SIG_B64);
    const payload = { event: GOLDEN_EVENT, references: GOLDEN_REFS, scope: "sxr.observation_references_binding.v1" };
    expect(canonicalSxrJson(payload)).toBe(GOLDEN_BINDING_CANONICAL);
    expect(Buffer.from(signEd25519Seed(GOLDEN_SEED, GOLDEN_BINDING_CANONICAL)).toString("base64")).toBe(GOLDEN_BINDING_SIG_B64);
    expect(ed25519PublicKeyBase64(GOLDEN_SEED)).toBe(GOLDEN_PUBLIC_KEY_B64);
  });

  test("predicted observation id is the sxr-cli minting (interaction: + sha256(occurrence)[0..24])", () => {
    const occurrence = "cognate-workbench:criterion-verifier:attempt-run-1";
    const expected = `interaction:${createHash("sha256").update(occurrence).digest("hex").slice(0, 24)}`;
    expect(predictedObservationId("cognate-workbench", "criterion-verifier:attempt-run-1")).toBe(expected);
  });

  test("attempt numeric mapping is deterministic, bounded and attempt-scoped", () => {
    const a = numericAttemptFor("attempt-run-1");
    expect(a).toBe(numericAttemptFor("attempt-run-1"));
    expect(Number.isInteger(a)).toBe(true);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(2_147_483_648);
    expect(a).not.toBe(numericAttemptFor("attempt-run-2"));
  });

  test("sxr ingest settings come from the environment, falling back to RealityTrace homes", () => {
    const fallback = { bin: "/rt/bin", dataHome: "/rt/data", stateHome: "/rt/state" };
    expect(sxrIngestFromEnv({}, fallback)).toEqual(fallback);
    expect(sxrIngestFromEnv({ COGNATE_SXR_BIN: "/sxr/bin", COGNATE_SXR_DATA_HOME: "/s/data" }, fallback)).toEqual({
      bin: "/sxr/bin", dataHome: "/s/data", stateHome: "/rt/state",
    });
  });
});

describe("#215 instrument argv semantics (executable is argv[0], controlledInputs are the tail)", () => {
  test("a conforming instrument becomes [executable, ...controlledInputs]", () => {
    expect(validateInstrumentArgv(INSTRUMENT)).toEqual(["bun", "test", "test/config-parse.test.ts"]);
    expect(validateInstrumentArgv({ ...INSTRUMENT, executable: "./scripts/verify.sh", controlledInputs: [] })).toEqual(["./scripts/verify.sh"]);
  });

  test("unusable shapes fail closed", () => {
    for (const bad of [
      { ...INSTRUMENT, executable: "bun test" },
      { ...INSTRUMENT, executable: "" },
      { ...INSTRUMENT, executable: " bun" },
      { ...INSTRUMENT, executable: "/usr/bin/bun" },
      { ...INSTRUMENT, executable: "../escape" },
      { ...INSTRUMENT, executable: "bun\0x" },
      { ...INSTRUMENT, controlledInputs: [""] },
      { ...INSTRUMENT, controlledInputs: "test" },
      { ...INSTRUMENT, materialUnderTest: { identity: "", revision: "rev-1" } },
      { ...INSTRUMENT, materialUnderTest: undefined },
    ] as unknown[]) {
      expect(() => validateInstrumentArgv(bad as CriterionInstrument)).toThrow(/instrument/);
    }
  });

  test("the approval view carries executable/controlledInputs/materialUnderTest, and legacy rows read empty (unusable, not forged)", () => {
    const { view } = approveView("t-215");
    expect(view.executable).toBe("bun");
    expect(view.controlledInputs).toEqual(["test", "test/config-parse.test.ts"]);
    expect(view.materialUnderTest).toEqual({ identity: "material:config.json", revision: "rev-1" });
    const round = readApprovedCriterionView({ ...view });
    expect(round?.executable).toBe("bun");
    expect(round?.materialUnderTest).toEqual({ identity: "material:config.json", revision: "rev-1" });
    const legacy = readApprovedCriterionView({ criterionId: "crit:old", digest: "a".repeat(64) });
    expect(legacy?.executable).toBe("");
    expect(legacy?.controlledInputs).toEqual([]);
    expect(() => validateInstrumentArgv(legacy!)).toThrow(/instrument/);
  });
});

describe("#215 SxrIngestCli command deadline (a hanging CLI cannot hold the settlement queue)", () => {
  test("repo list and ingest reject within the deadline against a hanging stub", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cge215-hang-"));
    try {
      const hangBin = join(dir, "hang-stub");
      await writeFile(hangBin, "#!/usr/bin/env bun\nawait Bun.sleep(60000);\n");
      await chmod(hangBin, 0o755);
      const cli = new SxrIngestCli({ bin: hangBin, dataHome: dir, stateHome: dir, timeoutMs: 250 });
      const t0 = Date.now();
      await expect(cli.resolveRepo(dir)).rejects.toThrow(/timed out/);
      expect(Date.now() - t0).toBeLessThan(10_000);
      const t1 = Date.now();
      const outcome = await cli.ingest("repo-test", "{}", "interaction:predicted");
      expect(Date.now() - t1).toBeLessThan(10_000);
      expect(outcome.status).toBe("failed");
      expect(outcome.qualified).toBe(false);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 30_000);

  test("evidence anchor is deadline-bounded too: recordMeasurement fails closed and never reaches ingest", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cge215-anchor-hang-"));
    try {
      const logPath = join(dir, "calls.log");
      const hangBin = join(dir, "hang-stub");
      await writeFile(hangBin, [
        "#!/usr/bin/env bun",
        "import { appendFileSync } from \"node:fs\";",
        "appendFileSync(" + JSON.stringify(logPath) + ", process.argv.slice(2).join(\" \") + \"\\n\");",
        "await Bun.sleep(60000);",
        "",
      ].join("\n"));
      await chmod(hangBin, 0o755);
      const cli = new SxrIngestCli({ bin: hangBin, dataHome: dir, stateHome: dir, timeoutMs: 250 });
      const candidate = buildCriterionObservationCandidate({
        worldRef: WORLD, decisionId: "decision-1", runId: "run-215-1", taskIdentity: "task:t-215",
        binding: {
          criterion: { identity: "crit:ac-1" }, criterion_digest: { sha256: "a".repeat(64) },
          invocation_id: "run-215-1", attempt_id: "attempt-run-215-1", approval_ref: "approval:test-215",
        },
        instrumentIdentity: "instrument:json-check", exitCode: 0, timedOut: false,
        recordedAt: "2026-12-10T00:00:00Z",
      }, undefined);
      const t0 = Date.now();
      const outcome = await cli.recordMeasurement("repo-test", candidate);
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(outcome.status).toBe("failed");
      expect(outcome.qualified).toBe(false);
      expect(outcome.limitations).toContain("anchor_timeout");
      expect(outcome.anchor).toMatchObject({ status: "failed", evidenceId: candidate.recordId });
      const calls = (await readFile(logPath, "utf8")).trim().split("\n").filter(Boolean);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain("evidence anchor");
      expect(calls[0]).not.toContain("ingest");
      expect(calls[0]).toContain(candidate.recordId);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// Fixture rig: fake SEA socket + stub SXR CLI + fake contained provider.
// ---------------------------------------------------------------------------------------------
interface RigOpts {
  /** Changes the workspace before the run starts. */
  readonly prepare?: (ws: string) => Promise<void>;
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly showing?: "eligible" | "ineligible" | "absent";
  readonly sxrQualified?: boolean;
  readonly signed?: boolean;
  readonly withBinding?: boolean;
  readonly seedLegacyEvidence?: boolean;
  /** World kind the fake provider registers as (thread: only linux-bubblewrap may measure). */
  readonly providerKind?: string;
  /** Operation whose settlement-record batch fails to persist (thread: immediate persist). */
  readonly recordThrowsFor?: string;
  /** Hang every stub SXR CLI command (thread: command deadline). */
  readonly hangSxr?: boolean;
  readonly sxrTimeoutMs?: number;
  /** Stub `evidence anchor` behaviour: ok (mint/replay), conflict (exit 3), fail (exit 2), null (exit 0 + `null`), unavailable (old binary: unrecognized subcommand, exit 2). */
  readonly anchorMode?: "ok" | "conflict" | "fail" | "null" | "unavailable";
  /** Simulate a crash after ingest accepts: the FINAL evidence record throws once (the pending pre-ingest record is already persisted). */
  readonly crashAfterIngest?: boolean;
  /** Seed a persisted pending measurement whose fingerprint does not match its facts (divergent evidence). */
  readonly seedDivergentPendingEvidence?: boolean;
  /** Seed a pending measurement in the pre-#142 candidate format (old synthetic label, no candidateLine). */
  readonly seedLegacyPendingEvidence?: boolean;
  /** The real case anchor frozen on run.started (SEA-Forge#142 R5), as Cognate records it. */
  readonly caseContext?: { readonly caseId: string; readonly planItemId: string; readonly episodeRef: string; readonly assignmentId: string };
  /** The trace-id frozen on run.started from the start's traceparent (SEA-Forge#142 S2). */
  readonly traceId?: string;
  /** SEA-Forge#293: the pinned material identity, and what happens in the workspace while the verifier runs. */
  readonly material?: string;
  readonly duringExec?: (wsRoot: string) => Promise<void>;
}

async function setupRig(opts: RigOpts = {}) {
  const dir = await mkdtemp(join(tmpdir(), "cge215-"));
  const wsRoot = join(dir, "ws");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(wsRoot, { recursive: true });
  await writeFile(join(wsRoot, "config.json"), "{}\n");
  await opts.prepare?.(wsRoot);
  const runId = "run-215-1";
  const workspaceId = "ws-215";
  const taskId = "t-215";
  const { view } = approveView(taskId, opts.material);
  const binding = {
    version: "cge.admission-binding.v1",
    workspace: { owner: "cognate-workbench", kind: "workspace", identity: `workspace:${workspaceId}`, revision: "rev-1" },
    task: { owner: "cognate-workbench", kind: "task", identity: `task:${taskId}`, revision: "rev-1" },
    criterion: { owner: "cognate-workbench", kind: "criterion", identity: "crit:ac-1", revision: "rev-1" },
    approval_ref: view.approvalRef,
    criterion_digest: {
      algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: view.digest,
      source: { owner: "cognate-workbench", kind: "approved_criterion_snapshot", identity: "crit:ac-1", revision: "rev-1" },
    },
    instrument_digest: {
      algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: INSTRUMENT_DIGEST_HEX,
      source: { owner: "cognate-workbench", kind: "instrument", identity: "instrument:json-check", revision: "rev-1" },
    },
    invocation_id: runId,
    attempt_id: `attempt-${runId}`,
    principal: "principal:coding-agent",
    governing_context: "session:s-215",
  };

  // --- stub SXR CLI (the env-binary seam: captures the ingest candidate, answers repo list) ---
  const capturePath = join(dir, "candidate.ndjson");
  const ingestLog = join(dir, "ingest.log");
  const callLog = join(dir, "calls.log");
  const anchorPath = join(dir, "anchor.json");
  const qualified = opts.sxrQualified ?? true;
  const anchorMode = opts.anchorMode ?? "ok";
  const stubBin = join(dir, "sxr-stub");
  const stubSrc = [
    "#!/usr/bin/env bun",
    "import { appendFileSync, writeFileSync } from \"node:fs\";",
    "const args = process.argv.slice(2);",
    'const mode = args.includes("anchor") ? "anchor" : args.includes("ingest") ? "ingest" : args.includes("list") ? "list" : args.includes("enroll") ? "enroll" : "";',
    "appendFileSync(" + JSON.stringify(callLog) + ", mode + \"\\n\");",
    ...(opts.hangSxr ? ['if (mode === "list") { await Bun.sleep(60000); }'] : []),
    "if (mode === \"list\") { console.log(JSON.stringify({ repos: [{ repo_id: \"repo-test\", filesystem_path: " + JSON.stringify(wsRoot) + " }] })); process.exit(0); }",
    'if (mode === "enroll") { console.log(JSON.stringify({ repo_id: "repo-test" })); process.exit(0); }',
    'if (mode === "anchor") {',
    "  writeFileSync(" + JSON.stringify(anchorPath) + ", JSON.stringify(args));",
    ...(anchorMode === "conflict" ? ['  console.error("sxr: precondition failed: evidence_id already anchored with a different payload or type; refusing to re-anchor");', "  process.exit(3);"] : []),
    ...(anchorMode === "fail" ? ['  console.error("sxr: invalid --evidence-type: usage error");', "  process.exit(2);"] : []),
    ...(anchorMode === "null" ? ['  console.log("null");', "  process.exit(0);"] : []),
    ...(anchorMode === "unavailable" ? ['  console.error("error: unrecognized subcommand \'anchor\'\\n\\nUsage: realitytrace evidence [OPTIONS] <COMMAND>");', "  process.exit(2);"] : []),
    '  const idAt = args.indexOf("--evidence-id"); const typeAt = args.indexOf("--evidence-type");',
    '  console.log(JSON.stringify({ evidence_id: args[idAt + 1], evidence_type: args[typeAt + 1] ?? "test_result", record_kind: "evidence.recorded", anchor_sha256: "stub-anchor-sha", already_committed: false, durability: "committed", ledger_position: { ledger_id: "stub", append_ordinal: 0 } }));',
    "  process.exit(0);",
    "}",
    'if (mode === "ingest") {',
    '  const text = await Bun.stdin.text();',
    "  appendFileSync(" + JSON.stringify(ingestLog) + ', "call\\n");',
    "  appendFileSync(" + JSON.stringify(capturePath) + ", text);",
    "  console.log(JSON.stringify({ ingest: { results: [{ line: 1, status: \"accepted\", qualified: " + (qualified ? "true" : "false") + ", limitations: " + (qualified ? "[]" : JSON.stringify(["unverified_references", "unverified_source_identity"])) + ', signature_status: "' + (opts.signed === false ? "unsigned" : "verified") + '", occurrence_id: "occ" }] } }));',
    "  process.exit(0);",
    "}",
    "console.log(JSON.stringify({}));",
    "",
  ].join("\n");
  await writeFile(stubBin, stubSrc);
  await chmod(stubBin, 0o755);

  // --- fake SEA-Forge socket ---
  const socketPath = join(dir, "sea.sock");
  const seaSeen: Record<string, unknown>[] = [];
  const decisions: Record<string, unknown>[] = [];
  const buffers = new Map<unknown, string>();
  const packet = (operationId: string) => ({
    ok: true, status: "settled", final: true, replayed: false, ledger_entry: `ledger-${operationId}`,
    envelope: {
      cep_version: "1.0.0", envelope_version: "1.0",
      envelope_id: `env-settlement_packet-${operationId}-1`, envelope_kind: "settlement_packet",
      created_by: "sea-forge-authority", created_at: new Date().toISOString(),
      scope: { world_ref: WORLD },
      extensions: {
        "cep.profile": { profile_id: "godspeed.settlement_packet", profile_version: "1.0.0" },
        "godspeed.settlement_packet": { operation_id: operationId, overall_status: "settled", final: true },
      },
    },
  });
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      open(s) { buffers.set(s, ""); },
      data(s, chunk) {
        const buf = (buffers.get(s) ?? "") + chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) { buffers.set(s, buf); return; }
        const req = JSON.parse(buf.slice(0, nl)) as Record<string, unknown> & { verb?: string; operation_id?: string };
        seaSeen.push(req);
        if (req.verb === "authority_evidence") {
          s.write(JSON.stringify({ ok: true, operation_id: req.operation_id ?? "op", envelope_id: "env-ev", items: 1, ledger_entry: "ledger-evidence" }) + "\n");
          return;
        }
        if (req.verb !== "authority_settle") { s.write(JSON.stringify({ ok: false, error_class: "unknown_verb", error: String(req.verb) }) + "\n"); return; }
        const res: Record<string, unknown> = packet(String(req.operation_id));
        const chain = req.criterion_evidence as Record<string, any> | undefined;
        if (chain) {
          let outcome = "accepted"; let reasons = ["criterion satisfied on qualified evidence"];
          if (chain.check === "failed") { outcome = "failed"; reasons = ["execution_failure"]; }
          else if (chain.observation?.qualification !== "qualified") { outcome = "inconclusive"; reasons = ["unqualified_evidence"]; }
          else if (!chain.containment_showing) { outcome = "inconclusive"; reasons = ["missing_containment_showing"]; }
          else if (!chain.verifier) { outcome = "inconclusive"; reasons = ["missing_verifier"]; }
          else if (chain.agrees === false) { outcome = "contradicted"; reasons = ["qualified contradiction"]; }
          else if (chain.agrees !== true) { outcome = "inconclusive"; reasons = ["check_incomplete"]; }
          const decision = {
            decision_id: `criterion-decision:${chain.criterion_digest?.source?.identity ?? "crit:ac-1"}:${chain.attempt_id}`,
            outcome, reasons, attempt_id: chain.attempt_id,
            operation_receipts: chain.operation_receipts, observation: chain.observation,
          };
          decisions.push(decision);
          res.criterion_decision = decision;
        }
        s.write(JSON.stringify(res) + "\n");
      },
      close(s) { buffers.delete(s); },
    },
  });

  // --- fake contained provider ---
  const execCalls: Record<string, unknown>[] = [];
  const provider = {
    worldId: "contained-test", kind: opts.providerKind ?? "linux-bubblewrap", metadata: {},
    fileSystem: {},
    process: {
      async exec(spec: any) {
        execCalls.push(spec);
        await opts.duringExec?.(wsRoot);
        const mode = opts.showing ?? "eligible";
        const showing = mode === "absent" ? undefined : {
          id: `showing-${spec.invocation?.id ?? "x"}`,
          producer: { kind: "trusted-launch-boundary", id: "test-boundary" },
          world: { id: "contained-test", kind: "linux-bubblewrap" },
          provider: { name: "linux-bubblewrap", binarySha256: "b".repeat(64) },
          profile: { id: "profile-test" },
          execution: { id: "exec-1", invocation: spec.invocation?.id, attempt: spec.invocation?.attempt },
          status: opts.timedOut ? "timed_out" : "completed",
          lifecycle: "pid_namespace", facts: [], scope: "workspace",
          evidenceEligible: mode === "eligible",
        };
        return {
          stdout: "", stderr: "",
          exitCode: opts.exitCode ?? 0,
          timedOut: opts.timedOut ?? false,
          ...(showing ? { showing } : {}),
        };
      },
    },
    async dispose() {},
  };
  const registry = {
    get: (_id: string) => provider, has: () => true, list: () => [],
    register: () => {}, unregister: async () => {}, dispose: async () => {},
  };

  // --- event log + service fake ---
  let position = 0;
  type Ev = { position: number; eventType: string; payload: unknown; metadata?: unknown; runId?: string };
  const log: Ev[] = [];
  const ev = (eventType: string, payload: unknown, metadata?: unknown, evRunId?: string): Ev => ({ position: position++, eventType, payload, metadata, ...(evRunId ? { runId: evRunId } : {}) });
  log.push(ev("workbench.task.criterion.approved", { taskId, ...view }));
  // Decoy workspace proof declared before the run: if selection took the legacy path it would be
  // judged by this (and the RT binary is /nonexistent, so legacy would fail loudly).
  log.push(ev("workbench.proof.declared", { workspaceId, argv: ["false"], cwd: "." }));
  log.push(ev("run.started", { input: { workspaceId, sessionId: "s-215" } }, {
    agent: "agent.coding",
    ...(opts.withBinding === false ? {} : { admissionBinding: binding }),
    ...(opts.caseContext ? { caseContext: { ...opts.caseContext, principal: "wb-agent:builder" } } : {}),
    ...(opts.traceId ? { traceId: opts.traceId } : {}),
  }, runId));
  for (const [operationId, capability] of [["op-215-1", "tool.edit"], ["op-215-2", "tool.bash"]] as const) {
    log.push(ev("run.invocation", {}, { ok: true, capability, decision: { authority: { operationId, decisionEnvelopeId: `env-authority_decision-${operationId}`, worldRef: WORLD } } }, runId));
  }
  if (opts.seedLegacyEvidence) {
    log.push(ev("workbench.settlement.evidence", { runId, workspaceId, exitCode: 0, targetDigest: "digest", evidenceId: "e-legacy", row: { evidence: { evidence_id: "e-legacy" }, position: { ledger_id: "l", append_ordinal: 0 } }, question: {} }));
  }
  log.push(ev("run.completed", {}, undefined, runId));
  if (opts.seedDivergentPendingEvidence) {
    // A persisted pending measurement (pre-ingest record) whose fingerprint cannot match a
    // candidate rebuilt from its own facts: recovery must fail closed, never re-exec/present.
    log.push(ev("workbench.settlement.evidence", {
      runId, workspaceId, path: "criterion", kind: "criterion-verifier",
      exitCode: 0, timedOut: false, recordedAt: "2026-12-10T00:00:00Z",
      candidateFingerprint: "0".repeat(64),
      showing: { id: `showing-${runId}`, evidenceEligible: true },
      showingId: `showing-${runId}`, showingEligible: true,
      observationId: "interaction:divergent",
      sxr: { status: "pending", qualified: false, limitations: ["measurement_recording_pending"] },
    }));
  }

  if (opts.seedLegacyPendingEvidence) {
    // A pending measurement persisted by the previous version: built in the legacy-synthetic
    // format (case-<runId>, no trace/assignment), fingerprint recorded, candidate bytes NOT
    // persisted. Recovery must rebuild in that exact format and still verify the fingerprint.
    const legacyShowing = { id: `showing-${runId}`, evidenceEligible: true } as never;
    const legacyCandidate = buildCriterionObservationCandidate({
      worldRef: WORLD, decisionId: "env-authority_decision-op-215-1", runId, taskIdentity: `task:${taskId}`, binding,
      instrumentIdentity: view.instrumentId, exitCode: 0, timedOut: false, showing: legacyShowing,
      recordedAt: "2026-12-10T00:00:00Z", candidateFormat: "legacy-synthetic",
    }, signerFromSeed(GOLDEN_SEED, "wl:wp33-test/1"));
    log.push(ev("workbench.settlement.evidence", {
      runId, workspaceId, path: "criterion", kind: "criterion-verifier",
      exitCode: 0, timedOut: false, recordedAt: "2026-12-10T00:00:00Z",
      candidateFingerprint: createHash("sha256").update(legacyCandidate.line).digest("hex"),
      showing: legacyShowing,
      showingId: `showing-${runId}`, showingEligible: true,
      observationId: legacyCandidate.observationId,
      sxr: { status: "pending", qualified: false, limitations: ["measurement_recording_pending"] },
    }));
  }

  const states = new Map<string, { version: number; state: unknown }>();
  const service = {
    events: (_c: unknown, filter: { runId?: string; afterPosition?: number } = {}) => (async function* () {
      for (const e of [...log].sort((a, b) => a.position - b.position)) {
        if (filter.runId !== undefined && e.runId !== filter.runId) continue;
        if (filter.afterPosition !== undefined && e.position <= filter.afterPosition) continue;
        yield e;
      }
    })(),
    readProjection: async (_c: unknown, q: { name: string }) => q.name === "workspaces"
      ? { rows: [{ key: `record/${workspaceId}`, value: { root: wsRoot, executionWorldId: "contained-test" } }] }
      : { rows: [] },
    readSharedState: async (_c: unknown, { threadId }: { threadId: string }) => states.get(threadId) ?? { version: 0, state: {} },
    updateSharedState: async (_c: unknown, request: { threadId: string; update: { snapshot: unknown } }) => {
      if (states.has(request.threadId)) throw new Error("conflict");
      states.set(request.threadId, { version: 1, state: request.update.snapshot });
    },
  };
  const recorded: { type: string; payload: any }[] = [];
  let crashThrown = false;
  const signer: ObservationSigner | undefined = opts.signed === false ? undefined : signerFromSeed(GOLDEN_SEED, "wl:wp33-test/1");
  // --- stub RealityTrace CLI for the corroborated packet (#221): the criterion presentation now
  // submits an RT-derived evidence packet per operation before settling (SEA-Forge settles only
  // from corroborated packets), so the rig's RT is a stub answering the verify lifecycle with one
  // recorded evidence row. Direction follows the rig's verifier exit code, as RT would derive it.
  const rtStubBin = join(dir, "rt-stub");
  const rtExitCode = opts.exitCode ?? 0;
  const rtItem = {
    evidence_id: "ev-criterion", evidence_type: "test_result", question_ref: "workbench-task-proof",
    target_entity_ref: "concept:workbench-task", direction: rtExitCode === 0 ? "supports" : "contradicts", reliability: "high",
  };
  const rtRows = [
    { ledger_id: "ledger-rt", append_ordinal: 1, record_kind: "question.declared", payload: { questions: [{ question_id: "workbench-task-proof", question_form: "is_true", question_type: "verification", target_entities: [], expected_answer_shape: "boolean" }] } },
    { ledger_id: "ledger-rt", append_ordinal: 2, record_kind: "threshold.declared", payload: { thresholds: [{ threshold_id: "workbench-task-proof-threshold" }] } },
    { ledger_id: "ledger-rt", append_ordinal: 7, record_kind: "evidence.created", payload: { evidence: [rtItem] } },
  ];
  const rtStubSrc = [
    "#!/usr/bin/env bun",
    "const args = process.argv.slice(2).filter((a) => a !== \"--json\");",
    "const joined = args.join(\" \");",
    "const out = (v: unknown) => { console.log(JSON.stringify(v)); process.exit(0); };",
    "if (joined.startsWith(\"repo list\")) out({ repos: [{ repo_id: \"repo-test\", filesystem_path: " + JSON.stringify(wsRoot) + " }] });",
    "if (joined.startsWith(\"repo enroll\")) out({ repo_id: \"repo-test\" });",
    "if (joined.startsWith(\"ledger export\")) out(" + JSON.stringify(rtRows) + ");",
    "if (joined.startsWith(\"question declare\") || joined.startsWith(\"threshold declare\")) out({});",
    "if (joined.startsWith(\"run begin\")) out({ run_id: \"rt-run-1\" });",
    "if (joined.startsWith(\"plan create\")) out({});",
    "if (joined.startsWith(\"verify run\")) out({ observations: [{ observation_id: \"obs-rt-1\", exit_code: " + rtExitCode + ", target_digest: \"digest\", verifier_id: \"command\" }] });",
    "if (joined.startsWith(\"evidence create\")) out({ evidence_id: \"ev-criterion\", ledger_position: { ledger_id: \"ledger-rt\", append_ordinal: 7 } });",
    "out({});",
    "",
  ].join("\n");
  await writeFile(rtStubBin, rtStubSrc);
  await chmod(rtStubBin, 0o755);
  // The RT corroboration builds the contained-verifier launcher from containment config; the
  // stub RT never executes it, so a fake executable with its real sha satisfies the launcher's
  // pre-flight (digest match + public runtime roots) without any bubblewrap on the host.
  const fakeBwrap = join(dir, "fake-bwrap");
  await writeFile(fakeBwrap, "not-a-real-bubblewrap (fixture launcher pre-flight only)\n");
  const fakeBwrapSha = createHash("sha256").update(await readFile(fakeBwrap)).digest("hex");
  const orchestrator = createSettlementOrchestrator({
    authority: { socketPath, service: { actor_id: "cognate-service", role: "service" } },
    realitytrace: { bin: rtStubBin, dataHome: dir, stateHome: dir },
    containment: { executablePath: fakeBwrap, provenance: { binarySha256: fakeBwrapSha }, runtimeRoots: ["/usr/bin", "/usr/lib", "/lib", "/lib64"] },
    getService: () => service as never,
    systemCaller: {},
    record: async (batch: { type: string; payload: unknown }[]) => {
      if (opts.crashAfterIngest) {
        const finalEvidence = batch.find((e) => e.type === SETTLEMENT_EVIDENCE && (e.payload as { sxr?: { status?: unknown } }).sxr?.status !== "pending");
        if (finalEvidence && !crashThrown) { crashThrown = true; throw new Error("crash after ingest (test)"); }
      }
      if (opts.recordThrowsFor && batch.some((e) => (e.payload as { operationId?: string }).operationId === opts.recordThrowsFor)) throw new Error("record failed (test)");
      for (const e of batch) { recorded.push(e as never); log.push(ev(e.type, e.payload)); }
    },
    registry: registry as never,
    sxr: { bin: stubBin, dataHome: dir, stateHome: dir, ...(opts.sxrTimeoutMs ? { timeoutMs: opts.sxrTimeoutMs } : {}) },
    signer,
  } as never);

  return {
    dir, runId, workspaceId, taskId, view, binding, orchestrator, recorded, execCalls, seaSeen, decisions,
    candidate: async () => JSON.parse((await readFile(capturePath, "utf8")).trim().split("\n").at(-1)!) as any,
    candidateLines: async () => (await readFile(capturePath, "utf8").catch(() => "")).trim().split("\n").filter(Boolean),
    lastEvidence: () => recorded.filter((r) => r.type === SETTLEMENT_EVIDENCE).at(-1)!,
    ingestCount: async () => (await readFile(ingestLog, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).length,
    sxrCalls: async () => (await readFile(callLog, "utf8").catch(() => "")).trim().split("\n").filter(Boolean),
    anchorArgs: async () => JSON.parse(await readFile(anchorPath, "utf8")) as string[],
    close: async () => { server.stop(true); await rm(dir, { recursive: true, force: true }); },
  };
}

describe("#215 fixture: approved criterion runs contained, settles from SEA's decision, retry-safe", () => {
  test("selection ignores the workspace proof; contained launch + signed candidate + one presentation linking both receipts", async () => {
    const rig = await setupRig();
    try {
      await rig.orchestrator.settleRun(rig.runId);

      // Corroborated packet per operation before its settle (#221): SEA-Forge settles only from
      // corroborated evidence packets, so the criterion presentation submits the RT-derived
      // packet for the presented op (then settles it with the chain), and again for the second op.
      expect(rig.seaSeen.map((r) => r.verb)).toEqual(["authority_evidence", "authority_settle", "authority_evidence", "authority_settle"]);
      // Contained verifier launch: read-only workspace, pinned argv, bound invocation.
      expect(rig.execCalls).toHaveLength(1);
      const spec = rig.execCalls[0]! as any;
      expect(spec.argv).toEqual(["bun", "test", "test/config-parse.test.ts"]);
      expect(spec.readOnlyWorkspace).toBe(true);
      expect(spec.invocation).toEqual({ id: rig.runId, attempt: numericAttemptFor(`attempt-${rig.runId}`) });

      // SXR candidate: required six references (+ showing), signed event + binding.
      const cand = await rig.candidate();
      const refs = cand.extensions["sxr.observation_references"];
      expect(refs).toMatchObject({
        expectation: "question:crit-ac-1",
        criterion: "crit:ac-1",
        run: rig.runId,
        instrument: "instrument:json-check",
        invocation: rig.runId,
        attempt: `attempt-${rig.runId}`,
        showing: `showing-${rig.runId}`,
      });
      const event = cand.extensions["godspeed.interaction_event"];
      expect(event.expectation_refs).toEqual(["question:crit-ac-1"]);
      expect(event.emitter.signature).toMatchObject({ key_id: "wl:wp33-test/1", alg: "ed25519" });
      expect(cand.extensions["sxr.observation_references_binding"]).toMatchObject({ key_id: "wl:wp33-test/1", alg: "ed25519" });
      // SEA-Forge#293: material:config.json names a real file, so its bytes' SHA-256 ("{}\n") is signed in.
      expect(refs.measured_content_sha256).toBe("ca3d163bab055381827226140568f3bef7eaac187cebd76878e0b63e9e442356");
      // Evidence anchor seam (#215/#64): the anchor is minted BEFORE ingest, for exactly the
      // candidate's source.record_id (no second identity), with a deterministic honest payload.
      const anchorCalls = await rig.anchorArgs();
      expect(anchorCalls.slice(0, 2)).toEqual(["evidence", "anchor"]);
      expect(anchorCalls).toContain("--repo");
      expect(anchorCalls[anchorCalls.indexOf("--repo") + 1]).toBe("repo-test");
      expect(anchorCalls[anchorCalls.indexOf("--evidence-id") + 1]).toBe(event.source.record_id);
      expect(event.source.record_id).toBe(`criterion-verifier:attempt-${rig.runId}`);
      expect(anchorCalls[anchorCalls.indexOf("--evidence-type") + 1]).toBe("host_measurement");
      expect(JSON.parse(anchorCalls[anchorCalls.indexOf("--payload") + 1]!)).toEqual({
        purpose: "host-measured verifier anchor",
        evidence_id: event.source.record_id,
      });
      expect((await rig.sxrCalls()).filter((c) => c === "anchor" || c === "ingest")).toEqual(["anchor", "ingest"]);
      // The observation id SEA is pointed at is the sxr-minted id for this occurrence.
      const occurrence = `${event.source.system}:${event.source.record_id}`;
      const expectedOid = `interaction:${createHash("sha256").update(occurrence).digest("hex").slice(0, 24)}`;

      // Criterion presented exactly once, linking ALL operation receipts, attempt/observation bound.
      const presentations = rig.seaSeen.filter((r) => r.verb === "authority_settle" && r.criterion_evidence);
      expect(presentations).toHaveLength(1);
      const chain = presentations[0]!.criterion_evidence as any;
      expect(chain.operation_receipts).toEqual(["op-215-1", "op-215-2"]);
      expect(chain.attempt_id).toBe(`attempt-${rig.runId}`);
      expect(chain.invocation_id).toBe(rig.runId);
      expect(chain.observation).toMatchObject({ owner: "realitytrace", identity: expectedOid, qualification: "qualified" });
      expect(chain.containment_showing).toMatchObject({ identity: `showing-${rig.runId}`, qualification: "qualified" });
      expect(chain.check).toBe("completed");
      expect(chain.agrees).toBe(true);
      expect(rig.decisions).toHaveLength(1);

      // Both operation records carry SEA's decision (basis sea-decision), settled + final.
      const records = rig.recorded.filter((r) => r.type === SETTLEMENT_RECORDED);
      expect(records).toHaveLength(2);
      for (const r of records) {
        expect(r.payload).toMatchObject({
          status: "settled", final: true, settlementScope: "governed",
          criterionBasis: "sea-decision", presentedOperationId: "op-215-1",
          attemptId: `attempt-${rig.runId}`, observationId: expectedOid,
        });
        expect(r.payload.criterionDecision).toMatchObject({
          outcome: "accepted", attempt_id: `attempt-${rig.runId}`,
          operation_receipts: ["op-215-1", "op-215-2"],
          observation: { identity: expectedOid },
        });
      }
      const evidence = rig.lastEvidence();
      expect(evidence.payload).toMatchObject({
        path: "criterion", attemptNumeric: spec.invocation.attempt,
        sxr: { observationId: expectedOid, qualified: true },
      });
      expect(evidence.payload.sxr.anchor).toMatchObject({
        status: "anchored", evidenceId: `criterion-verifier:attempt-${rig.runId}`,
        evidenceType: "host_measurement", alreadyCommitted: false, anchorSha256: "stub-anchor-sha",
      });

      // Retry / duplicate delivery: no re-execution, no second ingest, no second decision, no new records.
      const recordedCount = rig.recorded.length;
      await rig.orchestrator.settleRun(rig.runId);
      expect(rig.execCalls).toHaveLength(1);
      expect(await rig.ingestCount()).toBe(1);
      expect((await rig.sxrCalls()).filter((c) => c === "anchor")).toHaveLength(1);
      expect(rig.decisions).toHaveLength(1);
      expect(rig.seaSeen.filter((r) => r.verb === "authority_settle" && r.criterion_evidence)).toHaveLength(1);
      expect(rig.recorded.length).toBe(recordedCount);
    } finally { await rig.close(); }
  }, 30_000);

  test("#142 S5: a traced, cased run's candidate carries the frozen case/assignment/trace (correlation only)", async () => {
    const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
    const frozen = {
      caseId: "case_142", planItemId: "item_142",
      episodeRef: `episode:case_142:item_142:1@sha256:${"c".repeat(64)}`,
      assignmentId: "assign:case_142:item_142:1:1",
    };
    const rig = await setupRig({ caseContext: frozen, traceId: TRACE });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      const cand = await rig.candidate();
      const event = cand.extensions["godspeed.interaction_event"];
      expect(event.context).toEqual({
        case_id: frozen.caseId, plan_item_id: frozen.planItemId,
        episode_ref: frozen.episodeRef, assignment_id: frozen.assignmentId,
      });
      expect(event.correlation).toEqual({
        case_id: frozen.caseId, run_id: rig.runId, episode_ref: frozen.episodeRef,
        assignment_id: frozen.assignmentId, trace_id: TRACE,
      });
      // R6: assignment/trace stay OUT of the six-reference qualification set.
      expect(Object.keys(cand.extensions["sxr.observation_references"]).sort()).toEqual(
        ["attempt", "criterion", "expectation", "instrument", "invocation", "measured_content_sha256", "run", "showing"],
      );
      const evidence = rig.lastEvidence();
      expect(evidence.payload).toMatchObject({ caseId: frozen.caseId, planItemId: frozen.planItemId, assignmentId: frozen.assignmentId, traceId: TRACE });
      const record = rig.recorded.find((r) => r.type === SETTLEMENT_RECORDED)!;
      expect(record.payload).toMatchObject({ caseId: frozen.caseId, assignmentId: frozen.assignmentId, traceId: TRACE });
    } finally { await rig.close(); }
  }, 30_000);

  const sentDigest = async (opts: RigOpts) => {
    const rig = await setupRig(opts);
    try {
      await rig.orchestrator.settleRun(rig.runId);
      return (await rig.candidate()).extensions["sxr.observation_references"].measured_content_sha256;
    } finally {
      await rig.close();
    }
  };

  test("SEA-Forge#293: no digest is sent unless the material names one real file inside the workspace", async () => {
    // Abstract name, missing file, directory, no prefix, and escapes (a real file outside).
    for (const material of ["material:config", "material:.", "config.json", "material:../rt-stub", "material:/etc/hostname"]) {
      expect([material, await sentDigest({ material })]).toEqual([material, undefined]);
    }
    const linkOut = async (ws: string) => { await symlink("../rt-stub", join(ws, "link")); };
    expect(await sentDigest({ material: "material:link", duringExec: linkOut })).toBeUndefined();
    // A link already there when the run starts reaches the containment check itself.
    expect(await sentDigest({ material: "material:link", prepare: linkOut })).toBeUndefined();
  });

  test("SEA-Forge#293: a file that changes while the verifier runs sends no digest", async () => {
    expect(await sentDigest({ duringExec: (ws) => writeFile(join(ws, "config.json"), "{\"changed\":true}\n") })).toBeUndefined();
  });

  test("SEA-Forge#293: crash-replay keeps the recorded digest without re-reading the file", async () => {
    const rig = await setupRig({ crashAfterIngest: true });
    try {
      await rig.orchestrator.settleRun(rig.runId).catch(() => {});
      await writeFile(join(rig.dir, "ws", "config.json"), "later\n");
      await rig.orchestrator.settleRun(rig.runId);
      const lines = await rig.candidateLines();
      expect(lines).toHaveLength(2);
      expect(lines[1]).toBe(lines[0]!);
      expect(rig.lastEvidence().payload.measuredContentSha256).toBe("ca3d163bab055381827226140568f3bef7eaac187cebd76878e0b63e9e442356");
    } finally {
      await rig.close();
    }
  });

  test("missing showing: chain presented WITHOUT a showing, SEA inconclusive preserved with attempt+observation links", async () => {
    const rig = await setupRig({ showing: "absent" });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      const cand = await rig.candidate();
      expect(cand.extensions["sxr.observation_references"].showing).toBeUndefined();
      const chain = rig.seaSeen.find((r) => r.criterion_evidence)?.criterion_evidence as any;
      expect(chain.containment_showing).toBeFalsy();
      const records = rig.recorded.filter((r) => r.type === SETTLEMENT_RECORDED);
      expect(records.length).toBeGreaterThan(0);
      for (const r of records) {
        expect(r.payload.criterionBasis).toBe("sea-decision");
        expect(r.payload.criterionDecision).toMatchObject({ outcome: "inconclusive", reasons: ["missing_containment_showing"] });
        expect(r.payload.attemptId).toBe(`attempt-${rig.runId}`);
        expect(typeof r.payload.observationId).toBe("string");
      }
    } finally { await rig.close(); }
  }, 30_000);

  test("timed-out verifier: check maps to failed (not inconclusive), reason preserved", async () => {
    const rig = await setupRig({ timedOut: true, exitCode: 124 });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      const chain = rig.seaSeen.find((r) => r.criterion_evidence)?.criterion_evidence as any;
      expect(chain.check).toBe("failed");
      const cand = await rig.candidate();
      expect(cand.extensions["godspeed.interaction_event"].outcome.status).toBe("failed");
      const record = rig.recorded.find((r) => r.type === SETTLEMENT_RECORDED)!;
      expect(record.payload).toMatchObject({ timedOut: true, criterionDecision: { outcome: "failed", reasons: ["execution_failure"] } });
      const evidence = rig.lastEvidence();
      expect(evidence.payload.timedOut).toBe(true);
    } finally { await rig.close(); }
  }, 30_000);

  test("unqualified (unsigned) reading is recorded and presented as unqualified; SEA does not accept it", async () => {
    const rig = await setupRig({ signed: false, sxrQualified: false });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      const cand = await rig.candidate();
      expect(cand.extensions["godspeed.interaction_event"].emitter).toBeUndefined();
      expect(cand.extensions["sxr.observation_references_binding"]).toBeUndefined();
      const chain = rig.seaSeen.find((r) => r.criterion_evidence)?.criterion_evidence as any;
      expect(chain.observation.qualification).toBe("unqualified");
      expect(chain.producer.qualified).toBe(false);
      const record = rig.recorded.find((r) => r.type === SETTLEMENT_RECORDED)!;
      expect(record.payload.criterionDecision).toMatchObject({ outcome: "inconclusive", reasons: ["unqualified_evidence"] });
      const evidence = rig.lastEvidence();
      expect(evidence.payload.sxr).toMatchObject({ qualified: false, signed: false });
      expect(evidence.payload.sxr.limitations).toContain("unverified_references");
      // Unsigned mode still anchors (anchor ≠ qualification): anchor preceded ingest.
      expect((await rig.sxrCalls()).filter((c) => c === "anchor" || c === "ingest")).toEqual(["anchor", "ingest"]);
      expect(evidence.payload.sxr.anchor).toMatchObject({ status: "anchored" });
    } finally { await rig.close(); }
  }, 30_000);

  test("anchor conflict (exit 3): ingest never runs, measurement recorded unqualified with the reason preserved", async () => {
    const rig = await setupRig({ anchorMode: "conflict" });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      expect(await rig.ingestCount()).toBe(0);
      expect((await rig.sxrCalls()).filter((c) => c === "anchor" || c === "ingest")).toEqual(["anchor"]);
      const evidence = rig.lastEvidence();
      expect(evidence.payload.sxr).toMatchObject({ status: "failed", qualified: false });
      expect(evidence.payload.sxr.limitations).toContain("anchor_conflict");
      expect(String(evidence.payload.sxr.reason)).toContain("already anchored");
      expect(evidence.payload.sxr.anchor).toMatchObject({ status: "conflict", exitCode: 3 });
      // Same outcome class as today's ingest-failure path: presented unqualified, SEA inconclusive.
      const chain = rig.seaSeen.find((r) => r.criterion_evidence)?.criterion_evidence as any;
      expect(chain.observation.qualification).toBe("unqualified");
      const record = rig.recorded.find((r) => r.type === SETTLEMENT_RECORDED)!;
      expect(record.payload.criterionDecision).toMatchObject({ outcome: "inconclusive", reasons: ["unqualified_evidence"] });
      expect(record.payload.attemptId).toBe(`attempt-${rig.runId}`);
    } finally { await rig.close(); }
  }, 30_000);

  test("anchor failure (exit 2): ingest never runs, measurement recorded unqualified with the reason preserved", async () => {
    const rig = await setupRig({ anchorMode: "fail" });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      expect(await rig.ingestCount()).toBe(0);
      expect((await rig.sxrCalls()).filter((c) => c === "anchor" || c === "ingest")).toEqual(["anchor"]);
      const evidence = rig.lastEvidence();
      expect(evidence.payload.sxr).toMatchObject({ status: "failed", qualified: false });
      expect(evidence.payload.sxr.limitations).toContain("anchor_failed");
      expect(String(evidence.payload.sxr.reason)).toContain("evidence anchor failed (2)");
      expect(evidence.payload.sxr.anchor).toMatchObject({ status: "failed", exitCode: 2 });
      const record = rig.recorded.find((r) => r.type === SETTLEMENT_RECORDED)!;
      expect(record.payload.criterionDecision).toMatchObject({ outcome: "inconclusive", reasons: ["unqualified_evidence"] });
    } finally { await rig.close(); }
  }, 30_000);

  test("anchor answered `null` (exit 0): recorded anchor_failed with the anchor block, ingest never runs", async () => {
    const rig = await setupRig({ anchorMode: "null" });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      expect(await rig.ingestCount()).toBe(0);
      const evidence = rig.lastEvidence();
      expect(evidence.payload.sxr).toMatchObject({ status: "failed", qualified: false });
      expect(evidence.payload.sxr.limitations).toContain("anchor_failed");
      expect(evidence.payload.sxr.anchor).toMatchObject({ status: "failed", evidenceId: `criterion-verifier:attempt-${rig.runId}` });
      const record = rig.recorded.find((r) => r.type === SETTLEMENT_RECORDED)!;
      expect(record.payload.criterionDecision).toMatchObject({ outcome: "inconclusive", reasons: ["unqualified_evidence"] });
    } finally { await rig.close(); }
  }, 30_000);

  test("anchor unavailable (stale sxr without `evidence anchor`): recorded as anchor_unavailable, ingest never runs", async () => {
    const rig = await setupRig({ anchorMode: "unavailable" });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      expect(await rig.ingestCount()).toBe(0);
      const evidence = rig.lastEvidence();
      expect(evidence.payload.sxr.limitations).toContain("anchor_unavailable");
      expect(String(evidence.payload.sxr.reason)).toContain("unavailable");
      expect(String(evidence.payload.sxr.reason)).toContain("unrecognized subcommand 'anchor'");
      expect(evidence.payload.sxr.anchor).toMatchObject({ status: "failed" });
      expect(evidence.payload.sxr.anchor.limitations).toContain("anchor_unavailable");
    } finally { await rig.close(); }
  }, 30_000);

  test("crash after ingest accepts: retry does NOT re-execute, rebuilt candidate is byte-identical, one consistent final record", async () => {
    const rig = await setupRig({ crashAfterIngest: true });
    try {
      // First attempt: exec + anchor + ingest accept, then the final evidence record throws
      // (process-stop simulation) before any settlement record exists.
      await rig.orchestrator.settleRun(rig.runId);
      expect(rig.execCalls).toHaveLength(1);
      expect(await rig.ingestCount()).toBe(1);
      expect(rig.recorded.filter((r) => r.type === SETTLEMENT_RECORDED)).toEqual([]);
      // Retry: the persisted pending measurement is reused — no re-execution.
      await rig.orchestrator.settleRun(rig.runId);
      expect(rig.execCalls).toHaveLength(1);
      // Ingest replayed (real SXR returns the existing row) with a byte-identical candidate.
      const lines = await rig.candidateLines();
      expect(lines).toHaveLength(2);
      expect(lines[1]).toBe(lines[0]);
      const evidenceRecords = rig.recorded.filter((r) => r.type === SETTLEMENT_EVIDENCE);
      expect(evidenceRecords).toHaveLength(2);
      expect(evidenceRecords[0]!.payload.sxr.status).toBe("pending");
      const finalEvidence = evidenceRecords.at(-1)!;
      expect(finalEvidence.payload.sxr).toMatchObject({ status: "accepted", qualified: true });
      expect(finalEvidence.payload.candidateFingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(finalEvidence.payload.recordedAt).toBe(evidenceRecords[0]!.payload.recordedAt);
      // Presented exactly once, settled from SEA's decision on the stored observation.
      expect(rig.decisions).toHaveLength(1);
      const records = rig.recorded.filter((r) => r.type === SETTLEMENT_RECORDED);
      expect(records).toHaveLength(2);
      for (const r of records) expect(r.payload).toMatchObject({ status: "settled", criterionBasis: "sea-decision" });
    } finally { await rig.close(); }
  }, 60_000);

  test("divergent persisted measurement (fingerprint mismatch): fail-closed local refusal, no exec, no ingest, no presentation", async () => {
    const rig = await setupRig({ seedDivergentPendingEvidence: true });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      expect(rig.execCalls).toEqual([]);
      expect(await rig.ingestCount()).toBe(0);
      expect((await rig.sxrCalls()).filter((c) => c === "anchor" || c === "ingest")).toEqual([]);
      expect(rig.seaSeen.filter((r) => r.criterion_evidence)).toEqual([]);
      const records = rig.recorded.filter((r) => r.type === SETTLEMENT_RECORDED);
      expect(records.length).toBeGreaterThan(0);
      for (const r of records) {
        expect(r.payload).toMatchObject({ criterionBasis: "local-refusal" });
        expect(String(r.payload.reason)).toContain("fingerprint");
      }
    } finally { await rig.close(); }
  }, 30_000);

  test("legacy-format pending measurement (#142 review): recovery rebuilds the old format, fingerprint verifies, no re-exec", async () => {
    const rig = await setupRig({ seedLegacyPendingEvidence: true });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      expect(rig.execCalls).toEqual([]);
      expect(await rig.ingestCount()).toBe(1);
      const evidenceRecords = rig.recorded.filter((r) => r.type === SETTLEMENT_EVIDENCE);
      const finalEvidence = evidenceRecords.at(-1)!;
      expect(finalEvidence.payload.sxr).toMatchObject({ status: "accepted", qualified: true });
      expect(finalEvidence.payload.candidateLine).toContain("case-run-215-1");
      expect(finalEvidence.payload.caseId).toBe("case-run-215-1");
      const records = rig.recorded.filter((r) => r.type === SETTLEMENT_RECORDED);
      expect(records.length).toBeGreaterThan(0);
      for (const r of records) expect(r.payload).toMatchObject({ status: "settled", criterionBasis: "sea-decision" });
    } finally { await rig.close(); }
  }, 60_000);

  test("a non-bubblewrap (ssh/wsl) world is refused before exec: only linux-bubblewrap enforces read-only", async () => {
    const rig = await setupRig({ providerKind: "ssh" });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      expect(rig.execCalls).toEqual([]);
      expect(await rig.ingestCount()).toBe(0);
      const records = rig.recorded.filter((r) => r.type === SETTLEMENT_RECORDED);
      expect(records.length).toBeGreaterThan(0);
      for (const r of records) {
        expect(r.payload).toMatchObject({ status: "unsettled", final: false, criterionBasis: "local-refusal" });
        expect(String(r.payload.reason)).toContain("linux-bubblewrap");
        expect(String(r.payload.reason)).toContain("ssh");
      }
      expect(rig.seaSeen.filter((r) => r.verb === "authority_settle")).toEqual([]);
    } finally { await rig.close(); }
  }, 30_000);

  test("the presented criterion decision is persisted immediately, before later operations can fail recording", async () => {
    const rig = await setupRig({ recordThrowsFor: "op-215-2" });
    try {
      // settleRun's queue swallows the failure (logs it); the later record failure must not
      // lose the first decision, which was persisted immediately after the first settle.
      await rig.orchestrator.settleRun(rig.runId);
      expect(rig.seaSeen.filter((r) => r.verb === "authority_settle")).toHaveLength(2);
      const records = rig.recorded.filter((r) => r.type === SETTLEMENT_RECORDED);
      expect(records).toHaveLength(1);
      expect(records[0]!.payload).toMatchObject({
        operationId: "op-215-1", criterionBasis: "sea-decision",
        criterionDecision: { outcome: "accepted", attempt_id: `attempt-${rig.runId}` },
      });
      expect(rig.decisions).toHaveLength(1);
    } finally { await rig.close(); }
  }, 30_000);

  test("a hanging SXR CLI is bounded by the command deadline: settleRun still completes and presents unqualified", async () => {
    const rig = await setupRig({ hangSxr: true, sxrTimeoutMs: 300 });
    try {
      const started = Date.now();
      await rig.orchestrator.settleRun(rig.runId);
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(rig.execCalls).toHaveLength(1);
      const evidence = rig.lastEvidence();
      expect(evidence.payload.sxr.qualified).toBe(false);
      const record = rig.recorded.find((r) => r.type === SETTLEMENT_RECORDED)!;
      expect(record.payload.criterionDecision).toMatchObject({ outcome: "inconclusive", reasons: ["unqualified_evidence"] });
    } finally { await rig.close(); }
  }, 30_000);

  test("legacy path is byte-identical in shape: no binding, workspace proof + RT evidence packet, no criterion fields", async () => {
    const rig = await setupRig({ withBinding: false, seedLegacyEvidence: true });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      expect(rig.execCalls).toEqual([]);
      expect(rig.seaSeen.map((r) => r.verb)).toEqual(["authority_evidence", "authority_settle", "authority_evidence", "authority_settle"]);
      const records = rig.recorded.filter((r) => r.type === SETTLEMENT_RECORDED);
      expect(records).toHaveLength(2);
      for (const r of records) {
        expect(r.payload.criterionDecision).toBeUndefined();
        expect(r.payload.criterionBasis).toBeUndefined();
        expect(r.payload.path).toBeUndefined();
      }
    } finally { await rig.close(); }
  }, 30_000);
});

describe("#219 fixture: criterion surfaces render the settlement criterion block in-stream", () => {
  test("SEA accepted / inconclusive-with-reason both render with attempt and observation links", async () => {
    const { criterionSurface } = await import("../src/workbench/conversationProjection.ts");
    const { SharedSurface } = await import("../src/ui/SharedSurface.tsx");
    const base = {
      scope: "task" as const, taskId: "task-215", requiredCriteria: [], dispositions: [], acceptedNotSettled: false,
      assertions: [], historical: [], localSettlements: [], history: [], unjoined: [], facts: [],
    };
    const accepted = criterionSurface({ taskId: "task-215", criterion: {
      criterionId: "crit-215", kind: "test", required: true, rung: "Settled", settled: true, verified: true,
      basis: { attemptId: "attempt-run-215-1", observationId: "interaction:abc123" }, assertions: [], humanAssertions: [],
    } });
    const html = renderToStaticMarkup(createElement(SharedSurface, { surface: accepted }));
    expect(html).toContain("settled");
    expect(html).toContain("attempt-run-215-1");
    expect(html).toContain("interaction:abc123");

    const unsettled = criterionSurface({ taskId: "task-215", criterion: {
      criterionId: "crit-215", kind: "test", required: true, rung: "Observed", settled: false, verified: false,
      exit: { kind: "Inconclusive", reason: "missing_containment_showing" },
      basis: { attemptId: "attempt-run-215-1", observationId: "interaction:def456" }, assertions: [], humanAssertions: [],
    } });
    void base;
    const html2 = renderToStaticMarkup(createElement(SharedSurface, { surface: unsettled }));
    expect(html2).toContain("inconclusive");
    expect(html2).toContain("missing_containment_showing");
    expect(html2).toContain("interaction:def456");
  });
});

// ---------------------------------------------------------------------------------------------
// LIVE (gated): real SEA-Forge + RealityTrace + bubblewrap. NOT_RUN here unless the stack env
// (SEA_FORGE_SERVER_BIN, REALITYTRACE_BIN, COGNATE_BWRAP_TESTS + attestation) is provisioned.
// The cell's SEA-Forge requires RealityTrace corroboration and provisions a WP-33 signer +
// trusted emitters (#221 S0 probe): the observation must qualify and SEA-Forge must ACCEPT the
// criterion decision — never a silent preservation-only pass.
//
// HISTORY (#221 S0 probe, SEA main pin 7e9f9e6a19d5cc650f52172a8a92713c324fd5ee in
// scripts/setup-sea-stack.sh): this leg first failed at admission with
// `admission_binding_unapproved: approval:<rand8> is not a known approval` (WB-local refs are
// not SEA escalations), then at settle with `no corroborated evidence` (the criterion branch
// submitted no packet), then `the operation carries no admitted criterion` (the binding rode
// only run.start, not the settled consequential op). All three are bridged in product code
// (src/capabilities/criterionAdmission.ts Option A; orchestrator packet corroboration) with no
// check weakened. The instrument is `grep -q`, which ends in about a millisecond: Cognate holds it until its
// showing is read, so the shortest check settles like any other.
// ---------------------------------------------------------------------------------------------
liveSettlementTest("J-CGE-verifier-settlement (live): approved verifier runs contained and SEA-Forge accepts the criterion decision bound to attempt+observation", async () => {
  let cell: Awaited<ReturnType<typeof import("./liveSettlement.ts").startLiveCell>> | undefined;
  let app: Awaited<ReturnType<typeof import("../src/server.ts").startServer>> | undefined;
  let client: ReturnType<typeof createClient> | undefined;
  const aimock = await bootAimock();
  try {
    const { startLiveCell } = await import("./liveSettlement.ts");
    cell = await startLiveCell("wb-cge215", { provisionSigner: true });
    expect(cell.signer?.keyId).toBeTruthy();
    expect(process.env.COGNATE_SXR_TRUSTED_EMITTERS).toBe(cell.signer!.trustedEmittersPath);
    const home = join(cell.root, "home");
    const { startServer, LOCAL_OPERATOR: OP } = await import("../src/server.ts");
    app = await startServer({
      devAuth: true, port: 0, home,
      containmentConfig: cell.containmentConfig,
      externalAuthority: cell.externalAuthority,
      realitytrace: cell.realitytrace,
    });
    client = createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => devToken(OP)), caller: OP });
    await client.invoke("model.configure", { providerId: "mock", baseURL: `http://127.0.0.1:${aimock.port}/v1`, protocol: "openai-compatible", model: "mock-model-1", apiKey: "" });
    const dir = join(cell.root, "ws-live");
    await gitWorkspace(dir, { "src/greet.ts": "export const greet = () => \"Hello\";\n", "marker.txt": "Hello\n" });
    const { workspaceId } = await client.invoke("workspace.contained.select", { path: dir }) as { workspaceId: string };
    // A workspace proof exists too: selection must ignore it for this bound run.
    await client.invoke("workspace.proof.declare", { workspaceId, argv: ["/usr/bin/false"], cwd: "." });
    // Create the session for real (a bare UUID has no session row and bind throws
    // "unknown session") and wait for each projection fold before the next step reads it.
    const { sessionId } = await client.invoke("session.create", { workspaceId, requestId: randomUUID() }) as { sessionId: string };
    await until(
      () => app!.runtime.service.readProjection(OP, { name: "sessions" }).then((r) => r.rows.some((row) => row.key === sessionId)),
      Boolean, "session row folded", 30_000,
    );
    const { taskId } = await client.invoke("task.create", {
      title: "Live criterion task", workspaceId,
      contract: { acceptance: [{ id: "ac-1", kind: "test", description: "marker says Hello", required: true }] },
    }) as { taskId: string };
    await until(
      () => app!.runtime.service.readProjection(OP, { name: "workbench" }).then((r) => r.rows.some((row) => row.key === `task/${taskId}`)),
      Boolean, "task row folded", 30_000,
    );
    await client.invoke("session.task.bind", { sessionId, taskId });
    await until(
      () => app!.runtime.service.readProjection(OP, { name: "session-task-bindings" }).then((r) => r.rows.some((row) => (row.value as { sessionId?: string; taskId?: string }).sessionId === sessionId && (row.value as { taskId?: string }).taskId === taskId)),
      Boolean, "session binding folded", 30_000,
    );
    await client.invoke("task.criterion.approve", {
      taskId, requirementSource: "issue:test#215-live",
      instrument: { identity: "instrument:marker-check", revision: "rev-1", executable: "grep", controlledInputs: ["-q", "Hello", "marker.txt"], materialUnderTest: { identity: "material:marker.txt", revision: "rev-1" } },
    });
    await until(
      () => app!.runtime.service.readProjection(OP, { name: "workbench" }).then((r) => r.rows.some((row) => row.key === `task/${taskId}` && (row.value as { approvedCriterion?: { criterionId?: string } }).approvedCriterion?.criterionId === "crit:ac-1")),
      Boolean, "approved criterion folded", 30_000,
    );
    const { runId } = await client.startRun("agent.coding", { sessionId, workspaceId, message: "[[scenario:edit]] change the greeting" } as never, { idempotencyKey: randomUUID(), correlationId: `session:${sessionId}` });
    // #221 bridge: in a bound run the consequential edit's SEA approval is minted and presented
    // at govern time (the operator act already exists), so the run may complete without ever
    // parking; if it does park (bridge unavailable), resolve the continuation as before.
    const runDeadline = Date.now() + 300_000;
    for (;;) {
      const status = await app!.runtime.service.getRun(OP, { runId }).then((r) => r.status);
      if (status === "completed") break;
      if (status === "waiting") {
        const wait = (await app!.runtime.service.listContinuations(OP, { runId, status: "OPEN" }))[0];
        if (wait) await client.invoke("governance.approval.resolve", { approvalId: (wait.condition as { approvalId: string }).approvalId, resolution: "approved" });
      }
      if (Date.now() > runDeadline) throw new Error(`run did not complete (status ${status})`);
      await Bun.sleep(200);
    }

    const statusOf = async () => client!.invoke("settlement.status", { runId }) as Promise<{ operations: Record<string, any>[]; evidence: Record<string, any>[] }>;
    const settled = await until(statusOf, (s) => s.operations.length > 0 && s.operations.every((o) => o.final === true), "criterion settlement recorded", 180_000);
    const op = settled.operations[0]!;
    // #221 S0 probe: with the signer provisioned the observation qualifies live and real
    // SEA-Forge ACCEPTS the criterion decision, bound to this attempt's operation receipts.
    // (A sea-refused/local-refusal here fails this test with the recorded refusal visible.)
    expect(op.criterionBasis).toBe("sea-decision");
    expect(op.criterionDecision?.outcome).toBe("accepted");
    expect(typeof op.criterionDecision?.decision_id).toBe("string");
    expect(op.criterionDecision.decision_id.length).toBeGreaterThan(0);
    expect(op.criterionDecision.attempt_id).toBe(`attempt-${runId}`);
    expect(op.criterionDecision.operation_receipts).toContain(op.operationId);
    expect(op.attemptId).toBe(`attempt-${runId}`);
    expect(op.invocationId).toBe(runId);
    expect(typeof op.observationId).toBe("string");
    const critEvidence = settled.evidence.filter((e) => e.path === "criterion");
    expect(critEvidence.some((e) => e.path === "criterion")).toBe(true);
    const finalEvidence = critEvidence.at(-1)!;
    expect(finalEvidence.sxr?.qualified).toBe(true);
    expect(finalEvidence.sxr?.status).toBe("accepted");
    expect(finalEvidence.sxr?.signatureStatus).toBe("verified");
    expect(finalEvidence.showingEligible).toBe(true);
    expect(typeof finalEvidence.showingId).toBe("string");
    expect(op.showingId).toBe(finalEvidence.showingId);
    // AC5: runtime manifest for this qualified marker journey (service leg).
    writeJourneyManifest({
      journey: "qualified", leg: "service", fixtureId: "marker",
      materialIdentity: "material:marker.txt", materialRevision: "rev-1",
      runId, attemptId: op.attemptId, invocationId: runId,
      operationIds: op.criterionDecision.operation_receipts,
      observationId: op.observationId, showingId: op.showingId,
      decisionId: op.criterionDecision.decision_id, receiptRef: op.receiptRef ?? null,
      outcome: "accepted", reasons: op.criterionDecision.reasons ?? [],
      criterionBasis: op.criterionBasis,
      evidence: { attemptId: finalEvidence.attemptId, invocationId: finalEvidence.invocationId, observationId: finalEvidence.observationId, qualified: finalEvidence.sxr.qualified, signatureStatus: finalEvidence.sxr.signatureStatus, anchorStatus: finalEvidence.sxr.anchor?.status ?? null },
      repoId: finalEvidence.sxr.repoId, showingEligible: true,
    });
    // Idempotent retry: settling again re-executes nothing and adds no evidence record.
    const evidenceCount = settled.evidence.length;
    await app.settlement!.settleRun(runId);
    const again = await statusOf();
    expect(again.evidence.length).toBe(evidenceCount);
  } finally {
    await client?.close().catch(() => {});
    await app?.stop().catch(() => {});
    await aimock.stop();
    await cell?.stop();
  }
}, 600_000);
