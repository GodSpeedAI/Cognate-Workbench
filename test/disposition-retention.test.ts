// NERV-2: nothing is lost without a record, at the retention limit, across held deliveries, and when nobody listens.
import { expect, test } from "bun:test";

import { sha256 } from "../src/institutions/manifest.ts";
import { withExpertApp } from "./expert-helpers.ts";
import { give, go, loop, office, officeHeld, quiet, start, type Any } from "./standing-helpers.ts";

const record = (id: string) => `institutions:mandate:${id}`;
const full = Array.from({ length: 500 }, (_, i) => ({ key: `sig-${i}`, why: `w-${i}`, facts: {}, chain: [], since: "2026-12-30T00:00:00Z" }));

test("dispositions past the per-record limit move to pages and every one stays readable", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "Retention", office("retention"), officeHeld);
    const l = loop(app), standing = l.institutions.standing;
    const mandateId = await give(app, id, { title: "Long lived", direction: "d", owner: "Manager" });
    const raw = await l.institutions.read<Any>("local", record(mandateId));
    const old = Array.from({ length: 1_000 }, (_, i) => ({ key: `old-${i}`, why: "w", outcome: "opened", at: "2026-12-01T00:00:00Z" }));
    await l.institutions.write("local", record(mandateId), { ...raw.record!, status: "active", pending: full, dispositions: old }, raw.version);
    await go(app, "mandate.manage", { mandateId, action: "end" });

    const after = (await l.institutions.read<Any>("local", record(mandateId))).record!;
    expect(after.dispositions.length).toBeLessThanOrEqual(1_000);
    const all = await standing.dispositionsOf("local", after as never);
    expect(all.map((d) => d.key)).toEqual([...old.map((d) => d.key), ...full.map((p) => p.key)]);
  });
});

test("an observation nobody listens for is recorded, and a later listener still gets it", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "Unheard", office("unheard"), officeHeld);
    const standing = loop(app).institutions.standing;
    const seen = { source: "dock", type: "arrived", eventId: "e-1", facts: {} };
    expect((await go(app, "mandate.observe", seen) as Any).heardBy).toBe(0);
    const key = sha256({ source: "dock", eventId: "e-1" }).slice(7, 47);
    expect(await standing.signalRecord("local", key)).toMatchObject({ source: "dock", type: "arrived", heardBy: 0 });
    await give(app, id, { title: "Dock", direction: "d", owner: "Manager", watches: [{ kind: "event", source: "dock", type: "arrived" }] });
    expect((await go(app, "mandate.observe", seen) as Any).heardBy).toBe(1);
  });
});

test("a delivery held by a full mandate keeps what was said of the others, through a repeat and the retry", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "Held", office("held"), officeHeld);
    const l = loop(app), standing = l.institutions.standing;
    const watches = [{ kind: "event", source: `institution:${id}`, type: "check.failed" }];
    const other = await start(app, "Held two", office("held-two"), officeHeld);
    const idle = await give(app, other, { title: "Other one", direction: "d", owner: "Manager", watches: [{ ...watches[0]!, when: "shelf = Z" }] });
    const busy = await give(app, id, { title: "Full one", direction: "d", owner: "Manager", watches }, true);
    const raw = await l.institutions.read<Any>("local", record(busy));
    await l.institutions.write("local", record(busy), { ...raw.record!, pending: full }, raw.version);

    const team = (await l.institutions.institution("local", id)).record;
    const report = () => standing.sense("local", team, "check.failed", { check: "c-1" }, {});
    const key = sha256({ sensed: "check.failed", what: { check: "c-1" } }).slice(7, 47);
    await report();
    await report();
    // Still waiting for a place, and what was said of the one it did not match is kept with it.
    expect((await standing.work("local")).signals[key]!.dispositions).toEqual([expect.objectContaining({ mandateId: idle, outcome: "skipped_no_match" })]);
    const now = await l.institutions.read<Any>("local", record(busy));
    await l.institutions.write("local", record(busy), { ...now.record!, pending: [] }, now.version);
    await report();

    const kept = (await standing.signalRecord("local", key))!;
    expect(kept.heardBy).toBe(1);
    expect(kept.dispositions).toEqual(expect.arrayContaining([
      expect.objectContaining({ mandateId: idle, outcome: "skipped_no_match" }),
      expect.objectContaining({ mandateId: busy, outcome: "queued" }),
    ]));
  });
});
