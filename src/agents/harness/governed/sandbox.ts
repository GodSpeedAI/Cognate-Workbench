// The running sandbox: the same small process surface as HostProcess, so the ACP driver is unchanged,
// plus the bounds a long agent turn needs. Everything is observed from the host.
import { closeSync, readlinkSync } from "node:fs";
import { readFile, statfs } from "node:fs/promises";
import { hostSocketPair } from "../../../capabilities/hostSocketPair.ts";
import { pidsInNamespace, sandboxNamespace } from "../../../capabilities/containedStdioPort.ts";
import type { HarnessMounts, PreparedLaunch } from "./launch.ts";

const STDERR_LIMIT = 16 * 1024;

export class SandboxProcess {
  readonly pid: number;
  /** The descriptor the host relay serves. */
  readonly relayFd: number;
  readonly exited: Promise<number | null>;
  stderrTail = "";
  /** Why the host stopped the sandbox; shown to the person instead of a bare exit code. */
  stopReason: string | undefined;
  /** Host pids still in the sandbox after it ended (empty when containment held). */
  residualPids: readonly number[] = [];
  frameTooLarge = false;
  private readonly lineHandlers = new Set<(line: string) => void>();
  private readonly closeHandlers = new Set<() => void>();
  private namespace: string | undefined;
  private outputBytes = 0;
  private stdinClosed = false;
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly watch: ReturnType<typeof setInterval>;
  private diskAtStart: number | undefined;

  private constructor(private readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">, relayFd: number, private readonly launch: PreparedLaunch, private readonly disk: string) {
    this.pid = proc.pid;
    this.relayFd = relayFd;
    const limits = launch.limits;
    this.timer = setTimeout(() => this.stop(`The turn ran longer than ${Math.round(limits.wallSecondsPerTurn / 60)} minutes and was stopped.`), limits.wallSecondsPerTurn * 1000);
    this.watch = setInterval(() => void this.check(), 250);
    this.exited = proc.exited.then(async () => {
      clearTimeout(this.timer);
      clearInterval(this.watch);
      // --die-with-parent takes the namespace down with the launcher; give the kernel a moment, then look.
      for (let i = 0; i < 40 && this.namespace; i++) {
        this.residualPids = await pidsInNamespace(this.namespace);
        if (this.residualPids.length === 0) break;
        for (const pid of this.residualPids) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
        await Bun.sleep(25);
      }
      return proc.exitCode;
    });
    void this.pump(proc.stdout);
    void this.collectStderr(proc.stderr);
    void this.check();
  }

  static spawn(launch: PreparedLaunch, mounts: HarnessMounts): SandboxProcess {
    const pair = hostSocketPair();
    try {
      const { files } = launch;
      const proc = Bun.spawn(launch.argv(mounts), {
        env: {},
        stdio: ["pipe", "pipe", "pipe", files.cli, files.runtime, pair.child, files.shim, files.seccomp, ...mounts.readOnly.map((m) => m.fd)] as never,
        detached: true,
      }) as unknown as Bun.Subprocess<"pipe", "pipe", "pipe">;
      return new SandboxProcess(proc, pair.host, launch, mounts.copy);
    } catch (error) {
      try { closeSync(pair.host); } catch { /* closed */ }
      throw error;
    } finally {
      try { closeSync(pair.child); } catch { /* closed */ }
      launch.close();
    }
  }

  private async check(): Promise<void> {
    try {
      this.namespace ??= await sandboxNamespace(this.pid);
      const space = await statfs(this.disk);
      const free = space.bavail * space.bsize;
      this.diskAtStart ??= free;
      if (this.diskAtStart - free > this.launch.limits.diskBytesPerTurn) return this.stop("The turn wrote more to disk than allowed and was stopped.");
      if (!this.namespace || this.namespace === readlinkSync("/proc/self/ns/pid")) return;
      const pids = await pidsInNamespace(this.namespace);
      if (pids.length > this.launch.limits.processes) return this.stop("The turn started too many processes and was stopped.");
      let resident = 0;
      for (const pid of pids) {
        const statm = await readFile(`/proc/${pid}/statm`, "utf8").catch(() => "");
        resident += Number(statm.split(" ")[1] ?? 0) * 4096;
      }
      if (resident > this.launch.limits.residentBytes) this.stop("The turn used too much memory and was stopped.");
    } catch { /* the sandbox may be exiting */ }
  }

  /** Kill the launcher; the sandbox's pid namespace dies with it. */
  stop(reason: string): void {
    this.stopReason ??= reason;
    this.signal("SIGKILL");
  }

  subscribe(onLine: (line: string) => void, onClose: () => void): void {
    this.lineHandlers.add(onLine);
    this.closeHandlers.add(onClose);
  }

  write(frame: unknown): void {
    if (this.stdinClosed) return;
    try {
      this.proc.stdin.write(`${JSON.stringify(frame)}\n`);
      void this.proc.stdin.flush();
    } catch { this.stdinClosed = true; }
  }

  closeStdin(): void {
    if (this.stdinClosed) return;
    this.stdinClosed = true;
    try { void this.proc.stdin.end(); } catch { /* closed */ }
  }

  get isRunning(): boolean {
    return this.proc.exitCode === null && this.proc.signalCode === null;
  }

  signal(signal: "SIGTERM" | "SIGKILL"): void {
    if (!this.isRunning) return;
    try { process.kill(-this.pid, signal); } catch {
      try { process.kill(this.pid, signal); } catch { /* gone */ }
    }
  }

  /** The turn is over: nothing in the sandbox is allowed to outlive it. */
  async terminate(graceMs = 500): Promise<void> {
    this.closeStdin();
    await Promise.race([this.exited, Bun.sleep(graceMs)]);
    this.signal("SIGKILL");
    await this.exited;
  }

  private async pump(stream: ReadableStream<Uint8Array>): Promise<void> {
    const limits = this.launch.limits;
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of stream) {
        this.outputBytes += chunk.byteLength;
        if (this.outputBytes > limits.outputBytesPerTurn) { this.stop("The agent printed more output than a turn allows and was stopped."); break; }
        buffer += decoder.decode(chunk, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
          if (line.length > limits.lineBytes) { this.frameTooLarge = true; this.stop("The agent sent an oversized message and was stopped."); return; }
          if (line) for (const handler of this.lineHandlers) handler(line);
          newline = buffer.indexOf("\n");
        }
        if (buffer.length > limits.lineBytes) { this.frameTooLarge = true; this.stop("The agent sent an oversized message and was stopped."); break; }
      }
    } catch { /* torn down */ } finally {
      await this.exited.catch(() => null);
      for (const handler of this.closeHandlers) handler();
    }
  }

  private async collectStderr(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of stream) this.stderrTail = (this.stderrTail + decoder.decode(chunk, { stream: true })).slice(-STDERR_LIMIT);
    } catch { /* torn down */ }
  }
}
