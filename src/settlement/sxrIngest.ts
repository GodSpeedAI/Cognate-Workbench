// Measurement record to RealityTrace via `observed ingest` (#215).
//
// The contained verifier's measurement is recorded in SXR as an `observation.recorded` row:
// a CEP `execution_trace` envelope whose `godspeed.interaction_event` extension carries the
// measurement outcome, with the immutable correlation references as the sibling
// `sxr.observation_references` extension (expectation, criterion, run, instrument, invocation,
// attempt — and the containment showing when one exists) and, when a host key is configured,
// the WP-33 same-key references binding. SXR computes the qualification note at ingest
// (verified producer + authenticated references + complete references ⇒ qualified); the note
// is read back from the ingest result and recorded on our evidence, never assumed.
//
// The candidate's `source.record_id` is the attempt-scoped verifier record
// (`criterion-verifier:<attempt_id>`). SXR's ingest only accepts a record_id that resolves to
// an evidence row in the repo ledger; where none exists yet the CLI rejects the candidate
// (`INGEST_REJECTED_EVIDENCE`) and that rejection — with its reason — is what we record: the
// observation stays unqualified and SEA-Forge (with RealityTrace configured) refuses the
// criterion decision rather than accepting an unanchored reading. Nothing here fabricates the
// anchor.
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { ContainmentShowing } from "@godspeedai/cognate-execution";
import { REFERENCES_BINDING_KEY, signObservationCandidate, type ObservationSigner } from "./sxrSigning.ts";

export const SXR_BIN_ENV = "COGNATE_SXR_BIN" as const;
export const SXR_DATA_HOME_ENV = "COGNATE_SXR_DATA_HOME" as const;
export const SXR_STATE_HOME_ENV = "COGNATE_SXR_STATE_HOME" as const;
/** Passed to `observed ingest --trusted-emitters` when set; unconfigured keeps SXR's legacy unsigned-only verifier. */
export const SXR_TRUSTED_EMITTERS_ENV = "COGNATE_SXR_TRUSTED_EMITTERS" as const;

export interface SxrIngestSettings {
  /** Absolute path of the `realitytrace` (sxr-cli) binary. */
  readonly bin: string;
  readonly dataHome: string;
  readonly stateHome: string;
  readonly trustedEmitters?: string;
  /** Per-command deadline: a child that has not exited by then is killed and the call rejects. Default 30_000. */
  readonly timeoutMs?: number;
}

/** SXR settings from the environment, falling back per-field to the RealityTrace settings. */
export function sxrIngestFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  fallback: { readonly bin: string; readonly dataHome: string; readonly stateHome: string },
): SxrIngestSettings {
  const bin = env[SXR_BIN_ENV]?.trim() || fallback.bin;
  const dataHome = env[SXR_DATA_HOME_ENV]?.trim() || fallback.dataHome;
  const stateHome = env[SXR_STATE_HOME_ENV]?.trim() || fallback.stateHome;
  const trustedEmitters = env[SXR_TRUSTED_EMITTERS_ENV]?.trim() || undefined;
  return { bin, dataHome, stateHome, ...(trustedEmitters ? { trustedEmitters } : {}) };
}

/** The observation id sxr-cli mints for an accepted occurrence: `interaction:` + sha256(occurrence)[0..24]. */
export function predictedObservationId(system: string, recordId: string): string {
  return `interaction:${createHash("sha256").update(`${system}:${recordId}`).digest("hex").slice(0, 24)}`;
}

// RFC 4122 URL namespace UUID, for the deterministic v5 declaration key below.
const URL_NAMESPACE = Uint8Array.from(Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex"));

function uuid5(namespace: Uint8Array, name: string): string {
  const digest = createHash("sha1").update(namespace).update(name, "utf8").digest();
  const bytes = Uint8Array.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const idPart = (value: string): string => value.replace(/[^A-Za-z0-9._-]/g, "-") || "unknown";

export interface CriterionObservationInput {
  readonly worldRef: string;
  readonly decisionId: string;
  readonly runId: string;
  readonly taskIdentity: string;
  /** The frozen admission binding (wire snake_case, as recorded on run.started). */
  readonly binding: {
    readonly criterion: { readonly identity: string };
    readonly criterion_digest: { readonly sha256: string };
    readonly invocation_id: string;
    readonly attempt_id: string;
    readonly approval_ref: string;
  };
  readonly instrumentIdentity: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly showing?: ContainmentShowing;
  readonly recordedAt: string;
}

export interface CriterionObservationCandidate {
  /** The NDJSON line handed to `observed ingest`. */
  readonly line: string;
  readonly envelope: Record<string, unknown>;
  readonly event: Record<string, unknown>;
  readonly references: Record<string, string>;
  readonly signed: boolean;
  readonly occurrenceId: string;
  readonly observationId: string;
  readonly recordId: string;
}

/**
 * Build the signed (or unsigned) observed-ingest candidate for one verifier measurement.
 * `expectation` is the approved criterion named as a question expectation (see below).
 */
export function buildCriterionObservationCandidate(
  input: CriterionObservationInput,
  signer: ObservationSigner | undefined,
): CriterionObservationCandidate {
  const { binding } = input;
  const semanticRef = "cognate-workbench::criterion-verifier";
  const caseId = `case-${idPart(input.runId)}`;
  const planItemId = idPart(binding.attempt_id);
  const episodeRef = `episode:${caseId}:${planItemId}:1@sha256:${binding.criterion_digest.sha256}`;
  const recordId = `criterion-verifier:${binding.attempt_id}`;
  const system = "cognate-workbench";
  // The pinned expectation is the approved criterion itself, named as an SXR question
  // expectation (the CEP schema requires expectation_refs to be question:/threshold: ids);
  // the approval reference that admits it rides the binding and our evidence record.
  const expectation = `question:${idPart(binding.criterion.identity)}`;
  const references: Record<string, string> = {
    expectation,
    criterion: binding.criterion.identity,
    run: input.runId,
    instrument: input.instrumentIdentity,
    invocation: binding.invocation_id,
    attempt: binding.attempt_id,
    ...(input.showing ? { showing: input.showing.id } : {}),
  };
  const eventWithoutEmitter: Record<string, unknown> = {
    world_ref: input.worldRef,
    semantic_ref: semanticRef,
    declaration_key: `concept:${uuid5(URL_NAMESPACE, semanticRef)}`,
    actor: { principal: "cognate-workbench-verifier-host", role: "verifier" },
    operation: "criterion.verify",
    resource: binding.criterion.identity,
    context: { case_id: caseId, plan_item_id: planItemId, episode_ref: episodeRef },
    correlation: { case_id: caseId, run_id: input.runId, episode_ref: episodeRef },
    authority: { decision_id: input.decisionId || "not_required" },
    outcome: { status: input.timedOut || input.exitCode !== 0 ? "failed" : "succeeded" },
    source: { system, record_id: recordId, sequence: 1, recorded_at: input.recordedAt },
    executor_provenance: "program",
    kind: "evaluated",
    expectation_refs: [expectation],
  };
  const { event, binding: referencesBinding } = signObservationCandidate(eventWithoutEmitter, references, signer);
  const envelope: Record<string, unknown> = {
    envelope_kind: "execution_trace",
    extensions: {
      "godspeed.interaction_event": event,
      "sxr.observation_references": references,
      ...(referencesBinding ? { [REFERENCES_BINDING_KEY]: referencesBinding } : {}),
    },
  };
  return {
    line: JSON.stringify(envelope),
    envelope,
    event,
    references,
    signed: Boolean(signer),
    occurrenceId: `${system}:${recordId}`,
    observationId: predictedObservationId(system, recordId),
    recordId,
  };
}

export interface SxrIngestOutcome {
  readonly status: "accepted" | "rejected" | "failed";
  readonly repoId?: string;
  readonly observationId: string;
  readonly qualified: boolean;
  readonly limitations: readonly string[];
  readonly signatureStatus?: string;
  readonly reason?: string;
  readonly position?: unknown;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});

export class SxrIngestCli {
  constructor(private readonly settings: SxrIngestSettings) {}

  private env(): Record<string, string> {
    return {
      XDG_DATA_HOME: this.settings.dataHome,
      XDG_STATE_HOME: this.settings.stateHome,
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/nonexistent",
    };
  }

  private async run(args: readonly string[], stdin?: string): Promise<{ code: number; out: string; err: string }> {
    // Every command is deadline-bounded: settlement awaits these inside its serial queue, so
    // a hung CLI would block every later settlement. On deadline the child is killed, output
    // collection is abandoned via the race, and the call rejects; in-deadline results are
    // returned byte-identically.
    const timeoutMs = this.settings.timeoutMs && this.settings.timeoutMs > 0 ? this.settings.timeoutMs : 30_000;
    const proc = Bun.spawn([this.settings.bin, ...args, "--json"], {
      env: this.env(),
      stdin: stdin === undefined ? "ignore" : "pipe",
      stdout: "pipe", stderr: "pipe",
    });
    if (stdin !== undefined && proc.stdin) {
      try { proc.stdin.write(stdin); proc.stdin.end(); } catch { /* a dead child rejects via the deadline below */ }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch { /* already gone */ }
        reject(new Error(`sxr ${args.slice(0, 2).join(" ")} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    try {
      const [out, err, code] = await Promise.race([
        Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
        deadline,
      ]);
      return { code, out, err };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async runJson(args: readonly string[]): Promise<Record<string, unknown>> {
    const { code, out, err } = await this.run(args);
    if (code !== 0) throw new Error(`sxr ${args.slice(0, 2).join(" ")} failed (${code}): ${err.trim().slice(0, 400)}`);
    try { return JSON.parse(out) as Record<string, unknown>; }
    catch { throw new Error(`sxr ${args.slice(0, 2).join(" ")} answered invalid JSON`); }
  }

  /** The repo enrolled at `root` (a git checkout), enrolling it once if needed. */
  async resolveRepo(root: string): Promise<string> {
    const path = await realpath(root);
    const listed = await this.runJson(["repo", "list"]);
    const repos = Array.isArray(listed.repos) ? listed.repos as { repo_id?: string; filesystem_path?: string }[] : [];
    const found = repos.find((r) => r.filesystem_path === path)?.repo_id;
    if (found) return found;
    const enrolled = await this.runJson(["repo", "enroll", path]);
    if (typeof enrolled.repo_id !== "string" || !enrolled.repo_id) throw new Error("sxr repo enroll returned no repo_id");
    return enrolled.repo_id;
  }

  /** Ingest one candidate line. A rejected candidate (exit 4 with a result row) is an outcome, not a throw. */
  async ingest(repoId: string, line: string, predictedObservationId: string): Promise<SxrIngestOutcome> {
    const args = ["observed", "ingest", "--repo", repoId, "--file", "-",
      ...(this.settings.trustedEmitters ? ["--trusted-emitters", this.settings.trustedEmitters] : [])];
    let code: number, out: string, err: string;
    try {
      ({ code, out, err } = await this.run(args, `${line}\n`));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: "failed", repoId, observationId: predictedObservationId, qualified: false,
        limitations: [message.includes("timed out") ? "ingest_timeout" : "ingest_failed"],
        reason: `sxr observed ingest failed: ${message}`.slice(0, 600),
      };
    }
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(out) as Record<string, unknown>; }
    catch {
      return {
        status: "failed", repoId, observationId: predictedObservationId, qualified: false,
        limitations: ["ingest_unparseable_response"],
        reason: `sxr observed ingest failed (${code}): ${err.trim().slice(0, 300) || out.trim().slice(0, 300)}`,
      };
    }
    const results = (obj(parsed.ingest).results ?? parsed.results) as Record<string, unknown>[] | undefined;
    const first = Array.isArray(results) ? obj(results[0]) : {};
    if (first.status === "accepted") {
      return {
        status: "accepted", repoId, observationId: predictedObservationId,
        qualified: first.qualified === true,
        limitations: Array.isArray(first.limitations) ? first.limitations.filter((x): x is string => typeof x === "string") : [],
        ...(typeof first.signature_status === "string" ? { signatureStatus: first.signature_status } : {}),
        ...(first.position !== undefined ? { position: first.position } : {}),
      };
    }
    if (first.status === "rejected") {
      return {
        status: "rejected", repoId, observationId: predictedObservationId, qualified: false,
        limitations: [],
        reason: `sxr rejected the observation candidate: ${typeof first.code === "string" ? first.code : "rejected"}${typeof first.reason === "string" ? ` — ${first.reason.slice(0, 300)}` : ""}`,
        ...(first.position !== undefined ? { position: first.position } : {}),
      };
    }
    return {
      status: "failed", repoId, observationId: predictedObservationId, qualified: false,
      limitations: ["ingest_no_result"],
      reason: `sxr observed ingest returned no result row (exit ${code}): ${err.trim().slice(0, 300) || out.trim().slice(0, 300)}`,
    };
  }
}
