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
export function withEstablishmentAuthority(
  projection: Projection,
  establishes: readonly string[],
): Projection {
  const authoritative = new Set(establishes);
  const governed: Projection = {
    name: projection.name,
    version: `${projection.version}+${RULE_VERSION}`,
    async apply(event: StoredEvent, state: { get(key: string): Json | undefined }, standing?: string) {
      if (!authoritative.has(event.eventType)) return projection.apply(event, state, standing as never);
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
