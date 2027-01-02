/**
 * One organization, read the same way by DomainForge, SEA-Forge, Horizon and Workbench. The fixture is DomainForge's
 * `fixtures/institution/conformance`, byte for byte; change it there and copy it with `scripts/institution_conformance.py`.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compare, parseCondition } from "../src/institutions/conditions.ts";
import { readBindings, readManifest } from "../src/institutions/manifest.ts";
import { compilePlan } from "../src/institutions/plan.ts";
import type { Facts } from "../src/institutions/types.ts";
import { inMemoryApp } from "./in-memory-institutions.ts";

const PIN = "da12b9934240467a7b288f2fe26530e4c030b6c985494b180ad2a35368a82b8a"; // The same value stands in every repository's test.
const file = (name: string): string => readFileSync(join(import.meta.dir, "fixtures/institution-conformance", name), "utf8");
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
interface Readings {
  readonly world: { readonly world_ref: string };
  readonly steps: readonly { readonly id: string; readonly role: string; readonly kind: string; readonly waits_for: readonly string[]; readonly checks: string | null; readonly when: string | null; readonly needs_person: boolean }[];
  readonly conditions: readonly { readonly when: string; readonly facts: Facts; readonly applies: boolean | "unknown" }[];
  readonly unreadable_conditions: readonly string[];
  readonly cases: readonly { readonly facts: Facts; readonly applies: readonly string[]; readonly does_not_apply: readonly string[]; readonly cannot_tell: readonly string[] }[];
  readonly holders: readonly { readonly name: string; readonly holds: Readonly<Record<string, readonly [string, string]>>; readonly refused: "kept_apart" | "needs_person" | null }[];
  readonly actors?: readonly { readonly id: string; readonly role: string; readonly unit: string; readonly substrate: string }[];
  readonly relations?: readonly { readonly name: string; readonly from: string; readonly to: string; readonly kind: string }[];
  readonly resources?: readonly string[];
  readonly capacities?: readonly { readonly id: string; readonly resource: string; readonly holder: string; readonly amount: number }[];
  readonly duties?: readonly { readonly id: string; readonly unit: string; readonly owner: string; readonly serves: string; readonly watch: string }[];
  readonly commitments?: readonly string[];
  readonly evidence_rules?: readonly string[];
}
const readings = JSON.parse(file("readings.json")) as Readings, manifest = readManifest(JSON.parse(file("institution.json")));
const bindings = (holds: Readings["holders"][number]["holds"]) => Object.entries(holds).map(([role, [substrate, participant]]) => ({ role, substrate, participant }));
const applies = (when: string | null, facts: Facts): boolean | "unknown" => (when === null ? true : compare(parseCondition(when)!, facts));

describe("the shared organization, as Workbench reads it", () => {
  test("the copy is the pinned one", () => {
    const sums = file("SHA256SUMS");
    expect(sha(sums)).toBe(PIN);
    for (const line of sums.trim().split("\n")) { const [digest, name] = line.split("  "); if (name === "organization.sea") continue; /* The text stays in DomainForge. */ expect([name, sha(file(name!))]).toEqual([name, digest!]); }
  });
  test("every step keeps its role, order, check, condition and need for a person", () => {
    expect(manifest.world_ref).toBe(readings.world.world_ref);
    const read = manifest.interactions.map((i) => ({ id: i.id, role: i.performed_by, kind: i.kind, waits_for: i.after, checks: i.reviews, when: i.when, needs_person: i.requires_person }));
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
    expect(read.sort(byId)).toEqual([...readings.steps].sort(byId) as typeof read);
  });
  test("TWIN-1 + CONF-2: Workbench preserves and reads all 12 checked organizational kinds from the DomainForge manifest", () => {
    const raw = manifest as unknown as Record<string, unknown>;
    expect((raw.actors as { id: string }[]).map((a) => a.id)).toEqual(readings.actors!.map((a) => a.id));
    expect((manifest.relations ?? []).map((r) => [r.from, r.to, r.kind])).toEqual(readings.relations!.map((r) => [r.from, r.to, r.kind]));
    expect((raw.resources as { name: string }[]).map((r) => r.name)).toEqual([...readings.resources!]);
    expect((raw.capacities as { id: string; amount: number }[]).map((c) => [c.id, c.amount])).toEqual(readings.capacities!.map((c) => [c.id, c.amount]));
    expect((raw.duties as { id: string; owner: string }[]).map((d) => [d.id, d.owner])).toEqual(readings.duties!.map((d) => [d.id, d.owner]));
    expect((raw.commitments as { id: string }[]).map((c) => c.id)).toEqual([...readings.commitments!]);
    expect((raw.evidence_rules as { interaction: string }[]).map((e) => e.interaction)).toEqual([...readings.evidence_rules!]);
    for (const i of manifest.interactions) expect(i.evidence && i.evidence.trim().length > 0).toBe(true);
  });
  test("a condition means the same here as everywhere", () => {
    for (const c of readings.conditions) expect([c.when, c.facts, applies(c.when, c.facts)]).toEqual([c.when, c.facts, c.applies]);
    for (const text of readings.unreadable_conditions) expect([text, parseCondition(text)]).toEqual([text, undefined]);
  });
  test("the same steps apply to the same case", () => {
    for (const c of readings.cases) {
      const by = (answer: boolean | "unknown") => manifest.interactions.filter((i) => applies(i.when, c.facts) === answer).map((i) => i.id).sort();
      expect([by(true), by(false), by("unknown")]).toEqual([[...c.applies].sort(), [...c.does_not_apply].sort(), [...c.cannot_tell].sort()]);
    }
  });
  test("the same holders are accepted and refused, for the same reason", () => {
    const why = { kept_apart: /kept apart|both do/, needs_person: /needs a person|may not be held by an expert/ };
    for (const h of readings.holders) {
      if (h.refused) { expect(() => readBindings(bindings(h.holds), manifest), h.name).toThrow(why[h.refused]); continue; }
      const plan = compilePlan(manifest, readBindings(bindings(h.holds), manifest)), order = plan.stages.flatMap((s) => s.interactions);
      expect(plan.blockers).toEqual([]);
      expect([...order].sort()).toEqual(readings.steps.map((s) => s.id).sort());
      for (const s of readings.steps) for (const before of s.waits_for) expect(order.indexOf(before)).toBeLessThan(order.indexOf(s.id));
    }
  });
});

describe("TWIN-1: Workbench reads the model itself", () => {
  // What the DomainForge 0.25.1 program gives for this text: `domainforge project --format institution --world-name my-org organization.sea out`.
  const world_ref = "world:my-org@sha256:54e2f71db8848639b395bb1e6eea00839c9168b4b8489db8db3533dc863c7912";
  const raw = { ...JSON.parse(file("institution.json")), world_ref }, text = file("organization.sea"), propose = (model?: unknown, manifest: unknown = raw) =>
    inMemoryApp().memory.institutions.command("institution.propose", { title: "Shared", manifest, bindings: bindings(readings.holders.find((h) => h.refused === null)!.holds), ...(model === undefined ? {} : { model }) }, { tenant: "local", actor: { id: "operator", kind: "user" } } as never) as Promise<{ worldRef: string; modelRead: boolean }>;
  test("it works out the same digest from the text as the one who sent it", async () => {
    expect(await propose({ file: "organization.sea", text })).toMatchObject({ worldRef: world_ref, modelRead: true });
    expect(await propose()).toMatchObject({ modelRead: false }); // and it is never said that it was read when it was not
  });
  // Workbench starts itself to read a model, so each program that is built from here has to answer, and do nothing else.
  const entries = [...new Set(readFileSync(join(import.meta.dir, "../scripts/package.ts"), "utf8").match(/(?<=")src\/[a-z]+\.ts(?=")/g))];
  test("every program that is built answers what a model is", async () => {
    expect(entries).toContain("src/desktop.ts"); expect(entries).toContain("src/cli.ts");
    for (const entry of entries) {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "..", entry), "model-world"], { stdin: new Blob([JSON.stringify({ name: "my-org", file: "organization.sea", text })]), stdout: "pipe", stderr: "pipe", timeout: 30_000, env: { PATH: process.env.PATH, HOME: "/nonexistent" } });
      expect([entry, JSON.parse(await new Response(child.stdout).text()), await child.exited]).toEqual([entry, { worldRef: world_ref }, 0]);
    }
  }, 90_000);
  test("another model, a model that does not hold, and a made-up digest are refused", async () => {
    await expect(propose({ file: "organization.sea", text: `${text}\nEntity "One more"\n` })).rejects.toThrow("another one than it names");
    await expect(propose({ file: "organization.sea", text: "Entity Entity {" })).rejects.toThrow("DomainForge does not accept");
    await expect(propose({ file: "organization.sea", text }, { ...raw, world_ref: raw.world_ref.replace(/.{4}$/, "0000") })).rejects.toThrow("another one than it names");
    // Brackets this deep end the process that reads them. It is not the one Workbench runs in.
    const deep = `@namespace "x"\n@version "0.1.0"\n@owner "x"\nEntity "A"\nPolicy p as: ${"(".repeat(20_000)}1${")".repeat(20_000)} = 1\n`;
    await expect(propose({ file: "organization.sea", text: deep })).rejects.toThrow(/could not read the model|does not accept/);
    for (const file of ["../organization.sea", "organization.txt"]) await expect(propose({ file, text })).rejects.toThrow("cannot be read here");
  }, 90_000);
});
