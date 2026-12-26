// Turns a model into another form and, where there is a real checker for that form, runs it and reads what it says. What
// was only made is never called checked, what was checked in bounds is never called proven, and a rule that a form cannot
// carry is reported as such instead of being left out.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { resourcePath } from "../resources.ts";
import { hashOf, seaOf } from "./pack.ts";
import { NoWall, ToolMissing, type Ran, type Toolbox } from "./tools.ts";
import type { CheckResult, Flow, Level, MadeFile, Proposition, Question, Standing, Statement, Subject, TraceStep } from "./types.ts";

export interface Target { readonly format: string; readonly title: string; readonly family: string; readonly says: string; readonly keeps: readonly string[]; readonly loses: readonly string[]; readonly check: "rego" | "cedar" | "tla" | "lean" | "alloy" | "kg" | "none"; readonly status?: string; readonly described: boolean }
let known: Promise<readonly Target[]> | undefined;
export const describedTargets = () => (known ??= readFile(resourcePath("assurance", "targets.json"), "utf8").then((t) => (JSON.parse(t) as { targets: Target[] }).targets.map((x) => ({ ...x, described: true }))));
/** What the installed DomainForge offers, with what is known about it. A form nobody described is still listed, and says so. */
export async function targetsOf(tools: Toolbox, scratch: string): Promise<{ readonly targets: readonly Target[]; readonly engine: string }> {
  const about = await describedTargets();
  await mkdir(scratch, { recursive: true });
  const help = await tools.run("domainforge", ["project", "--help"], { cwd: scratch, seconds: 10 }).catch(() => undefined);
  const says = new Map([...(/--format <FORMAT>\n([\s\S]*?)\n\n/.exec(help?.output ?? "")?.[1] ?? "").matchAll(/^ +- ([a-z][\w-]*)(?:: +(.*))?$/gm)].map((m) => [m[1]!, m[2] ?? ""])), said = [...says.keys()];
  if (!said.length) return { targets: about, engine: "" };
  const offered = about.filter((t) => said.includes(t.format)), rest = said.filter((f) => !about.some((t) => t.format === f) && f !== "proto");
  return { engine: (await tools.find("domainforge")).version || "unchecked version", targets: [...offered, ...rest.map((format): Target => ({ format, title: format, family: "Not described", says: says.get(format) || "DomainForge offers this form. What it keeps and loses is not described here yet.", keeps: [], loses: [], check: "none", described: false }))] };
}

export interface Work {
  readonly subject: Subject; readonly subjectName: string; readonly target: string; readonly by: string; readonly seconds: number;
  readonly flows?: readonly Flow[]; readonly statements: readonly Statement[]; readonly questions: readonly Question[];
  /** A model that was written by hand, used as it is. */
  readonly sea?: string; readonly pack?: string; readonly packHash?: string;
  /** The handovers are what happened, so a form that explores what could happen has nothing to say about them. */
  readonly happened?: boolean;
}
const KEEP_TEXT = 24_000, KEEP_ALL = 160_000, KEEP_OUTPUT = 64_000;
const digest = (v: string | Uint8Array): string => `sha256:${createHash("sha256").update(v).digest("hex")}`;

async function filesIn(dir: string): Promise<readonly MadeFile[]> {
  const out: MadeFile[] = []; let left = KEEP_ALL;
  for (const e of (await readdir(dir, { recursive: true, withFileTypes: true })).filter((x) => x.isFile()).sort((a, b) => a.name.localeCompare(b.name))) {
    const at = join(e.parentPath, e.name), path = relative(dir, at);
    if (/(^|\/)(\.lake|build|states|res)\//.test(path) || out.length >= 60) continue;
    const bytes = await readFile(at), text = bytes.includes(0) ? undefined : bytes.toString("utf8"), keep = text !== undefined && text.length <= Math.min(KEEP_TEXT, left);
    if (keep) left -= text.length;
    out.push({ path, bytes: bytes.length, hash: digest(bytes), ...(keep ? { text } : {}) });
  }
  return out;
}

interface Read { readonly level: Level; readonly standing: Standing; readonly words: string; readonly propositions?: readonly Proposition[]; readonly steps?: readonly TraceStep[]; readonly ran?: Ran; readonly tool?: string; readonly limits?: readonly string[] }
const TOOL_IDS: Readonly<Record<string, string>> = { OPA: "opa", Lean: "lean", TLC: "tlc", Alloy: "alloy", DomainForge: "domainforge" };
const stopped = (r: Ran, tool: string, level: Level): Read | undefined => (r.stopped ? { level, standing: "stopped", tool: TOOL_IDS[tool]!, ran: r, words: r.stopped === "time" ? `The time for this check ran out while ${tool} was working. Nothing is settled.` : `${tool} wrote too much and was stopped. Nothing is settled.` } : undefined);
const worst = (all: readonly Proposition[]): Standing => (all.some((p) => p.standing === "violated") ? "violated" : all.some((p) => p.standing === "unsupported") ? "unsupported" : all.some((p) => p.standing === "open") ? "open" : "holds");
const n = (count: number, one: string, many = `${one}s`): string => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

async function rego(tools: Toolbox, dir: string, w: Work): Promise<Read> {
  const bundle = join(dir, "bundle"), limits = ["A rule here is evaluated on the handovers it was given. It says nothing about others."];
  const tests = await tools.run("opa", ["test", bundle, join(dir, "tests")], { cwd: dir, seconds: w.seconds });
  const cut = stopped(tests, "OPA", "evaluated"); if (cut) return cut;
  if (tests.code !== 0) return { level: "evaluated", standing: "failed", tool: "opa", ran: tests, words: "The bundle's own tests do not pass, so its answer is not used." };
  await writeFile(join(dir, "input.json"), JSON.stringify({ facts: { flows: w.flows ?? [] } }));
  const r = await tools.run("opa", ["eval", "--format", "json", "--bundle", bundle, "--input", join(dir, "input.json"), "data.domainforge.policy.decision"], { cwd: dir, seconds: w.seconds });
  const late = stopped(r, "OPA", "evaluated"); if (late) return late;
  const value = (() => { try { return (JSON.parse(r.output) as { result?: { expressions: { value: { outcome: string; results: Record<string, string> } }[] }[] }).result?.[0]?.expressions[0]?.value; } catch { return undefined; } })();
  if (!value) return { level: "evaluated", standing: "failed", tool: "opa", ran: r, words: "OPA gave no answer." };
  const propositions = Object.entries(value.results).map(([id, said]): Proposition => { const s = w.statements.find((x) => id.endsWith(`::${x.id}`)); return { id: s?.id ?? id, title: s?.title ?? id, standing: said === "true" ? "holds" : said === "false" ? "violated" : "open", words: said === "true" ? "True for these handovers" : said === "false" ? "Not true for these handovers" : "A fact it needs is missing" }; });
  return { level: "evaluated", standing: worst(propositions), tool: "opa", ran: { ...r, output: `$ opa test\n${tests.output}\n$ opa eval data.domainforge.policy.decision\n${r.output}`, ms: tests.ms + r.ms, bytes: tests.bytes + r.bytes }, propositions, limits, words: `OPA evaluated ${n(propositions.length, "rule")} on ${n(w.flows?.length ?? 0, w.happened ? "recorded handover" : "handover")}.` };
}

/** `lake build` accepts a proof only when it is one. What each proof rests on is asked afterwards, so a gap cannot hide in it. */
async function lean(tools: Toolbox, dir: string, w: Work): Promise<Read> {
  await rm(join(dir, "lean-toolchain"), { force: true });
  const source = await readFile(join(dir, "DomainForge/Policies.lean"), "utf8"), stubs = await readFile(join(dir, "Obligations/Stubs.lean"), "utf8").catch(() => "");
  const proofs = [...source.matchAll(/theorem policy_(\w+?)_(holds|violated)\b/g)].map((m) => ({ id: m[1]!, end: m[2] as "holds" | "violated" })), open = [...stubs.matchAll(/theorem obligation_(\w+)/g)].map((m) => m[1]!);
  const build = await tools.run("lean", ["build"], { cwd: dir, seconds: w.seconds });
  const cut = stopped(build, "Lean", "proven"); if (cut) return cut;
  if (build.code !== 0) return { level: "proven", standing: "failed", tool: "lean", ran: build, words: "Lean does not accept the file. Nothing is proven." };
  let ran = build; const rests = new Map<string, string>();
  if (proofs.length) {
    await writeFile(join(dir, "Rests.lean"), `import DomainForge.Policies\n${proofs.map((p) => `#print axioms DomainForge.policy_${p.id}_${p.end}`).join("\n")}\n`);
    const r = await tools.run("lean", ["env", "lean", "Rests.lean"], { cwd: dir, seconds: w.seconds });
    const late = stopped(r, "Lean", "proven"); if (late) return late;
    if (r.code !== 0) return { level: "proven", standing: "failed", tool: "lean", ran: r, words: "What the proofs rest on could not be read. Nothing is taken as proven." };
    for (const m of r.output.matchAll(/'DomainForge\.policy_(\w+?)_(?:holds|violated)' (does not depend on any axioms|depends on axioms: \[([^\]]*)\])/g)) rests.set(m[1]!, m[3] ?? "");
    ran = { ...build, output: `$ lake build\n${build.output}\n$ lean Rests.lean\n${r.output}`, ms: build.ms + r.ms, bytes: build.bytes + r.bytes };
  }
  const title = (id: string) => w.statements.find((s) => s.id === id)?.title ?? id;
  const propositions: Proposition[] = [
    ...proofs.map((p): Proposition => { const on = rests.get(p.id); return on === undefined || /sorry/i.test(on) ? { id: p.id, title: title(p.id), standing: "open", words: "What the proof rests on could not be confirmed" } : { id: p.id, title: title(p.id), standing: p.end, words: `${p.end === "holds" ? "Proven for every flow in the model" : "Proven not to hold: at least one flow breaks it"}${on ? `, resting on ${on}` : ", resting on no assumptions"}` }; }),
    ...open.map((id): Proposition => ({ id, title: title(id), standing: "open", words: "Not proven. DomainForge cannot write this rule as something Lean can decide, so it stays an open obligation." })),
  ];
  const held = propositions.filter((p) => p.standing === "holds").length, broken = propositions.filter((p) => p.standing === "violated").length, left = propositions.length - held - broken;
  return { level: "proven", standing: propositions.length ? worst(propositions) : "open", tool: "lean", ran, propositions, limits: ["A proof is about the model as written. Whether the world matches the model is a separate question."], words: propositions.length ? [held && `${held} proven`, broken && `${broken} proven false`, left && `${left} left open`].filter(Boolean).join(", ") + "." : "There is no rule here for Lean to prove." };
}

const lit = (s: string): string => s.replace(/[^A-Za-z0-9_]/g, "_");
const unq = (s: string): string => s.replace(/^"|"$/g, "");
/** `(A :> B @@ C :> D)` as a table. TLC writes a function this way. */
const table = (state: string): Record<string, string> => Object.fromEntries([...(/holder = \(([^)]*)\)/.exec(state)?.[1] ?? "").split("@@")].flatMap((x) => { const [k, v] = x.split(":>").map((y) => unq(y.trim())); return k && v ? [[k, v]] : []; }));

/** Asks of every order things can happen in: does this ever arrive without having passed someone who checks? */
export function questionModule(module: string, q: Question, flows: readonly Flow[], names: ReadonlyMap<string, string>): { readonly text: string; readonly makers: readonly string[]; readonly through: readonly string[] } | undefined {
  const id = (v: string) => names.get(v), given = new Set(flows.filter((f) => f.resource === "Objective").map((f) => f.to)), leads = new Set(flows.filter((f) => f.resource === "Objective").map((f) => f.from)), checks = new Set(flows.filter((f) => f.resource === "Check").map((f) => f.from));
  const through = q.through === "whoever sends a Check" ? [...checks] : [q.through].filter((x) => names.has(x));
  const makers = [...given].filter((x) => !checks.has(x) && !leads.has(x)), from = makers.length ? makers : [...given].filter((x) => !checks.has(x));
  if (!id(q.resource) || !id(q.reaches) || !from.length) return undefined;
  const set = (v: readonly string[]) => `{${v.map(id).join(", ")}}`;
  return { makers: from, through, text: `---- MODULE Question ----
EXTENDS ${module}
\\* ${q.title}
\\* The model DomainForge made, followed from whoever makes the ${q.resource}, with a note of everyone it has passed.
VARIABLE passed
QInit == /\\ holder \\in {[r \\in Resources |-> IF r = ${id(q.resource)} THEN m ELSE ${id(q.reaches)}] : m \\in ${set(from)}}
         /\\ passed = {holder[${id(q.resource)}]}
QNext == Next /\\ passed' = passed \\cup {holder'[${id(q.resource)}]}
QSpec == QInit /\\ [][QNext]_<<holder, passed>>
Answer == holder[${id(q.resource)}] = ${id(q.reaches)} => passed \\cap ${set(through)} /= {}
====
` };
}
async function tla(tools: Toolbox, dir: string, w: Work): Promise<Read> {
  const cfg = (await readdir(dir)).find((x) => x.endsWith(".cfg"));
  if (!cfg) return { level: "explored", standing: "failed", words: "DomainForge wrote no model to explore." };
  const module = cfg.slice(0, -4), config = await readFile(join(dir, cfg), "utf8"), offered = new Set([...config.matchAll(/^(\w+) = /gm)].map((m) => m[1]!));
  const words = new Set((w.flows ?? []).flatMap((f) => [f.resource, f.from, f.to])), names = new Map([...words].filter((x) => offered.has(lit(x))).map((x) => [x, lit(x)])), said = new Map([...names].map(([k, v]) => [v, k]));
  const run = async (name: string, settings: string, extra: readonly string[]) => { await writeFile(join(dir, `${name}.run.cfg`), settings); return tools.run("tlc", ["tlc2.TLC", "-tool", "-workers", "1", ...extra, "-config", `${name}.run.cfg`, name], { cwd: dir, seconds: w.seconds }); };
  const count = (r: Ran) => /([\d,]+) states generated, ([\d,]+) distinct states found/.exec(r.output)?.[2] ?? "0", all: string[] = [], out: Proposition[] = [];
  let ms = 0, bytes = 0, steps: readonly TraceStep[] | undefined;
  const asked = w.questions.map((q) => ({ q, made: questionModule(module, q, w.flows ?? [], names) }));
  for (const { q, made } of asked.length ? asked : [{ q: undefined, made: undefined }]) {
    if (q && !made) { out.push({ id: q.id, title: q.title, standing: "open", words: "The model has nobody who makes this, so there is nothing to follow." }); continue; }
    if (made) await writeFile(join(dir, "Question.tla"), made.text);
    const r = made ? await run("Question", config.replace(/^SPECIFICATION.*$/m, "SPECIFICATION QSpec").replace(/^INVARIANT.*$/m, "INVARIANTS TypeInvariant Answer"), ["-deadlock"]) : await run(module, config, ["-deadlock"]);
    all.push(`$ tlc ${q?.id ?? module}\n${r.output}`); ms += r.ms; bytes += r.bytes;
    const cut = stopped(r, "TLC", "explored"); if (cut) return { ...cut, ran: { ...r, output: all.join("\n") } };
    const id = q?.id ?? "types", title = q?.title ?? "Everything is always held by someone";
    if (/Invariant \w+ is violated/.test(r.output)) {
      const states = [...r.output.matchAll(/STARTMSG 2217:4 @!@!@\n(\d+): ([\s\S]*?)\n\n?@!@!@ENDMSG/g)].map((m) => ({ n: Number(m[1]), held: Object.fromEntries(Object.entries(table(m[2]!)).map(([k, v]) => [said.get(k) ?? k, said.get(v) ?? v])) }));
      const path = states.map((s, i): TraceStep => { const last = states[i - 1], what = last && Object.keys(s.held).find((k) => s.held[k] !== last.held[k]); return what ? { ...s, moved: { what, from: last.held[what]!, to: s.held[what]! }, words: `${last.held[what]} hands the ${what} to ${s.held[what]}` } : { ...s, words: q ? `${s.held[q.resource]} has the ${q.resource}` : "The start" }; });
      if (!steps) steps = path;
      out.push({ id, title, standing: "violated", words: `Yes. TLC found a way in ${n(Math.max(0, path.length - 1), "step")}.` });
    } else if (/No error has been found/.test(r.output)) out.push({ id, title, standing: "holds", words: q ? `No. None of the ${count(r)} states it can be in allows it.` : `True in all ${count(r)} states.` });
    else return { level: "explored", standing: "failed", tool: "tlc", ran: { ...r, output: all.join("\n") }, words: "TLC could not finish, so there is no answer." };
  }
  return { level: "explored", standing: worst(out), tool: "tlc", ran: { code: 0, output: all.join("\n"), bytes, ms }, propositions: out, ...(steps ? { steps } : {}), limits: ["Every order of the handovers in this model was tried. Quantities and rules are not part of it."], words: out.some((p) => p.standing === "violated") ? "There is a way for this to go wrong." : `Every state was looked at, and ${out.every((p) => p.standing === "holds") ? "none breaks it" : "some questions stay open"}.` };
}

async function alloy(tools: Toolbox, dir: string, w: Work): Promise<Read> {
  const file = (await readdir(dir)).find((x) => x.endsWith(".als"))!;
  const r = await tools.run("alloy", ["exec", "-f", "-t", "json", "-o", "res", file], { cwd: dir, seconds: w.seconds });
  const cut = stopped(r, "Alloy", "explored"); if (cut) return cut;
  const found = /\bSAT\b/.test(r.output.replace(/UNSAT/g, "")), none = /\bUNSAT\b/.test(r.output);
  if (!found && !none) return { level: "explored", standing: "failed", tool: "alloy", ran: r, words: "Alloy gave no answer." };
  return { level: "explored", standing: found ? "holds" : "violated", tool: "alloy", ran: r, limits: ["Alloy looks at a small number of each thing. An example shows that the model can exist, not that it is right.", "Policies are not part of this form."], propositions: [{ id: "consistent", title: "The model does not contradict itself", standing: found ? "holds" : "violated", words: found ? "Alloy found an example of it" : "Alloy found none within its bounds" }], words: found ? "The model can exist." : "No example of this model was found within the bounds." };
}

interface Cedar { validate(v: object): { type: string; validationErrors?: readonly { readonly error: { readonly message: string } }[]; errors?: readonly { readonly message: string }[] }; getCedarVersion(): string }
async function cedar(tools: Toolbox, dir: string): Promise<Read> {
  const at = await tools.find("cedar"); if (!at.path) throw new ToolMissing("Cedar");
  const mod = await import(pathToFileURL(at.path).href) as { default?: Cedar } & Cedar, engine = mod.default ?? mod, began = performance.now();
  const schema = JSON.parse(await readFile(join(dir, "schema.cedarschema.json"), "utf8")), staticPolicies = await readFile(join(dir, "policies.cedar"), "utf8"), said = engine.validate({ schema, policies: { staticPolicies } } as never), wrong = [...(said.validationErrors ?? []).map((e) => e.error.message), ...(said.errors ?? []).map((e) => e.message)];
  const output = JSON.stringify(said, null, 2);
  return { level: "well-formed", standing: said.type === "success" && !wrong.length ? "holds" : "violated", tool: "cedar", ran: { code: 0, output, bytes: output.length, ms: Math.round(performance.now() - began) }, limits: ["The rules are not in this form. It permits everything the schema can name, so it must not be used to guard anything."], propositions: [{ id: "valid", title: "The policy fits its schema", standing: wrong.length ? "violated" : "holds", words: wrong[0] ?? `Validated by Cedar ${engine.getCedarVersion()}` }], words: wrong.length ? "Cedar does not accept it." : "Cedar accepts it. This is about its form, not about what it allows." };
}
async function graph(tools: Toolbox, dir: string, w: Work): Promise<Read> {
  const file = (await readdir(dir)).find((x) => x.endsWith(".ttl")); if (!file) return { level: "made", standing: "made", words: "The graph was made. There is no Turtle file to validate." };
  const r = await tools.run("domainforge", ["validate-kg", file], { cwd: dir, seconds: w.seconds });
  // A build without its validator cannot say either way.
  if (/requires '\w+' feature/.test(r.output)) return { level: "made", standing: "made", tool: "domainforge", ran: r, words: "The graph was made. This build of DomainForge has no graph validator, so nothing checked it." };
  return stopped(r, "DomainForge", "well-formed") ?? { level: "well-formed", standing: r.code === 0 ? "holds" : "violated", tool: "domainforge", ran: r, propositions: [{ id: "shapes", title: "The graph fits its shapes", standing: r.code === 0 ? "holds" : "violated", words: r.code === 0 ? "Validated by DomainForge" : "Validation failed" }], words: r.code === 0 ? "The graph fits its shapes. This is about its form." : "The graph does not fit its shapes." };
}

/** One end for the whole check: each step gets what is left, however many steps there are. */
const until = (tools: Toolbox, seconds: number): Toolbox => {
  const end = performance.now() + seconds * 1_000;
  return { ...tools, run: async (id, args, o) => { const left = (end - performance.now()) / 1_000; return left <= 0 ? { code: null, output: "", bytes: 0, ms: 0, stopped: "time" } : tools.run(id, args, { ...o, seconds: Math.min(o.seconds, left) }); } };
};

export async function verify(all: Toolbox, scratch: string, w: Work): Promise<CheckResult> {
  const tools = until(all, w.seconds);
  const at = new Date().toISOString(), began = performance.now(), target = (await describedTargets()).find((t) => t.format === w.target);
  const model = w.sea ?? seaOf(w.subjectName, w.flows ?? [], w.statements);
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(scratch, "check-")), dir = join(root, "out");
  const end = (r: Read, files: readonly MadeFile[], version = "", hash?: string, title = ""): CheckResult => {
    const output = (r.ran?.output ?? "").replaceAll(root, "."), bytes = r.ran?.bytes ?? output.length;
    return { id: randomUUID(), subject: w.subject, subjectName: w.subjectName, ...(w.pack ? { pack: w.pack, packHash: w.packHash } : {}), target: w.target, level: r.level, standing: r.standing, words: r.words, propositions: r.propositions ?? [], ...(r.steps ? { steps: r.steps } : {}), ...(title ? { tool: { name: title, version, ...(hash ? { hash } : {}) } } : {}),
      model, modelHash: hashOf(model), files, output: output.length > KEEP_OUTPUT ? `${output.slice(0, KEEP_OUTPUT)}\n… ${(output.length - KEEP_OUTPUT).toLocaleString("en-US")} more characters` : output, outputBytes: bytes, outputHash: digest(output), ...(w.happened ? { facts: { flows: w.flows ?? [] } } : {}), at, ms: Math.round(performance.now() - began), by: w.by, limits: [...(r.limits ?? []), ...(target?.loses.length ? [`Not carried over: ${target.loses.join("; ")}.`] : [])] };
  };
  const answer = async (r: Read, files: readonly MadeFile[]): Promise<CheckResult> => { const t = r.tool ? await tools.find(r.tool) : undefined; return end(r, files, t?.version || (t ? "unchecked version" : ""), t?.hash, t?.title); };
  try {
    if (w.happened && ["tla", "alloy"].includes(target?.check ?? "")) return end({ level: "made", standing: "unsupported", words: `${target!.title} looks at what could happen. This already happened, so use Rego on what was recorded.` }, []);
    await writeFile(join(root, "model.sea"), model);
    const made = await tools.run("domainforge", ["project", "--format", w.target, "model.sea", "out"], { cwd: root, seconds: Math.min(30, w.seconds) });
    const slow = stopped(made, "DomainForge", "made"); if (slow) return await answer(slow, []);
    if (made.code !== 0) {
      // DomainForge refuses rather than drops: its own words say which rule, and those are what is shown.
      const said = made.output.replaceAll(root, ".").trim(), rule = /policy '(?:[\w-]+::)*(\w+)' (.+)/.exec(said), cannot = /\b(?:unrepresentable|CELL002|OSH\d|unsupported|[A-Z]{3}\d{3})\b/.test(said), title = w.statements.find((s) => s.id === rule?.[1])?.title;
      return await answer({ level: "made", standing: cannot ? "unsupported" : "failed", tool: "domainforge", ran: { ...made, output: said }, propositions: rule ? [{ id: rule[1]!, title: title ?? rule[1]!, standing: "unsupported", words: rule[2]! }] : [], words: cannot ? `${target?.title ?? w.target} cannot carry this${title ? `: “${title}”` : ""}. Nothing was made, so nothing is weakened.` : "DomainForge could not read or turn this model." }, []);
    }
    if (!(await stat(dir).then((s) => s.isDirectory(), () => false))) { const only = await readFile(dir); await rm(dir); await mkdir(dir); await writeFile(join(dir, w.target === "kg" ? "model.ttl" : `model.${/^\s*[{[]/.test(only.toString("utf8")) ? "json" : "txt"}`), only); }
    const files = await filesIn(dir);
    const check = target?.check ?? "none";
    if (check === "none") return await answer({ level: "made", standing: "made", tool: "domainforge", ran: made, words: `${n(files.length, "file")} made. Nothing here checks this form.` }, files);
    const read = { rego, lean, tla, alloy, cedar: (t: Toolbox, d: string) => cedar(t, d), kg: graph }[check];
    const result = await read(tools, dir, w);
    return await answer(result, check === "tla" ? await filesIn(dir) : files);
  } catch (error) {
    if (error instanceof ToolMissing) return end({ level: "made", standing: "unavailable", words: `${error.message} Install it, and run this again. Nothing is settled.` }, await filesIn(dir).catch(() => []));
    if (error instanceof NoWall) return end({ level: "made", standing: "unavailable", words: `${error.message} Nothing is settled.` }, []);
    return end({ level: "made", standing: "failed", words: `It could not be run: ${(error instanceof Error ? error.message : String(error)).replaceAll(root, ".").slice(0, 300)}` }, []);
  } finally { await rm(root, { recursive: true, force: true }); }
}
