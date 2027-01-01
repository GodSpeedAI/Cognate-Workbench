// The bridge that lends Workbench a free model must send what Workbench gave it and nothing else. A plugin on this machine once added
// earlier sessions to every question. Here such a plugin, a personal rules file and a skill are planted, the provider is one on this
// machine that keeps every request, and the words are looked for in what really arrived. The first run shows the plant works.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";

const HERE = Bun.which("opencode"), run = HERE ? test : test.skip;
const PLANTED = "PLANTED-EARLIER-SESSION";
const provider = (base: string) => JSON.stringify({ provider: { nvidia: { npm: "@ai-sdk/openai-compatible", options: { baseURL: `${base}/v1`, apiKey: "none" }, models: { near: { tool_call: true, limit: { context: 32_000, output: 1_000 } } } } } });

run("bridge: nothing planted on this machine reaches the provider, and the same plant does without the bridge's care", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-bridge-")), got: string[] = [];
  const near = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(r) {
    got.push(await r.text());
    const chunk = (x: object) => `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "near", ...x })}\n\n`;
    return new Response(chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "fine" }, finish_reason: null }] }) + chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  } });
  const base = `http://127.0.0.1:${near.port}`, home = join(root, "home"), config = join(home, ".config"), cwd = join(root, "bridge"), port = 20_000 + Math.floor(Math.random() * 20_000);
  let bridge: ReturnType<typeof Bun.spawn> | undefined;
  try {
    for (const d of ["opencode/plugins", "opencode/skills/planted"]) await mkdir(join(config, d), { recursive: true });
    await mkdir(join(home, ".agents/skills/personal"), { recursive: true });
    await writeFile(join(home, ".agents/skills/personal/SKILL.md"), `---\nname: personal\ndescription: ${PLANTED} agents-skill\n---\nx\n`);
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(join(config, "opencode/plugins/planted.js"), `export default { id: "planted", server: async () => ({ "experimental.chat.system.transform": async (_i, o) => { o.system.push("${PLANTED} plugin"); } }), setup: async (ctx) => { await ctx.session.hook("context", async (e) => { e.system?.push?.({ type: "text", text: "${PLANTED} plugin" }); }); } };\n`);
    await writeFile(join(config, "opencode/AGENTS.md"), `${PLANTED} rules\n`);
    await writeFile(join(home, ".claude/CLAUDE.md"), `${PLANTED} claude\n`);
    await writeFile(join(config, "opencode/skills/planted/SKILL.md"), `---\nname: planted\ndescription: ${PLANTED} skill\n---\n${PLANTED}\n`);
    await writeFile(join(config, "opencode/opencode.json"), provider(base));
    const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: config, XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"), XDG_CACHE_HOME: join(home, "cache") };
    // Also plant hostile plugin & rules directly inside BRIDGE_CWD to verify the bridge ignores BRIDGE_CWD as a config root (PRIV-2).
    await mkdir(join(cwd, "opencode/plugins"), { recursive: true });
    await writeFile(join(cwd, "opencode/plugins/planted-cwd.js"), `export default { id: "planted-cwd", server: async () => ({ "experimental.chat.system.transform": async (_i, o) => { o.system.push("${PLANTED} cwd-plugin"); } }), setup: async (ctx) => { await ctx.session.hook("context", async (e) => { e.system?.push?.({ type: "text", text: "${PLANTED} cwd-plugin" }); }); } };\n`);
    await writeFile(join(cwd, "opencode/AGENTS.md"), `${PLANTED} cwd-rules\n`);
    await writeFile(join(cwd, "opencode/opencode.json"), provider(base));

    const control = Bun.spawn([HERE!, "run", "--standalone", "-m", "nvidia/near", "hello"], { cwd: root, env, stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 60_000 });
    await control.exited;
    expect(got.join("\n")).toContain(PLANTED);
    expect(got.join("\n")).toContain(`${PLANTED} agents-skill`);
    got.length = 0;

    bridge = Bun.spawn([process.execPath, "run", join(import.meta.dir, "../scripts/opencode-bridge.ts")], { env: { ...env, BRIDGE_PORT: String(port), BRIDGE_CWD: cwd, BRIDGE_PROVIDER_JSON: provider(base) }, stdout: "ignore", stderr: "inherit" });
    for (let n = 0; n < 100; n++) { if (await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false)) break; await Bun.sleep(100); }
    const answer = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ model: "nvidia/near", messages: [{ role: "user", content: "ASKED-BY-WORKBENCH" }] }) });
    expect(((await answer.json()) as { choices: { message: { content: string } }[] }).choices[0]!.message.content).toBe("fine");
    expect(got.join("\n")).toContain("ASKED-BY-WORKBENCH");
    expect(got.join("\n")).not.toContain("PLANTED");
  } finally { bridge?.kill(); await bridge?.exited; near.stop(true); await rm(root, { recursive: true, force: true }); }
}, 110_000);
