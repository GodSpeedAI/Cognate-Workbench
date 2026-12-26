import { expect, test } from "bun:test";
import { sessionArchiveComponent } from "../src/capabilities/sessionArchive.ts";
import { PreviewService } from "../src/preview/service.ts";

/** Archives "s" against a service whose view is `behind` or not, with `onArchived` as what follows. */
async function archive(options: { readonly behind?: boolean; readonly saved?: boolean; readonly onArchived: () => Promise<unknown> }): Promise<unknown> {
  let handler: ((raw: unknown) => Promise<unknown>) | undefined;
  sessionArchiveComponent({
    getService: () => ({
      startRun: async () => ({ runId: "r" }), getRun: async () => ({ status: options.saved === false ? "failed" : "completed" }),
      events: async function* () { if (options.saved !== false) yield { position: 2, eventType: "session.archived" }; },
      readProjection: async () => ({ rows: [{ key: "record/s", value: {} }], checkpoint: options.behind ? { position: 1, status: "error" } : { position: 2, status: "active" } }),
    }) as never,
    systemCaller: { actor: { id: "system", kind: "system" }, tenant: "local" }, semanticRef: undefined, onArchived: options.onArchived,
  } as never).activate!({ provide: (_contract: unknown, given: typeof handler) => { handler = given; } } as never);
  return handler!({ sessionId: "s", archived: true }).then(() => undefined, (error: Error) => error.message);
}

test("what a session had running ends once its archiving is on record, and says so by itself when it does not", async () => {
  let ended = 0;
  const onArchived = async () => { ended++; };
  expect(await archive({ onArchived })).toBeUndefined();
  expect(await archive({ behind: true, onArchived })).toContain("This was saved, but it does not show yet");
  expect(ended).toBe(2);
  expect(await archive({ saved: false, onArchived })).toContain("This was not saved");
  expect(ended).toBe(2);
  // The archiving stands. It is what followed that failed.
  expect(await archive({ onArchived: async () => { throw new Error("This was not saved (workbench.recorded)."); } })).toStartWith("The session is archived, but not everything it had running could be stopped");
});

test("one preview that fails to stop keeps none of the others running", async () => {
  const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  try {
    let asked = 0;
    const previews = new PreviewService({ recordStopped: async () => { if (asked++ === 0) throw new Error("the first could not be written down"); } });
    for (let n = 0; n < 3; n++) await previews.register({ worldId: "local", worldKind: "local", originUrl: `http://127.0.0.1:${site.port}/${n}`, ownerSessionId: "s" });
    await expect(previews.stopForOwner({ sessionId: "s" })).rejects.toThrow("the first could not be written down");
    expect(previews.list().map((one) => one.status)).toEqual(["stopped", "stopped", "stopped"]);
  } finally {
    site.stop(true);
  }
});
