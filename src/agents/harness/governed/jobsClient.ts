// Runs one job of jobs.ts in a worker of its own.
import type { Jobs } from "./jobs.ts";
import { PatchRefused } from "./patch.ts";

/** A compiled executable finds its extra entry points by their path from `src/` (scripts/package.ts and
 *  scripts/tauri-sidecar.ts list this one); from source it is the file beside this one. */
const WORKER = import.meta.url.includes("/$bunfs/") || import.meta.url.includes("~BUN")
  ? "./agents/harness/governed/jobsWorker.ts"
  : new URL("./jobsWorker.ts", import.meta.url).href;

type Reply = { value: unknown } | { error: { message: string; refused: boolean; aborted: boolean } };

export function runJob<K extends keyof Jobs>(job: K, input: Parameters<Jobs[K]>[0], signal?: AbortSignal): ReturnType<Jobs[K]> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER);
    const cancel = (): void => worker.postMessage({ cancel: true });
    const end = (settle: () => void): void => {
      signal?.removeEventListener("abort", cancel);
      worker.terminate();
      settle();
    };
    worker.onmessage = (event: MessageEvent<Reply>) => end(() => {
      const reply = event.data;
      if ("value" in reply) return resolve(reply.value as never);
      if (reply.error.aborted) return reject(signal!.reason);
      reject(reply.error.refused ? new PatchRefused(reply.error.message) : new Error(reply.error.message));
    });
    worker.onerror = (event) => end(() => reject(new Error(`the file worker failed: ${event.message}`)));
    worker.postMessage({ job, input });
    signal?.addEventListener("abort", cancel, { once: true });
  }) as ReturnType<Jobs[K]>;
}
