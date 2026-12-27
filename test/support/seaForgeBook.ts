// SEA-Forge as the port sees it, kept in memory, for tests that are about Workbench. It keeps the rules of the real one that matter
// here: a question has one answer for good, the same name with other contents is refused, an approval is for one question and one
// use, and settling needs a comparison of what was expected with what was found. `J-CELL-AUTHORITY` runs against the real one.
import { digestOfText, type Question, type Ruling, type WorkAuthority } from "../../src/institutions/authority.ts";
import { sha256 } from "../../src/institutions/manifest.ts";

const DIGITS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ulid = (n: number): string => `01K${[...Array(23)].map((_, i) => DIGITS[Math.floor(n / 32 ** (22 - i)) % 32]).join("")}`;
type Answer = "allow" | "deny" | "ask";

export function seaForgeBook(name: string) {
  const world = `world:${name}@sha256:${"a".repeat(64)}`, decisions = new Map<string, { digest: string; ruling: Ruling }>(), approvals = new Map<string, { q: string; state: "pending" | "approved" | "rejected" | "expired" | "used" }>(), settled = new Map<string, { status: "settled" | "rejected"; ledgerEntry: string }>(), evidence = new Map<string, { ok: boolean; ledgerEntry: string }>();
  let entries = 0;
  const book = {
    /** What its policy says now. A test changes it as a person would change the policy file. */
    policy: (_q: Question): Answer => "allow" as Answer, up: true, log: [] as { op: string; id: string; resource: string; claims: Question["claims"]; said: "allow" | "deny" | "ask" }[], settlements: [] as { operationId: string; status: string }[], observed: 0, submitted: evidence, now: () => Date.now(),
    /** Lets time pass for everything it has decided so far. */
    age: (ms: number) => { for (const { ruling } of decisions.values()) if ("allowed" in ruling) (ruling.allowed as { at: string }).at = new Date(Date.parse(ruling.allowed.at) - ms).toISOString(); },
    allowed: (operation: string) => book.log.filter((l) => l.op === operation && l.said === "allow"), denied: (operation: string) => book.log.filter((l) => l.op === operation && l.said === "deny"),
    expire: () => { for (const a of approvals.values()) if (a.state === "pending") a.state = "expired"; }, approvals,
    port: undefined as unknown as WorkAuthority,
  };
  const rule: WorkAuthority["rule"] = async (q, approval) => {
    if (!book.up) return { silent: "unreachable: no socket" };
    const id = approval ? `${q.id}-approved` : q.id, digest = sha256(q), known = decisions.get(id);
    if (known) return known.digest === digest ? known.ruling : { silent: "ledger_integrity_error: the operation was recorded with other contents" };
    const permit = () => ({ allowed: { operationId: id, decisionId: `env-authority_decision-${id}`, ledgerEntry: ulid(++entries), worldRef: world, at: new Date(book.now()).toISOString(), ...(approval ? { approvalId: approval } : {}) } });
    let ruling: Ruling, said = book.policy(q);
    if (approval) {
      const a = approvals.get(approval);
      if (a?.state !== "approved" || a.q !== q.id) return { silent: "approval_invalid: it is not an approval of this" };
      a.state = "used"; said = "allow"; ruling = permit();
    } else if (said === "allow") ruling = permit();
    else if (said === "deny") ruling = { refused: "SEA-Forge does not allow it" };
    else { approvals.set(`apr-${id}`, { q: q.id, state: "pending" }); ruling = { approval: `apr-${id}`, until: new Date(Date.now() + 3_600_000).toISOString() }; }
    book.log.push({ op: q.operation, id, resource: q.resource, claims: q.claims, said });
    decisions.set(id, { digest, ruling });
    return ruling;
  };
  book.port = {
    worldRef: world, rule,
    standing: async (approval) => { if (!book.up) throw new Error("unreachable: no socket"); return approvals.get(approval)?.state ?? "unknown"; },
    resolve: async (approval, answer) => { const a = approvals.get(approval); if (!book.up) throw new Error("SEA-Forge cannot be reached. Nothing was decided"); if (a?.state !== "pending") throw new Error("It is not waiting for an answer"); a.state = answer; },
    observe: async (held) => {
      const found = (held.found ?? "").split("\n"), ok = Boolean(held.expected) && held.expected!.split("\n").every((l) => found.includes(l));
      book.observed++;
      return { evidenceId: `sxr-${held.operationId}`, observationId: `obs-${held.operationId}`, targetDigest: digestOfText(`${held.expected}${held.found}`), exitCode: ok ? 0 : 1, at: new Date(book.now()).toISOString(), row: { ok }, question: { text: "Did it end as expected?" }, world: {} };
    },
    submit: async (held, seen) => {
      if (!book.up) throw new Error("unreachable: no socket");
      const again = await rule({ ...held.question, claims: { ...held.question.claims, expects: digestOfText(held.expected ?? "") } }, held.approvalId);
      if (!("allowed" in again) || again.allowed.ledgerEntry !== held.ledgerEntry) throw new Error("What was expected is not what SEA-Forge allowed, so it is not settled");
      if (!seen.row) throw new Error("evidence_error: there is nothing in it");
      if (!evidence.has(held.operationId)) evidence.set(held.operationId, { ok: seen.exitCode === 0, ledgerEntry: ulid(++entries) });
      return { evidenceId: seen.evidenceId, envelopeId: `env-evidence_packet-${held.operationId}-1`, ledgerEntry: evidence.get(held.operationId)!.ledgerEntry };
    },
    settle: async (held) => {
      if (!book.up) throw new Error("unreachable: no socket");
      const given = evidence.get(held.operationId);
      if (!given) throw new Error("evidence_error: no evidence was given for it");
      // Settling is final: a second time gives back the first.
      if (!settled.has(held.operationId)) { const status = given.ok ? "settled" as const : "rejected" as const; settled.set(held.operationId, { status, ledgerEntry: ulid(++entries) }); book.settlements.push({ operationId: held.operationId, status }); }
      return { ...settled.get(held.operationId)!, envelopeId: `env-settlement_packet-${held.operationId}-1` };
    },
  };
  return book;
}
export type Book = ReturnType<typeof seaForgeBook>;
