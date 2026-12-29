import { expect, test, describe } from "bun:test";
import { ServiceError } from "@godspeedai/cognate-runtime-api";
import {
  isAuthorizationDenial,
  verifyEventLedger,
  workloadSignature,
} from "../scripts/standing-scale-lib.ts";
import { invoke, withExpertApp } from "./expert-helpers.ts";
import { give, hear, loop, machine, machineHeld, mandateOf, start } from "./standing-helpers.ts";

describe("standing-scale-lib contracts (SCALE-1..5)", () => {
  test("workloadSignature is deterministic and differs for non-identical workloads", () => {
    const base = {
      schemaVersion: 1 as const,
      participants: 30,
      teams: 3,
      teamSize: 10,
      events: 30,
      authority: "sea-forge" as const,
      evidenceEnabled: true,
      mode: "standard",
    };
    expect(workloadSignature(base)).toBe(workloadSignature({ ...base }));
    expect(workloadSignature(base)).not.toBe(workloadSignature({ ...base, authority: "off" }));
    expect(workloadSignature(base)).not.toBe(workloadSignature({ ...base, events: 31 }));
    expect(workloadSignature(base)).not.toBe(workloadSignature({ ...base, participants: 300 }));
  });

  test("isAuthorizationDenial accepts genuine denials and rejects unrelated failures", () => {
    expect(isAuthorizationDenial(new ServiceError("permission_denied", "no"))).toBe(true);
    expect(isAuthorizationDenial(new ServiceError("unauthenticated", "no"))).toBe(true);
    expect(isAuthorizationDenial(new Error("Only a person may use institutions, and never from inside an agent's run"))).toBe(true);
    expect(isAuthorizationDenial(new Error("sea-forge decided deny for tool.edit"))).toBe(true);
    // Generic operational failures must never be misclassified as authorization refusals.
    expect(isAuthorizationDenial(new Error("Request timed out after 5000ms"))).toBe(false);
    expect(isAuthorizationDenial(new Error("SQLITE_BUSY: database is locked"))).toBe(false);
    expect(isAuthorizationDenial(new TypeError("Cannot read properties of undefined"))).toBe(false);
  });

  test("verifyEventLedger catches missing + duplicate events that cancel in aggregate counts", () => {
    const check = verifyEventLedger(["e0", "e1"], new Map([["e0", 2]]));
    expect(check.ok).toBe(false);
    expect(check.missing).toEqual(["e1"]);
    expect(check.duplicated).toEqual(["e0"]);
    expect(check.settledExactlyOnce).toBe(0);

    const clean = verifyEventLedger(["e0", "e1"], new Map([["e0", 1], ["e1", 1]]));
    expect(clean.ok).toBe(true);
    expect(clean.settledExactlyOnce).toBe(2);
  });
});

describe("StandingWork restart/recovery scaling & safety (SCALE-3, SCALE-5, SCALE-6)", () => {
  async function coldSettleReads(teamCount: number): Promise<{ reads: number; recoveredSignalSettled: number }> {
    return withExpertApp(async () => { throw new Error("unexpected model call"); }, async (app) => {
      const l = loop(app);
      const mandateIds: string[] = [];
      for (let i = 0; i < teamCount; i++) {
        const instId = await start(app, `Team ${i}`, machine(`team-${i}`), machineHeld);
        const mId = await give(app, instId, {
          title: `Duty ${i}`,
          watches: [{ kind: "event", source: `src-${i}`, type: "tick" }],
          limits: { open: 2, perDay: 50, tokens: 100_000, payment: 0 },
        });
        mandateIds.push(mId);
      }
      // Establish baseline initial sync on a running instance, then leave one signal waiting for restart recovery.
      await l.turn();
      await invoke(app, "mandate.observe", { source: "src-0", type: "tick", eventId: "pre-restart-0", facts: { stock: 1, shelf: "A" } });

      // Simulate restart: replace StandingWork with a fresh instance against the same durable store.
      l.again();
      let reads = 0;
      const origRead = app.app.runtime.service.readSharedState.bind(app.app.runtime.service);
      app.app.runtime.service.readSharedState = (c, i) => { reads++; return origRead(c, i); };
      try {
        await l.turn();
      } finally {
        app.app.runtime.service.readSharedState = origRead;
      }
      const m0 = await mandateOf(app, mandateIds[0]!);
      return { reads, recoveredSignalSettled: m0.settled as number };
    });
  }

  test("cold settle() after restart stays bounded regardless of idle team count and still recovers waiting signals", async () => {
    const small = await coldSettleReads(3);
    const larger = await coldSettleReads(25);
    expect(small.recoveredSignalSettled).toBe(1);
    expect(larger.recoveredSignalSettled).toBe(1);
    // Without O(dirty) tracking, 25 idle teams scan all 64 shards + all 25 mandates + all 25 institutions (~5x reads of 3 teams).
    expect(larger.reads).toBeLessThanOrEqual(Math.ceil(small.reads * 1.5) + 4);
  }, 60_000);

  test("interleaved unauthorized agent mandate.observe calls are all specifically refused with zero side effects", async () => {
    await withExpertApp(async () => { throw new Error("unexpected model call"); }, async (app) => {
      const l = loop(app);
      const instId = await start(app, "Mixed Team", machine("mixed"), machineHeld);
      const mId = await give(app, instId, { limits: { open: 2, perDay: 50, tokens: 100_000, payment: 0 } });
      await l.turn();

      let denied = 0;
      let admitted = 0;
      const expected: string[] = [];
      for (let i = 0; i < 6; i++) {
        // Unauthorized agent request interleaved directly with legitimate event traffic.
        try {
          await app.app.runtime.service.invoke(
            { actor: { id: "wb-agent:evil", kind: "agent" }, tenant: "local" },
            { capability: "mandate.observe", input: { source: "shop", type: "shelf.empty", eventId: `bad-${i}`, facts: { stock: 1, shelf: "BAD" } } },
          );
          admitted++;
        } catch (err) {
          expect(isAuthorizationDenial(err)).toBe(true);
          denied++;
        }
        const id = `ok-${i}`;
        expected.push(id);
        await hear(app, id, { stock: i + 1, shelf: `S${i}` });
        await l.turn();
      }

      expect(admitted).toBe(0);
      expect(denied).toBe(6);
      const m = await mandateOf(app, mId);
      expect(m.settled).toBe(expected.length);
      expect(m.episodes.some((e: { caseId: string }) => e.caseId.includes("bad-"))).toBe(false);
    });
  }, 30_000);

  test("dirtyMandates reconciles an interrupted mandate write on restart and clears the dirty flag", async () => {
    await withExpertApp(async () => { throw new Error("unexpected model call"); }, async (app) => {
      const l = loop(app);
      const instId = await start(app, "Dirty Team", machine("dirty"), machineHeld);
      const mId = await give(app, instId, {
        title: "Dirty Duty",
        watches: [{ kind: "event", source: "dirty-src", type: "tick" }],
        limits: { open: 2, perDay: 50, tokens: 100_000, payment: 0 },
      });
      await l.turn();

      // Simulate crash between write(mandateThread) and entered(): mandate is paused and dirtyMandates[mId] is set.
      const mGot = await l.institutions.read<Record<string, any>>("local", `institutions:mandate:${mId}`);
      mGot.record!.status = "paused";
      mGot.record!.paused = { why: "failures", words: "simulated crash", at: new Date().toISOString() };
      await l.institutions.write("local", `institutions:mandate:${mId}`, mGot.record, mGot.version);
      const wGot = await l.institutions.read<Record<string, any>>("local", "institutions:work");
      wGot.record!.dirtyMandates = { ...(wGot.record!.dirtyMandates ?? {}), [mId]: true };
      await l.institutions.write("local", "institutions:work", wGot.record, wGot.version);

      l.again();
      await l.turn();

      const afterWork = (await l.institutions.read<Record<string, any>>("local", "institutions:work")).record!;
      expect(afterWork.dirtyMandates).toBeUndefined();
      expect(afterWork.asks[mId]).toBe(true);
    });
  }, 30_000);
});
