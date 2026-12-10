// SLP: one place that decides whether a folded event may establish authoritative state.
//
// Every projection that derives authority-critical state (a Task binding, a workspace, a model config, a plan
// decision) is wrapped once, at registration, by `withEstablishmentAuthority`. A projection added to the list
// without a declaration fails the conformance test, so a new projection cannot silently escape the invariant —
// the check is not copied into nineteen `apply` functions that a new one can forget.
//
// The rule, from the settled design (§"Nothing is trusted for having been replayed"):
//
//   decision / enforcement  the runtime recorded that this event may establish. Fold it; it is authoritative.
//   legacy                  no producer can be established from what the runtime recorded (a store written before
//                           the field existed, or before enforcement was turned on). Its rows REMAIN so the app
//                           keeps working, they are counted as legacy provenance, and they satisfy no security
//                           predicate. Dropping them would silently delete legitimate historical state.
//   claim                   the policy refused establishment. Never folded: an assertion, not authority.
//   undefined               no authority context at all. Never folded: missing context is not permission.
//
// Standing is what the runtime wrote from provenance the emitter cannot choose; no payload field is consulted here.
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import type { Projection } from "@godspeedai/cognate-projections";

export type { Projection };

/** The standing classes the runtime stamps when a validated producer may establish the event's meaning. */
export const ESTABLISHING_STANDINGS: ReadonlySet<string> = new Set(["decision", "enforcement"]);

/** What a standing permits, in the vocabulary of the design's standing table. */
export type EstablishmentOutcome = "establish" | "legacy" | "refuse";

export function establishmentOutcome(standing: string | undefined): EstablishmentOutcome {
  if (standing !== undefined && ESTABLISHING_STANDINGS.has(standing)) return "establish";
  if (standing === "legacy") return "legacy";
  return "refuse";
}

/**
 * SLP vertical, check (b): the runtime's recorded `event.establish` decision, consumed — never invented here.
 *
 * In Cognate 0.16 the append seam encodes that decision in `standing` itself (`decision` = establishment
 * allowed, `claim` = refused, `enforcement` = runtime-origin, `legacy` = no decision was made). A runtime that
 * records the decision explicitly in event metadata (the runtime-admission release in flight) must also be
 * honoured: an explicit recorded refusal blocks establishment even when standing alone would pass check (a).
 * Absence of any such field falls back to the 0.16 encoding above — this rule creates no second authorization
 * system and grants nothing the runtime did not record.
 */
const RECORDED_ESTABLISH_KEYS = ["establish", "eventEstablish", "establishment", "establishDecision"] as const;

export function recordedEstablishmentDenies(event: StoredEvent): boolean {
  const metadata = (event.metadata ?? {}) as { readonly [key: string]: unknown };
  if (metadata["establishAllowed"] === false) return true;
  for (const key of RECORDED_ESTABLISH_KEYS) {
    const value = metadata[key];
    if (value === false || value === "refused" || value === "refuse" || value === "deny" || value === "claim") return true;
    if (value !== null && typeof value === "object") {
      const record = value as { readonly allow?: unknown; readonly allowed?: unknown; readonly decision?: unknown };
      if (record.allow === false || record.allowed === false) return true;
      if (record.decision === "refused" || record.decision === "refuse" || record.decision === "deny" || record.decision === "claim") return true;
    }
  }
  return false;
}

/**
 * Both checks for the strict (authority-critical vertical) registrations: (a) standing is `decision` or
 * `enforcement` — `claim`, `legacy` and `undefined` fail closed; and (b) no recorded establishment refusal
 * contradicts it. Non-strict registrations keep the fold-and-mark `legacy` rule below.
 */
export function strictEstablishmentPermits(event: StoredEvent, standing: string | undefined): boolean {
  if (establishmentOutcome(standing) !== "establish") return false;
  return !recordedEstablishmentDenies(event);
}

/** The counter row for a community of non-establishing (or legacy) events, so a refusal is evidence, not a gap. */
export const provenanceKey = (outcome: EstablishmentOutcome, tenant: string, eventType: string): string =>
  `provenance:${outcome}:${tenant}:${eventType}`;

interface Counter {
  readonly count?: number;
  readonly standing?: string;
}

function bump(state: { get(key: string): Json | undefined }, key: string, standing: string | undefined) {
  const prior = (state.get(key) as Counter | undefined)?.count ?? 0;
  return { key, value: { count: prior + 1, standing: standing ?? "none" } };
}

/** The rule version composed into every wrapped projection. A checkpoint written under a different rule must be rebuilt,
 *  and the runner compares versions by string equality (`runner.ts:140`), so the wrapper changes the version itself
 *  rather than asking each projection to remember. Bump this whenever the rule or a declaration changes. */
const RULE_VERSION = "slp1";

/** Projections this module has wrapped, so the conformance test can prove no registration escapes it. */
const GOVERNED = new WeakSet<Projection>();
/** The types each wrapped projection declared authoritative, so the test can tie the declaration to the policy. */
const DECLARED = new WeakMap<Projection, readonly string[]>();

export const isAuthorityCritical = (projection: Projection): boolean => GOVERNED.has(projection);

export const declaredEstablishingTypes = (projection: Projection): readonly string[] => DECLARED.get(projection) ?? [];

/**
 * Wrap a projection so the authority-critical event types it declares are folded only when the runtime's standing
 * permits it. Types the projection consumes but does not declare authoritative pass through untouched, so a
 * projection that folds incidental state is not forced to withhold it.
 */
export interface EstablishmentOptions {
  /** Refuse `legacy` too (both-checks): only recorded `decision`/`enforcement` with no recorded establishment
   *  refusal may establish. Used by the `session-task-bindings` vertical; other projections keep legacy folds. */
  readonly strictAuthority?: boolean;
  /** Digest of the establishing-producer policy table, composed into the version so a table change rebuilds. */
  readonly policyDigest?: string;
}

export function withEstablishmentAuthority(
  projection: Projection,
  establishes: readonly string[],
  options: EstablishmentOptions = {},
): Projection {
  const authoritative = new Set(establishes);
  const governed: Projection = {
    name: projection.name,
    version: `${projection.version}+${RULE_VERSION}${options.policyDigest ? `+pol-${options.policyDigest}` : ""}`,
    // #217: an enforcing runner routes claim-standing events to `record` alone (evidence rows
    // only, never establishment). Forward to the inner projection when it implements `record`;
    // a projection without one keeps no `record` surface, exactly as before.
    ...(projection.record
      ? {
          async record(event: StoredEvent, state: { get(key: string): Json | undefined }, standing?: string) {
            return projection.record!(event, state, standing as never);
          },
        }
      : {}),
    async apply(event: StoredEvent, state: { get(key: string): Json | undefined }, standing?: string) {
      if (!authoritative.has(event.eventType)) return projection.apply(event, state, standing as never);
      if (options.strictAuthority && !strictEstablishmentPermits(event, standing)) {
        return [bump(state, provenanceKey("refuse", event.tenant, event.eventType), standing)];
      }
      const outcome = establishmentOutcome(standing);
      if (outcome === "refuse") return [bump(state, provenanceKey("refuse", event.tenant, event.eventType), standing)];
      const applied = await projection.apply(event, state, standing as never);
      // Legacy rows are kept and marked: the Workbench works, and the record shows the event qualified as nothing.
      if (outcome === "legacy") {
        return [...applied, bump(state, provenanceKey("legacy", event.tenant, event.eventType), standing)];
      }
      return applied;
    },
  };
  GOVERNED.add(governed);
  DECLARED.set(governed, [...establishes]);
  return governed;
}
