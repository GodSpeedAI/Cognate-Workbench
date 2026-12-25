// Where Gauntlet runs are found: those Workbench started, those in a workspace's Gauntlet state folder, and exports a
// person put in `.gauntlet/exports`. Only the Gauntlet's own `export` command and its files are read; no run is touched.
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { parseGauntlet, type GauntletExport } from "./gauntlet.ts";

export interface FoundRun { readonly runId: string; readonly workspaceId: string; readonly at?: number }
export interface Place { readonly id: string; readonly root: string }
export interface GauntletSource {
  find(places: readonly Place[]): Promise<readonly FoundRun[]>;
  /** `quick` looks only at files already there and starts no program. */
  read(place: Place, runId: string, quick?: boolean): Promise<GauntletExport | undefined>;
}
/** The Gauntlet's run identity. Checked before it becomes part of a path or an argument. */
export const RUN_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_BYTES = 32 * 1024 * 1024, LIMIT_MS = 5_000, QUIET_MS = 60_000, MOST = 200;

/** `state.dir` as the workspace's GAUNTLET.md or the environment sets it. Without one the Gauntlet uses a scratch folder. */
async function stateDirs(root: string, env: Readonly<Record<string, string | undefined>>): Promise<readonly string[]> {
  const head = (await readFile(join(root, "GAUNTLET.md"), "utf8").catch(() => "")).split(/^---\s*$/m)[1] ?? "", block = /^state:\s*\n((?:[ \t]+.*\n?|\s*\n)*)/m.exec(head)?.[1] ?? "";
  const set = /^\s+dir:\s*["']?([^"'\n#]+?)["']?\s*(?:#.*)?$/m.exec(block)?.[1] ?? env.GAUNTLET_STATE_DIR;
  return [...new Set([...(set && !set.includes("$") ? [isAbsolute(set) ? set : resolve(root, set)] : []), join(root, ".gauntlet", "state")])];
}
/** Only what the Gauntlet needs to find its own records. Keys of model providers are not passed on. */
const needed = (env: Readonly<Record<string, string | undefined>>) => Object.fromEntries(Object.entries(env).filter(([k]) => /^(?:PATH|HOME|TMPDIR|LANG|XDG_[A-Z_]+|PG[A-Z]+|DATABASE_URL|GAUNTLET_[A-Z_]+)$/.test(k)));

export function gauntletSource(options: { readonly binary?: string; readonly env?: Readonly<Record<string, string | undefined>> } = {}): GauntletSource {
  const env = options.env ?? process.env, binary = options.binary ?? env.GAUNTLET_BIN ?? Bun.which("gauntlet") ?? undefined;
  const files = async (root: string) => {
    const dir = join(root, ".gauntlet", "exports"), real = await realpath(dir).catch(() => ""), home = await realpath(root).catch(() => "");
    // A link that leads out of the workspace is not followed.
    if (!real || !real.startsWith(home + sep)) return [];
    return (await readdir(real, { withFileTypes: true }).catch(() => [])).filter((f) => f.isFile() && /\.jsonl?$/.test(f.name)).slice(0, MOST).map((f) => join(real, f.name));
  };
  const seen = new Map<string, { readonly key: string; readonly x: GauntletExport }>();
  const ended = new Map<string, GauntletExport>(), deaf = new Map<string, number>();
  const hasEnded = (x: GauntletExport) => x.rows.some((r) => (r.body as { kind?: unknown } | undefined)?.kind === "run_terminal");
  const open = async (path: string): Promise<GauntletExport | undefined> => {
    const s = await stat(path).catch(() => undefined);
    if (!s || s.size > MAX_BYTES) return undefined;
    const key = `${s.mtimeMs}:${s.size}`, had = seen.get(path);
    if (had?.key === key) return had.x;
    const x = parseGauntlet(await readFile(path, "utf8").catch(() => ""));
    if (seen.size > MOST) seen.clear();
    seen.set(path, { key, x });
    return x.rows.length ? x : undefined;
  };
  return {
    async find(places) {
      const out = new Map<string, FoundRun>();
      await Promise.all(places.map(async (place) => {
        for (const dir of await stateDirs(place.root, env)) for (const run of (await readdir(join(dir, "runs")).catch(() => [])).filter((name) => RUN_ID.test(name)).slice(0, MOST)) {
          const s = await stat(join(dir, "runs", run)).catch(() => undefined);
          out.set(`${place.id}:${run}`, { runId: run, workspaceId: place.id, ...(s ? { at: s.mtimeMs } : {}) });
        }
        for (const path of await files(place.root)) { const x = await open(path); if (x && RUN_ID.test(x.runId)) out.set(`${place.id}:${x.runId}`, { runId: x.runId, workspaceId: place.id, ...(x.at === undefined ? {} : { at: x.at }) }); }
      }));
      return [...out.values()];
    },
    async read(place, runId, quick) {
      if (!RUN_ID.test(runId)) throw new Error("This is not the name of a Gauntlet run.");
      // A run that ended does not change, so a copy of its record that is already here is as good as asking again.
      let kept = ended.get(`${place.root}:${runId}`);
      if (kept) return kept;
      for (const path of await files(place.root)) { const x = await open(path); if (x?.runId === runId) { kept = x; break; } }
      if (quick || (kept && hasEnded(kept))) return kept;
      // Asking starts the Gauntlet, which may wait for its database. It gets little time, and is not asked again at once.
      if (binary && (deaf.get(place.root) ?? 0) < Date.now()) {
        // A Gauntlet that cannot be started leaves what was read already.
        let child; try { child = Bun.spawn([binary, "export", "--run", runId], { cwd: place.root, env: needed(env), stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: LIMIT_MS, maxBuffer: MAX_BYTES }); } catch { deaf.set(place.root, Date.now() + QUIET_MS); return kept; }
        const text = await new Response(child.stdout).text().catch(() => ""), x = (await child.exited) === 0 ? parseGauntlet(text) : undefined;
        if (child.signalCode) deaf.set(place.root, Date.now() + QUIET_MS);
        if (x?.runId === runId) { if (hasEnded(x)) { if (ended.size > MOST) ended.clear(); ended.set(`${place.root}:${runId}`, x); } return x; }
      }
      return kept;
    },
  };
}
