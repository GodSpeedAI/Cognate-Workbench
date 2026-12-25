import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";

/** The view that pages and rules read follows the log a moment later. Waits until it has what this run recorded, so that whoever
 *  is told "done" can read it back, and no step after a change is judged by what was there before it. */
export async function readable(service: RuntimeService, caller: Caller, runId: string): Promise<void> {
  let at = 0;
  for await (const e of service.events(caller, { runId })) if (e.eventType.startsWith("workbench.")) at = e.position;
  for (let i = 0; i < 800; i++) {
    if (at && ((await service.readProjection(caller, { name: "workbench" })).checkpoint?.position ?? 0) >= at) return;
    await new Promise((go) => setTimeout(go, 15));
  }
  throw new Error("This was recorded, but it does not show yet. Reload before you go on.");
}
