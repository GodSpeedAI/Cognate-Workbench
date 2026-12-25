// `assurance.*`: which rules are in force where, what they said, and what was checked. A rule can hold an action up or
// refuse it; it can never allow what another check refuses. Only a person changes what is in force. Anyone may suggest a
// change, and whoever suggested it cannot be the one who accepts it.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Json } from "@godspeedai/cognate-events";
import type { Component, HandlerContext, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { AGENT_CONFIG } from "../agents/agentConfig.ts";
import { ask, clashes, decide, inForce, softens, strictest, folder } from "../assurance/decide.ts";
import { assessmentResults, componentDefinition, OSCAL_VERSION } from "../assurance/oscal.ts";
import { authorityPack, comparePacks, hashOf, packKey, readPack, seaOf, shippedPacks } from "../assurance/pack.ts";
import { standingOf, type CheckRow, type Records } from "../assurance/standing.ts";
import type { Toolbox } from "../assurance/tools.ts";
import { DEFAULT_BUDGET, MODES, SCOPES, type Asked, type Attestation, type Budget, type Change, type CheckResult, type FactValue, type Flow, type Install, type Pack, type Place, type Proposal, type Scalar, type Scope, type Statement, type Subject, type Verdict } from "../assurance/types.ts";
import { targetsOf, verify, type Target } from "../assurance/verify.ts";
import { recordedFlows, rootOf, teamFlows } from "../assurance/work.ts";
import type { ExpertState } from "../experts/types.ts";
import { requireOperator } from "../workbench/operatorGuard.ts";

export const ASSURANCE_CAPABILITY_IDS = ["assurance.overview", "assurance.pack", "assurance.targets", "assurance.check", "assurance.try", "assurance.impact", "assurance.replay", "assurance.model", "assurance.propose", "assurance.change", "assurance.decide", "assurance.attest", "assurance.budget", "assurance.tool", "assurance.verify", "assurance.test", "assurance.export", "assurance.gate"] as const;
/** What an agent may call: reading, suggesting, and being asked at the gate. */
export const ASSURANCE_OPERATOR_IDS: readonly string[] = ["assurance.change", "assurance.decide", "assurance.attest", "assurance.budget", "assurance.tool", "assurance.verify", "assurance.test", "assurance.export"];
type Name = (typeof ASSURANCE_CAPABILITY_IDS)[number];
interface PackRow { readonly id: string; readonly version: string; readonly hash: string; readonly title: string; readonly at: string; readonly by: string; readonly runId: string }
interface DecisionRow { readonly decisionId: string; readonly recordedAt: string; readonly point: string; readonly outcome: string; readonly reason: string; readonly capability: string; readonly actorId: string; readonly assurance?: { readonly verdict: Verdict; readonly assignmentId?: string; readonly sessionId?: string } }
/** Files that say who may do what. Those who work under them do not change them. */
const RULE_FILES = /(?:^|[\s"'=/])(?:\.sea-forge|\.cognate\/(?:policy|assurance)|(?:[\w./-]*\/)?active-policy\.json|(?:[\w./-]*\/)?containment\.json|assurance\/(?:packs|controls)|CODEOWNERS|[\w.-]+\.governance-pack\.json)(?:$|[\s"'/;,)])/;
const named = (v: unknown): readonly string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(named) : v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => (/^(?:file_?)?path$|^move_path$|^file$/i.test(k) ? named(x) : /[/.\\]/.test(k) ? [k] : [])) : []);
export const touchesRules = (tool: string, args: Record<string, unknown>): boolean | undefined => {
  // A change can name several files. All of them count, wherever the agent lists them.
  if (tool === "edit") { const all = [args.file_path, args.path, args.files, args.paths, args.changes].flatMap(named); return all.length ? all.some((x) => RULE_FILES.test(x)) : undefined; }
  const said = tool === "bash" || tool === "terminal" ? args.command : tool === "run_code" ? args.code : undefined;
  return typeof said === "string" ? RULE_FILES.test(said) : undefined;
};
const words = (v: unknown, what: string, max = 2_000): string => { if (typeof v !== "string" || !v.trim()) throw new Error(`Say ${what}.`); return v.trim().slice(0, max); };

/** Puts a step to the packs in force. The facts come from here and from records, never from whoever acts. */
export type Judge = (step: Record<string, unknown>, caller: Caller) => Promise<{ readonly verdict: Verdict | null }>;

export function assuranceComponent(options: {
  readonly getService: () => RuntimeService; readonly systemCaller: Caller; readonly tools: Toolbox; readonly scratch: string;
  readonly contained: (worldId: string) => Promise<boolean | undefined>; /** An outside agent answers this session, and works on a copy in a sandbox. */ readonly sandboxed: (sessionId: string) => Promise<boolean>; readonly semanticRefs: Readonly<Record<string, SemanticRef | undefined>>;
}): Component & { readonly judge: Judge } {
  let judge: Judge = async () => ({ verdict: null });
  const contracts = ASSURANCE_CAPABILITY_IDS.map((name) => ({ id: name, version: "1.0.0", semanticRef: options.semanticRefs[name] })), { tools } = options;
  const record = async (type: string, payload: unknown): Promise<string> => {
    const service = options.getService(), { runId } = await service.startRun(options.systemCaller, { agent: AGENT_CONFIG, input: { kind: "workbench.recorded", events: [{ type, payload }] } as unknown as Json, idempotencyKey: randomUUID() });
    for (let i = 0; i < 800; i++) {
      const run = await service.getRun(options.systemCaller, { runId });
      if (run.status === "completed") return runId;
      if (run.status === "failed" || run.status === "cancelled") throw new Error("This could not be recorded, so it did not happen.");
      await new Promise((go) => setTimeout(go, 15));
    }
    throw new Error("It is not known yet whether this was recorded. Reload before you try again.");
  };
  /** The view that rules are read from follows the log a moment later. A change is done once that view has it, so no step after it is judged by the rules before it. */
  const readable = async (runId: string): Promise<void> => {
    let at = 0;
    for await (const e of options.getService().events(options.systemCaller, { runId })) if (e.eventType === "workbench.assurance.recorded") at = e.position;
    for (let i = 0; i < 800; i++) {
      if (at && ((await options.getService().readProjection(options.systemCaller, { name: "workbench" })).checkpoint?.position ?? 0) >= at) return;
      await new Promise((go) => setTimeout(go, 15));
    }
    throw new Error("This was recorded, but it does not show yet. Reload before you go on.");
  };
  /** What is large is kept whole in the log first. The page then gets a short row that says where to read it. */
  const keep = async (kind: string, id: string, value: object | null, whole?: object): Promise<void> => {
    const runId = whole ? await record("workbench.assurance.kept", { kind, id, whole }) : undefined;
    await readable(await record("workbench.assurance.recorded", { kind, id, value: value && runId ? { ...value, runId } : value }));
  };
  const whole = async <T,>(caller: Caller, runId: string): Promise<T> => {
    for await (const e of options.getService().events(caller, { runId })) if (e.eventType === "workbench.assurance.kept") return (e.payload as unknown as { whole: T }).whole;
    throw new Error("This is no longer in the records.");
  };
  let shipped: Promise<readonly Pack[]> | undefined, offered: Promise<{ targets: readonly Target[]; engine: string }> | undefined, line: Promise<unknown> = Promise.resolve();
  const ours = () => (shipped ??= shippedPacks()), held = new Map<string, Pack>();

  interface State { readonly rows: readonly { readonly key: string; readonly value: Json }[]; readonly installs: readonly Install[]; readonly packs: readonly PackRow[]; readonly proposals: readonly Proposal[]; readonly checks: readonly CheckRow[]; readonly tests: readonly { readonly at: string; readonly ms: number }[]; readonly attestations: readonly Attestation[]; readonly budget: Budget; readonly decisions: readonly DecisionRow[] }
  const read = async (caller: Caller): Promise<State> => {
    const rows = (await options.getService().readProjection(caller, { name: "workbench" })).rows as State["rows"], of = <T,>(kind: string) => rows.flatMap((r) => (r.key.startsWith(`assurance/${kind}/`) ? [r.value as unknown as T] : []));
    return { rows, installs: of("install"), packs: of("pack"), proposals: of("proposal"), attestations: of("attestation"), tests: of("test"), budget: of<Budget>("budget")[0] ?? DEFAULT_BUDGET, checks: of<CheckRow>("check").sort((a, b) => b.at.localeCompare(a.at)),
      decisions: rows.flatMap((r) => (r.key.startsWith("decision/") && (r.value as unknown as DecisionRow).assurance ? [r.value as unknown as DecisionRow] : [])).sort((a, b) => b.recordedAt.localeCompare(a.recordedAt)) };
  };
  const experts = async (caller: Caller): Promise<ExpertState | undefined> => (await options.getService().readProjection(caller, { name: "experts" })).rows.find((r) => r.key === "current")?.value as unknown as ExpertState | undefined;
  /** One version of a pack: from the log when it was ever in force, otherwise from what came along. */
  const packOf = async (caller: Caller, s: State, id: string, version: string): Promise<Pack | undefined> => {
    const key = `${id}@${version}`, row = s.packs.find((p) => packKey(p) === key), had = held.get(`${row?.hash ?? "new"}/${key}`);
    if (had) return had;
    const p = row ? readPack(await whole<Pack>(caller, row.runId)) : (await ours()).find((x) => packKey(x) === key);
    // Its content is compared with the hash decisions name. A pack that is not what it was is not used.
    if (p && row && hashOf(p) !== row.hash) return undefined;
    if (p && row) held.set(`${row.hash}/${key}`, p);
    return p;
  };
  const inUse = async (caller: Caller, s: State): Promise<ReadonlyMap<string, Pack>> => new Map((await Promise.all([...new Set(s.installs.map(packKey))].map(async (key) => { const at = key.lastIndexOf("@"), p = await packOf(caller, s, key.slice(0, at), key.slice(at + 1)); return p ? [[key, p] as const] : []; }))).flat());
  const spent = (s: State): number => { const day = new Date().toISOString().slice(0, 10); return Math.round([...s.checks, ...s.tests].filter((c) => c.at.startsWith(day)).reduce((n, c) => n + c.ms, 0) / 1000); };
  const readScope = async (caller: Caller, raw: unknown): Promise<Scope> => {
    const v = (raw ?? {}) as Scope;
    if (!SCOPES.includes(v.kind)) throw new Error("Choose where this should count.");
    if (v.kind === "organization") return { kind: v.kind, ref: "*", name: "Everywhere" };
    const ref = words(v.ref, "where this should count", 1_000), state = v.kind === "team" || v.kind === "expert" ? await experts(caller) : undefined;
    if (v.kind === "team" && !state?.teams[ref]) throw new Error("There is no such team.");
    if (v.kind === "expert" && !state?.experts[ref]) throw new Error("There is no such expert.");
    const name = v.kind === "team" ? state!.teams[ref]!.name : v.kind === "expert" ? state!.experts[ref]!.name : typeof v.name === "string" ? v.name.slice(0, 120) : ref;
    return { kind: v.kind, ref: v.kind === "project" ? folder(ref) : ref, name };
  };
  /** Reads a change someone sent and says in words what it would do. Nothing is changed yet. */
  const plan = async (caller: Caller, s: State, raw: unknown, by: string): Promise<{ readonly change: Change; readonly effect: string; readonly apply: () => Promise<unknown> }> => {
    const c = (raw ?? {}) as Change, at = new Date().toISOString();
    if (c.kind === "pack") {
      const p = readPack(c.pack), had = await packOf(caller, s, p.id, p.version);
      if (had && hashOf(had) !== hashOf(p)) throw new Error(`Version ${p.version} of this pack is already known with other content. Give yours a new version.`);
      return { change: { kind: "pack", pack: p }, effect: `Adds ${p.title} ${p.version} to the library. Nothing is in force until it is installed.`, apply: () => keepPack(p, by, s) };
    }
    if (c.kind === "remove") {
      const i = s.installs.find((x) => x.id === c.installId); if (!i) throw new Error("That is not in force.");
      return { change: { kind: "remove", installId: i.id }, effect: `Takes ${packKey(i)} out of force at “${i.scope.name ?? i.scope.kind}”.`, apply: () => keep("install", i.id, null) };
    }
    if (c.kind !== "install") throw new Error("This change cannot be read.");
    if (!MODES.includes(c.mode)) throw new Error("Choose whether it notes, asks or refuses.");
    const p = await packOf(caller, s, String(c.packId), String(c.version)); if (!p) throw new Error("There is no such pack.");
    const scope = await readScope(caller, c.scope), off = [...new Set(Array.isArray(c.off) ? c.off.map(String) : [])].sort(), profile = c.profile || p.profiles[0]!.id;
    if (off.some((x) => !p.controls.some((k) => k.id === x))) throw new Error("A control that was switched off is not in this pack.");
    if (!p.profiles.some((x) => x.id === profile)) throw new Error("Choose who this applies to.");
    const no = softens({ packId: p.id, scope, mode: c.mode, off }, s.installs); if (no) throw new Error(no);
    const had = s.installs.find((i) => i.packId === p.id && i.scope.kind === scope.kind && i.scope.ref === scope.ref);
    const install: Install = { id: had?.id ?? randomUUID(), packId: p.id, version: p.version, hash: hashOf(p), scope, mode: c.mode, mandatory: c.mandatory === true, off, profile, by, at };
    const does = { audit: "write down what it would have said", approval: "ask a person", enforce: "refuse" }[c.mode];
    return { change: { kind: "install", packId: p.id, version: p.version, scope, mode: c.mode, mandatory: install.mandatory, off, profile }, effect: `${had ? (had.version === p.version ? "Changes" : `Moves from ${had.version} to`) : "Puts"} ${p.title} ${p.version}${had ? "" : " in force"} at “${scope.name}”. Where a rule is broken it will ${does}.${install.mandatory ? " Nothing further in can soften it." : ""}${off.length ? ` Switched off: ${off.join(", ")}.` : ""}`,
      apply: async () => { await keepPack(p, by, s); await keep("install", install.id, install); return { install }; } };
  };
  const keepPack = async (p: Pack, by: string, s: State): Promise<void> => {
    if (s.packs.some((x) => packKey(x) === packKey(p))) return;
    await keep("pack", packKey(p), { id: p.id, version: p.version, hash: hashOf(p), title: p.title, at: new Date().toISOString(), by }, p);
  };

  return {
    judge: (i, caller) => judge(i, caller),
    id: "workbench:assurance", provides: contracts,
    activate(fiber) {
      const provide = (name: Name, work: (input: Record<string, any>, caller: Caller, ctx: HandlerContext) => Promise<unknown>) => fiber.provide(contracts.find((c) => c.id === name)!, async (raw, ctx) => work((raw ?? {}) as Record<string, any>, { actor: ctx.actor, tenant: ctx.tenant ?? "local" }, ctx));
      const person = (ctx: HandlerContext, what: string) => requireOperator(ctx, what, async (event) => { await record(event.type, event.payload); });
      const records = async (caller: Caller, s: State): Promise<Records> => {
        const state = await experts(caller), last = Object.values(state?.assignments ?? {}).filter((a) => a.handoff && !a.parentId).map((a) => ({ a, at: state!.conversations[a.conversationId]?.updatedAt ?? "" })).sort((x, y) => y.at.localeCompare(x.at))[0];
        const out = s.rows.filter((r) => r.key.startsWith("trajectory-export/")).map((r) => r.value as unknown as { id: string; at: string }).sort((a, b) => b.at.localeCompare(a.at))[0];
        return { checks: s.checks, attestations: s.attestations, decisions: s.decisions.map((d) => ({ id: d.decisionId, at: d.recordedAt, words: d.reason, controls: d.assurance!.verdict.findings.flatMap((f) => f.control ?? []) })), ...(last?.at ? { work: { ref: `assignment:${last.a.id}`, at: last.at, title: last.a.purpose.slice(0, 120) } } : {}), ...(out ? { exported: { ref: out.id, at: out.at } } : {}) };
      };

      provide("assurance.overview", async (input, caller) => {
        const s = await read(caller), packs = await inUse(caller, s), r = await records(caller, s), now = Date.now();
        const installed = s.installs.map((i) => {
          const p = packs.get(packKey(i)); if (!p) return { ...i, title: i.packId, kind: "", summary: "", missing: true, limits: [], sources: [], controls: [], requirements: [] };
          const applies = p.requirements.map((q) => ({ ...q, applies: !q.profiles?.length || q.profiles.includes(i.profile) })), controls = p.controls.map((c) => standingOf(p, i, c, r, now));
          return { ...i, title: p.title, kind: p.kind, summary: p.summary, limits: p.limits, sources: p.sources, controls, requirements: applies.map((q) => ({ id: q.id, title: q.title, coverage: q.applies ? q.coverage : "inapplicable", controls: q.controls, why: q.why, ...(q.from ? { from: q.from } : {}), ...(q.until ? { until: q.until } : {}), ...(q.url ? { url: q.url } : {}) })) };
        });
        return { installed, clashes: clashes(s.installs, packs), proposals: s.proposals.filter((p) => p.state === "waiting"), decided: s.proposals.filter((p) => p.state !== "waiting").slice(-20), checks: s.checks.slice(0, 60),
          decisions: s.decisions.filter((d, n) => n < 60 || d.decisionId === input.decision).map((d) => ({ id: d.decisionId, at: d.recordedAt, outcome: d.outcome, words: d.reason, action: d.capability, by: d.actorId, assignmentId: d.assurance!.assignmentId, sessionId: d.assurance!.sessionId, findings: d.assurance!.verdict.findings.map(({ trace: _t, ...f }) => f), facts: d.assurance!.verdict.facts })),
          library: [...await ours(), ...(await Promise.all(s.packs.map((x) => packOf(caller, s, x.id, x.version)))).filter((x): x is Pack => !!x)].filter((p, n, all) => all.findIndex((x) => packKey(x) === packKey(p)) === n).map((p) => ({ id: p.id, version: p.version, title: p.title, kind: p.kind, summary: p.summary, hash: hashOf(p), profiles: p.profiles, controls: p.controls.map((c) => ({ id: c.id, title: c.title })), limits: p.limits, requirements: p.requirements.length, coverage: Object.fromEntries(["supported", "partial", "human", "inapplicable", "unmapped"].map((k) => [k, p.requirements.filter((q) => q.coverage === k).length])), ...(p.changes ? { changes: p.changes } : {}) })),
          tools: await tools.list(), budget: { ...s.budget, spentToday: spent(s) }, asOf: new Date().toISOString() };
      });
      provide("assurance.pack", async (i, caller) => { const s = await read(caller), p = await packOf(caller, s, String(i.id), String(i.version)); if (!p) throw new Error("There is no such pack."); return { pack: p, hash: hashOf(p), authority: authorityPack(p) }; });
      provide("assurance.targets", async () => { const got = await (offered ??= targetsOf(tools, options.scratch)); if (!got.engine) offered = undefined; return { ...got, tools: await tools.list() }; });
      provide("assurance.check", async (i, caller) => { const s = await read(caller), row = s.checks.find((c) => c.id === i.id); if (!row) throw new Error("That check is not in the records."); return { check: await whole<CheckResult>(caller, row.runId) }; });

      const observed = (facts: Record<string, unknown>, at: string): FactValue[] => Object.entries(facts).flatMap(([path, value]) => (value === undefined || (value !== null && !["string", "number", "boolean"].includes(typeof value)) ? [] : [{ path, value: value as Scalar, source_class: path.startsWith("person.") ? "manual_approval" as const : "runtime_observed" as const, source_id: path.startsWith("person.") ? "person" : "workbench", observed_at: at }]));
      provide("assurance.try", async (i, caller) => {
        const s = await read(caller), at = new Date().toISOString(), packs = new Map(await inUse(caller, s));
        let installs = s.installs;
        // A pack that is not in force can be tried as if it were, everywhere and strictly.
        if (i.packId) { const p = i.pack ? readPack(i.pack) : await packOf(caller, s, String(i.packId), String(i.version)); if (!p) throw new Error("There is no such pack."); packs.set(packKey(p), p); installs = [{ id: "try", packId: p.id, version: p.version, hash: hashOf(p), scope: { kind: "organization", ref: "*", name: "Everywhere" }, mode: "enforce", mandatory: false, off: [], profile: p.profiles[0]!.id, by: "", at }]; }
        const asked: Asked = { action: words(i.action, "what is done", 100), actor: { id: "someone", role: "expert" }, ...(typeof i.resource === "string" ? { resource: { type: i.resource } } : {}), at };
        return { verdict: decide(installs, packs, (i.place ?? {}) as Place, asked, observed((i.facts ?? {}) as Record<string, unknown>, at)), };
      });
      const again = (v: Verdict, installs: readonly Install[], packs: ReadonlyMap<string, Pack>): Verdict => decide(installs, packs, v.place, v.asked, v.facts);
      provide("assurance.replay", async (i, caller) => {
        const s = await read(caller), d = s.decisions.find((x) => x.decisionId === i.id); if (!d) throw new Error("That decision is not in the records.");
        const v = d.assurance!.verdict, was = new Map<string, Pack>();
        for (const u of v.under) { const p = await packOf(caller, s, u.packId, u.version); if (p && hashOf(p) === u.hash) was.set(packKey(u), p); }
        const missing = v.under.filter((u) => !was.has(packKey(u))).map(packKey);
        // What was in force together then is asked together again: all of it counts, whatever is in force now.
        const then = again(v, v.under.map((u): Install => ({ ...u, mandatory: true, profile: "", by: "", at: "" })), was), now = again(v, s.installs, await inUse(caller, s));
        const same = !missing.length && then.outcome === v.outcome && then.findings.length === v.findings.length && then.findings.every((f, n) => f.rule === v.findings[n]!.rule && f.outcome === v.findings[n]!.outcome);
        return { was: v, again: then, now, same, words: missing.length ? `The version it was made with is gone: ${missing.join(", ")}.` : same ? "The same rules and the same facts give the same answer." : "The same rules and facts now give another answer. That should not happen." };
      });
      provide("assurance.impact", async (i, caller) => {
        const s = await read(caller), next = i.pack ? readPack(i.pack) : await packOf(caller, s, String(i.packId), String(i.version)); if (!next) throw new Error("There is no such pack.");
        const mine = s.installs.filter((x) => x.packId === next.id), before = i.from ? await packOf(caller, s, next.id, String(i.from)) : mine[0] ? await packOf(caller, s, next.id, mine[0].version) : (await ours()).find((p) => p.id === next.id);
        const packs = new Map(await inUse(caller, s)); packs.set(packKey(next), next);
        const after = s.installs.map((x) => (x.packId === next.id ? { ...x, version: next.version, hash: hashOf(next) } : x));
        const seen = [...s.decisions.map((d) => ({ id: d.decisionId, at: d.recordedAt, verdict: d.assurance!.verdict })), ...s.rows.filter((r) => r.key.startsWith("assurance/quiet/")).map((r) => r.value as unknown as { id: string; at: string; verdict: Verdict })].slice(0, 500);
        const moved = seen.flatMap((x) => { const a = again(x.verdict, s.installs, packs), b = again(x.verdict, after, packs); return a.outcome === b.outcome ? [] : [{ id: x.id, at: x.at, action: x.verdict.asked.action, from: a.outcome, to: b.outcome, words: b.words }]; });
        return { changes: before ? comparePacks(before, next) : [], from: before?.version, to: next.version, tried: seen.length, moved, installed: mine.map((x) => x.id) };
      });

      provide("assurance.propose", async (i, caller, ctx) => {
        const s = await read(caller), p = await plan(caller, s, i.change, ctx.actor.id);
        const proposal: Proposal = { id: randomUUID(), change: p.change, effect: p.effect, why: words(i.why, "why this should change"), by: ctx.actor.id, byKind: ctx.actor.kind, at: new Date().toISOString(), state: "waiting" };
        await keep("proposal", proposal.id, proposal);
        return { proposal };
      });
      provide("assurance.change", async (i, caller, ctx) => {
        await person(ctx, "changing which rules are in force");
        const p = await plan(caller, await read(caller), i.change, ctx.actor.id);
        if (i.dry === true) return { ok: false, effect: p.effect };
        return { ok: true, effect: p.effect, ...((await p.apply()) as object | undefined) };
      });
      provide("assurance.decide", async (i, caller, ctx) => {
        await person(ctx, "deciding on a suggested rule change");
        const s = await read(caller), p = s.proposals.find((x) => x.id === i.id); if (!p || p.state !== "waiting") throw new Error("Nothing is waiting under that name.");
        if (i.accept === true && p.by === ctx.actor.id) throw new Error("Whoever suggested a change cannot accept it.");
        // Read again now: what was harmless when it was suggested may soften something set since.
        if (i.accept === true) await (await plan(caller, s, p.change, ctx.actor.id)).apply();
        await keep("proposal", p.id, { ...p, state: i.accept === true ? "accepted" : "refused", decidedBy: ctx.actor.id, decidedAt: new Date().toISOString() });
        return { ok: true };
      });
      provide("assurance.attest", async (i, caller, ctx) => {
        await person(ctx, "answering for a control");
        const s = await read(caller), install = s.installs.find((x) => x.id === i.installId), p = install && (await inUse(caller, s)).get(packKey(install)), c = p?.controls.find((x) => x.id === i.controlId);
        if (!p || !c?.person) throw new Error("There is nothing here a person has to answer.");
        const at = new Date(), a: Attestation = { controlId: `${p.id}/${c.id}`, words: words(i.words, "what you can say about it"), by: ctx.actor.id, at: at.toISOString(), until: new Date(at.getTime() + c.person.days * 86_400_000).toISOString() };
        await keep("attestation", `${a.controlId}/${a.at}`, a);
        return { attestation: a };
      });
      provide("assurance.budget", async (i, _caller, ctx) => {
        await person(ctx, "setting how long checks may run");
        const b: Budget = { secondsPerRun: Number(i.secondsPerRun), secondsPerDay: Number(i.secondsPerDay) };
        if (!Number.isSafeInteger(b.secondsPerRun) || b.secondsPerRun < 1 || b.secondsPerRun > 1_800 || !Number.isSafeInteger(b.secondsPerDay) || b.secondsPerDay < 0 || b.secondsPerDay > 86_400) throw new Error("One check may take 1 to 1,800 seconds, and all checks of a day up to 86,400.");
        await keep("budget", "current", b); return { budget: b };
      });
      provide("assurance.tool", async (i, _caller, ctx) => { await person(ctx, "installing a checker"); const t = await tools.install(String(i.id)); offered = undefined; await keep("tool", t.id, { id: t.id, version: t.version, hash: t.hash, from: t.from, by: ctx.actor.id, at: new Date().toISOString() }); return { tool: t }; });

      /** The model a check is about. Teams and work are read from their records, never from what the caller says. */
      const subjectOf = async (caller: Caller, raw: unknown, p: Pack): Promise<{ readonly subject: Subject; readonly name: string; readonly flows?: readonly Flow[]; readonly sea?: string; readonly happened?: boolean }> => {
        const v = (raw ?? {}) as any;
        if (v.kind === "pack" || v.kind === "counter") return { subject: { kind: v.kind, id: p.id }, name: v.kind === "pack" ? "An example that keeps the rules" : "An example that breaks them", flows: v.kind === "pack" ? p.example : p.counter };
        if (v.kind === "file") { const f = (await options.getService().invoke(caller, { capability: "workspace.file.read", input: { workspaceId: String(v.workspaceId), path: String(v.path) } as unknown as Json })) as unknown as { content?: string; text?: string }; const sea = f.content ?? f.text; if (!String(v.path).endsWith(".sea") || !sea) throw new Error("Choose a .sea model."); return { subject: { kind: "file", workspaceId: String(v.workspaceId), path: String(v.path) }, name: String(v.path), sea }; }
        const state = await experts(caller); if (!state) throw new Error("There are no teams here yet.");
        if (v.kind === "team") return { subject: { kind: "team", id: String(v.id) }, name: state.teams[String(v.id)]?.name ?? "", flows: teamFlows(state, String(v.id)) };
        if (v.kind === "work") { const id = rootOf(state, String(v.id)); return { subject: { kind: "work", id }, name: (state.assignments[id]?.purpose ?? "").replace(/\s+/g, " ").slice(0, 100), flows: recordedFlows(state, id), happened: true }; }
        throw new Error("Choose what to check.");
      };
      const chosen = async (caller: Caller, s: State, i: Record<string, any>): Promise<Pack> => { const p = i.pack ? readPack(i.pack) : await packOf(caller, s, String(i.packId ?? "governed-agents"), String(i.version ?? s.installs.find((x) => x.packId === (i.packId ?? "governed-agents"))?.version ?? (await ours()).find((x) => x.id === (i.packId ?? "governed-agents"))?.version)); if (!p) throw new Error("There is no such pack."); return p; };
      /** Rules meant for a form go to it. When someone picks one rule, it goes wherever they send it, and the form may refuse. */
      const statementsFor = (p: Pack, target: string, only?: string): readonly Statement[] => p.controls.flatMap((c) => c.policies ?? []).filter((x) => (only ? x.id === only : target !== "rego" || x.engines.includes("rego")));
      provide("assurance.model", async (i, caller) => { const s = await read(caller), p = await chosen(caller, s, i), of = await subjectOf(caller, i.subject, p); return { name: of.name, flows: of.flows ?? [], sea: of.sea ?? seaOf(of.name, of.flows ?? [], statementsFor(p, "lean")), statements: p.controls.flatMap((c) => c.policies ?? []), questions: p.controls.flatMap((c) => c.questions ?? []), pack: packKey(p) }; });
      const queued = <T,>(work: () => Promise<T>): Promise<T> => { const turn = line.then(work); line = turn.catch(() => {}); return turn; };
      provide("assurance.verify", async (i, caller, ctx) => {
        await person(ctx, "starting a check");
        // One at a time: these are heavy, and the day's budget is read just before each starts.
        return queued(async () => {
          const s = await read(caller), p = await chosen(caller, s, i), of = await subjectOf(caller, i.subject, p), target = words(i.target, "which form to check", 40), used = spent(s);
          const about = { subject: of.subject, subjectName: of.name, target, by: ctx.actor.id, pack: packKey(p), packHash: hashOf(p) };
          const result: CheckResult = used >= s.budget.secondsPerDay
            ? { ...about, id: randomUUID(), level: "made", standing: "over-budget", words: `Not run. Today's ${s.budget.secondsPerDay} seconds for checks are used up. Nothing is settled.`, propositions: [], model: of.sea ?? "", modelHash: hashOf(of.sea ?? of.flows ?? []), files: [], output: "", outputBytes: 0, outputHash: hashOf(""), at: new Date().toISOString(), ms: 0, limits: [] }
            : await verify(tools, options.scratch, { ...about, seconds: Math.max(1, Math.min(s.budget.secondsPerRun, s.budget.secondsPerDay - used)), statements: statementsFor(p, target, typeof i.statement === "string" ? i.statement : undefined), questions: p.controls.flatMap((c) => c.questions ?? []), ...(of.flows ? { flows: of.flows } : {}), ...(of.sea ? { sea: of.sea } : {}), ...(of.happened ? { happened: true } : {}) });
          const { files: _f, output: _o, model: _m, facts: _x, ...row } = result;
          await keep("check", result.id, row, result);
          return { check: result };
        });
      });
      provide("assurance.test", async (i, caller, ctx) => {
        await person(ctx, "running a pack's tests");
        // They share the line and the day's seconds with every other check.
        return queued(async () => {
        const s = await read(caller), p = await chosen(caller, s, i), at = new Date().toISOString(), used = spent(s), out: { name: string; control: string; expected: string; got: string; ok: boolean }[] = [];
        let ms = 0;
        for (const c of p.controls) for (const t of c.tests ?? []) {
          const left = s.budget.secondsPerDay - used - Math.round(ms / 1_000);
          const got = t.kind !== "rule" && left <= 0 ? "over-budget" : t.kind === "rule" ? strictest(ask({ ...p, controls: [c] }, [], { action: t.action, actor: { id: "test", role: "expert" }, ...(t.resource ? { resource: { type: t.resource } } : {}), at }, observed(t.facts, at))) : await verify(tools, options.scratch, { subject: { kind: "pack", id: p.id }, subjectName: t.name, target: "rego", by: ctx.actor.id, seconds: Math.max(1, Math.min(s.budget.secondsPerRun, left)), flows: t.flows, statements: p.controls.flatMap((x) => x.policies ?? []).filter((x) => x.id === t.policy), questions: [] }).then((r) => { ms += r.ms; return r.propositions[0]?.standing ?? r.standing; });
          out.push({ name: t.name, control: c.id, expected: t.expect, got, ok: got === t.expect });
        }
        const passed = out.filter((x) => x.ok).length;
        await keep("test", randomUUID(), { pack: packKey(p), packHash: hashOf(p), passed, of: out.length, ms, by: ctx.actor.id, at });
        return { pack: packKey(p), results: out, passed };
        });
      });
      provide("assurance.export", async (i, caller, ctx) => {
        await person(ctx, "exporting a governance pack");
        const s = await read(caller), at = new Date().toISOString(), install = s.installs.find((x) => x.id === i.installId), p = install ? (await inUse(caller, s)).get(packKey(install)) : await chosen(caller, s, i); if (!p) throw new Error("There is no such pack.");
        let body: object = p, name = `${p.id}-${p.version}.governance-pack.json`;
        if (i.format === "oscal") { body = componentDefinition(p, at); name = `${p.id}-${p.version}.oscal-component-definition.json`; }
        else if (i.format === "oscal-results") { if (!install) throw new Error("Results need a pack that is in force."); const r = await records(caller, s); body = assessmentResults(p, install, p.controls.map((c) => standingOf(p, install, c, r, Date.now())), at); name = `${p.id}-${p.version}.oscal-assessment-results.json`; }
        else if (i.format !== "pack") throw new Error("Choose what to export.");
        const text = `${JSON.stringify(body, null, 2)}\n`, hash = hashOf(text);
        await keep("export", randomUUID(), { pack: packKey(p), format: i.format, hash, by: ctx.actor.id, at });
        return { name, mediaType: "application/json", hash, text, ...(i.format === "pack" ? {} : { oscal: OSCAL_VERSION }) };
      });

      /** Asked by the agent loop before a step that acts. The facts come from here and from records, never from the agent. */
      judge = async (raw, caller) => {
        const s = await read(caller);
        if (!s.installs.length) return { verdict: null };
        // An outside agent does not know where it works, so its workspace says.
        const home = raw.root === undefined && raw.workspaceId ? (await options.getService().readProjection(caller, { name: "workspaces" })).rows.find((r) => r.key === `record/${String(raw.workspaceId)}`)?.value as { readonly root?: string; readonly executionWorldId?: string } | undefined : undefined;
        const i: Record<string, unknown> = { ...raw, ...(home ? { root: home.root, worldId: home.executionWorldId } : {}) }, typed = i.tool === "terminal";
        const at = new Date().toISOString(), state = i.assignmentId ? await experts(caller) : undefined, a = state?.assignments[String(i.assignmentId)], tool = String(i.tool), root = a && state ? state.assignments[rootOf(state, a.id)] : undefined;
        const facts = observed({
          "run.contained": i.contained === true ? true : tool === "bash" || tool === "run_code" ? await options.contained(String(i.worldId)).catch(() => undefined) : undefined,
          "run.touchesRules": touchesRules(tool, (i.args ?? {}) as Record<string, unknown>),
          "run.destructive": typeof i.destructive === "boolean" ? i.destructive : undefined,
          // An assignment that cannot be found leaves these unknown. Nothing is assumed in its place.
          "work.byExpert": i.assignmentId !== undefined,
          ...(typed ? {} : a ? { "work.depth": a.depth, "work.goalMissing": a.parentId ? !a.acceptance.length : !a.asked?.length, "work.unlimited": a.execution.budget?.totalTokens === undefined && a.execution.budget?.maxCostUsd === undefined } : i.assignmentId ? {} : { "work.depth": 0, "work.goalMissing": false, "work.unlimited": false }),
          "person.approved": typeof i.approved === "boolean" ? i.approved : undefined,
        }, at);
        const place: Place = { ...(i.workspaceId ? { workspace: String(i.workspaceId) } : {}), ...(i.root ? { project: String(i.root) } : {}), ...(a?.teamId ? { team: a.teamId } : {}), ...(a ? { expert: a.expertId } : {}), ...(root?.arrangement ? { workflow: root.arrangement.plan.pattern } : {}) };
        const file = tool === "edit" ? String((i.args as Record<string, unknown> | undefined)?.file_path ?? "") : undefined;
        const resource = typed ? { type: "command" } : tool === "edit" ? { type: "file", ...(file ? { id: file } : {}) } : { type: tool === "bash" ? (i.destructive === true ? "destructive-command" : i.destructive === false ? "command" : "unassessed-command") : tool === "run_code" ? "code" : "work" };
        return { verdict: decide(s.installs, await inUse(caller, s), place, { action: typed ? "terminal.command" : `tool.${tool}`, actor: { id: a?.expertId ?? caller.actor.id, role: typed ? "person" : a ? "expert" : "agent" }, resource, at }, facts) };
      };
      // From here only an agent's own steps are judged. What a person types comes straight from the terminal, and that a
      // session works in a sandbox is looked up, not believed.
      provide("assurance.gate", async (i, caller, ctx) => {
        if (!ctx.runId) throw new Error("Only a step of a run is put to the rules here. To see what they would say, try it.");
        if (i.tool === "terminal") throw new Error("What a person types is judged by the terminal itself.");
        return judge({ ...i, contained: i.contained === true && (await options.sandboxed(String(i.sessionId)).catch(() => false)) }, caller);
      });
    },
  };
}
export const assuranceScratch = (home: string): string => join(home, "assurance", "work");
