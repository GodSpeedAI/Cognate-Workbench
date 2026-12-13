// SEA-Forge#147 slice 2 (coordinator rulings R1/R3/R4/R5, notes/cge-147-safemode.md): the WB
// OUTER safe-mode shell — the diagnostics + intent-queue surface served when the normal boot
// cannot open its store (`src/cli.ts` `start` falls back here instead of exiting). This module
// owns three file contracts in the data home (mode 0600, appends serialized in-process):
//
// 1. Audit journal `<home>/safe-mode-audit.jsonl` — one JSON object per line, append-only.
//    Line shapes (every line carries `record`, its own `id`, and `recorded_at`):
//      intent:         { record:"intent", id, recorded_at, kind, payload, operator }
//      replay-outcome: { record:"replay-outcome", id, recorded_at, refId, kind, outcome, detail? }
//    `refId` references the intent line's `id`; `outcome` is "replayed" | "refused" |
//    "needs-operator". Intent lines are immutable — replay appends outcome lines, never edits.
//    A malformed/torn line on read is surfaced (line number + reason) and skipped, never fatal.
//
//    SECRET RULE: `secret.put` and any credential-bearing payload are NEVER journaled raw. They
//    journal as a declaration `payload: { redacted: true, fields: [<field names only>] }` and
//    replay surfaces them as needs-operator (the operator completes them online). Detection:
//    kind === "secret.put" (fields = its top-level payload keys), otherwise any payload key at
//    any depth matching CREDENTIAL_KEY_RE (fields = the matching key names). Non-secret kinds
//    journal the full payload. The shell page renders summaries only (kind/id/time/outcome),
//    never payloads.
//
// 2. Crash counter `<home>/safe-mode-counter.json` — the OUTER truth when the store is
//    unreadable (the store fold in safeMode.ts stays the inner truth; never conflated). SHARED
//    CONTRACT with sea-rs (PR #245, `crates/sea-forge-godspeed/src/config.rs` `SafeModeCounter`):
//      { count: <u64 number>, last_attempt_at: <RFC3339 string>, last_failure: <string> }
//    All three fields are REQUIRED in every emitted file; `last_failure` is "" when no failure
//    has been recorded yet (the timestamp lives in `last_attempt_at` — there is no nested `at`).
//    The sea-rs `godspeed safe-mode` counterpart uses this identical shape in the SEA cell root
//    and godspeed doctor reads WB counters (home via `COGNATE_WORKBENCH_HOME`) against it — a
//    different emitted shape reads as malformed/broken there. Doctor reads count/metadata only,
//    never the journal contents. `count` increments once per failed boot the outer shell catches
//    (cli.ts). A malformed counter file resets to count 1 on the next failure (the failure is
//    still recorded, never a crash). Legacy WB files (`last_failure: {at,message} | null`,
//    `last_attempt_at: null`, pre-alignment) are tolerated on READ only — every write replaces
//    them with the contract shape above.
//
// 3. Replay (R4): on the next successful boot, after the service publishes (`src/server.ts`),
//    unreplayed non-secret intents drain through NORMAL capability invokes with
//    `idempotencyKey` = the journal entry id; secret declarations are not executed. Each drained
//    intent gets a replay-outcome line. Failures are recorded per entry and never block boot.
//
// Fail-closed posture (R3): the shell serves diagnostics + the intent queue ONLY — no capability
// execution, no store writes, loopback bind with the server's Host/Origin guard. Only
// OUTER_REPAIR_KINDS may be queued; anything else is refused at submit (and not journaled).
//
// Slice 3 (#147, R3/R7): the allowlist is enforced at the capability-ADMISSION seam for the
// offline contexts only — intent acceptance (`appendSafeModeIntent`, incl. programmatic callers
// bypassing shell POST) and the boot-replay invoke (`withOuterSafeModeAdmissionGate`, wrapped
// solely around the replay drain in `src/server.ts`). The gate is opt-in by construction: the
// normal online invoke path never wraps it, so online behaviour (governance off or sea-forge)
// is unchanged. Refusals are typed (`OuterSafeModeRefusalError`, code
// `outer_safemode_kind_not_allowlisted`), fail-closed regardless of governance mode, journal
// nothing as an executable intent, and invoke nothing. `readOuterSafeModeStatus` is the
// inspectable A4 surface (governance mode, shell state, queued/outcome counts, refusal shape —
// never payloads).
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { loopbackRefusal } from "../loopbackGuard.ts";

/** The repair intents the outer shell will queue (R3). Exact capability ids as registered in
 *  `src/server.ts` GRANTED_CAPABILITIES / domain anchors: `experts.restore` (ExpertsService),
 *  `capability.bundle.suspend|deactivate` (capabilityBundles), `secret.put` (secretPut),
 *  `provider.*` (provider.delete/list/activate/test — providerManage/providerSwitch), and
 *  `config.file.apply` (configFile). Nothing else is ever queued or replayed from the journal. */
export const OUTER_REPAIR_KINDS = [
  "experts.restore",
  "capability.bundle.suspend",
  "capability.bundle.deactivate",
  "secret.put",
  "provider.delete",
  "provider.list",
  "provider.activate",
  "provider.test",
  "config.file.apply",
] as const;
export type OuterRepairKind = (typeof OUTER_REPAIR_KINDS)[number];

export const isOuterRepairKind = (kind: string): kind is OuterRepairKind =>
  (OUTER_REPAIR_KINDS as readonly string[]).includes(kind);

/** Slice 3: the named refusal for a kind outside the offline allowlist. Typed and fail-closed
 *  regardless of governance mode (R7: allowlist/queue-based, no tier enum). */
export const OUTER_SAFEMODE_REFUSAL_CODE = "outer_safemode_kind_not_allowlisted";

/** The inspectable refusal shape: code/message/allowlist only — never a payload or secret. */
export interface OuterSafeModeRefusalShape {
  readonly code: typeof OUTER_SAFEMODE_REFUSAL_CODE;
  readonly message: string;
  readonly allowlist: readonly OuterRepairKind[];
}

export function outerSafeModeRefusalShape(): OuterSafeModeRefusalShape {
  return {
    code: OUTER_SAFEMODE_REFUSAL_CODE,
    message: "kind is not in the outer safe-mode allowlist; offline admission refuses it fail-closed regardless of governance mode",
    allowlist: OUTER_REPAIR_KINDS,
  };
}

export class OuterSafeModeRefusalError extends Error {
  readonly code = OUTER_SAFEMODE_REFUSAL_CODE;
  constructor(
    readonly kind: string,
    readonly allowlist: readonly OuterRepairKind[] = OUTER_REPAIR_KINDS,
  ) {
    super(`outer safe-mode admission refused: ${kind} is not in the outer safe-mode allowlist`);
    this.name = "OuterSafeModeRefusalError";
  }
}

/** The admission assertion. Callers invoke it ONLY in offline contexts (outer-shell intent
 *  acceptance, boot replay); the online invoke path never calls it. */
export function assertOuterRepairKindAdmitted(kind: string): asserts kind is OuterRepairKind {
  if (!isOuterRepairKind(kind)) throw new OuterSafeModeRefusalError(kind);
}

export const SAFE_MODE_AUDIT_FILE = "safe-mode-audit.jsonl";
export const SAFE_MODE_COUNTER_FILE = "safe-mode-counter.json";

export const safeModeAuditPath = (home: string): string => join(home, SAFE_MODE_AUDIT_FILE);
export const safeModeCounterPath = (home: string): string => join(home, SAFE_MODE_COUNTER_FILE);

export interface SafeModeIntent {
  readonly record: "intent";
  readonly id: string;
  readonly recorded_at: string;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly operator: string;
}

export type SafeModeReplayOutcomeKind = "replayed" | "refused" | "needs-operator";

export interface SafeModeReplayOutcome {
  readonly record: "replay-outcome";
  readonly id: string;
  readonly recorded_at: string;
  /** The intent entry id this outcome settles. */
  readonly refId: string;
  readonly kind: string;
  readonly outcome: SafeModeReplayOutcomeKind;
  /** Sanitized failure text for "refused" (never a secret value: secret intents never invoke). */
  readonly detail?: string;
}

/** The shared crash-counter contract (sea-rs PR #245 `SafeModeCounter`): all fields required,
 *  `last_failure` is "" when no failure has been recorded yet. */
export interface SafeModeCrashCounter {
  readonly count: number;
  readonly last_attempt_at: string;
  readonly last_failure: string;
}

export interface SafeModeJournal {
  readonly intents: readonly SafeModeIntent[];
  readonly outcomes: readonly SafeModeReplayOutcome[];
  /** Lines that did not parse/validate, by 1-based line number. Surfaced, never fatal. */
  readonly malformed: readonly { readonly line: number; readonly reason: string }[];
}

/** One intent with its replay state, for the diagnostics page and `GET /intents`. Summaries carry
 *  kind/id/time/outcome/operator only — never payloads. */
export interface SafeModeJournalSummary {
  readonly id: string;
  readonly kind: string;
  readonly recorded_at: string;
  readonly operator: string;
  readonly outcome: SafeModeReplayOutcomeKind | "queued";
}

export function summarizeSafeModeJournal(journal: SafeModeJournal): SafeModeJournalSummary[] {
  const latest = new Map<string, SafeModeReplayOutcomeKind>();
  for (const outcome of journal.outcomes) latest.set(outcome.refId, outcome.outcome);
  return journal.intents.map((intent) => ({
    id: intent.id,
    kind: intent.kind,
    recorded_at: intent.recorded_at,
    operator: intent.operator,
    outcome: latest.get(intent.id) ?? "queued",
  }));
}

export interface OuterSafeModeOutcomeCounts {
  readonly queued: number;
  readonly replayed: number;
  readonly refused: number;
  readonly needsOperator: number;
}

/** Per-intent latest-outcome counts (the same settlements `summarizeSafeModeJournal` reports). */
export function summarizeOuterSafeModeOutcomes(summaries: readonly SafeModeJournalSummary[]): OuterSafeModeOutcomeCounts {
  const counts: { queued: number; replayed: number; refused: number; needsOperator: number } = { queued: 0, replayed: 0, refused: 0, needsOperator: 0 };
  for (const summary of summaries) {
    if (summary.outcome === "queued") counts.queued++;
    else if (summary.outcome === "replayed") counts.replayed++;
    else if (summary.outcome === "refused") counts.refused++;
    else counts.needsOperator++;
  }
  return { ...counts };
}

/** The inspectable A4 status: governance mode, outer-shell state, queued/outcome counts, the
 *  crash counter, and the refusal shape. Summaries only — never payloads or secrets. */
export interface OuterSafeModeStatus {
  readonly governanceMode: "off" | "sea-forge";
  readonly outerShell: "active" | "inactive";
  readonly queuedIntents: number;
  readonly outcomes: OuterSafeModeOutcomeCounts;
  readonly malformedLines: number;
  readonly crashCounter: SafeModeCrashCounter | null;
  readonly refusal: OuterSafeModeRefusalShape;
  /** True only when the journal/counter could not be read at all (counts zeroed, never guessed). */
  readonly unavailable?: boolean;
}

export async function readOuterSafeModeStatus(
  home: string,
  options: { readonly governanceMode: "off" | "sea-forge"; readonly outerShell: "active" | "inactive" },
): Promise<OuterSafeModeStatus> {
  const refusal = outerSafeModeRefusalShape();
  const zeroed: OuterSafeModeOutcomeCounts = { queued: 0, replayed: 0, refused: 0, needsOperator: 0 };
  try {
    const journal = await readSafeModeJournal(home);
    const outcomes = summarizeOuterSafeModeOutcomes(summarizeSafeModeJournal(journal));
    return {
      governanceMode: options.governanceMode,
      outerShell: options.outerShell,
      queuedIntents: outcomes.queued,
      outcomes,
      malformedLines: journal.malformed.length,
      crashCounter: await readSafeModeCounterForStatus(home),
      refusal,
    };
  } catch {
    return {
      governanceMode: options.governanceMode,
      outerShell: options.outerShell,
      queuedIntents: 0,
      outcomes: zeroed,
      malformedLines: 0,
      crashCounter: null,
      refusal,
      unavailable: true,
    };
  }
}

// In-process serialization for journal appends and counter read-modify-write. Cross-process
// writers (slice 4's `godspeed safe-mode`) append whole lines / rename whole files, so the
// worst case across processes is a lost counter increment — diagnostic only, by design (R5).
let fileChain: Promise<unknown> = Promise.resolve();
const serialized = <T>(run: () => Promise<T>): Promise<T> => {
  const next = fileChain.then(run, run);
  fileChain = next;
  return next;
};

const sanitizeDetail = (value: string, max = 300): string =>
  value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

const sanitizeOperator = (value: string | undefined): string => {
  const candidate = (value ?? process.env.USER ?? process.env.USERNAME ?? "operator").replace(/[\u0000-\u001f\u007f]/g, "");
  return candidate.trim().slice(0, 80) || "operator";
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `secret.put` is credential-bearing by kind; every other kind is credential-bearing when a
 *  payload key at any depth names a credential. Fail-safe direction: over-redaction queues a
 *  needs-operator declaration instead of ever journaling a value. */
const CREDENTIAL_KEY_RE = /(secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|credential|token)/i;

function credentialFields(payload: Record<string, unknown>): string[] {
  const fields: string[] = [];
  const seen = new Set<string>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
    } else if (isPlainObject(value)) {
      for (const [key, item] of Object.entries(value)) {
        if (CREDENTIAL_KEY_RE.test(key) && !seen.has(key)) {
          seen.add(key);
          fields.push(key);
        }
        walk(item);
      }
    }
  };
  walk(payload);
  return fields;
}

/** What actually gets journaled for an intent (see the SECRET RULE above). */
export function journalPayloadFor(
  kind: string,
  payload: Record<string, unknown>,
): { readonly stored: Record<string, unknown>; readonly redacted: boolean; readonly fields: readonly string[] } {
  if (kind === "secret.put") {
    const fields = Object.keys(payload);
    return { stored: { redacted: true, fields }, redacted: true, fields };
  }
  const fields = credentialFields(payload);
  if (fields.length > 0) return { stored: { redacted: true, fields }, redacted: true, fields };
  return { stored: payload, redacted: false, fields: [] };
}

const isRedactedDeclaration = (payload: Record<string, unknown>): boolean =>
  payload.redacted === true && Array.isArray(payload.fields);

/** Append one JSON line durably: 0600 from creation, chmod-enforced, file synced before close. */
async function appendJournalLine(home: string, line: SafeModeIntent | SafeModeReplayOutcome): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const path = safeModeAuditPath(home);
  const handle = await open(path, "a", 0o600);
  try {
    await handle.chmod(0o600);
    await handle.write(`${JSON.stringify(line)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Queue one repair intent — the offline intent-acceptance admission seam. Unknown kinds are
 *  refused with the typed slice-3 refusal (never journaled, nothing invoked), whoever calls:
 *  the shell POST and programmatic callers alike. */
export function appendSafeModeIntent(
  home: string,
  input: { readonly kind: string; readonly payload?: unknown; readonly operator?: string },
): Promise<SafeModeIntent> {
  if (!isOuterRepairKind(input.kind)) {
    return Promise.reject(new OuterSafeModeRefusalError(input.kind));
  }
  const payload = input.payload ?? {};
  if (!isPlainObject(payload)) {
    return Promise.reject(new Error(`${input.kind}: payload must be a JSON object`));
  }
  const entry: SafeModeIntent = {
    record: "intent",
    id: randomUUID(),
    recorded_at: new Date().toISOString(),
    kind: input.kind,
    payload: journalPayloadFor(input.kind, payload).stored,
    operator: sanitizeOperator(input.operator),
  };
  return serialized(async () => {
    await appendJournalLine(home, entry);
    return entry;
  });
}

function appendReplayOutcome(
  home: string,
  outcome: Omit<SafeModeReplayOutcome, "id" | "recorded_at">,
): Promise<SafeModeReplayOutcome> {
  const entry: SafeModeReplayOutcome = {
    ...outcome,
    id: randomUUID(),
    recorded_at: new Date().toISOString(),
  };
  return serialized(async () => {
    await appendJournalLine(home, entry);
    return entry;
  });
}

const asIntent = (value: unknown): SafeModeIntent | undefined => {
  if (!isPlainObject(value) || value.record !== "intent") return undefined;
  if (typeof value.id !== "string" || typeof value.kind !== "string" || typeof value.recorded_at !== "string" || typeof value.operator !== "string") return undefined;
  if (!isPlainObject(value.payload)) return undefined;
  return { record: "intent", id: value.id, recorded_at: value.recorded_at, kind: value.kind, payload: value.payload, operator: value.operator };
};

const asOutcome = (value: unknown): SafeModeReplayOutcome | undefined => {
  if (!isPlainObject(value) || value.record !== "replay-outcome") return undefined;
  if (typeof value.id !== "string" || typeof value.recorded_at !== "string" || typeof value.refId !== "string" || typeof value.kind !== "string") return undefined;
  if (value.outcome !== "replayed" && value.outcome !== "refused" && value.outcome !== "needs-operator") return undefined;
  return {
    record: "replay-outcome",
    id: value.id,
    recorded_at: value.recorded_at,
    refId: value.refId,
    kind: value.kind,
    outcome: value.outcome,
    ...(typeof value.detail === "string" ? { detail: value.detail } : {}),
  };
};

/** Read and validate the journal. Malformed/torn lines are collected with their line numbers and
 *  skipped — a crash mid-append (the exact failure this file exists for) can never wedge boot. */
export async function readSafeModeJournal(home: string): Promise<SafeModeJournal> {
  const intents: SafeModeIntent[] = [];
  const outcomes: SafeModeReplayOutcome[] = [];
  const malformed: { line: number; reason: string }[] = [];
  const path = safeModeAuditPath(home);
  if (!existsSync(path)) return { intents, outcomes, malformed };
  const text = await readFile(path, "utf8");
  const lines = text.split("\n");
  lines.forEach((raw, index) => {
    const line = index + 1;
    if (raw.trim() === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      malformed.push({ line, reason: "unparseable JSON (torn append?)" });
      return;
    }
    const intent = asIntent(parsed);
    if (intent) {
      intents.push(intent);
      return;
    }
    const outcome = asOutcome(parsed);
    if (outcome) {
      outcomes.push(outcome);
      return;
    }
    malformed.push({ line, reason: "not a valid intent/replay-outcome record" });
  });
  return { intents, outcomes, malformed };
}

/** Parse a counter file. Contract shape first; legacy WB tolerances on read only: a
 *  `{at,message}` object last_failure contributes its message, null/missing becomes "". */
const asCounter = (value: unknown): SafeModeCrashCounter | undefined => {
  if (!isPlainObject(value) || typeof value.count !== "number" || !Number.isFinite(value.count)) return undefined;
  const failure = typeof value.last_failure === "string"
    ? value.last_failure
    : isPlainObject(value.last_failure) && typeof value.last_failure.message === "string"
      ? value.last_failure.message
      : "";
  return {
    count: value.count,
    last_attempt_at: typeof value.last_attempt_at === "string" ? value.last_attempt_at : "",
    last_failure: failure,
  };
};

/**
 * Status-path counter read: absent file is a valid null, but a PRESENT counter that cannot
 * be read or interpreted throws — the status reader routes that to `unavailable` instead of
 * silently reporting "no counter" (review fix; the writer path below keeps its tolerant
 * malformed-resets-to-1 semantics via `readSafeModeCounter`).
 */
async function readSafeModeCounterForStatus(home: string): Promise<SafeModeCrashCounter | null> {
  const path = safeModeCounterPath(home);
  if (!existsSync(path)) return null;
  const parsed = asCounter(JSON.parse(await readFile(path, "utf8")) as unknown);
  if (parsed === undefined) throw new Error(`safe-mode counter at ${path} is malformed`);
  return parsed;
}

/** The crash counter, or null when absent/malformed (diagnostic only — never throws). */
export async function readSafeModeCounter(home: string): Promise<SafeModeCrashCounter | null> {
  const path = safeModeCounterPath(home);
  if (!existsSync(path)) return null;
  try {
    return asCounter(JSON.parse(await readFile(path, "utf8")) as unknown) ?? null;
  } catch {
    return null;
  }
}

/** Record one failed boot in the outer-shell catch (cli.ts): increment + atomic replace
 *  (temp file in the same directory, synced, renamed over; 0600 throughout). A malformed prior
 *  counter resets to 1 — the failure is still recorded. */
export function recordSafeModeBootFailure(home: string, failure: string): Promise<SafeModeCrashCounter> {
  return serialized(async () => {
    const prior = await readSafeModeCounter(home);
    const now = new Date().toISOString();
    const counter: SafeModeCrashCounter = {
      count: (prior?.count ?? 0) + 1,
      last_attempt_at: now,
      last_failure: sanitizeDetail(failure),
    };
    await mkdir(home, { recursive: true, mode: 0o700 });
    const path = safeModeCounterPath(home);
    const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
    const handle = await open(tmp, "w", 0o600);
    try {
      await handle.write(`${JSON.stringify(counter)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(tmp, path);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
    // Best-effort directory sync so the rename itself is durable (unsupported on some platforms).
    try {
      const dir = await open(dirname(path), "r");
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    } catch {
      // directory sync unavailable here; the file sync above still bounds the loss window
    }
    return counter;
  });
}

export type SafeModeReplayInvoke = (
  kind: string,
  payload: Record<string, unknown>,
  idempotencyKey: string,
) => Promise<unknown>;

/** Slice 3: the capability-admission gate for the boot-replay context. Wrapping an invoke with
 *  this is the ONLY place the offline allowlist binds the normal invoke path — callers opt in
 *  explicitly (server.ts wraps solely the replay drain). Unwrapped (online) invokes are
 *  byte-behaviour-identical to before: this wrapper simply does not exist there. A
 *  non-allowlisted kind is refused typed, before the underlying invoke is reached. */
export function withOuterSafeModeAdmissionGate(invoke: SafeModeReplayInvoke): SafeModeReplayInvoke {
  return async (kind, payload, idempotencyKey) => {
    assertOuterRepairKindAdmitted(kind);
    return invoke(kind, payload, idempotencyKey);
  };
}

export interface SafeModeReplaySummary {
  readonly replayed: number;
  readonly refused: number;
  readonly needsOperator: number;
  /** Intents already carrying an outcome line — not re-executed. */
  readonly skipped: number;
  readonly malformed: number;
}

/** R4 drain: every unreplayed non-secret intent in journal order goes through the normal invoke
 *  seam with `idempotencyKey` = its entry id; secret declarations append a needs-operator outcome
 *  without executing. Outcome lines make a later drain a no-op; if an outcome append fails, the
 *  same idempotencyKey makes the retry safe. A refused (unknown-kind) journal line — writable
 *  only by hand-editing the file — appends a refused outcome instead of invoking. */
export async function replaySafeModeIntents(home: string, invoke: SafeModeReplayInvoke): Promise<SafeModeReplaySummary> {
  const journal = await readSafeModeJournal(home);
  const settled = new Set(journal.outcomes.map((o) => o.refId));
  let replayed = 0;
  let refused = 0;
  let needsOperator = 0;
  let skipped = 0;
  for (const intent of journal.intents) {
    if (settled.has(intent.id)) {
      skipped++;
      continue;
    }
    // Slice 3: the allowlist binds BEFORE the redaction branch — a hand-edited non-allowlisted
    // line (even one shaped like a redacted declaration) is refused, never needs-operator and
    // never invoked. The refusal journals as a refused outcome per slice-2 semantics; the
    // intent line itself is never rewritten.
    if (!isOuterRepairKind(intent.kind)) {
      await appendReplayOutcome(home, { record: "replay-outcome", refId: intent.id, kind: intent.kind, outcome: "refused", detail: `${OUTER_SAFEMODE_REFUSAL_CODE}: kind is not in the outer safe-mode allowlist` });
      refused++;
      continue;
    }
    if (isRedactedDeclaration(intent.payload)) {
      await appendReplayOutcome(home, { record: "replay-outcome", refId: intent.id, kind: intent.kind, outcome: "needs-operator", detail: "credential-bearing repair declared offline; complete it online" });
      needsOperator++;
      continue;
    }
    try {
      await invoke(intent.kind, intent.payload, intent.id);
      await appendReplayOutcome(home, { record: "replay-outcome", refId: intent.id, kind: intent.kind, outcome: "replayed" });
      replayed++;
    } catch (error) {
      await appendReplayOutcome(home, {
        record: "replay-outcome",
        refId: intent.id,
        kind: intent.kind,
        outcome: "refused",
        detail: sanitizeDetail(error instanceof Error ? error.message : String(error), 200),
      });
      refused++;
    }
  }
  return { replayed, refused, needsOperator, skipped, malformed: journal.malformed.length };
}

// ---- the diagnostics shell (loopback only; diagnostics + intent queue, nothing else) ----

export interface OuterSafeModeCheck {
  readonly label: string;
  readonly value: string;
  readonly ok: boolean;
}

export interface OuterSafeModeShell {
  readonly url: string;
  readonly port: number;
  stop(): Promise<void>;
}

const escapeHtml = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

const hardenedHeaders = (headers: Record<string, string> = {}): Record<string, string> => ({
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  ...headers,
});

function diagnosticsPage(input: {
  readonly failure: string;
  readonly governanceMode: "off" | "sea-forge";
  readonly checks: readonly OuterSafeModeCheck[];
  readonly checksError?: string;
  readonly counter: SafeModeCrashCounter | null;
  readonly summaries: readonly SafeModeJournalSummary[];
  readonly malformed: readonly { readonly line: number; readonly reason: string }[];
  readonly journalError?: string;
}): string {
  const counts = summarizeOuterSafeModeOutcomes(input.summaries);
  const refusal = outerSafeModeRefusalShape();
  const checks = input.checksError
    ? `<p>doctor checks unavailable: ${escapeHtml(input.checksError)}</p>`
    : `<table><tbody>${input.checks.map((check) => `<tr><td>${check.ok ? "ok" : "FAIL"}</td><td>${escapeHtml(check.label)}</td><td>${escapeHtml(check.value)}</td></tr>`).join("")}</tbody></table>`;
  const counter = input.counter
    ? `<p>Failed boots recorded in the outer crash counter: <strong>${input.counter.count}</strong> (last attempt ${escapeHtml(input.counter.last_attempt_at || "unknown")}${input.counter.last_failure ? `, last failure: ${escapeHtml(input.counter.last_failure)}` : ""}).</p>`
    : `<p>No outer crash counter file yet.</p>`;
  const queued = input.summaries.filter((s) => s.outcome === "queued").length;
  const journal = input.journalError
    ? `<p>journal unavailable: ${escapeHtml(input.journalError)}</p>`
    : `<p>${queued} intent(s) queued for replay on the next successful boot.${input.malformed.length > 0 ? ` ${input.malformed.length} malformed journal line(s) skipped (lines ${input.malformed.map((m) => m.line).join(", ")}).` : ""}</p>
<table><thead><tr><th>recorded</th><th>kind</th><th>id</th><th>operator</th><th>outcome</th></tr></thead><tbody>${
        input.summaries.length === 0
          ? `<tr><td colspan="5">no intents queued</td></tr>`
          : input.summaries.map((s) => `<tr><td>${escapeHtml(s.recorded_at)}</td><td>${escapeHtml(s.kind)}</td><td>${escapeHtml(s.id)}</td><td>${escapeHtml(s.operator)}</td><td>${escapeHtml(s.outcome)}</td></tr>`).join("")
      }</tbody></table>`;
  const options = OUTER_REPAIR_KINDS.map((kind) => `<option value="${kind}">${kind}</option>`).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Workbench outer safe mode</title>
<style>body{font-family:system-ui,sans-serif;margin:2rem;max-width:60rem}table{border-collapse:collapse;margin:1rem 0}td,th{border:1px solid #999;padding:.3rem .6rem;text-align:left}textarea{width:100%;height:6rem}</style>
</head><body>
<h1>Cognate Workbench — outer safe mode</h1>
<p>The normal server failed to boot, so this diagnostics shell is serving instead of the Workbench.
It can show diagnostics and queue repair intents only: nothing executes here, and no store is written.</p>
<p><strong>Boot failure:</strong> ${escapeHtml(input.failure)}</p>
<h2>Safe-mode status</h2>
<p><strong>Outer safe mode: ACTIVE.</strong> The inner (store-fold) status is unreadable — the store is why we are here.</p>
<p>Governance mode: <strong>${escapeHtml(input.governanceMode)}</strong>. Intents: ${counts.queued} queued, ${counts.replayed} replayed, ${counts.refused} refused, ${counts.needsOperator} needs-operator.</p>
<p>Offline admission refusal: <code>${escapeHtml(refusal.code)}</code> — ${escapeHtml(refusal.message)}. Allowlist: ${escapeHtml(refusal.allowlist.join(", "))}.</p>
${counter}
<h2>Doctor checks</h2>
${checks}
<h2>Repair intent journal</h2>
${journal}
<h2>Queue a repair intent</h2>
<p>Intents replay through the normal capability invokes on the next successful boot. Credential-bearing
repairs (secret.put, keys) are recorded as redacted declarations only — complete those online.</p>
<form method="post" action="/intents">
<label>Kind <select name="kind">${options}</select></label><br>
<label>Operator <input name="operator" value="operator"></label><br>
<label>Payload (JSON) <textarea name="payload">{}</textarea></label><br>
<button type="submit">Queue intent</button>
</form>
</body></html>
`;
}

/** Serve the outer diagnostics shell on loopback. Binds the configured port; if it is occupied
 *  (e.g. the failed boot bound it before dying), falls back to an ephemeral loopback port so the
 *  diagnostics stay reachable — the returned `url`/`port` always name the actual listener. */
export async function startOuterSafeModeShell(options: {
  readonly home: string;
  readonly port: number;
  readonly failure: string;
  readonly governanceMode?: "off" | "sea-forge";
  readonly collectChecks: () => Promise<readonly OuterSafeModeCheck[]>;
}): Promise<OuterSafeModeShell> {
  const { home, failure, collectChecks } = options;
  const governanceMode = options.governanceMode ?? "off";

  const renderPage = async (): Promise<string> => {
    let checks: readonly OuterSafeModeCheck[] = [];
    let checksError: string | undefined;
    try {
      checks = await collectChecks();
    } catch (error) {
      checksError = sanitizeDetail(error instanceof Error ? error.message : String(error), 200);
    }
    let summaries: SafeModeJournalSummary[] = [];
    let malformed: SafeModeJournal["malformed"] = [];
    let journalError: string | undefined;
    try {
      const journal = await readSafeModeJournal(home);
      summaries = summarizeSafeModeJournal(journal);
      malformed = journal.malformed;
    } catch (error) {
      journalError = sanitizeDetail(error instanceof Error ? error.message : String(error), 200);
    }
    const counter = await readSafeModeCounter(home).catch(() => null);
    return diagnosticsPage({ failure, governanceMode, checks, checksError, counter, summaries, malformed, journalError });
  };

  const serve = (port: number): OuterSafeModeShell => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      maxRequestBodySize: 1024 * 1024,
      async fetch(request) {
        const refusal = loopbackRefusal(request.headers);
        if (refusal) return new Response(refusal.reason, { status: refusal.status, headers: hardenedHeaders() });
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/") {
          return new Response(await renderPage(), {
            headers: hardenedHeaders({
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
              "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
            }),
          });
        }
        if (request.method === "GET" && url.pathname === "/health") {
          const journal = await readSafeModeJournal(home).catch(() => undefined);
          const queued = journal ? summarizeSafeModeJournal(journal).filter((s) => s.outcome === "queued").length : undefined;
          return Response.json(
            { ok: false, outerSafeMode: true, safeMode: "outer", ...(queued !== undefined ? { queuedIntents: queued } : {}) },
            { status: 503, headers: hardenedHeaders() },
          );
        }
        if (request.method === "GET" && url.pathname === "/status") {
          const status = await readOuterSafeModeStatus(home, { governanceMode, outerShell: "active" });
          return Response.json({ ...status, refusal: { ...status.refusal, allowlist: [...status.refusal.allowlist] } }, { headers: hardenedHeaders() });
        }
        if (request.method === "GET" && url.pathname === "/intents") {
          const journal = await readSafeModeJournal(home).catch(() => undefined);
          if (!journal) return Response.json({ error: "journal_unreadable" }, { status: 500, headers: hardenedHeaders() });
          return Response.json(
            { intents: summarizeSafeModeJournal(journal), malformed: journal.malformed },
            { headers: hardenedHeaders() },
          );
        }
        if (request.method === "POST" && url.pathname === "/intents") {
          // Stricter than loopbackRefusal for the one mutating route: the main server needs a
          // session bearer a foreign page cannot mint, but the shell has no sessions (the store is
          // down). So a browser Origin must be THIS shell's own origin exactly — a page served by
          // any other loopback service (Origin http://localhost:<other-port> passes the generic
          // loopback guard) cannot queue an intent that replays as the operator. Non-browser
          // callers send no Origin and are the same-OS-user boundary the home's 0700/0600 already assumes.
          const origin = request.headers.get("origin");
          if (origin !== null) {
            const allowed = new Set([`http://${url.host}`, `http://127.0.0.1:${server.port}`, `http://localhost:${server.port}`]);
            if (!allowed.has(origin)) return new Response("forbidden: foreign Origin", { status: 403, headers: hardenedHeaders() });
          }
          const contentType = request.headers.get("content-type") ?? "";
          let kind: unknown;
          let payload: unknown = {};
          let operator: unknown;
          let formEncoded = false;
          try {
            if (contentType.includes("application/x-www-form-urlencoded")) {
              formEncoded = true;
              const form = new URLSearchParams(await request.text());
              kind = form.get("kind");
              operator = form.get("operator") ?? undefined;
              const raw = form.get("payload") ?? "{}";
              payload = JSON.parse(raw) as unknown;
            } else if (contentType.includes("application/json") || contentType === "") {
              const body = (await request.json()) as Record<string, unknown>;
              kind = body.kind;
              payload = body.payload ?? {};
              operator = body.operator;
            } else {
              return Response.json({ error: "unsupported_media_type" }, { status: 415, headers: hardenedHeaders() });
            }
          } catch {
            return Response.json({ error: "invalid_body" }, { status: 400, headers: hardenedHeaders() });
          }
          if (typeof kind !== "string" || !isOuterRepairKind(kind)) {
            const refusal = new OuterSafeModeRefusalError(typeof kind === "string" ? kind : "");
            return Response.json(
              { error: OUTER_SAFEMODE_REFUSAL_CODE, code: OUTER_SAFEMODE_REFUSAL_CODE, kind: typeof kind === "string" ? kind : null, message: refusal.message, allowlist: [...OUTER_REPAIR_KINDS] },
              { status: 400, headers: hardenedHeaders() },
            );
          }
          if (!isPlainObject(payload)) {
            return Response.json({ error: "invalid_payload", message: "payload must be a JSON object" }, { status: 400, headers: hardenedHeaders() });
          }
          try {
            const entry = await appendSafeModeIntent(home, {
              kind,
              payload,
              operator: typeof operator === "string" ? operator : undefined,
            });
            const redacted = isRedactedDeclaration(entry.payload);
            if (formEncoded) return new Response(null, { status: 303, headers: hardenedHeaders({ location: "/" }) });
            return Response.json(
              { id: entry.id, kind: entry.kind, recorded: true, redacted },
              { status: 202, headers: hardenedHeaders() },
            );
          } catch (error) {
            return Response.json(
              { error: "journal_write_failed", message: sanitizeDetail(error instanceof Error ? error.message : String(error), 200) },
              { status: 500, headers: hardenedHeaders() },
            );
          }
        }
        return new Response("not found", { status: 404, headers: hardenedHeaders() });
      },
    });
    const actualPort = server.port ?? port;
    return {
      url: `http://127.0.0.1:${actualPort}`,
      port: actualPort,
      stop: async () => {
        server.stop(true);
      },
    };
  };

  try {
    return serve(options.port);
  } catch {
    // Configured port occupied (the crashed boot may have bound it): ephemeral loopback, documented
    // in the caller's log via the returned url.
    return serve(0);
  }
}
