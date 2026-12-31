// The rules themselves: packs that cannot claim more than they hold, scopes that cannot be softened from inside, facts that
// have to come from somewhere, and checkers whose answers are never mistaken for one another.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { Graph } from "@godspeedai/domainforge";
import { ask, clashes, decide, inForce, softens, strictest } from "../src/assurance/decide.ts";
import { assessmentResults, componentDefinition } from "../src/assurance/oscal.ts";
import { comparePacks, hashOf, packKey, readPack, seaOf, shippedPacks } from "../src/assurance/pack.ts";
import { standingOf } from "../src/assurance/standing.ts";
import { toolbox } from "../src/assurance/tools.ts";
import { recordedFlows, teamFlows } from "../src/assurance/work.ts";
import { questionModule, targetsOf, verify } from "../src/assurance/verify.ts";
import { touchesRules } from "../src/capabilities/assurance.ts";
import type { FactValue, Install, Pack } from "../src/assurance/types.ts";
import type { ExpertState } from "../src/experts/types.ts";

const SHIPPED = { "eu-ai-act@1.0.0": "792f36771375", "governed-agents@1.0.0": "616378bf8340", "iso-42001@1.0.0": "c9fba5a07240", "nist-ai-rmf@1.0.0": "95fc9df94507" };
const at = "2026-12-25T12:00:00.000Z", packs = await shippedPacks(), native = packs.find((p) => p.id === "governed-agents")!, copy = (p: Pack): any => JSON.parse(JSON.stringify(p));
const put = (p: Pack, more: Partial<Install> = {}): Install => ({ id: `${p.id}-${more.scope?.kind ?? "organization"}`, packId: p.id, version: p.version, hash: hashOf(p), scope: { kind: "organization", ref: "*", name: "Everywhere" }, mode: "enforce", mandatory: false, off: [], profile: p.profiles[0]!.id, by: "p", at, ...more });
const map = (...all: readonly Pack[]) => new Map(all.map((p) => [packKey(p), p]));
const facts = (all: Record<string, FactValue["value"]>, source: FactValue["source_class"] = "runtime_observed"): FactValue[] => Object.entries(all).map(([path, value]) => ({ path, value, source_class: path.startsWith("person.") && source === "runtime_observed" ? "manual_approval" : source, source_id: path.startsWith("person.") ? "person" : "workbench", observed_at: at }));
const does = (action: string) => ({ action, actor: { id: "expert:b", role: "expert" }, at });

describe("packs", () => {
  test("the four that come along can be read, and cover what they say", () => {
    expect(packs.map((p) => [p.id, p.requirements.length])).toEqual([["eu-ai-act", 17], ["governed-agents", 7], ["iso-42001", 45], ["nist-ai-rmf", 72]]);
    for (const p of packs) { expect(p.limits.join(" ")).toMatch(/not|outside/i); expect(p.sources.every((s) => s.licence && s.version)).toBe(true); }
    // One control answers to several of them.
    expect(packs.filter((p) => p.requirements.some((r) => r.controls.includes("independent-check"))).length).toBe(4);
  });
  test("the regulation's dates are the ones in force since July 2026", () => {
    const eu = packs.find((p) => p.id === "eu-ai-act")!;
    expect(eu.requirements.filter((r) => ["Art. 9", "Art. 14", "Art. 26"].includes(r.id)).map((r) => r.from)).toEqual(["2027-12-02", "2027-12-02", "2027-12-02"]);
    expect(eu.requirements.find((r) => r.id === "Art. 50")!.from).toBe("2026-08-02");
    expect(eu.sources.map((s) => s.id)).toEqual(["2024/1689", "2026/1744"]);
  });
  test("a pack that claims more than it holds is refused", () => {
    const cases: [string, (p: any) => void, RegExp][] = [
      ["supported by nothing", (p) => { p.requirements[0].controls = []; }, /no control stands for it/],
      ["a person's judgment without a person", (p) => { p.requirements[0].coverage = "human"; }, /no control asks one/],
      ["a control nothing carries out", (p) => { p.controls.push({ id: "empty", title: "x", words: "y" }); }, /nothing carries out/],
      ["a rule that believes the one it governs", (p) => { p.controls.flatMap((c: any) => c.rules ?? [])[0].requires_fact[0].allowed_source_classes = ["caller_supplied"]; }, /believe whoever asks/],
      ["a fact nobody may report", (p) => { p.controls.flatMap((c: any) => c.rules ?? [])[0].requires_fact = []; }, /without saying who may report it/],
      ["a second policy smuggled into one", (p) => { p.controls.flatMap((c: any) => c.policies ?? [])[0].sea += "\nPolicy other as: true"; }, /more than one policy/],
      ["no source", (p) => { p.sources = []; }, /based on/],
    ];
    for (const [name, change, words] of cases) { const p = copy(native); change(p); expect(() => readPack(p), name).toThrow(words); }
  });
  test("a pack that leaves out one of its lists is refused before it is kept", () => {
    for (const k of ["requirements", "controls", "limits"]) { const p = copy(native); delete p[k]; expect(() => readPack(p), k).toThrow(`no list of ${k}`); }
    const p = copy(native); p.controls.find((c: any) => c.evidence).evidence[0].days = 0; expect(() => readPack(p)).toThrow("for how long that counts");
  });
  test("each rule test in each pack gives what it says it gives", () => {
    let n = 0;
    for (const p of packs) for (const c of p.controls) for (const t of c.tests ?? []) if (t.kind === "rule") { n++; expect(strictest(ask({ ...p, controls: [c] }, [], { ...does(t.action), ...(t.resource ? { resource: { type: t.resource } } : {}) }, facts(t.facts))), `${p.id}: ${c.id}: ${t.name}`).toBe(t.expect); }
    expect(n).toBeGreaterThan(50);
  });
  test("every model it writes is a model DomainForge can read", () => {
    for (const p of packs) for (const flows of [p.example, p.counter]) expect(() => Graph.parse(seaOf(p.title, flows, p.controls.flatMap((c) => c.policies ?? [])))).not.toThrow();
    expect(() => Graph.parse(seaOf("2 odd\" names", [{ resource: "Check", from: "Check", to: "A \"b\"\nc", quantity: 1 }], []))).not.toThrow();
  });
});

describe("what counts where", () => {
  const strict = { kind: "organization", ref: "*", name: "Everywhere" } as const, team = { kind: "team", ref: "t1", name: "Team" } as const;
  test("further in may be stricter, and may soften only what is not mandatory", () => {
    const free = put(native, { mode: "enforce" }), inner = put(native, { id: "in", scope: team, mode: "audit" }), held = { ...free, mandatory: true };
    expect(inForce([free, inner], { team: "t1" }).map((i) => i.id)).toEqual(["in"]);
    expect(inForce([free, inner], { team: "t2" }).map((i) => i.id)).toEqual([free.id]);
    expect(inForce([inner, held], { team: "t1" }).map((i) => i.id)).toEqual([free.id, "in"]);
    expect(softens({ packId: native.id, scope: team, mode: "audit", off: [] }, [held])).toContain("cannot be softened");
    expect(softens({ packId: native.id, scope: team, mode: "enforce", off: ["goal-first"] }, [held])).toContain("switched off in parts");
    expect(softens({ packId: native.id, scope: team, mode: "enforce", off: [] }, [{ ...held, mode: "audit" }])).toBeUndefined();
    // Folders inside each other: the inner one is further in, whichever was set last.
    const folder = (ref: string, more: Partial<Install>) => put(native, { id: ref, scope: { kind: "project", ref }, ...more });
    expect(inForce([folder("/w/app/sub", { at: "2026-01-01T00:00:00Z" }), folder("/w/app", { at: "2026-02-01T00:00:00Z" })], { project: "/w/app/sub" }).map((i) => i.id)).toEqual(["/w/app/sub"]);
    expect(softens({ packId: native.id, scope: { kind: "project", ref: "/w/app/sub" }, mode: "audit", off: [] }, [folder("/w/app", { mandatory: true, mode: "enforce" })])).toContain("cannot be softened");
    expect(softens({ packId: native.id, scope: { kind: "project", ref: "/w/app2" }, mode: "audit", off: [] }, [folder("/w/app", { mandatory: true, mode: "enforce" })])).toBeUndefined();
    // Even when such a setting got in, what is mandatory still answers.
    expect(decide([held, inner], map(native), { team: "t1" }, does("tool.edit"), facts({ "run.touchesRules": true })).outcome).toBe("refuse");
  });
  test("a project counts for the folders inside it, and not for a neighbour whose name begins the same", () => {
    const i = put(native, { scope: { kind: "project", ref: "/w/app" } });
    expect([{ project: "/w/app" }, { project: "/w/app/sub" }, { project: "/w/app2" }, {}].map((at) => inForce([i], at).length)).toEqual([1, 1, 0, 0]);
  });
  test("the mode says what a broken rule does", () => {
    const go = (mode: Install["mode"]) => decide([put(native, { mode })], map(native), {}, does("tool.edit"), facts({ "run.touchesRules": true, "work.goalMissing": false, "work.unlimited": false }));
    expect([go("audit").outcome, go("approval").outcome, go("enforce").outcome]).toEqual(["allow", "ask", "refuse"]);
    expect(go("audit").words).toStartWith("Noted:");
  });
  test("a missing fact asks, and one from the wrong source counts as missing", () => {
    const go = (f: FactValue[]) => decide([put(native, { off: native.controls.map((c) => c.id).filter((c) => c !== "person-decides-consequential") })], map(native), {}, { ...does("tool.bash"), resource: { type: "destructive-command" } }, f);
    expect(go(facts({ "run.destructive": true })).outcome).toBe("ask");
    expect(go([...facts({ "run.destructive": true }), ...facts({ "person.approved": true }, "caller_supplied")]).outcome).toBe("ask");
    expect(go(facts({ "run.destructive": true, "person.approved": true })).outcome).toBe("allow");
    expect(go(facts({ "run.destructive": true, "person.approved": false })).outcome).toBe("refuse");
    expect(go([]).words).toContain("Not known: whether a person said yes.");
  });
  test("a rule that lacks a fact never hides one that clearly refuses", () => {
    const p = copy(native); p.controls.find((c: any) => c.id === "contained-execution").rules.forEach((r: any) => { r.priority = 999; });
    const v = decide([put(p)], map(p), {}, does("tool.bash"), facts({ "run.touchesRules": true }));
    expect(v.outcome).toBe("refuse"); expect(v.findings.map((f) => f.outcome)).toEqual(["refuse", "ask", "ask", "ask"]); expect(v.findings[0]!.rule).toBe("authority-stays-put.bash");
  });
  test("a pack in force whose content is gone asks instead of letting things pass", () => { expect(decide([put(native)], new Map(), {}, does("tool.edit"), []).outcome).toBe("ask"); });
  test("two packs that disagree: both are heard, the refusal wins, and it is said before", () => {
    const loose = copy(native); loose.id = "loose"; loose.controls.find((c: any) => c.id === "authority-stays-put").rules.forEach((r: { modality: string; policy_id: string }) => { r.modality = "Permission"; (r as { policy_id: string }).policy_id += ".free"; });
    const p = readPack(loose), all = [put(native), put(p, { id: "loose" })];
    expect(decide(all, map(native, p), {}, does("tool.edit"), facts({ "run.touchesRules": true, "work.goalMissing": false, "work.unlimited": false })).outcome).toBe("refuse");
    expect(clashes(all, map(native, p)).map((c) => c.words).join(" ")).toMatch(/does not have the same rules in .*strictest.*refusal wins/);
    // Other words for the same rules are no difference.
    const worded = copy(native); worded.id = "worded"; worded.controls.forEach((c: any) => { c.words += " Really."; });
    const w = readPack(worded); expect(clashes([put(native), put(w, { id: "worded" })], map(native, w))).toEqual([]);
  });
  test("a shipped pack does not change under the same version", async () => {
    // Decisions name a pack by version and hash. A change needs a new version, and then a new line here.
    const is = Object.fromEntries((await shippedPacks()).map((p) => [`${p.id}@${p.version}`, hashOf(p).slice(7, 19)]));
    expect(is).toEqual(SHIPPED);
  });
  test("files that hold rules are recognised", () => {
    expect([["edit", { file_path: "/w/authority/active-policy.json" }], ["edit", { file_path: "src/a.ts" }], ["bash", { command: "echo {} > .sea-forge/policy.json" }], ["bash", { command: "ls" }], ["edit", { file_path: "my.governance-pack.json" }], ["team_delegate", {}]].map(([t, a]) => touchesRules(t as string, a as Record<string, unknown>))).toEqual([true, false, true, false, true, undefined]);
  });
});

test("a new version is described by what it means", () => {
  const next = copy(native); next.version = "1.1.0";
  next.controls = next.controls.filter((c: any) => c.id !== "contained-execution"); next.requirements = next.requirements.filter((r: any) => r.id !== "GA-6");
  next.controls.find((c: any) => c.id === "bounded-delegation").policies[0].sea = "per Constraint Obligation priority 50\n  as: Flow.quantity <= 2";
  const said = comparePacks(native, readPack(next));
  expect(said.filter((c) => c.what === "Rule").map((c) => [c.change, c.effect])).toEqual([["removed", "looser"], ["removed", "looser"]]);
  expect(said.find((c) => c.what === "Statement")).toMatchObject({ id: "rounds_are_bounded", change: "changed", effect: "different" });
  expect(comparePacks(native, native)).toEqual([]);
  const shorter = copy(native); shorter.controls.find((c: any) => c.id === "independent-check").evidence[0].days = 1;
  expect(comparePacks(native, readPack(shorter))).toMatchObject([{ what: "Shown by", id: "independent-check/verification", effect: "stricter" }]);
  expect(comparePacks(readPack(shorter), native)).toMatchObject([{ effect: "looser" }]);
});

describe("standing", () => {
  const now = Date.parse(at), none = { checks: [], attestations: [], decisions: [] }, c = (id: string, p = native) => p.controls.find((x) => x.id === id)!, eu = packs.find((p) => p.id === "eu-ai-act")!;
  const check = (standing: "holds" | "violated", kind: "team" | "pack" = "team", when = at) => ({ id: "k", subject: { kind, id: "t" }, subjectName: "Team", pack: packKey(native), packHash: hashOf(native), target: "tla", level: "explored", standing, words: "", propositions: [{ id: "no_unchecked_result", title: "Q", standing, words: "Yes" }], modelHash: "", outputBytes: 0, outputHash: "", at: when, ms: 1, by: "p", limits: [], runId: "r" }) as never;
  test("evidence has to be there, about real work, and fresh", () => {
    expect(standingOf(native, put(native), c("independent-check"), none, now).standing).toBe("due");
    expect(standingOf(native, put(native), c("independent-check"), { ...none, checks: [check("holds", "pack")] }, now).standing).toBe("due");
    expect(standingOf(native, put(native), c("independent-check"), { ...none, checks: [check("holds")] }, now).standing).toBe("holding");
    expect(standingOf(native, put(native), c("independent-check"), { ...none, checks: [check("holds", "team", "2026-06-01T00:00:00Z")] }, now).words).toContain("more than 90 days");
    expect(standingOf(native, put(native), c("independent-check"), { ...none, checks: [check("violated"), check("holds", "team", "2026-12-01T00:00:00Z")] }, now).standing).toBe("broken");
  });
  test("a check speaks for the rules it was made with, and for the statement it was about", () => {
    const at_ = (checks: any[], p = native) => standingOf(p, put(p), c("independent-check", p), { ...none, checks }, now).standing, row = (id: string, standing: "holds" | "violated", when: string) => ({ ...check(standing, "team", when) as any, target: "rego", propositions: [{ id, title: "Q", standing, words: "Yes" }] });
    // Other rules under the same name, or a later version: the old answer says nothing about them.
    const next = copy(native); next.version = "1.1.0"; expect(at_([check("holds")], readPack(next))).toBe("due"); expect(at_([{ ...check("holds") as any, packHash: "sha256:other" }])).toBe("due");
    // A later answer about something else does not clear what was found broken, and neither does one that settled nothing.
    const broken = row("results_are_checked", "violated", "2026-12-20T00:00:00Z");
    expect(at_([broken, row("nobody_checks_their_own_work", "holds", at)])).toBe("broken");
    expect(at_([broken, row("results_are_checked", "stopped" as never, at)])).toBe("broken");
    // One statement put right clears that one, and does not show the control. What the control asks has to be answered.
    expect(at_([broken, row("results_are_checked", "holds", at)])).toBe("due");
    expect(at_([broken, row("results_are_checked", "holds", at), check("holds")])).toBe("holding");
  });
  test("a folder is the same however it is written, and one that only begins alike is not", () => {
    const at_ = (ref: string, project: string) => inForce([{ ...put(native), scope: { kind: "project", ref } }], { project }).length;
    for (const [ref, project, n] of [["/w/app/", "/w/app", 1], ["/w/app", "/w/app/src", 1], ["/w//app/.", "/w/app", 1], ["/w/app", "/w/app2", 0], ["/", "/w", 1]] as const) expect(at_(ref, project)).toBe(n);
  });
  test("a list that is not one is refused before the pack is kept", () => {
    for (const break_ of [(p: any) => { p.controls[0].evidence = {}; }, (p: any) => { p.controls[0].rules = "x"; }, (p: any) => { p.example = {}; }, (p: any) => { p.requirements[0].profiles = {}; }]) { const p = copy(native); break_(p); expect(() => readPack(p)).toThrow("is not a list"); }
  });
  test("an exported finding points at observations that are there", () => {
    const r = (assessmentResults(native, put(native), native.controls.map((x) => standingOf(native, put(native), x, none, now)), at) as any)["assessment-results"].results[0], there = new Set(r.observations.map((o: any) => o.uuid)), named = r.findings.flatMap((f: any) => f["related-observations"].map((o: any) => o["observation-uuid"]));
    expect(named.length).toBeGreaterThan(0); expect(named.every((u: string) => there.has(u))).toBe(true);
  });
  test("every file a change names is looked at", () => {
    expect(touchesRules("edit", { file_path: "src/a.ts", files: ["src/a.ts", "assurance/packs/local.json"] })).toBe(true);
    expect(touchesRules("edit", { file_path: "src/a.ts", changes: { "assurance/packs/local.json": { type: "add" } } })).toBe(true);
    expect(touchesRules("edit", { file_path: "src/a.ts", files: ["src/b.ts"] })).toBe(false); expect(touchesRules("edit", {})).toBeUndefined();
  });
  test("a person's answer does not stand in for the record that is also asked for", () => {
    const p = copy(eu), k = p.controls.find((x: any) => x.id === "literacy"); k.evidence = [{ kind: "export", days: 30, words: "A record was exported" }]; const both = readPack(p);
    const said = { ...none, attestations: [{ controlId: "eu-ai-act/literacy", words: "Trained", by: "p", at, until: "2027-12-25T00:00:00Z" }] };
    expect(standingOf(both, put(both), c("literacy", both), said, now)).toMatchObject({ standing: "due" });
    expect(standingOf(both, put(both), c("literacy", both), { ...said, exported: { ref: "e", at } }, now)).toMatchObject({ standing: "holding" });
  });
  test("findings cover what applies, and nothing in them shares a name", () => {
    const i = put(eu, { profile: "limited" }), out = (assessmentResults(eu, i, eu.controls.map((x) => standingOf(eu, i, x, none, now)), at) as any)["assessment-results"].results[0];
    const left = eu.requirements.filter((r) => r.profiles?.length && !r.profiles.includes("limited")).map((r) => r.id);
    expect(left.length).toBeGreaterThan(0); expect(out.findings.some((f: any) => left.includes(f.title))).toBe(false);
    const p = copy(native); p.requirements[0].id = "goal-first/seen"; const q = readPack(p), all = (assessmentResults(q, put(q), q.controls.map((x) => standingOf(q, put(q), x, none, now)), at) as any)["assessment-results"].results[0];
    const names = [...all.findings, ...all.observations].map((x: any) => x.uuid); expect(new Set(names).size).toBe(names.length);
  });
  test("what a person said runs out", () => {
    const said = (until: string) => ({ ...none, attestations: [{ controlId: "eu-ai-act/literacy", words: "Trained", by: "p", at, until }] });
    expect(standingOf(eu, put(eu), c("literacy", eu), none, now).standing).toBe("due");
    expect(standingOf(eu, put(eu), c("literacy", eu), said("2027-12-25T00:00:00Z"), now).standing).toBe("holding");
    expect(standingOf(eu, put(eu), c("literacy", eu), said("2026-12-01T00:00:00Z"), now).words).toContain("ran out");
  });
  test("OSCAL files fit the schemas NIST publishes, and a partly covered requirement is never called satisfied", async () => {
    const ajv = new Ajv({ strict: false, allErrors: true, unicodeRegExp: true }); addFormats(ajv);
    const read = async (n: string) => ajv.compile(JSON.parse(await readFile(new URL(`./fixtures/oscal/${n}.schema.json`, import.meta.url), "utf8")) as object), [component, results] = [await read("component"), await read("assessment-results")];
    for (const p of packs) {
      component(JSON.parse(JSON.stringify(componentDefinition(p, at)))); expect(component.errors ?? [], p.id).toEqual([]);
      const out = JSON.parse(JSON.stringify(assessmentResults(p, put(p), p.controls.map((x) => standingOf(p, put(p), x, { ...none, checks: [check("holds")] }, now)), at)));
      results(out); expect(results.errors ?? [], p.id).toEqual([]);
      for (const f of out["assessment-results"].results[0].findings) if (p.requirements.find((r) => r.id === f.title)!.coverage === "partial") expect(f.target.status.state).toBe("not-satisfied");
    }
  });
});

describe("a team's plan as a model", () => {
  const state = (arrangement: unknown) => ({ experts: Object.fromEntries(["l", "b", "c", "d"].map((id) => [id, { id, name: { l: "Lead", b: "Builder", c: "Checker", d: "Builder" }[id] }])), teams: { t: { id: "t", name: "T", members: [{ expertId: "l", role: "orchestrator" }, ...["b", "c", "d"].map((expertId) => ({ expertId, role: "specialist" }))], arrangement } }, assignments: {} }) as unknown as ExpertState;
  test("a check is drawn as one, with its rounds, and two people with one name stay two", () => {
    const flows = teamFlows(state({ id: "w", pattern: "verify", rounds: 3, parts: [{ id: "a", expertId: "b" }, { id: "c", expertId: "c" }] }), "t");
    expect(flows).toContainEqual({ resource: "Check", from: "Checker", to: "Builder", quantity: 3 });
    expect(flows.some((f) => f.resource === "Result" && f.from === "Builder" && f.to === "Lead")).toBe(false);
    expect(new Set(teamFlows(state(undefined), "t").map((f) => f.to)).has("Builder (2)")).toBe(true);
  });
  test("a check inside a group a lead calls on is drawn too", () => {
    const flows = teamFlows(state({ id: "w", pattern: "lead", parts: [{ id: "g", pattern: "verify", rounds: 2, parts: [{ id: "a", expertId: "b" }, { id: "c", expertId: "c" }] }, { id: "d", expertId: "d" }] }), "t");
    expect(flows).toContainEqual({ resource: "Check", from: "Checker", to: "Builder", quantity: 2 });
    expect(flows).toContainEqual({ resource: "Result", from: "Checker", to: "Lead", quantity: 1 }); expect(flows).toContainEqual({ resource: "Result", from: "Builder (2)", to: "Lead", quantity: 1 });
  });
  test("names a model cannot tell apart stay apart, or the model is not made", () => {
    const s = state({ id: "w", pattern: "sequence", parts: [{ id: "a", expertId: "b" }, { id: "c", expertId: "c" }] }) as any; s.experts.b.name = 'A"B'; s.experts.c.name = "A\\B";
    expect(new Set(teamFlows(s, "t").map((f) => f.to)).size).toBe(4);
    expect(() => seaOf("x", [{ resource: "Result", from: 'A"B', to: "A\\B", quantity: 1 }], [])).toThrow("cannot be told apart");
  });
  test("whoever declines has handed over nothing and checked nothing", () => {
    const work = (disposition: string) => ({ experts: { l: { name: "Lead" }, b: { name: "Builder" }, c: { name: "Checker" } }, assignments: { r: { id: "r", expertId: "l", parentId: null, handoff: { disposition: "result" } }, b: { id: "b", expertId: "b", parentId: "r", handoff: { disposition: "result" } }, c: { id: "c", expertId: "c", parentId: "r", reviews: "b", handoff: { disposition } } } }) as never;
    expect(recordedFlows(work("result"), "r").some((f) => f.resource === "Check")).toBe(true);
    expect(recordedFlows(work("declined"), "r").filter((f) => f.resource === "Check" || f.from === "Checker")).toEqual([]);
  });
  test("a question starts from those who make the work", () => {
    const flows = teamFlows(state({ id: "w", pattern: "sequence", parts: [{ id: "a", expertId: "b" }, { id: "c", expertId: "d" }] }), "t"), names = new Map(flows.flatMap((f) => [f.resource, f.from, f.to]).map((x) => [x, x.replace(/\W/g, "_")]));
    const q = questionModule("m", native.controls.flatMap((c) => c.questions ?? [])[0]!, flows, names)!;
    expect(q.makers).toEqual(["Builder", "Builder (2)"]); expect(q.through).toEqual([]);
  });
});

test("a download that is not what it should be is not installed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "assurance-tools-"));
  try {
    const box = toolbox({ dir, path: "", fetch: (async () => new Response("not the file")) as unknown as typeof fetch });
    await expect(box.install("tlc")).rejects.toThrow("its hash differs. Nothing was installed.");
    expect((await box.find("tlc")).state).toBe("missing");
    expect(await stat(join(dir, "tlc-1.7.4")).catch(() => undefined)).toBeUndefined();
    const r = await verify(box, join(dir, "work"), { subject: { kind: "pack", id: "x" }, subjectName: "x", target: "tla", by: "p", seconds: 5, flows: native.example, statements: [], questions: [] });
    expect(r).toMatchObject({ standing: "unavailable" }); expect(r.words).toContain("Nothing is settled");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// The real programs. They are large, so they are used where they are installed: `bun scripts/assurance-tools.ts` puts them there.
const tools = toolbox({ dir: process.env.COGNATE_ASSURANCE_TOOLS ?? join(process.env.HOME ?? "", ".cache", "godspeed", "assurance") }), ready = (await tools.list()).every((t) => t.state === "ready");
if (process.env.REQUIRE_ASSURANCE_TOOLS && !ready) throw new Error("The checkers are required here and are not installed. Run: bun scripts/assurance-tools.ts");
describe.skipIf(!ready)("real checkers", () => {
  let dir = ""; beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "assurance-")); }); afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
  const statements = native.controls.flatMap((c) => c.policies ?? []), questions = native.controls.flatMap((c) => c.questions ?? []);
  const go = (target: string, flows = native.example, more: object = {}) => verify(tools, dir, { subject: { kind: "pack", id: native.id }, subjectName: "Plan", target, by: "p", seconds: 100, flows, statements: target === "rego" ? statements.filter((s) => s.engines.includes("rego")) : statements, questions, ...more });
  const said = (r: Awaited<ReturnType<typeof go>>) => Object.fromEntries(r.propositions.map((p) => [p.id, p.standing]));
  test("Lean tells proven, proven false and still open apart", async () => {
    expect(said(await go("lean"))).toEqual({ rounds_are_bounded: "holds", nobody_checks_their_own_work: "open", results_are_checked: "open", every_result_is_checked: "open" });
    const bad = await go("lean", native.counter); expect(said(bad).rounds_are_bounded).toBe("violated"); expect(bad).toMatchObject({ level: "proven", standing: "violated", tool: { name: "Lean 4", version: "4.15.0" } });
  }, 200_000);
  test("TLC finds the way around the check, step by step, and none where there is none", async () => {
    const good = await go("tla"), bad = await go("tla", native.counter);
    expect(good).toMatchObject({ level: "explored", standing: "holds" });
    expect(bad.standing).toBe("violated"); expect(bad.steps!.map((s) => s.words)).toEqual(["Builder has the Result", "Builder hands the Result to Lead", "Lead hands the Result to Person"]);
    expect(bad.output).toContain("Invariant Answer is violated"); expect(bad.output).not.toContain(dir);
  }, 200_000);
  test("OPA evaluates what was handed over, and Rego refuses what it cannot carry", async () => {
    expect(said(await go("rego", native.counter, { happened: true }))).toEqual({ results_are_checked: "violated", every_result_is_checked: "violated", nobody_checks_their_own_work: "holds" });
    const all = await go("rego", native.example, { statements }); expect(all).toMatchObject({ level: "made", standing: "unsupported" }); expect(all.words).toContain("nothing is weakened"); expect(all.files).toEqual([]);
  }, 60_000);
  test("Cedar and a file nobody checks are never called more than they are", async () => {
    expect(await go("cedar")).toMatchObject({ level: "well-formed", standing: "holds" }); expect(await go("gauge")).toMatchObject({ level: "made", standing: "made" });
    expect(await go("tla", native.example, { happened: true })).toMatchObject({ standing: "unsupported" });
  }, 60_000);
  test("the time of a check is for all of it, not for each step", async () => {
    // Every step says it used most of what it was given.
    const given: number[] = [], slow = { ...tools, run: async (id: string, args: readonly string[], o: any) => { given.push(o.seconds); await Bun.sleep(700); return tools.run(id, args, { ...o, seconds: 60 }); } } as typeof tools;
    const r = await verify(slow, dir, { subject: { kind: "pack", id: native.id }, subjectName: "Plan", target: "rego", by: "p", seconds: 1, flows: native.example, statements: statements.filter((s) => s.engines.includes("rego")), questions: [] });
    expect(r).toMatchObject({ standing: "stopped" }); expect(r.words).toContain("ran out"); expect(given.every((s, n) => n === 0 || s < given[n - 1]!)).toBe(true); expect(given.length).toBeLessThan(3);
  }, 30_000);
  test("a check that takes too long is stopped and settles nothing", async () => { expect(await go("lean", native.example, { seconds: 0.2 })).toMatchObject({ standing: "stopped" }); }, 60_000);
  test("what DomainForge offers and what is described here are the same", async () => { const t = await targetsOf(tools, dir); expect(t.engine).toMatch(/^0\.25\.[1-9]\d*$/); expect(t.targets.filter((x) => !x.described)).toEqual([]); expect(t.targets.length).toBe(31); });
});
