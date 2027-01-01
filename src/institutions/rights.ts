/**
 * The only place where a standing duty is set to work, given more, or held to account for what it pays.
 *
 * `Mandate` declares these fields `readonly`, so the compiler refuses to change them anywhere else. Whatever gives a duty more
 * takes a `Leave`, and a `Leave` is made here only: from the duty's owner, or from a change that was approved. A new way to
 * answer, retry or resume therefore cannot forget to ask. `test/rights-boundary.test.ts` keeps casts from getting round it.
 */
import type { Change } from "./changes.ts";
import { identity } from "./manifest.ts";
import type { Mandate, Terms } from "./mandates.ts";
import type { Institution } from "./types.ts";

declare const given: unique symbol;
/** That somebody who may has allowed it. It cannot be written down, only obtained. */
export interface Leave { readonly [given]: true }
const LEAVE = Object.freeze({}) as Leave;
type Writable = { -readonly [K in keyof Mandate]: Mandate[K] };
const open = (m: Mandate): Writable => m;

/** Who answers for a duty. It is a person, always. */
export function ownerOf(institution: Institution, terms: Terms): string {
  const b = institution.revisions.find((r) => r.revision === institution.revision)!.bindings.find((x) => x.role === terms.owner);
  if (b?.substrate !== "person") throw new Error(`${terms.owner} answers for this, and has to be held by a person`);
  return b.participant;
}
/**
 * The owner's own leave. An owner named without an account cannot sign in, so whoever named them answers for them, and nobody else.
 */
export function ownerLeave(institution: Institution, terms: Terms, actorId: string): Leave {
  const who = ownerOf(institution, terms), held = (r: Institution["revisions"][number]) => r.bindings.find((x) => x.role === terms.owner);
  const back = institution.revisions.filter((r) => r.revision <= institution.revision).sort((a, b) => b.revision - a.revision), now = held(back[0]!)!;
  const account = now.actorId?.trim() || undefined;
  const other = back.findIndex((r) => held(r)?.substrate !== now.substrate || identity(held(r)) !== identity(now) || Boolean(held(r)?.actorId?.trim())), named = back[(other < 0 ? back.length : other) - 1]?.by;
  if ((account ?? named) !== actorId.trim()) throw new Error(`Only ${who} (actor ${account ?? `${named}, who named them`}), who holds ${terms.owner}, may do this; ${actorId} is not authorized`);
  return LEAVE;
}
/** The leave a change carries once whoever may decide it said yes, or a permission given beforehand covered it. */
export function changeLeave(change: Pick<Change, "status">): Leave {
  if (change.status !== "approved") throw new Error("This change was not approved");
  return LEAVE;
}

export function setToWork(m: Mandate, _leave: Leave): void { const w = open(m); w.status = "active"; w.paused = null; }
export function rewrite(m: Mandate, next: Terms, _leave: Leave): void {
  const w = open(m);
  w.allowed += next.limits.tokens - m.terms.limits.tokens; w.expiresAt = next.expiresAt; w.terms = next;
}
export function allowTokens(m: Mandate, more: number, _leave: Leave): void { open(m).allowed += more; }
export function allowPayment(m: Mandate, more: number, _leave: Leave): void { open(m).morePay = more; }
export function renew(m: Mandate, until: string, _leave: Leave): void { open(m).expiresAt = until; }
/** What was paid. Opening a case within the limits counts it; more than that needs leave, see `payLate`. */
export function countPaid(m: Mandate, amount: number): void { open(m).paid = (m.paid ?? 0) + amount; }
/** Taking away needs nobody's leave. */
export function rest(m: Mandate, paused: NonNullable<Mandate["paused"]>): void { const w = open(m); w.status = "paused"; w.paused = paused; }
export function finish(m: Mandate): void { open(m).status = "ended"; }
