import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";

/** The views that pages and rules read follow the log a moment later. Waits until they have what this run recorded, so that
 *  whoever is told "done" can read it back, and no step after a change is judged by what was there before it. */
export async function readable(service: RuntimeService, caller: Caller, runId: string, views: readonly string[] = ["workbench"]): Promise<void> {
  let at = 0;
  for await (const e of service.events(caller, { runId })) at = e.position;
  await Promise.all(views.map(async (name) => {
    for (let i = 0; i < 800; i++) {
      const seen = (await service.readProjection(caller, { name })).checkpoint;
      // A view that has stopped on an error says so itself. Waiting does not mend it.
      if ((seen?.position ?? 0) >= at || (seen as { status?: string } | null)?.status === "error") return;
      await new Promise((go) => setTimeout(go, 15));
    }
    throw new Error("This was recorded, but it does not show yet. Reload before you go on.");
  }));
}
