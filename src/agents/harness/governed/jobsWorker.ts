// The worker side of jobsClient.ts: one job, then the worker is ended.
import { jobs } from "./jobs.ts";
import { PatchRefused } from "./patch.ts";

declare const self: Worker;
const cancel = new AbortController();

self.onmessage = async (event: MessageEvent<{ cancel: true } | { job: keyof typeof jobs; input: never }>) => {
  if ("cancel" in event.data) return cancel.abort();
  const { job, input } = event.data;
  try {
    postMessage({ value: await jobs[job](input, cancel.signal) });
  } catch (error) {
    postMessage({ error: { message: error instanceof Error ? error.message : String(error), refused: error instanceof PatchRefused, aborted: cancel.signal.aborted } });
  }
};
