#!/usr/bin/env bun
// Draft a Linux containment config for a server started outside the app's own setup (CI, a fixed host policy).
//
//   bun scripts/containment-config.ts [--bwrap /path/to/bwrap] [--source "<provenance>"] [--out containment.json] [--attest]
//
// It measures and never asserts trust on its own: the file is written only with --attest, which records that you
// reviewed this binary.
import { realpathSync, writeFileSync } from "node:fs";
import { validateContainmentConfig } from "../src/capabilities/containedWorkspace.ts";
import { configFor, measureContainment } from "../src/containment/measure.ts";

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const out = opt("--out");
const bwrap = opt("--bwrap");
const source = opt("--source");

const measureWith = { ...(bwrap ? { candidates: [bwrap] } : {}), ...(source ? { source } : {}) };
let measured = await measureContainment(measureWith);
// --attest is the trust a program in a folder you can change needs before it is run.
if (measured.unverified && args.includes("--attest")) measured = await measureContainment({ ...measureWith, trustedSha256: measured.binarySha256! });
if (measured.executablePath) console.log(`bwrap:   ${measured.executablePath}\nversion: ${measured.version ?? "?"}  sha256: ${measured.binarySha256 ?? "?"}\nsource:  ${measured.source ?? "?"}\nCVE:     ${measured.cve ?? "?"}`);
if (!measured.usable) {
  console.error(`\ncontainment-config: ${measured.reason}`);
  if (measured.install) console.error(`${measured.install.note}\n${measured.install.commands.join("\n")}`);
  process.exit(2);
}
const config = validateContainmentConfig(await configFor(measured));
const text = `${JSON.stringify(config, null, 2)}\n`;
if (!args.includes("--attest")) {
  console.log(`\nDraft (not written — review the binary above, then rerun with --attest --out <file>):\n${text}`);
} else if (out) {
  writeFileSync(out, text, { mode: 0o600 });
  console.log(`\nwrote ${out}\nstart with: COGNATE_LINUX_CONTAINMENT_CONFIG=${realpathSync(out)} just dev`);
} else {
  console.log(text);
}
