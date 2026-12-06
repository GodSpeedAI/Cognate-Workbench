// Gate (GodSpeedAI/SEA-Forge#137): every @godspeedai/cognate-* dependency/override is an exact version (no ranges,
// file:, tarball or URL specs) and bun.lock resolves each from the default registry (no file:/tarball/git/URL entries).
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? process.cwd());
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const isCognate = (n: string) => n.startsWith("@godspeedai/cognate-");
const failures: string[] = [];

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, unknown>;
for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "overrides", "resolutions"]) {
  const deps = (pkg[section] ?? {}) as Record<string, unknown>;
  for (const [name, spec] of Object.entries(deps)) {
    if (!isCognate(name)) continue;
    if (typeof spec !== "string" || !EXACT.test(spec)) failures.push(`package.json ${section}.${name}: ${JSON.stringify(spec)} is not an exact version`);
  }
}

// bun.lock is JSONC (trailing commas); entries look like "name": ["name@1.2.3", "", {deps}, "sha512-..."], where "" is the default registry.
const lock = readFileSync(join(root, "bun.lock"), "utf8");
// The key may be nested ("parent/@godspeedai/cognate-x"); the last two segments name the Cognate package.
const entry = /^\s*"(?:[^"]*\/)?(@godspeedai\/cognate-[^"/]+)":\s*\["([^"]*)"(?:,\s*"([^"]*)")?/gm;
let seen = 0;
for (const m of lock.matchAll(entry)) {
  seen++;
  const [, name, ident, registry] = m;
  if (!ident!.startsWith(`${name}@`) || !EXACT.test(ident!.slice(name!.length + 1))) failures.push(`bun.lock ${name}: resolves to ${ident}, not an exact registry version`);
  else if (registry !== undefined && registry !== "" && registry !== "https://registry.npmjs.org/") failures.push(`bun.lock ${name}: registry ${JSON.stringify(registry)} is not registry.npmjs.org`);
}
// Workspace-section specs ("@godspeedai/cognate-x": "file:...") are Cognate-only; tarballs of unrelated packages are not this gate's concern.
for (const m of lock.matchAll(/^\s*"(@godspeedai\/cognate-[^"/]+)":\s*"(?!\d)([^"]*)"/gm)) failures.push(`bun.lock ${m[1]}: non-registry spec ${JSON.stringify(m[2])}`);
if (seen === 0) failures.push("bun.lock has no @godspeedai/cognate-* entries (vacuous)");

if (failures.length) {
  for (const f of failures) console.error(`cognate-pins: ${f}`);
  process.exit(1);
}
console.log(`cognate-pins: ok (${seen} lockfile entries, exact versions from the npm registry)`);
