// Convergent governed-execution evidence-chain contracts (#201/#203): the cross-language digest
// gate. The Workbench must compute byte-identical canonical bytes and identical sha256 digests from
// the frozen vectors owned by SEA-Forge (`contracts/convergent-governed-execution/`). The vectors
// were produced by an independent encoder (a JSON key sorter plus Unicode NFC), so reproducing them
// is a real cross-language check: the same bytes, from a different implementation. No writer is
// enabled until both ends reproduce these vectors.
//
// The fixtures are a verbatim copy of the SEA-Forge contract directory, kept beside the test so the
// Workbench repo carries its own end of the gate.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizeJcsNfc, jcsNfcSha256, sha256Hex, CGE_DIGEST_ALGORITHM, JCS_NFC_ENCODING } from "../src/cognitive/canonical.ts";
import { SNAPSHOT_SOURCE_KIND, INSTRUMENT_SOURCE_KIND } from "../src/workbench/criterion.ts";

const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "convergent-governed-execution");
const readJson = (name: string): any => JSON.parse(readFileSync(join(dir, name), "utf8"));

describe("convergent governed-execution digest vectors (cross-language)", () => {
  test("the contract names the encoding and digest algorithm this implementation uses", () => {
    for (const name of ["admission-binding.v1.vectors.json", "criterion-decision.v1.vectors.json"]) {
      const doc = readJson(name);
      expect(doc.encoding).toBe(JCS_NFC_ENCODING);
      expect(doc.digest_algorithm).toBe(CGE_DIGEST_ALGORITHM);
      expect(doc.cross_language).toBe(true);
    }
  });

  test("the Workbench's owned snapshot and instrument kinds match the contract's digest sources", () => {
    const doc = readJson("admission-binding.v1.vectors.json");
    const minimal = doc.vectors.find((v: any) => v.name === "minimal");
    expect(minimal.input.criterion_digest.source.kind).toBe(SNAPSHOT_SOURCE_KIND);
    expect(minimal.input.criterion_digest.source.owner).toBe("cognate-workbench");
    expect(minimal.input.criterion_digest.encoding).toBe(JCS_NFC_ENCODING);
    expect(minimal.input.instrument_digest.source.kind).toBe(INSTRUMENT_SOURCE_KIND);
  });

  test("every admission-binding and criterion-decision vector reproduces byte-for-byte", () => {
    for (const name of ["admission-binding.v1.vectors.json", "criterion-decision.v1.vectors.json"]) {
      const doc = readJson(name);
      expect(Array.isArray(doc.vectors) && doc.vectors.length).toBeGreaterThan(0);
      for (const vector of doc.vectors) {
        const bytes = canonicalizeJcsNfc(vector.input);
        expect(bytes, `canonical_utf8 for ${name}:${vector.name}`).toBe(vector.canonical_utf8);
        expect(jcsNfcSha256(vector.input), `sha256 for ${name}:${vector.name}`).toBe(vector.sha256);
      }
    }
  });

  test("measured material is hashed over its raw bytes, and a later revision cannot match an earlier acceptance", () => {
    const doc = readJson("measured-material.revisions.json");
    const [earlier, later] = doc.revisions as { bytes_utf8: string; sha256: string }[];
    expect(sha256Hex(earlier!.bytes_utf8)).toBe(earlier!.sha256);
    expect(sha256Hex(later!.bytes_utf8)).toBe(later!.sha256);
    expect(earlier!.sha256).not.toBe(later!.sha256);
    // The pinned fixture bytes are the paired acceptance fixture's version-1 and version-2 files.
    expect(earlier!.sha256).toBe("68fcb1b937f93b023c3eed2dd42a39f2488b9b5040780c01a770084fb4f8e972");
    expect(later!.sha256).toBe("15a230cb36af531a3599ca34a125cd98ad1107add9a2d9ac109f627add317254");
  });
});
