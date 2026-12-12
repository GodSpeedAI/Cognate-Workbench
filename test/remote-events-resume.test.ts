/**
 * SEA-Forge#153 AC(c)(d)(h)(i) at the phone SSE boundary: resume from a persisted cursor with
 * no duplicate and no gap, simulated DERP drops (the fake stream is cut/aborted — real network
 * impairment is NOT_RUN) and daemon restarts over the same workbench.sqlite home, and a corrupt
 * or expired cursor surfacing the named `invalid_cursor` terminal instead of a silent jump to
 * the head (the pre-#153 coerce-to-0 at mobile.ts is gone).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceError, invalidCursorError, type Caller } from "@godspeedai/cognate-runtime-api";
import { MobileRemote, REMOTE_COOKIE, REMOTE_SESSION_TTL_MS } from "../src/remote/mobile.ts";
import { mutateRemoteState, type RemoteDevice } from "../src/remote/state.ts";
import { ensureIdentity, issueSession } from "../src/auth/identity.ts";
import { checkpointKeyFor, openCheckpointStore, CHECKPOINT_TTL_MS, type CheckpointStore } from "../src/remote/checkpoints.ts";
import { sqlitePathFor } from "../src/store.ts";

const SYSTEM = { tenant: "local", actor: { id: "system", kind: "system" } } as const;
const OPERATOR_CALLER = { tenant: "local", actor: { id: "operator-153", kind: "user" } } as unknown as Caller;

/** A fake event log mirroring the 0.24 `service.events` contract: gap-free positions, a terminal
 *  `invalid_cursor` at open for unsatisfiable cursors, and an abort/cut seam for DERP drops. */
class FakeEvents {
  head = 0;
  readonly requestIds: string[] = [];
  startRuns = 0;
  private waiters = new Set<() => void>();
  private cutArmed = false;

  commit(count = 1): void {
    this.head += count;
    for (const wake of [...this.waiters]) wake();
  }

  /** Simulate a DERP/path drop: every live follow throws once and the stream ends. */
  cut(): void {
    this.cutArmed = true;
    for (const wake of [...this.waiters]) wake();
  }

  private wait(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        this.waiters.delete(wake);
        signal?.removeEventListener("abort", wake);
        resolve();
      };
      this.waiters.add(wake);
      signal?.addEventListener("abort", wake, { once: true });
      if (signal?.aborted) wake();
    });
  }

  async *events(_caller: unknown, opts: { afterPosition?: number; follow?: boolean; signal?: AbortSignal; requestId?: string }) {
    this.requestIds.push(opts.requestId ?? "");
    const after = opts.afterPosition ?? 0;
    if (!Number.isSafeInteger(after) || after < 0 || after > this.head) {
      throw invalidCursorError(`afterPosition ${after} is unsatisfiable (head ${this.head})`);
    }
    let cursor = after;
    for (;;) {
      while (cursor < this.head) {
        cursor += 1;
        yield { position: cursor, eventType: "test.event", payload: {} };
      }
      if (!opts.follow || opts.signal?.aborted) return;
      await this.wait(opts.signal);
      if (this.cutArmed) {
        this.cutArmed = false;
        throw new Error("derp cut: connection dropped");
      }
      if (opts.signal?.aborted) return;
    }
  }
}

function fakeService(events: FakeEvents) {
  const threads = new Map<string, { state: unknown; version: number }>();
  return {
    readSharedState: async (_caller: unknown, { threadId }: { threadId: string }) => threads.get(threadId) ?? { state: {}, version: 0 },
    updateSharedState: async (_caller: unknown, { threadId, update, expectedVersion }: { threadId: string; update: { snapshot: unknown }; expectedVersion: number }) => {
      const current = threads.get(threadId) ?? { state: {}, version: 0 };
      if (current.version !== expectedVersion) throw new ServiceError("failed_precondition", "version moved");
      const next = { state: update.snapshot, version: current.version + 1 };
      threads.set(threadId, next);
      return next;
    },
    events: (caller: unknown, opts: Parameters<FakeEvents["events"]>[1]) => events.events(caller, opts),
    readProjection: async (_caller: unknown, { name }: { name: string }) =>
      name === "sessions"
        ? { rows: [{ key: "local/session-1", value: { id: "session-1", workspaceId: "ws-1", title: "S" } }] }
        : { rows: [] },
    listRuns: async () => [],
    startRun: async () => {
      events.startRuns += 1;
      return { runId: `run-${events.startRuns}` };
    },
  };
}

const homes: string[] = [];
const remotes: MobileRemote[] = [];
const stores: CheckpointStore[] = [];
const pumps: SsePump[] = [];

afterEach(async () => {
  for (const pump of pumps.splice(0)) await pump.close();
  for (const remote of remotes.splice(0)) await remote.close().catch(() => undefined);
  for (const store of stores.splice(0)) store.close();
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function newHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "wb-153-"));
  homes.push(dir);
  return dir;
}

function newStore(dir: string): CheckpointStore {
  const store = openCheckpointStore(sqlitePathFor(dir));
  stores.push(store);
  return store;
}

async function authedRemote(
  service: ReturnType<typeof fakeService>,
  identityId: string,
  opts: { checkpoints?: CheckpointStore; now?: () => number } = {},
): Promise<{ remote: MobileRemote; cookie: string; port: number }> {
  const remote = new MobileRemote(
    { service, system: SYSTEM, operatorIdentityId: identityId, assets: async () => ({ js: "", css: "" }), checkpoints: opts.checkpoints, now: opts.now } as never,
    { port: 0 },
  );
  remotes.push(remote);
  await remote.start();
  const issued = await issueSession(service as never, SYSTEM, { identityId, ttlMs: REMOTE_SESSION_TTL_MS, cause: "test #153" });
  await mutateRemoteState(service as never, SYSTEM, (draft) => {
    const record: RemoteDevice = { id: "device-1", label: "Phone", credentialId: "cred-1", publicKey: "", signCount: 0, generation: remote.pairing.generation, sid: issued.session.sid, pairedAt: new Date().toISOString(), lastSeenAt: null, revokedAt: null };
    draft.devices[record.id] = record;
  });
  const port = (remote as unknown as { port: number }).port;
  return { remote, port, cookie: `${REMOTE_COOKIE}=${issued.token}` };
}

const sseRequest = (port: number, cookie: string, lastEventId?: string) =>
  new Request(`http://localhost:${port}/m/api/events`, {
    headers: { host: `localhost:${port}`, cookie, ...(lastEventId !== undefined ? { "last-event-id": lastEventId } : {}) },
  });

const changedIds = (text: string): number[] => [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));

/** Continuously collects an SSE body so a test can assert ids arriving over time on one stream. */
class SsePump {
  private text = "";
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly finished: Promise<void>;

  constructor(response: Response) {
    pumps.push(this);
    const reader = response.body!.getReader();
    this.reader = reader;
    const decoder = new TextDecoder();
    this.finished = (async () => {
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          this.text += decoder.decode(next.value, { stream: true });
        }
      } catch {
        // Cancelled by the test.
      }
    })();
  }

  content(): string {
    return this.text;
  }

  async waitFor(needle: string, timeoutMs = 5_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (!this.text.includes(needle)) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${JSON.stringify(needle)} in SSE; got: ${this.text}`);
      if (await Promise.race([this.finished.then(() => true), Bun.sleep(10).then(() => false)])) break;
    }
    return this.text;
  }

  async close(): Promise<void> {
    await this.reader.cancel().catch(() => undefined);
    this.reader.releaseLock();
  }
}

describe("#153 mobile SSE resume (#153 AC(c)(i))", () => {
  test("a DERP cut then reconnect with Last-Event-ID resumes exactly once, no dup, no gap", async () => {
    const dir = newHome();
    const events = new FakeEvents();
    const service = fakeService(events);
    const identity = await ensureIdentity(service as never, SYSTEM, { tenant: "local", actorId: "operator-153" });
    const { remote, port, cookie } = await authedRemote(service, identity.id, { checkpoints: newStore(dir) });
    events.commit(3);

    const firstPump = new SsePump(await remote.handle(sseRequest(port, cookie, "0")));
    expect(changedIds(await firstPump.waitFor("id: 3"))).toEqual([1, 2, 3]);

    // DERP drop: the upstream follow is cut and the SSE stream closes.
    events.cut();
    await firstPump.finished;

    events.commit(2); // positions 4,5 land while the phone is away
    const resumed = new SsePump(await remote.handle(sseRequest(port, cookie, "3")));
    expect(changedIds(await resumed.waitFor("id: 5"))).toEqual([4, 5]);
    events.commit(1);
    expect(changedIds(await resumed.waitFor("id: 6"))).toEqual([4, 5, 6]);

    // Every stream open carried a caller-supplied request token (R4 correlation echo).
    expect(events.requestIds.length).toBeGreaterThanOrEqual(2);
    expect(events.requestIds.every((id) => id.length > 0)).toBe(true);
  });

  test("a corrupt Last-Event-ID is the named terminal, never a coerce-to-head replay", async () => {
    const dir = newHome();
    const events = new FakeEvents();
    const service = fakeService(events);
    const identity = await ensureIdentity(service as never, SYSTEM, { tenant: "local", actorId: "operator-153" });
    const { remote, port, cookie } = await authedRemote(service, identity.id, { checkpoints: newStore(dir) });
    events.commit(3);

    for (const bad of ["abc", "-1", "1.5", "999999"]) {
      const pump = new SsePump(await remote.handle(sseRequest(port, cookie, bad)));
      await pump.finished;
      expect(pump.content()).toContain("event: invalid_cursor");
      expect(pump.content()).toContain("invalid_cursor");
      expect(changedIds(pump.content())).toEqual([]);
    }
  });

  test("daemon restart over the same workbench.sqlite resumes from the persisted checkpoint without a header", async () => {
    const dir = newHome();
    const events = new FakeEvents();
    const service = fakeService(events);
    const identity = await ensureIdentity(service as never, SYSTEM, { tenant: "local", actorId: "operator-153" });
    const first = await authedRemote(service, identity.id, { checkpoints: newStore(dir) });
    events.commit(3);
    const pump = new SsePump(await first.remote.handle(sseRequest(first.port, first.cookie, "0")));
    expect(changedIds(await pump.waitFor("id: 3"))).toEqual([1, 2, 3]);
    await first.remote.stop(); // daemon goes away; its checkpoint store instance is abandoned, not closed

    events.commit(2); // 4,5 while the daemon is down
    const second = await authedRemote(service, identity.id, { checkpoints: newStore(dir) });
    const resumed = new SsePump(await second.remote.handle(sseRequest(second.port, second.cookie)));
    expect(changedIds(await resumed.waitFor("id: 5"))).toEqual([4, 5]);
  });

  test("an expired persisted checkpoint surfaces invalid_cursor instead of silently jumping to the head", async () => {
    const dir = newHome();
    const events = new FakeEvents();
    const service = fakeService(events);
    const identity = await ensureIdentity(service as never, SYSTEM, { tenant: "local", actorId: "operator-153" });
    const t0 = 1_700_000_000_000;
    const store = newStore(dir);
    const first = await authedRemote(service, identity.id, { checkpoints: store, now: () => t0 });
    events.commit(2);
    const pump = new SsePump(await first.remote.handle(sseRequest(first.port, first.cookie, "0")));
    expect(changedIds(await pump.waitFor("id: 2"))).toEqual([1, 2]);
    await first.remote.stop();

    // 24h later (injected clock): the checkpoint is expired, so reconnecting must name the
    // terminal failure — and clear the dead checkpoint so a reload can start explicitly fresh.
    const later = t0 + CHECKPOINT_TTL_MS + 1;
    const second = await authedRemote(service, identity.id, { checkpoints: store, now: () => later });
    const terminal = new SsePump(await second.remote.handle(sseRequest(second.port, second.cookie)));
    await terminal.finished;
    expect(terminal.content()).toContain("event: invalid_cursor");
    expect(changedIds(terminal.content())).toEqual([]);
    expect(store.readCheckpoint(checkpointKeyFor(OPERATOR_CALLER), later)).toEqual({ kind: "none" });
  });

  test("the bounded hot buffer serves a reconnect whose cursor it still holds, then live events follow once", async () => {
    const dir = newHome();
    const events = new FakeEvents();
    const service = fakeService(events);
    const identity = await ensureIdentity(service as never, SYSTEM, { tenant: "local", actorId: "operator-153" });
    const { remote, port, cookie } = await authedRemote(service, identity.id, { checkpoints: newStore(dir) });
    events.commit(3);
    const live = new SsePump(await remote.handle(sseRequest(port, cookie, "0")));
    expect(changedIds(await live.waitFor("id: 3"))).toEqual([1, 2, 3]);

    events.commit(2); // 4,5 observed by the live stream and noted in the hot ring
    expect(changedIds(await live.waitFor("id: 5"))).toEqual([1, 2, 3, 4, 5]);

    // A second reconnect from cursor 3 is served 4,5 from the ring, then 6 live via the follow.
    const resumed = new SsePump(await remote.handle(sseRequest(port, cookie, "3")));
    expect(changedIds(await resumed.waitFor("id: 5"))).toEqual([4, 5]);
    events.commit(1);
    expect(changedIds(await resumed.waitFor("id: 6"))).toEqual([4, 5, 6]);
  });

  test("a persisted requestId outcome replays after restart with no second dispatch (#153 AC(b)(h))", async () => {
    const dir = newHome();
    const events = new FakeEvents();
    const service = fakeService(events);
    const identity = await ensureIdentity(service as never, SYSTEM, { tenant: "local", actorId: "operator-153" });
    const command = (port: number, cookie: string) =>
      new Request(`http://localhost:${port}/m/api/sessions/session-1/turns`, {
        method: "POST",
        headers: { host: `localhost:${port}`, cookie, origin: `http://localhost:${port}`, "content-type": "application/json" },
        body: JSON.stringify({ commandId: "cmd-153-0001", text: "hello" }),
      });

    const first = await authedRemote(service, identity.id, { checkpoints: newStore(dir) });
    const reply1 = await first.remote.handle(command(first.port, first.cookie));
    expect(reply1.status).toBe(200);
    expect(await reply1.clone().json()).toMatchObject({ received: true, runId: "run-1" });
    expect(events.startRuns).toBe(1);
    await first.remote.stop();

    const second = await authedRemote(service, identity.id, { checkpoints: newStore(dir) });
    const reply2 = await second.remote.handle(command(second.port, second.cookie));
    expect(reply2.status).toBe(200);
    expect(await reply2.json()).toMatchObject({ received: true, runId: "run-1" });
    expect(events.startRuns).toBe(1);
  });

  test("a valid Last-Event-ID wins over an expired persisted checkpoint (#153 review)", async () => {
    const dir = newHome();
    const events = new FakeEvents();
    const service = fakeService(events);
    const identity = await ensureIdentity(service as never, SYSTEM, { tenant: "local", actorId: "operator-153" });
    const t0 = 1_700_000_000_000;
    const store = newStore(dir);
    const first = await authedRemote(service, identity.id, { checkpoints: store, now: () => t0 });
    events.commit(2);
    const pump = new SsePump(await first.remote.handle(sseRequest(first.port, first.cookie, "0")));
    expect(changedIds(await pump.waitFor("id: 2"))).toEqual([1, 2]);
    await first.remote.stop();

    // Past the TTL the stored checkpoint is expired, but the client presents a valid
    // header cursor: the header wins and the stream resumes instead of terminating.
    const later = t0 + CHECKPOINT_TTL_MS + 1;
    const second = await authedRemote(service, identity.id, { checkpoints: store, now: () => later });
    const resumed = new SsePump(await second.remote.handle(sseRequest(second.port, second.cookie, "1")));
    expect(changedIds(await resumed.waitFor("id: 2"))).toEqual([2]);
    expect(resumed.content()).not.toContain("invalid_cursor");
  });

  test("a persisted outcome replays after re-pairing under a new device id (#153 review)", async () => {
    const dir = newHome();
    const events = new FakeEvents();
    const service = fakeService(events);
    const identity = await ensureIdentity(service as never, SYSTEM, { tenant: "local", actorId: "operator-153" });
    const command = (port: number, cookie: string) =>
      new Request(`http://localhost:${port}/m/api/sessions/session-1/turns`, {
        method: "POST",
        headers: { host: `localhost:${port}`, cookie, origin: `http://localhost:${port}`, "content-type": "application/json" },
        body: JSON.stringify({ commandId: "cmd-153-0001", text: "hello" }),
      });

    const first = await authedRemote(service, identity.id, { checkpoints: newStore(dir) });
    const reply1 = await first.remote.handle(command(first.port, first.cookie));
    expect(reply1.status).toBe(200);
    expect(events.startRuns).toBe(1);
    await first.remote.stop();

    // Restart re-pairs the phone: same operator session, NEW device id (device-2).
    const second = await authedRemote(service, identity.id, { checkpoints: newStore(dir) });
    await mutateRemoteState(service as never, SYSTEM, (draft) => {
      const record = draft.devices["device-1"]!;
      delete draft.devices["device-1"];
      draft.devices["device-2"] = { ...record, id: "device-2" };
    });
    const reply2 = await second.remote.handle(command(second.port, second.cookie));
    expect(reply2.status).toBe(200);
    expect(await reply2.json()).toMatchObject({ received: true, runId: "run-1" });
    expect(events.startRuns).toBe(1);
  });
});
