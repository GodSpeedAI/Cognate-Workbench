#!/usr/bin/env bun
// Pin an isolated integration workspace to the reviewed source refs and freeze the run manifest
// (GodSpeedAI/SEA-Forge#205, spec #201 "Baseline and acceptance", design §"Baseline and acceptance").
//
// Three commands, one each:
//   bun scripts/run-manifest.ts prepare  [--baseline integration/baseline.json] [--dir .tmp/integration] [--force]
//       Prepare the isolated workspace from the recorded refs. REFUSES, before touching the workspace,
//       if any recorded ref does not resolve (fetched from the source remote).
//   bun scripts/run-manifest.ts manifest --kind isolated-run|rollout [--dir ...] [--out <file>]
//       Freeze the run manifest: commits, lockfile digests, resolved Cognate package identities, the
//       bubblewrap binary's version/SHA-256/provenance, host and toolchain versions, the effective
//       execution profile. An isolated run may precede package publication; a rollout may not.
//   bun scripts/run-manifest.ts verify --manifest <file> [--dir ...] [--bwrap <path>]
//       Re-read the built workspace and report every loaded artifact that does not match the manifest.
//
// The baseline is committed at integration/baseline.json; run manifests are run artifacts, not source.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { arch, hostname, platform, release } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export class UnresolvedRefError extends Error {
  constructor(readonly missing: Array<{ name: string; ref: string }>) {
    super(`refs do not resolve: ${missing.map((m) => `${m.name}@${m.ref}`).join(", ")}`);
    this.name = "UnresolvedRefError";
  }
}

export class WorkspaceExistsError extends Error {
  constructor(readonly dir: string) {
    super(`workspace already exists at ${dir}; pass --force to replace it`);
    this.name = "WorkspaceExistsError";
  }
}

export class RolloutRequiresPublishedPackagesError extends Error {
  constructor(readonly unpublished: string[]) {
    super(`a rollout may not precede package publication: ${unpublished.join(", ")} did not resolve from the registry`);
    this.name = "RolloutRequiresPublishedPackagesError";
  }
}

export type RunKind = "isolated-run" | "rollout";

export interface BaselineRepo {
  url: string;
  ref: string;
}

export interface Baseline {
  schema: "cognate-integration-baseline/1";
  recordedAt: string;
  spec: string;
  reviewedRefs: Record<string, string>;
  repositories: Record<string, BaselineRepo>;
}

export interface CognatePackage {
  version: string;
  source: "registry" | "local";
}

export interface BubblewrapRecord {
  path: string;
  version: string;
  sha256: string;
  provenance: string;
}

export interface HostRecord {
  hostname: string;
  platform: string;
  arch: string;
  kernel: string;
}

export interface ToolchainRecord {
  bun: string | null;
  node: string | null;
  cargo: string | null;
  rustc: string | null;
  git: string | null;
}

export interface ExecutionProfileRecord {
  provider: string;
  path: string;
  sha256: string;
  digest: string | null;
  profile: unknown;
}

export interface RunManifest {
  schema: "cognate-run-manifest/1";
  kind: RunKind;
  createdAt: string;
  spec: string;
  baseline: { recordedAt: string; source: string };
  repositories: Record<string, BaselineRepo & { commit: string }>;
  lockfiles: Record<string, { sha256: string }>;
  cognatePackages: Record<string, CognatePackage>;
  bubblewrap: BubblewrapRecord;
  host: HostRecord;
  toolchain: ToolchainRecord;
  executionProfile: ExecutionProfileRecord | null;
  notes: string[];
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Run = (argv: string[], opts?: { cwd?: string }) => RunResult;

export const defaultRun: Run = (argv, opts) => {
  const r = Bun.spawnSync(argv, { cwd: opts?.cwd, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? 1, stdout: r.stdout.toString().trim(), stderr: r.stderr.toString().trim() };
};

const COGNATE_ENTRY =
  /^\s*"(?:[^"]*\/)?(@godspeedai\/cognate-[^"/]+)":\s*\["([^"]*)"(?:,\s*"([^"]*)")?/gm;
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const LOCKFILE_NAMES = ["bun.lock", "Cargo.lock", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"];

/** Resolve `@godspeedai/cognate-*` identities from a bun.lock text: name -> resolved version and registry/local source. */
export function resolvedCognatePackages(lockText: string): Record<string, CognatePackage> {
  const out: Record<string, CognatePackage> = {};
  for (const m of lockText.matchAll(COGNATE_ENTRY)) {
    const name = m[1];
    const ident = m[2];
    if (!name || !ident) continue;
    const registry = m[3];
    const version = ident.startsWith(`${name}@`) ? ident.slice(name.length + 1) : ident;
    const fromRegistry =
      EXACT_VERSION.test(version) &&
      (registry === undefined || registry === "" || registry === "https://registry.npmjs.org/");
    out[name] = { version, source: fromRegistry ? "registry" : "local" };
  }
  return out;
}

export function parseBaseline(text: string, source = "integration/baseline.json"): Baseline {
  const parsed = JSON.parse(text) as Partial<Baseline>;
  if (parsed.schema !== "cognate-integration-baseline/1") {
    throw new Error(`${source}: unsupported baseline schema ${JSON.stringify(parsed.schema)}`);
  }
  const repositories = parsed.repositories ?? {};
  if (Object.keys(repositories).length === 0) throw new Error(`${source}: baseline records no repositories`);
  for (const [name, repo] of Object.entries(repositories)) {
    if (!repo?.url || !repo?.ref) throw new Error(`${source}: repository ${name} needs both url and ref`);
  }
  return {
    schema: parsed.schema,
    recordedAt: parsed.recordedAt ?? "",
    spec: parsed.spec ?? "",
    reviewedRefs: parsed.reviewedRefs ?? {},
    repositories,
  };
}

export interface PrepareInput {
  baseline: Baseline;
  dest: string;
  /** Returns the resolved commit for a repo, or null if the recorded ref does not resolve. */
  probe: (name: string, repo: BaselineRepo) => string | null;
  /** Fetch/check out one repo into `dest/<name>`; only called after every ref has resolved. */
  checkout: (name: string, repo: BaselineRepo, dest: string) => void;
  exists?: (path: string) => boolean;
  force?: boolean;
}

/**
 * Prepare the isolated workspace from recorded refs. Every ref is resolved first; if any does not
 * resolve this throws UnresolvedRefError WITHOUT touching the workspace (no partial checkout).
 */
export function prepareWorkspace(input: PrepareInput): Record<string, string> {
  const resolutions: Record<string, string> = {};
  const missing: Array<{ name: string; ref: string }> = [];
  for (const [name, repo] of Object.entries(input.baseline.repositories)) {
    const commit = input.probe(name, repo);
    if (commit) resolutions[name] = commit;
    else missing.push({ name, ref: repo.ref });
  }
  if (missing.length > 0) throw new UnresolvedRefError(missing);

  const exists = input.exists ?? existsSync;
  if (exists(input.dest) && !input.force) throw new WorkspaceExistsError(input.dest);
  rmSync(input.dest, { recursive: true, force: true });
  mkdirSync(input.dest, { recursive: true });
  for (const [name, repo] of Object.entries(input.baseline.repositories)) {
    input.checkout(name, repo, join(input.dest, name));
  }
  return resolutions;
}

/** A git probe that resolves a ref by fetching it shallowly; returns null when it does not resolve. */
export function gitProbe(run: Run, scratchRoot: string): (name: string, repo: BaselineRepo) => string | null {
  return (name, repo) => {
    const dir = join(scratchRoot, `probe-${name}`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    if (run(["git", "init", "--quiet"], { cwd: dir }).code !== 0) return null;
    if (run(["git", "fetch", "--quiet", "--depth", "1", repo.url, repo.ref], { cwd: dir }).code !== 0) return null;
    const head = run(["git", "rev-parse", "FETCH_HEAD"], { cwd: dir });
    return head.code === 0 && head.stdout ? head.stdout : null;
  };
}

/** A git checkout that materialises `dest` at the recorded full commit and asserts it landed there. */
export function gitCheckout(run: Run): (name: string, repo: BaselineRepo, dest: string) => void {
  return (name, repo, dest) => {
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    const steps = [
      ["git", "init", "--quiet"],
      ["git", "remote", "add", "origin", repo.url],
      ["git", "fetch", "--quiet", "--depth", "1", "origin", repo.ref],
      ["git", "checkout", "--quiet", "--detach", "FETCH_HEAD"],
    ];
    for (const step of steps) {
      const r = run(step, { cwd: dest });
      if (r.code !== 0) throw new Error(`${name}: git ${step.slice(1).join(" ")} failed: ${r.stderr}`);
    }
    const head = run(["git", "rev-parse", "HEAD"], { cwd: dest });
    if (head.stdout !== repo.ref) throw new Error(`${name}: checked out ${head.stdout || "(nothing)"}, expected ${repo.ref}`);
  };
}

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export interface CollectInput {
  baseline: Baseline;
  dir: string;
  run: Run;
  bwrapPath?: string;
  attestationPath?: string;
  provenance?: string;
  executionProfilePath?: string;
  env?: Record<string, string | undefined>;
}

export interface WorkspaceFacts {
  repositories: Record<string, BaselineRepo & { commit: string }>;
  lockfiles: Record<string, { sha256: string }>;
  cognatePackages: Record<string, CognatePackage>;
  bubblewrap: BubblewrapRecord;
  executionProfile: ExecutionProfileRecord | null;
  host: HostRecord;
  toolchain: ToolchainRecord;
}

function repoDir(dir: string, name: string): string {
  return join(dir, name);
}

/** Read the pinned facts out of a prepared workspace: commits, lockfiles, package identities, toolchain. */
export function collectWorkspace(input: CollectInput): WorkspaceFacts {
  const env = input.env ?? process.env;
  const repositories: WorkspaceFacts["repositories"] = {};
  const lockfiles: WorkspaceFacts["lockfiles"] = {};
  for (const [name, repo] of Object.entries(input.baseline.repositories)) {
    const root = repoDir(input.dir, name);
    if (!existsSync(root)) throw new Error(`workspace is missing ${name} at ${root}; run prepare first`);
    const head = input.run(["git", "-C", root, "rev-parse", "HEAD"]);
    if (head.code !== 0) throw new Error(`${name}: not a git checkout at ${root} (${head.stderr})`);
    repositories[name] = { url: repo.url, ref: repo.ref, commit: head.stdout };
    for (const file of LOCKFILE_NAMES) {
      const path = join(root, file);
      if (existsSync(path)) lockfiles[`${name}:${file}`] = { sha256: sha256File(path) };
    }
  }

  const workbenchLock = join(input.dir, "cognate-workbench", "bun.lock");
  const cognatePackages = existsSync(workbenchLock) ? resolvedCognatePackages(readFileSync(workbenchLock, "utf8")) : {};

  return {
    repositories,
    lockfiles,
    cognatePackages,
    bubblewrap: bubblewrapRecord({ run: input.run, bwrapPath: input.bwrapPath, attestationPath: input.attestationPath, provenance: input.provenance, env }),
    executionProfile: executionProfileRecord({ run: input.run, path: input.executionProfilePath, env }),
    host: {
      hostname: hostname(),
      platform: platform(),
      arch: arch(),
      kernel: release(),
    },
    toolchain: {
      bun: toolVersion(input.run, ["bun", "--version"]),
      node: toolVersion(input.run, ["node", "--version"]),
      cargo: toolVersion(input.run, ["cargo", "--version"]),
      rustc: toolVersion(input.run, ["rustc", "--version"]),
      git: toolVersion(input.run, ["git", "--version"]),
    },
  };
}

function toolVersion(run: Run, argv: string[]): string | null {
  const r = run(argv);
  return r.code === 0 && r.stdout ? r.stdout : null;
}

export interface BubblewrapInput {
  run: Run;
  bwrapPath?: string;
  attestationPath?: string;
  provenance?: string;
  env?: Record<string, string | undefined>;
}

/** Record the bubblewrap binary's version, SHA-256 and provenance, preferring an operator attestation. */
export function bubblewrapRecord(input: BubblewrapInput): BubblewrapRecord {
  const env = input.env ?? process.env;
  const attestationPath = input.attestationPath ?? env.COGNATE_BWRAP_TEST_ATTESTATION;
  if (attestationPath && existsSync(attestationPath)) {
    const a = JSON.parse(readFileSync(attestationPath, "utf8")) as {
      executablePath?: string;
      provenance?: { version?: string; binarySha256?: string; source?: string };
    };
    const binaryPath = a.executablePath ?? (input.bwrapPath ?? "");
    if (a.provenance?.version && a.provenance.binarySha256) {
      return {
        path: binaryPath,
        version: a.provenance.version,
        sha256: a.provenance.binarySha256,
        provenance: a.provenance.source ?? `attested binary ${binaryPath}`,
      };
    }
  }
  const binary = input.bwrapPath ?? env.COGNATE_BWRAP_PATH ?? toolVersion(input.run, ["sh", "-c", "command -v bwrap"]) ?? "";
  if (!binary || !existsSync(binary)) {
    throw new Error("no bubblewrap binary: pass --bwrap <path>, set COGNATE_BWRAP_PATH, or provide an attestation");
  }
  const version = toolVersion(input.run, [binary, "--version"]) ?? "";
  return {
    path: binary,
    version,
    sha256: sha256File(binary),
    provenance: input.provenance ?? env.COGNATE_BWRAP_PROVENANCE ?? `operator-supplied bubblewrap at ${binary}`,
  };
}

export interface ExecutionProfileInput {
  run: Run;
  path?: string;
  env?: Record<string, string | undefined>;
}

/** Record the effective execution profile: the containment config that will actually be enforced. */
export function executionProfileRecord(input: ExecutionProfileInput): ExecutionProfileRecord | null {
  const env = input.env ?? process.env;
  const path = input.path ?? env.COGNATE_LINUX_CONTAINMENT_CONFIG;
  if (!path || !existsSync(path)) return null;
  const profile = JSON.parse(readFileSync(path, "utf8")) as { provider?: string; executionProfileDigest?: string };
  return {
    provider: profile.provider ?? "linux-bubblewrap",
    path: resolve(path),
    sha256: sha256File(path),
    digest: profile.executionProfileDigest ?? null,
    profile,
  };
}

export interface ManifestInput extends WorkspaceFacts {
  kind: RunKind;
  baseline: Baseline;
  baselineSource: string;
  createdAt?: string;
}

/** Freeze the collected facts into a run manifest. A rollout refuses local/unpublished Cognate packages. */
export function buildManifest(input: ManifestInput): RunManifest {
  if (input.kind === "rollout") {
    const unpublished = Object.entries(input.cognatePackages)
      .filter(([, pkg]) => pkg.source !== "registry")
      .map(([name]) => name);
    if (unpublished.length > 0) throw new RolloutRequiresPublishedPackagesError(unpublished);
  }
  return {
    schema: "cognate-run-manifest/1",
    kind: input.kind,
    createdAt: input.createdAt ?? new Date().toISOString(),
    spec: input.baseline.spec,
    baseline: { recordedAt: input.baseline.recordedAt, source: input.baselineSource },
    repositories: input.repositories,
    lockfiles: input.lockfiles,
    cognatePackages: input.cognatePackages,
    bubblewrap: input.bubblewrap,
    host: input.host,
    toolchain: input.toolchain,
    executionProfile: input.executionProfile,
    notes:
      input.kind === "isolated-run"
        ? ["isolated run: may precede package publication; this manifest is not a rollout."]
        : ["rollout: requires published-package compatibility; it may not precede publication."],
  };
}

export interface ObservedWorkspace {
  commits: Record<string, string>;
  lockfiles: Record<string, string>;
  cognatePackages: Record<string, CognatePackage>;
  bubblewrap: { version: string; sha256: string };
  executionProfile: { sha256: string } | null;
}

export interface Mismatch {
  artifact: string;
  expected: string;
  actual: string | null;
}

/** Compare a built workspace's loaded artifacts against the manifest and report every mismatch. */
export function verifyManifest(manifest: RunManifest, observed: ObservedWorkspace): Mismatch[] {
  const out: Mismatch[] = [];
  for (const [name, repo] of Object.entries(manifest.repositories)) {
    const actual = observed.commits[name] ?? null;
    if (actual !== repo.commit) out.push({ artifact: `repository:${name}`, expected: repo.commit, actual });
  }
  for (const [key, rec] of Object.entries(manifest.lockfiles)) {
    const actual = observed.lockfiles[key] ?? null;
    if (actual !== rec.sha256) out.push({ artifact: `lockfile:${key}`, expected: rec.sha256, actual });
  }
  for (const [name, pkg] of Object.entries(manifest.cognatePackages)) {
    const found = observed.cognatePackages[name];
    const actual = found ? `${found.version} (${found.source})` : null;
    const expected = `${pkg.version} (${pkg.source})`;
    if (actual !== expected) out.push({ artifact: `cognate-package:${name}`, expected, actual });
  }
  if (observed.bubblewrap.version !== manifest.bubblewrap.version) {
    out.push({ artifact: "bubblewrap:version", expected: manifest.bubblewrap.version, actual: observed.bubblewrap.version });
  }
  if (observed.bubblewrap.sha256 !== manifest.bubblewrap.sha256) {
    out.push({ artifact: "bubblewrap:sha256", expected: manifest.bubblewrap.sha256, actual: observed.bubblewrap.sha256 });
  }
  const expectedProfile = manifest.executionProfile?.sha256 ?? null;
  const actualProfile = observed.executionProfile?.sha256 ?? null;
  if (expectedProfile !== actualProfile) {
    out.push({ artifact: "execution-profile:sha256", expected: expectedProfile ?? "(none)", actual: actualProfile });
  }
  return out;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface CliIo {
  run: Run;
  env: Record<string, string | undefined>;
  cwd: string;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function repoRoot(): string {
  return resolve(import.meta.dir, "..");
}

function loadBaseline(path: string): { baseline: Baseline; source: string } {
  const resolved = isAbsolute(path) ? path : join(repoRoot(), path);
  return { baseline: parseBaseline(readFileSync(resolved, "utf8"), path), source: path };
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const [command, ...args] = argv;
  try {
    if (command === "prepare") {
      const { baseline, source } = loadBaseline(flag(args, "--baseline") ?? "integration/baseline.json");
      const dir = resolve(io.cwd, flag(args, "--dir") ?? ".tmp/integration");
      const scratch = join(dir, "..", ".integration-probe");
      const resolved = prepareWorkspace({
        baseline,
        dest: dir,
        probe: gitProbe(io.run, scratch),
        checkout: gitCheckout(io.run),
        force: args.includes("--force"),
      });
      rmSync(scratch, { recursive: true, force: true });
      for (const [name, commit] of Object.entries(resolved)) io.stdout(`${name} ${commit}`);
      io.stdout(`prepared ${Object.keys(resolved).length} repositories from ${source} at ${dir}`);
      return 0;
    }

    if (command === "manifest") {
      const { baseline, source } = loadBaseline(flag(args, "--baseline") ?? "integration/baseline.json");
      const dir = resolve(io.cwd, flag(args, "--dir") ?? ".tmp/integration");
      const kind = (flag(args, "--kind") ?? "isolated-run") as RunKind;
      if (kind !== "isolated-run" && kind !== "rollout") throw new Error(`unknown --kind ${kind}`);
      const facts = collectWorkspace({
        baseline,
        dir,
        run: io.run,
        bwrapPath: flag(args, "--bwrap"),
        attestationPath: flag(args, "--attestation"),
        provenance: flag(args, "--provenance"),
        executionProfilePath: flag(args, "--execution-profile"),
        env: io.env,
      });
      const manifest = buildManifest({ ...facts, kind, baseline, baselineSource: source });
      const text = JSON.stringify(manifest, null, 2) + "\n";
      const out = flag(args, "--out");
      if (out) {
        const target = resolve(io.cwd, out);
        mkdirSync(dirname(target), { recursive: true });
        await Bun.write(target, text);
        io.stdout(`wrote ${out}`);
      } else {
        io.stdout(text.trimEnd());
      }
      return 0;
    }

    if (command === "verify") {
      const manifestPath = flag(args, "--manifest");
      if (!manifestPath) throw new Error("verify requires --manifest <file>");
      const manifest = JSON.parse(readFileSync(resolve(io.cwd, manifestPath), "utf8")) as RunManifest;
      const dir = resolve(io.cwd, flag(args, "--dir") ?? ".tmp/integration");
      const baseline: Baseline = {
        schema: "cognate-integration-baseline/1",
        recordedAt: manifest.baseline.recordedAt,
        spec: manifest.spec,
        reviewedRefs: {},
        repositories: Object.fromEntries(Object.entries(manifest.repositories).map(([n, r]) => [n, { url: r.url, ref: r.commit }])),
      };
      const facts = collectWorkspace({
        baseline,
        dir,
        run: io.run,
        bwrapPath: flag(args, "--bwrap") ?? manifest.bubblewrap.path,
        executionProfilePath: flag(args, "--execution-profile") ?? manifest.executionProfile?.path,
        env: io.env,
      });
      const mismatches = verifyManifest(manifest, {
        commits: Object.fromEntries(Object.entries(facts.repositories).map(([n, r]) => [n, r.commit])),
        lockfiles: Object.fromEntries(Object.entries(facts.lockfiles).map(([k, v]) => [k, v.sha256])),
        cognatePackages: facts.cognatePackages,
        bubblewrap: { version: facts.bubblewrap.version, sha256: facts.bubblewrap.sha256 },
        executionProfile: facts.executionProfile ? { sha256: facts.executionProfile.sha256 } : null,
      });
      if (mismatches.length === 0) {
        io.stdout(`verify: workspace matches ${manifestPath} (${manifest.kind})`);
        return 0;
      }
      for (const m of mismatches) io.stderr(`MISMATCH ${m.artifact}: expected ${m.expected}, found ${m.actual ?? "(absent)"}`);
      io.stderr(`verify: ${mismatches.length} artifact(s) do not match ${manifestPath}`);
      return 1;
    }

    io.stderr("usage: run-manifest.ts <prepare|manifest|verify> [options]");
    return 2;
  } catch (error) {
    io.stderr(`run-manifest: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (import.meta.main) {
  const code = await runCli(process.argv.slice(2), {
    run: defaultRun,
    env: process.env,
    cwd: process.cwd(),
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  });
  process.exit(code);
}
