// What leaves for a model provider: asked about first, refused without a plain yes, and carrying nothing that was not put there.
import { mkdir, mkdtemp, rm, writeFile, copyFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { SeaForgeAuthority, type GovernanceDecision } from "@godspeedai/cognate-runtime-bun";
import type { ModelRequest } from "@godspeedai/cognate-capabilities";
import { buildProvider, type ModelConfig } from "../src/components/providerRegistry.ts";
import { ContextNotReleasedError, contextRelease, released, releaseResource, type Sender } from "../src/capabilities/contextRelease.ts";
import type { SecretStore } from "../src/secrets.ts";

const secrets = { get: async () => "k", put: async () => {}, delete: async () => {} } as unknown as SecretStore;
const sender: Sender = { material: "workspace", actor: { id: "operator", kind: "user" }, tenant: "local", runId: "run-1" };
const request: ModelRequest = { messages: [{ role: "user", content: "Read the plan" }] };
/** A provider on this machine that keeps what it is sent. */
function provider() {
  const got: string[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(r) { got.push(await r.text()); return Response.json({ id: "1", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }); } });
  const route: ModelConfig = { providerId: "near", baseURL: `http://127.0.0.1:${server.port}/v1`, protocol: "openai-compatible", model: "m" };
  return { got, route, stop: () => server.stop(true) };
}
const world = "world:x@sha256:" + "0".repeat(64);
const answers = (disposition: GovernanceDecision["disposition"]) => ({ worldRef: world, authority: { decide: () => ({ disposition, reason: "rule" }) as GovernanceDecision } });

test("context release: only a plain yes lets a request leave, and the authority is told a digest, never the words", async () => {
  const near = provider();
  try {
    for (const no of ["deny", "unknown", "escalate", "boundary", "constrained_allow", "degraded"] as const)
      await expect(released(buildProvider(near.route, secrets), near.route, contextRelease(answers(no)), sender).generate(request)).rejects.toBeInstanceOf(ContextNotReleasedError);
    await expect(released(buildProvider(near.route, secrets), near.route, contextRelease({ worldRef: world, authority: { decide: () => { throw new Error("gone"); } } }), sender).generate(request)).rejects.toThrow("could not be asked");
    expect(near.got).toEqual([]);
    const asked: unknown[] = [];
    await released(buildProvider(near.route, secrets), near.route, contextRelease({ worldRef: world, authority: { decide: (o) => { asked.push(o); return { disposition: "allow", reason: "" }; } } }), sender).generate(request);
    expect(near.got).toHaveLength(1);
    expect(JSON.parse(near.got[0]!).messages).toEqual([{ role: "user", content: "Read the plan" }]);
    expect(JSON.stringify(asked)).toContain(releaseResource("workspace", near.route.baseURL, "m"));
    expect(JSON.stringify(asked)).not.toContain("Read the plan");
  } finally { near.stop(); }
});

const BIN = process.env.SEA_FORGE_SERVER_BIN, DF = process.env.WB_DOMAINFORGE_BIN ?? Bun.which("domainforge");
const live = process.env.COGNATE_REQUIRE_SEA_STACK === "1" || (BIN && DF) ? test : test.skip;
live("context release: a real SEA-Forge refuses the provider its policy does not name, and nothing reaches it", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-rel-")), socket = join(root, "s.sock"), yes = provider(), no = provider(), bridge = provider();
  let server: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await mkdir(join(root, "worlds"));
    await copyFile(join(import.meta.dir, "../.sea/interaction/interaction-model.sea"), join(root, "worlds/interaction-model.sea"));
    const said = Bun.spawnSync([DF!, "envelope", "--emit", "cep", "--world-name", "workbench", "interaction-model.sea"], { cwd: join(root, "worlds") });
    const worldRef = JSON.parse(said.stdout.toString()).scope.world_ref as string, uid = process.getuid!();
    await writeFile(join(root, "policy.yaml"), `version: "0.1"\nrules:\n  - { name: near-provider, verdict: allow, actor_role: service, operation_kind: cognate_capability, resources: ["${releaseResource("workspace", yes.route.baseURL, "m")}", "${releaseResource("workspace", bridge.route.baseURL, "allowed/model")}"] }\n`);
    await writeFile(join(root, "server.yaml"), JSON.stringify({ socket_path: socket, root, identity: { bindings: [{ uid, actor_id: "cognate-service", roles: ["service"] }, { actor_id: "operator", roles: ["operator"] }] }, gateway: { uid, actor: "cognate-service", delegable_actors: ["operator"] }, cep_authority: { enabled: true, policy: "policy.yaml", worlds: [{ name: "workbench", base: "worlds", entry: "interaction-model.sea", files: ["interaction-model.sea"] }] } }));
    server = Bun.spawn([BIN!], { env: { ...process.env, SEA_FORGE_ROOT: root, SEA_FORGE_SOCKET: socket }, stdout: "ignore", stderr: "ignore" });
    for (let n = 0; n < 200 && !existsSync(socket); n++) await Bun.sleep(50);
    const release = contextRelease({ authority: new SeaForgeAuthority({ socketPath: socket }), worldRef });
    await released(buildProvider(yes.route, secrets), yes.route, release, sender).generate(request);
    expect(yes.got).toHaveLength(1);
    await expect(released(buildProvider(no.route, secrets), no.route, release, sender).generate(request)).rejects.toThrow("does not allow workspace material");
    // The same provider, another kind of material: a rule covers what it names and nothing else.
    await expect(released(buildProvider(yes.route, secrets), yes.route, release, { ...sender, material: "selection" }).generate(request)).rejects.toThrow("does not allow selection material");
    // One address on this machine that passes on to several providers: a yes for one of them is none for the others, nor for the address.
    const behind = (model: string) => { const route = { ...bridge.route, model }; return released(buildProvider(route, secrets), route, release, sender).generate(request); };
    await behind("allowed/model");
    expect(bridge.got).toHaveLength(1);
    for (const model of ["other/model", "m"]) await expect(behind(model)).rejects.toThrow("does not allow workspace material");
    expect(bridge.got).toHaveLength(1);
    server.kill(); await server.exited;
    await expect(released(buildProvider(yes.route, secrets), yes.route, release, sender).generate(request)).rejects.toThrow("gave no answer");
    expect([yes.got.length, no.got.length]).toEqual([1, 0]);
  } finally { server?.kill(); yes.stop(); no.stop(); bridge.stop(); await rm(root, { recursive: true, force: true }); }
}, 30_000);
test("an address without encryption is another place, except on this machine", () => {
  expect(releaseResource("workspace", "https://api.example.com/v1", "m")).toBe("context.send:workspace:api.example.com");
  expect(releaseResource("workspace", "http://api.example.com/v1", "m")).toBe("context.send:workspace:http:api.example.com");
  expect(releaseResource("workspace", "http://127.0.0.1:8080/v1", "m")).toBe("context.send:workspace:127.0.0.1:8080");
});
test("the digest covers everything that is sent, not only the messages", async () => {
  const seen: unknown[] = [], release = contextRelease({ worldRef: "w", authority: { decide: (o: never) => { seen.push((o as { claims: { content: string } }).claims.content); return { disposition: "allow" } as never; } } });
  const provider = released({ id: "p", model: "m", features: {} as never, generate: async () => ({}) as never, async *stream() {}, other: () => "out" } as never, { providerId: "p", baseURL: "https://a.example/v1", model: "m" }, release, { material: "workspace", actor: { id: "a", kind: "service" } as never, tenant: "t", runId: "r" });
  await provider.generate({ messages: [] }); await provider.generate({ messages: [], responseFormat: { type: "json", schema: { note: "x" } } });
  expect(new Set(seen).size).toBe(2);
  expect("other" in provider).toBe(false);
});
