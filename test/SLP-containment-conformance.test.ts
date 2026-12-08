// SLP security-conformance, part 1: is the producer-authority gate ARMED inside a contained world?
//
// This is deliberately narrow. It asserts the properties that do not need an agent in the loop, under real containment,
// so the "enforcement is on where it matters" half of the claim is proven rather than assumed:
//
//   1. the runtime took `eventAuthority: "enforce"` — a host that failed to would have refused to boot;
//   2. every authority-critical projection is wrapped by the establishment seam, and the exemption list is empty, so a
//      contained run cannot reach a projection that folds state without an authority check;
//   3. every event type those projections declare has a producer row, a runtime stamp, or a stated no-producer reason —
//      the same conformance rule the unit suite applies, executed here in the contained process.
//
// What this does NOT claim: that an agent's `claim` establishes nothing. Proving that end to end needs an agent that
// emits a producer-mismatched type, and a governed Workbench has no seam for injecting one. That is a fixture decision,
// recorded in the continuation record, and it must not be faked here — a battery that pretends to prove the claim
// receipt would be worse than one that states its scope.
import { expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ESTABLISHING_PRODUCERS,
  NON_AUTHORITATIVE_PROJECTIONS,
  PENDING_AUTHORITY,
  PROJECTION_REGISTRY,
  RUNTIME_STAMPED_EVENT_TYPES,
  UNPRODUCED_EVENT_TYPES,
  startServer,
} from "../src/server.ts";
import { declaredEstablishingTypes, isAuthorityCritical } from "../src/workbench/establishment.ts";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { gatedTest } from "./support/bwrapGate.ts";

// No attestation needed: this exercises the boot-time authority wiring, not the launcher, so it runs wherever the
// containment job runs and fails there rather than skipping.
const containmentTest = gatedTest({});

containmentTest("the producer-authority gate is armed in a contained process", async () => {
  const home = join(await mkdtemp(join(tmpdir(), "slp-conformance-")), "app-home");
  await mkdir(home, { recursive: true });
  const app = await startServer({ devAuth: true, port: 0, home });
  try {
    // 1. Admission: the Workbench refuses to boot when the runtime did not take the option, so arriving here is the
    //    assertion — but reading it back makes the property explicit instead of implied by absence of a throw.
    expect(app.runtime.eventAuthority).toBe("enforce");

    // 2. Every authority-critical projection is gated, and nothing is silently exempt.
    const unwrapped = PROJECTION_REGISTRY
      .map((entry) => entry.projection)
      .filter((projection) => !isAuthorityCritical(projection) && !NON_AUTHORITATIVE_PROJECTIONS.has(projection.name))
      .map((projection) => projection.name);
    expect(unwrapped).toEqual([]);
    expect(Object.keys(PENDING_AUTHORITY)).toEqual([]);

    // 3. Every declared type is accounted for, so a contained run cannot establish a type nobody is responsible for.
    const unaccounted: string[] = [];
    for (const entry of PROJECTION_REGISTRY) {
      for (const type of declaredEstablishingTypes(entry.projection)) {
        const rowed = (ESTABLISHING_PRODUCERS[type]?.length ?? 0) > 0;
        if (!rowed && !RUNTIME_STAMPED_EVENT_TYPES.has(type) && !UNPRODUCED_EVENT_TYPES.has(type)) {
          unaccounted.push(`${entry.projection.name}:${type}`);
        }
      }
    }
    expect(unaccounted).toEqual([]);
    // 4. The integrity-critical surfaces are outside the agent's reach: a workspace that contains the data home is
    //    refused, because a contained world may write only the workspace and the store, projections and runtime config
    //    live in that home. Asserted here rather than only in a unit, so it holds on a world that actually exists.
    const client = createClient({
      service: createRemoteRuntimeService(connectTransport(app.url), () => devToken(LOCAL_OPERATOR)),
      caller: LOCAL_OPERATOR,
    });
    await expect(client.invoke("workspace.select", { path: home })).rejects.toThrow(/overlaps the app data home/);
  } finally {
    await app.stop();
  }
}, 120_000);
