// What a terminal tells about the commands typed in it, asked of real shells.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { TerminalService } from "../src/terminal/service.ts";
import { localTerminalPort } from "../src/terminal/local.ts";
import { masked, maskedForOthers } from "../src/workbench/secrets.ts";
import { agentIn, keepable, ReportReader, reportingShell, type ShellReport } from "../src/terminal/commands.ts";

const b64 = (v: string): string => Buffer.from(v).toString("base64");
const bytes = (v: string): Uint8Array => new TextEncoder().encode(v);

describe("marks", () => {
  test("are found wherever the output is cut, and only with this terminal's own word", () => {
    const text = `before\x1b]7733;word;S;${b64("bun test")};${b64("/w")}\x07ok\x1b]7733;other;S;${b64("rm -rf /")};${b64("/")}\x07\x1b]7733;word;E;1\x07after`;
    for (const size of [1, 2, 7, 5_000]) {
      const reader = new ReportReader("word"), all: ShellReport[] = [], raw = bytes(text);
      for (let i = 0; i < raw.length; i += size) all.push(...reader.read(raw.slice(i, i + size)));
      expect(all).toEqual([{ kind: "start", text: "bun test", cwd: "/w" }, { kind: "end", exitCode: 1 }]);
    }
  });
  test("a mark that never ends does not grow without bound", () => {
    const reader = new ReportReader("word");
    reader.read(bytes("\x1b]7733;word;S;")); for (let i = 0; i < 40; i++) reader.read(bytes("a".repeat(4_096)));
    expect(reader.read(bytes(`\x07\x1b]7733;word;E;0\x07`))).toEqual([{ kind: "end", exitCode: 0 }]);
  });
});

describe("what is kept", () => {
  test("never what looks like a secret, and never the lines that follow the first", () => {
    const secrets: readonly string[] = [
      "export GITHUB_TOKEN=hunter2hunter2", "FOO_API_KEY='hunter2 hunter2' bun run x", "curl -H \"Authorization: Bearer hunter2hunter2\" https://x.test", "deploy --password hunter2hunter2 --force", "deploy --token=hunter2hunter2",
      "curl -u me:hunter2hunter2 https://x.test", "git clone https://me:hunter2hunter2@x.test/r.git", "mysql -h db -phunter2hunter2 app", "echo ghp_hunter2hunter2hunter2", "cat > .env <<EOF\nPLAIN=hunter2hunter2\nEOF", "login --client-secret \"hunter2 hunter2\"", "npm config set //r/:_authToken hunter2hunter2 --auth-token hunter2hunter2 _authToken=hunter2hunter2",
    ];
    for (const s of [`curl -d '{"password": "hunter2value", "api_key": "hunter2key"}' https://x.test`, `curl -d "{\\"token\\": \\"hunter2 value\\"}" https://x.test`, `curl -H "Cookie: 'sid=hunter2'" https://x.test`, "curl -u'alice:hunter2' https://x.test", `curl -u "alice:my hunter2 value" https://x.test`, "curl -ualice:hunter2 https://x.test"]) expect(keepable(s)).not.toContain("hunter2");
    expect(keepable("sudo -u alice ls a:b")).toBe("sudo -u alice ls a:b");
    for (const s of secrets.slice(0, -1)) expect(keepable(s)).not.toContain("hunter2");
    for (const s of [`python -c "api_key = 'hunter2'"`, `echo "password = hunter2"`, `curl -u "alice:don't-hunter2" https://x.test`, `curl -u 'alice:p"hunter2' https://x.test`, `API_KEY=hunter2hunter2 deploy`, `curl --oauth2-bearer hunter2 https://x.test`]) expect(keepable(s)).not.toContain("hunter2");
    // Long text is read once and not over and over.
    const began = performance.now(); for (const s of ["x-token-".repeat(4_000), "a".repeat(40_000), "secret ".repeat(5_000), "-u ".repeat(10_000), "eyJ".repeat(12_000), "-eyJ".repeat(10_000), "sk-".repeat(12_000), "a://".repeat(10_000)]) { keepable(`echo ${s}`); maskedForOthers(s); } expect(performance.now() - began).toBeLessThan(400);
    for (const s of ["The authority is SEA-Forge: it decides", "Author: Jo", "max_tokens: 500", "tokens: 12"]) expect(masked(s)).toBe(s);
    expect(masked("Deploy with API_KEY=hunter2hunter2 and go")).toBe("Deploy with API_KEY=[hidden] and go");
    expect(keepable("deploy --token=abc123456 --force")).toBe("deploy --token=[hidden] --force");
    expect(keepable("cat > a <<EOF\nx\nEOF")).toBe("cat > a <<EOF … and 2 more lines");
    for (const s of ["bun test --timeout 5000", "git commit -m 'Keep the author'", "ls -la src/auth", "mkdir -p a/b"]) expect(keepable(s)).toBe(s);
  });
  test("an agent started by hand is named", () => {
    expect(["claude", "cd x && ANTHROPIC_MODEL=a npx codex exec 'do it'", "sudo /usr/bin/gemini", "ls claude", "git log"].map(agentIn)).toEqual(["Claude Code", "Codex", "Gemini CLI", undefined, undefined]);
  });
});

/** Types lines into a real shell and gives back what it reported. */
async function typed(shell: string, lines: readonly string[], rc: Readonly<Record<string, string>>): Promise<{ readonly all: readonly ShellReport[]; readonly screen: string }> {
  const home = await mkdtemp(join(tmpdir(), "term-commands-")), was = { HOME: process.env.HOME, ZDOTDIR: process.env.ZDOTDIR, HISTIGNORE: process.env.HISTIGNORE };
  for (const [name, text] of Object.entries(rc)) await writeFile(join(home, name), text);
  process.env.HOME = home; delete process.env.ZDOTDIR; delete process.env.HISTIGNORE;
  try {
    const launch = await reportingShell(shell, "word", { login: false, home: join(home, "data") }), reader = new ReportReader("word"), all: ShellReport[] = [];
    let screen = "";
    const handle = await localTerminalPort().spawn({ argv: launch.argv, cwd: home, cols: 200, rows: 40, env: { ...(launch.env ?? (process.env as Record<string, string>)), HOME: home, TERM: "xterm-256color" } }, { data: (c) => { screen += new TextDecoder().decode(c); all.push(...reader.read(c)); }, exit: () => undefined });
    const until = async (done: () => boolean, what: string) => { for (let i = 0; i < 400; i++) { if (done()) return; await Bun.sleep(25); } throw new Error(`${what}: ${JSON.stringify(all)}\n${screen.slice(-600)}`); };
    const ends = () => all.filter((r) => r.kind === "end").length;
    await until(() => ends() >= 1, "the first prompt");
    for (const l of lines) { const had = ends(); handle.write(`${l}\r`); await until(() => ends() > had, l); }
    await handle.terminate();
    expect(all.some((r) => r.kind === "prompt")).toBe(true);
    return { all: all.filter((r) => r.kind !== "prompt"), screen };
  } finally { for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; await rm(home, { recursive: true, force: true }); }
}
const LINES = ["true", "false", "false", " echo hidden", "echo a; echo b", "greet you", "cd /tmp", "pwd"];
const EXPECTED = [["true", 0], ["false", 1], ["false", 1], [undefined, 0], ["echo a; echo b", 0], ["greet you", 0], ["cd /tmp", 0], ["pwd", 0]];
const pairs = (all: readonly ShellReport[]) => all.flatMap((r, i) => (r.kind === "start" ? [[r.text, (all[i + 1] as { exitCode: number }).exitCode]] : []));

test("bash says every command, how it ended and where, and keeps the person's own setup", async () => {
  const { all, screen } = await typed(Bun.which("bash")!, LINES, { ".bashrc": "HISTCONTROL=ignoreboth\nPS1='mine> '\nPROMPT_COMMAND='LAST=$?'\ngreet() { echo \"hello $1\"; }\n" });
  expect(all[0]).toEqual({ kind: "ready" }); expect(pairs(all)).toEqual(EXPECTED);
  expect(all.findLast((r) => r.kind === "start")).toMatchObject({ cwd: "/tmp" });
  expect(screen).toContain("mine> "); expect(screen).toContain("hello you"); expect(screen).toContain("hidden");
}, 30_000);

test("a prepared line waits at the prompt, is not run, and gives way to a person who types first", async () => {
  const home = await mkdtemp(join(tmpdir(), "term-typed-")), out = join(home, "ran"), owner = { actorId: "p", tenant: "t" };
  await writeFile(join(home, ".bashrc"), "PROMPT_COMMAND='sleep 0.3'\nPS1='mine> '\n");
  const launch = await reportingShell(Bun.which("bash")!, "word", { login: false, home: join(home, "data") }), service = new TerminalService({ ports: { local: localTerminalPort() } });
  const start = async () => {
    let screen = "";
    const { sessionId } = await service.open({ owner, worldId: "local", worldKind: "local", cwd: home, argv: launch.argv, nonce: "word", typed: `touch ${out}`, cols: 200, rows: 40, env: { ...(launch.env ?? (process.env as Record<string, string>)), HOME: home, TERM: "xterm-256color" } });
    service.attach(sessionId, owner, { sendText: () => {}, sendBinary: (d) => { screen += new TextDecoder().decode(d); }, close: () => {} });
    return { sessionId, screen: () => screen };
  };
  try {
    const a = await start(); for (let i = 0; i < 200 && !a.screen().includes("touch"); i++) await Bun.sleep(25);
    await Bun.sleep(300); expect(a.screen().split("touch").length).toBe(2); expect(existsSync(out)).toBe(false);
    const b = await start(); service.input(b.sessionId, owner, "true"); await Bun.sleep(1500); expect(b.screen()).not.toContain("touch");
  } finally { for (const s of service.list(owner)) await service.terminate(s.sessionId, owner); await rm(home, { recursive: true, force: true }); }
}, 30_000);

test("half a mark that a program prints does not swallow what the shell says next", () => {
  const reader = new ReportReader("n"), end = "\x1b]7733;n;E;0\x07";
  expect(reader.read(bytes(`\x1b]7733;x${end}`))).toEqual([{ kind: "end", exitCode: 0 }]);
  expect([...reader.read(bytes("\x1b]7733;x")), ...reader.read(bytes(end))]).toEqual([{ kind: "end", exitCode: 0 }]);
});
test("zsh is not started with the word its children could read", async () => {
  const home = await mkdtemp(join(tmpdir(), "term-word-"));
  try { expect(Object.values((await reportingShell("zsh", "the-word", { login: false, home })).env ?? {})).not.toContain("the-word"); } finally { await rm(home, { recursive: true, force: true }); }
});

const zsh = process.env.TEST_ZSH ?? Bun.which("zsh");
if (!zsh && process.env.REQUIRE_ASSURANCE_TOOLS) throw new Error("zsh is needed here: it is the shell of every Mac.");
(zsh ? test : test.skip)("zsh does the same, with the person's own startup files", async () => {
  const { all, screen } = await typed(zsh!, LINES, { ".zshenv": "FROM_ENV=1\nskip_global_compinit=1\n", ".zshrc": "PROMPT='mine%# '\ngreet() { echo \"hello $1 $FROM_ENV\" }\nprecmd() { LAST=$? }\n" });
  expect(all[0]).toEqual({ kind: "ready" }); expect(pairs(all)).toEqual(EXPECTED);
  expect(screen).toContain("hello you 1"); expect(screen).toContain("mine");
}, 30_000);

test("a shell that is not known starts as it always did, and is not said to report", async () => {
  expect(await reportingShell("/usr/bin/fish", "word", { login: false })).toEqual({ argv: ["/usr/bin/fish"], reports: false });
});

test("a line typed while recording is paused stays out, also when the shell comes to it only after recording is on again", async () => {
  let say = (_: Uint8Array): void => undefined; const b64 = (s: string) => Buffer.from(s).toString("base64"), kept: (string | undefined)[] = [];
  const port = { spawn: async (_: unknown, on: { data: (c: Uint8Array) => void }) => { say = on.data; return { write() {}, resize() {}, terminate: async () => ({ exitCode: null, reason: "terminated" }) }; } };
  const service = new TerminalService({ ports: { local: port, wsl: port, ssh: port } as never }), owner = { tenant: "t", actorId: "a" };
  const mark = (s: string) => say(new TextEncoder().encode(`\x1b]7733;${s}\x07`)), ready = () => mark(";P"), runs = (c: string) => { mark(`n;S;${b64(c)};${b64(".")}`); mark("n;E;0"); ready(); };
  service.onCommand = (_v, _o, c) => { kept.push(c.text); };
  try {
    const { sessionId: id } = await service.open({ owner, workspaceId: "w", worldId: "local", worldKind: "local", workspaceLabel: "w", argv: ["x"], cwd: "/", env: {}, cols: 80, rows: 24, worldFacts: {}, nonce: "n" } as never);
    const pause = (recording: boolean) => service.note(id, owner, { recording: !recording }), type = (s: string) => service.input(id, owner, s);
    mark("n;R"); ready(); type("one\r"); runs("one");
    // Two lines and an empty one go in during the pause. The shell is slow and comes to them later, and to the next one after them.
    pause(true); type("secret a\r\r"); type("secret b\r"); pause(false); type("two\r");
    runs("secret a"); ready(); runs("secret b"); runs("two"); expect(kept).toEqual(["one", "two"]);
    // Lines that a program read, and not the shell, do not hide what is typed afterwards.
    pause(true); type("ask\r"); mark(`n;S;${b64("ask")};${b64(".")}`); type("answer 1\ranswer 2\r"); mark("n;E;0"); ready(); pause(false);
    type("three\r"); runs("three"); expect(kept).toEqual(["one", "two", "three"]);
  } finally { await service.dispose(); }
});
