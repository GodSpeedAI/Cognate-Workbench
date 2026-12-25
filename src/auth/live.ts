// Connections that stay open after they were let in: event streams, terminals and the built-in browser. Being let in once is
// not enough for them. When the access behind one is taken back or runs out, it ends, and nothing more goes through it.
import { onIdentityWrite } from "./identity.ts";

/** Why a run was stopped when nobody with access stood behind it any more. The record is read by these words. */
export const WITHDRAWN = "The access this was started with was withdrawn.";

type Check = () => Promise<boolean>;
export class LiveConnections {
  private readonly held = new Map<object, { readonly still: Check; readonly end: () => void }>();
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly unlisten: () => void;
  /** `everyMs`: for access that runs out by itself, or is taken back by another process. In this one it is looked at at once. */
  constructor(everyMs = 5_000) {
    this.timer = setInterval(() => void this.recheck(), everyMs); (this.timer as { unref?: () => void }).unref?.();
    this.unlisten = onIdentityWrite(() => void this.recheck());
  }
  /** Keeps a connection only as long as `still` says so. Returns how to let go of it. */
  hold(still: Check, end: () => void): () => void {
    const key = {}; this.held.set(key, { still, end });
    return () => { this.held.delete(key); };
  }
  /** Looks at every connection again. One whose access cannot be confirmed ends: not knowing is not a yes. */
  async recheck(): Promise<number> {
    let ended = 0;
    await Promise.all([...this.held].map(async ([key, c]) => {
      if (await c.still().catch(() => false)) return;
      if (this.held.delete(key)) { ended++; try { c.end(); } catch { /* it had already ended */ } }
    }));
    return ended;
  }
  stop(): void { clearInterval(this.timer); this.unlisten(); this.held.clear(); }

  /** A streamed answer: every piece is let through only while the access holds, and a quiet one ends as well.
   *  It ends short, without the closing message of its protocol, so that a client does not take it for complete. */
  guard(response: Response, still: Check): Response {
    const type = response.headers.get("content-type") ?? "";
    if (!response.body || !/event-stream|connect\+|grpc/.test(type)) return response;
    const reader = response.body.getReader();
    let release = (): void => undefined, over = false;
    const body = new ReadableStream<Uint8Array>({
      start: (to) => { release = this.hold(still, () => { if (over) return; over = true; to.close(); void reader.cancel().catch(() => undefined); }); },
      pull: async (to) => {
        try {
          const { done, value } = await reader.read();
          if (over) return;
          if (done) { over = true; release(); to.close(); return; }
          if (!(await still().catch(() => false))) { if (over) return; over = true; release(); to.close(); void reader.cancel().catch(() => undefined); return; }
          if (!over) to.enqueue(value);
        } catch (error) { if (!over) { over = true; release(); to.error(error); } }
      },
      cancel: async (reason) => { over = true; release(); await reader.cancel(reason); },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  }
}
