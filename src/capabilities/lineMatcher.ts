// Runs a model's regular expression off the server's thread, under a time limit. ripgrep (linear time)
// does it when installed; otherwise, or for syntax it does not take, a worker that can be ended.

export interface LineMatch {
  /** Which of the lines matched. */
  readonly index: number;
  /** Where its first match starts, counted from 1 in the string's own units. */
  readonly column: number;
}

export interface LineMatcher {
  /** The first `max` matching lines; no more than those are looked for or converted. */
  match(lines: readonly string[], deadline: number, max?: number): Promise<readonly LineMatch[]>;
  /** Also ends a match that is running, which then fails with `MatcherClosed`. */
  close(): void;
}

export class MatchTimeout extends Error {
  override readonly name = "MatchTimeout";
}

export class MatcherClosed extends Error {
  override readonly name = "MatcherClosed";
}

const WORKER = `self.onmessage = ({ data }) => {
  const regex = new RegExp(data.pattern, data.flags);
  const found = [];
  for (let i = 0; i < data.lines.length; i++) {
    const match = regex.exec(data.lines[i]);
    if (match) found.push({ index: i, column: match.index + 1 });
    if (found.length >= data.max) break;
  }
  postMessage(found);
};`;

export function lineMatcher(pattern: string, ignoreCase: boolean, rg: string | null = Bun.which("rg")): LineMatcher {
  let useRg = rg !== null;
  let worker: Worker | undefined;
  let url: string | undefined;
  let closed = false;
  /** Ends what is running now, for the given reason. */
  let end: ((reason: Error) => void) | undefined;
  const stop = () => { worker?.terminate(); worker = undefined; };

  const ripgrep = async (lines: readonly string[], timeout: number, max: number): Promise<readonly LineMatch[] | undefined> => {
    const proc = Bun.spawn([rg!, "--no-config", "--text", "--line-number", "--column", "--max-columns=1", "--color=never", ...(Number.isFinite(max) ? [`--max-count=${max}`] : []), ...(ignoreCase ? ["--ignore-case"] : []), "-e", pattern, "-"], {
      stdin: Buffer.from(lines.map((line) => `${line}\n`).join("")), stdout: "pipe", stderr: "ignore",
    });
    let ended: Error | undefined;
    end = (reason) => { ended ??= reason; proc.kill("SIGKILL"); };
    const timer = setTimeout(() => end?.(new MatchTimeout()), timeout);
    try {
      const [out, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      if (ended) throw ended;
      if (exit > 1) return undefined;
      return out.split("\n").filter(Boolean).map((line) => {
        const [number, byte] = line.split(":", 2).map(Number) as [number, number];
        // ripgrep counts bytes; the callers cut strings.
        const before = Buffer.from(lines[number - 1]!).subarray(0, byte - 1).toString();
        return { index: number - 1, column: before.length + 1 };
      });
    } finally {
      end = undefined;
      clearTimeout(timer);
    }
  };

  const inWorker = (lines: readonly string[], timeout: number, max: number) =>
    new Promise<readonly LineMatch[]>((resolve, reject) => {
      url ??= URL.createObjectURL(new Blob([WORKER], { type: "application/javascript" }));
      worker ??= new Worker(url);
      const timer = setTimeout(() => end?.(new MatchTimeout()), timeout);
      const done = () => { clearTimeout(timer); end = undefined; };
      end = (reason) => { done(); stop(); reject(reason); };
      worker.onmessage = (event: MessageEvent) => { done(); resolve(event.data as LineMatch[]); };
      worker.onerror = (event: ErrorEvent) => end?.(new Error(event.message));
      worker.postMessage({ pattern, flags: ignoreCase ? "i" : "", lines, max });
    });

  return {
    async match(lines, deadline, max = Number.POSITIVE_INFINITY) {
      if (max < 1) return [];
      const left = () => {
        if (closed) throw new MatcherClosed();
        const ms = deadline - Date.now();
        if (ms <= 0) throw new MatchTimeout();
        return ms;
      };
      if (useRg) {
        const found = await ripgrep(lines, left(), max);
        if (found) return found;
        useRg = false;
      }
      return inWorker(lines, left(), max);
    },
    close() {
      closed = true;
      end?.(new MatcherClosed());
      stop();
      if (url) URL.revokeObjectURL(url);
      url = undefined;
    },
  };
}
