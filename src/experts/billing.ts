// Durable pre-dispatch billing reservations (J-CONTEXT-BUDGET). Every model dispatch — Expert
// assignment or ordinary coding session — holds a reservation on this governed ledger before the
// provider is called. A crash between reservation and outcome never blindly repeats: the reserved
// entry blocks the same logical call until reconciliation settles it from committed invocation
// evidence, releases it when dispatch provably never happened, or books it as unknown at the
// conservative amount. Unknown prices are carried as null and never fabricated as zero; a
// configured spending ceiling cannot be verified while unknown-price activity exists and fails
// closed. The durable event log of this thread is the truth; this module never caches it.
import { randomUUID } from "node:crypto";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { ServiceError } from "@godspeedai/cognate-runtime-api";
import type { Json } from "@godspeedai/cognate-events";

const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

export const EXPERTS_BILLING_THREAD = "experts:billing:v1";

export interface BillingPrices { inputUsdPerMillion: number; outputUsdPerMillion: number }
export type BillingStatus = "reserved" | "settled" | "released" | "reconciled-unknown";
export type BillingKind = "expert-model" | "session-model" | "rlm-egress" | "case-gauntlet";

export interface BillingUsage { inputTokens: number; outputTokens: number; source: "provider" | "unreported" | "reconciled-conservative" }

export interface BillingReservation {
  readonly id: string;
  readonly kind: BillingKind;
  readonly runId: string | null;
  readonly assignmentId: string | null;
  readonly attempt: number | null;
  readonly sessionId: string | null;
  readonly model: string;
  readonly inputTokens: number;
  readonly reservedOutputTokens: number;
  readonly prices: BillingPrices | null;
  /** Standing responsibility and root case owning this reservation, for live cross-assignment spending ceilings. */
  readonly mandate?: { readonly mandateId: string; readonly caseId: string };
  /** Host-derived operation and descendant identity; absent on older billing records. */
  readonly egress?: { readonly operation: string; readonly lineage: string; readonly root?: { readonly key: string; readonly limitUsd: number; readonly maxRequests: number; readonly maxTotalBytes: number }; readonly profileDigest: string; readonly decisionRef: string; readonly destination: string; readonly bodyDigest: string; readonly limitUsd: number; readonly bookedNanodollars: string; readonly requestBytes: number; readonly maxRequests: number; readonly maxTotalBytes: number };
  status: BillingStatus;
  usage?: BillingUsage;
  /** SEA-Forge#145: checkpoint-reported actual USD for a settled `case-gauntlet` row.
   * Present (null = checkpoint reported no valid USD, i.e. unknown) only on gauntlet settles;
   * absent on every other row kind and on pre-#145 gauntlet rows. */
  actualCostUsd?: number | null;
  /** SEA-Forge#145 (threads 32/33): the USD limit booked for a live `case-gauntlet` reservation
   * when a USD ceiling applied at claim time — exactly the amount handed to the runner config,
   * so concurrent grants cannot exceed the parent ceiling before either reports spend. */
  reservedCostUsd?: number;
  costUsd: number | null;
  cause: string | null;
  readonly createdAt: string;
  updatedAt?: string;
}

export interface BillingState { schema: 1; reservations: Record<string, BillingReservation> }

export interface SpendingCeilings { sessionUsd?: number; globalUsd?: number }

export type BillingReservationInput = Pick<BillingReservation, "kind" | "runId" | "assignmentId" | "attempt" | "sessionId" | "model" | "inputTokens" | "reservedOutputTokens" | "prices" | "mandate"> & {
  readonly id: string;
};

export class BillingError extends Error {
  override readonly name = "BillingError";
  constructor(readonly kind: "ceiling_exceeded" | "reconciliation_required" | "identity_conflict", message: string) { super(message); }
}

export function parseSpendingCeilings(raw: unknown): SpendingCeilings | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("Spending ceilings must be an object");
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some(key => !["sessionUsd", "globalUsd"].includes(key))) throw new Error("Unknown spending ceiling field");
  const ceilings: SpendingCeilings = {};
  const positive = (value: unknown, name: string) => {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1_000_000) throw new Error(`${name} must be a positive finite number`);
    return value;
  };
  if (input.sessionUsd !== undefined) ceilings.sessionUsd = positive(input.sessionUsd, "Session spending ceiling");
  if (input.globalUsd !== undefined) ceilings.globalUsd = positive(input.globalUsd, "Global spending ceiling");
  // The empty object is the explicit "clear both ceilings" patch, distinct from absent.
  return ceilings;
}

export function parseBillingPrices(raw: unknown): BillingPrices | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("Prices must be an object");
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some(key => !["inputUsdPerMillion", "outputUsdPerMillion"].includes(key))) throw new Error("Unknown price field");
  const nonnegative = (value: unknown, name: string) => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1_000_000) throw new Error(`${name} must be a finite nonnegative number`);
    return value;
  };
  return { inputUsdPerMillion: nonnegative(input.inputUsdPerMillion, "Input price"), outputUsdPerMillion: nonnegative(input.outputUsdPerMillion, "Output price") };
}

function conservativeCost(reservation: BillingReservation): number | null {
  if (reservation.kind === "rlm-egress") {
    const nanos = reservation.egress?.bookedNanodollars;
    return nanos && /^\d+$/.test(nanos) && BigInt(nanos) <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(nanos) / 1_000_000_000 : null;
  }
  return reservation.prices
    ? (reservation.inputTokens * reservation.prices.inputUsdPerMillion + reservation.reservedOutputTokens * reservation.prices.outputUsdPerMillion) / 1_000_000
    : null;
}

function usageCost(reservation: BillingReservation): number | null {
  if (!reservation.usage || !reservation.prices) return null;
  return (reservation.usage.inputTokens * reservation.prices.inputUsdPerMillion + reservation.usage.outputTokens * reservation.prices.outputUsdPerMillion) / 1_000_000;
}

/** Effective booked cost of a reservation: settled usage when known, the conservative
 * reservation while reserved or reconciled-unknown, nothing when released. Unknown stays null. */
export function bookedCostUsd(reservation: BillingReservation): number | null {
  if (reservation.status === "released") return 0;
  if (reservation.kind === "rlm-egress") return conservativeCost(reservation);
  if (reservation.status === "settled") {
    // A settled gauntlet row books the checkpoint's actual USD (thread 7): repricing its tokens
    // at the parent's output price would silently understate a checkpoint that spent more.
    if (reservation.kind === "case-gauntlet" && reservation.actualCostUsd !== undefined) return reservation.actualCostUsd;
    return usageCost(reservation);
  }
  // A live gauntlet row under a USD ceiling books the limit handed to the runner (thread 33).
  if (reservation.kind === "case-gauntlet" && reservation.reservedCostUsd !== undefined) return reservation.reservedCostUsd;
  return conservativeCost(reservation);
}

/** Exact USD→nanodollars conversion for shared ceiling checks (thread 30): the decimal
 * spelling of the JS number is converted rationally, never via float multiplication, so
 * $0.50 − $0.40 is exactly 100000000n. Ceilings round down, charges round up. */
export function usdToNanos(value: number, roundUp: boolean): bigint {
  if (!Number.isFinite(value) || value < 0) throw new BillingError("ceiling_exceeded", "USD amount cannot be converted to nanodollars");
  return scaledDecimal(value, 1_000_000_000n, roundUp);
}

/** Booked nanodollars of one gauntlet row (its booked USD at integer precision), or null when
 * its USD is unknown. Released rows book zero. */
export function gauntletRowNanos(row: BillingReservation): bigint | null {
  if (row.status === "released") return 0n;
  const cost = bookedCostUsd(row);
  return cost === null ? null : scaledDecimal(cost, 1_000_000_000n, true);
}

export function emptyBillingState(): BillingState { return { schema: 1, reservations: {} }; }

export function isBillingState(value: unknown): value is BillingState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as Record<string, unknown>;
  if (state.schema !== 1 || !state.reservations || typeof state.reservations !== "object" || Array.isArray(state.reservations)) return false;
  return Object.entries(state.reservations).every(([id, raw]) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const entry = raw as Record<string, unknown>;
    if (entry.id !== id || !["expert-model", "session-model", "rlm-egress", "case-gauntlet"].includes(String(entry.kind)) || !["reserved", "settled", "released", "reconciled-unknown"].includes(String(entry.status)) || typeof entry.model !== "string" || !entry.model || !Number.isSafeInteger(entry.inputTokens) || Number(entry.inputTokens) < 0 || !Number.isSafeInteger(entry.reservedOutputTokens) || Number(entry.reservedOutputTokens) < 0 || typeof entry.createdAt !== "string") return false;
    if (entry.prices !== null) { try { if (!parseBillingPrices(entry.prices)) return false; } catch { return false; } }
    if (entry.status === "settled") {
      if (!entry.usage || typeof entry.usage !== "object" || Array.isArray(entry.usage)) return false;
      const usage = entry.usage as Record<string, unknown>;
      if (!Number.isSafeInteger(usage.inputTokens) || Number(usage.inputTokens) < 0 || !Number.isSafeInteger(usage.outputTokens) || Number(usage.outputTokens) < 0 || !["provider", "unreported", "reconciled-conservative"].includes(String(usage.source))) return false;
    }
    if (entry.kind === "rlm-egress" && (!entry.egress || typeof entry.egress !== "object" || Array.isArray(entry.egress))) return false;
    if (entry.actualCostUsd !== undefined && entry.actualCostUsd !== null && !(typeof entry.actualCostUsd === "number" && Number.isFinite(entry.actualCostUsd) && entry.actualCostUsd >= 0)) return false;
    if (entry.reservedCostUsd !== undefined && !(typeof entry.reservedCostUsd === "number" && Number.isFinite(entry.reservedCostUsd) && entry.reservedCostUsd >= 0)) return false;
    return true;
  });
}

export interface BillingSpend {
  readonly knownCostUsd: number;
  readonly unknownPriceCount: number;
  readonly sessionCostUsd: ReadonlyMap<string, number>;
  readonly unknownSessionCount: ReadonlySet<string>;
}

/** Sum booked spend across active reservations. Unknown prices are counted, never zeroed. */
export function billingSpend(state: BillingState): BillingSpend {
  let knownCostUsd = 0;
  let unknownPriceCount = 0;
  const sessionCostUsd = new Map<string, number>();
  const unknownSessionCount = new Set<string>();
  for (const reservation of Object.values(state.reservations)) {
    const cost = bookedCostUsd(reservation);
    if (cost === null) {
      unknownPriceCount += 1;
      if (reservation.sessionId) unknownSessionCount.add(reservation.sessionId);
      continue;
    }
    knownCostUsd += cost;
    if (reservation.sessionId && reservation.status !== "released") {
      sessionCostUsd.set(reservation.sessionId, (sessionCostUsd.get(reservation.sessionId) ?? 0) + cost);
    }
  }
  return { knownCostUsd, unknownPriceCount, sessionCostUsd, unknownSessionCount };
}

/** Tokens a reservation currently books: settled usage when known, the reserved pair while
 * reserved or reconciled-unknown, nothing when released. (SEA-Forge#145 shared counter.) */
export function reservationBookedTokens(reservation: BillingReservation): number {
  if (reservation.status === "released") return 0;
  if (reservation.usage) return reservation.usage.inputTokens + reservation.usage.outputTokens;
  return reservation.inputTokens + reservation.reservedOutputTokens;
}

/** Tokens currently booked (reserved, settled, or reconciled-unknown) for a standing mandate's open/in-flight cases.
 * Excludes settled rows belonging to already-closed episodes (which are already rolled into `m.used`), while always
 * counting still-reserved rows so concurrent and delegated calls can never overrun the mandate ceiling. */
export function mandateBookedTokens(
  state: BillingState,
  mandateId: string,
  closedCaseIds: ReadonlySet<string>,
  excludeId?: string,
): number {
  let tokens = 0;
  for (const reservation of Object.values(state.reservations)) {
    if (reservation.id === excludeId || reservation.status === "released") continue;
    if (reservation.mandate?.mandateId !== mandateId) continue;
    if (reservation.status !== "reserved" && closedCaseIds.has(reservation.mandate.caseId)) continue;
    tokens += reservationBookedTokens(reservation);
  }
  return tokens;
}

/** Gauntlet reservation identity (thread 11): a length-prefixed tuple encoding so distinct
 * (caseId, requestId) pairs can never collide — `A`+`B:C` and `A:B`+`C` differ. The pre-merge
 * `case-escalate:<caseId>:<requestId>` spelling is ambiguous by construction and deliberately
 * does not parse: no such row can exist outside unmerged builds. */
const GAUNTLET_ID_PREFIX = "case-escalate:v2:";

export function caseGauntletReservationId(caseId: string, requestId: string): string {
  return `${GAUNTLET_ID_PREFIX}${caseId.length}:${caseId}:${requestId}`;
}

export function parseCaseGauntletReservationId(id: string): { readonly caseId: string; readonly requestId: string } | undefined {
  if (!id.startsWith(GAUNTLET_ID_PREFIX)) return undefined;
  const rest = id.slice(GAUNTLET_ID_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon < 0) return undefined;
  const lengthText = rest.slice(0, colon);
  if (!/^\d+$/.test(lengthText)) return undefined;
  const start = colon + 1;
  const caseId = rest.slice(start, start + Number(lengthText));
  if (caseId.length !== Number(lengthText) || rest[start + Number(lengthText)] !== ":") return undefined;
  const requestId = rest.slice(start + Number(lengthText) + 1);
  if (!requestId) return undefined;
  return { caseId, requestId };
}

/** Booked tokens of `case-gauntlet` reservations for exactly one case (thread 18: the parsed
 * case id must equal, never prefix-match), excluding one reservation id (the caller's own
 * idempotent retry). The per-case explicit-ceiling path has no parent assignment to key on,
 * so the case id in the reservation identity is the counter key. */
export function caseGauntletTokensForCase(state: BillingState, caseId: string, excludeId?: string): number {
  let tokens = 0;
  for (const reservation of Object.values(state.reservations)) {
    if (reservation.kind !== "case-gauntlet" || reservation.id === excludeId) continue;
    if (parseCaseGauntletReservationId(reservation.id)?.caseId !== caseId) continue;
    tokens += reservationBookedTokens(reservation);
  }
  return tokens;
}

/** Booked USD + tokens of `case-gauntlet` reservations bound to one parent Assignment attempt
 * (thread 19: an Assignment-ID match must also match the current attempt when both sides name
 * one; a run-ID match binds regardless), excluding one reservation id. Unknown-priced entries
 * report `unknown` instead of zeroing: a caller computing a remaining USD ceiling must fail
 * closed on them. Older-attempt bookings still count in global spending totals, just not here. */
export function gauntletBookedForAssignment(
  state: BillingState,
  assignmentId: string | null,
  runId: string | null,
  attempt?: number | null,
  excludeId?: string,
): { readonly knownUsd: number; readonly knownNanos: bigint; readonly unknown: boolean; readonly tokens: number } {
  let knownUsd = 0;
  let knownNanos = 0n;
  let unknown = false;
  let tokens = 0;
  for (const reservation of Object.values(state.reservations)) {
    if (reservation.kind !== "case-gauntlet" || reservation.id === excludeId) continue;
    const assignmentBound = assignmentId !== null && reservation.assignmentId === assignmentId
      && (attempt === undefined || attempt === null || reservation.attempt === null || reservation.attempt === attempt);
    const bound = assignmentBound || (runId !== null && reservation.runId === runId);
    if (!bound) continue;
    tokens += reservationBookedTokens(reservation);
    const nanos = gauntletRowNanos(reservation);
    if (nanos === null) unknown = true;
    else {
      knownNanos += nanos;
      knownUsd += bookedCostUsd(reservation) ?? 0;
    }
  }
  return { knownUsd, knownNanos, unknown, tokens };
}

export async function readBillingState(service: RuntimeService, caller: Caller): Promise<{ state: BillingState; version: number }> {
  const result = await service.readSharedState(caller, { threadId: EXPERTS_BILLING_THREAD });
  if (result.version === 0) return { state: emptyBillingState(), version: 0 };
  if (!isBillingState(result.state)) throw new Error("Unsupported Expert billing ledger schema; an explicit versioned migration is required");
  return { state: result.state as BillingState, version: result.version };
}

interface CeilingCheck { readonly reservation: BillingReservationInput; readonly existing: BillingState }

export interface EgressReservationInput {
  readonly id: string;
  readonly operation: string;
  readonly lineage: string;
  readonly root: { readonly key: string; readonly limitUsd: number; readonly maxRequests: number; readonly maxTotalBytes: number };
  readonly profileDigest: string;
  readonly decisionRef: string;
  readonly destination: string;
  readonly bodyDigest: string;
  readonly requestBytes: number;
  readonly maxRequests: number;
  readonly maxTotalBytes: number;
  readonly limitUsd: number;
  readonly runId: string;
  readonly sessionId?: string | null;
  readonly model: string;
  readonly inputTokens: number;
  readonly reservedOutputTokens: number;
  readonly prices: BillingPrices;
}

/** Convert the exact decimal spelling of a JS number to a rational without rounding down. */
function decimalRatio(value: number): [bigint, bigint] {
  const [coefficient, exponentText] = value.toString().toLowerCase().split("e");
  const [whole, fraction = ""] = coefficient!.split(".");
  const exponent = Number(exponentText ?? "0") - fraction.length;
  const digits = BigInt(`${whole}${fraction}`);
  return exponent >= 0 ? [digits * 10n ** BigInt(exponent), 1n] : [digits, 10n ** BigInt(-exponent)];
}

function scaledDecimal(value: number, factor: bigint, roundUp: boolean): bigint {
  const [numerator, denominator] = decimalRatio(value);
  const scaled = numerator * factor;
  return (scaled + (roundUp ? denominator - 1n : 0n)) / denominator;
}

/** Count every priced token conservatively in integer nanodollars, including legacy rows. */
function tokenCostNanos(inputTokens: number, outputTokens: number, prices: BillingPrices): bigint {
  if (!Number.isSafeInteger(inputTokens) || inputTokens < 0 || !Number.isSafeInteger(outputTokens) || outputTokens < 0 || !parseBillingPrices(prices)) throw new BillingError("ceiling_exceeded", "Spending cannot be bounded");
  return scaledDecimal(prices.inputUsdPerMillion, BigInt(inputTokens) * 1000n, true) + scaledDecimal(prices.outputUsdPerMillion, BigInt(outputTokens) * 1000n, true);
}

function entryBookedNanos(entry: BillingReservation): bigint | null {
  if (entry.status === "released") return 0n;
  if (entry.kind === "rlm-egress") {
    const value = entry.egress?.bookedNanodollars;
    return typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : null;
  }
  if (entry.kind === "case-gauntlet") {
    return gauntletRowNanos(entry);
  }
  if (!entry.prices) return null;
  const usage = entry.status === "settled" ? entry.usage : undefined;
  if (entry.status === "settled" && !usage) return null;
  return tokenCostNanos(usage?.inputTokens ?? entry.inputTokens, usage?.outputTokens ?? entry.reservedOutputTokens, entry.prices);
}

/** Book a worst-case request against the operation before dispatch. The version check serializes
 * all concurrent descendants. A duplicate ID is never permission to dispatch again. */
export async function reserveEgressCall(service: RuntimeService, caller: Caller, input: EgressReservationInput, ceilings?: SpendingCeilings): Promise<BillingReservation> {
  let destination: URL;
  try { destination = new URL(input.destination); } catch { throw new BillingError("identity_conflict", "Invalid egress destination"); }
  if (!input.root || !/^sha256:[a-f0-9]{64}$/.test(input.root.key) || !Number.isFinite(input.root.limitUsd) || input.root.limitUsd <= 0 || !Number.isSafeInteger(input.root.maxRequests) || input.root.maxRequests < 1 || !Number.isSafeInteger(input.root.maxTotalBytes) || input.root.maxTotalBytes < 1 || !input.operation || !input.id.startsWith(`rlm-egress:${input.operation}:`) || input.id.length <= `rlm-egress:${input.operation}:`.length || !input.lineage || !input.runId || !input.model ||
      !/^sha256:[a-f0-9]{64}$/.test(input.profileDigest) || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(input.decisionRef) ||
      !/^sha256:[a-f0-9]{64}$/.test(input.bodyDigest) || destination.username !== "" || destination.password !== "" || destination.search !== "" || destination.hash !== "" || (destination.protocol !== "https:" && !(destination.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(destination.hostname))) || destination.href !== input.destination ||
      !Number.isSafeInteger(input.requestBytes) || input.requestBytes < 0 || !Number.isSafeInteger(input.maxRequests) || input.maxRequests < 1 || !Number.isSafeInteger(input.maxTotalBytes) || input.maxTotalBytes < 1 ||
      !Number.isFinite(input.limitUsd) || input.limitUsd <= 0 ||
      !Number.isSafeInteger(input.inputTokens) || input.inputTokens < 0 ||
      !Number.isSafeInteger(input.reservedOutputTokens) || input.reservedOutputTokens < 1 ||
      !parseBillingPrices(input.prices)) throw new BillingError("identity_conflict", "Invalid egress reservation");
  const cost = (input.inputTokens * input.prices.inputUsdPerMillion + input.reservedOutputTokens * input.prices.outputUsdPerMillion) / 1_000_000;
  if (!Number.isFinite(cost)) throw new BillingError("ceiling_exceeded", "Egress cost is unbounded");
  if (input.sessionId !== undefined && input.sessionId !== null && (typeof input.sessionId !== "string" || !input.sessionId)) throw new BillingError("identity_conflict", "Invalid egress sessionId");
  const sessionId = input.sessionId ?? null;
  // USD/million tokens × 1000 = nanodollars/token. Round each component up and the cap down.
  const bookedNanos = scaledDecimal(input.prices.inputUsdPerMillion, BigInt(input.inputTokens) * 1000n, true)
    + scaledDecimal(input.prices.outputUsdPerMillion, BigInt(input.reservedOutputTokens) * 1000n, true);
  const limitNanos = scaledDecimal(input.limitUsd, 1_000_000_000n, false);
  const rootLimitNanos = scaledDecimal(input.root.limitUsd, 1_000_000_000n, false);
  if (bookedNanos > BigInt(Number.MAX_SAFE_INTEGER) || limitNanos > BigInt(Number.MAX_SAFE_INTEGER) || rootLimitNanos > BigInt(Number.MAX_SAFE_INTEGER)) throw new BillingError("ceiling_exceeded", "Egress reservation exceeds the supported monetary range");
  for (let attempt = 0; attempt < 30; attempt++) {
    const { state, version } = await readBillingState(service, caller);
    if (state.reservations[input.id]) throw new BillingError("identity_conflict", "Egress request identity already exists");
    let booked = 0n;
    let globalBooked = 0n;
    let sessionBooked = 0n;
    let rootBooked = 0n;
    let rootRequests = 0;
    let rootBytes = 0n;
    let requests = 0;
    let bytes = 0n;
    for (const entry of Object.values(state.reservations)) {
      if (ceilings?.globalUsd !== undefined || (ceilings?.sessionUsd !== undefined && sessionId && entry.sessionId === sessionId)) {
        const value = entryBookedNanos(entry);
        if (value === null) throw new BillingError("ceiling_exceeded", ceilings?.globalUsd !== undefined ? "Global spend is unbounded" : "Session spend is unbounded");
        if (ceilings?.globalUsd !== undefined) globalBooked += value;
        if (ceilings?.sessionUsd !== undefined && sessionId && entry.sessionId === sessionId) sessionBooked += value;
      }
      if (entry.kind !== "rlm-egress") continue;
      if (!entry.egress) throw new BillingError("identity_conflict", "Malformed egress reservation");
      const root = entry.egress.root;
      if (!root || !/^sha256:[a-f0-9]{64}$/.test(root.key) || !Number.isFinite(root.limitUsd) || root.limitUsd <= 0 || !Number.isSafeInteger(root.maxRequests) || root.maxRequests < 1 || !Number.isSafeInteger(root.maxTotalBytes) || root.maxTotalBytes < 1) throw new BillingError("identity_conflict", "Existing egress reservation has no valid root binding");
      if (root.key === input.root.key) {
        if (root.limitUsd !== input.root.limitUsd || root.maxRequests !== input.root.maxRequests || root.maxTotalBytes !== input.root.maxTotalBytes || !Number.isSafeInteger(entry.egress.requestBytes) || entry.egress.requestBytes < 0 || !/^\d+$/.test(entry.egress.bookedNanodollars)) throw new BillingError("identity_conflict", "Egress root limits changed or are malformed");
        if (entry.status !== "released") {
          rootRequests++;
          rootBytes += BigInt(entry.egress.requestBytes);
          rootBooked += BigInt(entry.egress.bookedNanodollars);
        }
      }
      if (entry.egress.operation !== input.operation) continue;
      if (entry.egress.limitUsd !== input.limitUsd) throw new BillingError("identity_conflict", "Egress operation limit changed");
      if (entry.egress.maxRequests !== input.maxRequests || entry.egress.maxTotalBytes !== input.maxTotalBytes || !Number.isSafeInteger(entry.egress.requestBytes) || entry.egress.requestBytes < 0) throw new BillingError("identity_conflict", "Egress request limits changed or are malformed");
      if (entry.egress.destination !== input.destination) throw new BillingError("identity_conflict", "Egress destination changed");
      if (entry.sessionId !== sessionId) throw new BillingError("identity_conflict", "Egress operation session changed");
      if (entry.model !== input.model || entry.prices?.inputUsdPerMillion !== input.prices.inputUsdPerMillion || entry.prices?.outputUsdPerMillion !== input.prices.outputUsdPerMillion) throw new BillingError("identity_conflict", "Egress operation model or prices changed");
      if (entry.status !== "released") {
        requests++;
        bytes += BigInt(entry.egress.requestBytes);
        if (!/^\d+$/.test(entry.egress.bookedNanodollars)) throw new BillingError("ceiling_exceeded", "Egress spend is unbounded");
        booked += BigInt(entry.egress.bookedNanodollars);
      }
    }
    if (rootBooked + bookedNanos > rootLimitNanos || rootRequests >= input.root.maxRequests || rootBytes + BigInt(input.requestBytes) > BigInt(input.root.maxTotalBytes)) throw new BillingError("ceiling_exceeded", "Egress root reservation exhausted");
    if (booked + bookedNanos > limitNanos) throw new BillingError("ceiling_exceeded", "Egress operation reservation exhausted");
    if (requests >= input.maxRequests || bytes + BigInt(input.requestBytes) > BigInt(input.maxTotalBytes)) throw new BillingError("ceiling_exceeded", "Egress operation request or byte limit exhausted");
    if (ceilings?.globalUsd !== undefined) {
      if (!Number.isFinite(ceilings.globalUsd) || ceilings.globalUsd <= 0 || globalBooked + bookedNanos > scaledDecimal(ceilings.globalUsd, 1_000_000_000n, false)) throw new BillingError("ceiling_exceeded", "Global spending ceiling exceeded");
    }
    if (ceilings?.sessionUsd !== undefined && sessionId) {
      if (!Number.isFinite(ceilings.sessionUsd) || ceilings.sessionUsd <= 0 || sessionBooked + bookedNanos > scaledDecimal(ceilings.sessionUsd, 1_000_000_000n, false)) throw new BillingError("ceiling_exceeded", "Session spending ceiling exceeded");
    }
    const reservation: BillingReservation = {
      id: input.id, kind: "rlm-egress", runId: input.runId, assignmentId: null, attempt: null, sessionId,
      model: input.model, inputTokens: input.inputTokens, reservedOutputTokens: input.reservedOutputTokens,
      prices: input.prices, egress: { operation: input.operation, lineage: input.lineage, root: { ...input.root }, profileDigest: input.profileDigest, decisionRef: input.decisionRef, destination: input.destination, bodyDigest: input.bodyDigest, limitUsd: input.limitUsd, bookedNanodollars: bookedNanos.toString(), requestBytes: input.requestBytes, maxRequests: input.maxRequests, maxTotalBytes: input.maxTotalBytes },
      status: "reserved", costUsd: cost, cause: null, createdAt: new Date().toISOString(),
    };
    state.reservations[input.id] = reservation;
    try {
      await service.updateSharedState(caller, { threadId: EXPERTS_BILLING_THREAD, update: { snapshot: json(state) }, expectedVersion: version, idempotencyKey: `billing-egress:${input.id}:${version}` });
      return reservation;
    } catch (error) {
      if (!(error instanceof ServiceError) || !["failed_precondition", "unavailable"].includes(error.code)) throw error;
    }
  }
  throw new Error("Expert billing ledger is busy; retry this reservation");
}

function enforceCeilings({ reservation, existing }: CeilingCheck, ceilings: SpendingCeilings | undefined): void {
  if (!ceilings || (ceilings.sessionUsd === undefined && ceilings.globalUsd === undefined)) return;
  if (!reservation.prices) throw new BillingError("ceiling_exceeded", "Spending ceilings cannot be enforced without explicit input and output prices; configure prices or remove the ceiling");
  const requested = tokenCostNanos(reservation.inputTokens, reservation.reservedOutputTokens, reservation.prices);
  let global = 0n; let session = 0n;
  for (const entry of Object.values(existing.reservations)) {
    const booked = entryBookedNanos(entry);
    if (booked === null) throw new BillingError("ceiling_exceeded", "Spending ceilings cannot be verified with unknown prices");
    global += booked;
    if (reservation.sessionId && entry.sessionId === reservation.sessionId) session += booked;
  }
  if (ceilings.globalUsd !== undefined && global + requested > scaledDecimal(ceilings.globalUsd, 1_000_000_000n, false)) throw new BillingError("ceiling_exceeded", "Global spending ceiling exceeded");
  if (ceilings.sessionUsd !== undefined && reservation.sessionId && session + requested > scaledDecimal(ceilings.sessionUsd, 1_000_000_000n, false)) throw new BillingError("ceiling_exceeded", "Session spending ceiling exceeded");
}

/** Reserve a model call before provider dispatch. Reservation ids are deterministic per logical
 * invocation, so a replayed committed step reuses its id, and a step re-executed after a crash
 * collides with its own interrupted reservation. That collision is never a blind repeat: the
 * interrupted entry is booked conservatively as reconciled-unknown (never zero), and the recovery
 * re-dispatch proceeds under a new, separately booked generation (`...:r1`, `...:r2`) of the same
 * identity — every attempt is accounted exactly once. A released entry re-activates in place
 * because its dispatch provably never happened. */
export async function reserveModelCall(service: RuntimeService, caller: Caller, input: BillingReservationInput, ceilings: SpendingCeilings | undefined): Promise<BillingReservation> {
  const fingerprint = JSON.stringify([input.kind, input.runId, input.assignmentId, input.attempt, input.sessionId, input.model, input.inputTokens, input.reservedOutputTokens, input.prices]);
  for (let attempt = 0; attempt < 30; attempt++) {
    const { state, version } = await readBillingState(service, caller);
    const existingEntry = state.reservations[input.id];
    if (existingEntry) {
      const existingFingerprint = JSON.stringify([existingEntry.kind, existingEntry.runId, existingEntry.assignmentId, existingEntry.attempt, existingEntry.sessionId, existingEntry.model, existingEntry.inputTokens, existingEntry.reservedOutputTokens, existingEntry.prices]);
      if (existingFingerprint !== fingerprint) throw new BillingError("identity_conflict", "Billing reservation identity was reused for different work");
      if (existingEntry.status === "released") {
        enforceCeilings({ reservation: input, existing: state }, ceilings);
        const reactivated: BillingReservation = { ...existingEntry, status: "reserved", costUsd: conservativeCost(existingEntry), cause: "re-reserved after a proven no-dispatch release", updatedAt: new Date().toISOString() };
        state.reservations[input.id] = reactivated;
        try {
          await service.updateSharedState(caller, { threadId: EXPERTS_BILLING_THREAD, update: { snapshot: json(state) }, expectedVersion: version, idempotencyKey: `billing-reserve:${input.id}:${version}:reactivate` });
          return reactivated;
        } catch (error) {
          if (!(error instanceof ServiceError) || !["failed_precondition", "unavailable"].includes(error.code)) throw error;
          continue;
        }
      }
      // This is the owning run's own crash-recovery re-execution: only that run can execute this
      // step, and committed steps replay their recorded outcome without reaching this code. Book
      // the interrupted attempt, then reserve the next generation for the recovery dispatch.
      let generation = 0;
      while (state.reservations[`${input.id}:r${generation + 1}`]) generation += 1;
      if (existingEntry.status === "reserved") {
        state.reservations[input.id] = {
          ...existingEntry, status: "reconciled-unknown",
          usage: { inputTokens: existingEntry.inputTokens, outputTokens: existingEntry.reservedOutputTokens, source: "reconciled-conservative" },
          costUsd: conservativeCost(existingEntry), cause: "owner interrupted before the outcome persisted; booked conservatively for the recovery generation", updatedAt: new Date().toISOString(),
        };
      }
      const generationId = `${input.id}:r${generation + 1}`;
      const reservation: BillingReservation = {
        id: generationId, kind: input.kind, runId: input.runId, assignmentId: input.assignmentId, attempt: input.attempt, sessionId: input.sessionId,
        model: input.model, inputTokens: input.inputTokens, reservedOutputTokens: input.reservedOutputTokens, prices: input.prices ?? null,
        ...(input.mandate ? { mandate: { ...input.mandate } } : {}),
        status: "reserved", costUsd: null, cause: `recovery generation ${generation + 1} of ${input.id}`, createdAt: new Date().toISOString(),
      };
      reservation.costUsd = conservativeCost(reservation);
      enforceCeilings({ reservation: input, existing: state }, ceilings);
      state.reservations[generationId] = reservation;
      try {
        await service.updateSharedState(caller, { threadId: EXPERTS_BILLING_THREAD, update: { snapshot: json(state) }, expectedVersion: version, idempotencyKey: `billing-reserve:${generationId}:${version}` });
        return reservation;
      } catch (error) {
        if (!(error instanceof ServiceError) || !["failed_precondition", "unavailable"].includes(error.code)) throw error;
      }
      continue;
    }
    enforceCeilings({ reservation: input, existing: state }, ceilings);
    const reservation: BillingReservation = {
      id: input.id, kind: input.kind, runId: input.runId, assignmentId: input.assignmentId, attempt: input.attempt, sessionId: input.sessionId,
      model: input.model, inputTokens: input.inputTokens, reservedOutputTokens: input.reservedOutputTokens, prices: input.prices ?? null,
      ...(input.mandate ? { mandate: { ...input.mandate } } : {}),
      status: "reserved", costUsd: null, cause: null, createdAt: new Date().toISOString(),
    };
    reservation.costUsd = conservativeCost(reservation);
    state.reservations[input.id] = reservation;
    try {
      await service.updateSharedState(caller, { threadId: EXPERTS_BILLING_THREAD, update: { snapshot: json(state) }, expectedVersion: version, idempotencyKey: `billing-reserve:${input.id}:${version}` });
      return reservation;
    } catch (error) {
      if (!(error instanceof ServiceError) || !["failed_precondition", "unavailable"].includes(error.code)) throw error;
    }
  }
  throw new Error("Expert billing ledger is busy; retry this reservation");
}

export interface GauntletClaimInput {
  readonly id: string;
  readonly caseId: string;
  readonly runId: string | null;
  readonly assignmentId: string | null;
  readonly attempt: number | null;
  readonly requestedTokens: number;
  readonly tokenCeilingTokens: number;
  readonly priorTokens: number;
  readonly priorCostUsd: number | null;
  /** USD already promised to admitted RLM children of the same parent attempt (thread 12). */
  readonly childReservedUsd: number;
  readonly maxCostUsd?: number;
  readonly prices: BillingPrices | null;
  readonly ceilings?: SpendingCeilings;
}

export interface GauntletClaimResult {
  readonly reservation: BillingReservation;
  /** True only when this call created or re-activated the row: the single spawn right (thread 13). */
  readonly claimed: boolean;
  readonly clampTokens: number;
  readonly remainingTokens: number;
  readonly remainingUsd?: number;
  /** The one per-run USD limit booked on the row and handed to the runner config (thread 33). */
  readonly usdLimitUsd?: number;
}

/** Atomically claim a gauntlet reservation (threads 13/14). Unlike `reserveModelCall`, a repeat
 * NEVER enters crash recovery: an existing row with a matching binding returns `claimed:false`
 * (the original caller owns the spawn), a binding mismatch is an identity conflict, and a
 * released row (proven no-dispatch) re-activates. The clamp is recomputed from the ledger
 * snapshot of every CAS attempt — prior gauntlet bookings, the token ceiling and the USD
 * ceiling (less prior model cost and admitted child reservations) — so two distinct requests
 * cannot both book against the same remaining balance: the loser re-reads, recomputes, and
 * refuses when nothing remains. */
export async function reserveGauntletCall(service: RuntimeService, caller: Caller, input: GauntletClaimInput): Promise<GauntletClaimResult> {
  if (parseCaseGauntletReservationId(input.id)?.caseId !== input.caseId
    || !Number.isSafeInteger(input.requestedTokens) || input.requestedTokens < 1
    || !Number.isSafeInteger(input.tokenCeilingTokens) || input.tokenCeilingTokens < 1
    || !Number.isSafeInteger(input.priorTokens) || input.priorTokens < 0
    || !Number.isFinite(input.childReservedUsd) || input.childReservedUsd < 0
    || (input.maxCostUsd !== undefined && (!Number.isFinite(input.maxCostUsd) || input.maxCostUsd <= 0))
    || (input.prices !== null && !parseBillingPrices(input.prices))) {
    throw new BillingError("identity_conflict", "Invalid gauntlet reservation claim");
  }
  const fingerprint = JSON.stringify(["case-gauntlet", input.runId, input.assignmentId, input.attempt, input.prices]);
  // Thread 34: one writer identity per contender, stable only across this call's own CAS
  // retransmissions. The store checks idempotency before the CAS, so a shared key would hand
  // the winner's receipt (and thus a spawn right) to the loser; unique keys make the loser's
  // write conflict, re-read the winning row, and return claimed:false.
  const writerId = randomUUID();
  const computeClamp = (state: BillingState): { clamp: number; remaining: number; remainingUsd?: number; usdLimitUsd?: number } => {
    const booked = input.assignmentId !== null
      ? gauntletBookedForAssignment(state, input.assignmentId, input.runId, input.attempt, input.id)
      : null;
    const usdApplies = input.maxCostUsd !== undefined;
    // Thread 31: unknown prior USD blocks only when a USD ceiling actually applies; a
    // token-only parent folds tokens and grants what remains (the unknown USD stays unknown
    // in the ledger, so any applicable global ceiling still fails closed).
    if (usdApplies && booked?.unknown) throw new BillingError("ceiling_exceeded", "an earlier gauntlet reservation against this parent is unpriced; the remaining USD ceiling cannot be verified");
    const bookedTokens = booked ? booked.tokens : caseGauntletTokensForCase(state, input.caseId, input.id);
    let remaining = input.tokenCeilingTokens - input.priorTokens - bookedTokens;
    let remainingUsdNanos: bigint | undefined;
    let usdLimitNanos: bigint | undefined;
    if (usdApplies) {
      // Thread 32: a configured USD ceiling is never skipped. If prior model spend cannot be
      // valued (unpriced budget with prior calls), the balance is unverifiable — refuse.
      if (input.priorCostUsd === null && input.priorTokens > 0) {
        throw new BillingError("ceiling_exceeded", "the USD balance cannot be verified: prior model spend is unpriced");
      }
      remainingUsdNanos = usdToNanos(input.maxCostUsd!, false)
        - usdToNanos(input.priorCostUsd ?? 0, true)
        - usdToNanos(input.childReservedUsd, true)
        - (booked?.knownNanos ?? 0n);
      const perTokenNanos = input.prices ? scaledDecimal(input.prices.outputUsdPerMillion, 1000n, true) : 0n;
      if (input.prices && perTokenNanos > 0n) {
        const byUsd = remainingUsdNanos / perTokenNanos;
        remaining = Math.min(remaining, byUsd > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(byUsd));
        // Thread 33: one per-run USD limit — min(remaining, requested priced at output) —
        // booked on the row AND handed to the runner config, so live grants never exceed the
        // ceiling in aggregate.
        const requestedNanos = scaledDecimal(input.prices.outputUsdPerMillion, BigInt(input.requestedTokens) * 1000n, true);
        usdLimitNanos = remainingUsdNanos < requestedNanos ? remainingUsdNanos : requestedNanos;
      } else {
        // No usable output price: enforce the USD balance directly by booking the full
        // remaining limit (threads 32/33) instead of omitting the USD bound.
        usdLimitNanos = remainingUsdNanos;
      }
      if (usdLimitNanos <= 0n) {
        throw new BillingError("ceiling_exceeded", `no remaining token ceiling for case ${input.caseId} (remaining USD balance is unverifiable or exhausted)`);
      }
    }
    const clamp = Math.min(input.requestedTokens, remaining);
    if (!Number.isSafeInteger(clamp) || clamp <= 0) {
      throw new BillingError("ceiling_exceeded", `no remaining token ceiling for case ${input.caseId} (remaining ${remaining} tokens is unverifiable or exhausted)`);
    }
    return {
      clamp, remaining,
      ...(remainingUsdNanos !== undefined ? { remainingUsd: Number(remainingUsdNanos) / 1e9 } : {}),
      ...(usdLimitNanos !== undefined ? { usdLimitUsd: Number(usdLimitNanos) / 1e9 } : {}),
    };
  };
  const ceilingReservation = (clamp: number): BillingReservationInput => ({
    id: input.id, kind: "case-gauntlet", runId: input.runId, assignmentId: input.assignmentId, attempt: input.attempt,
    sessionId: null, model: "gauntlet", inputTokens: 0, reservedOutputTokens: clamp, prices: input.prices,
  });
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const { state, version } = await readBillingState(service, caller);
    const existing = state.reservations[input.id];
    if (existing) {
      const existingFingerprint = JSON.stringify([existing.kind, existing.runId, existing.assignmentId, existing.attempt, existing.prices]);
      if (existing.kind !== "case-gauntlet" || existingFingerprint !== fingerprint) {
        throw new BillingError("identity_conflict", "Gauntlet reservation identity was reused for a different parent binding");
      }
      if (existing.status !== "released") {
        return { reservation: existing, claimed: false, clampTokens: existing.reservedOutputTokens, remainingTokens: existing.reservedOutputTokens };
      }
      const { clamp, remaining, remainingUsd, usdLimitUsd } = computeClamp(state);
      enforceCeilings({ reservation: ceilingReservation(clamp), existing: state }, input.ceilings);
      const reactivated: BillingReservation = {
        ...existing, status: "reserved", reservedOutputTokens: clamp, usage: undefined, actualCostUsd: undefined,
        reservedCostUsd: usdLimitUsd, costUsd: null, cause: "re-reserved after a proven no-dispatch release", updatedAt: new Date().toISOString(),
      };
      reactivated.costUsd = usdLimitUsd ?? conservativeCost(reactivated);
      state.reservations[input.id] = reactivated;
      try {
        await service.updateSharedState(caller, { threadId: EXPERTS_BILLING_THREAD, update: { snapshot: json(state) }, expectedVersion: version, idempotencyKey: `billing-gauntlet:${input.id}:${writerId}:${version}:reactivate` });
        return { reservation: reactivated, claimed: true, clampTokens: clamp, remainingTokens: remaining, ...(remainingUsd !== undefined ? { remainingUsd } : {}), ...(usdLimitUsd !== undefined ? { usdLimitUsd } : {}) };
      } catch (error) {
        if (!(error instanceof ServiceError) || !["failed_precondition", "unavailable", "already_exists"].includes(error.code)) throw error;
        continue;
      }
    }
    const { clamp, remaining, remainingUsd, usdLimitUsd } = computeClamp(state);
    enforceCeilings({ reservation: ceilingReservation(clamp), existing: state }, input.ceilings);
    const reservation: BillingReservation = {
      id: input.id, kind: "case-gauntlet", runId: input.runId, assignmentId: input.assignmentId, attempt: input.attempt, sessionId: null,
      model: "gauntlet", inputTokens: 0, reservedOutputTokens: clamp, prices: input.prices ?? null,
      reservedCostUsd: usdLimitUsd,
      status: "reserved", costUsd: null, cause: null, createdAt: new Date().toISOString(),
    };
    reservation.costUsd = usdLimitUsd ?? conservativeCost(reservation);
    state.reservations[input.id] = reservation;
    try {
      await service.updateSharedState(caller, { threadId: EXPERTS_BILLING_THREAD, update: { snapshot: json(state) }, expectedVersion: version, idempotencyKey: `billing-gauntlet:${input.id}:${writerId}:${version}` });
      return { reservation, claimed: true, clampTokens: clamp, remainingTokens: remaining, ...(remainingUsd !== undefined ? { remainingUsd } : {}), ...(usdLimitUsd !== undefined ? { usdLimitUsd } : {}) };
    } catch (error) {
      if (!(error instanceof ServiceError) || !["failed_precondition", "unavailable", "already_exists"].includes(error.code)) throw error;
    }
  }
  throw new Error("Expert billing ledger is busy; retry this reservation");
}

async function transitionReservation(service: RuntimeService, caller: Caller, id: string, apply: (reservation: BillingReservation) => BillingReservation): Promise<BillingReservation> {
  for (let attempt = 0; attempt < 30; attempt++) {
    const { state, version } = await readBillingState(service, caller);
    const existing = state.reservations[id];
    if (!existing) throw new BillingError("identity_conflict", `Billing reservation ${id} does not exist`);
    const updated = apply(structuredClone(existing));
    if (JSON.stringify(updated) === JSON.stringify(existing)) return existing;
    state.reservations[id] = updated;
    try {
      await service.updateSharedState(caller, { threadId: EXPERTS_BILLING_THREAD, update: { snapshot: json(state) }, expectedVersion: version, idempotencyKey: `billing-transition:${id}:${version}:${updated.status}` });
      return updated;
    } catch (error) {
      if (!(error instanceof ServiceError) || !["failed_precondition", "unavailable"].includes(error.code)) throw error;
    }
  }
  throw new Error("Expert billing ledger is busy; retry this transition");
}

/** A completed egress response is booked at the original worst-case amount, never at child-reported usage. */
export async function settleEgressCall(service: RuntimeService, caller: Caller, id: string): Promise<BillingReservation> {
  return transitionReservation(service, caller, id, reservation => {
    if (reservation.kind !== "rlm-egress") throw new BillingError("reconciliation_required", "Egress reservation cannot be settled");
    if (reservation.status === "settled" && reservation.cause === "response received; booked conservatively" && reservation.usage?.source === "unreported" && reservation.usage.inputTokens === reservation.inputTokens && reservation.usage.outputTokens === reservation.reservedOutputTokens && reservation.costUsd === conservativeCost(reservation)) return reservation;
    if (reservation.status !== "reserved") throw new BillingError("reconciliation_required", "Egress reservation cannot be settled");
    return { ...reservation, status: "settled", usage: { inputTokens: reservation.inputTokens, outputTokens: reservation.reservedOutputTokens, source: "unreported" }, costUsd: conservativeCost(reservation), cause: "response received; booked conservatively", updatedAt: new Date().toISOString() };
  });
}

/** Host-proven release for an egress reservation cancelled before dispatch began; excludes it from totals. */
export async function releaseEgressCall(service: RuntimeService, caller: Caller, id: string, cause: string): Promise<BillingReservation> {
  if (!cause) throw new BillingError("reconciliation_required", "Egress release requires a host cause");
  return transitionReservation(service, caller, id, reservation => {
    if (reservation.kind !== "rlm-egress") throw new BillingError("reconciliation_required", "Egress reservation cannot be released");
    if (reservation.status === "released" && reservation.cause === cause && reservation.costUsd === 0) return reservation;
    if (reservation.status !== "reserved") throw new BillingError("reconciliation_required", "Egress reservation cannot be released");
    return { ...reservation, status: "released", costUsd: 0, usage: undefined, cause, updatedAt: new Date().toISOString() };
  });
}

/** Settle a reservation with observed usage. Provider-reported usage replaces the conservative
 * reservation; unreported generations retain their full conservative amount. */
export async function settleModelCall(service: RuntimeService, caller: Caller, id: string, usage: BillingUsage, cause: string): Promise<BillingReservation> {
  return transitionReservation(service, caller, id, reservation => {
    if (reservation.kind === "rlm-egress") throw new BillingError("reconciliation_required", "Egress requires independent evidence");
    if (reservation.status !== "reserved" && reservation.status !== "settled") throw new BillingError("reconciliation_required", `Billing reservation ${id} is ${reservation.status} and cannot be settled`);
    const prices = reservation.prices;
    const costUsd = prices ? (usage.inputTokens * prices.inputUsdPerMillion + usage.outputTokens * prices.outputUsdPerMillion) / 1_000_000 : null;
    return { ...reservation, status: "settled", usage, costUsd, cause, updatedAt: new Date().toISOString() };
  });
}

/** Settle a gauntlet reservation from checkpoint readback (thread 7): tokens settle as observed
 * usage and the checkpoint's actual USD is stored verbatim (`null` = checkpoint reported no
 * valid USD, booked unknown — never repriced from tokens at the parent's prices). */
export async function settleGauntletCall(service: RuntimeService, caller: Caller, id: string, usage: BillingUsage, actualCostUsd: number | null, cause: string): Promise<BillingReservation> {
  if (actualCostUsd !== null && !(typeof actualCostUsd === "number" && Number.isFinite(actualCostUsd) && actualCostUsd >= 0)) {
    throw new BillingError("reconciliation_required", "Gauntlet settlement requires a valid actual USD amount or null (unknown)");
  }
  if (!Number.isSafeInteger(usage.inputTokens) || usage.inputTokens < 0 || !Number.isSafeInteger(usage.outputTokens) || usage.outputTokens < 0) {
    throw new BillingError("reconciliation_required", "Gauntlet settlement requires valid observed token usage");
  }
  return transitionReservation(service, caller, id, reservation => {
    if (reservation.kind !== "case-gauntlet") throw new BillingError("reconciliation_required", "Only a gauntlet reservation settles from a gauntlet checkpoint");
    if (reservation.status !== "reserved" && reservation.status !== "settled") throw new BillingError("reconciliation_required", `Billing reservation ${id} is ${reservation.status} and cannot be settled`);
    return { ...reservation, status: "settled", usage, actualCostUsd, costUsd: actualCostUsd, cause, updatedAt: new Date().toISOString() };
  });
}

/** Release a reservation whose dispatch provably never happened; it books nothing. */
export async function releaseModelCall(service: RuntimeService, caller: Caller, id: string, cause: string): Promise<BillingReservation> {
  return transitionReservation(service, caller, id, reservation => {
    if (reservation.kind === "rlm-egress") throw new BillingError("reconciliation_required", "Egress requires independent evidence");
    if (reservation.status !== "reserved") throw new BillingError("reconciliation_required", `Billing reservation ${id} is ${reservation.status} and cannot be released`);
    return { ...reservation, status: "released", costUsd: 0, usage: undefined, cause, updatedAt: new Date().toISOString() };
  });
}

/** Book an unresolvable reservation at its full conservative amount. Never zero, never repeated. */
export async function markReconciledUnknown(service: RuntimeService, caller: Caller, id: string, cause: string): Promise<BillingReservation> {
  return transitionReservation(service, caller, id, reservation => {
    if (reservation.status !== "reserved") throw new BillingError("reconciliation_required", `Billing reservation ${id} is ${reservation.status} and cannot be reconciled`);
    return {
      ...reservation, status: "reconciled-unknown",
      usage: { inputTokens: reservation.inputTokens, outputTokens: reservation.reservedOutputTokens, source: "reconciled-conservative" },
      costUsd: conservativeCost(reservation), cause, updatedAt: new Date().toISOString(),
    };
  });
}

export interface ReconcileVerdict {
  readonly outcome: "in-flight" | "settled" | "released" | "reconciled-unknown";
  readonly usage?: BillingUsage;
  readonly cause: string;
}

/** Evidence-based verdict for one reserved reservation: committed invocation outcomes settle,
 * provable no-dispatch releases, anything else books as unknown at the conservative amount. */
export type ReconcileInspector = (reservation: BillingReservation) => Promise<ReconcileVerdict>;

export async function reconcileBilling(service: RuntimeService, caller: Caller, inspect: ReconcileInspector): Promise<{ settled: number; released: number; unknown: number }> {
  const { state } = await readBillingState(service, caller);
  const result = { settled: 0, released: 0, unknown: 0 };
  for (const reservation of Object.values(state.reservations)) {
    if (reservation.status !== "reserved") continue;
    const verdict = await inspect(structuredClone(reservation));
    if (verdict.outcome === "in-flight") continue;
    if (verdict.outcome === "settled") { await settleModelCall(service, caller, reservation.id, verdict.usage!, verdict.cause); result.settled += 1; }
    else if (verdict.outcome === "released") { await releaseModelCall(service, caller, reservation.id, verdict.cause); result.released += 1; }
    else { await markReconciledUnknown(service, caller, reservation.id, verdict.cause); result.unknown += 1; }
  }
  return result;
}

/** Public, sanitized inspection view. Never exposes routes, credentials or private payloads. */
export function billingOverview(state: BillingState): {
  readonly reservations: readonly { readonly id: string; readonly kind: BillingKind; readonly status: BillingStatus; readonly model: string; readonly inputTokens: number; readonly reservedOutputTokens: number; readonly usage?: BillingUsage; readonly costUsd: number | null; readonly cause: string | null }[];
  readonly knownCostUsd: number;
  readonly unknownPriceCount: number;
} {
  const reservations = Object.values(state.reservations).map(reservation => ({
    id: reservation.id, kind: reservation.kind, status: reservation.status, model: reservation.model,
    inputTokens: reservation.inputTokens, reservedOutputTokens: reservation.reservedOutputTokens,
    ...(reservation.usage ? { usage: reservation.usage } : {}), costUsd: bookedCostUsd(reservation), cause: reservation.cause,
  })).sort((a, b) => a.id.localeCompare(b.id));
  const spend = billingSpend(state);
  return { reservations, knownCostUsd: spend.knownCostUsd, unknownPriceCount: spend.unknownPriceCount };
}

/** Operator-configured spending ceilings resolve from the authoritative settings projection.
 * An invalid stored value fails closed: the caller cannot dispatch under an unusable ceiling. */
export async function readSpendingCeilings(service: RuntimeService, caller: Caller): Promise<SpendingCeilings | undefined> {
  const rows = (await service.readProjection(caller, { name: "settings" })).rows;
  const current = rows.find(row => row.key === "current" || row.key === `${caller.tenant}/current`)?.value as { spending?: unknown } | undefined;
  if (current?.spending === undefined || current?.spending === null) return undefined;
  return parseSpendingCeilings(current.spending);
}

function invocationIndexOf(reservation: BillingReservation): number {
  const segments = reservation.id.split(":");
  let tail = segments.pop() ?? "";
  // Recovery generations carry an ":rN" suffix after the invocation index.
  if (/^r\d+$/.test(tail)) tail = segments.pop() ?? "";
  const index = Number(tail);
  return Number.isSafeInteger(index) && index >= 0 ? index : -1;
}

function reportedUsagePayload(payload: unknown): { inputTokens: number; outputTokens: number } | undefined {
  const usage = (payload as { result?: { usage?: { inputTokens?: unknown; outputTokens?: unknown } } } | undefined)?.result?.usage;
  return usage && Number.isSafeInteger(usage.inputTokens) && Number(usage.inputTokens) >= 0 && Number.isSafeInteger(usage.outputTokens) && Number(usage.outputTokens) >= 0
    ? { inputTokens: Number(usage.inputTokens), outputTokens: Number(usage.outputTokens) } : undefined;
}

/** Evidence-based reconciliation for reservations whose owner died before settling. A committed
 * invocation outcome settles from provider-reported usage (or conservatively when the committed
 * call failed or went unreported); a live run stays in flight; anything else — including erased
 * evidence — books the full conservative amount as unknown rather than guessing or repeating. */
export function runInvocationInspector(service: RuntimeService, caller: Caller): ReconcileInspector {
  return async reservation => {
    // Egress dispatch has its own evidence; an ordinary model invocation cannot settle it.
    if (reservation.kind === "rlm-egress") return { outcome: "in-flight", cause: "egress outcome requires independent reconciliation" };
    // SEA-Forge#145: a gauntlet reservation reconciles only from the gauntlet checkpoint, which
    // the case.escalate sweep owns; boot reconciliation must not book it unknown underneath a
    // still-running gauntlet process, nor settle it from an unrelated run invocation.
    if (reservation.kind === "case-gauntlet") return { outcome: "in-flight", cause: "case-gauntlet outcome reconciles from the gauntlet checkpoint via the case.escalate sweep" };
    const capability = reservation.kind === "expert-model" ? "expert.model.generate" : "model.generate";
    if (!reservation.runId) return { outcome: "reconciled-unknown", cause: "reservation records no owning run" };
    let run: { status?: string } | undefined;
    try { run = await service.getRun(caller, { runId: reservation.runId }); }
    catch { return { outcome: "reconciled-unknown", cause: "owning run is missing from authoritative state" }; }
    if (run && ["running", "waiting"].includes(run.status ?? "")) return { outcome: "in-flight", cause: "owning run is still active" };
    const invocations: { erasure?: unknown; payload: unknown }[] = [];
    try {
      for await (const event of service.events(caller, { runId: reservation.runId })) {
        if (event.eventType === "run.invocation" && event.metadata?.capability === capability) invocations.push({ erasure: event.erasure, payload: event.payload });
      }
    } catch {
      return { outcome: "reconciled-unknown", cause: "owning run event history is unavailable" };
    }
    const index = invocationIndexOf(reservation);
    const committed = index >= 0 ? invocations[index] : undefined;
    if (!committed) return { outcome: "reconciled-unknown", cause: "no committed invocation outcome; the dispatch outcome cannot be established" };
    if (committed.erasure) return { outcome: "reconciled-unknown", cause: "the committed invocation outcome was erased" };
    const usage = reportedUsagePayload(committed.payload);
    return usage
      ? { outcome: "settled", usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, source: "provider" }, cause: "settled from the committed provider-reported invocation" }
      : { outcome: "settled", usage: { inputTokens: reservation.inputTokens, outputTokens: reservation.reservedOutputTokens, source: "reconciled-conservative" }, cause: "settled conservatively from the committed failed or unreported invocation" };
  };
}
