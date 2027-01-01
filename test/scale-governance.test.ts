import { expect, test, describe } from "bun:test";
import { ServiceError } from "@godspeedai/cognate-runtime-api";
import {
  classifyCaseWork,
  countHumanInterventions,
  derivedCaseId,
  isAuthorizationDenial,
  phaseDurations,
  verifyEventLedger,
  workloadSignature,
} from "../scripts/standing-scale-lib.ts";
import { dutiesThread, institutionThread, mandateThread, REGISTRY_PAGE_SIZE, registryPageThread, registryThread, workThread } from "../src/institutions/store.ts";
import { invoke, withExpertApp } from "./expert-helpers.ts";
import { step } from "./institution-fixtures.ts";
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
    expect(workloadSignature({ ...base, mode: "scenarios", scenarios: true, cohort: false })).not.toBe(
      workloadSignature({ ...base, mode: "scenarios", scenarios: true, cohort: true }),
    );
  });

  test("phaseDurations times producing evidence apart from settling, and never makes up a time (SCALE-2)", () => {
    const inst = { manifest: { interactions: [
      { id: "look", kind: "work", evidence: "seen" }, { id: "tidy", kind: "work", evidence: null },
      { id: "untimed", kind: "work", evidence: "seen" }, { id: "settle", kind: "settlement", evidence: "agreed" }, { id: "later", kind: "work", evidence: "seen" },
    ] } };
    const steps = {
      look: { status: "done", durationMs: 7 }, tidy: { status: "done", durationMs: 100 }, untimed: { status: "done", startedAt: null, endedAt: null },
      settle: { status: "done", startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:00:00.250Z" }, later: { status: "pending" },
    };
    expect(phaseDurations(inst, { steps })).toEqual({ evidenceProductionMs: [7], settlementExecutionMs: [250] });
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
      const badCaseIds = Array.from({ length: 6 }, (_, i) => derivedCaseId(mId, "shop", `bad-${i}`));
      expect(m.episodes.some((e: { caseId: string }) => badCaseIds.includes(e.caseId))).toBe(false);
      for (const badCaseId of badCaseIds) {
        expect((await l.institutions.read("local", `institutions:case:${badCaseId}`)).record).toBeUndefined();
      }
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

  test("orphan dirtyMandates marker for a missing mandate record is cleared on restart", async () => {
    await withExpertApp(async () => { throw new Error("unexpected model call"); }, async (app) => {
      const l = loop(app);
      const instId = await start(app, "Orphan Team", machine("orphan"), machineHeld);
      await give(app, instId, { title: "Real Duty", watches: [{ kind: "event", source: "orphan-src", type: "tick" }] });
      await l.turn();

      const wGot = await l.institutions.read<Record<string, any>>("local", "institutions:work");
      wGot.record!.dirtyMandates = { ...(wGot.record!.dirtyMandates ?? {}), "mandate-missing-orphan": true };
      await l.institutions.write("local", "institutions:work", wGot.record, wGot.version);

      l.again();
      await l.turn();

      const afterWork = (await l.institutions.read<Record<string, any>>("local", "institutions:work")).record!;
      expect(afterWork.dirtyMandates).toBeUndefined();
    });
  }, 30_000);

  test("dirtyInstitutions restores tied() entries on restart after interrupted retirement", async () => {
    await withExpertApp(async () => { throw new Error("unexpected model call"); }, async (app) => {
      const l = loop(app);
      const manifest = {
        ...machine("retire"),
        interactions: [step("look", "Clerk", { resource: "shelf" }), step("settle", "Gate", { kind: "settlement", after: ["look"] })],
      };
      const instId = await start(app, "Retire Team", manifest, machineHeld);
      await l.turn();

      // Simulate interruption after tied(false) removed entries, before institution.status became "retired".
      const inst = (await l.institutions.read<Record<string, any>>("local", institutionThread(instId))).record!;
      await l.institutions.standing.tied("local", inst as never, false);
      const wGot = await l.institutions.read<Record<string, any>>("local", workThread);
      wGot.record!.dirtyInstitutions = { [instId]: true };
      await l.institutions.write("local", workThread, wGot.record, wGot.version);

      expect(await l.institutions.standing.able("local", "shelf")).not.toContain(instId);

      l.again();
      await l.turn();

      expect(await l.institutions.standing.able("local", "shelf")).toContain(instId);
      const afterWork = (await l.institutions.read<Record<string, any>>("local", workThread)).record!;
      expect(afterWork.dirtyInstitutions).toBeUndefined();
    });
  }, 30_000);

  test("dutiesSynced and tiedBackfilled stay unset when an earlier item fails repair", async () => {
    await withExpertApp(async () => { throw new Error("unexpected model call"); }, async (app) => {
      const warn = console.warn;
      console.warn = () => {};
      try {
        const l = loop(app);
        const instA = await start(app, "Team A", machine("teama"), machineHeld);
        const instB = await start(app, "Team B", machine("teamb"), machineHeld);
        const mA = await give(app, instA, { title: "Duty A", watches: [{ kind: "event", source: "a", type: "t" }] }, true);
        await give(app, instB, { title: "Duty B", watches: [{ kind: "event", source: "b", type: "t" }] }, true);
        await l.turn();

        // Remove both legacy flags to simulate an upgrade from a pre-flag store.
        const wGot = await l.institutions.read<Record<string, any>>("local", workThread);
        delete wGot.record!.dutiesSynced;
        delete wGot.record!.tiedBackfilled;
        await l.institutions.write("local", workThread, wGot.record, wGot.version);

        // Call l.again() FIRST so patches apply to the restarted StandingWork/InstitutionsService instance.
        l.again();
        const origTied = l.institutions.standing.tied.bind(l.institutions.standing);
        const origRead = l.institutions.read.bind(l.institutions);
        l.institutions.standing.tied = (async (tenant: string, record: any, on: boolean, was?: readonly string[]) => {
          if (record.institutionId === instA) throw new Error("simulated tied failure");
          return origTied(tenant, record, on, was);
        }) as never;
        l.institutions.read = (async (tenant: string, thread: string) => {
          if (thread === mandateThread(mA)) throw new Error("simulated mandate read failure");
          return origRead(tenant, thread);
        }) as never;

        await l.turn();

        const midWork = (await origRead<Record<string, any>>("local", workThread)).record!;
        expect(midWork.dutiesSynced).toBeUndefined();
        expect(midWork.tiedBackfilled).toBeUndefined();

        // Fresh unpatched restart completes both backfills and sets the flags.
        l.again();
        await l.turn();

        const doneWork = (await l.institutions.read<Record<string, any>>("local", workThread)).record!;
        expect(doneWork.dutiesSynced).toBe(true);
        expect(doneWork.tiedBackfilled).toBe(true);
      } finally {
        console.warn = warn;
      }
    });
  }, 30_000);

  test("looks() failure retains dirtyMandates marker until retry succeeds", async () => {
    await withExpertApp(async () => { throw new Error("unexpected model call"); }, async (app) => {
      const warn = console.warn;
      console.warn = () => {};
      try {
        const l = loop(app);
        const instId = await start(app, "Look Team", machine("look"), machineHeld);
        const mId = await give(app, instId, {
          title: "Look Duty",
          watches: [{ kind: "event", source: "look-src", type: "tick" }],
          allows: ["organization.overview"],
        });
        await l.turn();

        const wGot = await l.institutions.read<Record<string, any>>("local", workThread);
        wGot.record!.dirtyMandates = { ...(wGot.record!.dirtyMandates ?? {}), [mId]: true };
        await l.institutions.write("local", workThread, wGot.record, wGot.version);

        // Call l.again() FIRST so mayLook patch applies to the restarted instance.
        l.again();
        l.institutions.mayLook = (async () => {
          throw new Error("simulated mayLook failure");
        }) as never;

        await l.turn();
        const midWork = (await l.institutions.read<Record<string, any>>("local", workThread)).record!;
        expect(midWork.dirtyMandates?.[mId]).toBe(true);

        // Fresh unpatched restart retries looks() and clears dirtyMandates.
        l.again();
        await l.turn();
        const afterWork = (await l.institutions.read<Record<string, any>>("local", workThread)).record!;
        expect(afterWork.dirtyMandates).toBeUndefined();
      } finally {
        console.warn = warn;
      }
    });
  }, 30_000);

  test("store with active institution and no Work record still runs tied() backfill", async () => {
    await withExpertApp(async () => { throw new Error("unexpected model call"); }, async (app) => {
      const l = loop(app);
      const manifest = {
        ...machine("nowork"),
        interactions: [step("look", "Clerk", { resource: "shelf" }), step("settle", "Gate", { kind: "settlement", after: ["look"] })],
      };
      const instId = await start(app, "NoWork Team", manifest, machineHeld);
      const inst = (await l.institutions.read<Record<string, any>>("local", institutionThread(instId))).record!;
      await l.institutions.standing.tied("local", inst as never, false);
      expect(await l.institutions.standing.able("local", "shelf")).not.toContain(instId);

      // Call l.again() FIRST so the restarted settle() sees no Work record.
      l.again();
      const origRead = l.institutions.read.bind(l.institutions);
      l.institutions.read = (async (tenant: string, thread: string) => {
        if (thread === workThread) return { record: undefined, version: 0 };
        return origRead(tenant, thread);
      }) as never;

      await l.turn();
      expect(await l.institutions.standing.able("local", "shelf")).toContain(instId);
    });
  }, 30_000);

  test("paged registry preserves legacy inline ids in order without growing registryThread", async () => {
    await withExpertApp(async () => { throw new Error("unexpected model call"); }, async (app) => {
      const l = loop(app);
      const legacyIds = ["inst-legacy-1", "inst-legacy-2"];
      await l.institutions.write("local", registryThread, { ids: legacyIds }, 0);

      const p1 = await invoke(app, "institution.propose", { title: "New 1", manifest: machine("leg1"), bindings: machineHeld }) as { institutionId: string };
      const p2 = await invoke(app, "institution.propose", { title: "New 2", manifest: machine("leg2"), bindings: machineHeld }) as { institutionId: string };

      const head = (await l.institutions.read<{ ids?: string[]; pages?: number }>("local", registryThread)).record!;
      expect(head.ids).toEqual(legacyIds);
      expect(head.pages).toBe(1);
      expect(await l.institutions.registryIds("local")).toEqual([...legacyIds, p1.institutionId, p2.institutionId]);
      const page0 = (await l.institutions.read<{ ids: string[] }>("local", registryPageThread(0))).record!;
      expect(page0.ids).toEqual([p1.institutionId, p2.institutionId]);
    });
  }, 30_000);

  test("paged registry recovers cleanly from a crash after bumping head.pages before writing the page", async () => {
    await withExpertApp(async () => { throw new Error("unexpected model call"); }, async (app) => {
      const l = loop(app);
      // Simulate crash between writing registryThread { pages: 1 } and writing registry-page:0.
      await l.institutions.write("local", registryThread, { pages: 1 }, 0);
      expect(await l.institutions.registryIds("local")).toEqual([]);
      expect((await l.institutions.read("local", registryPageThread(0))).record).toBeUndefined();

      const p = await invoke(app, "institution.propose", { title: "After Crash", manifest: machine("rec"), bindings: machineHeld }) as { institutionId: string };
      const head = (await l.institutions.read<{ pages?: number }>("local", registryThread)).record!;
      expect(head.pages).toBe(1);
      expect(await l.institutions.registryIds("local")).toEqual([p.institutionId]);
      expect((await l.institutions.read<{ ids: string[] }>("local", registryPageThread(0))).record!.ids).toEqual([p.institutionId]);
    });
  }, 30_000);

  test("paged registry bounds single-write payload across 100 proposals (< 4 KB)", async () => {
    await withExpertApp(async () => { throw new Error("unexpected model call"); }, async (app) => {
      const l = loop(app);
      const service = app.app.runtime.service;
      const origWrite = service.updateSharedState.bind(service);
      let maxBytes = 0;
      let headWrites = 0;
      let pageWrites = 0;
      service.updateSharedState = (caller, input) => {
        if (input.threadId === registryThread) headWrites++;
        if (input.threadId.startsWith("institutions:registry-page:")) pageWrites++;
        if (input.threadId.startsWith("institutions:registry")) {
          maxBytes = Math.max(maxBytes, Buffer.byteLength(JSON.stringify(input.update)));
        }
        return origWrite(caller, input);
      };
      const count = 100;
      const created: string[] = [];
      try {
        for (let i = 0; i < count; i++) {
          const p = await invoke(app, "institution.propose", { title: `Paged ${i}`, manifest: machine(`pg${i}`), bindings: machineHeld }) as { institutionId: string };
          created.push(p.institutionId);
        }
      } finally {
        service.updateSharedState = origWrite;
      }
      expect(await l.institutions.registryIds("local")).toEqual(created);
      expect(pageWrites).toBe(count);
      expect(headWrites).toBe(Math.ceil(count / REGISTRY_PAGE_SIZE));
      expect(maxBytes).toBeLessThan(4096);
    });
  }, 60_000);
});

describe("SCALE-4 O(1) duty shards & SCALE-5 intervention/work split", () => {
  test("countHumanInterventions distinguishes autonomous vs person-decided cases, and classifyCaseWork splits productive vs admin steps", () => {
    const instAuto = {
      manifest: {
        interactions: [
          { id: "work", performed_by: "Worker", kind: "execution", reviews: null },
          { id: "check", performed_by: "Checker", kind: "settlement", reviews: "work" },
        ],
      },
      revisions: [{ bindings: [{ role: "Worker", substrate: "program" }, { role: "Checker", substrate: "program" }] }],
    };
    const caseAuto = {
      revision: 1,
      steps: {
        work: { status: "done", verdict: null, startedAt: "2026-12-30T00:00:00.000Z", endedAt: "2026-12-30T00:00:00.120Z" },
        check: { status: "done", verdict: "holds", startedAt: "2026-12-30T00:00:00.120Z", endedAt: "2026-12-30T00:00:00.150Z" },
      },
    };
    expect(countHumanInterventions(instAuto, caseAuto)).toBe(0);
    expect(classifyCaseWork(instAuto, caseAuto)).toEqual({ productiveSteps: 1, adminSteps: 1, productiveMs: 120, adminStepMs: 30 });

    const instHuman = {
      manifest: {
        interactions: [
          { id: "work", performed_by: "Worker", kind: "execution", reviews: null },
          { id: "approve", performed_by: "Owner", kind: "decision", reviews: "work", requires_person: true },
        ],
      },
      revisions: [{ bindings: [{ role: "Worker", substrate: "program" }, { role: "Owner", substrate: "person" }] }],
    };
    expect(countHumanInterventions(instHuman, {
      revision: 1,
      steps: {
        work: { status: "done", verdict: null },
        approve: { status: "done", verdict: "holds" },
      },
    })).toBe(1);
  });

  test("running a case does not rewrite dutiesThread(shard) once steady entry is cached, and work.ready recovers across doubt/restart while asleep stays 1 read", async () => {
    await withExpertApp(async () => { throw new Error("unexpected model call"); }, async (app) => {
      const l = loop(app);
      const id = await start(app, "Steady Team", machine("st"), machineHeld);
      const m = await give(app, id, { watches: [{ kind: "event", source: "s", type: "t" }] });
      await l.turn(); // prime initial shard write + #steady cache

      const service = app.app.runtime.service;
      const origWrite = service.updateSharedState.bind(service);
      let shardWritesDuringCase = 0;
      service.updateSharedState = (caller, input) => {
        if (input.threadId.startsWith("institutions:duties:")) shardWritesDuringCase++;
        return origWrite(caller, input);
      };
      try {
        await hear(app, "ev-1", { shelf: "A", n: 1 }, { source: "s", type: "t" });
        await l.turn();
        await l.turn();
      } finally {
        service.updateSharedState = origWrite;
      }
      expect(shardWritesDuringCase).toBe(0);

      // Verify work.ready clears after draining and idle asleep evaluate() does exactly 1 read.
      const workRec = (await l.institutions.read<{ ready?: Record<string, string> }>("local", workThread)).record!;
      expect(workRec.ready).toBeUndefined();
      const origRead = service.readSharedState.bind(service);
      let idleReads = 0;
      service.readSharedState = (caller, input) => { idleReads++; return origRead(caller, input); };
      try {
        await l.turn();
      } finally {
        service.readSharedState = origRead;
      }
      expect(idleReads).toBe(1);

      // Verify restart/doubt recovery: enqueue pending event, replace StandingWork instance, confirm drained & settled.
      await hear(app, "ev-2", { shelf: "A", n: 2 }, { source: "s", type: "t" });
      const l2 = loop(app);
      l2.institutions.standing.doubt("local");
      await l2.turn();
      await l2.turn();
      const mAfter = await mandateOf(app, m);
      expect(mAfter.settled).toBe(2);
      const dutiesCount = (await l2.institutions.standing.duties("local")).filter(([mid]) => mid === m).length;
      expect(dutiesCount).toBe(1);

      // Simulate missing dueThread/work.nextDue while dutiesThread(shard) already holds the steady entry;
      // forced reconciliation (dirtyMandates -> entered(..., true)) must repair both aggregate indexes.
      const dueGot = await l2.institutions.read<{ schema: 1; shards: Record<string, string> }>("local", "institutions:due");
      await l2.institutions.write("local", "institutions:due", { schema: 1, shards: {} }, dueGot.version);
      await l2.institutions.standing.index("local", (w) => {
        delete w.nextDue;
        (w.dirtyMandates ??= {})[m] = true;
      });
      // Use a fresh StandingWork instance to model restart reconciliation without hitting l2's RECHECK_MS throttle.
      const l3 = loop(app);
      await l3.turn();
      const repairedDue = (await l3.institutions.read<{ schema: 1; shards: Record<string, string> }>("local", "institutions:due")).record!;
      const repairedWork = (await l3.institutions.read<{ nextDue?: string }>("local", workThread)).record!;
      expect(Object.keys(repairedDue.shards).length).toBeGreaterThanOrEqual(1);
      expect(typeof repairedWork.nextDue).toBe("string");
    });
  }, 30_000);
});
