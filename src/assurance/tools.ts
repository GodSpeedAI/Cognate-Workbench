// The programs that check. Each comes from its maker's own release, at one version, and is refused when its hash differs.
// They run without network, in a folder of their own, with a limit on time and output.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, chmod, cp, mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { resourcePath } from "../resources.ts";

interface Release { readonly url: string; readonly sha256: string; readonly kind: "file" | "tar.gz" | "tar.zst"; readonly strip?: number }
interface ToolSpec { readonly id: string; readonly title: string; readonly version: string; readonly licence: string; readonly does: string; readonly program: string; readonly needs?: string; readonly megabytes: number; readonly from: Readonly<Record<string, Release>> }
export interface ToolStatus { readonly id: string; readonly title: string; readonly version: string; readonly licence: string; readonly does: string; readonly megabytes: number; readonly state: "ready" | "found" | "missing" | "not-here"; readonly path?: string; readonly hash?: string; readonly from?: string; readonly words: string }
export interface Ran { readonly code: number | null; readonly output: string; readonly bytes: number; readonly ms: number; readonly stopped?: "time" | "size" }
export interface Toolbox {
  list(): Promise<readonly ToolStatus[]>;
  install(id: string, onProgress?: (part: number) => void): Promise<ToolStatus>;
  find(id: string): Promise<ToolStatus>;
  run(id: string, args: readonly string[], options: { readonly cwd: string; readonly seconds: number; readonly program?: string }): Promise<Ran>;
}
const MAX_OUTPUT = 4 * 1024 * 1024;
const runs = async (path: string): Promise<boolean> => access(path, constants.X_OK).then(() => true, () => false);
const sha = async (path: string): Promise<string> => { const h = createHash("sha256"); for await (const part of createReadStream(path)) h.update(part as Buffer); return h.digest("hex"); };

export function toolbox(options: { readonly dir: string; readonly platform?: string; readonly fetch?: typeof fetch; readonly path?: string }): Toolbox {
  const platform = options.platform ?? `${process.platform}-${process.arch}`, busy = new Map<string, Promise<ToolStatus>>();
  let specs: Promise<readonly ToolSpec[]> | undefined, wall: Promise<Wall | undefined> | undefined;
  const all = () => (specs ??= readFile(resourcePath("assurance", "tools.json"), "utf8").then((t) => (JSON.parse(t) as { tools: ToolSpec[] }).tools));
  const spec = async (id: string): Promise<ToolSpec> => { const s = (await all()).find((x) => x.id === id); if (!s) throw new Error("There is no such tool."); return s; };
  const onPath = async (names: readonly string[]): Promise<string | undefined> => { for (const dir of (options.path ?? process.env.PATH ?? "").split(delimiter)) for (const name of names) if (dir && await runs(join(dir, name))) return join(dir, name); return undefined; };
  const home = (s: ToolSpec) => join(options.dir, `${s.id}-${s.version}`);
  const status = async (s: ToolSpec): Promise<ToolStatus> => {
    const release = s.from[platform] ?? s.from.any, about = { id: s.id, title: s.title, version: s.version, licence: s.licence, does: s.does, megabytes: s.megabytes, ...(release ? { from: new URL(release.url).host } : {}) };
    const receipt = await readFile(join(home(s), ".installed.json"), "utf8").then((t) => JSON.parse(t) as { sha256: string }, () => undefined);
    if (receipt && release && receipt.sha256 === release.sha256) return { ...about, state: "ready", path: join(home(s), s.program), hash: `sha256:${receipt.sha256}`, words: `Version ${s.version}, checked against its hash` };
    // One already on this computer works too, and is never passed off as the version that was checked.
    const found = ["tlc", "alloy", "cedar"].includes(s.id) ? undefined : await onPath([s.program.split("/").at(-1)!]);
    if (found) return { ...about, version: "", state: "found", path: found, words: "Already on this computer. Its version was not checked." };
    return release ? { ...about, state: "missing", words: `Not installed. ${s.megabytes} MB from ${new URL(release.url).host}.` } : { ...about, state: "not-here", words: "There is no download of it for this computer. Install it yourself and it is found." };
  };
  const plain = (program: string, args: readonly string[], cwd: string, seconds: number, env: NodeJS.ProcessEnv): Promise<Ran> => new Promise((done, fail) => {
    const began = performance.now(), parts: Buffer[] = [];
    let kept = 0, bytes = 0, stopped: Ran["stopped"];
    const child = spawn(program, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    const kill = () => { try { if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch { /* it had already ended */ } };
    const timer = setTimeout(() => { stopped = "time"; kill(); }, seconds * 1_000);
    const take = (part: Buffer) => { bytes += part.length; if (kept < MAX_OUTPUT) { parts.push(part.subarray(0, MAX_OUTPUT - kept)); kept += part.length; } else if (bytes > MAX_OUTPUT * 8) { stopped = "size"; kill(); } };
    child.stdout.on("data", take); child.stderr.on("data", take);
    child.on("error", (e) => { clearTimeout(timer); fail(e); });
    child.on("close", (code) => { clearTimeout(timer); done({ code, output: Buffer.concat(parts).toString("utf8"), bytes, ms: Math.round(performance.now() - began), ...(stopped ? { stopped } : {}) }); });
  });
  /** What keeps a checker off the network and out of every folder but its own. Each is tried once before it is relied on. */
  const boundary = () => (wall ??= (async () => {
    const bwrap = process.platform === "linux" ? await onPath(["bwrap"]) : undefined, mac = process.platform === "darwin" && await runs("/usr/bin/sandbox-exec");
    const build: Wall | undefined = bwrap ? (cwd, run, rest) => [bwrap, ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--bind", cwd, cwd, "--unshare-all", "--die-with-parent", "--chdir", cwd, run, ...rest]]
      : mac ? (cwd, run, rest) => ["/usr/bin/sandbox-exec", ["-p", `(version 1)(allow default)(deny network*)(deny file-write*)(allow file-write* (subpath ${JSON.stringify(cwd)}) (literal "/dev/null"))`, run, ...rest]] : undefined;
    if (!build) return undefined;
    const dir = await mkdtemp(join(await realpath(tmpdir()), "wall-"));
    try { const [run, args] = build(dir, "/usr/bin/true", []); return (await plain(run, args, dir, 5, { PATH: process.env.PATH }).then((r) => r.code === 0, () => false)) ? build : undefined; } finally { await rm(dir, { recursive: true, force: true }); }
    // When there was none it is looked for again next time: someone may have installed it by then.
  })().then((w) => { if (!w) wall = undefined; return w; }, (e: unknown) => { wall = undefined; throw e; }));
  const box: Toolbox = {
    async list() { return Promise.all((await all()).map(status)); },
    async find(id) { return status(await spec(id)); },
    install(id, onProgress) {
      const now = busy.get(id); if (now) return now;
      const work = (async () => {
        const s = await spec(id), release = s.from[platform] ?? s.from.any;
        if (!release) throw new Error(`${s.title} has no download for this computer.`);
        if ((await status(s)).state === "ready") return status(s);
        await mkdir(options.dir, { recursive: true, mode: 0o700 });
        const making = join(options.dir, `.making-${s.id}-${randomUUID()}`), load = `${making}.download`;
        try {
          const answer = await (options.fetch ?? fetch)(release.url, { headers: { "user-agent": "cognate-workbench" }, redirect: "follow" });
          if (!answer.ok || !answer.body) throw new Error(`${new URL(release.url).host} answered ${answer.status}.`);
          const total = Number(answer.headers.get("content-length")) || s.megabytes * 1e6, file = await open(load, "wx", 0o600), hash = createHash("sha256");
          let got = 0;
          try { for await (const part of answer.body as unknown as AsyncIterable<Uint8Array>) { hash.update(part); for (let at = 0; at < part.length;) at += (await file.write(part, at)).bytesWritten; got += part.length; if (got > 1.5e9) throw new Error("The download is far larger than it should be."); onProgress?.(Math.min(1, got / total)); } } finally { await file.close(); }
          const digest = hash.digest("hex");
          if (digest !== release.sha256) throw new Error(`What was downloaded is not ${s.title} ${s.version}: its hash differs. Nothing was installed.`);
          await mkdir(making, { mode: 0o700 });
          if (release.kind === "file") await cp(load, join(making, s.program));
          else {
            const r = await plain("tar", [release.kind === "tar.zst" ? "--zstd" : "-z", "-xf", load, "-C", making, "--no-same-owner", ...(release.strip ? [`--strip-components=${release.strip}`] : [])], options.dir, 300, { PATH: process.env.PATH });
            if (r.code !== 0) throw new Error(`${s.title} could not be unpacked: ${r.output.slice(0, 300)}`);
          }
          // A release may put its program in a folder of its own.
          if (!(await stat(join(making, s.program)).catch(() => undefined))) { const inner = await plain("find", [making, "-name", s.program.split("/").at(-1)!, "-type", "f"], options.dir, 20, { PATH: process.env.PATH }), at = inner.output.split("\n")[0]; if (!at) throw new Error(`${s.title} is not in what was downloaded.`); await cp(at, join(making, s.program)); }
          await chmod(join(making, s.program), 0o755);
          await writeFile(join(making, ".installed.json"), JSON.stringify({ id: s.id, version: s.version, sha256: digest, url: release.url }));
          await rm(home(s), { recursive: true, force: true });
          await rename(making, home(s));
        } finally { await rm(load, { force: true }); await rm(making, { recursive: true, force: true }); }
        return status(s);
      })();
      busy.set(id, work); void work.finally(() => busy.delete(id)).catch(() => {});
      return work;
    },
    async run(id, args, { cwd, seconds, program }) {
      const s = await spec(id), at = await status(s), needs = s.needs ? await status(await spec(s.needs)) : undefined;
      const missing = [at, ...(needs ? [needs] : [])].find((x) => !x.path);
      if (missing) throw new ToolMissing(missing.title);
      const bin = program ? join(home(s), program) : at.path!, dirs = [at, needs].flatMap((x) => (x?.path ? [join(x.path, "..")] : []));
      const [run, rest] = s.id === "tlc" || s.id === "alloy" ? [needs!.path!, ["-XX:+UseSerialGC", "-Xmx512m", "-Djava.awt.headless=true", `-Djava.io.tmpdir=${cwd}`, ...(s.id === "tlc" ? ["-cp", bin] : ["-jar", bin]), ...args]] : [bin, [...args]];
      const env = { PATH: [...dirs, "/usr/bin", "/bin"].join(delimiter), HOME: cwd, TMPDIR: cwd, LANG: "C.UTF-8", LEAN_NUM_THREADS: "2" };
      // Setting up the wall counts against the time the check was given.
      const began = performance.now(), wrap = await boundary(); if (!wrap) throw new NoWall();
      const left = seconds - (performance.now() - began) / 1_000;
      if (left <= 0) return { code: null, output: "", bytes: 0, ms: Math.round(performance.now() - began), stopped: "time" };
      return plain(...wrap(await realpath(cwd), run, rest), cwd, left, env);
    },
  };
  return box;
}
type Wall = (cwd: string, run: string, rest: readonly string[]) => [string, string[]];
/** A checker reads models other people wrote, so without a wall around it it does not run. */
export class NoWall extends Error { constructor() { super(`This computer cannot keep a checker away from the network, so it was not run.${process.platform === "linux" ? " Install bubblewrap (bwrap) and try again." : ""}`); } }
export class ToolMissing extends Error { constructor(readonly tool: string) { super(`${tool} is not installed.`); } }
