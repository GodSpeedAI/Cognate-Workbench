import { expect, test } from "bun:test";
import { added, found, saidOf, withOpen, wordsOf } from "../src/experts/returned.ts";
import { conflictsOf, type Handoff } from "../src/experts/types.ts";

/** Returns as they may come, in any order and however poor. The same seed gives the same ones. */
function returns(seed: number): Handoff[] {
  let x = seed * 2654435761 >>> 0; const next = (n: number) => { x = (x * 1664525 + 1013904223) >>> 0; return (x >>> 8) % n; };
  const some = (name: string) => Array.from({ length: next(3) }, () => `${name}-${next(4)}`);
  const about = () => ({ with: `duty-${next(3)}`, subject: `s${next(2)}`, because: `b${next(5)}` });
  return Array.from({ length: 1 + next(5) }, () => ({
    assignmentId: "a", expertId: "e", runId: "r", disposition: (["result", "abstained", "declined"] as const)[next(3)]!, output: ["Done.", "The real report", "The real", "Sorry.", "It meets another team"][next(5)]!,
    artifacts: some("art"), evidence: some("ev"), uncertainties: some("u"), failures: some("f"), followUp: some("n"),
    ...(next(2) ? { unaffected: some("x") } : {}), ...(next(2) ? { claims: some("c") } : {}), ...(next(3) ? {} : { proposal: { kind: `p${next(3)}` } }),
    ...(next(2) ? { conflict: about() } : {}), ...(next(3) ? {} : { conflicts: [about(), about()] }),
  }));
}

test("nothing a run returned is lost, whatever it returns after it and whatever is open in between", () => {
  for (let seed = 1; seed <= 3_000; seed++) {
    const all = returns(seed); let whole = withOpen(all[0]!, seed % 2 ? ["open: 0"] : []);
    for (const [n, next] of all.slice(1).entries()) {
      const before = whole; whole = withOpen(added(before, next), (seed + n) % 3 ? [`open: ${n + 1}`] : []);
      expect(whole.output.startsWith(before.output)).toBe(true); // What was written first stays first.
    }
    expect(whole.disposition).toBe(all[0]!.disposition); // No answer undoes the work, and none makes refused work done.
    for (const h of all) {
      expect(whole.output.split("\n\nAdded later:\n")).toContain(h.output);
      for (const field of ["artifacts", "evidence", "uncertainties", "failures", "followUp", "unaffected", "claims"] as const) for (const said of h[field] ?? []) expect(whole[field]).toContain(said);
      for (const c of conflictsOf(h)) expect(conflictsOf(whole)).toContainEqual(c);
      if (h.proposal) expect(JSON.stringify([whole.proposal, whole.uncertainties])).toContain(String(h.proposal.kind));
    }
    expect(whole.uncertainties.filter((u) => u.startsWith("open: "))).toEqual(whole.open ?? []);
  }
});

test("a report is never refused over what it says about others, and nothing of that is dropped", () => {
  const good = { with: "duty-1", subject: "s", because: "b" };
  for (const odd of ["they share a till", 7, ["till", good], { because: "x".repeat(13_000) }, true]) {
    for (const said of [saidOf({ conflict: odd }), saidOf({ conflicts: [good, odd] }), saidOf({ conflicts: odd }), saidOf({ proposal: odd })]) {
      expect(JSON.stringify(said).replaceAll("\\", "")).toContain((typeof odd === "string" ? odd : JSON.stringify(Array.isArray(odd) ? odd[0] : odd)).slice(0, 1_000));
    }
  }
  expect(conflictsOf(saidOf({ conflict: good, conflicts: Array.from({ length: 30 }, (_, n) => ({ ...good, subject: `s${n}` })) }))).toHaveLength(21);
  expect(JSON.stringify(saidOf({ conflicts: Array.from({ length: 30 }, (_, n) => ({ ...good, subject: `s${n}` })) }))).toContain("s29");
  for (const none of [undefined, null, "", "None", "n/a"]) expect(saidOf({ conflict: none, conflicts: none, proposal: none })).toEqual({ uncertainties: [] });
});

test("another team is found in whatever field it is named", () => {
  for (const field of ["output", "uncertainties", "failures", "followUp", "claims", "conflict", "a field of tomorrow"]) expect(wordsOf({ [field]: ["mandate-x"] })).toContain("mandate-x");
  for (const field of ["proposal", "unaffected"]) expect(wordsOf({ [field]: ["mandate-x"] })).not.toContain("mandate-x");
});

test("whoever checks and says both has not found that it holds, however the later return calls itself", () => {
  for (const how of ["result", "abstained", "declined"] as const) {
    for (const [before, now, is] of [["holds", "fails", "fails"], ["fails", "holds", "fails"], ["holds", "holds", "holds"], ["holds", undefined, "holds"], ["fails", undefined, "fails"]] as const) expect(found(false, how, before, now)).toBe(is);
  }
  expect([found(true, "result", "fails", "holds"), found(true, "abstained", undefined, "holds")]).toEqual(["holds", undefined]); // Another attempt starts afresh.
  expect(() => found(true, "result", undefined, "perhaps")).toThrow("You were asked to check work");
});

test("no other code puts one report in the place of another", async () => {
  const writes: string[] = [];
  for await (const file of new Bun.Glob("**/*.{ts,tsx}").scan("src")) for (const [, to] of (await Bun.file(`src/${file}`).text()).matchAll(/\.handoff\s*(?:\?\?|\|\|)?=(?!=)\s*([^;]+);/g)) writes.push(`${file}: ${to}`);
  // A new attempt starts with none, a return is added to what the run returned before, and a run that ends keeps what it returned.
  expect(writes.filter((w) => !w.endsWith(": null")).sort()).toEqual([
    "experts/bridge.ts: finalHandoff", "experts/bridge.ts: finalHandoff", "experts/service.ts: withOpen(before ? added(before,h):h,unsaid?.notes ?? [])",
  ]);
  const bridge = (await Bun.file("src/experts/bridge.ts").text()).match(/const finalHandoff(?:: Handoff)?=[^;]{0,40}/g)!;
  expect(bridge.every((x) => x.replace(": Handoff", "").startsWith("const finalHandoff=current.handoff ?? "))).toBe(true);
  expect(bridge).toHaveLength(2);
});
