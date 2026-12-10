// Governed settlement (P03): what SEA-Forge settled for this session's agent runs, on the evidence
// RealityTrace recorded when it ran the workspace's declared proof. Workbench only reports it.
import { useEffect, useState } from "react";

export interface SettlementOperation {
  readonly runId: string;
  readonly operationId: string;
  readonly capability: string;
  readonly status: "settled" | "rejected" | "unsettled" | "refused" | "not-attempted";
  readonly final: boolean;
  readonly exitCode?: number | null;
  readonly targetDigest?: string;
  readonly reason?: string;
  // #215 criterion block, carried on workbench.settlement.recorded payloads from
  // `settlement.status` (no new capability): SEA-Forge's criterion decision (or refusal)
  // for the attempt this operation belongs to, distinguished from a local refusal.
  readonly criterionBasis?: "sea-decision" | "sea-refused" | "sea-none" | "local-refusal";
  readonly criterionDecision?: { readonly outcome?: string; readonly reasons?: readonly string[] };
  readonly criterionDecisionRefused?: { readonly error?: string; readonly error_class?: string };
  readonly presentedOperationId?: string;
  readonly attemptId?: string;
  readonly observationId?: string;
}

const LABEL: Record<SettlementOperation["status"], string> = {
  settled: "Settled",
  rejected: "Rejected",
  unsettled: "Unsettled",
  refused: "Refused by SEA-Forge",
  "not-attempted": "Not settled",
};

/** The criterion line for one operation, from the settlement payload's criterion block. */
function criterionLine(op: SettlementOperation): string | undefined {
  if (op.criterionBasis === "sea-decision" && op.criterionDecision) {
    const outcome = op.criterionDecision.outcome ?? "unsettled";
    const reasons = op.criterionDecision.reasons?.length ? ` — ${op.criterionDecision.reasons.join("; ")}` : "";
    if (outcome === "accepted") return `Criterion settled${reasons}`;
    if (outcome === "contradicted") return `Criterion contradicted${reasons}`;
    return `Criterion unsettled (${outcome})${reasons}`;
  }
  if (op.criterionBasis === "sea-refused") {
    const detail = op.criterionDecisionRefused?.error ?? op.reason ?? "SEA-Forge refused the criterion decision";
    return `Criterion unsettled — SEA-Forge refused the criterion decision: ${detail}`;
  }
  if (op.criterionBasis === "local-refusal") return `Criterion not presented${op.reason ? `: ${op.reason}` : ""}`;
  if (op.criterionBasis === "sea-none") return `Criterion unsettled — SEA-Forge reported no criterion decision${op.reason ? `: ${op.reason}` : ""}`;
  return undefined;
}

export function SettlementCard({ operations }: { readonly operations: readonly SettlementOperation[] }) {
  if (operations.length === 0) return null;
  return (
    <section className="experts-review" aria-label="Settlement">
      <h4>Settlement</h4>
      <ul>
        {operations.map((op) => (
          <li key={op.operationId} data-status={op.status}>
            <strong>{LABEL[op.status]}</strong> · {op.capability}
            {op.exitCode !== undefined && op.exitCode !== null && <> · proof exited {op.exitCode}</>}
            {op.targetDigest && <> · verified <code title={op.targetDigest}>{op.targetDigest.slice(0, 19)}…</code></>}
            {criterionLine(op) && <p className="settings-description">{criterionLine(op)}</p>}
            {(op.attemptId || op.observationId) && (
              <p className="settings-description">
                {op.attemptId && <>attempt <code>{op.attemptId}</code></>}
                {op.attemptId && op.observationId && " · "}
                {op.observationId && <>observation <code>{op.observationId}</code></>}
              </p>
            )}
            {op.reason && !(criterionLine(op) && (op.criterionBasis === "local-refusal" || op.criterionBasis === "sea-none")) && <p className="settings-description">{op.reason}</p>}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Polls `settlement.status` for a session while it is open. */
export function useSessionSettlement(
  load: (sessionId: string) => Promise<{ readonly active: boolean; readonly operations: readonly SettlementOperation[] }>,
  sessionId: string | undefined,
  pollMs = 3000,
): readonly SettlementOperation[] {
  const [operations, setOperations] = useState<readonly SettlementOperation[]>([]);
  useEffect(() => {
    setOperations([]);
    if (!sessionId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const status = await load(sessionId);
        if (cancelled) return;
        setOperations(status.operations);
        if (!status.active) return;
      } catch {
        if (cancelled) return;
      }
      timer = setTimeout(() => void tick(), pollMs);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [load, sessionId, pollMs]);
  return operations;
}
