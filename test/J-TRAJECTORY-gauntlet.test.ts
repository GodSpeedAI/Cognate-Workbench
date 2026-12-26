// Gauntlet runs are trajectories too. The fixture is a real export of `gauntlet export --run`, with local paths taken out.
import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { around, asOf, outcomes, totals } from "@godspeedai/cognate-ui-astryx/trajectory";
import { gauntletState, gauntletTrajectory, parseGauntlet } from "../src/trajectory/gauntlet.ts";
import { gauntletSource } from "../src/trajectory/gauntletSource.ts";
import { acceptedBy, candidatesOf, capabilityOf, standingOf, wasChecked } from "../src/trajectory/candidates.ts";
import { reduceWorkbench } from "../src/workbench/reducer.ts";

const text = await readFile(new URL("./fixtures/gauntlet/calculator.jsonl", import.meta.url), "utf8"), RUN = "XHK2W8NSEQ9X8BYVEBET7915C5";
const place = async () => ({ id: "w1", root: await mkdtemp(join(tmpdir(), "gauntlet-place-")) });

describe("a Gauntlet run as a trajectory", () => {
  const x = parseGauntlet(text), t = gauntletTrajectory(`gauntlet:w1:${RUN}`, x, "w1");
  test("shows every round, check and settlement the run recorded, and no more", () => {
    const kinds = (k: string) => t.things.filter((y) => y.kind === k).length;
    expect({ rounds: kinds("run") - 1, requirements: kinds("requirement"), checks: kinds("check"), settled: kinds("settlement"), evidence: kinds("evidence"), decisions: kinds("decision") })
      .toEqual({ rounds: 6, requirements: 3, checks: 2, settled: 2, evidence: 4, decisions: 4 });
    expect(t.terms.objective).toContain("calculator.html");
  });
  test("a run handed to a person is not shown as done", () => { expect(t.state).toBe("blocked"); expect(gauntletState(x)).toBe("blocked"); });
  test("what it used adds up to the Gauntlet's own ledger", () => { const sum = totals(t); expect(sum.tokens).toBe(361_871); expect(sum.costUsd).toBeCloseTo(1.828991, 6); });
  test("two requirements hold and the third stays open", () => {
    const got = outcomes(t);
    expect(got).toHaveLength(3);
    const open = t.things.find((y) => y.note === "AK-9013")!;
    expect(t.links.some((l) => l.to === open.id && (l.kind === "supports" || l.kind === "settled"))).toBe(false);
  });
  test("guesses are marked as guesses", () => {
    for (const l of t.links.filter((y) => y.kind === "returned")) { expect(l.basis).toBe("inferred"); expect(l.why).toBeTruthy(); }
  });
  test("every link joins two things that are there, and a check leads to its evidence", () => {
    const ids = new Set(t.things.map((y) => y.id));
    for (const l of t.links) expect(ids.has(l.from) && ids.has(l.to)).toBe(true);
    const check = t.things.find((y) => y.kind === "check")!;
    expect(t.links.some((l) => l.from === check.id && l.kind === "cites")).toBe(true);
    expect(around(t, check.id)).toBeTruthy();
  });
  test("an earlier moment holds only what was recorded by then", () => { const early = asOf(t, 1789437700_000); expect(early.things.some((y) => y.kind === "settlement")).toBe(false); expect(early.things.length).toBeLessThan(t.things.length); });
});

describe("what a Gauntlet run could leave behind", () => {
  const whole = parseGauntlet(text), t = gauntletTrajectory("gauntlet:w1:x", whole);
  test("settling two of three requirements is not acceptance, and no way of working is offered", () => {
    expect(acceptedBy(t)).toBeUndefined();
    const { offered, not } = candidatesOf(t);
    expect(offered.map((c) => c.kind)).not.toContain("skill");
    expect(not.find((n) => n.kind === "skill")!.why).toContain("did not come to a good end");
    expect(standingOf([{ checked: wasChecked(t) }]).words).toBe("Taken from work nobody has accepted yet.");
  });
  test("a run that settled everything says the Gauntlet did, not a person", () => {
    const done = gauntletTrajectory("gauntlet:w1:x", parseGauntlet(text.replace('"state":"escalated"', '"state":"settled"')));
    expect(acceptedBy(done)).toBe("gauntlet");
    // Accepting one part of it is not accepting the whole.
    const by = (to: string) => acceptedBy({ ...t, terms: { ...t.terms, mode: "workspace-write" }, id: "task:x", actors: [{ id: "person:p", name: "P", kind: "person" }], things: [{ id: "settlement:b", kind: "settlement", title: "Accepted", state: "done", actor: "person:p" }], links: [{ id: "l", from: "settlement:b", to, kind: "settled", basis: "observed" }] } as never);
    expect(by("assignment:b")).toBeUndefined(); expect(by("task:x")).toBe("person");
    expect(standingOf([{ accepted: "gauntlet", checked: true }]).words).toContain("the Gauntlet settled every requirement");
  });
  test("a kept way of working starts as a specification that nothing can invoke", () => {
    const { def, binding } = capabilityOf({ id: "a/skill", title: "How to: Add a total!", why: "2 steps." }, "session:1");
    expect(def.id).toMatch(/^capability\.learned\.add-a-total-[a-z0-9]+$/);
    expect(def.authority).toEqual(["advise"]);
    expect(binding.setup).toEqual({ trajectory: "session:1", candidate: "a/skill" });
  });
});

describe("a partial export", () => {
  test("bad lines cost only themselves, and are counted", () => {
    const x = parseGauntlet(`${text}{"record":\nnot json\n`);
    expect(x.bad).toBe(2);
    expect(gauntletTrajectory("gauntlet:w1:x", x).gaps.some((g) => g.words.startsWith("2 lines"))).toBe(true);
  });
  test("a run cut short says so and is not given an ending", () => {
    const t = gauntletTrajectory("gauntlet:w1:x", parseGauntlet(text.split("\n").filter((l) => !l.includes("run_terminal")).join("\n")));
    expect(t.state).toBe("unknown");
    expect(t.gaps.some((g) => g.words.includes("does not say how this run ended"))).toBe(true);
  });
  test("a check without its evidence says that is missing", () => {
    const t = gauntletTrajectory("gauntlet:w1:x", parseGauntlet(text.split("\n").filter((l) => !l.includes("evidence_produced")).join("\n")));
    expect(t.gaps.filter((g) => g.words.includes("looked at")).length).toBe(2);
  });
  test("an empty file is no run", () => { expect(parseGauntlet("").rows).toHaveLength(0); });
});

describe("where runs are found", () => {
  test("in the state folder and among the exports, each once", async () => {
    const p = await place();
    await mkdir(join(p.root, "state/runs", RUN), { recursive: true });
    await mkdir(join(p.root, "state/runs/not-a-run"), { recursive: true });
    await writeFile(join(p.root, "GAUNTLET.md"), "---\nstate:\n  backend: postgres\n  dir: state\n---\n");
    await mkdir(join(p.root, ".gauntlet/exports"), { recursive: true });
    await writeFile(join(p.root, ".gauntlet/exports/run.jsonl"), text);
    const source = gauntletSource({ binary: "/nonexistent", env: {} });
    expect((await source.find([p])).map((f) => f.runId)).toEqual([RUN]);
    expect((await source.read(p, RUN, true))?.intent).toContain("calculator");
  });
  test("a link out of the workspace is not followed", async () => {
    const p = await place(), other = await place();
    await writeFile(join(other.root, "run.jsonl"), text);
    await mkdir(join(p.root, ".gauntlet"), { recursive: true });
    await symlink(other.root, join(p.root, ".gauntlet/exports"));
    expect(await gauntletSource({ binary: "/nonexistent", env: {} }).find([p])).toHaveLength(0);
  });
  test("the Gauntlet is asked with its own settings only, and never for a made-up name", async () => {
    const p = await place(), binary = join(p.root, "fake");
    await writeFile(join(p.root, "out.jsonl"), text);
    await writeFile(binary, `#!/bin/sh\n[ -z "$OPENROUTER_API_KEY" ] || exit 3\n[ "$*" = "export --run ${RUN}" ] || exit 4\ncat out.jsonl\n`);
    await chmod(binary, 0o755);
    const source = gauntletSource({ binary, env: { PATH: process.env.PATH, OPENROUTER_API_KEY: "secret" } });
    expect((await source.read(p, RUN))?.runId).toBe(RUN);
    expect(source.read(p, "--out=/etc/x")).rejects.toThrow("not the name");
  });
});

test("a run Workbench started is kept from start to end", () => {
  const rows = new Map<string, unknown>(), put = (type: string, p: object, at: string) => { for (const w of reduceWorkbench(type, p, at, "e", (k) => rows.get(k) as never)) rows.set(w.key, w.value); };
  put("case.escalation.accepted", { reservationId: "r1", caseId: "c1", intent: "Fix it", workspacePath: "/w", assignmentId: "a1" }, "2026-01-01T00:00:00Z");
  put("case.escalation.launched", { reservationId: "r1", gauntletRunId: RUN }, "2026-01-01T00:00:01Z");
  put("case.escalation.recorded", { reservationId: "r1", outcome: "ok", tokensSpent: 5 }, "2026-01-01T00:01:00Z");
  expect(rows.get("gauntlet-run/r1")).toMatchObject({ intent: "Fix it", gauntletRunId: RUN, outcome: "ok", at: "2026-01-01T00:00:00Z", end: "2026-01-01T00:01:00Z" });
});
