// Runs a model's regular expression off the server's thread, under a time limit. ripgrep (linear time)
// does it when installed; otherwise, or for syntax it does not take, a worker that can be ended.

/** Which of `lines` match, as indexes. */
export interface LineMatcher {
  match(lines: readonly string[], deadline: number): Promise<readonly number[]>;
  close(): void;
}

export class MatchTimeout extends Error {
  override readonly name = "MatchTimeout";
}

const WORKER = `self.onmessage = ({ data }) => {
  const regex = new RegExp(data.pattern, data.flags);
  const found = [];
  for (let i = 0; i < data.lines.length; i++) if (regex.test(data.lines[i])) found.push(i);
  postMessage(found);
};`;

export function lineMatcher(pattern: string, ignoreCase: boolean, rg: string | null = Bun.which("rg")): LineMatcher {
  let useRg = rg !== null;
  let worker: Worker | undefined;
  let url: string | undefined;
  const stop = () => { worker?.terminate(); worker = undefined; };

  const ripgrep = async (lines: readonly string[], timeout: number): Promise<readonly number[] | undefined> => {
    const proc = Bun.spawn([rg!, "--no-config", "--text", "--line-number", "--max-columns=1", "--color=never", ...(ignoreCase ? ["--ignore-case"] : []), "-e", pattern, "-"], {
      stdin: Buffer.from(lines.join("\n")), stdout: "pipe", stderr: "ignore",
    });
    let late = false;
    const timer = setTimeout(() => { late = true; proc.kill("SIGKILL"); }, timeout);
    try {
      const [out, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      if (late) throw new MatchTimeout();
      if (exit > 1) return undefined;
      return out.split("\n").filter(Boolean).map((line) => Number.parseInt(line, 10) - 1);
    } finally {
      clearTimeout(timer);
    }
  };

  const inWorker = (lines: readonly string[], timeout: number) =>
    new Promise<readonly number[]>((resolve, reject) => {
      url ??= URL.createObjectURL(new Blob([WORKER], { type: "application/javascript" }));
      worker ??= new Worker(url);
      const timer = setTimeout(() => { stop(); reject(new MatchTimeout()); }, timeout);
      worker.onmessage = (event: MessageEvent) => { clearTimeout(timer); resolve(event.data as number[]); };
      worker.onerror = (event: ErrorEvent) => { clearTimeout(timer); stop(); reject(new Error(event.message)); };
      worker.postMessage({ pattern, flags: ignoreCase ? "i" : "", lines });
    });

  return {
    async match(lines, deadline) {
      const left = () => {
        const ms = deadline - Date.now();
        if (ms <= 0) throw new MatchTimeout();
        return ms;
      };
      if (useRg) {
        const found = await ripgrep(lines, left());
        if (found) return found;
        useRg = false;
      }
      return inWorker(lines, left());
    },
    close() {
      stop();
      if (url) URL.revokeObjectURL(url);
      url = undefined;
    },
  };
}
