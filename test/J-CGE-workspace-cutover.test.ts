// SEA-Forge#222: cut a Workbench workspace over to the converged settlement path.
//
// Fake/offline seams (house style): pure projection folds, a pure preflight enumeration, the
// criterion-admission bridge against a fake SEA socket, the settlement orchestrator against a
// fake SEA socket + stub SXR/RT CLIs + fake contained provider (adapted from
// J-CGE-verifier-settlement's rig), and bootApp journeys over the real capability surface.
// The live leg is test/J-CGE-222-live-cutover.test.ts (gated; NOT_RUN without the stack env).
//
// Coordinator rulings under test: R1 world.settle refused in converged workspaces only;
// R2 pause = admission/writer pause (no presentations/issuance; dispositions remain);
// R3 bubblewrap-only eligibility; R4 dedicated receipt mode refuses cutover (typed, env named);
// R5 writer mode resolved as of run.started position; R6 epoch never decreases, rollback = paused;
// R7 WB-local drain (preflight + epoch invalidation); R8 governance events, not Conversation rows;
// R9 durable CAS writer claim per workspace+epoch; R10 WB epoch eviction + SEA scope checks.
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { readSurface } from "@godspeedai/cognate-ui-astryx";
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import { workspacesProjection } from "../src/projections/workspaces.ts";
import { PROJECTION_REGISTRY } from "../src/server.ts";
import {
  admitSettlementWriter,
  createWorkspaceFence,
  writerEventEstablishes,
  writerStateAsOf,
  writerStateFromRow,
  CUTOVER_EVENT,
  PAUSED_EVENT,
  type WriterState,
} from "../src/settlement/writer.ts";
import { computeCutoverPreflight } from "../src/workbench/cutoverPreflight.ts";
import { createSettlementOrchestrator, SETTLEMENT_EVIDENCE, SETTLEMENT_RECORDED } from "../src/settlement/orchestrator.ts";
import { adoptCriterion, toApprovedCriterionView, type CriterionInstrument } from "../src/workbench/criterion.ts";
import { signerFromSeed } from "../src/settlement/sxrSigning.ts";
import { CriterionAdmissionAuthority } from "../src/capabilities/criterionAdmission.ts";
import type { AdmissionBinding, GovernedOperation } from "@godspeedai/cognate-runtime-bun";
import { bootApp, inv, SYSTEM, waitUntil, withTempHome, LOCAL_OPERATOR } from "./wb-helpers.ts";
import { workspaceIdFor } from "../src/capabilities/workspaceSelect.ts";
import type { AppServer } from "../src/server.ts";

// ---------------------------------------------------------------------------------------------
// A. workspaces projection v1.3.0: additive writer state, absent = legacy, epoch monotonic.
// ---------------------------------------------------------------------------------------------
describe("#222 workspaces projection: settlement writer state is additive and monotonic", () => {
  const ev = (eventType: string, payload: unknown, position = 0): StoredEvent =>
    ({ eventId: `e-${position}-${eventType}`, eventType, tenant: "local", payload, metadata: {}, position, recordedAt: "2026-12-11T00:00:00Z", runId: null, correlationId: null } as unknown as StoredEvent);

  async function fold(events: readonly StoredEvent[]) {
    const state = new Map<string, Json>();
    const view = { get: (k: string) => state.get(k) };
    for (const e of events) {
      for (const w of await workspacesProjection.apply(e, view as never)) {
        if (w.value === null) state.delete(w.key); else state.set(w.key, w.value);
      }
    }
    return state;
  }

  test("version is 1.3.0 and pre-cutover rows carry no writer fields (absent = legacy)", async () => {
    expect(workspacesProjection.version).toBe("1.3.0");
    const state = await fold([ev("workspace.added", { workspaceId: "ws-1", root: "/r", title: "R", executionWorldId: "local" })]);
    const row = state.get("local/record/ws-1") as Record<string, unknown>;
    expect(row).toEqual({ id: "ws-1", root: "/r", title: "R", executionWorldId: "local" });
    expect(writerStateFromRow(row)).toEqual({ mode: "legacy", epoch: 0 });
  });

  test("cutover then pause fold writer+epoch; stale/duplicate deliveries are no-ops (AC7)", async () => {
    const cutover = ev(CUTOVER_EVENT, { workspaceId: "ws-1", epoch: 1 }, 1);
    const paused = ev(PAUSED_EVENT, { workspaceId: "ws-1", epoch: 2 }, 2);
    const resumed = ev(CUTOVER_EVENT, { workspaceId: "ws-1", epoch: 3 }, 3);
    const base = [ev("workspace.added", { workspaceId: "ws-1", root: "/r", title: "R", executionWorldId: "w-bwrap" }, 0)];
    const s1 = await fold([...base, cutover]);
    expect(s1.get("local/record/ws-1")).toMatchObject({ settlementWriter: "converged", writerEpoch: 1 });
    const s2 = await fold([...base, cutover, paused]);
    expect(s2.get("local/record/ws-1")).toMatchObject({ settlementWriter: "paused", writerEpoch: 2 });
    // Duplicate delivery of the boundary events (distinct eventIds, same natural payload):
    // identical rows, no double effect, no epoch regression.
    const dup = (e: StoredEvent, suffix: string) => ({ ...e, eventId: `${e.eventId}-${suffix}` } as StoredEvent);
    const s2dup = await fold([...base, cutover, dup(cutover, "dup"), paused, dup(paused, "dup"), dup(cutover, "stale")]);
    expect(s2dup.get("local/record/ws-1")).toEqual(s2.get("local/record/ws-1"));
    const s3 = await fold([...base, cutover, paused, dup(paused, "dup"), resumed]);
    expect(s3.get("local/record/ws-1")).toMatchObject({ settlementWriter: "converged", writerEpoch: 3 });
    // Rename after cutover preserves the writer state (spread fold carries it forward).
    const s4 = await fold([...base, cutover, ev("workspace.renamed", { workspaceId: "ws-1", title: "R2" }, 9)]);
    expect(s4.get("local/record/ws-1")).toMatchObject({ title: "R2", settlementWriter: "converged", writerEpoch: 1 });
  });

  test("AC1 adjacent reader: the pre-1.3 fold ignores cutover events and event bytes are preserved", async () => {
    // The previous build's fold, reproduced verbatim in shape: handles only the four legacy
    // event types. New events must be inert for it (no throw, no row change), and applying any
    // fold must not mutate the event payload bytes.
    const oldApply = (event: StoredEvent, state: Map<string, Json>) => {
      const p = event.payload as { workspaceId: string; root?: string; title?: string; executionWorldId?: string };
      if (event.eventType === "workspace.added") return [{ key: `${event.tenant}/record/${p.workspaceId}`, value: { id: p.workspaceId, root: p.root, title: p.title, executionWorldId: p.executionWorldId } as Json }];
      if (event.eventType === "workspace.selected") return [{ key: `${event.tenant}/current`, value: p.workspaceId as Json }];
      if (event.eventType === "workspace.renamed") {
        const existing = state.get(`${event.tenant}/record/${p.workspaceId}`) as Record<string, Json> | undefined;
        return existing ? [{ key: `${event.tenant}/record/${p.workspaceId}`, value: { ...existing, title: p.title } as Json }] : [];
      }
      if (event.eventType === "workspace.deleted") return [{ key: `${event.tenant}/record/${p.workspaceId}`, value: null }];
      return [] as { key: string; value: Json | null }[];
    };
    const events = [
      ev("workspace.added", { workspaceId: "ws-1", root: "/r", title: "R", executionWorldId: "w-bwrap" }, 0),
      ev(CUTOVER_EVENT, { workspaceId: "ws-1", epoch: 1 }, 1),
      ev(PAUSED_EVENT, { workspaceId: "ws-1", epoch: 2 }, 2),
    ];
    const bytesBefore = events.map((e) => JSON.stringify(e.payload));
    const state = new Map<string, Json>();
    for (const e of events) for (const w of oldApply(e, state)) { if (w.value === null) state.delete(w.key); else state.set(w.key, w.value); }
    expect(state.get("local/record/ws-1")).toEqual({ id: "ws-1", root: "/r", title: "R", executionWorldId: "w-bwrap" });
    // New fold over the same events (fresh copies) preserves the original bytes too.
    const fresh = events.map((e) => JSON.parse(JSON.stringify(e)) as StoredEvent);
    await fold(fresh);
    expect(fresh.map((e) => JSON.stringify(e.payload))).toEqual(bytesBefore);
  });

  test("writerStateAsOf is position-scoped and ignores other workspaces / malformed epochs (R5)", () => {
    const events = [
      { eventType: CUTOVER_EVENT, position: 5, payload: { workspaceId: "ws-1", epoch: 1 } },
      { eventType: CUTOVER_EVENT, position: 6, payload: { workspaceId: "ws-other", epoch: 7 } },
      { eventType: PAUSED_EVENT, position: 9, payload: { workspaceId: "ws-1", epoch: 2 } },
      { eventType: CUTOVER_EVENT, position: 12, payload: { workspaceId: "ws-1", epoch: 3 } },
      { eventType: CUTOVER_EVENT, position: 13, payload: { workspaceId: "ws-1", epoch: "x" } },
      { eventType: CUTOVER_EVENT, position: 14, payload: { workspaceId: "ws-1", epoch: 2 } },
    ] as never;
    expect(writerStateAsOf(events, "ws-1", 5)).toEqual({ mode: "legacy", epoch: 0 } satisfies WriterState);
    expect(writerStateAsOf(events, "ws-1", 9)).toEqual({ mode: "converged", epoch: 1 });
    expect(writerStateAsOf(events, "ws-1", 10)).toEqual({ mode: "paused", epoch: 2 });
    expect(writerStateAsOf(events, "ws-1")).toEqual({ mode: "converged", epoch: 3 });
  });
});

// ---------------------------------------------------------------------------------------------
// B. CAS writer claim (R9): durable first-claim-wins per workspace+epoch.
// ---------------------------------------------------------------------------------------------
describe("#222 CAS settlement-writer claim (R9)", () => {
  function fakeService(withShared = true) {
    const states = new Map<string, { version: number; state: unknown }>();
    const service = {
      ...(withShared ? {
        readSharedState: async (_c: unknown, { threadId }: { threadId: string }) => states.get(threadId) ?? { version: 0, state: {} },
        updateSharedState: async (_c: unknown, r: { threadId: string; expectedVersion: number; update: { snapshot: unknown } }) => {
          const cur = states.get(r.threadId);
          if ((cur?.version ?? 0) !== r.expectedVersion) throw new Error("failed_precondition");
          states.set(r.threadId, { version: r.expectedVersion + 1, state: r.update.snapshot });
          return { state: r.update.snapshot, version: r.expectedVersion + 1 };
        },
      } : {}),
    };
    return { service: service as never, states };
  }

  test("first holder wins; same holder retries; a second process-holder loses; next epoch is a fresh claim", async () => {
    const { service } = fakeService();
    expect(await admitSettlementWriter(service, {} as never, "ws-1", 1, "holder-a")).toBe(true);
    expect(await admitSettlementWriter(service, {} as never, "ws-1", 1, "holder-a")).toBe(true);
    expect(await admitSettlementWriter(service, {} as never, "ws-1", 1, "holder-b")).toBe(false);
    expect(await admitSettlementWriter(service, {} as never, "ws-1", 2, "holder-b")).toBe(true);
    expect(await admitSettlementWriter(service, {} as never, "ws-2", 1, "holder-b")).toBe(true);
  });

  test("a host without shared state admits in-process (single-server assumption, documented)", async () => {
    const { service } = fakeService(false);
    expect(await admitSettlementWriter(service, {} as never, "ws-1", 1, "holder-a")).toBe(true);
  });

  // #73 coherent claim lifecycle (T13/T15/T16): exclusive per-process holder + heartbeat lease.
  // Fresh competitor loses; stale holder is taken over (restart recovery, socket-independent);
  // transient storage failures retry; ambiguous writes verify ownership by re-read.
  test("lease: fresh competitor denied, stale holder taken over, same holder refreshes", async () => {
    const { service } = fakeService();
    let t = 0;
    const opts = { ttlMs: 1000, now: () => t, sleep: async () => {} };
    expect(await admitSettlementWriter(service, {} as never, "ws-1", 1, "holder-a", opts)).toBe(true);
    t = 500;
    expect(await admitSettlementWriter(service, {} as never, "ws-1", 1, "holder-b", opts)).toBe(false);
    expect(await admitSettlementWriter(service, {} as never, "ws-1", 1, "holder-a", opts)).toBe(true); // refresh at t=500
    t = 1200; // 700ms after refresh: still fresh
    expect(await admitSettlementWriter(service, {} as never, "ws-1", 1, "holder-b", opts)).toBe(false);
    t = 1601; // >1000ms after last holder-a heartbeat: stale, takeover
    expect(await admitSettlementWriter(service, {} as never, "ws-1", 1, "holder-b", opts)).toBe(true);
    expect(await admitSettlementWriter(service, {} as never, "ws-1", 1, "holder-a", opts)).toBe(false);
  }, 30_000);

  test("transient storage failure retries instead of reading as a lost claim (T16)", async () => {
    const states = new Map<string, { version: number; state: unknown }>();
    let readFailures = 1;
    const service = {
      readSharedState: async (_c: unknown, { threadId }: { threadId: string }) => {
        if (readFailures > 0) { readFailures--; throw new Error("transient storage unavailable"); }
        return states.get(threadId) ?? { version: 0, state: {} };
      },
      updateSharedState: async (_c: unknown, r: { threadId: string; expectedVersion?: number; update: { snapshot: unknown } }) => {
        const cur = states.get(r.threadId);
        if ((cur?.version ?? 0) !== (r.expectedVersion ?? 0)) throw new Error("failed_precondition");
        states.set(r.threadId, { version: (cur?.version ?? 0) + 1, state: r.update.snapshot });
        return { state: r.update.snapshot, version: (cur?.version ?? 0) + 1 };
      },
    };
    expect(await admitSettlementWriter(service as never, {} as never, "ws-1", 1, "holder-a", { sleep: async () => {} })).toBe(true);
  }, 30_000);

  test("ambiguous write verifies ownership by re-read (T16)", async () => {
    const states = new Map<string, { version: number; state: unknown }>();
    let threw = false;
    const service = {
      readSharedState: async (_c: unknown, { threadId }: { threadId: string }) => states.get(threadId) ?? { version: 0, state: {} },
      updateSharedState: async (_c: unknown, r: { threadId: string; update: { snapshot: unknown } }) => {
        states.set(r.threadId, { version: 1, state: r.update.snapshot });
        if (!threw) { threw = true; throw new Error("response lost after commit"); }
        return { state: r.update.snapshot, version: 1 };
      },
    };
    expect(await admitSettlementWriter(service as never, {} as never, "ws-1", 1, "holder-a", { sleep: async () => {} })).toBe(true);
  }, 30_000);

  test("writerEventEstablishes: claim/undefined standing on real-shaped metadata never establishes (T12)", () => {
    const ev = (metadata: unknown) => ({ eventType: CUTOVER_EVENT, position: 1, payload: { workspaceId: "ws-1", epoch: 1 }, metadata }) as never;
    expect(writerEventEstablishes(ev({ standing: "decision" }))).toBe(true);
    expect(writerEventEstablishes(ev({ standing: "enforcement" }))).toBe(true);
    expect(writerEventEstablishes(ev({ standing: "legacy" }))).toBe(true);
    expect(writerEventEstablishes(ev({ standing: "claim" }))).toBe(false);
    expect(writerEventEstablishes(ev({}))).toBe(false);
    expect(writerEventEstablishes(ev(undefined))).toBe(true); // metadata-free fake seam
    const claimed = [{ eventType: CUTOVER_EVENT, position: 1, payload: { workspaceId: "ws-1", epoch: 1 }, metadata: { standing: "claim" } }] as never;
    expect(writerStateAsOf(claimed, "ws-1")).toEqual({ mode: "legacy", epoch: 0 });
  });

  test("workspace fence serialises per workspace and reports held state (T9)", async () => {
    const fence = createWorkspaceFence();
    const release1 = await fence.acquire("ws-1");
    expect(fence.isHeld("ws-1")).toBe(true);
    expect(fence.isHeld("ws-2")).toBe(false);
    expect(fence.anyHeld()).toBe(true);
    let secondAcquired = false;
    const pending = fence.acquire("ws-1").then((release) => { secondAcquired = true; return release; });
    await Bun.sleep(20);
    expect(secondAcquired).toBe(false);
    release1();
    const release2 = await pending;
    expect(secondAcquired).toBe(true);
    release2();
    expect(fence.anyHeld()).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// C. Preflight enumeration (R3/R4/R7): pure classification of the pending-authority inventory.
// ---------------------------------------------------------------------------------------------
describe("#222 cutover preflight enumeration", () => {
  const base = { workspaceId: "ws-1", worldKind: "linux-bubblewrap", dedicatedReceiptMode: false, writer: { mode: "legacy", epoch: 0 } as WriterState };

  test("clean bubblewrap workspace: eligible, no blockers; queue entries remain with fresh admission", () => {
    const out = computeCutoverPreflight({
      ...base,
      tasks: [{ id: "t-backlog", workspaceId: "ws-1", status: "BACKLOG" }, { id: "t-ready", workspaceId: "ws-1", status: "READY" }],
      schedules: [{ id: "sched-1", workspaceId: "ws-1", lifecycle: "active" }],
      steer: [{ id: "st-1", sessionId: "sess-1", workspaceId: "ws-1" }],
      workflows: [{ id: "inst-1", workspaceId: "ws-1", nodeStatuses: { n1: "pending" } }],
    });
    expect(out.eligible).toBe(true);
    expect(out.blockers).toEqual([]);
    expect(out.remains.map((r) => r.kind).sort()).toEqual(["schedule", "steer", "task", "task", "workflow"]);
    expect(out.remains.every((r) => r.disposition === "remains-with-fresh-admission")).toBe(true);
  });

  test("R3/R4 hard refusals are typed blockers that invalidation cannot override", () => {
    const local = computeCutoverPreflight({ ...base, worldKind: "local" });
    expect(local.eligible).toBe(false);
    expect(local.blockers).toContainEqual(expect.objectContaining({ kind: "non_bubblewrap_world" }));
    expect(local.hardBlockers.map((b) => b.kind)).toContain("non_bubblewrap_world");
    const dedicated = computeCutoverPreflight({ ...base, dedicatedReceiptMode: true });
    expect(dedicated.hardBlockers).toContainEqual(expect.objectContaining({ kind: "dedicated_receipt_mode", reason: expect.stringContaining("COGNATE_RECEIPT_MODE") }));
    const unknownWorld = computeCutoverPreflight({ ...base, worldKind: undefined });
    expect(unknownWorld.hardBlockers.map((b) => b.kind)).toContain("non_bubblewrap_world");
  });

  test("pending spendable authority blocks: runs, continuations, bridge cache, settlements, SXR, in-flight", () => {
    const out = computeCutoverPreflight({
      ...base,
      runs: [
        { runId: "run-waiting", status: "waiting", workspaceId: "ws-1" },
        { runId: "run-running", status: "running", workspaceId: "ws-1" },
        { runId: "run-done", status: "completed", workspaceId: "ws-1" },
        { runId: "run-other", status: "running", workspaceId: "ws-2" },
      ],
      continuations: [{ id: "cont-1", runId: "run-waiting", status: "OPEN" }],
      sessions: [{ sessionId: "sess-1", workspaceId: "ws-1", lastStatus: "waiting" }],
      bridgeCache: [{ workspaceId: "ws-1", governingContext: "session:sess-1", invocationId: "run-waiting", epoch: 0 }],
      bridgeMinted: [{ workspaceId: "ws-1", epoch: 0, approvalId: "apr-op-1" }],
      settlements: [{ operationId: "op-open", workspaceId: "ws-1", final: false }, { operationId: "op-final", workspaceId: "ws-1", final: true }],
      pendingSxr: [{ workspaceId: "ws-1", runId: "run-waiting" }],
      settlementInFlight: { busy: true, currentRunId: "run-running", workspaceId: "ws-1" },
      tasks: [{ id: "t-running", workspaceId: "ws-1", status: "RUNNING" }],
      workflows: [{ id: "inst-running", workspaceId: "ws-1", nodeStatuses: { n1: "running" } }],
      scheduleOccurrences: [{ id: "occ-1", workspaceId: "ws-1", status: "issued" }],
    });
    expect(out.eligible).toBe(false);
    const kinds = out.blockers.map((b) => b.kind);
    expect(kinds).toEqual(expect.arrayContaining([
      "waiting_run", "running_run", "waiting_continuation", "cached_admission_binding", "minted_bridge_approval",
      "nonfinal_settlement", "pending_sxr_observation", "settlement_in_flight", "running_task", "running_workflow_node", "issued_schedule_occurrence",
    ]));
    // Foreign-workspace and terminal entries never block.
    expect(out.blockers.filter((b) => JSON.stringify(b).includes("ws-2") || JSON.stringify(b).includes("run-done"))).toEqual([]);
    expect(kinds).not.toContain("non_bubblewrap_world");
    // #73 T10: a recorded non-final settlement is pending issuance authority — NOT invalidatable.
    expect(out.hardBlockers.map((b) => b.kind)).toContain("nonfinal_settlement");
  });

  test("#73 T7/T8/T18: inventory failure, inactive writer, and queued settlement work are hard blockers", () => {
    const inventory = computeCutoverPreflight({ ...base, inventoryFailures: ["listRuns: storage unavailable"] });
    expect(inventory.hardBlockers).toContainEqual(expect.objectContaining({ kind: "inventory_unavailable", reason: expect.stringContaining("listRuns") }));
    expect(inventory.eligible).toBe(false);
    const inactive = computeCutoverPreflight({ ...base, writerActive: false });
    expect(inactive.hardBlockers.map((b) => b.kind)).toContain("settlement_writer_inactive");
    expect(inactive.hardBlockers[0]!.reason).toContain("COGNATE_GOVERNANCE");
    const queued = computeCutoverPreflight({
      ...base,
      queuedSettlements: [{ runId: "run-queued", operationId: "op-queued", workspaceId: "ws-1" }, { runId: "run-other", operationId: "op-other", workspaceId: "ws-2" }],
    });
    expect(queued.blockers).toEqual([expect.objectContaining({ kind: "queued_settlement", id: "op-queued" })]);
    expect(queued.hardBlockers.map((b) => b.kind)).toContain("queued_settlement");
    expect(queued.eligible).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// D. Bridge epoch invalidation (R7/R10): pre-epoch cache/minted approvals are never presented.
// ---------------------------------------------------------------------------------------------
const BRIDGE_WORLD = `world:workbench@sha256:${"a".repeat(64)}`;
function bridgeBinding(approvalRef = "approval:local1"): AdmissionBinding {
  return {
    version: "cge.admission-binding.v1",
    workspace: { owner: "cognate-workbench", kind: "workspace", identity: "workspace:ws-1", revision: "rev-1" },
    task: { owner: "cognate-workbench", kind: "task", identity: "task:t-1", revision: "rev-1" },
    criterion: { owner: "cognate-workbench", kind: "criterion", identity: "crit:ac-1", revision: "rev-1" },
    approval_ref: approvalRef,
    criterion_digest: { algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: "a".repeat(64), source: { owner: "cognate-workbench", kind: "approved_criterion_snapshot", identity: "crit:ac-1", revision: "rev-1" } },
    instrument_digest: { algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: "b".repeat(64), source: { owner: "cognate-workbench", kind: "instrument", identity: "instrument:marker-check", revision: "rev-1" } },
    invocation_id: "run-1", attempt_id: "attempt-run-1", governing_context: "session:s-1",
  } as AdmissionBinding;
}
const bridgeStartOp = (b: AdmissionBinding): GovernedOperation => ({
  kind: "action", action: "run.start",
  caller: { actor: { id: "operator", kind: "user" }, tenant: "local" } as never,
  resource: "agent.coding", admissionBinding: b,
});
const bridgeToolOp = (): GovernedOperation => ({
  kind: "capability",
  request: { operation: "invoke", actor: { id: "wb-agent", kind: "agent" } as never, tenant: "local", scopeId: "run-1", capability: { id: "tool.edit", version: "1.0.0" }, providerId: "test", correlationId: "session:s-1" },
});

async function bootBridgeFake(opts: { denyFirstPresent?: boolean; onBridgeMint?: () => void } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "cge222-bridge-"));
  const socketPath = join(dir, "sea.sock");
  const standings = new Map<string, Record<string, unknown>>();
  const seen: string[] = [];
  let denyLeft = opts.denyFirstPresent ? 1 : 0;
  let bridgeMints = 0;
  const envelope = (sent: Record<string, any>, ext: Record<string, unknown>) => ({
    ok: true,
    envelope: {
      envelope_kind: "authority_decision", envelope_id: `env-authority_decision-${ext.operation_id}`,
      scope: { world_ref: BRIDGE_WORLD }, lineage_refs: [sent.envelope_id],
      extensions: { "cep.profile": { profile_id: "godspeed.authority_decision", profile_version: "1.0.0" }, "godspeed.authority_decision": { decision_id: "auth_01", ledger_entry: "01FAKE", ...ext } },
    },
  });
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      open() {}, close() {},
      data(s, chunk) {
        const buf = chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const req = JSON.parse(buf.slice(0, nl)) as Record<string, any>;
        seen.push(String(req.verb));
        const reply = (v: unknown) => s.write(JSON.stringify(v) + "\n");
        if (req.verb === "authority_approval") {
          const st = standings.get(String(req.approval_id)) as Record<string, unknown> | undefined;
          if (!st || st.state !== "pending") { reply({ ok: false, error_class: "x", error: "not pending (fake)" }); return; }
          st.state = "approved";
          reply({ ok: true, approval_id: req.approval_id, resolution: req.resolution });
          return;
        }
        if (req.verb === "authority_approvals") { reply({ ok: true, approvals: [...standings.values()] }); return; }
        if (req.verb !== "authority_request") { reply({ ok: false, error_class: "unknown_verb", error: String(req.verb) }); return; }
        const sent = req.envelope as Record<string, any>;
        const p = sent.extensions["godspeed.authority_request"] as Record<string, any>;
        const binding = p.admission_binding as Record<string, any> | undefined;
        const presented = typeof p.approval_id === "string" ? p.approval_id : undefined;
        const deny = (code: string) => reply(envelope(sent, { decision: "deny", operation_id: p.operation_id, request_ref: sent.envelope_id, reason_codes: [code], reason: `${code} (fake)` }));
        if (presented) {
          if (denyLeft > 0) { denyLeft--; deny("admission_binding_scope_mismatch"); return; }
          const st = standings.get(presented) as Record<string, any> | undefined;
          if (!st || st.state !== "approved") { deny("admission_binding_unapproved"); return; }
          st.state = "used";
          reply(envelope(sent, { decision: "allow", operation_id: p.operation_id, request_ref: sent.envelope_id, approval_id: presented, criterion_binding: binding }));
          return;
        }
        const isMint = p.operation_type === "library_activate";
        if (isMint) { bridgeMints++; opts.onBridgeMint?.(); }
        const consequential = p.operation_kind === "capability" && p.resource_id === "tool.edit";
        if (isMint || consequential) {
          const approvalId = `apr-${p.operation_id}`;
          standings.set(approvalId, {
            approval_id: approvalId, state: "pending", requester: String(req.actor?.actor_id ?? "cognate-service"),
            world_ref: String((sent.scope as Record<string, unknown>).world_ref),
            operation_kind: p.operation_kind === "capability" ? "cognate_capability" : "cognate_action",
            operation_name: String(p.operation_name), resource_id: String(p.resource_id),
            subject_actor_ref: String(((sent.authority as Record<string, unknown>[])[0] ?? {}).subject_actor_ref ?? ""),
            request_ref: String(sent.envelope_id), expires_at: "2999-01-01T00:00:00Z", resolved_by: null,
          });
          reply(envelope(sent, { decision: "escalate", operation_id: p.operation_id, request_ref: sent.envelope_id, approval_id: approvalId, approval_expires_at: "2999-01-01T00:00:00Z" }));
          return;
        }
        reply(envelope(sent, { decision: "allow", operation_id: p.operation_id, request_ref: sent.envelope_id }));
      },
    },
  });
  const authority = new CriterionAdmissionAuthority({
    socketPath, requestIdPrefix: "workbench",
    actor: { actor_id: "cognate-service", role: "service" },
    operator: { actor_id: "operator", role: "operator" },
    serviceActorId: "cognate-service", timeoutMs: 5_000,
  });
  return { authority, seen, standings, mints: () => bridgeMints, close: async () => { server.stop(true); await rm(dir, { recursive: true, force: true }); } };
}

describe("#222 bridge epoch invalidation (R7/R10)", () => {
  test("epoch bump evicts the cached binding: capability decides plainly, no stale presentation, no new mint", async () => {
    const rig = await bootBridgeFake();
    try {
      let epoch = 0;
      let mode = "legacy";
      rig.authority.setEpochSource(async () => epoch);
      rig.authority.setWriterModeSource(async () => mode);
      const start = await rig.authority.decide(bridgeStartOp(bridgeBinding()), BRIDGE_WORLD);
      expect(start.disposition).toBe("allow");
      const cap1 = await rig.authority.decide(bridgeToolOp(), BRIDGE_WORLD);
      expect(cap1.disposition).toBe("allow");
      expect(rig.mints()).toBe(2);
      // Cutover: epoch moves. The cached pre-epoch binding must never be presented again;
      // the consequential op decides plainly (fake policy escalates) with nothing attached.
      epoch = 1; mode = "converged";
      const op = bridgeToolOp();
      const cap2 = await rig.authority.decide(op, BRIDGE_WORLD);
      expect(cap2.disposition).toBe("escalate");
      expect((op as { admissionBinding?: unknown }).admissionBinding).toBeUndefined();
      expect(rig.mints()).toBe(2);
      expect(rig.authority.cutoverSnapshot().cachedBindings).toEqual([]);
    } finally { await rig.close(); }
  }, 30_000);

  test("a minted-but-unpresented approval from a prior epoch is never reused at a later start (R10: SEA scope still runs)", async () => {
    const rig = await bootBridgeFake({ denyFirstPresent: true });
    try {
      let epoch = 0;
      rig.authority.setEpochSource(async () => epoch);
      rig.authority.setWriterModeSource(async () => "legacy");
      const first = await rig.authority.decide(bridgeStartOp(bridgeBinding()), BRIDGE_WORLD);
      expect(first.disposition).toBe("deny");
      const mintsAfterFirst = rig.mints();
      epoch = 1;
      const second = await rig.authority.decide(bridgeStartOp(bridgeBinding()), BRIDGE_WORLD);
      expect(second.disposition).toBe("allow");
      expect(rig.mints()).toBe(mintsAfterFirst + 1); // fresh mint, stale standing approval not reused
      expect(second.criterionBinding?.approval_ref).toMatch(/^apr-op-/);
    } finally { await rig.close(); }
  }, 30_000);

  test("#73 T3: a failing epoch source refuses the bound start — no cache, no mint, never a usable failure epoch", async () => {
    const rig = await bootBridgeFake();
    try {
      rig.authority.setEpochSource(async () => { throw new Error("projection read failed"); });
      rig.authority.setWriterModeSource(async () => "legacy");
      const decision = await rig.authority.decide(bridgeStartOp(bridgeBinding()), BRIDGE_WORLD);
      expect(decision.disposition).toBe("unknown");
      expect(rig.mints()).toBe(0);
      expect(rig.authority.cutoverSnapshot().cachedBindings).toEqual([]);
    } finally { await rig.close(); }
  }, 30_000);

  test("#73 T4: pause landing during the mint wait rechecks before presentation — start refused, no binding mutated", async () => {
    let mode = "legacy";
    const rig = await bootBridgeFake({ onBridgeMint: () => { mode = "paused"; } });
    try {
      rig.authority.setEpochSource(async () => 0);
      rig.authority.setWriterModeSource(async () => mode);
      const op = bridgeStartOp(bridgeBinding());
      const decision = await rig.authority.decide(op, BRIDGE_WORLD);
      expect(decision.disposition).toBe("unknown");
      expect(decision.reason).toContain("paused");
      expect((op as { admissionBinding: AdmissionBinding }).admissionBinding.approval_ref).toBe("approval:local1");
    } finally { await rig.close(); }
  }, 30_000);

  test("#73 T5: epoch moving during a capability mint rechecks — binding never presented from the old epoch", async () => {
    let epoch = 0;
    let mintCount = 0;
    const rig = await bootBridgeFake({
      onBridgeMint: () => { mintCount++; if (mintCount === 2) epoch = 1; },
    });
    try {
      rig.authority.setEpochSource(async () => epoch);
      rig.authority.setWriterModeSource(async () => "legacy");
      const start = await rig.authority.decide(bridgeStartOp(bridgeBinding()), BRIDGE_WORLD);
      expect(start.disposition).toBe("allow");
      const op = bridgeToolOp();
      const decision = await rig.authority.decide(op, BRIDGE_WORLD);
      // The capability mint flipped the epoch mid-flight: presentation must be refused and the
      // operation decided plainly (fake consequential policy escalates), binding never attached.
      expect(decision.disposition).toBe("escalate");
      expect((op as { admissionBinding?: unknown }).admissionBinding).toBeUndefined();
      expect(mintCount).toBe(2);
    } finally { await rig.close(); }
  }, 30_000);

  test("#73 T6: standing approvals match by (workspace, epoch) — workspace A's mint is never reused for B", async () => {
    const rig = await bootBridgeFake({ denyFirstPresent: true });
    try {
      rig.authority.setEpochSource(async () => 1);
      rig.authority.setWriterModeSource(async () => "legacy");
      const first = await rig.authority.decide(bridgeStartOp(bridgeBinding()), BRIDGE_WORLD);
      expect(first.disposition).toBe("deny"); // mint retained, unpresented
      expect(rig.mints()).toBe(1);
      const bindingB = { ...bridgeBinding("approval:localB"), workspace: { owner: "cognate-workbench", kind: "workspace", identity: "workspace:ws-2", revision: "rev-1" }, invocation_id: "run-2", attempt_id: "attempt-run-2" } as AdmissionBinding;
      const second = await rig.authority.decide(bridgeStartOp(bindingB), BRIDGE_WORLD);
      expect(second.disposition).toBe("allow");
      expect(rig.mints()).toBe(2); // fresh mint for B; A's epoch-1 standing approval not reused
    } finally { await rig.close(); }
  }, 30_000);

  test("#73 T9 bridge fence: bound and plain coding starts refuse closed while a cutover fence is held", async () => {
    const rig = await bootBridgeFake();
    try {
      rig.authority.setEpochSource(async () => 0);
      rig.authority.setWriterModeSource(async () => "legacy");
      rig.authority.setFenceSource(() => true);
      const bound = await rig.authority.decide(bridgeStartOp(bridgeBinding()), BRIDGE_WORLD);
      expect(bound.disposition).toBe("unknown");
      expect(bound.reason).toContain("fence");
      const plainOp: GovernedOperation = {
        kind: "action", action: "run.start",
        caller: { actor: { id: "operator", kind: "user" }, tenant: "local" } as never,
        resource: "agent.coding",
      };
      const plain = await rig.authority.decide(plainOp, BRIDGE_WORLD);
      expect(plain.disposition).toBe("unknown");
      expect(rig.mints()).toBe(0);
    } finally { await rig.close(); }
  }, 30_000);

  test("paused writer refuses a bound start closed and mints nothing (R2 admission pause)", async () => {
    const rig = await bootBridgeFake();
    try {
      rig.authority.setEpochSource(async () => 2);
      rig.authority.setWriterModeSource(async () => "paused");
      const decision = await rig.authority.decide(bridgeStartOp(bridgeBinding()), BRIDGE_WORLD);
      expect(decision.disposition).toBe("unknown");
      expect(decision.reason).toContain("paused");
      expect(rig.mints()).toBe(0);
      expect(rig.authority.cutoverSnapshot().cachedBindings).toEqual([]);
    } finally { await rig.close(); }
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// E. Orchestrator writer gate (R2/R5/R6/R9): fake SEA/SXR/RT rig adapted from the #215 fixture.
// ---------------------------------------------------------------------------------------------
const ORCH_WORLD = `world:workbench@sha256:${"a".repeat(64)}`;
const ORCH_INSTRUMENT: CriterionInstrument = {
  identity: "instrument:json-check", revision: "rev-1", executable: "bun",
  controlledInputs: ["test", "test/config-parse.test.ts"],
  materialUnderTest: { identity: "material:config.json", revision: "rev-1" },
};
const INSTRUMENT_DIGEST_HEX = createHash("sha256").update('{"identity":"instrument:json-check","revision":"rev-1"}').digest("hex");
type ModeScript = "none" | "converged-before" | "converged-after-start" | "paused-before" | "paused-resumed" | "pause-mid-settle";

async function setupOrchRig(opts: { mode?: ModeScript; withBinding?: boolean; seedLegacyEvidence?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "cge222-orch-"));
  const wsRoot = join(dir, "ws");
  await mkdir(wsRoot, { recursive: true });
  await writeFile(join(wsRoot, "config.json"), "{}\n");
  const runId = "run-222-1";
  const workspaceId = "ws-222";
  const taskId = "t-222";
  const approved = adoptCriterion({
    task: { owner: "cognate-workbench", kind: "task", identity: `task:${taskId}`, revision: "rev-1" },
    contractRevision: "rev-2",
    criterion: { owner: "cognate-workbench", kind: "criterion", identity: "crit:ac-1", revision: "rev-1" },
    declaration: { kind: "test", expectedProperty: "config parses", units: "boolean", requiredStatus: "required", measurementInputs: ["config.json"], effectiveInvocation: "bun test", containmentScope: "linux-bubblewrap", unobservedLimits: [] },
    instrument: ORCH_INSTRUMENT, approvalRef: "approval:test-222", requirementSource: "issue:test#222",
  }, { id: "operator", kind: "user" });
  const view = toApprovedCriterionView(approved);
  const binding = {
    version: "cge.admission-binding.v1",
    workspace: { owner: "cognate-workbench", kind: "workspace", identity: `workspace:${workspaceId}`, revision: "rev-1" },
    task: { owner: "cognate-workbench", kind: "task", identity: `task:${taskId}`, revision: "rev-1" },
    criterion: { owner: "cognate-workbench", kind: "criterion", identity: "crit:ac-1", revision: "rev-1" },
    approval_ref: view.approvalRef,
    criterion_digest: { algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: view.digest, source: { owner: "cognate-workbench", kind: "approved_criterion_snapshot", identity: "crit:ac-1", revision: "rev-1" } },
    instrument_digest: { algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: INSTRUMENT_DIGEST_HEX, source: { owner: "cognate-workbench", kind: "instrument", identity: "instrument:json-check", revision: "rev-1" } },
    invocation_id: runId, attempt_id: `attempt-${runId}`, principal: "principal:coding-agent", governing_context: "session:s-222",
  };

  // stub SXR CLI: repo list + anchor ok + ingest qualified
  const stubBin = join(dir, "sxr-stub");
  await writeFile(stubBin, [
    "#!/usr/bin/env bun",
    "const args = process.argv.slice(2);",
    'if (args.includes("list")) { console.log(JSON.stringify({ repos: [{ repo_id: "repo-test", filesystem_path: ' + JSON.stringify(wsRoot) + " }] })); process.exit(0); }",
    'if (args.includes("enroll")) { console.log(JSON.stringify({ repo_id: "repo-test" })); process.exit(0); }',
    'if (args.includes("anchor")) { console.log(JSON.stringify({ evidence_id: "x", evidence_type: "host_measurement", record_kind: "evidence.recorded", anchor_sha256: "stub", already_committed: false, durability: "committed", ledger_position: { ledger_id: "stub", append_ordinal: 0 } })); process.exit(0); }',
    'if (args.includes("ingest")) { await Bun.stdin.text(); console.log(JSON.stringify({ ingest: { results: [{ line: 1, status: "accepted", qualified: true, limitations: [], signature_status: "verified", occurrence_id: "occ" }] } })); process.exit(0); }',
    "console.log(JSON.stringify({}));",
  ].join("\n"));
  await chmod(stubBin, 0o755);
  // stub RT CLI: verify lifecycle with one supports row
  const rtStubBin = join(dir, "rt-stub");
  const rtRows = [
    { ledger_id: "ledger-rt", append_ordinal: 1, record_kind: "question.declared", payload: { questions: [{ question_id: "workbench-task-proof", question_form: "is_true", question_type: "verification", target_entities: [], expected_answer_shape: "boolean" }] } },
    { ledger_id: "ledger-rt", append_ordinal: 2, record_kind: "threshold.declared", payload: { thresholds: [{ threshold_id: "workbench-task-proof-threshold" }] } },
    { ledger_id: "ledger-rt", append_ordinal: 7, record_kind: "evidence.created", payload: { evidence: [{ evidence_id: "ev-222", evidence_type: "test_result", question_ref: "workbench-task-proof", target_entity_ref: "concept:workbench-task", direction: "supports", reliability: "high" }] } },
  ];
  await writeFile(rtStubBin, [
    "#!/usr/bin/env bun",
    'const joined = process.argv.slice(2).filter((a) => a !== "--json").join(" ");',
    'const out = (v) => { console.log(JSON.stringify(v)); process.exit(0); };',
    'if (joined.startsWith("repo list")) out({ repos: [{ repo_id: "repo-test", filesystem_path: ' + JSON.stringify(wsRoot) + " }] });",
    'if (joined.startsWith("repo enroll")) out({ repo_id: "repo-test" });',
    'if (joined.startsWith("ledger export")) out(' + JSON.stringify(rtRows) + ");",
    'if (joined.startsWith("question declare") || joined.startsWith("threshold declare")) out({});',
    'if (joined.startsWith("run begin")) out({ run_id: "rt-run-1" });',
    'if (joined.startsWith("plan create")) out({});',
    'if (joined.startsWith("verify run")) out({ observations: [{ observation_id: "obs-rt-1", exit_code: 0, target_digest: "digest", verifier_id: "command" }] });',
    'if (joined.startsWith("evidence create")) out({ evidence_id: "ev-222", ledger_position: { ledger_id: "ledger-rt", append_ordinal: 7 } });',
    "out({});",
  ].join("\n"));
  await chmod(rtStubBin, 0o755);

  // event log
  let position = 0;
  type Ev = { position: number; eventType: string; payload: unknown; metadata?: unknown; runId?: string };
  const log: Ev[] = [];
  const ev = (eventType: string, payload: unknown, metadata?: unknown, evRunId?: string): Ev => ({ position: position++, eventType, payload, metadata, ...(evRunId ? { runId: evRunId } : {}) });
  const mode = opts.mode ?? "none";
  const cutover = (epoch: number) => ev(CUTOVER_EVENT, { workspaceId, epoch });
  const pausedEv = (epoch: number) => ev(PAUSED_EVENT, { workspaceId, epoch });
  log.push(ev("workbench.task.criterion.approved", { taskId, ...view }));
  log.push(ev("workbench.proof.declared", { workspaceId, argv: ["false"], cwd: "." }));
  if (mode === "converged-before" || mode === "paused-before" || mode === "pause-mid-settle") log.push(cutover(1));
  if (mode === "paused-before") log.push(pausedEv(2));
  if (mode === "paused-resumed") { log.push(cutover(1)); log.push(pausedEv(2)); }
  const startedPosition = position;
  log.push(ev("run.started", { input: { workspaceId, sessionId: "s-222" } }, { agent: "agent.coding", ...(opts.withBinding === false ? {} : { admissionBinding: binding }) }, runId));
  if (mode === "converged-after-start") log.push(cutover(1));
  if (mode === "paused-resumed") log.push(cutover(3));
  for (const [operationId, capability] of [["op-222-1", "tool.edit"], ["op-222-2", "tool.bash"]] as const) {
    log.push(ev("run.invocation", {}, { ok: true, capability, decision: { authority: { operationId, decisionEnvelopeId: `env-authority_decision-${operationId}`, worldRef: ORCH_WORLD } } }, runId));
  }
  if (opts.seedLegacyEvidence) {
    log.push(ev("workbench.settlement.evidence", { runId, workspaceId, exitCode: 0, targetDigest: "digest", evidenceId: "e-legacy-222", row: { evidence: { evidence_id: "e-legacy-222" }, position: { ledger_id: "l", append_ordinal: 0 } }, question: {} }));
  }
  log.push(ev("run.completed", {}, undefined, runId));
  void startedPosition;

  const seaSeen: Record<string, unknown>[] = [];
  const buffers = new Map<unknown, string>();
  const socketPath = join(dir, "sea.sock");
  let settledCount = 0;
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      open(s) { buffers.set(s, ""); },
      close(s) { buffers.delete(s); },
      data(s, chunk) {
        const buf = (buffers.get(s) ?? "") + chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) { buffers.set(s, buf); return; }
        buffers.set(s, buf.slice(nl + 1));
        const req = JSON.parse(buf.slice(0, nl)) as Record<string, any>;
        seaSeen.push(req);
        if (req.verb === "authority_evidence") { s.write(JSON.stringify({ ok: true, operation_id: req.operation_id ?? "op", envelope_id: "env-ev", items: 1, ledger_entry: "ledger-evidence" }) + "\n"); return; }
        if (req.verb !== "authority_settle") { s.write(JSON.stringify({ ok: false, error_class: "unknown_verb", error: String(req.verb) }) + "\n"); return; }
        settledCount++;
        if (mode === "pause-mid-settle" && settledCount === 1) log.push(pausedEv(2));
        const operationId = String(req.operation_id);
        const res: Record<string, unknown> = {
          ok: true, status: "settled", final: true, replayed: false, ledger_entry: `ledger-${operationId}`,
          envelope: { cep_version: "1.0.0", envelope_version: "1.0", envelope_id: `env-settlement_packet-${operationId}-1`, envelope_kind: "settlement_packet", created_by: "sea-forge-authority", created_at: new Date().toISOString(), scope: { world_ref: ORCH_WORLD }, extensions: { "cep.profile": { profile_id: "godspeed.settlement_packet", profile_version: "1.0.0" }, "godspeed.settlement_packet": { operation_id: operationId, overall_status: "settled", final: true } } },
        };
        const chain = req.criterion_evidence as Record<string, any> | undefined;
        if (chain) {
          res.criterion_decision = {
            decision_id: `criterion-decision:${chain.attempt_id}`, outcome: "accepted",
            reasons: ["criterion satisfied on qualified evidence"], attempt_id: chain.attempt_id,
            operation_receipts: chain.operation_receipts, observation: chain.observation,
          };
        }
        s.write(JSON.stringify(res) + "\n");
      },
    },
  });

  const execCalls: Record<string, unknown>[] = [];
  const provider = {
    worldId: "contained-test", kind: "linux-bubblewrap", metadata: {}, fileSystem: {},
    process: {
      async exec(spec: any) {
        execCalls.push(spec);
        return {
          stdout: "", stderr: "", exitCode: 0, timedOut: false,
          showing: { id: `showing-${spec.invocation?.id ?? "x"}`, producer: { kind: "trusted-launch-boundary", id: "test-boundary" }, world: { id: "contained-test", kind: "linux-bubblewrap" }, provider: { name: "linux-bubblewrap", binarySha256: "b".repeat(64) }, profile: { id: "profile-test" }, execution: { id: "exec-1", invocation: spec.invocation?.id, attempt: spec.invocation?.attempt }, status: "completed", lifecycle: "pid_namespace", facts: [], scope: "workspace", evidenceEligible: true },
        };
      },
    },
    async dispose() {},
  };
  const registry = { get: (_id: string) => provider, has: () => true, list: () => [], register: () => {}, unregister: async () => {}, dispose: async () => {} };

  const states = new Map<string, { version: number; state: unknown }>();
  const service = {
    events: (_c: unknown, filter: { runId?: string; afterPosition?: number } = {}) => (async function* () {
      for (const e of [...log].sort((a, b) => a.position - b.position)) {
        if (filter.runId !== undefined && e.runId !== filter.runId) continue;
        if (filter.afterPosition !== undefined && e.position <= filter.afterPosition) continue;
        yield e;
      }
    })(),
    listRuns: async (_c: unknown, q: { agent?: string } = {}) => [...log].filter((e) => e.eventType === "run.started" && (q.agent === undefined || (e.metadata as { agent?: string })?.agent === q.agent)).map((e) => ({
      runId: e.runId, agent: (e.metadata as { agent?: string })?.agent,
      status: log.some((x) => x.runId === e.runId && (x.eventType === "run.completed" || x.eventType === "run.failed" || x.eventType === "run.cancelled")) ? "completed" : "running",
      input: (e.payload as { input?: unknown }).input,
    })),
    readProjection: async (_c: unknown, q: { name: string }) => q.name === "workspaces"
      ? { rows: [{ key: `record/${workspaceId}`, value: { root: wsRoot, executionWorldId: "contained-test" } }] }
      : { rows: [] },
    readSharedState: async (_c: unknown, { threadId }: { threadId: string }) => states.get(threadId) ?? { version: 0, state: {} },
    updateSharedState: async (_c: unknown, r: { threadId: string; expectedVersion?: number; update: { snapshot: unknown } }) => {
      const cur = states.get(r.threadId);
      if (cur && r.expectedVersion !== undefined && cur.version !== r.expectedVersion) throw new Error("failed_precondition");
      if (cur && r.expectedVersion === 0) throw new Error("conflict");
      states.set(r.threadId, { version: (cur?.version ?? 0) + 1, state: r.update.snapshot });
      return { state: r.update.snapshot, version: (cur?.version ?? 0) + 1 };
    },
  };
  const recorded: { type: string; payload: any }[] = [];
  const fakeBwrap = join(dir, "fake-bwrap");
  await writeFile(fakeBwrap, "fixture launcher pre-flight only\n");
  const fakeBwrapSha = createHash("sha256").update(await readFile(fakeBwrap)).digest("hex");
  const signer = signerFromSeed(Uint8Array.from({ length: 32 }, (_, i) => i + 1), "wl:wp33-test/1");
  const makeOrchestrator = () => createSettlementOrchestrator({
    authority: { socketPath, service: { actor_id: "cognate-service", role: "service" } },
    realitytrace: { bin: rtStubBin, dataHome: dir, stateHome: dir },
    containment: { executablePath: fakeBwrap, provenance: { binarySha256: fakeBwrapSha }, runtimeRoots: ["/usr/bin", "/usr/lib", "/lib", "/lib64"] },
    getService: () => service as never,
    systemCaller: {},
    record: async (batch: { type: string; payload: unknown }[]) => {
      for (const e of batch) { recorded.push(e as never); log.push(ev(e.type, e.payload)); }
    },
    registry: registry as never,
    sxr: { bin: stubBin, dataHome: dir, stateHome: dir },
    signer,
  } as never);
  const orchestrator = makeOrchestrator();
  return {
    dir, runId, workspaceId, orchestrator, makeOrchestrator, recorded, execCalls, seaSeen, service, log,
    pushEvent: (eventType: string, payload: unknown) => log.push(ev(eventType, payload)),
    settlements: () => recorded.filter((r) => r.type === SETTLEMENT_RECORDED),
    close: async () => { server.stop(true); await rm(dir, { recursive: true, force: true }); },
  };
}

describe("#222 orchestrator writer gate (R5/R6/R9)", () => {
  test("legacy workspace (no cutover events): byte-shape unchanged, no writer stamp, no criterion fields", async () => {
    const rig = await setupOrchRig({ withBinding: false, seedLegacyEvidence: true });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      const records = rig.settlements();
      expect(records).toHaveLength(2);
      for (const r of records) {
        expect(r.payload.criterionDecision).toBeUndefined();
        expect(r.payload.criterionBasis).toBeUndefined();
        expect(r.payload.settlementWriter).toBeUndefined();
        expect(r.payload.writerEpoch).toBeUndefined();
        expect(r.payload.status).toBe("settled");
      }
    } finally { await rig.close(); }
  }, 30_000);

  test("converged-before-start with a bound criterion: settles via SEA, stamped epoch 1, retry is a no-op", async () => {
    const rig = await setupOrchRig({ mode: "converged-before" });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      const records = rig.settlements();
      expect(records).toHaveLength(2);
      for (const r of records) {
        expect(r.payload).toMatchObject({ settlementWriter: "converged", writerEpoch: 1, criterionBasis: "sea-decision", status: "settled", final: true });
      }
      const seaCount = rig.seaSeen.length;
      await rig.orchestrator.settleRun(rig.runId);
      expect(rig.seaSeen.length).toBe(seaCount);
      expect(rig.settlements()).toHaveLength(2);
    } finally { await rig.close(); }
  }, 30_000);

  test("converged-no-criterion: final local refusal, zero SEA issuance, never the legacy proof path", async () => {
    const rig = await setupOrchRig({ mode: "converged-before", withBinding: false, seedLegacyEvidence: true });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      expect(rig.seaSeen).toEqual([]);
      expect(rig.execCalls).toEqual([]);
      const records = rig.settlements();
      expect(records.length).toBeGreaterThan(0);
      for (const r of records) {
        expect(r.payload).toMatchObject({ settlementWriter: "converged", writerEpoch: 1, criterionBasis: "local-refusal", status: "unsettled", final: true });
        expect(String(r.payload.reason)).toContain("converged");
        expect(r.payload.criterionDecision).toBeUndefined();
      }
    } finally { await rig.close(); }
  }, 30_000);

  test("mode as of run.started: a run started pre-cutover keeps the legacy path after the switch (R5)", async () => {
    const rig = await setupOrchRig({ mode: "converged-after-start", withBinding: false, seedLegacyEvidence: true });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      const records = rig.settlements();
      expect(records).toHaveLength(2);
      for (const r of records) {
        expect(r.payload.status).toBe("settled");
        expect(r.payload.settlementWriter).toBeUndefined();
        expect(r.payload.criterionBasis).toBeUndefined();
      }
      expect(rig.seaSeen.map((r) => r.verb)).toEqual(["authority_evidence", "authority_settle", "authority_evidence", "authority_settle"]);
    } finally { await rig.close(); }
  }, 30_000);

  test("paused (as-of and current): nothing issued, nothing recorded (R2)", async () => {
    const rig = await setupOrchRig({ mode: "paused-before" });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      expect(rig.seaSeen).toEqual([]);
      expect(rig.execCalls).toEqual([]);
      expect(rig.settlements()).toEqual([]);
      expect(rig.recorded.filter((r) => r.type === SETTLEMENT_EVIDENCE)).toEqual([]);
    } finally { await rig.close(); }
  }, 30_000);

  test("paused-then-resumed: a run started while paused settles converged at the resume epoch once unpaused", async () => {
    const rig = await setupOrchRig({ mode: "paused-resumed" });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      const records = rig.settlements();
      expect(records).toHaveLength(2);
      for (const r of records) {
        expect(r.payload).toMatchObject({ settlementWriter: "converged", writerEpoch: 3, criterionBasis: "sea-decision" });
      }
    } finally { await rig.close(); }
  }, 30_000);

  test("pause landing mid-settlement: the next operation is never presented (per-op re-check)", async () => {
    const rig = await setupOrchRig({ mode: "pause-mid-settle" });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      expect(rig.seaSeen.map((r) => r.verb)).toEqual(["authority_evidence", "authority_settle"]);
      const records = rig.settlements();
      expect(records).toHaveLength(1);
      expect(records[0]!.payload).toMatchObject({ status: "settled", criterionBasis: "sea-decision" });
    } finally { await rig.close(); }
  }, 30_000);

  test("CAS loser in another process-holder: records nothing, presents nothing (R9)", async () => {
    const rig = await setupOrchRig({ mode: "converged-before" });
    try {
      const claimed = await admitSettlementWriter(rig.service as never, {} as never, "ws-222", 1, "other-process-holder");
      expect(claimed).toBe(true);
      await rig.orchestrator.settleRun(rig.runId);
      expect(rig.seaSeen).toEqual([]);
      expect(rig.settlements()).toEqual([]);
    } finally { await rig.close(); }
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// F. AC1/AC4/AC6 reader folds: cutover events never reclassify history.
// ---------------------------------------------------------------------------------------------
describe("#222 AC1/AC4: historical labels survive cutover events in the outcome fold", () => {
  test("outcome-ladder fixture + interleaved cutover/pause duplicates fold identically (labels intact)", async () => {
    const registered = PROJECTION_REGISTRY.find((e) => e.projection.name === "task-outcomes")!.projection;
    const { readFileSync } = await import("node:fs");
    const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/convergent-governed-execution/outcome-ladder.replay.v1.json"), "utf8")) as {
      taskId: string;
      events: { eventType: string; payload: Record<string, unknown>; standing?: string; eventId?: string }[];
    };
    const foldAll = async (cutoverAt?: number) => {
      const rows = new Map<string, Json>();
      const view = { get: (k: string) => rows.get(k) };
      let seq = 0;
      const extra: { eventType: string; payload: Record<string, unknown>; standing: string }[] = [
        { eventType: CUTOVER_EVENT, payload: { workspaceId: "w-hist", epoch: 1 }, standing: "decision" },
        { eventType: PAUSED_EVENT, payload: { workspaceId: "w-hist", epoch: 2 }, standing: "decision" },
        { eventType: CUTOVER_EVENT, payload: { workspaceId: "w-hist", epoch: 1 }, standing: "decision" },
      ];
      type FoldLike = { eventType: string; payload: Record<string, unknown>; standing?: string; eventId?: string };
      const events: FoldLike[] = cutoverAt === undefined ? fixture.events : [...fixture.events.slice(0, cutoverAt), ...extra, ...fixture.events.slice(cutoverAt)];
      for (const e of events) {
        seq += 1;
        const event = { eventId: e.eventId ?? `ev-${seq}`, eventType: e.eventType, tenant: "local", payload: e.payload, metadata: {}, runId: null, correlationId: "session:s-hist", position: seq, recordedAt: "2026-12-10T00:00:00Z" } as unknown as StoredEvent;
        for (const w of await registered.apply(event, view as never, (e.standing ?? "decision") as never)) {
          if (w.value === null) rows.delete(w.key); else rows.set(w.key, w.value);
        }
      }
      return rows;
    };
    const plain = await foldAll();
    const cut = await foldAll(3);
    const plainRow = plain.get(`local/outcome/task/${fixture.taskId}`) as Record<string, any>;
    const cutRow = cut.get(`local/outcome/task/${fixture.taskId}`) as Record<string, any>;
    expect(plainRow).toBeTruthy();
    const scrub = (v: unknown): unknown => Array.isArray(v) ? v.map(scrub) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => k !== "position").map(([k, val]) => [k, scrub(val)])) : v;
    expect(scrub(cutRow)).toEqual(scrub(plainRow));
    expect(cutRow.localSettlements.map((l: any) => l.label)).toContain("settled locally (before convergence)");
    const opRow = cut.get("local/outcome/operation/op-hist-old") as Record<string, any>;
    expect(opRow.localLabel).toBe("settled locally (before convergence)");
  });

  test("AC1 surfaces: /2 and legacy /1 envelopes read ok; an unsupported version is explicit unavailable material", () => {
    const v2 = { schemaVersion: "cognate.surface/2", surfaceId: "s-222", owner: "workbench", references: [], blocks: [{ kind: "text", text: "settled" }], operations: [] };
    expect(readSurface(v2).status).toBe("ok");
    const v1 = { ...v2, schemaVersion: "cognate.surface/1" };
    expect(readSurface(v1).status).toBe("ok");
    const v999 = { ...v2, schemaVersion: "cognate.surface/999" };
    const out = readSurface(v999);
    expect(out.status).toBe("unavailable");
    if (out.status === "unavailable") {
      expect(out.reason).toBe("unsupported_version");
      expect(out.schemaVersion).toBe("cognate.surface/999");
      expect(out.historic).toEqual(v999);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// G. Boot journeys: capability surface, preflight refusals, pause/resume, restart, world.settle.
// ---------------------------------------------------------------------------------------------
async function seedBubblewrapWorkspace(app: AppServer, home: string, name: string) {
  const dir = join(home, `ws-${name}`);
  await mkdir(dir, { recursive: true });
  const worldId = `contained-${name}`;
  const workspaceId = workspaceIdFor(worldId, dir);
  const { runId } = await app.runtime.service.startRun(SYSTEM, {
    agent: "agent.config",
    input: { kind: "workspace.contained.added", requestId: randomUUID(), workspaceId, root: dir, title: name, executionWorldId: worldId, worldLabel: name, worldMetadata: {}, connection: { kind: "linux-bubblewrap" } } as never,
    idempotencyKey: randomUUID(),
  });
  // #73 CI fix: the recording run's input carries this workspaceId, so cutover preflight's
  // listRuns inventory matches it — `workspace.added` folding does NOT mean the run is
  // terminal yet (it still emits workspace.selected). Under Postgres shard load the run
  // still read `running` and the (correct) running_run blocker refused cutover. Wait for
  // the run itself to complete before returning the seeded workspace.
  await waitUntil(`workspace ${name} seed run completed`, async () => {
    const run = await app.runtime.service.getRun(LOCAL_OPERATOR, { runId });
    return run.status === "completed" ? true : undefined;
  }, 20_000);
  await waitUntil(`workspace ${name} folded`, async () => {
    const rows = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "workspaces" })).rows;
    return rows.some((r) => r.key === `record/${workspaceId}`) ? true : undefined;
  });
  return { dir, worldId, workspaceId };
}

async function workspaceRow(app: AppServer, workspaceId: string): Promise<Record<string, unknown> | undefined> {
  const rows = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "workspaces" })).rows;
  return rows.find((r) => r.key === `record/${workspaceId}`)?.value as Record<string, unknown> | undefined;
}

async function allEventList(app: AppServer) {
  const out: StoredEvent[] = [];
  for await (const e of app.runtime.service.events(LOCAL_OPERATOR, {})) out.push(e);
  return out;
}

describe("#222 boot journeys: cutover capability, preflight, pause/resume, restart durability", () => {
  test("happy path: preflight clean -> cutover epoch1 -> pause epoch2 -> resume epoch3; duplicates refuse; restart preserves", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home, { writerActiveForTest: true });
      const { startServer } = await import("../src/server.ts");
      const { createClient } = await import("@godspeedai/cognate-client");
      const { connectTransport, devToken } = await import("@godspeedai/cognate-protocol-connect-bun");
      const { createRemoteRuntimeService } = await import("@godspeedai/cognate-protocol-connect");
      try {
        const ws = await seedBubblewrapWorkspace(app, home, "conv");
        const before = (await inv(client, "workspace.settlement.current", { workspaceId: ws.workspaceId })) as Record<string, unknown>;
        expect(before).toMatchObject({ workspaceId: ws.workspaceId, settlementWriter: "legacy", writerEpoch: 0, worldKind: "linux-bubblewrap" });
        const pre = (await inv(client, "workspace.settlement.preflight", { workspaceId: ws.workspaceId })) as { eligible: boolean; blockers: unknown[] };
        expect(pre.eligible).toBe(true);
        expect(pre.blockers).toEqual([]);

        const cut = (await inv(client, "workspace.settlement.cutover", { workspaceId: ws.workspaceId })) as Record<string, unknown>;
        expect(cut).toMatchObject({ settlementWriter: "converged", writerEpoch: 1 });
        await waitUntil("converged row", async () => ((await workspaceRow(app, ws.workspaceId))?.writerEpoch === 1 ? true : undefined));
        await expect(inv(client, "workspace.settlement.cutover", { workspaceId: ws.workspaceId })).rejects.toThrow(/already converged/);

        const paused = (await inv(client, "workspace.settlement.pause", { workspaceId: ws.workspaceId })) as Record<string, unknown>;
        expect(paused).toMatchObject({ settlementWriter: "paused", writerEpoch: 2 });
        await expect(inv(client, "workspace.settlement.pause", { workspaceId: ws.workspaceId })).rejects.toThrow(/already paused/);
        await expect(inv(client, "workspace.settlement.cutover", { workspaceId: ws.workspaceId, expectedEpoch: 99 })).rejects.toThrow(/epoch/);

        const resumed = (await inv(client, "workspace.settlement.cutover", { workspaceId: ws.workspaceId, expectedEpoch: 2 })) as Record<string, unknown>;
        expect(resumed).toMatchObject({ settlementWriter: "converged", writerEpoch: 3 });
        await waitUntil("resumed row", async () => ((await workspaceRow(app, ws.workspaceId))?.writerEpoch === 3 ? true : undefined));

        const boundary = (await allEventList(app)).filter((e) => e.eventType === CUTOVER_EVENT || e.eventType === PAUSED_EVENT);
        expect(boundary.map((e) => `${e.eventType}@${(e.payload as { epoch: number }).epoch}`)).toEqual([
          `${CUTOVER_EVENT}@1`, `${PAUSED_EVENT}@2`, `${CUTOVER_EVENT}@3`,
        ]);
        // AC7/R8: cutover events are governance events — they must not appear as Conversation rows.
        const convRows = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "conversation" })).rows as unknown as readonly { value: unknown }[];
        expect(JSON.stringify(convRows)).not.toContain("workspace.settlement");
      } finally {
        await app.stop();
      }
      // Restart: the writer boundary survives a full projection rebuild (AC7).
      const reopened = await startServer({ executionPosture: "uncontained-local", devAuth: true, port: 0, home });
      try {
        const client2 = createClient({ service: createRemoteRuntimeService(connectTransport(reopened.url), () => devToken(LOCAL_OPERATOR)), caller: LOCAL_OPERATOR });
        const wsList = (await reopened.runtime.service.readProjection(LOCAL_OPERATOR, { name: "workspaces" })).rows;
        const row = wsList.find((r) => r.key.endsWith("/conv") || (r.value as { title?: string })?.title === "conv")?.value as Record<string, unknown> | undefined;
        expect(row).toMatchObject({ settlementWriter: "converged", writerEpoch: 3 });
        const current = (await client2.invoke("workspace.settlement.current", { workspaceId: row!.id as string })) as Record<string, unknown>;
        expect(current).toMatchObject({ settlementWriter: "converged", writerEpoch: 3 });
        await client2.close();
      } finally {
        await reopened.stop();
      }
    });
  }, 60_000);

  test("preflight blockers refuse with zero effects; invalidate overrides soft blockers only; local worlds hard-refuse (R3)", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home, { writerActiveForTest: true });
      try {
        const ws = await seedBubblewrapWorkspace(app, home, "blocked");
        // Seed a non-final settlement for the workspace through the recording seam.
        await app.runtime.service.startRun(SYSTEM, {
          agent: "agent.config",
          input: { kind: "workbench.recorded", events: [{ type: "workbench.settlement.recorded", payload: { runId: "r-open", workspaceId: ws.workspaceId, operationId: "op-open", capability: "tool.edit", status: "refused", final: false, settlementScope: "governed" } }] } as never,
          idempotencyKey: randomUUID(),
        });
        await waitUntil("non-final settlement visible", async () => (await allEventList(app)).some((e) => e.eventType === SETTLEMENT_RECORDED && (e.payload as { operationId?: string }).operationId === "op-open") ? true : undefined);
        const pre = (await inv(client, "workspace.settlement.preflight", { workspaceId: ws.workspaceId })) as { eligible: boolean; blockers: { kind: string }[]; hardBlockers: { kind: string }[] };
        expect(pre.eligible).toBe(false);
        expect(pre.blockers.map((b) => b.kind)).toContain("nonfinal_settlement");
        // #73 T10: pending settlement authority is NOT invalidated by a cache eviction — the
        // sweep would re-offer it under its started-position writer. Hard blocker.
        expect(pre.hardBlockers.map((b) => b.kind)).toContain("nonfinal_settlement");

        await expect(inv(client, "workspace.settlement.cutover", { workspaceId: ws.workspaceId })).rejects.toThrow(/nonfinal_settlement/);
        await expect(inv(client, "workspace.settlement.cutover", { workspaceId: ws.workspaceId, invalidate: true })).rejects.toThrow(/nonfinal_settlement/);
        let cutovers = (await allEventList(app)).filter((e) => e.eventType === CUTOVER_EVENT && (e.payload as { workspaceId?: string }).workspaceId === ws.workspaceId);
        expect(cutovers).toHaveLength(0); // zero effects on refusal

        // Finalise the operation durably: the blocker clears and cutover proceeds unforced.
        await app.runtime.service.startRun(SYSTEM, {
          agent: "agent.config",
          input: { kind: "workbench.recorded", events: [{ type: "workbench.settlement.recorded", payload: { runId: "r-open", workspaceId: ws.workspaceId, operationId: "op-open", capability: "tool.edit", status: "settled", final: true, settlementScope: "governed" } }] } as never,
          idempotencyKey: randomUUID(),
        });
        await waitUntil("final settlement visible", async () => (await allEventList(app)).some((e) => e.eventType === SETTLEMENT_RECORDED && (e.payload as { operationId?: string; final?: boolean }).operationId === "op-open" && (e.payload as { final?: boolean }).final === true) ? true : undefined);
        const cut = (await inv(client, "workspace.settlement.cutover", { workspaceId: ws.workspaceId })) as Record<string, unknown>;
        expect(cut).toMatchObject({ settlementWriter: "converged", writerEpoch: 1 });

        // R3: a plain local workspace is hard-ineligible even with invalidate.
        const localDir = join(home, "ws-local");
        await mkdir(localDir, { recursive: true });
        const { workspaceId: localWs } = (await inv(client, "workspace.select", { path: localDir })) as { workspaceId: string };
        await waitUntil("local workspace folded", async () => ((await workspaceRow(app, localWs)) ? true : undefined));
        const localPre = (await inv(client, "workspace.settlement.preflight", { workspaceId: localWs })) as { blockers: { kind: string }[]; hardBlockers: { kind: string }[] };
        expect(localPre.hardBlockers.map((b) => b.kind)).toContain("non_bubblewrap_world");
        await expect(inv(client, "workspace.settlement.cutover", { workspaceId: localWs, invalidate: true })).rejects.toThrow(/bubblewrap/);
        cutovers = (await allEventList(app)).filter((e) => e.eventType === CUTOVER_EVENT && (e.payload as { workspaceId?: string }).workspaceId === localWs);
        expect(cutovers).toHaveLength(0);
      } finally {
        await app.stop();
      }
    });
  }, 60_000);

  test("R1: world.settle is refused in a converged workspace and unchanged in a legacy one", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home, { writerActiveForTest: true });
      try {
        const conv = await seedBubblewrapWorkspace(app, home, "convws");
        const leg = await seedBubblewrapWorkspace(app, home, "legws");
        await inv(client, "workspace.settlement.cutover", { workspaceId: conv.workspaceId });

        const settleableCase = async (caseId: string, workspaceId: string) => {
          const root = join(home, `case-${caseId}`);
          await mkdir(root, { recursive: true });
          await writeFile(join(root, "f.txt"), "v1\n");
          await inv(client, "case.open", { caseId, desiredOutcome: "behaviour preserved", workspaceId, checks: [{ id: "unit", argv: ["true"] }] });
          const { criterionHash } = (await inv(client, "criterion.freeze", { caseId, spec: { version: 1, requiredChecks: ["unit"], observed: [], unobserved: [], guardrails: [], protectedInvariants: [] } })) as { criterionHash: string };
          const base = (await inv(client, "world.freeze", { caseId, kind: "baseline", worldId: "local", root, criterionHash })) as { worldHash: string };
          await writeFile(join(root, "f.txt"), "v2\n");
          const cand = (await inv(client, "world.freeze", { caseId, kind: "candidate", worldId: "local", root, parentWorldHash: base.worldHash, criterionHash })) as { worldHash: string };
          await inv(client, "verification.run", { caseId, worldId: "local", root, candidateHash: cand.worldHash, checks: [{ id: "unit", argv: ["true"] }] });
          return cand.worldHash;
        };

        const convHash = await settleableCase("C-conv", conv.workspaceId);
        const readField = async (caseId: string) => {
          const field = await inv(client, "affordance.field", { caseId, operation: "settle" }) as any;
          const derived = await inv(client, "case.derive", { caseId }) as any;
          expect(field).toEqual(derived.case.field);
          return field;
        };
        const cutOver = await readField("C-conv");
        expect(cutOver.blocked.find((b: any) => b.id === "settle")?.blockedBy).toContain("missing:writer.legacy");
        await expect(inv(client, "world.settle", { caseId: "C-conv", candidateHash: convHash, workspaceId: conv.workspaceId })).rejects.toThrow(/converged settlement writer/);
        await inv(client, "workspace.settlement.pause", { workspaceId: conv.workspaceId });
        const paused = await readField("C-conv");
        expect(paused.blocked.find((b: any) => b.id === "settle")?.blockedBy).toContain("missing:writer.legacy");
        await expect(inv(client, "world.settle", { caseId: "C-conv", candidateHash: convHash, workspaceId: conv.workspaceId })).rejects.toThrow(/converged settlement writer/);
        // #73 T2: the recorded case binding wins — naming a legacy workspace cannot bypass R1,
        // and an empty supplied id is refused outright instead of skipping the guard.
        await expect(inv(client, "world.settle", { caseId: "C-conv", candidateHash: convHash, workspaceId: leg.workspaceId })).rejects.toThrow(/conflicts with the case/);
        await expect(inv(client, "world.settle", { caseId: "C-conv", candidateHash: convHash, workspaceId: "" })).rejects.toThrow(/non-empty/);
        let settled = (await allEventList(app)).filter((e) => e.eventType === "world.settled" && (e.payload as { caseId?: string }).caseId === "C-conv");
        expect(settled).toHaveLength(0);

        const legHash = await settleableCase("C-leg", leg.workspaceId);
        expect((await readField("C-leg")).primary).toBe("settle");
        await inv(client, "world.settle", { caseId: "C-leg", candidateHash: legHash, workspaceId: leg.workspaceId });
        settled = (await allEventList(app)).filter((e) => e.eventType === "world.settled" && (e.payload as { caseId?: string }).caseId === "C-leg");
        expect(settled).toHaveLength(1);
        expect(settled[0]!.payload).toMatchObject({ settlementScope: "local", receiptRef: null });
      } finally {
        await app.stop();
      }
    });
  }, 120_000);

  test("R2 dispositions survive cutover: plain accept still refuses without a settled row; override accept still works", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home, { writerActiveForTest: true });
      try {
        const { createTask, fullContract, waitForRow } = await import("./wb-helpers.ts");
        const ws = await seedBubblewrapWorkspace(app, home, "dispws");
        await inv(client, "workspace.settlement.cutover", { workspaceId: ws.workspaceId });
        const taskId = await createTask(app, client, ws.workspaceId, "Disposition task", fullContract(ws.workspaceId));
        await inv(client, "task.contract.update", { taskId, contract: fullContract(ws.workspaceId) });
        await waitForRow(app, `task/${taskId}`, (t: { contract: { acceptance?: unknown[] } }) => (t.contract.acceptance?.length ?? 0) === 3);
        const ev = async (kind: "test" | "independent-check", criterionId: string, summary: string) =>
          ((await inv(client, "evidence.record", { taskId, kind, status: "pass", summary, criterionId })) as { evidenceId: string }).evidenceId;
        const a = await ev("test", "ac-1", "unit tests pass");
        await ev("independent-check", "ac-2", "independent calculation agrees");
        // #73 CI fix: review.request reads the FOLDED task row (workerReturn + evidence), and
        // worker.return's recording run folds asynchronously — under shard load (Postgres) the
        // fold lagged the immediate next invoke ("worker return contract missing"). Mirror
        // wb-helpers readyForReviewLocal: wait for both folds before requesting review.
        const { rowsWithPrefix } = await import("./wb-helpers.ts");
        await waitUntil("evidence rows folded", async () => ((await rowsWithPrefix(app, `evidence/${taskId}/`)).length === 2 ? true : undefined));
        await inv(client, "worker.return", { taskId, workerReturn: { changed: ["f.txt"], tested: ["bun test"], evidence: [a], remaining: [], risks: [], readyForReview: true } });
        await waitForRow(app, `task/${taskId}`, (t: { workerReturn?: unknown }) => !!t.workerReturn);
        await inv(client, "task.review.request", { taskId });
        await waitForRow(app, `task/${taskId}`, (t: { status: string }) => t.status === "READY_FOR_REVIEW");
        // Plain accept: local passes never settle a criterion — still refused after cutover (no promotion).
        await expect(inv(client, "task.review.decide", { taskId, decision: "accept", note: "ok" })).rejects.toThrow();
        // Explicit override disposition remains available (R2) and is never upgraded to settled.
        await inv(client, "task.review.decide", { taskId, decision: "accept", note: "ok", override: { reason: "reviewer accepts although criteria are not settled" } });
        const accepted = await waitForRow<{ status: string; humanApproved?: boolean }>(app, `task/${taskId}`, (t) => t.status === "ACCEPTED");
        expect(accepted.humanApproved).not.toBe(true);
      } finally {
        await app.stop();
      }
    });
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------
// H. #73 CodeRabbit follow-ups: T1 direct recording gate, T8 writer readiness, T14 resume requeue.
// ---------------------------------------------------------------------------------------------
describe("#73 follow-up behaviours", () => {
  test("T1: a direct operator agent.config start cannot record a settlement boundary", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home, { writerActiveForTest: true });
      try {
        const ws = await seedBubblewrapWorkspace(app, home, "direct");
        const { runId } = await client.startRun("agent.config", { kind: "workspace.settlement.cutover", workspaceId: ws.workspaceId, epoch: 1 } as never, { idempotencyKey: randomUUID() });
        const run = await waitUntil("direct boundary run fails", async () => {
          const r = await app.runtime.service.getRun(LOCAL_OPERATOR, { runId });
          return r.status === "failed" || r.status === "cancelled" ? r : undefined;
        }, 20_000);
        expect(run.status).toBe("failed");
        const events = await allEventList(app);
        expect(events.filter((e) => e.eventType === CUTOVER_EVENT)).toHaveLength(0);
        const current = (await inv(client, "workspace.settlement.current", { workspaceId: ws.workspaceId })) as Record<string, unknown>;
        expect(current).toMatchObject({ settlementWriter: "legacy", writerEpoch: 0 });
      } finally {
        await app.stop();
      }
    });
  }, 60_000);

  test("T8: without an active replacement writer, preflight hard-blocks and cutover refuses (status still reads)", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home); // no writerActiveForTest, no orchestrator
      try {
        const ws = await seedBubblewrapWorkspace(app, home, "nowriter");
        const pre = (await inv(client, "workspace.settlement.preflight", { workspaceId: ws.workspaceId })) as { hardBlockers: { kind: string }[] };
        expect(pre.hardBlockers.map((b) => b.kind)).toContain("settlement_writer_inactive");
        await expect(inv(client, "workspace.settlement.cutover", { workspaceId: ws.workspaceId, invalidate: true })).rejects.toThrow(/settlement_writer_inactive/);
        const current = (await inv(client, "workspace.settlement.current", { workspaceId: ws.workspaceId })) as Record<string, unknown>;
        expect(current).toMatchObject({ settlementWriter: "legacy", writerEpoch: 0 });
        expect((await allEventList(app)).filter((e) => e.eventType === CUTOVER_EVENT)).toHaveLength(0);
      } finally {
        await app.stop();
      }
    });
  }, 60_000);

  test("T14: a cutover (resume) commit requeues paused settlement work through the serialized queue", async () => {
    const rig = await setupOrchRig({ mode: "paused-before" });
    try {
      await rig.orchestrator.settleRun(rig.runId);
      expect(rig.settlements()).toEqual([]);
      expect(rig.seaSeen).toEqual([]);
      // Resume commits: boundary event lands, orchestrator.onCommitted requeues the run.
      rig.pushEvent(CUTOVER_EVENT, { workspaceId: rig.workspaceId, epoch: 3 });
      rig.orchestrator.onCommitted([{ eventType: CUTOVER_EVENT, payload: { workspaceId: rig.workspaceId, epoch: 3 }, streamId: "x", position: 999 } as never]);
      await waitUntil("resumed settlement recorded", async () => (rig.settlements().length === 2 ? true : undefined), 20_000);
      for (const r of rig.settlements()) {
        expect(r.payload).toMatchObject({ settlementWriter: "converged", writerEpoch: 3, criterionBasis: "sea-decision", status: "settled" });
      }
    } finally { await rig.close(); }
  }, 60_000);
});
