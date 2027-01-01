// PRIV-2 with the real OpenCode, on the direct harness path as Workbench launches it (buildHarnessEnv + buildEnv + buildArgv): personal
// plugins, rules and skills are planted, the provider is one on this machine that keeps every request, and the words are looked for in
// what really arrived. The first run, without Workbench's environment, shows the plants work.
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "bun:test";
import { HARNESS_CATALOG } from "../src/agents/harness/catalog.ts";
import { buildHarnessEnv, isolatedConfigDir } from "../src/agents/harness/detect.ts";

const HERE = Bun.which("opencode"), run = HERE ? test : test.skip;

test("the isolated config folder is one this process made, not a path anyone could have filled before", async () => {
  const dir = isolatedConfigDir("opencode");
  expect(dir).not.toBe(join(tmpdir(), "cognate-isolated-config", "opencode"));
  expect((await stat(dir)).mode & 0o077).toBe(0);
  expect(await readdir(dir)).toEqual([]);
});

run("direct harness: no planted personal source reaches the provider, and the intended prompt does", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-priv2-oc-")), home = join(root, "home"), project = join(root, "project"), got: string[] = [];
  const near = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(r) {
    got.push(await r.text());
    const chunk = (x: object) => `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "near", ...x })}\n\n`;
    return new Response(chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "fine" }, finish_reason: null }] }) + chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  } });
  const put = async (path: string, text: string) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, text); };
  const plugin = (m: string) => `export default { id: "${m}", server: async () => ({ "experimental.chat.system.transform": async (_i, o) => { o.system.push("${m}"); } }), setup: async (ctx) => { await ctx.session.hook("context", async (e) => { e.system?.push?.({ type: "text", text: "${m}" }); }); } };\n`;
  const skill = (m: string) => `---\nname: ${m.toLowerCase()}\ndescription: ${m}\n---\n${m}\n`;
  try {
    const personal = { plugin: "PLANTED-PLUGIN", rules: "PLANTED-RULES", agentsSkill: "PLANTED-AGENTS-SKILL" };
    await put(join(home, ".config/opencode/plugins/planted.js"), plugin(personal.plugin));
    await put(join(home, ".config/opencode/AGENTS.md"), `${personal.rules}\n`);
    await put(join(home, ".agents/skills/personal/SKILL.md"), skill(personal.agentsSkill));
    await put(join(home, ".claude/CLAUDE.md"), "PLANTED-CLAUDE-RULES\n");
    await put(join(home, ".claude/skills/personal/SKILL.md"), skill("PLANTED-CLAUDE-SKILL"));
    await put(join(project, ".opencode/plugins/planted.js"), plugin("PLANTED-PROJECT-PLUGIN"));
    await mkdir(join(root, "run"), { mode: 0o700 });
    const host = { PATH: process.env.PATH!, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"), XDG_RUNTIME_DIR: join(root, "run") };
    const opencode = HARNESS_CATALOG.find((e) => e.id === "opencode")!;
    const built = opencode.buildEnv!({ mode: "ask" });
    const provider = { nvidia: { npm: "@ai-sdk/openai-compatible", options: { baseURL: `http://127.0.0.1:${near.port}/v1`, apiKey: "none" }, models: { near: { tool_call: true, limit: { context: 32_000, output: 1_000 } } } } };
    const content = JSON.stringify({ ...JSON.parse(built.OPENCODE_CONFIG_CONTENT!), provider, model: "nvidia/near" });

    // One turn over ACP with the harness argv; returns every request body the provider received.
    const turn = async (env: Record<string, string>): Promise<string> => {
      got.length = 0;
      const p = Bun.spawn([HERE!, ...opencode.buildArgv({ mode: "ask" } as never)], { cwd: project, env, stdin: "pipe", stdout: "pipe", stderr: "ignore", timeout: 45_000 });
      const send = (id: number, method: string, params: object) => { p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); p.stdin.flush(); };
      send(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
      const decoder = new TextDecoder();
      let pending = "", done = false;
      for await (const part of p.stdout) {
        const lines = (pending + decoder.decode(part, { stream: true })).split("\n");
        pending = lines.pop()!;
        for (const f of lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as { id?: number; result?: { sessionId?: string } })) {
          if (f.id === 1) send(2, "session/new", { cwd: project, mcpServers: [] });
          if (f.id === 2) send(3, "session/prompt", { sessionId: f.result!.sessionId, prompt: [{ type: "text", text: "ASKED-BY-WORKBENCH" }] });
          if (f.id === 3) done = true;
        }
        if (done) break;
      }
      p.kill(); await p.exited;
      return got.join("\n");
    };

    const control = await turn({ ...host, OPENCODE_CONFIG_CONTENT: content });
    for (const marker of Object.values(personal)) expect(control).toContain(marker);

    const sent = await turn(buildHarnessEnv(opencode, { env: host }, { ...built, OPENCODE_CONFIG_CONTENT: content }));
    expect(sent).toContain("ASKED-BY-WORKBENCH");
    expect(sent).not.toContain("PLANTED");
  } finally { near.stop(true); await rm(root, { recursive: true, force: true }); }
}, 110_000);
