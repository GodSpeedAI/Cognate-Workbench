/**
 * The world a piece of evidence was produced in, stamped at production and never recomputed.
 *
 * Settlement condition 6: evidence produced outside containment must not acquire trusted status because it is later
 * replayed or rebuilt while containment happens to be on. The only way to hold that line is to record the world on the
 * record itself, at the moment it is produced, and to have consumers read that stamp instead of re-deriving it — a fold
 * that re-derived it would stamp an old record with today's world, which is the laundering path.
 *
 * `qualifies` is deliberately strict: evidence with no stamp, an unreadable stamp, or a stamp that says anything other
 * than containment does not qualify and is treated as unverified. Missing provenance never confers authority.
 */
import { createHash } from "node:crypto";
import type { Json } from "@godspeedai/cognate-events";
import type { ContainmentConfig } from "../capabilities/containedWorkspace.ts";

export interface ProducingWorld {
  /** `contained` when the proof ran inside the boundary; `uncontained-local` when anything else ran it. */
  readonly world: "contained" | "uncontained-local";
  /** Digest of the launcher argv actually used, so the boundary is identifiable after the fact. */
  readonly launcherDigest?: string;
  /** The verified bubblewrap binary the launcher was built from, when containment was used. */
  readonly binarySha256?: string;
  readonly at: string;
}

const isSha256 = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** The stamp for a verification that ran under `launcher`, built from a containment config this build verified. */
export function containedProvenance(config: ContainmentConfig, launcher: readonly string[], at: string): ProducingWorld {
  return {
    world: "contained",
    launcherDigest: createHash("sha256").update(JSON.stringify(launcher)).digest("hex"),
    binarySha256: config.provenance.binarySha256,
    at,
  };
}

/** The stamp for evidence produced with no boundary to point at. Recorded rather than omitted: an absent stamp would be
 *  indistinguishable from a record written before stamps existed, and both must be refused qualification anyway. */
export function uncontainedProvenance(at: string): ProducingWorld {
  return { world: "uncontained-local", at };
}

/**
 * Whether a recorded producing world qualifies evidence as authoritative. Anything unreadable, unstamped, or not
 * `contained` is refused — including a containment stamp whose digests are not digests.
 */
export function qualifies(world: Json | undefined): world is Json {
  if (!world || typeof world !== "object" || Array.isArray(world)) return false;
  const w = world as Record<string, Json>;
  if (w.world !== "contained") return false;
  if (!isSha256(w.launcherDigest) || !isSha256(w.binarySha256)) return false;
  return typeof w.at === "string" && w.at.length > 0;
}
