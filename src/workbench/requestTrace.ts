// SEA-Forge#142 S7: the trace carrier a Workbench capability handler can see.
//
// The Connect serving layer extracts a valid W3C `traceparent` header from every request and
// threads it to the runtime (Cognate 0.23.0), but a custom capability handler (e.g.
// `expert.converse`) does not receive it in its `HandlerContext`. The server therefore establishes
// the validated value for the whole request here, and the handlers that open runs (expert converse,
// case-assignment hand-off and admission) read it and pass it through the runtime's own
// `traceparent` request field, so the run freezes one `traceId` for its life. Malformed or absent
// values are ignored, never a failed request.
import { AsyncLocalStorage } from "node:async_hooks";
import { parseTraceparent } from "@godspeedai/cognate-runtime-api";

const store = new AsyncLocalStorage<string | undefined>();

/** The normalised traceparent of the Connect request currently being served, if it carried a valid one. */
export function currentTraceparent(): string | undefined {
  return store.getStore();
}

/** Run `fn` with the request's validated traceparent (or none) as the current carrier. */
export function withRequestTraceparent<T>(raw: string | null | undefined, fn: () => T): T {
  return store.run(parseTraceparent(raw)?.traceparent, fn);
}
