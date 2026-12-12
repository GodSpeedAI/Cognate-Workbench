/**
 * SEA-Forge#153 at the phone UI: a named `invalid_cursor` terminal on the SSE stream must stop
 * the phone's own reconnect loop — the EventSource is closed and the failure is shown, instead
 * of the browser silently retrying a cursor the server can never satisfy.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react/pure";
import { MobileApp } from "../src/ui/mobile/MobileApp.tsx";
import { registerDom, releaseDom } from "./dom-env.ts";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly listeners = new Map<string, ((event: unknown) => void)[]>();
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  closeCalls = 0;

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatch(type: string, data?: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn({ data });
  }

  close(): void {
    this.closeCalls += 1;
    this.closed = true;
  }
}

const originalFetch = globalThis.fetch;
const originalEventSource = globalThis.EventSource;

beforeAll(() => {
  registerDom();
  globalThis.EventSource = FakeEventSource as never;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/m/api/snapshot")) {
      return Response.json({ device: { label: "Phone" }, sessions: [], decisions: [], generation: 1 });
    }
    if (url.endsWith("/m/api/device")) {
      return Response.json({ label: "Phone", pairedAt: "2026-01-01T00:00:00.000Z", lastSeenAt: null });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }) as never;
});

afterEach(async () => {
  await act(async () => {
    cleanup();
    await Promise.resolve();
  });
  FakeEventSource.instances = [];
});

afterAll(async () => {
  await act(async () => {
    cleanup();
    await Promise.resolve();
  });
  globalThis.fetch = originalFetch;
  globalThis.EventSource = originalEventSource;
  await releaseDom();
});

describe("phone SSE terminal handling (#153)", () => {
  test("an invalid_cursor event closes the EventSource (no reconnect loop) and is shown to the operator", async () => {
    render(<MobileApp />);
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    const source = FakeEventSource.instances[0]!;

    await act(async () => {
      source.dispatch("invalid_cursor", JSON.stringify({ error: "invalid_cursor", message: "invalid_cursor: cursor 999999 beyond head 3" }));
    });

    expect(source.closed).toBe(true);
    expect(source.closeCalls).toBeGreaterThanOrEqual(1);
    // Terminal status lives in its own banner, separate from command notices: a later
    // "Turn sent." notice must never overwrite the reload instruction.
    await waitFor(() => expect(document.querySelector(".m-banner[role='alert']")?.textContent ?? "").toContain("Live updates stopped (invalid_cursor)"));
    expect(document.querySelector(".m-notice")?.textContent ?? "").not.toContain("Live updates stopped");
    // The terminal stopped the stream: no replacement EventSource was opened by the phone layer.
    expect(FakeEventSource.instances.length).toBe(1);
  });
});
