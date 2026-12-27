// The sensor for failing checks: quiet only about what is already known, and never because something could not be read.
import { expect, test } from "bun:test";
import { errorLines, look, NEVER_STARTED, news, type Run, type Said } from "../scripts/watch-checks.ts";

const run = (id: number, conclusion: string, over: Partial<Run> = {}): Run => ({ id, name: "CI", head_branch: "main", conclusion, created_at: `2026-12-01T00:${String(id).padStart(2, "0")}:00Z`, run_attempt: 1, ...over });
const failing = errorLines("2026-12-01T00:00:01.0Z (fail) adds two numbers [12ms]\n2026-12-01T00:00:01.0Z error TS2322: no\n");
const go = async (runs: Run[], said: Record<number, Said>, kept = { open: {}, seen: [] as string[] }) => { const got = await look(kept as never, "o/r", runs, { said: async (_r, r) => said[r.id]! }); return { ...got, said: got.events.map((e) => [e.key, e.facts.news]) }; };

test("what differs from run to run is not news; what the error says is", () => {
  expect(errorLines("(fail) a [3ms] /tmp/abc/x 0123456789abcdef")).toEqual(errorLines("(fail) a [41ms] /tmp/zzz/y fedcba9876543210"));
  expect(errorLines("error[E0308]: mismatched")).not.toEqual(errorLines("error[E0599]: mismatched"));
  expect(errorLines("(fail) reads the plan")).not.toEqual(errorLines("(fail) reads the file"));
  expect(errorLines("--- FAIL: TestReads (0.01s)")).not.toEqual(errorLines("--- FAIL: TestWrites (0.01s)"));
  expect(errorLines("  12:3  error  Unexpected any  no-explicit-any")).toHaveLength(1);
  expect(errorLines("all is well\n##[error]Process completed with exit code 1.")).toEqual([]);
});
test("the same failure on the same branch is told once, until it passes", async () => {
  const s = { test: failing };
  expect((await go([run(1, "failure"), run(2, "failure"), run(3, "success"), run(4, "failure")], { 1: s, 2: s, 4: s })).said).toEqual([["o/r/1", "yes"], ["o/r/2", "no"], ["o/r/4", "yes"]]);
});
test("another branch, another workflow, another job or another error is news", async () => {
  const s = { test: failing };
  const got = await go([run(1, "failure"), run(2, "failure", { head_branch: "b" }), run(3, "failure", { name: "Release" }), run(4, "failure"), run(5, "failure")], { 1: s, 2: s, 3: s, 4: { ...s, lint: failing }, 5: { test: [...failing, "other"] } });
  expect(got.said.map((x) => x[1])).toEqual(["yes", "yes", "yes", "yes", "yes"]);
});
test("a log that is gone or says nothing is always news", async () => {
  expect((await go([run(1, "failure"), run(2, "failure"), run(3, "failure"), run(4, "failure")], { 1: { test: failing }, 2: { test: null }, 3: { test: [] }, 4: { "": null } })).said.map((x) => x[1])).toEqual(["yes", "yes", "yes", "yes"]);
  expect(news(undefined, { test: failing })).toBe("yes");
});
test("stopped and started, it tells nothing twice and forgets nothing that is open", async () => {
  const s = { test: failing }, first = await go([run(1, "failure")], { 1: s });
  expect((await go([run(1, "failure"), run(2, "failure")], { 1: s, 2: s }, JSON.parse(JSON.stringify(first.kept)))).said).toEqual([["o/r/2", "no"]]);
});
test("a run that is tried again and passes closes the failure, though its number is the same", async () => {
  const s = { test: failing }, first = await go([run(1, "failure")], { 1: s });
  const second = await go([run(1, "success", { run_attempt: 2 })], {}, first.kept as never);
  expect((await go([run(2, "failure")], { 2: s }, second.kept as never)).said).toEqual([["o/r/2", "yes"]]);
});
test("a branch of the same name in somebody else's copy is another branch", async () => {
  const s = { test: failing }, theirs = { head_repository: { full_name: "x/r" } };
  expect((await go([run(1, "failure", theirs), run(2, "failure"), run(3, "success", theirs), run(4, "failure")], { 1: s, 2: s, 4: s })).said.map((x) => x[1])).toEqual(["yes", "yes", "no"]);
});
test("runs that nobody let start are told once for their branch, until something runs there", async () => {
  const s = { test: failing }, pr = { event: "pull_request" }, n = NEVER_STARTED;
  const got = await go([run(1, "failure", pr), run(2, "failure", { ...pr, name: "Lint" }), run(3, "failure", { ...pr, head_branch: "b" }), run(4, "success", { name: "Docs" }), run(5, "failure", pr), run(6, "failure"), run(7, "failure", { ...pr, name: "Lint" })], { 1: n, 2: n, 3: n, 5: n, 6: s, 7: n });
  expect(got.said.map((x) => x[1])).toEqual(["yes", "no", "yes", "yes", "yes", "yes"]);
});
