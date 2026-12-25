// A pack and what was found, in OSCAL, the open format NIST keeps for controls and assessments. Requirements nothing speaks
// to are left out of what is implemented and named in the remarks: a file must not claim more than the pack does.
import { createHash } from "node:crypto";
import type { ControlStanding } from "./standing.ts";
import type { Install, Pack } from "./types.ts";

export const OSCAL_VERSION = "1.2.3";
/** The same content gives the same identifiers, as OSCAL asks of things that did not change. */
const uuid = (seed: string): string => { const h = createHash("sha256").update(seed).digest("hex"); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${"89ab"[parseInt(h[16]!, 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`; };
const token = (id: string): string => { const t = id.toLowerCase().replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "").replace("art.-", "art-"); return /^[\p{L}_]/u.test(t) ? t : `clause-${t}`; };
const NS = "https://godspeed.ai/ns/oscal";
const prop = (name: string, value: string) => ({ name, value, ns: NS });
const meta = (title: string, at: string, version: string, remarks: string) => ({ title, "last-modified": at, version, "oscal-version": OSCAL_VERSION, remarks });

export function componentDefinition(p: Pack, at: string): object {
  const met = p.requirements.filter((r) => r.controls.length), left = p.requirements.filter((r) => !r.controls.length);
  return { "component-definition": {
    uuid: uuid(`${p.id}@${p.version}`), metadata: meta(`${p.title}: what Cognate Workbench does about it`, at, p.version, [...p.limits, left.length ? `Nothing here speaks to: ${left.map((r) => r.id).join(", ")}.` : ""].filter(Boolean).join(" ")),
    components: [{ uuid: uuid("cognate-workbench"), type: "software", title: "Cognate Workbench", description: "Where people and agents work together. Rules are applied when an agent acts, and what happened is kept.",
      ...(met.length ? { "control-implementations": [{ uuid: uuid(`${p.id}@${p.version}/implementation`), source: p.sources[0]!.url ?? `urn:godspeed:${p.sources[0]!.id}`, description: p.summary,
        "implemented-requirements": met.map((r) => ({ uuid: uuid(`${p.id}/${r.id}`), "control-id": token(r.id), description: `${r.title}. ${r.why}`, props: [prop("coverage", r.coverage), prop("original-id", r.id), ...r.controls.map((c) => prop("carried-out-by", c))] })) }] } : {}) }],
  } };
}

export function assessmentResults(p: Pack, i: Install, standings: readonly ControlStanding[], at: string): object {
  const observed = (id: string) => uuid(`${i.id}/${at}/observation/${id}`);
  const of = (id: string) => standings.find((s) => s.id === id)!;
  const seen = p.controls.filter((c) => !i.off.includes(c.id)).map((c) => ({ c, s: of(c.id) })).filter((x) => x.s), about = p.requirements.filter((r) => r.controls.length && (!r.profiles?.length || r.profiles.includes(i.profile)));
  return { "assessment-results": {
    uuid: uuid(`${i.id}/${at}`), metadata: meta(`${p.title}: what was found`, at, p.version, "Made from records. It is not a certificate and says nothing about what was not looked at."),
    "import-ap": { href: `urn:godspeed:pack:${p.id}:${p.version}`, remarks: "The checks and their terms are in the pack itself." },
    results: [{ uuid: uuid(`${i.id}/${at}/result`), title: `As of ${at}`, description: `${i.scope.name ?? i.scope.kind}, ${i.mode}`, start: at, end: at,
      "reviewed-controls": { "control-selections": [about.length ? { "include-controls": about.map((r) => ({ "control-id": token(r.id) })) } : { "include-all": {} }] },
      observations: seen.map(({ c, s }) => ({ uuid: observed(c.id), title: c.title, description: s.words, methods: [c.person ? "INTERVIEW" : c.questions?.length || c.policies?.length ? "TEST" : "EXAMINE"], collected: s.at ?? at, props: [prop("control", c.id), prop("standing", s.standing)], ...(s.proof.length ? { "relevant-evidence": s.proof.map((e) => ({ href: `urn:cognate:${e.kind}:${e.ref}`, description: e.words })) } : {}) })),
      findings: about.map((r) => { const all = r.controls.map(of).filter(Boolean), good = all.length > 0 && all.every((s) => s.standing === "holding"); return { uuid: uuid(`${i.id}/${at}/finding/${r.id}`), title: r.id, description: `${r.why} ${all.map((s) => `${s.title}: ${s.words}`).join(" ")}`, target: { type: "objective-id", "target-id": token(r.id), status: { state: good && r.coverage !== "partial" ? "satisfied" : "not-satisfied", reason: good ? "other" : "fail", remarks: good && r.coverage === "partial" ? "Everything here holds, and it covers only part of the requirement." : good ? "Everything the pack asks for here holds." : "Something is missing, out of date or broken." } }, "related-observations": seen.filter((x) => r.controls.includes(x.c.id)).map((x) => ({ "observation-uuid": observed(x.c.id) })) }; }) }],
  } };
}
