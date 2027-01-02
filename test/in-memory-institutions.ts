// The institutions and standing-work services over a store in memory, with a clock the test sets. No server, database or binary.
import type { HandlerContext } from "@godspeedai/cognate-kernel-api";
import type { ExpertTestApp } from "./expert-helpers.ts";
import { StandingWork } from "../src/institutions/mandates.ts";
import { InstitutionsService } from "../src/institutions/service.ts";

export const DAY = 86_400_000;
export const BASE_TIME = Date.parse("2026-12-27T12:00:00.000Z");
const person = (id = "operator"): HandlerContext => ({ tenant: "local", actor: { id, kind: "user" } }) as unknown as HandlerContext;

export function makeInMemoryInstitutions(initialNow = BASE_TIME) {
  let now = initialNow;
  const threads = new Map<string, { state: Record<string, unknown>; version: number }>();
  const store = {
    readSharedState: async (_caller: unknown, { threadId }: { threadId: string }) => {
      const hit = threads.get(threadId);
      return hit ? { state: structuredClone(hit.state), version: hit.version } : { state: {}, version: 0 };
    },
    updateSharedState: async (_caller: unknown, { threadId, expectedVersion, update }: { threadId: string; expectedVersion: number; update: { snapshot: Record<string, unknown> } }) => {
      const current = threads.get(threadId)?.version ?? 0;
      if (current !== expectedVersion) throw new Error(`version conflict on ${threadId}: ${current} !== ${expectedVersion}`);
      const next = current + 1;
      threads.set(threadId, { state: structuredClone(update.snapshot), version: next });
      return { version: next };
    },
    readProjection: async (_caller: unknown, { name }: { name: string }) => {
      if (name === "workspaces") return { rows: [{ key: "record/ws-1", value: { id: "ws-1", path: "/mem/ws-1" } }, { key: "record/ws-2", value: { id: "ws-2", path: "/mem/ws-2" } }, { key: "current", value: "ws-1" }] };
      return { rows: [] };
    },
  };
  const experts = {
    service: store,
    caller: (tenant: string) => ({ tenant, actor: { id: "system", kind: "system" } }),
    state: async () => ({ assignments: {}, teams: {}, experts: {} }),
    command: async () => ({}),
  };
  const institutions = new InstitutionsService(experts as never);
  institutions.standing = new StandingWork(institutions, () => now, async () => "a".repeat(40));
  const cmd = <T = Record<string, any>>(capability: string, input: Record<string, unknown>, id = "operator") =>
    institutions.command(capability, input, person(id)) as Promise<T>;
  return {
    institutions,
    store,
    /** All that is on record, for a test to count. */
    threads,
    get standing() { return institutions.standing; },
    get now() { return now; },
    set now(v: number) { now = v; },
    cmd,
    turn: () => institutions.standing.evaluate("local"),
  };
}

/** The same services in the shape the standing helpers drive an app through. */
export function inMemoryApp(): ExpertTestApp & { readonly memory: ReturnType<typeof makeInMemoryInstitutions> } {
  const h = makeInMemoryInstitutions(Date.now());
  return { memory: h, workspaceId: "ws-1", client: { invoke: (capability: string, input: Record<string, unknown>) => h.cmd(capability, input) }, app: { runtime: { service: h.store } } } as unknown as ReturnType<typeof inMemoryApp>;
}
