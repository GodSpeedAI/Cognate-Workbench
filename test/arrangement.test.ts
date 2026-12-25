import { describe, expect, test } from "bun:test";
import { inWords, progress, readArrangement, superseded, type Arrangement } from "../src/experts/arrangement.ts";
import type { Assignment, Team } from "../src/experts/types.ts";

const members: Team["members"] = [{ expertId: "lead", role: "orchestrator", tools: [] }, ...["build", "test", "critic", "write", "check0", "check1", "check2"].map((expertId) => ({ expertId, role: "specialist" as const, tools: [] }))];
const part = (id: string, expertId = id) => ({ id, expertId });
const read = (raw: unknown) => readArrangement(raw, members);
let n = 0;
const given = (stepId: string, status: Assignment["status"] = "completed", verdict?: "holds" | "fails"): Assignment =>
  ({ id: `a${++n}`, stepId, status, expertId: "x", ...(verdict ? { verdict } : {}), handoff: ["queued", "running", "waiting"].includes(status) ? null : { disposition: status === "completed" ? "result" : "failed" } }) as unknown as Assignment;
const open = (a: Arrangement, all: readonly Assignment[]) => progress(a, all).open.map((o) => o.step);

describe("an arrangement is a rule, not a drawing", () => {
  test("one after another: the second waits for the first to return a result", () => {
    const a = read({ id: "top", pattern: "sequence", parts: [part("build"), part("test")] });
    expect(open(a, [])).toEqual(["top/build"]);
    expect(progress(a, [given("top/build", "running")])).toMatchObject({ standing: "working", open: [] });
    const built = given("top/build");
    expect(progress(a, [built]).open).toEqual([{ step: "top/test", expertId: "test", after: [built.id] }]);
    expect(progress(a, [given("top/build", "failed")])).toMatchObject({ standing: "failed", open: [], stuck: "“build” did not return a result" });
    expect(progress(a, [given("top/build"), given("top/test")]).standing).toBe("done");
  });
  test("at the same time: every part is open at once, and one that failed does not stop the others", () => {
    const a = read({ id: "top", pattern: "parallel", parts: [part("build"), part("critic")] });
    expect(open(a, [])).toEqual(["top/build", "top/critic"]);
    expect(progress(a, [given("top/build", "failed")])).toMatchObject({ standing: "open", open: [{ step: "top/critic" }] });
    expect(progress(a, [given("top/build", "failed"), given("top/critic")]).standing).toBe("failed");
  });
  test("a debate: the second round opens when everyone has spoken, and hears all of the first", () => {
    const a = read({ id: "top", pattern: "debate", parts: [part("build"), part("critic")], rounds: 2 });
    const first = [given("top~1/build"), given("top~1/critic")];
    expect(open(a, first.slice(0, 1))).toEqual(["top~1/critic"]);
    expect(progress(a, first).open.map((o) => [o.step, o.after])).toEqual([["top~2/build", first.map((x) => x.id)], ["top~2/critic", first.map((x) => x.id)]]);
    expect(progress(a, [...first, given("top~2/build"), given("top~2/critic")]).standing).toBe("done");
  });
  test("a check: not holding sends the work round again, holding ends it, and saying nothing is not a pass", () => {
    const a = read({ id: "top", pattern: "verify", parts: [part("build"), part("test")], rounds: 2 });
    const built = given("top~1/build");
    expect(progress(a, [built]).open).toEqual([{ step: "top~1/test", expertId: "test", after: [built.id], reviews: built.id }]);
    const no = given("top~1/test", "completed", "fails");
    expect(progress(a, [built, no]).open).toEqual([{ step: "top~2/build", expertId: "build", after: [built.id, no.id] }]);
    expect(progress(a, [built, given("top~1/test", "completed", "holds")]).standing).toBe("done");
    expect(progress(a, [built, given("top~1/test")])).toMatchObject({ standing: "failed", stuck: "“test” did not say whether the work holds" });
    expect(progress(a, [built, no, given("top~2/build"), given("top~2/test", "completed", "fails")])).toMatchObject({ standing: "failed", stuck: "The work did not hold after 2 rounds" });
  });
  test("arrangements go inside each other", () => {
    const a = read({ id: "top", pattern: "sequence", parts: [{ id: "views", pattern: "parallel", parts: [part("build"), part("critic")] }, part("write")] });
    expect(open(a, [])).toEqual(["top/views/build", "top/views/critic"]);
    const both = [given("top/views/build"), given("top/views/critic")];
    expect(progress(a, both).open).toEqual([{ step: "top/write", expertId: "write", after: both.map((x) => x.id) }]);
    expect(inWords(a, (x) => x)).toBe("one after another (at the same time (build + critic) → write)");
  });
  test("what could not be carried out as drawn is refused, with the reason", () => {
    const verify = (parts: unknown[]) => read({ id: "top", pattern: "verify", parts });
    expect(() => verify([part("build"), part("again", "build")])).toThrow("cannot check their own work");
    expect(() => verify([part("build"), { id: "g", pattern: "parallel", parts: [part("test")] }])).toThrow("one Expert, who says whether");
    expect(() => read({ id: "top", pattern: "sequence", parts: [part("lead")] })).toThrow("Only a Specialist");
    expect(() => read({ id: "top", pattern: "sequence", parts: [part("build"), part("build")] })).toThrow("its own short name");
    expect(() => read({ id: "top", pattern: "debate", parts: [part("build")] })).toThrow("two or more");
    expect(() => read({ id: "top", pattern: "verify", parts: [part("build"), part("test")], rounds: 50 })).toThrow("from 1 to 5");
    let deep: unknown = part("build");
    for (let i = 0; i < 6; i++) deep = { id: `g${i}`, pattern: "sequence", parts: [deep] };
    expect(() => read(deep)).toThrow("at most 4 deep");
  });
  test("a round that was answered by a later one is set aside, and only that one", () => {
    const all = ["top~1/build", "top~1/test", "top~2/build", undefined];
    expect(all.map((s) => superseded(s, all))).toEqual([true, true, false, false]);
    expect(superseded("top/a~1/x", ["top/a~1/x", "top/b~2/x"])).toBe(false);
  });
  // The property that matters: whatever order results come back in, a step is never open twice and the end is always reached.
  test("1500 random arrangements always end, and never give out the same step twice", () => {
    let seed = 7; const rnd = (k: number) => (seed = (seed * 48271) % 2147483647) % k;
    const who = ["build", "test", "critic", "write"];
    for (let i = 0; i < 1500; i++) {
      let id = 0;
      const make = (depth: number): unknown => {
        const pattern = (["sequence", "parallel", "debate", "verify"] as const)[rnd(4)]!, parts: unknown[] = Array.from({ length: 1 + rnd(3) }, () => (depth < 2 && rnd(3) === 0 ? make(depth + 1) : part(`p${id++}`, who[rnd(3)])));
        if (pattern === "debate" && parts.length < 2) parts.push(part(`p${id++}`, "critic"));
        if (pattern === "verify") parts.push(part(`p${id++}`, `check${depth}`));
        return { id: `g${id++}`, pattern, parts, ...(pattern === "debate" || pattern === "verify" ? { rounds: 1 + rnd(3) } : {}) };
      };
      const a = read(make(0)), all: Assignment[] = [], steps = new Set<string>();
      let now = progress(a, all);
      for (let guard = 0; now.standing !== "done" && now.standing !== "failed"; guard++) {
        expect(guard).toBeLessThan(400);
        expect(now.open.length).toBeGreaterThan(0);
        const next = now.open[rnd(now.open.length)]!;
        expect(steps.has(next.step)).toBe(false); steps.add(next.step);
        expect(next.after.every((ref) => all.some((x) => x.id === ref))).toBe(true);
        all.push(given(next.step, "completed", next.reviews ? (rnd(2) ? "holds" : "fails") : undefined));
        now = progress(a, all);
      }
      expect(now.open).toEqual([]);
    }
  });
});
