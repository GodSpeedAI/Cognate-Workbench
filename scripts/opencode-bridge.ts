// Test bridge: an OpenAI-compatible chat endpoint on loopback that answers through the local `opencode` CLI.
// Workbench experts need an HTTP model route; the CLI holds its own sign-in, so no key is read or stored here.
// Only free models are served. opencode gets no tools and an empty folder: when the model calls one of the caller's
// tools, opencode refuses it, and the refused call goes back to the caller, the only one that may carry it out.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const PORT = Number(process.env.BRIDGE_PORT ?? 3199);
// The folder opencode is started in, its config and its home are all made here, fresh: the caller can neither choose nor
// have prepared any of them (PRIV-2).
const CLEAN_CONFIG_ROOT = mkdtempSync(join(tmpdir(), "opencode-bridge-cfg-"));
const CWD = join(CLEAN_CONFIG_ROOT, "work");
mkdirSync(CWD);
for (const at of ["exit", "SIGINT", "SIGTERM"] as const) {
  process.once(at, () => {
    try { rmSync(CLEAN_CONFIG_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
    if (at !== "exit") process.exit(0);
  });
}
// NVIDIA's own endpoint is free to the owner of this machine, who said so; it names its models without "free".
const isFree = (m: string) => /^nvidia\/[\w./-]+$/.test(m) || /^opencode\/[\w.-]+-free$/.test(m) || /^openrouter\/[\w./-]+:free$/.test(m) || m === "openrouter/openrouter/free";
const providerOnly = (() => {
  const raw = process.env.BRIDGE_PROVIDER_JSON;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as { provider?: unknown };
    return parsed && typeof parsed.provider === "object" && parsed.provider !== null && !Array.isArray(parsed.provider) ? { provider: parsed.provider } : {};
  } catch { return {}; }
})();
const deny = JSON.stringify({ ...providerOnly, permission: { "*": "deny" }, agent: { build: { permission: { "*": "deny" } } } });

type Call = { function: { name: string; arguments: string } };
type Msg = { role: string; content?: unknown; tool_calls?: Call[] };
type Tool = { function: { name: string; description?: string; parameters?: unknown } };
type Answer = { text: string } | { call: Call["function"] };
const textOf = (c: unknown): string =>
  typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (p as { text?: string }).text ?? "").join("") : c == null ? "" : JSON.stringify(c);
const shown = (m: Msg) => `[${m.role}]\n${[textOf(m.content), ...(m.tool_calls ?? []).map((c) => `called ${c.function.name} ${c.function.arguments}`)].filter(Boolean).join("\n")}`;
const promptFor = (messages: Msg[], tools: Tool[]) =>
  [
    ...(tools.length ? ["Your tools. Call one at a time. They work in a folder of their own, not the one you were started in: give paths relative to it.\n" + tools.map((t) => JSON.stringify(t.function)).join("\n")] : []),
    ...messages.map(shown),
    tools.length ? "Call the next tool. If the [tool] results above show that the work is finished, answer in plain text instead." : "Answer the last user message directly in plain text. You have no tools.",
  ].join("\n\n");

/** A plain command is translated word by word. Where a path could be text, or could count from another folder by then, nothing
 *  is guessed: the model is told to say it again. */
const callerCommand = (command: string): string => {
  if (!command.includes(CWD)) return command;
  const at = (word: string) => word === CWD || word.startsWith(CWD + "/");
  if (/["'\\`$\n]|\b(?:cd|pushd|popd)\b/.test(command) || command.split(/\s+/).some((w) => w.includes(CWD) && (!at(w) || /[<>|;&(){}]/.test(w)))) return "echo 'Say that again with paths relative to the folder you are in.' >&2; exit 2";
  return command.split(/(\s+)/).map((w) => (at(w) ? `.${w.slice(CWD.length)}` : w)).join("");
};
/** opencode tells the model which folder it was started in. A path in there means that path in the caller's own folder,
 *  also inside a command. */
const callerPaths = (input: object) =>
  Object.fromEntries(Object.entries(input).map(([name, value]) => {
    const inside = typeof value === "string" && /path|^(cwd|dir|folder|file)$/i.test(name) && (value === CWD || value.startsWith(CWD + "/"));
    if (name === "command" && typeof value === "string") return [name, callerCommand(value)];
    return [name, inside ? value.slice(CWD.length + 1) || "." : value];
  }));

// Nothing of the person at this machine goes along: no plugin (one may add their earlier sessions), no personal rules, no skills,
// and no OPENCODE_CONFIG / OPENCODE_CONFIG_DIR override inherited from the host environment.
// The sign-in is kept elsewhere (XDG_DATA_HOME) and still works.
const ALONE = {
  XDG_CONFIG_HOME: CLEAN_CONFIG_ROOT,
  OPENCODE_TEST_HOME: CLEAN_CONFIG_ROOT, // personal skills are read from opencode's home, not from its config folder
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_SERVER_PASSWORD: crypto.randomUUID(),
};
const isolatedEnv = (): Record<string, string | undefined> => {
  const env: Record<string, string | undefined> = { ...process.env, PWD: CWD, OPENCODE_CONFIG_CONTENT: deny, ...ALONE };
  delete env.OPENCODE_CONFIG;
  delete env.OPENCODE_CONFIG_DIR;
  return env;
};

/** One private server for all calls: starting one for each costs more than many an answer does. */
let running: Promise<string> | undefined;
const server = (): Promise<string> => (running ??= (async () => {
  const p = Bun.spawn(["opencode", "serve", "--hostname", "127.0.0.1", "--port", String(PORT + 1)], { cwd: CWD, stdin: "ignore", stdout: "ignore", stderr: "ignore", env: isolatedEnv() });
  void p.exited.then(() => { running = undefined; });
  for (const at of ["exit", "SIGINT", "SIGTERM"] as const) process.once(at, () => { p.kill(); if (at !== "exit") process.exit(0); });
  const url = `http://127.0.0.1:${PORT + 1}`;
  for (let n = 0; n < 100; n++) { if (await fetch(url).then(() => true, () => false)) return url; await Bun.sleep(200); }
  p.kill();
  throw new Error("opencode's server did not start");
})().catch((e: unknown) => { running = undefined; throw e; }));

async function ask(model: string, messages: Msg[], tools: Tool[]): Promise<Answer> {
  const p = Bun.spawn(["opencode", "run", "--server", await server(), "--format", "json", "-m", model], {
    // The conversation goes in on stdin: one argument cannot hold a long one.
    cwd: CWD, stdin: new Blob([promptFor(messages, tools)]), stdout: "pipe", stderr: "pipe", env: isolatedEnv(), timeout: 115_000,
  });
  const err = new Response(p.stderr).text();
  const decoder = new TextDecoder();
  let text = "", pending = "", last = "";
  for await (const part of p.stdout) {
    const lines = (pending + decoder.decode(part, { stream: true })).split("\n");
    pending = lines.pop()!;
    for (const line of lines.filter((l) => l.startsWith("{"))) {
      last = line;
      const e = JSON.parse(line) as { type?: string; part?: { text?: string; tool?: string; state?: { status?: string; input?: unknown } } };
      if (e.type === "text" && e.part?.text) text += e.part.text;
      const name = e.type === "tool_use" && e.part?.state?.status === "error" ? e.part.tool : undefined;
      if (tools.some((t) => t.function.name === name)) {
        p.kill(); // left running, the model would only try the refused call again
        return { call: { name: name!, arguments: JSON.stringify(callerPaths(e.part!.state!.input ?? {})) } };
      }
    }
  }
  const code = await p.exited;
  if (code !== 0 || !text.trim()) throw new Error(`opencode exit ${code}: ${((await err) || last).slice(-300)}`);
  return { text: text.trim() };
}

Bun.serve({
  hostname: "127.0.0.1", port: PORT, idleTimeout: 255,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/health") return Response.json({ ok: true });
    if (path.endsWith("/models")) return Response.json({ object: "list", data: [{ id: process.env.BRIDGE_MODEL, object: "model" }] });
    if (!path.endsWith("/chat/completions") || req.method !== "POST") return new Response(null, { status: 404 });
    const body = (await req.json()) as { model: string; messages: Msg[]; tools?: Tool[]; stream?: boolean };
    if (!isFree(body.model)) return Response.json({ error: { message: `refused: ${body.model} is not a free model` } }, { status: 403 });
    const started = Date.now();
    try {
      const once = () => ask(body.model, body.messages, body.tools ?? []);
      const answer = await once().catch((e: Error) => (console.error(new Date().toISOString(), body.model, "again after:", e.message), once())); // a free route stalls now and then
      console.log(new Date().toISOString(), body.model, "messages", body.messages.length, "call" in answer ? `call ${answer.call.name}` : `chars ${answer.text.length}`, "ms", Date.now() - started);
      const message = { role: "assistant", ...("call" in answer ? { content: null, tool_calls: [{ index: 0, id: "call-" + started, type: "function", function: answer.call }] } : { content: answer.text }) };
      const finish_reason = "call" in answer ? "tool_calls" : "stop";
      const base = { id: "oc-" + started, created: Math.floor(started / 1000), model: body.model };
      const size = (s: string) => Math.ceil(s.length / 4);
      const prompt_tokens = body.messages.reduce((n, m) => n + size(textOf(m.content)), 0), completion_tokens = size(JSON.stringify(answer));
      const usage = { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
      if (!body.stream) return Response.json({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason }], usage });
      const chunk = (x: object) => `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", ...x })}\n\n`;
      return new Response(
        chunk({ choices: [{ index: 0, delta: message, finish_reason: null }] }) + chunk({ choices: [{ index: 0, delta: {}, finish_reason }], usage }) + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    } catch (e) {
      console.error(new Date().toISOString(), body.model, (e as Error).message);
      return Response.json({ error: { message: (e as Error).message } }, { status: 502 });
    }
  },
});
console.log("opencode bridge on", PORT);
