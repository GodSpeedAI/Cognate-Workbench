// Run the real sea-forge-server under a uid DISTINCT from the Workbench (SEA-Forge#117 D2, the receipt relay's SO_PEERCRED check).
// The dedicated receipt relay refuses a server that shares its uid, so the joined proof needs a real second uid. Two ways to get one,
// both real kernel uids (nothing is faked):
//   JOINED_SERVICE_UID_MODE=sudo-nobody  hosted CI: `sudo -n setpriv` drops to nobody with the Workbench's gid and no supplementary
//                                        groups or capabilities (the runner's sudoers grants no runas group, so `sudo -u nobody -g` is refused).
//   JOINED_SERVICE_UID_MODE=userns       a developer host with /etc/subuid and newuidmap: the server runs as a subordinate uid in
//                                        a user namespace that the host sees as that uid (so SO_PEERCRED reports it).
// Unset: same uid. The joined proof then asserts the relay REFUSES that arrangement and does not claim the production path.
import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";

export type ServiceUidMode = "sudo-nobody" | "userns";

export const serviceUidMode = (env: Readonly<Record<string, string | undefined>> = process.env): ServiceUidMode | undefined => {
  const mode = env.JOINED_SERVICE_UID_MODE;
  if (mode === undefined || mode === "") return undefined;
  if (mode !== "sudo-nobody" && mode !== "userns") throw new Error(`JOINED_SERVICE_UID_MODE must be sudo-nobody or userns, got ${mode}`);
  return mode;
};

export interface ServiceProcess { readonly pid: number; stop(): Promise<void> }
export interface ServiceUid {
  readonly mode: ServiceUidMode;
  /** The uid the kernel reports for the server process (what `receipt-relay --server-uid` must be). */
  readonly uid: number;
  /** This (the Workbench's) uid AS THE SERVER SEES IT: what the server's identity bindings and gateway must name (a user namespace renumbers it). */
  readonly clientUid: number;
  /** The gid the server's socket is given, as the server process itself names it. */
  readonly socketGid: number;
  /** Give the server uid the cell root (and its group, the Workbench's, access). */
  prepare(root: string): Promise<void>;
  start(options: { bin: string; root: string; socket: string; env?: Record<string, string> }): Promise<ServiceProcess>;
  /** A command (argv) that takes back ownership of `paths` for the Workbench and makes them group-rw. SQLite WAL/shm files the server created
   *  while corroborating are owned by the server uid and mode 0640, so the Workbench's next RealityTrace write would otherwise be read-only. */
  reclaimCommand(paths: readonly string[]): string[];
  /** Read a file the server keeps owner-only (its state tree is 0700/0600 by design): the ledger. Test inspection only; no workload ever has this. */
  read(path: string): Promise<string>;
  /** Hand the cell root back and remove the server's socket files (they sit in a sticky directory, owned by the server uid). */
  release(root: string, socket: string): Promise<void>;
}

const capture = async (argv: string[]): Promise<string> => {
  const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${argv.slice(0, 3).join(" ")}… exited ${code}: ${err.trim().slice(0, 200)}`);
  return out;
};
const run = async (argv: string[]): Promise<void> => {
  const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
  const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${argv.slice(0, 3).join(" ")}… exited ${code}: ${err.trim().slice(0, 300)}`);
};

const SERVER_ENV = (root: string, socket: string, extra: Record<string, string> = {}) => ({ PATH: "/usr/bin:/bin", HOME: root, SEA_FORGE_ROOT: root, SEA_FORGE_SOCKET: socket, ...extra });
const envArgs = (env: Record<string, string>) => Object.entries(env).map(([k, v]) => `${k}=${v}`);
// umask 007: everything the server writes is group-readable by the Workbench (same group), closed to everyone else.
const SERVE = 'umask 007; exec "$1"';

function sudoNobody(): ServiceUid {
  const gid = process.getgid!();
  const uid = userInfo({ encoding: "utf8" }).uid;
  const nobody = Number(new TextDecoder().decode(Bun.spawnSync(["id", "-u", "nobody"]).stdout).trim());
  if (!Number.isInteger(nobody) || nobody === uid) throw new Error("sudo-nobody needs a nobody uid distinct from the runner's");
  return {
    mode: "sudo-nobody", uid: nobody, clientUid: uid, socketGid: gid,
    async prepare(root) { await run(["sudo", "-n", "chown", "-R", `${nobody}:${gid}`, root]); await run(["sudo", "-n", "chmod", "-R", "ug+rwX", root]); await run(["sudo", "-n", "chmod", "2770", root]); },
    async start({ bin, root, socket, env }) {
      const child = Bun.spawn(["sudo", "-n", "setpriv", `--reuid=${nobody}`, `--regid=${gid}`, "--clear-groups", "--inh-caps=-all", "--", "env", "-i", ...envArgs(SERVER_ENV(root, socket, env)), "sh", "-c", `echo $$; exec 2>/dev/null; ${SERVE}`, "sh", bin], { stdout: "pipe", stderr: "pipe" });
      const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
      const first = await reader.read();
      const pid = Number(new TextDecoder().decode(first.value ?? new Uint8Array()).split("\n")[0]);
      if (!Number.isInteger(pid) || pid <= 1) {
        // Only sudo and sh write here before the server starts (the server's own stderr is closed above).
        const why = await new Response(child.stderr as ReadableStream<Uint8Array>).text().catch(() => "");
        throw new Error(`the service process did not report its pid: ${why.trim().slice(0, 400)}`);
      }
      return { pid, async stop() { await run(["sudo", "-n", "kill", String(pid)]).catch(() => {}); reader.cancel().catch(() => {}); child.kill(); await child.exited.catch(() => {}); } };
    },
    reclaimCommand: (paths) => ["sudo", "-n", "sh", "-c", `chown -R ${uid}:${gid} "$@" && chmod -R ug+rwX "$@"`, "sh", ...paths],
    read: (path) => capture(["sudo", "-n", "cat", path]),
    async release(root, socket) { await run(["sudo", "-n", "chown", "-R", `${uid}:${gid}`, root]).catch(() => {}); await run(["sudo", "-n", "rm", "-f", socket, `${socket}.lock`, `${socket}.ledger-trust.json`]).catch(() => {}); },
  };
}

/** The first `name:start:count` entry of /etc/subuid or /etc/subgid for this user (by name, or by numeric id as shadow-utils also allows) with at least 2 ids. */
function subRange(file: string, username: string, id: number): { start: number; count: number } | undefined {
  if (!existsSync(file)) return undefined;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const [owner, start, count] = line.split(":");
    if (owner !== username && owner !== String(id)) continue;
    if (!/^[0-9]+$/.test(start ?? "") || !/^[0-9]+$/.test(count ?? "")) continue;
    // A range too small for the server's uid/gid plus the Workbench's mapping is skipped, so file order cannot hide a usable one.
    if (Number(count) < 2) continue;
    return { start: Number(start), count: Number(count) };
  }
  return undefined;
}

function userns(): ServiceUid {
  const me = userInfo({ encoding: "utf8" });
  const gid = process.getgid!();
  const uids = subRange("/etc/subuid", me.username, me.uid);
  const gids = subRange("/etc/subgid", me.username, me.uid);
  if (!uids || uids.count < 2 || !gids || gids.count < 2 || !Bun.which("newuidmap") || !Bun.which("newgidmap") || !Bun.which("unshare") || !Bun.which("setpriv")) throw new Error("userns mode needs /etc/subuid and /etc/subgid ranges (each of at least 2), newuidmap, newgidmap, unshare and setpriv");
  const start = uids.start;
  // The server refuses socket_gid 0, so the Workbench's group is mapped to a non-zero namespace gid.
  const NS_GID = 60000;
  // The subordinate gids fill namespace gids 1..count-1, which must stay below NS_GID so the Workbench's group does not overlap them.
  const subGids = Math.min(gids.count, NS_GID);
  // namespace uid 0 = the Workbench's own uid; namespace uid 1.. = the subordinate uid range. The server runs as namespace uid 1.
  // namespace gid 1.. = the subordinate gid range (from /etc/subgid, never the uid range); NS_GID = the Workbench's own group.
  const ns = ["unshare", "--user", `--map-users=0:${me.uid}:1`, `--map-users=1:${start}:${uids.count - 1}`, `--map-groups=1:${gids.start}:${subGids - 1}`, `--map-groups=${NS_GID}:${gid}:1`, "--"];
  return {
    mode: "userns", uid: start, clientUid: 0, socketGid: NS_GID,
    async prepare(root) { await run([...ns, "sh", "-c", `chown -R 1:${NS_GID} "$1" && chmod 2770 "$1" && find "$1" -type d -exec chmod 2770 {} + && find "$1" -type f -exec chmod g+rw {} +`, "sh", root]); },
    async start({ bin, root, socket, env }) {
      const child = Bun.spawn([...ns, "setpriv", "--reuid", "1", "--regid", String(NS_GID), "--clear-groups", "--", "env", "-i", ...envArgs(SERVER_ENV(root, socket, env)), "sh", "-c", SERVE, "sh", bin], { stdout: "ignore", stderr: process.env.WB_SF_LOG ? "inherit" : "ignore" });
      return { pid: child.pid, async stop() { child.kill(); await child.exited.catch(() => {}); } };
    },
    reclaimCommand: (paths) => [...ns, "sh", "-c", `chown -R 0:${NS_GID} "$@" && chmod -R ug+rwX "$@"`, "sh", ...paths],
    read: (path) => capture([...ns, "cat", path]),
    async release(root, socket) { await run([...ns, "chown", "-R", `0:${NS_GID}`, root]).catch(() => {}); await run([...ns, "rm", "-f", socket, `${socket}.lock`, `${socket}.ledger-trust.json`]).catch(() => {}); },
  };
}

export function serviceUid(mode: ServiceUidMode): ServiceUid {
  return mode === "sudo-nobody" ? sudoNobody() : userns();
}
