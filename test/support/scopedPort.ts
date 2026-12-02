// Direct tests of the contained port run it the way the server does: inside the admitted child run's context
// (a host lease from `runInContainedLease`), which is where the port reads the run identity and the declared reach from (review M9).
import type { StdioSpawnPort } from "@godspeedai/cognate-runtime-api";
import { runInContainedLease } from "../../src/capabilities/containedRunContext.ts";
import type { ContainedStdioPortConfig } from "../../src/capabilities/containedLaunch.ts";
import { containedStdioSpawnPort, type ContainedStdioSpawnPort } from "../../src/capabilities/containedStdioPort.ts";
import type { EgressAdmission } from "../../src/capabilities/rlmAdmissionGuard.ts";

type Spec = Parameters<StdioSpawnPort["spawn"]>[0];
const reachOf = (spec: Spec): "none" | "host-socket" => (spec.restrictions?.network?.outbound?.length ? "host-socket" : "none");

/** The real port, with `spawn` (and `forRun().spawn`) entered as the run `ctx.runId`, declared with the reach the spec asks for. */
export function scopedPort(config: ContainedStdioPortConfig, egress?: EgressAdmission): ContainedStdioSpawnPort {
  const port = containedStdioSpawnPort(config);
  const enter = (run: (spec: Spec, ctx: { intentId: string; runId: string }) => Promise<{ readonly id: string }>) =>
    (spec: Spec, ctx: { intentId: string; runId: string }) => {
      if (!egress || reachOf(spec) === "none") return runInContainedLease({ runId: ctx.runId, reach: reachOf(spec) }, () => run(spec, ctx));
      return new Promise<{ readonly id: string }>((resolve, reject) => {
        void runInContainedLease({ runId: ctx.runId, reach: "host-socket", egress }, async () => {
          const child = await run(spec, ctx); resolve(child); await port.exited(child.id);
        }).catch(reject);
      });
    };
  return { ...port, spawn: enter(port.spawn.bind(port)), forRun: (ctx) => { const view = port.forRun(ctx); return { ...view, spawn: enter(view.spawn.bind(view)) }; } };
}
