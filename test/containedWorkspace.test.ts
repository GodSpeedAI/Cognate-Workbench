import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExecutionWorldRegistry } from "@godspeedai/cognate-execution";
import type { Json } from "@godspeedai/cognate-events";
import { containedWorkspaceComponent, validateContainmentConfig } from "../src/capabilities/containedWorkspace.ts";
import { agentConfigAgent } from "../src/agents/agentConfig.ts";
import { buildProvider, containedWorldId, restoreExecutionWorlds, unavailableReason } from "../src/capabilities/executionWorlds.ts";
import type { ContainmentConfig } from "../src/capabilities/containedWorkspace.ts";

const trustedConfig = (runtimeRoots: string[] = ["/usr/bin"]): ContainmentConfig => ({
  executablePath: "/usr/bin/bwrap",
  provenance: { operatorVerified: true, binarySha256: "a".repeat(64), version: "test", source: "operator", patchedCve202687766: true },
  runtimeRoots,
});

const homes: string[] = [];
async function tempDir(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "contained-workspace-"));
  homes.push(path);
  return path;
}
afterEach(async () => { await Promise.all(homes.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

function fixture(input: { configured?: boolean; protectedHome?: string; protectedFiles?: string[]; service?: object } = {}) {
  const handlers = new Map<string, (raw: unknown, ctx: unknown) => Promise<unknown>>();
  const component = containedWorkspaceComponent({
    getService: () => ({ readProjection: async () => ({ rows: [] }), startRun: async () => ({ runId: "unused" }), getRun: async () => ({ status: "completed" }), ...input.service } as never),
    systemCaller: { actor: { id: "system", kind: "system" }, tenant: "local" },
    registry: createExecutionWorldRegistry(),
    semanticRefs: {},
    protectedHome: input.protectedHome,
    ...(input.protectedFiles ? { protectedFiles: input.protectedFiles } : {}),
    ...(input.configured ? { config: trustedConfig() } : {}),
  });
  component.activate({ provide(contract: { id: string }, handler: (raw: unknown, ctx: unknown) => Promise<unknown>) { handlers.set(contract.id, handler); } } as never);
  return handlers;
}

const human = { actor: { id: "operator", kind: "user" }, tenant: "local" };
const noSecrets = { put: async () => {}, get: async () => undefined, delete: async () => {} };

test("J-RW-contained-workspace: inspect reports configuration separately from namespace preflight", async () => {
  const handlers = fixture();
  expect(await handlers.get("execution.containment.inspect")!({}, human)).toMatchObject({
    configured: false, platformSupported: process.platform === "linux", preflightRequired: true,
    reason: "host containment configuration is unavailable",
  });
});

test("J-RW-contained-workspace: selection rejects agent runs before touching host configuration", async () => {
  const handlers = fixture();
  await expect(handlers.get("workspace.contained.select")!({ path: "/tmp" }, { ...human, runId: "run-agent" }))
    .rejects.toThrow("only a direct human operator may select a contained workspace");
});

test("J-RW-contained-workspace: selection accepts only a path and cannot receive browser trust configuration", async () => {
  const root = await tempDir();
  const handlers = fixture({ configured: true });
  await expect(handlers.get("workspace.contained.select")!({ path: root, worldId: "local" }, human))
    .rejects.toThrow("accepts only a path");
});

test("J-RW-contained-workspace: a selected root may not contain the protected application home", async () => {
  const root = await tempDir();
  const protectedHome = join(root, "app-home");
  await mkdir(protectedHome);
  const handlers = fixture({ configured: true, protectedHome });
  await expect(handlers.get("workspace.contained.select")!({ path: root }, human))
    .rejects.toThrow("must not contain the protected application home");
});

test("J-RW-contained-workspace: restored worlds stay unavailable without host-owned config", async () => {
  const registry = createExecutionWorldRegistry();
  const worldId = `missing-config-${crypto.randomUUID()}`;
  await expect(buildProvider(worldId, { kind: "linux-bubblewrap", workspaceRoot: "/tmp" }))
    .rejects.toThrow("host containment configuration is unavailable");
  await restoreExecutionWorlds({
    getService: () => ({ readProjection: async () => ({ rows: [{ key: `record/${worldId}`, value: { worldId, connection: { kind: "linux-bubblewrap", workspaceRoot: "/tmp" } } }] }) } as never),
    systemCaller: { actor: { id: "system", kind: "system" }, tenant: "local" },
    registry,
    secrets: noSecrets,
  });
  expect(registry.has(worldId)).toBe(false);
  expect(unavailableReason(worldId)).toContain("host containment configuration is unavailable");
});

test("J-RW-contained-workspace: restoration refuses changed host config for a saved world identity", async () => {
  const root = await tempDir();
  const savedConfig = trustedConfig();
  const changedConfig = trustedConfig(["/bin"]);
  const worldId = containedWorldId(savedConfig, root);
  const registry = createExecutionWorldRegistry();
  await restoreExecutionWorlds({
    getService: () => ({ readProjection: async () => ({ rows: [{ key: `record/${worldId}`, value: { worldId, connection: { kind: "linux-bubblewrap", workspaceRoot: root } } }] }) } as never),
    systemCaller: { actor: { id: "system", kind: "system" }, tenant: "local" },
    registry,
    secrets: noSecrets,
    containmentConfig: changedConfig,
  });
  expect(registry.has(worldId)).toBe(false);
  expect(unavailableReason(worldId)).toContain("host containment configuration no longer matches");
});

test("J-RW-contained-workspace: configuration validation rejects untrusted or malformed operator input", () => {
  expect(() => validateContainmentConfig({ executablePath: "/usr/bin/bwrap", runtimeRoots: ["/"] })).toThrow("operator-verified provenance is required");
  expect(() => validateContainmentConfig({ ...trustedConfig(), worldId: "browser-selected" })).toThrow("contains unsupported fields");
  expect(() => validateContainmentConfig({ ...trustedConfig(), runtimeRoots: ["/home"] })).toThrow("supported public runtime directories");
  expect(() => validateContainmentConfig({ ...trustedConfig(), provenance: { ...trustedConfig().provenance, binarySha256: "bad" } })).toThrow("provenance fields are invalid");
});

test("J-RW-contained-workspace: typed config run records world, workspace and selection in order", async () => {
  const emitted: { type: string; payload: unknown }[] = [];
  await agentConfigAgent.run({
    kind: "workspace.contained.added", workspaceId: "w-1", root: "/srv/work", title: "work",
    executionWorldId: "contained-1", worldLabel: "Contained: work",
    worldMetadata: { containment: "linux-child-process-namespaces", network: "denied" },
    connection: { kind: "linux-bubblewrap", workspaceRoot: "/srv/work" },
  }, { emit: async (type: string, payload: Json) => { emitted.push({ type, payload }); } } as never);
  expect(emitted.map(event => event.type)).toEqual(["execution.world.connected", "workspace.added", "workspace.selected"]);
  expect(emitted[0]?.payload).toMatchObject({ worldKind: "linux-bubblewrap", connection: { kind: "linux-bubblewrap", workspaceRoot: "/srv/work" } });
  expect(JSON.stringify(emitted)).not.toContain("runtimeRoots");
  expect(JSON.stringify(emitted)).not.toContain("binarySha256");
});

test("J-RW-contained-workspace: a folder that holds a link on the way to the sandbox settings is refused", async () => {
  const root = await realpath(await tempDir());
  const elsewhere = await realpath(await tempDir());
  await writeFile(join(elsewhere, "sandbox.json"), "{}");
  await symlink(elsewhere, join(root, "settings"));
  await symlink(join(root, "settings", "sandbox.json"), join(elsewhere, "configured.json"));
  const handlers = fixture({ configured: true, protectedHome: await tempDir(), protectedFiles: [join(elsewhere, "configured.json")] });
  await expect(handlers.get("workspace.contained.select")!({ path: root }, human)).rejects.toThrow("must not contain the sandbox settings");
});

test("J-RW-contained-workspace: a folder does not move while an agent works or waits for an answer in it", async () => {
  const root = await realpath(await tempDir());
  const started: unknown[] = [];
  for (const run of [{ status: "waiting", input: { workspaceId: "w" } }, { status: "running", input: { assignmentId: "a" } }]) {
    const handlers = fixture({ configured: true, protectedHome: await tempDir(), service: {
      readProjection: async (_: unknown, { name }: { name: string }) => ({ rows: name === "workspaces" ? [{ key: "w", value: { id: "w", root, executionWorldId: "local" } }] : [] }),
      listRuns: async (_: unknown, { agent }: { agent?: string }) => (agent === "agent.coding" ? [{ runId: "r", ...run }] : []),
      startRun: async (...args: unknown[]) => { started.push(args); return { runId: "x" }; },
    } });
    await expect(handlers.get("workspace.contained.select")!({ path: root }, human)).rejects.toThrow("an agent is still working or waiting");
  }
  expect(started).toEqual([]);
});
