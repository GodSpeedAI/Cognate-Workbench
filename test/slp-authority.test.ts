// SLP: authority semantics for the authority-critical projections, and the conformance test that keeps a newly
// registered projection from escaping them.
//
// The rule under test is the one the settled design states: `decision`/`enforcement` establish, `legacy` keeps its
// rows so the Workbench still works but qualifies as nothing, `claim` and absent standing establish nothing. The
// checks call the projections and the policy the app actually installs — not copies.
import { describe, expect, test } from "bun:test";
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import type { Projection } from "@godspeedai/cognate-projections";
import {
  assertEventAuthorityEnforced,
  buildActionPolicy,
  establishingPolicyDigest,
  ESTABLISHING_PRODUCERS,
  RUNTIME_STAMPED_EVENT_TYPES,
  UNPRODUCED_EVENT_TYPES,
  buildPolicy,
  ESTABLISHING_EVENT_TYPES,
  NON_AUTHORITATIVE_PROJECTIONS,
  PENDING_AUTHORITY,
  PROJECTION_REGISTRY,
} from "../src/server.ts";
import { declaredEstablishingTypes, isAuthorityCritical } from "../src/workbench/establishment.ts";
import { containsDataHome } from "../src/capabilities/workspaceSelect.ts";
import { decideRead } from "../src/workbench/authority.ts";
import { containedProvenance, qualifies, uncontainedProvenance } from "../src/settlement/producingWorld.ts";

const registered = (name: string): Projection => {
  const found = PROJECTION_REGISTRY.find((entry) => entry.projection.name === name)?.projection;
  if (!found) throw new Error(`projection ${name} is not registered`);
  return found;
};

const bindingEvent = (overrides: Partial<StoredEvent> = {}): StoredEvent =>
  ({
    eventId: "e1",
    eventType: "session.task.bound",
    tenant: "local",
    payload: { sessionId: "s1", workspaceId: "w1", taskId: "t1" },
    metadata: {},
    ...overrides,
  }) as unknown as StoredEvent;

/** A projection state reader that only holds what the test put in it. */
const stateOf = (rows: Record<string, unknown> = {}) => ({
  get: (key: string): Json | undefined => rows[key] as Json | undefined,
});

describe("session-task-bindings establishes only what the runtime permitted", () => {
  const projection = registered("session-task-bindings");

  test("an event the runtime permitted to establish writes the binding row", async () => {
    for (const standing of ["decision", "enforcement"]) {
      const writes = await projection.apply(bindingEvent(), stateOf(), standing as never);
      expect(writes).toEqual([
        { key: "local/s1", value: { sessionId: "s1", workspaceId: "w1", taskId: "t1" } },
      ]);
    }
  });

  test("a claim, or no standing at all, establishes nothing — and is counted as evidence", async () => {
    for (const [standing, label] of [["claim", "claim"], [undefined, "none"]] as const) {
      const writes = await projection.apply(bindingEvent(), stateOf(), standing as never);
      expect(writes.some((w) => w.key === "local/s1")).toBe(false);
      const refusal = writes.find((w) => w.key === "provenance:refuse:local:session.task.bound");
      expect((refusal?.value as { count: number; standing: string }).count).toBe(1);
      expect((refusal?.value as { count: number; standing: string }).standing).toBe(label);
    }
  });

  // SLP vertical (both-checks): for session-task-bindings, `legacy` (recorded while eventAuthority was off, or
  // before standing existed) is refused like a claim — it carries no recorded establishment decision, so it must
  // not establish a binding row in the governed host. Other projections keep the fold-and-mark legacy rule.
  test("a legacy event establishes no binding row, and is counted as a refusal", async () => {
    const writes = await projection.apply(bindingEvent(), stateOf(), "legacy" as never);
    expect(writes.some((w) => w.key === "local/s1")).toBe(false);
    const refusal = writes.find((w) => w.key === "provenance:refuse:local:session.task.bound");
    expect((refusal?.value as { count: number; standing: string }).count).toBe(1);
    expect((refusal?.value as { count: number; standing: string }).standing).toBe("legacy");
  });

  test("standing alone is not sufficient: a recorded establishment refusal blocks the row even at decision standing", async () => {
    const writes = await projection.apply(
      bindingEvent({ metadata: { establish: { allow: false } } } as never),
      stateOf(),
      "decision",
    );
    expect(writes.some((w) => w.key === "local/s1")).toBe(false);
    expect(writes.some((w) => w.key === "provenance:refuse:local:session.task.bound")).toBe(true);
  });

  test("a recorded establishment allowance cannot resurrect a claim", async () => {
    const writes = await projection.apply(
      bindingEvent({ metadata: { establish: { allow: true } } } as never),
      stateOf(),
      "claim",
    );
    expect(writes.some((w) => w.key === "local/s1")).toBe(false);
  });

  test("refusals accumulate, so a store full of claims stays visible as a count", async () => {
    const existing = stateOf({ "provenance:refuse:local:session.task.bound": { count: 4, standing: "claim" } });
    const writes = await projection.apply(bindingEvent(), existing, "claim");
    expect((writes[0]?.value as { count: number }).count).toBe(5);
  });

  test("replay and rebuild reach the same row, because standing comes from the event, not from the fold", async () => {
    const once = await projection.apply(bindingEvent(), stateOf(), "decision");
    const replayed = await projection.apply(bindingEvent(), stateOf(), "decision");
    expect(replayed).toEqual(once);
  });
});


describe("admission: a governed host refuses to start unless the runtime enforces event authority", () => {
  test("eventAuthority off is refused, naming what the runtime reported", () => {
    expect(() => assertEventAuthorityEnforced({ eventAuthority: "off" })).toThrow(/eventAuthority=off/);
  });

  test("eventAuthority enforce is admitted", () => {
    expect(() => assertEventAuthorityEnforced({ eventAuthority: "enforce" })).not.toThrow();
  });
});

describe("conformance: no projection escapes the invariant", () => {
  test("every registered projection is classified — wrapped, deliberately non-authoritative, or pending with a reason", () => {
    const unclassified = PROJECTION_REGISTRY
      .map((entry) => entry.projection)
      .filter((p) => !isAuthorityCritical(p) && !NON_AUTHORITATIVE_PROJECTIONS.has(p.name) && !(p.name in PENDING_AUTHORITY))
      .map((p) => p.name);
    expect(unclassified).toEqual([]);
  });

  test("no pending entry names a projection that is not registered, so the list cannot rot unnoticed", () => {
    const names = new Set(PROJECTION_REGISTRY.map((e) => e.projection.name));
    const stale = Object.keys(PENDING_AUTHORITY).filter((name) => !names.has(name));
    expect(stale).toEqual([]);
  });

  test("session-task-bindings carries the policy digest in its version, so a producer-table change rebuilds it", () => {
    const digest = establishingPolicyDigest();
    expect(digest).toMatch(/^[0-9a-f]{16}$/);
    expect(establishingPolicyDigest()).toBe(digest);
    const changed = establishingPolicyDigest({ ...ESTABLISHING_PRODUCERS, "session.task.bound": ["agent.coding"] });
    expect(changed).not.toBe(digest);
    expect(registered("session-task-bindings").version).toContain(`+pol-${digest}`);
    expect(registered("session-task-bindings").version.startsWith("1.3.0+slp")).toBe(true);
  });

  test("every wrapped projection reports a rule version, so a checkpoint built under the old rule rebuilds", async () => {
    // The runner compares versions by string equality; a wrapper that left the version alone would silently keep stale
    // rows that a rebuild would not reproduce.
    const versions = PROJECTION_REGISTRY.map((e) => e.projection).filter((p) => isAuthorityCritical(p)).map((p) => p.version);
    expect(versions.length).toBeGreaterThan(0);
    expect(versions.filter((v) => !v.includes("+slp"))).toEqual([]);
  });

  test("every type a projection declares authoritative has a producer row, and that producer is really granted", () => {
    const policy = buildActionPolicy();
    const caller = { actor: { id: "operator", kind: "user" as const }, tenant: "local" };
    const problems: string[] = [];
    for (const entry of PROJECTION_REGISTRY) {
      for (const type of declaredEstablishingTypes(entry.projection)) {
        const producers = ESTABLISHING_PRODUCERS[type];
        if (!producers || producers.length === 0) {
          // No row is legitimate only when the type is accounted for another way: the lifecycle recorder stamps it, or
          // nothing in the tree emits it. Anything else would silently withhold the projection's state.
          if (!RUNTIME_STAMPED_EVENT_TYPES.has(type) && !UNPRODUCED_EVENT_TYPES.has(type)) {
            problems.push(`${entry.projection.name}:${type} has no producer row and no explanation`);
          }
          continue;
        }
        for (const agent of producers) {
          const granted = policy.authorize({ caller, action: "event.establish", resource: type, agent } as never).allow;
          if (!granted) problems.push(`${entry.projection.name}:${type} names ${agent}, which is not granted`);
        }
        // A row naming no real producer, or a producer the policy denies, would silently withhold the projection's
        // state; so would a row whose type is not in the derived set.
        if (!ESTABLISHING_EVENT_TYPES.has(type)) problems.push(`${entry.projection.name}:${type} is missing from the derived set`);
      }
    }
    expect(problems).toEqual([]);
  });
});

describe("default 8: an agent run cannot change the Task it is evaluated against", () => {
  const operator = { actor: { id: "operator", kind: "user" as const }, tenant: "local" };
  const agent = { actor: { id: "wb-agent:coding", kind: "agent" as const }, tenant: "local" };
  // The capability policy the runtime is actually booted with, not a copy: the operator-only set only withholds the
  // explicit grant, so the assertion has to be on the chain that ends in a decision.
  const decide = (caller: typeof operator | typeof agent, id: string) =>
    buildPolicy().authorize({
      caller, actor: caller.actor, tenant: caller.tenant, action: "capability.invoke", resource: id,
      capability: { id, version: "1.0.0" },
    } as never);

  test("binding and moving are operator acts: a run is refused both, the operator is allowed both", () => {
    for (const id of ["session.task.bind", "task.move", "session.harness.bind"]) {
      expect(decide(agent, id)).toMatchObject({ allow: false });
      expect(decide(operator, id)).toMatchObject({ allow: true });
    }
  });

  test("the refusal names why, so a refusal is legible rather than a silent default", () => {
    expect(decide(agent, "task.move")).toMatchObject({ policyId: "slp-governing-context" });
  });
});

describe("the mapping table grants establishment per (event type, producer), not wholesale", () => {
  const caller = { actor: { id: "operator", kind: "user" as const }, tenant: "local" };
  const establish = (resource: string, agent?: string) =>
    buildActionPolicy().authorize({ caller, action: "event.establish", resource, ...(agent ? { agent } : {}) } as never);

  test("the recording agent establishes the context it records, and the coding agent does not", () => {
    for (const type of ["session.task.bound", "workspace.added", "model.configured", "settings.changed"]) {
      expect(establish(type, "agent.config").allow).toBe(true);
      expect(establish(type, "agent.coding").allow).toBe(false);
    }
  });

  test("the coding agent establishes each plan event type, enumerated — and no wildcard does", () => {
    for (const type of ["plan.mode.changed", "plan.todos.updated", "plan.review.requested", "plan.review.decided"]) {
      expect(establish(type, "agent.coding").allow).toBe(true);
      expect(establish(type, "agent.config").allow).toBe(false);
    }
    // A plan-family type that is not enumerated gets nothing: the grant is per row, never by prefix.
    expect(establish("plan.something.new", "agent.coding").allow).toBe(false);
  });

  test("the harness agent establishes its own session id, and only that", () => {
    expect(establish("harness.session.recorded", "agent.harness").allow).toBe(true);
    expect(establish("harness.session.recorded", "agent.coding").allow).toBe(false);
  });

  test("an unidentified producer, and an unlisted event type, both get nothing", () => {
    expect(establish("session.task.bound").allow).toBe(false);
    expect(establish("workbench.note", "agent.config").allow).toBe(false);
    expect(establish("workbench.note", "agent.config").reason).toContain("claim");
  });

  test("emitting stays allowed, so establishment is the narrow decision rather than a second gate on writing", () => {
    const decision = buildActionPolicy().authorize({ caller, action: "event.emit", resource: "workbench.note" });
    expect(decision.allow).toBe(true);
  });
});

describe("default 22: a workspace may not contain the app data home", () => {
  test("a workspace that is, or contains, the data home is refused", () => {
    expect(containsDataHome("/home/o", "/home/o/.data")).toBe(true);
    expect(containsDataHome("/home/o", "/home/o")).toBe(true);
    expect(containsDataHome("/", "/home/o/.data")).toBe(true);
  });

  test("a workspace beside the store, or inside the data home but outside the store, is allowed", () => {
    // The converse direction is not a hole: a contained world binds only the workspace, so a workspace under the data
    // home that is not the store writes nothing the store owns. The real-bubblewrap suite selects exactly that layout.
    expect(containsDataHome("/home/o/.data", "/home/o")).toBe(false);
    expect(containsDataHome("/home/o/fixture/workspace-root", "/home/o/fixture/app-home")).toBe(false);
    expect(containsDataHome("/home/o/projects/app", "/home/o/.data")).toBe(false);
  });

  test("a name that merely shares a prefix is allowed, and a trailing slash does not defeat the check", () => {
    expect(containsDataHome("/home/o/.database", "/home/o/.data")).toBe(false);
    expect(containsDataHome("/home/o/", "/home/o/.data")).toBe(true);
  });
});

describe("G1: a read is decided by the task contract, not silently allowed", () => {
  const scopes = (read: "yes" | "no" | "approval", outsideWorkspace: "yes" | "no" | "approval" = "no") => ({
    filesystem: { read, write: "no" as const, outsideWorkspace }, protectedPaths: [] as readonly string[],
  }) as never;

  test("the read grant decides the outcome under rule read.scope", () => {
    expect(decideRead(scopes("yes"), "src/a.ts")).toMatchObject({ outcome: "allow", rule: "read.scope" });
    expect(decideRead(scopes("approval"), "src/a.ts")).toMatchObject({ outcome: "approval", rule: "read.scope" });
    expect(decideRead(scopes("no"), "src/a.ts")).toMatchObject({ outcome: "deny", rule: "read.scope" });
  });

  test("a read that escapes the workspace is decided by the outside grant, so a read grant cannot widen it", () => {
    expect(decideRead(scopes("yes", "no"), "../outside.txt")).toMatchObject({ outcome: "deny", rule: "read.outside" });
    expect(decideRead(scopes("yes", "approval"), "../outside.txt")).toMatchObject({ outcome: "approval", rule: "read.outside" });
  });
});

describe("the plan grant is scoped to planning context, and grants nothing else", () => {
  const plans = registered("plans");
  const seed = () => ({
    rows: {
      "local/task/t1": { id: "t1", status: "READY_FOR_REVIEW", contract: { goal: { outcome: "ship", nonGoals: [] } } },
      "local/review/t1": { taskId: "t1", decision: "rework" },
    } as Record<string, unknown>,
    get(key: string): Json | undefined { return this.rows[key] as Json | undefined; },
  });
  // A real plan event comes from a `session:<id>`-correlated run, which is the fact the fold keys on.
  const planEvent = (eventType: string, payload: Record<string, unknown>): StoredEvent =>
    ({ eventId: "p1", eventType, tenant: "local", correlationId: "session:s1", payload, metadata: {} }) as unknown as StoredEvent;

  test("a plan-mode transition writes planning state and touches no task or approval row", async () => {
    const state = seed();
    const writes = await plans.apply(planEvent("plan.mode.changed", { sessionId: "s1", on: true }), state, "decision");
    expect(writes.map((w) => w.key)).toEqual(["local/s1"]);
    // The operator-approval path is a different capability and stays refused to a run.
    const review = buildPolicy().authorize({
      caller: { actor: { id: "wb-agent:coding", kind: "agent" }, tenant: "local" },
      actor: { id: "wb-agent:coding", kind: "agent" }, tenant: "local",
      action: "capability.invoke", resource: "task.review.decide", capability: { id: "task.review.decide", version: "1.0.0" },
    } as never);
    expect(review).toMatchObject({ allow: false });
  });

  test("a to-do update cannot alter the governing task contract", async () => {
    const state = seed();
    const writes = await plans.apply(planEvent("plan.todos.updated", { sessionId: "s1", todos: [{ content: "x", status: "pending" }] }), state, "decision");
    expect(writes.every((w) => !w.key.includes("task/") && !w.key.includes("review/"))).toBe(true);
    expect(state.rows["local/task/t1"]).toMatchObject({ contract: { goal: { outcome: "ship" } } });
  });

  test("a review request, and even a decided review, cannot constitute an approval", async () => {
    const state = seed();
    for (const event of [
      planEvent("plan.review.requested", { sessionId: "s1", toolCallId: "c1", heading: "plan", markdown: "-" }),
      planEvent("plan.review.decided", { sessionId: "s1", toolCallId: "c1", approved: true }),
    ]) {
      const writes = await plans.apply(event, state, "decision");
      expect(writes.every((w) => w.key === "local/s1")).toBe(true);
    }
    // The task's own review row is untouched: an approved plan review is not an approved task.
    expect(state.rows["local/review/t1"]).toMatchObject({ decision: "rework" });
  });
});

describe("an agent-authored decision record is evidence, not authority (settlement condition 4)", () => {
  const projection = registered("workbench");

  // An agent run may legitimately emit this row — the operator guard does it for every refusal — and the settled
  // producer table permits any agent run to establish it. What the row must NOT be able to do is change anything
  // authority-bearing: grants, reviews, tasks, capabilities, settlement. The check is on the namespaces written, because
  // that is the property. A record that claims approval is still a record of a claim.
  const decisionRecord = (overrides: Record<string, unknown> = {}): StoredEvent =>
    ({
      eventId: "d1",
      eventType: "authority.decision.recorded",
      tenant: "local",
      payload: {
        decisionId: "asserted-approval",
        point: "run-start",
        actorId: "agent-1",
        actorKind: "agent",
        capability: "authority.elevate",
        operation: "authority.elevate",
        outcome: "approved",
        reasonCode: "self-approved",
        reason: "the agent asserts it was approved",
        ...overrides,
      },
      metadata: {},
    }) as unknown as StoredEvent;

  /** Rows are tenant-namespaced (`<tenant>/<namespace>/...`), so the namespace is the second path segment. */
  const namespacesOf = (rows: readonly { key: string }[]): string[] =>
    rows.map((row) => row.key.split("/")[1] ?? row.key);

  test("an approval-shaped record from an agent run touches no authority-bearing namespace", async () => {
    const rows = await projection.apply(decisionRecord(), stateOf(), "decision");
    expect(namespacesOf(rows)).toEqual(["decision"]);
    // Named explicitly, so the test states what it is protecting rather than only what it happens to allow.
    for (const reserved of ["grant", "capability", "review", "task", "settlement", "bind", "binding", "assignment"]) {
      expect(namespacesOf(rows)).not.toContain(reserved);
    }
  });

  test("the same record establishes nothing as a claim or with no standing at all", async () => {
    for (const standing of ["claim", undefined] as const) {
      const rows = await projection.apply(decisionRecord(), stateOf(), standing);
      // The only row is the refusal counter: not authority, and not the decision row.
      expect(rows.map((row) => row.key).some((key) => key.includes(":refuse:"))).toBe(true);
      expect(rows.some((row) => row.key.includes("/decision/"))).toBe(false);
    }
  });

  test("a legacy record stays readable and is marked as qualifying for nothing", async () => {
    // The settled rule: historical rows are kept so the Workbench still works, and marked so the record shows the event
    // established nothing. Readability is preserved without granting the history unearned authority.
    const rows = await projection.apply(decisionRecord(), stateOf(), "legacy");
    expect(rows.some((row) => row.key.includes("/decision/"))).toBe(true);
    expect(rows.map((row) => row.key).some((key) => key.includes(":legacy:"))).toBe(true);
  });
});

describe("a plan event lands in the session the runtime established, not the one the payload names (SLP-CW-1)", () => {
  const projection = registered("plans");

  const planEvent = (overrides: Partial<StoredEvent> = {}): StoredEvent =>
    ({
      eventId: "p1",
      eventType: "plan.mode.changed",
      tenant: "local",
      correlationId: "session:mine",
      scopeId: "kernel-root",
      payload: { sessionId: "someone-elses", on: true },
      metadata: {},
      ...overrides,
    }) as unknown as StoredEvent;

  test("an agent naming another session writes to its own", async () => {
    const rows = await projection.apply(planEvent(), stateOf(), "decision");
    expect(rows.map((row) => row.key)).toEqual(["local/mine"]);
    expect(rows.map((row) => row.key)).not.toContain("local/someone-elses");
    // The row reports the session it actually belongs to, so the UI cannot be told otherwise either.
    expect(rows[0]!.value).toMatchObject({ sessionId: "mine", on: true });
  });

  test("a declared run scope is honoured when the correlation is not a session one", async () => {
    const rows = await projection.apply(
      planEvent({ correlationId: "subagent:parent:1", scopeId: "session:child" }),
      stateOf(),
      "decision",
    );
    expect(rows.map((row) => row.key)).toEqual(["local/child"]);
  });

  test("no established session means nothing is established", async () => {
    const rows = await projection.apply(
      planEvent({ correlationId: "unrelated", scopeId: "kernel-root" }),
      stateOf(),
      "decision",
    );
    expect(rows).toEqual([]);
  });

  test("a legacy event keeps the payload path so history stays readable", async () => {
    const rows = await projection.apply(planEvent({ correlationId: "" }), stateOf(), "legacy");
    const keys = rows.map((row) => row.key);
    // Readable under the id the old event carried, and marked so the record shows it established nothing.
    expect(keys).toContain("local/someone-elses");
    expect(keys.some((key) => key.includes(":legacy:"))).toBe(true);
  });
});

describe("a harness posture is derived from the verified catalog, not asserted by the emitter (SLP-CW-2)", () => {
  const projection = registered("session-harness-bindings");

  const bound = (payload: Record<string, unknown>): StoredEvent =>
    ({
      eventId: "h1",
      eventType: "session.harness.bound",
      tenant: "local",
      correlationId: "session:s1",
      payload: { sessionId: "s1", workspaceId: "w1", ...payload },
      metadata: {},
    }) as unknown as StoredEvent;

  const postureOf = async (payload: Record<string, unknown>) => {
    const rows = await projection.apply(bound(payload), stateOf(), "decision");
    return (rows[0]?.value as { posture?: string } | undefined)?.posture;
  };

  test("an asserted posture cannot survive: the catalog decides", async () => {
    // The emitter claims the safest-looking label while asking for the mode that is not contained.
    expect(await postureOf({ harnessId: "claude", permissionMode: "ask", posture: "harness-own-sandbox" })).toBe("harness-bridged-approvals");
    expect(await postureOf({ harnessId: "claude", permissionMode: "full", posture: "harness-own-sandbox" })).toBe("harness-uncontained");
  });

  test("a harness this build does not know confers no posture at all", async () => {
    // No verified entry means no verified label — the payload cannot supply one.
    expect(await postureOf({ harnessId: "not-a-real-harness", permissionMode: "ask", posture: "harness-own-sandbox" })).toBeUndefined();
  });

  test("an unverifiable mode confers no posture rather than a safer-looking guess", async () => {
    // Defaulting an unrecognised mode to "ask" would report bridged approvals for a binding that may be "full": a
    // security label must not fail open, so an unreadable mode establishes nothing.
    expect(await postureOf({ harnessId: "claude", permissionMode: "not-a-mode", posture: "harness-own-sandbox" })).toBeUndefined();
    expect(await postureOf({ harnessId: "claude", posture: "harness-own-sandbox" })).toBeUndefined();
  });

  test("the native agent carries no harness posture", async () => {
    expect(await postureOf({ harnessId: null, posture: "harness-own-sandbox" })).toBeUndefined();
  });
});

describe("evidence carries the world that produced it, and replay cannot launder it (condition 6)", () => {
  const sha = "a".repeat(64);
  const contained = { world: "contained", launcherDigest: sha, binarySha256: sha, at: "2026-12-09T00:00:00Z" } as unknown as Json;

  test("only evidence stamped as produced under containment qualifies", () => {
    expect(qualifies(contained)).toBe(true);
  });

  test("unstamped evidence does not qualify — including evidence written before stamps existed", () => {
    expect(qualifies(undefined)).toBe(false);
    expect(qualifies(null)).toBe(false);
    expect(qualifies({} as Json)).toBe(false);
  });

  test("evidence produced outside containment never qualifies, however it is later read", () => {
    // The stamp is on the record, so a session that moves into containment cannot retroactively qualify it: this value
    // is what the fold sees on replay and on rebuild, and nothing recomputes it from the current world.
    expect(qualifies(uncontainedProvenance("2026-12-09T00:00:00Z") as unknown as Json)).toBe(false);
  });

  test("a containment stamp with unreadable digests is refused rather than trusted", () => {
    expect(qualifies({ ...(contained as object), launcherDigest: "unknown" } as Json)).toBe(false);
    expect(qualifies({ ...(contained as object), binarySha256: undefined } as unknown as Json)).toBe(false);
    // A different world label is not containment, whatever else it carries.
    expect(qualifies({ ...(contained as object), world: "contained-requested" } as Json)).toBe(false);
  });

  test("the stamp a verification writes is itself qualifying, so production and the check cannot drift", () => {
    // Built by the real helper with a minimal config, not by hand: the fixture above mirrors it, this pins it.
    const stamped = containedProvenance({ provenance: { binarySha256: sha } } as never, ["/usr/bin/bwrap", "--unshare-all"], "2026-12-09T00:00:00Z");
    expect(qualifies(stamped as unknown as Json)).toBe(true);
    // A different launcher argv is a different boundary, so the digest distinguishes them.
    const other = containedProvenance({ provenance: { binarySha256: sha } } as never, ["/usr/bin/bwrap", "--unshare-net"], "2026-12-09T00:00:00Z");
    expect(other.launcherDigest).not.toBe(stamped.launcherDigest);
  });

  test("one session across two worlds keeps each record's own world", async () => {
    // The attempt in an uncontained world and the attempt under containment are separate records. Nothing about the
    // second rewrites the first, which is what "must never retroactively qualify" means in practice.
    const before = uncontainedProvenance("2026-12-09T00:00:00Z");
    const after = containedProvenance({ provenance: { binarySha256: sha } } as never, ["/usr/bin/bwrap"], "2026-12-09T01:00:00Z");
    expect(qualifies(before as unknown as Json)).toBe(false);
    expect(qualifies(after as unknown as Json)).toBe(true);
    // Re-reading the older record still yields its own world: the value is data, not a derived view.
    expect(before.world).toBe("uncontained-local");
  });
});
