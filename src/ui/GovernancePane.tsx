// Settings → Governance & evidence: which authority decides approvals (SEA-Forge or Workbench), whether
// settlement runs, and the proof that judges the selected workspace's agent runs. Every block degrades to a
// plain message: the capabilities are read-only or operator-only, and the UI works without governance.
import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { useCognate } from "@godspeedai/cognate-react";
import { copyToClipboard } from "./download.ts";
import { ConnectHorizon } from "./ConnectHorizon.tsx";

interface GovernanceStatus {
  readonly mode: "off" | "sea-forge";
  readonly worldRef?: string;
  readonly operator?: string;
  readonly service?: string;
}

interface ProofSource {
  readonly kind: "swe_seed_eval_spec";
  readonly specPath: string;
  readonly specSha256: string;
  readonly specId: string;
  readonly specVersion: string;
  readonly checkId: string;
}

interface DeclaredProof {
  readonly workspaceId: string;
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly timeoutS?: number;
  readonly declaredBy?: string;
  readonly source?: ProofSource;
}

interface ProofCurrent {
  readonly settlementActive: boolean;
  readonly proofSource: "any" | "swe_seed";
  readonly sweSeedConfigured: boolean;
  readonly declared: DeclaredProof | null;
}

interface SettlementWriterCurrent {
  readonly workspaceId: string;
  readonly settlementWriter: "legacy" | "converged" | "paused";
  readonly writerEpoch: number;
  readonly executionWorldId: string | null;
  readonly worldKind: string | null;
}

interface CutoverPreflightResult {
  readonly eligible: boolean;
  readonly blockers: readonly { readonly kind: string; readonly reason: string }[];
  readonly hardBlockers: readonly { readonly kind: string; readonly reason: string }[];
  readonly remains: readonly { readonly kind: string; readonly disposition: string }[];
}

/** The capability's own message, unprefixed-stripped and unchanged: the operator sees what was refused. */
function verbatimError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const json = /failed: (\{.*\})\s*$/s.exec(raw)?.[1];
  if (json) {
    try {
      const message = (JSON.parse(json) as { message?: string }).message;
      if (message) return message;
    } catch {
      /* fall through to the raw text */
    }
  }
  return raw;
}

const SOURCE_LABEL: Record<ProofCurrent["proofSource"], string> = {
  any: "any: a typed command or a SWE_SEED contract",
  swe_seed: "swe_seed: only SWE_SEED contracts",
};

/** Short digest for display; the full value stays in the title attribute. */
function shortSha(value: string): string {
  const hex = value.replace(/^sha256:/, "");
  return `sha256:${hex.slice(0, 12)}…`;
}

function GovernanceAuthority() {
  const client = useCognate();
  const [status, setStatus] = useState<GovernanceStatus | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let live = true;
    client
      .invoke("governance.status", {} as never)
      .then((result) => {
        if (live) setStatus(result as unknown as GovernanceStatus);
      })
      .catch((e: unknown) => {
        if (live) setError(verbatimError(e));
      });
    return () => {
      live = false;
    };
  }, [client]);

  const copyWorldRef = async (worldRef: string) => {
    setCopied(await copyToClipboard(worldRef));
  };

  return (
    <section aria-labelledby="governance-authority-heading" className="provider-card governance-card">
      <h4 id="governance-authority-heading">Authority</h4>
      {error !== undefined ? (
        <p role="alert" className="form-error">
          {error}
        </p>
      ) : status === undefined ? (
        <p className="settings-subtitle">Checking the approval authority…</p>
      ) : status.mode === "sea-forge" ? (
        <>
          <p className="settings-description">SEA-Forge decides every capability and action. Agent edits, shell commands and code runs wait for your approval.</p>
          <div className="plugin-row-text">
            <span className="plugin-description">World ref</span>
            <span className="governance-world-ref">
              <code title={status.worldRef}>{status.worldRef}</code>
              <button type="button" className="governance-copy" aria-label="Copy world ref" onClick={() => void copyWorldRef(status.worldRef ?? "")}>
                Copy
              </button>
              {copied && (
                <span role="status" className="settings-subtitle">
                  {" "}
                  Copied
                </span>
              )}
            </span>
          </div>
          <div className="plugin-row-text">
            <span className="plugin-description">Operator actor</span>
            <code>{status.operator}</code>
          </div>
          <div className="plugin-row-text">
            <span className="plugin-description">Service actor</span>
            <code>{status.service}</code>
          </div>
        </>
      ) : (
        <p className="settings-description">
          Workbench decides its own approvals. To let an external SEA-Forge service decide instead, enable it when the host starts.{" "}
          <TechNote>COGNATE_GOVERNANCE=sea-forge · docs/sea-forge-authority.md</TechNote>
        </p>
      )}
    </section>
  );
}

function GovernanceSettlement({ current, currentError }: { readonly current: ProofCurrent | undefined; readonly currentError: string | undefined }) {
  // workspace.proof.current answers with the settlement configuration even when no workspace is selected.
  const error = currentError;
  const on = current?.settlementActive;
  const proofSource = current?.proofSource;

  return (
    <section aria-labelledby="governance-settlement-heading" className="provider-card governance-card">
      <h4 id="governance-settlement-heading">Settlement</h4>
      {error !== undefined ? (
        <p role="alert" className="form-error">
          {error}
        </p>
      ) : on === undefined ? (
        <p className="settings-subtitle">Checking settlement…</p>
      ) : on ? (
        <>
          <p className="settings-description">Settlement is on. SEA-Forge settles each agent run on the evidence RealityTrace recorded.</p>
          {proofSource !== undefined && (
            <div className="plugin-row-text">
              <span className="plugin-description">Proof source</span>
              <span>{SOURCE_LABEL[proofSource]}</span>
            </div>
          )}
        </>
      ) : (
        <p className="settings-description">
          Settlement is off: completed work is not being recorded with an outside reality check. Enable SEA-Forge governance and configure the RealityTrace tool when the host starts to turn it on.{" "}
          <TechNote>COGNATE_GOVERNANCE=sea-forge · COGNATE_REALITYTRACE_BIN · COGNATE_REALITYTRACE_DATA_HOME · COGNATE_REALITYTRACE_STATE_HOME · docs/sea-forge-authority.md</TechNote>
        </p>
      )}
    </section>
  );
}

type ProofTab = "contract" | "command";

function ProofDeclaration({ workspaceId, current, onDeclared }: { readonly workspaceId: string; readonly current: ProofCurrent; readonly onDeclared: () => void }) {
  const client = useCognate();
  const commandAllowed = current.proofSource !== "swe_seed";
  const [tab, setTab] = useState<ProofTab>(commandAllowed ? "command" : "contract");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [confirmation, setConfirmation] = useState<string | undefined>(undefined);
  // SWE_SEED contract fields
  const [specPath, setSpecPath] = useState("");
  const [specSha256, setSpecSha256] = useState("");
  const [checkId, setCheckId] = useState("");
  const [contractTimeout, setContractTimeout] = useState("");
  // Command fields
  const [argvText, setArgvText] = useState("");
  const [cwd, setCwd] = useState("");
  const [commandTimeout, setCommandTimeout] = useState("");

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    setConfirmation(undefined);
    try {
      if (tab === "contract") {
        const timeout = contractTimeout.trim() === "" ? {} : { timeoutS: Number(contractTimeout) };
        await client.invoke("workspace.proof.declare_contract", { workspaceId, specPath: specPath.trim(), specSha256: specSha256.trim(), checkId: checkId.trim(), ...timeout } as never);
        setConfirmation("SWE_SEED contract declared. It applies to runs that start from now on.");
      } else {
        const argv = argvText.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
        const dir = cwd.trim() === "" ? {} : { cwd: cwd.trim() };
        const timeout = commandTimeout.trim() === "" ? {} : { timeoutS: Number(commandTimeout) };
        await client.invoke("workspace.proof.declare", { workspaceId, argv, ...dir, ...timeout } as never);
        setConfirmation("Command proof declared. It applies to runs that start from now on.");
      }
      onDeclared();
    } catch (e) {
      setError(verbatimError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} aria-label="Declare proof" className="provider-card">
      {commandAllowed ? (
        <div role="tablist" aria-label="Proof kind" className="add-provider-tabs">
          <button type="button" role="tab" id="proof-tab-command" aria-selected={tab === "command"} aria-controls="proof-panel" className={tab === "command" ? "tab active" : "tab"} onClick={() => setTab("command")}>
            Command
          </button>
          <button type="button" role="tab" id="proof-tab-contract" aria-selected={tab === "contract"} aria-controls="proof-panel" className={tab === "contract" ? "tab active" : "tab"} onClick={() => setTab("contract")}>
            SWE_SEED contract
          </button>
        </div>
      ) : (
        <p className="settings-subtitle">Command proofs are turned off: this host accepts only SWE_SEED contracts. <TechNote>COGNATE_PROOF_SOURCE=swe_seed</TechNote></p>
      )}
      <div role="tabpanel" id="proof-panel" aria-labelledby={commandAllowed ? `proof-tab-${tab}` : undefined}>
        {tab === "contract" ? (
          <>
            {!current.sweSeedConfigured && <p className="settings-subtitle">The SWE_SEED tool is not set up on this host, so a contract cannot be declared yet. <TechNote>COGNATE_SWE_SEED_BIN</TechNote></p>}
            <label>
              Spec path (relative to the workspace)
              <input value={specPath} onChange={(e) => setSpecPath(e.currentTarget.value)} placeholder="eval/spec.toml" required />
            </label>
            <label>
              SHA-256
              <input value={specSha256} onChange={(e) => setSpecSha256(e.currentTarget.value)} placeholder="sha256:…" required />
            </label>
            <label>
              Check id
              <input value={checkId} onChange={(e) => setCheckId(e.currentTarget.value)} placeholder="tests-pass" required />
            </label>
            <label>
              Timeout seconds (optional)
              <input type="number" min={1} max={3600} step={1} value={contractTimeout} onChange={(e) => setContractTimeout(e.currentTarget.value)} />
            </label>
          </>
        ) : (
          <>
            <label>
              Command (one argument per line)
              <textarea aria-label="Command (one argument per line)" value={argvText} onChange={(e) => setArgvText(e.currentTarget.value)} rows={3} placeholder={"bun\ntest"} required />
            </label>
            <label>
              Working directory (optional)
              <input value={cwd} onChange={(e) => setCwd(e.currentTarget.value)} placeholder="." />
            </label>
            <label>
              Timeout seconds (optional)
              <input type="number" min={1} max={3600} step={1} value={commandTimeout} onChange={(e) => setCommandTimeout(e.currentTarget.value)} />
            </label>
          </>
        )}
      </div>
      {error !== undefined && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {confirmation !== undefined && (
        <p role="status" className="settings-subtitle">
          {confirmation}
        </p>
      )}
      <div className="modal-actions">
        <button type="submit" disabled={busy}>
          {busy ? "Declaring…" : "Declare proof"}
        </button>
      </div>
    </form>
  );
}

function GovernanceProof({
  workspaceId,
  current,
  error,
  onDeclared,
}: {
  readonly workspaceId: string | undefined;
  readonly current: ProofCurrent | undefined;
  readonly error: string | undefined;
  readonly onDeclared: () => void;
}) {
  if (workspaceId === undefined) {
    return (
      <section aria-labelledby="governance-proof-heading" className="provider-card governance-card">
        <h4 id="governance-proof-heading">Proof for the selected workspace</h4>
        <p className="settings-description">Select a workspace to declare the proof that judges its agent runs.</p>
      </section>
    );
  }
  const declared = current?.declared ?? null;
  const source = declared?.source;
  return (
    <section aria-labelledby="governance-proof-heading" className="provider-card governance-card">
      <h4 id="governance-proof-heading">Proof for the selected workspace</h4>
      {error !== undefined ? (
        <p role="alert" className="form-error">
          {error}
        </p>
      ) : current === undefined ? (
        <p className="settings-subtitle">Loading the proof…</p>
      ) : declared === null ? (
        <p className="settings-description">No proof declared. Agent runs in this workspace are not settled.</p>
      ) : (
        <>
          {source !== undefined ? (
            <dl className="governance-proof-facts">
              <dt>Spec path</dt>
              <dd>
                <code>{source.specPath}</code>
              </dd>
              <dt>Check id</dt>
              <dd>
                <code>{source.checkId}</code>
              </dd>
              <dt>Spec</dt>
              <dd>
                <code>
                  {source.specId} {source.specVersion}
                </code>
              </dd>
              <dt>SHA-256</dt>
              <dd>
                <code title={source.specSha256}>{shortSha(source.specSha256)}</code>
              </dd>
              <dt>Declared by</dt>
              <dd>
                <code>{declared.declaredBy ?? "unknown"}</code>
              </dd>
            </dl>
          ) : (
            <dl className="governance-proof-facts">
              <dt>Command</dt>
              <dd>
                <code>{(declared.argv ?? []).join(" ")}</code>
              </dd>
              <dt>Declared by</dt>
              <dd>
                <code>{declared.declaredBy ?? "unknown"}</code>
              </dd>
            </dl>
          )}
          <p className="settings-subtitle">Applies to runs that start after it was declared.</p>
        </>
      )}
      {current !== undefined && (
        <ProofDeclaration key={workspaceId} workspaceId={workspaceId} current={current} onDeclared={onDeclared} />
      )}
    </section>
  );
}

/** #222: the selected workspace's settlement writer (mode + epoch), its cutover preflight, and
 *  the operator-only Cut over / Pause actions. Cutover events are governance events: they never
 *  render as Conversation rows. Refusals surface verbatim (the capability's own message). */
function GovernanceSettlementWriter({ workspaceId }: { readonly workspaceId: string | undefined }) {
  const client = useCognate();
  const [current, setCurrent] = useState<SettlementWriterCurrent | undefined>(undefined);
  const [preflight, setPreflight] = useState<CutoverPreflightResult | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [invalidate, setInvalidate] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    setCurrent(undefined);
    setPreflight(undefined);
    setError(undefined);
    setInvalidate(false);
  }, [workspaceId]);

  useEffect(() => {
    if (workspaceId === undefined) return;
    let live = true;
    client
      .invoke("workspace.settlement.current", { workspaceId } as never)
      .then((result) => {
        if (live) setCurrent(result as unknown as SettlementWriterCurrent);
      })
      .catch((e: unknown) => {
        if (live) setError(verbatimError(e));
      });
    return () => {
      live = false;
    };
  }, [client, workspaceId, revision]);

  const checkPreflight = async () => {
    if (workspaceId === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      setPreflight((await client.invoke("workspace.settlement.preflight", { workspaceId } as never)) as unknown as CutoverPreflightResult);
    } catch (e) {
      setError(verbatimError(e));
    } finally {
      setBusy(false);
    }
  };

  const act = async (capability: string) => {
    if (workspaceId === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      await client.invoke(capability, (capability === "workspace.settlement.cutover" ? { workspaceId, invalidate } : { workspaceId }) as never);
      // #73 T17: invalidation consent is one-shot — clear it so a later Pause→Resume cannot
      // silently re-send a stale invalidate:true against fresh blockers.
      setInvalidate(false);
      setRevision((r) => r + 1);
      setPreflight(undefined);
    } catch (e) {
      setError(verbatimError(e));
    } finally {
      setBusy(false);
    }
  };

  if (workspaceId === undefined) {
    return (
      <section aria-labelledby="governance-writer-heading" className="provider-card governance-card">
        <h4 id="governance-writer-heading">Settlement writer</h4>
        <p className="settings-description">Select a workspace to see its settlement writer and cutover state.</p>
      </section>
    );
  }

  const mode = current?.settlementWriter;
  return (
    <section aria-labelledby="governance-writer-heading" className="provider-card governance-card">
      <h4 id="governance-writer-heading">Settlement writer</h4>
      {error !== undefined ? (
        <p role="alert" className="form-error">
          {error}
        </p>
      ) : current === undefined ? (
        <p className="settings-subtitle">Checking the settlement writer…</p>
      ) : (
        <>
          <dl className="governance-proof-facts">
            <dt>Writer</dt>
            <dd>
              <code>{mode}</code> (epoch {current.writerEpoch})
            </dd>
            <dt>Execution world</dt>
            <dd>
              <code>{current.worldKind ?? "unknown"}</code>
            </dd>
          </dl>
          {mode === "legacy" && <p className="settings-description">This workspace still settles on local workspace proofs. Cutting it over moves new runs to the converged SEA-Forge criterion path at epoch 1; history and labels are untouched.</p>}
          {mode === "converged" && <p className="settings-description">Converged: new runs settle only through SEA-Forge criterion decisions. Pausing stops new settlement presentations; recorded outcomes stay inspectable.</p>}
          {mode === "paused" && <p className="settings-description">Paused: the writer issues no new settlement decision for this workspace. Resuming cuts over again at the next epoch.</p>}
        </>
      )}
      {preflight !== undefined && (
        <div>
          <p className="settings-subtitle" role="status">
            Preflight: {preflight.eligible ? "eligible — no blockers" : `${preflight.blockers.length} blocker(s)`}
          </p>
          {preflight.blockers.map((b, i) => (
            <p key={`${b.kind}-${i}`} className="settings-description" role="alert">
              <code>{b.kind}</code>: {b.reason}
            </p>
          ))}
          {preflight.remains.length > 0 && <p className="settings-subtitle">Remains with fresh admission at dispatch: {preflight.remains.map((r) => r.kind).join(", ")}.</p>}
          {preflight.blockers.length > 0 && preflight.hardBlockers.length === 0 && (
            <label className="settings-description">
              <input type="checkbox" checked={invalidate} onChange={(e) => setInvalidate(e.currentTarget.checked)} /> Invalidate pending authority by epoch bump on cutover
            </label>
          )}
        </div>
      )}
      <div className="modal-actions">
        <button type="button" disabled={busy} onClick={() => void checkPreflight()}>
          Check preflight
        </button>
        {(mode === "legacy" || mode === "paused") && (
          <button type="button" disabled={busy || current === undefined} onClick={() => void act("workspace.settlement.cutover")}>
            {mode === "paused" ? "Resume (cut over)" : "Cut over"}
          </button>
        )}
        {mode === "converged" && (
          <button type="button" disabled={busy || current === undefined} onClick={() => void act("workspace.settlement.pause")}>
            Pause writer
          </button>
        )}
      </div>
    </section>
  );
}

/** Settings → Governance & evidence. Owns the selected workspace's proof so the settlement and proof blocks
 *  agree, and refreshes it after a declaration. */
export function GovernancePane({ workspaceId }: { readonly workspaceId: string | undefined }) {
  const client = useCognate();
  const [current, setCurrent] = useState<ProofCurrent | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    setCurrent(undefined);
    setError(undefined);
  }, [workspaceId]);

  useEffect(() => {
    let live = true;
    client
      .invoke("workspace.proof.current", (workspaceId === undefined ? {} : { workspaceId }) as never)
      .then((result) => {
        if (live) setCurrent(result as unknown as ProofCurrent);
      })
      .catch((e: unknown) => {
        if (live) setError(verbatimError(e));
      });
    return () => {
      live = false;
    };
  }, [client, workspaceId, revision]);

  const onDeclared = useCallback(() => setRevision((r) => r + 1), []);

  return (
    <>
      <GovernanceAuthority />
      <GovernanceSettlement current={current} currentError={error} />
      <GovernanceProof workspaceId={workspaceId} current={current} error={error} onDeclared={onDeclared} />
      <GovernanceSettlementWriter workspaceId={workspaceId} />
      <ConnectHorizon />
    </>
  );
}

/** Host setup names (environment variables, doc paths) stay out of the way until asked for. */
function TechNote({ children }: { readonly children: React.ReactNode }) {
  return (
    <details className="settings-tech-details">
      <summary>Host setup details</summary>
      <span className="settings-tech">{children}</span>
    </details>
  );
}
