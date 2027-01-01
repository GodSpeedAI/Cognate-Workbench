// Drives standing responsibilities by hand: the same store the app uses, with a clock the test sets.
import type { ModelResponse } from "@godspeedai/cognate-capabilities";
import type { Json } from "@godspeedai/cognate-events";
import { progress } from "../src/experts/arrangement.ts";
import { ExpertsService, stepsGiven } from "../src/experts/service.ts";
import { InstitutionsService } from "../src/institutions/service.ts";
import { StandingWork } from "../src/institutions/mandates.ts";
import type { Binding, Manifest } from "../src/institutions/types.ts";
import { invoke, waitForState, type ExpertTestApp, type FakeResponder } from "./expert-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";

export type Any = Record<string, any>;
export const go = async (app: ExpertTestApp, capability: string, input: unknown): Promise<Any> => (await invoke(app, capability, input)) as unknown as Any;
export const DAY = 86_400_000;

/** One check by a program, then one step a person settles. No model is called. */
export const office = (namespace = "office"): Manifest => ({ ...manifest([
  step("look", "Clerk", { kind: "work" }), step("settle", "Manager", { kind: "settlement", after: ["look"], requires_person: true }),
], { policies: [{ name: "Keep the shelves full", modality: "Obligation" }] }), namespace, world_ref: `world:${namespace}@sha256:1` });
export const officeHeld: Binding[] = [holds("Clerk", "program", "facts.present", "shelf"), holds("Manager", "person", "Mara", "", "operator")];
/** The same without a person: a program does it and another one settles it. */
export const machine = (namespace = "machine"): Manifest => ({ ...office(namespace), interactions: [step("look", "Clerk"), step("settle", "Gate", { kind: "settlement", after: ["look"] })], roles: [{ name: "Clerk" }, { name: "Gate" }, { name: "Manager" }] });
export const machineHeld: Binding[] = [holds("Clerk", "program", "facts.present", "shelf"), holds("Gate", "program", "facts.compare", "stock >= 0"), holds("Manager", "person", "Mara", "", "operator")];

export async function start(app: ExpertTestApp, title: string, m: Manifest, bindings: readonly Binding[]): Promise<string> {
  const p = await go(app, "institution.propose", { title, manifest: m, bindings });
  await go(app, "institution.activate", { institutionId: p.institutionId, expectedDigest: p.digest });
  return p.institutionId as string;
}
export const terms = (app: ExpertTestApp, more: Any = {}): Any => ({
  title: "Shelves", direction: "Keep the shelves full", serves: { kind: "policy", name: "Keep the shelves full" }, owner: "Manager", watches: [{ kind: "event", source: "shop", type: "shelf.empty" }],
  doneWhen: ["The shelf was looked at"], facts: { stock: 1 }, workspaceId: app.workspaceId,
  intervene: "risk = high", endWhen: "settled >= 1000", evidence: "evidence_recorded = true",
  expiresAt: new Date(Date.now() + 30 * DAY).toISOString(),
  ...more,
  limits: more.limits && typeof more.limits === "object" && !Array.isArray(more.limits)
    ? { open: 1, perDay: 5, tokens: 100_000, payment: 0, ...more.limits }
    : more.limits ?? { open: 1, perDay: 5, tokens: 100_000, payment: 0 },
});
export async function give(app: ExpertTestApp, institutionId: string, more: Any = {}, alongside = false): Promise<string> {
  const p = await go(app, "mandate.propose", { institutionId, ...terms(app, more) });
  // A duty is started by whoever answers for it.
  const { institution } = await go(app, "institution.read", { institutionId }), input = { mandateId: p.mandateId, expectedDigest: p.digest, ...(alongside ? { alongside } : {}) };
  const owner = institution.revisions?.at(-1)?.bindings.find((b: Any) => b.role === terms(app, more).owner)?.actorId ?? "operator";
  if (owner === "operator") await go(app, "mandate.activate", input);
  else await loop(app).institutions.command("mandate.activate", input, { tenant: "local", actor: { id: owner, kind: "user" } } as never);
  return p.mandateId as string;
}
export function loop(app: ExpertTestApp) {
  let ahead = 0;
  /** Runs with real time, as the app's does; a test moves it forward. */
  const clock = { get now() { return Date.now() + ahead; }, set now(at: number) { ahead = at - Date.now(); }, commit: "a".repeat(40) };
  const make = () => {
    const experts = new ExpertsService(app.app.runtime.service, { actor: { id: "system", kind: "system" }, tenant: "local" });
    const institutions = new InstitutionsService(experts);
    institutions.standing = new StandingWork(institutions, () => clock.now, async () => clock.commit);
    return institutions;
  };
  let institutions = make();
  return { clock, get institutions() { return institutions; }, again: () => { institutions = make(); }, turn: () => institutions.standing.evaluate("local") };
}
export const hear = (app: ExpertTestApp, eventId: string, facts: Any = { shelf: "A" }, more: Any = {}) => go(app, "mandate.observe", { source: "shop", type: "shelf.empty", eventId, facts, ...more });
export const items = async (app: ExpertTestApp): Promise<Any[]> => (await go(app, "institution.attention", {})).items;
export const answer = (app: ExpertTestApp, item: Any, choice: string, note = "") => go(app, "institution.answer", { item: item.id, choice, expectedDigest: item.digest, ...(note ? { note } : {}) });
export const mandates = async (app: ExpertTestApp): Promise<Any[]> => (await go(app, "mandate.list", {})).mandates;
export const mandateOf = async (app: ExpertTestApp, id: string): Promise<Any> => (await mandates(app)).find((m) => m.mandateId === id)!;

const say = (content: string): ModelResponse => ({ message: { role: "assistant", content }, toolCalls: [], finishReason: "stop", model: "m" });
const call = (name: string, args: Json): ModelResponse => ({ message: { role: "assistant", content: "" }, toolCalls: [{ id: crypto.randomUUID(), name, arguments: args }], finishReason: "tool_calls", model: "m" });
/** A Team of scripted Experts: the coordinator gives out what is open, the checker says what it is told to. */
export function team(verdict: { now: "holds" | "fails" } = { now: "holds" }) {
  let app!: ExpertTestApp;
  const responder: FakeResponder = async (_route, request) => {
    if ((request.tools ?? []).some((t) => t.name === "team_delegate")) {
      const state = await app.state(), root = Object.values(state.assignments).find((a) => a.arrangement && ["running", "waiting", "queued"].includes(a.status))!;
      const open = progress(root.arrangement!.plan, stepsGiven(state, root)).open[0];
      return open ? call("team_delegate", { expertId: open.expertId, purpose: "Do your step", acceptance: ["Done"] }) : say("The stage is finished.");
    }
    return JSON.stringify(request).includes("You check that work") ? call("expert_return", { disposition: "result", output: "Looked at it.", verdict: verdict.now }) : say("Did it.");
  };
  return { responder, attach: async (a: ExpertTestApp) => { app = a; await a.client.invoke("model.configure", { providerId: "fake", baseURL: "https://fake-provider.invalid/v1", protocol: "openai-compatible", model: "m", apiKey: "" } as never); } };
}
/** One Expert to a stage. Each looks once with the tool named in `first` when it has it, and then returns what the test says, by typed return. */
export function crew(says: (request: string) => Any) {
  const c = {
    says, first: "", /** What the tools answered. */ saw: [] as string[], /** The tools each call was offered. */ offered: [] as string[][],
    responder: (async (_route, request) => {
      const names = (request.tools ?? []).map((t) => t.name), told = request.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
      c.offered.push(names);
      if (c.first && !told.length && names.includes(c.first)) return call(c.first, {});
      c.saw.push(...told);
      return call("expert_return", { disposition: "result", output: "Looked at it.", ...c.says(JSON.stringify(request.messages)) } as Json);
    }) as FakeResponder,
    attach: (a: ExpertTestApp) => team().attach(a),
    idle: (a: ExpertTestApp) => waitForState(a, (s) => Object.values(s.assignments).every((x) => !["queued", "running", "waiting"].includes(x.status)), "the Experts to be done", 60_000),
  };
  return c;
}
export const quiet: FakeResponder = async () => { throw new Error("no model may be called here"); };
/** Answers a step as a person does: for what the screen shows of it now. */
export async function decide(app: ExpertTestApp, input: { readonly institutionId: string; readonly caseId: string; readonly interaction: string; readonly decision: string; readonly note?: string }): Promise<Any> {
  const shown = (await go(app, "institution.read", { institutionId: input.institutionId })).cases.find((c: Any) => c.caseId === input.caseId).steps.find((x: Any) => x.interaction === input.interaction);
  return go(app, "institution.decide", { ...input, ...(shown.digest ? { expectedDigest: shown.digest } : {}) });
}
