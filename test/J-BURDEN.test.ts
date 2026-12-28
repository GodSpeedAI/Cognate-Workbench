// Integration tests for #329 (BUR-1 & BUR-2):
// Real Workbench server + real storage tracing Workbench's 10-kind review() -> excessive-approvals proposal
// -> unauthorized human approval refusal on both answer paths -> authorized decider approval -> measured before/after burden drop.
import { expect, test } from "bun:test";
import { createClient } from "@godspeedai/cognate-client";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { burden } from "../src/institutions/burden.ts";
import { withExpertApp } from "./expert-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { answer, decide, go, items, loop, quiet, start, type Any } from "./standing-helpers.ts";

test("J-BURDEN: BUR-1 & BUR-2 Workbench review finds excessive-approvals, rejects unauthorized approval on both paths, applies authorized approval, and lowers measured burden", async () => {
  await withExpertApp(quiet, async (app) => {
    const m = {
      ...manifest([
        step("look", "Clerk"),
        step("check_extra", "Manager", { kind: "decision", after: ["look"], requires_person: false }),
        step("settle", "Manager", { kind: "settlement", after: ["check_extra"], requires_person: true }),
      ], { policies: [{ name: "Keep full", modality: "Obligation" }] }),
      roles: [{ name: "Clerk" }, { name: "Manager" }, { name: "Helper" }],
      namespace: "jburden",
      world_ref: "world:jburden@sha256:1",
    };
    const inst = await start(app, "Press", m, [
      holds("Clerk", "program", "facts.present", "shelf"),
      holds("Manager", "person", "Mara", "", "operator"),
      holds("Helper", "person", "Hal", "", "hal"),
    ]);
    const l = loop(app);

    const runOne = async (shelf: string) => {
      const { caseId } = await go(app, "institution.open_case", { institutionId: inst, facts: { shelf, stock: 1 }, text: `Shelf ${shelf}` });
      const read = async () => (await go(app, "institution.read", { institutionId: inst })).cases.find((c: Any) => c.caseId === caseId);
      if ((await read()).steps.find((s: Any) => s.interaction === "check_extra").status === "waiting") {
        await decide(app, { institutionId: inst, caseId, interaction: "check_extra", decision: "done", note: "ok" });
      }
      if ((await read()).steps.find((s: Any) => s.interaction === "settle").status === "waiting") {
        await decide(app, { institutionId: inst, caseId, interaction: "settle", decision: "done", note: "settled" });
      }
    };

    // Run 10 cases before simplification: every case asks twice (check_extra + settle).
    for (let i = 1; i <= 10; i++) await runOne(`B${i}`);
    const beforeInst = (await l.institutions.institution("local", inst)).record;
    const before = await burden(l.institutions, "local", beforeInst);
    expect(before).toMatchObject({ cases: 10, asks: 2, steps: 3 });

    // Trigger Workbench's real burden review() -> produces 1 excessive-approvals proposal.
    const found = await l.institutions.exclusive(() => l.institutions.standing.review("local", inst));
    const hit = found.find((f) => f.finding === "excessive-approvals");
    expect(hit).toBeDefined();
    const change = (await go(app, "change.list", {})).changes.find((c: Any) => c.id === hit!.changeId);
    expect(change).toMatchObject({ status: "waiting", kind: "routine.change" });

    // Unauthorized human ("hal") is rejected on BOTH change.answer AND institution.answer, and institution revision stays 1.
    const halCtx = { actor: { id: "hal", kind: "user" as const }, tenant: "local" } as never;
    const [item] = (await items(app)).filter((i) => i.id === `change:${change.id}`);
    await expect(l.institutions.command("change.answer", { changeId: change.id, choice: "approve", expectedDigest: change.digest }, halCtx)).rejects.toThrow("not authorized");
    await expect(l.institutions.command("institution.answer", { item: item!.id, choice: "approve", expectedDigest: item!.digest }, halCtx)).rejects.toThrow("not authorized");
    // Over HTTP as another user ("hal"), policy gate also denies it.
    const halCaller = { actor: { id: "hal", kind: "user" as const }, tenant: "local" };
    const halClient = createClient({ service: createRemoteRuntimeService(connectTransport(app.app.url), () => devToken(halCaller)), caller: halCaller });
    try {
      await expect(halClient.invoke("change.answer", { changeId: change.id, choice: "approve", expectedDigest: change.digest } as never)).rejects.toThrow("denied");
    } finally {
      await halClient.close();
    }
    expect((await go(app, "institution.read", { institutionId: inst })).institution.revision).toBe(1);

    // Even the authenticated local operator is rejected over HTTP when a role is held by a DIFFERENT person ("Dana", actorId "dana").
    const otherInst = await start(app, "DanaPress", { ...m, namespace: "danapress", world_ref: "world:danapress@sha256:1" }, [
      holds("Clerk", "program", "facts.present", "shelf"),
      holds("Manager", "person", "Dana", "", "dana"),
      holds("Helper", "person", "Hal", "", "hal"),
    ]);
    const otherCases: string[] = [];
    for (const s of ["D1", "D2", "D3"]) {
      otherCases.push((await go(app, "institution.open_case", { institutionId: otherInst, facts: { shelf: s, stock: 1, dirt: "yes" }, text: s })).caseId);
    }
    const otherRec = (await l.institutions.institution("local", otherInst)).record;
    const danaChange = await l.institutions.exclusive(() => l.institutions.standing.changes.propose("local", "bur2-dana-http", {
      kind: "routine.change", target: otherInst, reason: "Drop extra approval", shows: "dirt = yes", evidence: otherCases, terms: { without: ["check_extra"], always: [] },
    }, { record: otherRec, step: "look", holder: "Clerk" }));
    const danaItem = (await items(app)).find((i) => i.id === `change:${danaChange.id}`)!;
    await expect(go(app, "change.answer", { changeId: danaChange.id, choice: "approve", expectedDigest: danaChange.digest })).rejects.toThrow("not authorized");
    await expect(answer(app, danaItem, "approve")).rejects.toThrow("not authorized");
    expect((await go(app, "institution.read", { institutionId: otherInst })).institution.revision).toBe(1);

    // Authorized decider ("operator" linked to Manager/Mara) approves -> proposal applies and records before burden.
    await answer(app, item!, "approve", "Remove redundant approval");
    const applied = (await go(app, "change.list", {})).changes.find((c: Any) => c.id === change.id);
    expect(applied.status).toBe("applied");
    expect(applied.burden.before.asks).toBe(2);

    // Run 5 cases after simplification -> asks drops from 2 to 1, steps drops from 3 to 2!
    const afterSince = new Date(Date.now() + 5).toISOString();
    await Bun.sleep(15);
    for (let i = 1; i <= 5; i++) await runOne(`A${i}`);
    const afterInst = (await l.institutions.institution("local", inst)).record;
    const after = await burden(l.institutions, "local", afterInst, afterSince);
    expect(after).toMatchObject({ cases: 5, asks: 1, steps: 2 });
    expect(after.asks).toBeLessThan(before.asks);
  });
}, 90_000);
