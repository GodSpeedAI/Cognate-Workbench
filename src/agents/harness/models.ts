import { HostProcess } from "./hostProcess.ts";
import type { ResolvedLaunch } from "./detect.ts";

// Only accept advertised identifiers. Never forward raw output, stderr, settings or credentials.
export function modelId(s: unknown): s is string {
  return (
    typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,199}$/.test(s) && !/^(sk-|ghp_|github_pat_|eyJ)/i.test(s)
  );
}

const LIST_TIME_MS = 45_000;

/** The models the CLI lists. One that has no way to list them gives an empty list; one that failed to is an error. */
export async function discoverModels(id: string, launch: ResolvedLaunch, cwd: string, env: Record<string, string>) {
  // A CLI that lists hundreds of models needs many seconds on a busy machine, and the picker says it is loading. OpenCode
  // also gives up on its own start when its plugins are slow to load, so a failed listing runs again, up to five times while there is time.
  const end = Date.now() + LIST_TIME_MS;
  let listed = await listOnce(id, launch, cwd, env, end);
  for (let tries = 1; tries < 5 && !listed.models.length && listed.exit !== 0 && Date.now() + 1_000 < end; tries++) {
    await Bun.sleep(250);
    listed = await listOnce(id, launch, cwd, env, end);
  }
  if (!listed.models.length && listed.exit !== 0) throw new Error("The CLI could not list its models. Refresh tries again.");
  return listed.models;
}

async function listOnce(id: string, launch: ResolvedLaunch, cwd: string, env: Record<string, string>, end: number): Promise<{ models: string[]; exit: number | null }> {
  const codex = id === "codex",
    openCode = id === "opencode";
  if (!codex && !openCode && id !== "claude" && id !== "github-copilot") return { models: [], exit: 0 };
  const args = codex ? ["app-server"] : openCode ? ["models", "--standalone"] : ["--help"];
  const found = new Set<string>();
  const proc = HostProcess.spawn({ argv: [...launch.prefix, ...args], cwd, env });
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let help = "",
    pages = 0,
    answered = false;
  proc.subscribe((line) => {
    if (found.size >= 3000) return finish();
    if (openCode) {
      if (modelId(line.trim()) && line.includes("/")) found.add(line.trim());
    } else if (codex) {
      try {
        const frame = JSON.parse(line);
        if (frame.id === 1 && frame.result) {
          proc.write({ method: "initialized", params: {} });
          proc.write({ id: 2, method: "model/list", params: { limit: 100 } });
        }
        if (frame.id === 1 && frame.error) return finish();
        if (frame.id === 2) {
          answered = Array.isArray(frame.result?.data);
          for (const item of frame.result?.data ?? []) {
            const model = item.model ?? item.id;
            if (!item.hidden && modelId(model)) found.add(model);
          }
          const cursor = frame.result?.nextCursor;
          if (typeof cursor === "string" && cursor && ++pages < 8)
            proc.write({ id: 2, method: "model/list", params: { cursor, limit: 100 } });
          else finish();
        }
      } catch {
        /* unrelated line */
      }
    } else if (help.length < 65536) help += line + "\n";
  }, finish);
  if (codex)
    proc.write({ id: 1, method: "initialize", params: { clientInfo: { name: "cognate-workbench", version: "1" } } });
  else proc.closeStdin();
  try {
    await Promise.race([done, Bun.sleep(Math.max(0, end - Date.now()))]);
  } finally {
    await proc.terminate(150);
  }
  if (id === "claude") {
    const option = help.match(/--model <model>[\s\S]{0,260}/)?.[0] ?? "";
    for (const alias of ["sonnet", "opus", "haiku", "fable"]) if (option.includes("'" + alias + "'")) found.add(alias);
  }
  if (id === "github-copilot") {
    const choices = help.match(/--model\s+<[^>]+>[^]*?\(choices: ([^)]+)\)/)?.[1] ?? "";
    for (const token of choices.matchAll(/"([^"]+)"/g)) if (modelId(token[1])) found.add(token[1]);
  }
  // Codex serves until it is stopped, so whether it answered counts and not how it ended.
  return { models: [...found].sort(), exit: codex ? (answered ? 0 : 1) : await proc.exited };
}
