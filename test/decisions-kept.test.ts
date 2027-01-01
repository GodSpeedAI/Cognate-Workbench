// What the review of 0.7.1 asked for: an older record's decision is not lost, and a long wait for SEA-Forge does not spoil a result.
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Caller } from "@godspeedai/cognate-runtime-api";
import { allowCapabilities } from "@godspeedai/cognate-kernel-api";
import { createRuntime } from "@godspeedai/cognate-runtime-bun";
import { prepareExpertManifest } from "../src/experts/persistence.ts";
import { mutateExperts, readExperts, readExpertsScope } from "../src/experts/state.ts";
import { EXPERTS_THREAD, emptyExpertState, type ExpertState } from "../src/experts/types.ts";
import { settledDoubts } from "../src/institutions/authority.ts";
import { wrongReferences } from "../src/institutions/cells.ts";
import { expertsProjection } from "../src/projections/experts.ts";
import { storeConfigFor } from "../src/store.ts";

const SYSTEM: Caller = { actor: { id: "system", kind: "system" }, tenant: "local" };
const accepted = { decision: "accepted", rationale: "I read it", by: "operator", at: "2026-12-30T00:00:00.000Z" };

function before(): ExpertState {
  const state = emptyExpertState();
  const row = (id: string, settlement: unknown) => ({ id, expertId: "e", conversationId: "c", status: "completed", purpose: id, execution: { context: [] }, settlement });
  (state as unknown as { assignments: unknown }).assignments = { a: row("a", accepted), b: row("b", null) };
  return state;
}

for (const format of ["partitions", "one snapshot"] as const) test(`a decision recorded before 0.7.1 is still there, on screen and in the service (${format})`, async () => {
  const home = await mkdtemp(join(tmpdir(), "cognate-decisions-"));
  const runtime = await createRuntime({
    store: storeConfigFor(home, "decisions"), policy: allowCapabilities("decisions-test", []),
    actions: { authorize: () => ({ allow: true, reason: "fixture" }) }, agents: [],
    projections: [{ projection: expertsProjection, public: true }], system: SYSTEM.actor,
  });
  try {
    const service = runtime.service;
    const snapshot = format === "partitions" ? await prepareExpertManifest(service, SYSTEM, before()) : before();
    const root = await service.readSharedState(SYSTEM, { threadId: EXPERTS_THREAD });
    await service.updateSharedState(SYSTEM, { threadId: EXPERTS_THREAD, update: { snapshot: snapshot as never }, expectedVersion: root.version, idempotencyKey: "seed" });
    const shown = async () => ((await service.readProjection(SYSTEM, { name: "experts" })).rows.find((r) => r.key === "current")!.value as unknown as ExpertState).assignments;
    const check = (rows: ExpertState["assignments"]) => {
      expect(rows.a!.humanDecision).toEqual(accepted as never);
      expect(rows.b!.humanDecision).toBeNull();
      expect("settlement" in rows.a!).toBe(false);
    };
    check((await readExpertsScope(service, SYSTEM, ["assignments"])).state.assignments!);
    check((await readExperts(service, SYSTEM)).state.assignments);
    check(await shown());
    // Changing one record leaves the other readable.
    await mutateExperts(service, SYSTEM, "change", "d", (s) => { s.assignments.b!.purpose = "changed"; return null; });
    const after = (await readExperts(service, SYSTEM)).state.assignments;
    check(after); check(await shown());
    expect(after.b!.purpose).toBe("changed");
  } finally {
    await runtime.close();
    await rm(home, { recursive: true, force: true });
  }
}, 60_000);

test("a question asked ten thousand times still names the same work", () => {
  const wanted = { request: "r", accept: "cell.accept-abc", caseId: "k", worlds: [] };
  const why = (operationId: string) => wrongReferences({ childId: "k", references: { request: "r", decision: { operationId }, evidence: {}, settlement: {} } }, wanted);
  const other = why("cell.accept-xyz");
  for (const ending of ["", "-1", "-9999", "-10000", "-10000-approved", "-123456"]) expect(why(`cell.accept-abc${ending}`)).not.toBe(other);
  for (const ending of ["-0", "-01", "-1x", "-1-2", "-approved-1"]) expect(why(`cell.accept-abc${ending}`)).toBe(other);
});

test("only the attempt that counts can put a settled case in doubt", async () => {
  // Its criterion is gone, so whenever this record is looked at, it is refused.
  const spoiled = { held: { operationId: "o", question: { claims: {} }, expected: "a\n", found: "b\n", settlement: { status: "settled" } } };
  const doubt = async (latest: number) => (await settledDoubts([{ caseId: "k", permits: { "send:deliver:1": spoiled }, runs: { deliver: { try: latest } } } as never], undefined)).get("k")?.state;
  expect(await doubt(1)).toBe("rejected");
  expect(await doubt(2)).toBeUndefined();
});
