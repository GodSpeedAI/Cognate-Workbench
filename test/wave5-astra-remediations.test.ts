// Regression tests for Wave 5A gpt-6.3-astra findings:
// TWIN-3, MAND-5, MAND-7, FED-4, FED-13, and EVID-3.
import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModelResponse } from "@godspeedai/cognate-capabilities";
import { auditEnvelope } from "../src/trajectory/export.ts";
import { acceptedBy } from "../src/trajectory/candidates.ts";
import { readTrajectory } from "../src/trajectory/read.ts";
import { handmade, host } from "./cell-helpers.ts";
import { collaborationResponder, configureDefaultRoutes, invoke, route, waitForState, withExpertApp, type FakeResponder } from "./expert-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { go, items, loop, machine, machineHeld, quiet, start, terms, type Any } from "./standing-helpers.ts";

const VALID_STANDINGS = new Set(["declared", "observed", "inferred", "hypothetical"]);

const shop = (namespace: string) => ({
  ...machine(namespace),
  policies: [{ name: "Keep it clean" }, { name: "Keep costs low" }],
});

describe("Wave 5A remediations", () => {
  test("TWIN-3: every AttentionItem (including stopped-case and resource items) carries a valid standing", async () => {
    await withExpertApp(quiet, async (app) => {
      const id = await start(app, "Store", {
        ...manifest([
          step("look", "Clerk"),
          step("settle", "Manager", { kind: "settlement", after: ["look"], requires_person: true }),
        ]),
        namespace: "twin3",
        policies: [{ name: "Keep it clean" }],
      }, [holds("Clerk", "program", "facts.compare", "stock > 10"), holds("Manager", "person", "Mara", "", "operator")]);

      // Trigger a stopped case (facts.compare fails because stock=1 <= 10)
      await go(app, "institution.open_case", { institutionId: id, facts: { shelf: "A", stock: 1 }, text: "Check shelf A" });
      await loop(app).turn();

      // Trigger a resource attention item (missing capacity for crane)
      const m = await go(app, "mandate.propose", terms(app, {
        institutionId: id,
        title: "Crane job",
        serves: { kind: "policy", name: "Keep it clean" },
        watches: [{ kind: "event", source: "shop", type: "lift", when: null }],
        claims: [{ resource: "crane", amount: 1 }],
      }));
      await go(app, "mandate.activate", { mandateId: m.mandateId, expectedDigest: m.digest });
      await go(app, "mandate.observe", { source: "shop", type: "lift", eventId: "ev-crane-1", facts: { shelf: "A", stock: 20 } });
      await loop(app).turn();

      const attention = await items(app);
      expect(attention.some((x) => x.kind === "stopped")).toBe(true);
      expect(attention.some((x) => x.kind === "resource")).toBe(true);
      for (const item of attention) {
        expect(VALID_STANDINGS.has(item.standing)).toBe(true);
      }

      // Answering an inferred conflict must persist status="acknowledged" (never "settled") and preserve standing="inferred".
      const conflicts = loop(app).institutions.standing.conflicts;
      const party = { kind: "duty" as const, id: m.mandateId, title: "Crane job", institution: id };
      const inferred = await conflicts.raise("local", { class: "unintended-change", between: [party], subject: "crane", because: "Suspected clash", evidence: [] }, { standing: "inferred", certainty: 0.5 });
      await conflicts.answer("local", inferred!.id, "both", "operator");
      const persisted = (await loop(app).institutions.read<Any>("local", `institutions:conflict:${inferred!.id}`)).record;
      expect(persisted?.standing).toBe("inferred");
      expect(persisted?.status).toBe("acknowledged");
      expect(persisted?.status).not.toBe("settled");
    });
  });

  test("MAND-5: decision digest binds complete displayed proposal text (reason, shows, because)", async () => {
    await withExpertApp(quiet, async (app) => {
      const id = await start(app, "Store", shop("mand5"), machineHeld);
      const l = loop(app);
      const found: string[] = [];
      for (const shelf of ["A", "B", "C"]) {
        const c = await go(app, "institution.open_case", { institutionId: id, facts: { shelf, dirt: "yes", stock: 1 }, text: `Dirt ${shelf}` });
        found.push(c.caseId);
        await go(app, "institution.advance", { institutionId: id, caseId: c.caseId });
      }
      const { record: inst } = await l.institutions.institution("local", id);
      const c0 = (await l.institutions.caseOf("local", inst, found[0]!)).record;
      const prop = {
        kind: "duty.new",
        reason: "Recurring dirt on three shelves",
        shows: "dirt = yes",
        evidence: found,
        terms: {
          title: "Dirt sweep",
          serves: { kind: "policy", name: "Keep it clean" },
          watches: [{ kind: "event", source: "shop", type: "dirty", when: "dirt = yes" }],
          doneWhen: ["Shelf is clean"],
        },
      };
      const ch = await l.institutions.standing.changes.propose("local", "change-mand5-test", prop, { record: inst, c: c0, step: "look", holder: "Clerk" });
      expect(ch.status).toBe("waiting");

      // Mutating displayed reason on persisted record must invalidate the prior digest on answer.
      await l.institutions.standing.change("local", `institutions:change:${ch.id}`, () => ch, (draft: Any) => {
        draft.reason = "TAMPERED REASON TEXT";
      });
      await expect(go(app, "change.answer", { changeId: ch.id, choice: "approve", expectedDigest: ch.digest })).rejects.toThrow(/changed/i);

      // Reset reason and mutate shows — digest must also reject.
      await l.institutions.standing.change("local", `institutions:change:${ch.id}`, () => ch, (draft: Any) => {
        draft.reason = ch.reason;
        draft.shows = "stock = 1";
      });
      await expect(go(app, "change.answer", { changeId: ch.id, choice: "approve", expectedDigest: ch.digest })).rejects.toThrow(/changed/i);
    });
  });

  test("MAND-7: refuses case_tokens>0 contradicting watch, incidental substrings, <3 distinct cases, and >50 citations", async () => {
    await withExpertApp(quiet, async (app) => {
      const id = await start(app, "Store", shop("mand7"), machineHeld);
      const l = loop(app);
      const cleanCases: string[] = [];
      for (const shelf of ["A", "B", "C"]) {
        const c = await go(app, "institution.open_case", { institutionId: id, facts: { shelf, dirt: "no", art: "yes", stock: 1 }, text: `Clean ${shelf}` });
        cleanCases.push(c.caseId);
        await go(app, "institution.advance", { institutionId: id, caseId: c.caseId });
        // Give each case positive tokens so case_tokens > 0 holds while dirt = no contradicts watch dirt = yes.
        await l.institutions.standing.change("local", `institutions:case:${c.caseId}`, () => ({}), (draft: Any) => {
          draft.earlierTokens = 50;
        });
      }
      const { record: inst } = await l.institutions.institution("local", id);
      const c0 = (await l.institutions.caseOf("local", inst, cleanCases[0]!)).record;
      const propose = (cid: string, raw: Any) => l.institutions.standing.changes.propose("local", cid, raw, { record: inst, c: c0, step: "look", holder: "Clerk" });

      // 1. case_tokens > 0 must NOT bypass watch contradiction or unrelated concern check.
      const r1 = await propose("change-m7-tokens", {
        kind: "duty.new",
        reason: "Recurring dirt on shelves",
        shows: "case_tokens > 0",
        evidence: cleanCases,
        terms: { title: "Dirt watch", serves: { kind: "policy", name: "Keep it clean" }, watches: [{ kind: "event", source: "shop", type: "dirty", when: "dirt = yes" }], doneWhen: ["Clean"] },
      });
      expect(r1.status).toBe("refused");

      // 2. Incidental substring ("art" inside "start") must NOT match word-boundary concern check.
      const r2 = await propose("change-m7-substr", {
        kind: "duty.new",
        reason: "Start checking shelves immediately",
        shows: "art = yes",
        evidence: cleanCases,
        terms: { title: "Start clean", serves: { kind: "policy", name: "Keep it clean" }, watches: [{ kind: "event", source: "shop", type: "dirty", when: null }], doneWhen: ["Clean"] },
      });
      expect(r2.status).toBe("refused");
      expect(r2.because).toMatch(/does not support/i);

      // 3. Fewer than 3 distinct occurrences refused.
      const r3 = await propose("change-m7-few", {
        kind: "duty.new",
        reason: "Recurring art",
        shows: "art = yes",
        evidence: cleanCases.slice(0, 2),
        terms: { title: "Art check", serves: { kind: "policy", name: "Keep it clean" }, watches: [{ kind: "event", source: "shop", type: "art", when: null }], doneWhen: ["Checked"] },
      });
      expect(r3.status).toBe("refused");
      expect(r3.because).toMatch(/takes 3/i);

      // 4. Oversized (>50) citation list refused.
      const r4 = await propose("change-m7-51", {
        kind: "duty.new",
        reason: "Recurring art",
        shows: "art = yes",
        evidence: Array.from({ length: 51 }, (_, i) => `case-fake-${i}`),
        terms: { title: "Art check", serves: { kind: "policy", name: "Keep it clean" }, watches: [{ kind: "event", source: "shop", type: "art", when: null }], doneWhen: ["Checked"] },
      });
      expect(r4.status).toBe("refused");
      expect(r4.because).toMatch(/50/);
    });
  });

  test("FED-4: non-empty upstream originClaims omits ungranted local resources from delegated scope while preserving local reservation", async () => {
    await host(async ({ plant, supplier, invite }) => {
      await go(plant, "resource.set", { resource: "gpu", amount: 4, why: "Four GPUs, so that only the DB runs out" });
      await go(plant, "resource.set", { resource: "db", amount: 1, why: "One DB" });
      const inv = await invite({
        limits: { open: 4, perDay: 10 },
        uses: [{ resource: "gpu", amount: 2 }, { resource: "db", amount: 1 }],
      });
      const peer = await handmade("fed4-peer").join(inv.code);
      expect(peer.joined.ok).toBe(true);

      // Disjoint/omitted resource: upstream grants only gpu:1, so explicitly requesting db:1 or gpu:2 MUST be refused.
      const askDb = await peer.ask("fed4-db", { originClaims: [{ resource: "gpu", amount: 1 }], claims: [{ resource: "db", amount: 1 }] });
      expect(askDb.ok).toBe(false);
      expect(String(askDb.refused)).toMatch(/db/i);

      const askGpu2 = await peer.ask("fed4-gpu2", { originClaims: [{ resource: "gpu", amount: 1 }], claims: [{ resource: "gpu", amount: 2 }] });
      expect(askGpu2.ok).toBe(false);
      expect(String(askGpu2.refused)).toMatch(/gpu/i);

      // Allowed request with originClaims: [gpu:1] succeeds, reserves local db:1 AND gpu:2, but delegates ONLY gpu:1 in origin.claims!
      const ok = await peer.ask("fed4-ok", { originClaims: [{ resource: "gpu", amount: 1 }] });
      expect(ok.ok).toBe(true);
      const cases = (await go(plant, "institution.read", { institutionId: supplier })).cases as Any[];
      expect(cases).toHaveLength(1);
      const stored = (await loop(plant).institutions.read<Any>("local", `institutions:case:${cases[0]!.caseId}`)).record;
      expect(stored?.origin?.claims).toEqual([{ resource: "gpu", amount: 1 }]);
      // What it takes up here is what this cell's own permission says, and not the smaller amount the asking cell wrote.
      expect(stored?.claims).toEqual([{ resource: "gpu", amount: 2 }, { resource: "db", amount: 1 }]);

      // Because local db:1 reservation (capacity 1) was preserved, a second concurrent ask MUST fail on db.
      const second = await peer.ask("fed4-second", { originClaims: [{ resource: "gpu", amount: 1 }] });
      expect(second.ok).toBe(false);
      expect(String(second.refused)).toMatch(/db/i);
    });
  });

  test("FED-4 disjoint: non-empty originClaims with no overlap stores explicit empty delegated origin.claims", async () => {
    await host(async ({ plant, supplier, invite }) => {
      await go(plant, "resource.set", { resource: "db", amount: 1, why: "One DB" });
      const inv = await invite({
        limits: { open: 4, perDay: 10 },
        uses: [{ resource: "db", amount: 1 }],
      });
      const peer = await handmade("fed4-disjoint").join(inv.code);
      expect(peer.joined.ok).toBe(true);

      const ok = await peer.ask("fed4-disjoint-ok", { originClaims: [{ resource: "gpu", amount: 1 }] });
      expect(ok.ok).toBe(true);
      const cases = (await go(plant, "institution.read", { institutionId: supplier })).cases as Any[];
      const stored = (await loop(plant).institutions.read<Any>("local", `institutions:case:${cases[0]!.caseId}`)).record;
      expect(stored?.origin?.claims).toEqual([]);
      expect(stored?.claims).toEqual([{ resource: "db", amount: 1 }]);
    });
  });

  test("FED-13: expired or withdrawn credentials are refused before missing-case responses and ended handling", async () => {
    await host(async ({ plant, supplier, invite }) => {
      const inv = await invite({ limits: { open: 4, perDay: 10 }, expiresAt: new Date(Date.now() + 60_000).toISOString() });
      const peer = await handmade("fed13-peer").join(inv.code);
      expect(peer.joined.ok).toBe(true);

      const created = await peer.ask("fed13-live-case", {});
      expect(created.ok).toBe(true);

      // 1. Force expiry on the guest permission -> missing-case inquiry with `had` MUST be refused (not return ok:true closed).
      const setGuestExpiry = async (expiresAt: string) => {
        const { institutions } = loop(plant);
        const got = await institutions.read<Any>("local", "institutions:cells");
        got.record!.guests[inv.id].expiresAt = expiresAt;
        await institutions.write("local", "institutions:cells", got.record, got.version);
      };
      await setGuestExpiry(new Date(Date.now() - 5_000).toISOString());
      const missingWhenExpired = await peer.ask("fed13-never-existed", { had: "case-old-id" });
      expect(missingWhenExpired.ok).toBe(false);
      expect(String(missingWhenExpired.refused)).toMatch(/run out/i);

      // 2. Signed `ended` from expired guest MUST be refused and MUST NOT close the case.
      const endedExpired = await peer.ended("fed13-live-case", "expired attempt");
      expect(endedExpired.ok).toBe(false);
      expect(String(endedExpired.refused)).toMatch(/run out/i);
      expect(((await go(plant, "institution.read", { institutionId: supplier })).cases as Any[])[0]!.closed).toBeFalsy();

      // 3. Renew expiry but withdraw permission -> signed `ended` MUST still be refused and MUST NOT append to guests[inv.id].dropped.
      await setGuestExpiry(new Date(Date.now() + 60_000).toISOString());
      await go(plant, "cell.withdraw", { id: inv.id });
      const droppedBefore = (await loop(plant).institutions.read<Any>("local", "institutions:cells")).record?.guests?.[inv.id]?.dropped ?? [];
      const endedWithdrawn = await peer.ended("fed13-live-case", "withdrawn attempt");
      expect(endedWithdrawn.ok).toBe(false);
      expect(String(endedWithdrawn.refused)).toMatch(/withdrawn/i);
      const droppedAfter = (await loop(plant).institutions.read<Any>("local", "institutions:cells")).record?.guests?.[inv.id]?.dropped ?? [];
      expect(droppedAfter).toEqual(droppedBefore);
      const caseAfter = ((await go(plant, "institution.read", { institutionId: supplier })).cases as Any[])[0]!;
      expect(JSON.stringify(caseAfter)).not.toContain("withdrawn attempt");
    });
  });

  test("EVID-3: human acceptance of an assignment emits decision:acceptance:*, never kind:settlement, and export omits settlement_status:settled", async () => {
    const completion = (model: string, content: string): ModelResponse => ({
      message: { role: "assistant", content }, toolCalls: [], finishReason: "stop", model,
    });
    const responder: FakeResponder = async (r, request) => {
      const tools = new Set((request.tools ?? []).map((t) => t.name));
      const toolMessages = request.messages.filter((m) => m.role === "tool");
      if (r.model === "pm-model" && tools.has("team_delegate")) {
        if (toolMessages.length === 0) return {
          message: { role: "assistant", content: "" },
          toolCalls: [{ id: "delegate-builder", name: "team_delegate", arguments: { expertId: "builder", purpose: "Read and update proof.txt from old to new", acceptance: ["Changed file is observable"] } }],
          finishReason: "tool_calls", model: r.model,
        };
        if (toolMessages.length === 1) return {
          message: { role: "assistant", content: "" },
          toolCalls: [{ id: "delegate-verifier", name: "team_delegate", arguments: { expertId: "verifier", purpose: "Independently read proof.txt and report its contents", acceptance: ["Provide observed file contents"] } }],
          finishReason: "tool_calls", model: r.model,
        };
        return completion(r.model, "Builder's edit and Verifier's independent read reconcile.");
      }
      if (r.model === "builder-model" && tools.has("read") && tools.has("edit")) {
        if (toolMessages.length === 0) return { message: { role: "assistant", content: "" }, toolCalls: [{ id: "b-read", name: "read", arguments: { file_path: "proof.txt" } }], finishReason: "tool_calls", model: r.model };
        if (toolMessages.length === 1) return { message: { role: "assistant", content: "" }, toolCalls: [{ id: "b-edit", name: "edit", arguments: { file_path: "proof.txt", old_string: "old", new_string: "new" } }], finishReason: "tool_calls", model: r.model };
        return completion(r.model, "Updated proof.txt.");
      }
      if (r.model === "verifier-model" && tools.has("read")) {
        if (toolMessages.length === 0) return { message: { role: "assistant", content: "" }, toolCalls: [{ id: "v-read", name: "read", arguments: { file_path: "proof.txt" } }], finishReason: "tool_calls", model: r.model };
        return completion(r.model, `Independent read receipt: ${String(toolMessages.at(-1)?.content ?? "")}`);
      }
      return collaborationResponder(r, request);
    };
    await withExpertApp(responder, async (testApp) => {
      await configureDefaultRoutes(testApp);
      const current = await testApp.state();
      await testApp.client.invoke("expert.save", {
        expertId: "verifier",
        name: current.experts.verifier!.name,
        specialization: current.experts.verifier!.definition.specialization,
        instructions: current.experts.verifier!.definition.instructions,
        tools: current.experts.verifier!.definition.tools,
        route: route("verifier-model"),
      } as never);
      await writeFile(join(testApp.home, "workspace", "proof.txt"), "old", "utf8");
      const result = await invoke(testApp, "team.converse", {
        teamId: "cognate-team",
        workspaceId: testApp.workspaceId,
        mode: "workspace-write",
        message: "Update proof.txt from old to new, then have the Verifier independently read it.",
        requestId: "wave5-evid3-acceptance",
      }) as { assignmentId: string };
      const state = await waitForState(testApp, (candidate) => !!candidate.assignments[result.assignmentId]?.handoff, "handoff");
      const parent = state.assignments[result.assignmentId]!;
      const children = Object.values(state.assignments).filter((a) => a.parentId === parent.id);
      const verifier = children.find((a) => a.expertId === "verifier")!;
      await invoke(testApp, "team.review", {
        assignmentId: parent.id,
        verdict: "accept",
        rationale: "Independent file read confirms the change",
        evidence: [verifier.id],
        requestId: "wave5-evid3-review",
      });
      await invoke(testApp, "team.settle", {
        assignmentId: parent.id,
        decision: "accepted",
        rationale: "Accepted by person",
        requestId: "wave5-evid3-settle",
      });
      await waitForState(
        testApp,
        (candidate) => candidate.assignments[parent.id]?.humanDecision?.decision === "accepted",
        "accepted settlement projection",
      );

      const traj = await readTrajectory(testApp.app.runtime.service, { actor: { id: "operator", kind: "user" }, tenant: "local" }, `assignment:${parent.id}`);
      expect(traj.things.some((x) => x.kind === "settlement")).toBe(false);
      expect(traj.things.some((x) => x.kind === "decision" && x.id === `decision:acceptance:${parent.id}` && x.title === "Accepted" && x.state === "done")).toBe(true);
      expect(acceptedBy(traj)).toBe("person");

      const exported = auditEnvelope(traj, { by: "person:operator", at: "2026-12-31T00:00:00.000Z", texts: false });
      const settlements = (exported.settlements ?? []) as Record<string, unknown>[];
      expect(settlements).toEqual([]);

      // chainOf must still resolve decision:acceptance:* for evidence fingerprint integrity.
      const { chainOf } = await import("../src/trajectory/chain.ts");
      const chBefore = chainOf(traj, [], "2026-12-31T00:00:00.000Z");
      const evBefore = chBefore.links.find((l) => l.part === "evidence")!;
      expect(evBefore.refs.some((r) => r.ref === `decision:acceptance:${parent.id}`)).toBe(true);
    });
  });
});
