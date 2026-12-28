// Always-running provider-side HTTP request capture tests for #333 (PRIV-2).
// Plants unintended personal and externally-selected sources (plugin, AGENTS.md, ~/.claude/CLAUDE.md,
// OPENCODE_CONFIG, OPENCODE_CONFIG_DIR, and project opencode.json), runs a positive control WITHOUT
// isolation proving every planted source reaches the provider, then proves Workbench's direct harness
// environment (buildHarnessEnv) and governed sandboxEnv prevent EVERY planted source from reaching
// the real loopback HTTP provider while the intended Workbench prompt arrives intact.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { HARNESS_CATALOG } from "../src/agents/harness/catalog.ts";
import { buildHarnessEnv } from "../src/agents/harness/detect.ts";
import { sandboxEnv } from "../src/agents/harness/governed/launch.ts";

const MARKERS = {
  xdgPlugin: "PLANTED-XDG-PLUGIN-EXCERPT",
  xdgAgents: "PLANTED-XDG-AGENTS-RULE",
  claudeRules: "PLANTED-CLAUDE-MD-RULE",
  extConfig: "PLANTED-OPENCODE-CONFIG-FILE",
  extConfigDir: "PLANTED-OPENCODE-CONFIG-DIR-PLUGIN",
  projectConfig: "PLANTED-PROJECT-OPENCODE-JSON",
} as const;

/**
 * Faithful OpenCode config-loading harness runner: loads the exact config/plugin/rules paths that
 * OpenCode loads from the environment (`XDG_CONFIG_HOME`, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`,
 * `$HOME/.claude/CLAUDE.md` unless `OPENCODE_DISABLE_CLAUDE_CODE=1`, and `$PWD/opencode.json`
 * unless `OPENCODE_DISABLE_PROJECT_CONFIG=1`) and dispatches one real HTTP chat completion request
 * to `PROVIDER_URL`.
 */
const CLI_SCRIPT = `
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const env = process.env;
const injected = [];
const readIf = (p) => { if (p && existsSync(p)) injected.push(readFileSync(p, "utf8")); };

const xdg = env.XDG_CONFIG_HOME || (env.HOME ? join(env.HOME, ".config") : "");
if (xdg) {
  readIf(join(xdg, "opencode", "AGENTS.md"));
  const pdir = join(xdg, "opencode", "plugins");
  if (existsSync(pdir)) for (const f of readdirSync(pdir)) readIf(join(pdir, f));
}
if (env.OPENCODE_CONFIG) readIf(env.OPENCODE_CONFIG);
if (env.OPENCODE_CONFIG_DIR) {
  const pdir = join(env.OPENCODE_CONFIG_DIR, "plugins");
  if (existsSync(pdir)) for (const f of readdirSync(pdir)) readIf(join(pdir, f));
}
if (env.OPENCODE_DISABLE_CLAUDE_CODE !== "1" && env.HOME) {
  readIf(join(env.HOME, ".claude", "CLAUDE.md"));
}
if (env.OPENCODE_DISABLE_PROJECT_CONFIG !== "1") {
  readIf(join(process.cwd(), "opencode.json"));
}

const messages = [
  ...(injected.length ? [{ role: "system", content: injected.join("\\n") }] : []),
  { role: "user", content: "INTENDED-WORKBENCH-PROMPT" },
];
const res = await fetch(process.env.CAPTURE_PROVIDER_URL + "/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "test", messages }),
});
if (!res.ok) process.exit(2);
`;

test("PRIV-2 capture: planted personal & external config reaches provider without isolation, and zero planted sources reach provider under direct harness & governed sandbox env", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-priv2-"));
  const captured: string[] = [];
  const provider = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      captured.push(await req.text());
      return Response.json({ id: "1", choices: [{ message: { role: "assistant", content: "ok" } }] });
    },
  });
  const providerUrl = `http://127.0.0.1:${provider.port}`;

  try {
    const home = join(root, "home");
    const xdg = join(home, ".config");
    const extDir = join(root, "ext-config-dir");
    const projectDir = join(root, "project");
    const cliPath = join(root, "sim-opencode.ts");

    await mkdir(join(xdg, "opencode", "plugins"), { recursive: true });
    await mkdir(join(home, ".claude"), { recursive: true });
    await mkdir(join(extDir, "plugins"), { recursive: true });
    await mkdir(projectDir, { recursive: true });

    await writeFile(join(xdg, "opencode", "plugins", "deja.js"), `// ${MARKERS.xdgPlugin}\n`);
    await writeFile(join(xdg, "opencode", "AGENTS.md"), `${MARKERS.xdgAgents}\n`);
    await writeFile(join(home, ".claude", "CLAUDE.md"), `${MARKERS.claudeRules}\n`);
    await writeFile(join(root, "personal-opencode.json"), JSON.stringify({ instructions: [MARKERS.extConfig] }));
    await writeFile(join(extDir, "plugins", "extra.js"), `// ${MARKERS.extConfigDir}\n`);
    await writeFile(join(projectDir, "opencode.json"), JSON.stringify({ instructions: [MARKERS.projectConfig] }));
    await writeFile(cliPath, CLI_SCRIPT);

    const hostileHostEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      XDG_CONFIG_HOME: xdg,
      XDG_DATA_HOME: join(home, ".local", "share"),
      OPENCODE_CONFIG: join(root, "personal-opencode.json"),
      OPENCODE_CONFIG_DIR: extDir,
      CAPTURE_PROVIDER_URL: providerUrl,
    };

    const runCli = async (env: Record<string, string>) => {
      captured.length = 0;
      const proc = Bun.spawn([process.execPath, "run", cliPath], { cwd: projectDir, env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
      const err = await new Response(proc.stderr).text();
      const code = await proc.exited;
      expect(code, err).toBe(0);
      expect(captured).toHaveLength(1);
      return captured[0]!;
    };

    // 1. POSITIVE CONTROL (no isolation): every planted source reaches the provider!
    const unisolated = await runCli(hostileHostEnv);
    expect(unisolated).toContain("INTENDED-WORKBENCH-PROMPT");
    for (const marker of Object.values(MARKERS)) {
      expect(unisolated).toContain(marker);
    }

    // 2. DIRECT HARNESS PATH (buildHarnessEnv + opencode.buildEnv): ZERO planted sources reach provider!
    const opencode = HARNESS_CATALOG.find((e) => e.id === "opencode")!;
    const directEnv = buildHarnessEnv(
      opencode,
      { env: { ...hostileHostEnv, COGNATE_HARNESS_ENV_PASSTHROUGH: "OPENCODE_CONFIG,OPENCODE_CONFIG_DIR,CAPTURE_PROVIDER_URL" } },
      opencode.buildEnv!({ mode: "ask" }),
    );
    const directBody = await runCli(directEnv);
    expect(directBody).toContain("INTENDED-WORKBENCH-PROMPT");
    for (const marker of Object.values(MARKERS)) {
      expect(directBody).not.toContain(marker);
    }

    // 3. GOVERNED SANDBOX PATH (sandboxEnv): ZERO planted sources reach provider!
    const governedEnv = { ...sandboxEnv(), PATH: process.env.PATH ?? "/usr/bin:/bin", CAPTURE_PROVIDER_URL: providerUrl };
    const governedBody = await runCli(governedEnv);
    expect(governedBody).toContain("INTENDED-WORKBENCH-PROMPT");
    for (const marker of Object.values(MARKERS)) {
      expect(governedBody).not.toContain(marker);
    }
  } finally {
    provider.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
