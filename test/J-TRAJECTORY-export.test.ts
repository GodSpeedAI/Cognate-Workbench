// J-TRAJECTORY-EXPORT: what leaves says no more than the records do, fits the CEP schema, and shows when it was altered.
import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import Ajv from "ajv/dist/2020";
import { Graph } from "@godspeedai/domainforge";
import type { Trajectory } from "@godspeedai/cognate-ui-astryx/trajectory";
import { gauntletTrajectory, parseGauntlet } from "../src/trajectory/gauntlet.ts";
import { auditEnvelope, envelopeHolds, exportTrajectory, learningDataset, trajectoryModel, zip } from "../src/trajectory/export.ts";

const at = "2026-12-25T12:00:00.000Z", terms = { by: "person:one", at, texts: false };
const schema = JSON.parse(await readFile(new URL("./fixtures/cep/cep-semantic-envelope.schema.json", import.meta.url), "utf8")) as object;
const fits = new Ajv({ strict: false, allErrors: true }).compile(schema);
const run = gauntletTrajectory("gauntlet:w1:X", parseGauntlet(await readFile(new URL("./fixtures/gauntlet/calculator.jsonl", import.meta.url), "utf8")), "w1");
/** A lead gives work to a builder, who says it is done; a checker finds that one of two things does not hold. */
const team: Trajectory = {
  schema: 1, id: "assignment:a", title: "Add notes", state: "done", through: 40, start: 1_000, end: 9_000,
  terms: { objective: "Add notes", acceptance: ["Notes exist", "Tests pass"], models: ["m1"] },
  actors: [{ id: "expert:lead", name: "Lead", kind: "expert" }, { id: "expert:b", name: "Builder", kind: "expert" }, { id: "expert:c", name: "Checker", kind: "expert" }],
  things: [
    { id: "purpose", kind: "purpose", title: "Add notes" },
    { id: "assignment:a", kind: "assignment", title: "Add notes", actor: "expert:lead", state: "done", start: 1_000, end: 9_000 },
    { id: "assignment:b", kind: "assignment", title: "Make \"the\"\nchange", actor: "expert:b", inside: "assignment:a", state: "done", start: 2_000, end: 5_000 },
    { id: "assignment:c", kind: "assignment", title: "Check it", actor: "expert:c", inside: "assignment:a", state: "done", start: 5_000, end: 8_000 },
    { id: "tool:1", kind: "tool", title: "edit NOTES.md", inside: "assignment:b", state: "done", start: 3_000, end: 3_100, sent: `write ${homedir()}/work/NOTES.md`, got: "ok" },
    { id: "decision:1", kind: "decision", title: "Refused: bash", state: "failed", inside: "assignment:b", start: 3_500, record: { eventId: "9" }, note: "Not allowed here" },
    { id: "file:NOTES.md", kind: "file", title: "NOTES.md" },
    { id: "r1", kind: "requirement", title: "Notes exist", inside: "assignment:a" }, { id: "r2", kind: "requirement", title: "Tests pass", inside: "assignment:a" },
    { id: "e1", kind: "evidence", title: "Returned a result", actor: "expert:b", inside: "assignment:b", note: "All done and all tests pass" },
    { id: "e2", kind: "evidence", title: "Returned a result", actor: "expert:c", inside: "assignment:c", note: "Notes are there. One test fails." },
    { id: "settlement:a", kind: "settlement", title: "Sent back", state: "failed", actor: "person:one", note: "Fix the test" },
  ],
  links: [
    { id: "l1", from: "assignment:a", to: "assignment:b", kind: "delegated", basis: "observed" },
    { id: "l2", from: "assignment:c", to: "assignment:b", kind: "verifies", basis: "declared" },
    { id: "l3", from: "tool:1", to: "file:NOTES.md", kind: "changed", basis: "observed" },
    { id: "l4", from: "e1", to: "r2", kind: "supports", basis: "proposed", why: "The one who did the work says so." },
    { id: "l5", from: "e2", to: "r1", kind: "supports", basis: "observed" }, { id: "l6", from: "e2", to: "r2", kind: "contradicts", basis: "observed" },
    { id: "l7", from: "settlement:a", to: "assignment:a", kind: "settled", basis: "observed" },
    { id: "l8", from: "assignment:c", to: "assignment:a", kind: "delegated", basis: "inferred" },
    { id: "l9", from: "assignment:b", to: "assignment:c", kind: "delegated", basis: "inferred", corrected: { by: "person:one", at, verdict: "rejected" } },
  ],
  gaps: [{ id: "g1", about: "tool:1", words: "One reply was not recorded." }],
};
const list = (e: Record<string, unknown>, k: string) => (e[k] ?? []) as Record<string, unknown>[];

describe("a trajectory taken out for an audit", () => {
  test.each([["a team's work", team], ["a Gauntlet run", run]] as const)("fits the CEP envelope schema: %s", (_name, t) => {
    for (const texts of [false, true]) { const e = JSON.parse(JSON.stringify(auditEnvelope(t, { ...terms, texts }))) as object; fits(e); expect(fits.errors ?? []).toEqual([]); }
  });
  const e = auditEnvelope(team, terms);
  test("an agent's word about its own work is a claim and never evidence", () => {
    expect(list(e, "evidence").map((x) => [x.evidence_id, x.direction])).toEqual([["l5", "supports"], ["l6", "contradicts"]]);
    expect(list(e, "claims").find((x) => x.claim_id === "l4")).toMatchObject({ claim_type: "self_report", status: "not_evidence", source: "expert:b" });
    expect(list(e, "claims").filter((x) => x.claim_type === "acceptance").map((x) => x.status)).toEqual(["supported", "contradicted"]);
  });
  test("what is missing is an omission, and the envelope calls itself partial", () => {
    expect(e.completeness_status).toBe("partial");
    expect(list(e, "omissions").map((x) => x.omission_id)).toEqual(["g1", "withheld-texts"]);
  });
  test("refusals and settlements are carried as what they were", () => {
    expect(list(e, "authority")).toMatchObject([{ decision: "deny", subject_actor_ref: "expert:b" }]);
    expect(list(e, "settlements")).toMatchObject([{ settlement_status: "not_settled", transformation_ref: "assignment:a" }]);
  });
  test("a link a person called wrong is not a relation", () => { expect(list(e, "relations").map((x) => x.relation_id)).not.toContain("l9"); });
  test("texts leave only when asked for, and the home folder never does", () => {
    expect(JSON.stringify(e)).not.toContain("NOTES.md\",\"got");
    expect(JSON.stringify(e)).not.toContain("write ~/work");
    const all = JSON.stringify(auditEnvelope(team, { ...terms, texts: true }));
    expect(all).toContain("write ~/work/NOTES.md"); expect(all).not.toContain(homedir());
  });
  test("its hash shows any change", () => {
    const sent = JSON.parse(Buffer.from(exportTrajectory(team, "cep", terms).bytes).toString()) as Record<string, unknown>;
    expect(envelopeHolds(sent)).toBe(true);
    expect(envelopeHolds({ ...sent, completeness_status: "complete_for_context" })).toBe(false);
  });
});

describe("a trajectory taken out for training", () => {
  const files = learningDataset(team, terms);
  test("holds the recorded handovers as valid .sea, and no guess", () => {
    const { source, leftOut } = trajectoryModel(team);
    expect(source.split("\n").filter((l) => l.startsWith("Flow"))).toEqual([
      'Flow "Make \\"the\\" change" from "Lead" to "Builder" quantity 1', 'Flow "Check: Make \\"the\\" change" from "Checker" to "Builder" quantity 1', 'Flow "NOTES.md" from "Builder" to "Workspace" quantity 1',
    ]);
    expect(leftOut).toBe(3);
    expect(Graph.parse(source).allFlows()).toHaveLength(3);
  });
  test("is compiled by DomainForge and passes its own checks", () => {
    for (const kind of ["llm_dataset", "graph_dataset"]) expect(JSON.parse(files[`${kind}/validation_report.json`]!)).toMatchObject({ status: "passed", errors: [] });
    expect(["train", "validation", "test"].map((x) => files[`llm_dataset/${x}.jsonl`]).join("")).toContain("Receives");
    const ids = files["graph_dataset/nodes.csv"]!.trim().split("\n").slice(1).map((l) => l.split(",")[0]);
    expect(new Set(ids).size).toBe(ids.length);
  });
  test("says how the work went, so failed work is not learned as good work", () => {
    expect(JSON.parse(files["about.json"]!)).toMatchObject({ checked: false, acceptance: [{ verdict: "met" }, { verdict: "contradicted" }], left_out: { texts: true } });
    expect(files["steps/steps.jsonl"]).toBeUndefined();
    expect(learningDataset(team, { ...terms, texts: true })["steps/steps.jsonl"]).toContain("~/work/NOTES.md");
  });
  test("work in which nothing was handed over is refused in words", () => { expect(() => learningDataset({ ...team, links: [] }, terms)).toThrow("nothing to learn"); });
  test("the archive opens elsewhere and is the same bytes each time", async () => {
    const dir = await mkdtemp(join(tmpdir(), "export-")), file = join(dir, "a.zip");
    try {
      await writeFile(file, zip(files));
      const read = Bun.spawnSync(["python3", "-c", "import sys,zipfile,json;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print(json.dumps({n:z.read(n).decode() for n in z.namelist()}))", file]);
      expect(JSON.parse(read.stdout.toString())).toEqual({ ...files });
      expect(Buffer.from(zip(files)).equals(Buffer.from(zip(files)))).toBe(true);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
