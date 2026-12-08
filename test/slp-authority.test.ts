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
  buildActionPolicy,
  buildPolicy,
  ESTABLISHING_EVENT_TYPES,
  NON_AUTHORITATIVE_PROJECTIONS,
  PENDING_AUTHORITY,
  PROJECTION_REGISTRY,
} from "../src/server.ts";
import { declaredEstablishingTypes, isAuthorityCritical } from "../src/workbench/establishment.ts";
import { containsDataHome } from "../src/capabilities/workspaceSelect.ts";
import { decideRead } from "../src/workbench/authority.ts";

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

  test("a legacy event keeps its row so the app keeps working, and is marked as qualifying for nothing", async () => {
    const writes = await projection.apply(bindingEvent(), stateOf(), "legacy" as never);
    expect(writes.find((w) => w.key === "local/s1")?.value).toEqual({
      sessionId: "s1", workspaceId: "w1", taskId: "t1",
    });
    const mark = writes.find((w) => w.key === "provenance:legacy:local:session.task.bound");
    expect((mark?.value as { count: number }).count).toBe(1);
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

  test("every wrapped projection reports a rule version, so a checkpoint built under the old rule rebuilds", async () => {
    // The runner compares versions by string equality; a wrapper that left the version alone would silently keep stale
    // rows that a rebuild would not reproduce.
    const versions = PROJECTION_REGISTRY.map((e) => e.projection).filter((p) => isAuthorityCritical(p)).map((p) => p.version);
    expect(versions.length).toBeGreaterThan(0);
    expect(versions.filter((v) => !v.includes("+slp"))).toEqual([]);
  });

  test("every type a projection declares authoritative is one the policy actually grants, or it would be refused", () => {
    const policy = buildActionPolicy();
    const caller = { actor: { id: "operator", kind: "user" as const }, tenant: "local" };
    const ungranted: string[] = [];
    for (const entry of PROJECTION_REGISTRY) {
      for (const type of declaredEstablishingTypes(entry.projection)) {
        const granted = ESTABLISHING_EVENT_TYPES.has(type)
          && policy.authorize({ caller, action: "event.establish", resource: type }).allow;
        if (!granted) ungranted.push(`${entry.projection.name}:${type}`);
      }
    }
    expect(ungranted).toEqual([]);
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

describe("the action policy grants establishment per event type, not wholesale", () => {


  const caller = { actor: { id: "operator", kind: "user" as const }, tenant: "local" };

  test("the event type a projection depends on may establish", async () => {
    expect(ESTABLISHING_EVENT_TYPES.has("session.task.bound")).toBe(true);
    const decision = buildActionPolicy().authorize({ caller, action: "event.establish", resource: "session.task.bound" });
    expect(decision.allow).toBe(true);
  });

  test("another event type is recorded as a claim, not refused outright, so the app keeps working", async () => {
    const decision = buildActionPolicy().authorize({ caller, action: "event.establish", resource: "workbench.note" });
    expect(decision.allow).toBe(false);
    expect(decision.reason).toContain("claim");
  });

  test("emitting stays allowed, so establishment is the narrow decision rather than a second gate on writing", async () => {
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
