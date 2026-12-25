// J-BROWSER-session: the shared browser service. One managed browser per session (one
// agent-browser session), one controller at a time, one live-viewport proxy per session.
//
// Ephemeral/ephemeral/ephemeral: the browser process, the frames and the daemon live here and
// die with the process; the durable truth is `workbench.browser.*` events (metadata, control
// handoffs, closes) folded into the workbench projection. After a restart, stale rows render
// as sessions of an earlier run and cannot be reattached to.
//
// The stream proxy exists because the panel must never touch the daemon's own websocket: the
// daemon binds an unauthenticated localhost port, and the Workbench's CSP (correctly) allows
// same-origin connections only. The backend is the authenticated broker — and the place where
// control ownership is enforced, so a human cannot type into a page the agent is driving.
import { randomUUID } from "node:crypto";
import type { BrowserProvider, PageState, ViewportSpec } from "./provider.ts";
import { BrowserProviderError } from "./provider.ts";
import { INSPECT_DISABLE_EXPRESSION, INSPECT_ENABLE_EXPRESSION, INSPECT_PARAGRAPH_EXPRESSION, INSPECT_TAKE_EXPRESSION, inspectStepsExpression, inspectVerifyExpression, type InspectStep } from "./inspectScript.ts";
import { CAPTURE_FRESH_MS, CaptureRefusedError, type CaptureRefusal, paragraphRefusal, type ParagraphObservation } from "./capture.ts";

export type Controller = "human" | "agent";

export interface BrowserOwner {
  readonly tenant: string;
  readonly actorId: string;
}

export interface BrowserSessionView {
  readonly sessionId: string;
  readonly providerId: string;
  readonly url: string | undefined;
  readonly title: string | undefined;
  readonly controller: Controller;
  readonly status: "running" | "closed";
  readonly workspaceId?: string;
  readonly createdAt: number;
  readonly attachedClients: number;
  /** Whether a click selects now. The panel shows this, and keeps no answer of its own. */
  readonly inspecting: boolean;
}

interface StreamSocket {
  sendText(payload: string): void;
  sendBinary(data: Uint8Array): void;
  close(code: number, reason: string): void;
}

interface BrowserSession {
  readonly id: string;
  readonly name: string;
  readonly provider: BrowserProvider;
  readonly owner: BrowserOwner;
  controller: Controller;
  status: "running" | "closed";
  page?: PageState;
  workspaceId?: string;
  readonly createdAt: number;
  readonly clients: Set<StreamSocket>;
  stream?: { port: number; ws: WebSocket };
  /** Frames flow only when someone is attached (the daemon also caps per-client). */
  readonly createdAtName: string;
  /** J-BROWSER-inspect: monotonic count of observed navigations — the staleness token a
   *  capture carries so later navigation marks the annotation stale. */
  navigations: number;
  /** Inspect mode is a human act: only on while the human holds control and asked for it. */
  inspecting: boolean;
  /** The paragraph this server read at the latest selection. One at a time; gone when the server stops. */
  observation?: ParagraphObservation;
}

const MAX_SESSIONS = 8;

export interface BrowserServiceOptions {
  readonly provider: BrowserProvider;
  /** Session names are prefixed so closeAll (and a human's own agent-browser use) never collide. */
  readonly sessionPrefix?: string;
  readonly now?: () => number;
}

export class BrowserAccessError extends Error {
  override readonly name = "BrowserAccessError";
}

export class BrowserUnknownError extends Error {
  override readonly name = "BrowserUnknownError";
  constructor(sessionId: string) {
    super(`browser: session ${sessionId} is not live on this server (it may have been closed, or belonged to an earlier run)`);
  }
}

export class BrowserService {
  private readonly sessions = new Map<string, BrowserSession>();
  private readonly provider: BrowserProvider;
  private readonly prefix: string;
  private readonly now: () => number;

  constructor(options: BrowserServiceOptions) {
    this.provider = options.provider;
    this.prefix = options.sessionPrefix ?? "cognate-wb-";
    this.now = options.now ?? Date.now;
  }

  private require(sessionId: string): BrowserSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new BrowserUnknownError(sessionId);
    return session;
  }

  view(session: BrowserSession): BrowserSessionView {
    return {
      sessionId: session.id,
      providerId: session.provider.id,
      url: session.page?.url,
      title: session.page?.title,
      controller: session.controller,
      status: session.status,
      ...(session.workspaceId ? { workspaceId: session.workspaceId } : {}),
      createdAt: session.createdAt,
      attachedClients: session.clients.size,
      inspecting: session.inspecting,
    };
  }

  list(owner: BrowserOwner): readonly BrowserSessionView[] {
    return [...this.sessions.values()]
      .filter((session) => session.owner.tenant === owner.tenant && session.owner.actorId === owner.actorId)
      .map((session) => this.view(session));
  }

  async open(input: {
    owner: BrowserOwner;
    url?: string;
    viewport?: ViewportSpec;
    workspaceId?: string;
  }): Promise<BrowserSessionView> {
    if (this.sessions.size >= MAX_SESSIONS) {
      throw new BrowserProviderError(`browser: at most ${MAX_SESSIONS} live sessions are supported — close one first`);
    }
    const id = randomUUID();
    const name = `${this.prefix}${id.slice(0, 8)}`;
    const session: BrowserSession = {
      id,
      name,
      provider: this.provider,
      owner: input.owner,
      controller: "human",
      status: "running",
      workspaceId: input.workspaceId,
      createdAt: this.now(),
      clients: new Set(),
      createdAtName: name,
      navigations: 0,
      inspecting: false,
    };
    this.sessions.set(id, session);
    try {
      session.page = await this.provider.open(name, { ...(input.url ? { url: input.url } : {}), ...(input.viewport ? { viewport: input.viewport } : {}) });
    } catch (error) {
      this.sessions.delete(id);
      throw error;
    }
    return this.view(session);
  }

  private assertController(session: BrowserSession, controller: Controller): void {
    if (session.controller !== controller) {
      throw new BrowserAccessError(`browser: ${session.controller} control holds this session — take control first (browser.control)`);
    }
  }

  async navigate(sessionId: string, controller: Controller, url: string): Promise<BrowserSessionView> {
    const session = this.require(sessionId);
    if (session.status !== "running") throw new BrowserUnknownError(sessionId);
    this.assertController(session, controller);
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new BrowserAccessError(`browser: only http(s) navigation is offered (got ${parsed.protocol})`);
    }
    session.page = await this.provider.navigate(session.name, url);
    session.navigations += 1;
    this.endInspect(session); // a navigation ends the inspect gesture; re-arm deliberately
    this.broadcastState(session);
    return this.view(session);
  }

  async snapshot(sessionId: string): Promise<string> {
    const session = this.require(sessionId);
    if (session.status !== "running") throw new BrowserUnknownError(sessionId);
    // Reads are available to either controller: observation never conflicts with input.
    return this.provider.snapshot(session.name);
  }

  async screenshot(sessionId: string, outputPath: string): Promise<string> {
    const session = this.require(sessionId);
    if (session.status !== "running") throw new BrowserUnknownError(sessionId);
    await this.provider.screenshot(session.name, outputPath);
    return outputPath;
  }

  async evaluate(sessionId: string, controller: Controller, expression: string): Promise<unknown> {
    const session = this.require(sessionId);
    if (session.status !== "running") throw new BrowserUnknownError(sessionId);
    // Evaluation mutates pages arbitrarily: it is a controlled write, not an observation.
    this.assertController(session, controller);
    return this.provider.evaluate(session.name, expression);
  }

  async setViewport(sessionId: string, controller: Controller, viewport: ViewportSpec): Promise<BrowserSessionView> {
    const session = this.require(sessionId);
    if (session.status !== "running") throw new BrowserUnknownError(sessionId);
    this.assertController(session, controller);
    await this.provider.setViewport(session.name, viewport);
    return this.view(session);
  }

  async errors(sessionId: string): Promise<readonly string[]> {
    const session = this.require(sessionId);
    if (session.status !== "running") throw new BrowserUnknownError(sessionId);
    return this.provider.errors(session.name);
  }

  /** Explicit handoff. Recorded as an event by the capability layer. */
  setController(sessionId: string, controller: Controller, actorId: string): BrowserSessionView {
    const session = this.require(sessionId);
    if (session.status !== "running") throw new BrowserUnknownError(sessionId);
    if (session.controller !== controller) {
      session.controller = controller;
      // Inspect mode is a human act; an agent takeover ends it.
      if (controller === "agent") this.endInspect(session);
      this.broadcast(session, { type: "control", controller, actorId });
      this.broadcastState(session);
    }
    return this.view(session);
  }

  /** Ends inspecting without the person asking. The page is told too: an inspector left on would swallow ordinary clicks. */
  private endInspect(session: BrowserSession): void {
    if (!session.inspecting) return;
    session.inspecting = false;
    void this.provider.evaluate(session.name, INSPECT_DISABLE_EXPRESSION).catch(() => { /* the page may be mid-navigation */ });
  }

  /** J-BROWSER-inspect: arm or disarm page-side inspect mode. A human act under human control. */
  async setInspect(sessionId: string, controller: Controller, enabled: boolean): Promise<BrowserSessionView> {
    const session = this.require(sessionId);
    if (session.status !== "running") throw new BrowserUnknownError(sessionId);
    this.assertController(session, controller);
    await this.provider.evaluate(session.name, enabled ? INSPECT_ENABLE_EXPRESSION : INSPECT_DISABLE_EXPRESSION);
    session.inspecting = enabled;
    this.broadcastState(session);
    return this.view(session);
  }

  isInspecting(sessionId: string): boolean {
    return this.require(sessionId).inspecting;
  }

  /**
   * Take the person's steps, if any, then read and clear the selection. Returns it with the session's staleness token: the
   * annotation stores `navigations`, and any later navigation (counted above) marks it stale.
   */
  async captureSelection(sessionId: string, owner: BrowserOwner, steps?: readonly InspectStep[]): Promise<{
    paragraph: ObservedParagraph;
    selection: Record<string, unknown> | null;
    navigations: number;
    url: string | undefined;
    title: string | undefined;
    inspecting: boolean;
  }> {
    const session = this.owned(sessionId, owner);
    const navigation = session.navigations;
    const asked = this.now();
    if (steps !== undefined) this.assertController(session, "human");
    const taken = (await this.provider.evaluate(session.name, steps === undefined ? INSPECT_TAKE_EXPRESSION : inspectStepsExpression(steps))) as { readonly selection?: unknown; readonly paragraph?: unknown } | null;
    // Another document, which has no inspector: a reload, say, that no address told of.
    if (steps !== undefined && taken === null && session.inspecting) {
      session.inspecting = false;
      this.broadcastState(session);
    }
    // Nothing new was selected: what the person still has in front of them stays the one that can be kept.
    if (taken?.selection != null || navigation !== session.navigations) delete session.observation;
    const paragraph = await this.observe(session, owner, taken?.paragraph, asked, navigation);
    return {
      paragraph,
      selection: (taken?.selection ?? null) as Record<string, unknown> | null,
      navigations: session.navigations,
      url: session.page?.url,
      title: session.page?.title,
      inspecting: session.inspecting,
    };
  }

  /** The words are the page's own, and the person reads them before keeping. The address and title come from
   *  the browser: a page cannot name another. `selectedAt` is the earliest the selection can have been. */
  private async seenParagraph(session: BrowserSession, answer: unknown, asked: number, place = this.provider.state(session.name)): Promise<SeenParagraph | null> {
    const words = pageParagraph(answer);
    if (words === null) return null;
    const { url, title } = await place;
    // The page moved on between its words and the browser's answer about where it is.
    const moved = words.url !== url;
    return { words, moved, url: url.slice(0, 2_000), title: title.slice(0, 300), selectedAt: asked - words.ageMs };
  }

  /**
   * Hold what this server reads of the paragraph the owner just selected. Answers with an id to keep it
   * by, or with the reason it cannot be kept.
   */
  private async observe(session: BrowserSession, owner: BrowserOwner, answer: unknown, asked: number, navigation: number): Promise<ObservedParagraph> {
    const seen = await this.seenParagraph(session, answer, asked);
    if (seen === null) return { refusal: "not_a_paragraph" };
    const refusal = paragraphRefusal(seen.words.text)
      ?? (session.navigations !== navigation || seen.moved ? "navigated" : !seen.words.same ? "changed" : seen.url === "" ? "no_page" : this.now() - seen.selectedAt > CAPTURE_FRESH_MS ? "expired" : undefined);
    if (refusal !== undefined) return { refusal };
    const observation: ParagraphObservation = {
      captureId: randomUUID(), browserSessionId: session.id, owner: { tenant: owner.tenant, actorId: owner.actorId },
      navigation, url: seen.url, title: seen.title, element: seen.words.element, text: seen.words.text, observedAt: seen.selectedAt, selection: seen.words.id,
    };
    session.observation = observation;
    return { observation };
  }

  /** The held observation, once more compared with the page: same page, same words, still fresh. */
  async confirmParagraph(sessionId: string, owner: BrowserOwner, captureId: string): Promise<ParagraphObservation> {
    const session = this.owned(sessionId, owner);
    const held = session.observation;
    if (held === undefined || held.captureId !== captureId) throw new CaptureRefusedError("unknown");
    const asked = this.now();
    // The words are read last, so a change while the browser says where it is does not go unseen.
    const place = await this.provider.state(session.name);
    const seen = await this.seenParagraph(session, await this.provider.evaluate(session.name, INSPECT_PARAGRAPH_EXPRESSION), asked, Promise.resolve(place));
    if (session.navigations !== held.navigation || seen === null || seen.moved || seen.url !== held.url) throw new CaptureRefusedError("navigated");
    // Selected again is another selection, also of the same paragraph: what happened between the two is not known.
    if (seen.words.id !== held.selection || !seen.words.same || seen.words.text !== held.text || seen.words.element !== held.element) throw new CaptureRefusedError("changed");
    if (this.now() - Math.min(held.observedAt, seen.selectedAt) > CAPTURE_FRESH_MS) throw new CaptureRefusedError("expired");
    return held;
  }

  /** A running session of this owner; another owner's looks like one that does not exist. */
  private owned(sessionId: string, owner: BrowserOwner): BrowserSession {
    const session = this.require(sessionId);
    if (session.status !== "running" || session.owner.tenant !== owner.tenant || session.owner.actorId !== owner.actorId) throw new BrowserUnknownError(sessionId);
    return session;
  }

  /** Re-resolve a capture's selector candidates against the page's current DOM (a read). */
  async verifySelection(sessionId: string, candidates: readonly { readonly kind: string; readonly value: string }[]): Promise<{ resolved: boolean; matched: string | null; tag: string | null }> {
    const session = this.require(sessionId);
    if (session.status !== "running") throw new BrowserUnknownError(sessionId);
    if (candidates.length === 0 || candidates.length > 8) {
      throw new BrowserAccessError("browser: verify needs between 1 and 8 selector candidates");
    }
    const result = await this.provider.evaluate(session.name, inspectVerifyExpression(candidates));
    return {
      resolved: Boolean((result as { resolved?: unknown })?.resolved),
      matched: ((result as { matched?: unknown })?.matched ?? null) as string | null,
      tag: ((result as { tag?: unknown })?.tag ?? null) as string | null,
    };
  }

  async close(sessionId: string): Promise<void> {
    const session = this.require(sessionId);
    if (session.status === "running") {
      session.status = "closed";
      await session.provider.close(session.name);
    }
    this.teardownStream(session);
    for (const client of session.clients) {
      try {
        client.sendText(JSON.stringify({ type: "closed", sessionId }));
        client.close(1000, "browser session closed");
      } catch {
        /* already gone */
      }
    }
    session.clients.clear();
    this.sessions.delete(sessionId);
  }

  /** Attach one UI socket. Frames are proxied from the daemon; input is ownership-checked. */
  attach(sessionId: string, owner: BrowserOwner, socket: StreamSocket): BrowserSessionView {
    const session = this.require(sessionId);
    if (session.status !== "running") throw new BrowserUnknownError(sessionId);
    if (session.owner.tenant !== owner.tenant || session.owner.actorId !== owner.actorId) {
      throw new BrowserAccessError(`browser: session ${sessionId} belongs to another operator`);
    }
    session.clients.add(socket);
    void this.ensureStream(session);
    socket.sendText(JSON.stringify({ type: "state", session: this.view(session) }));
    return this.view(session);
  }

  detach(sessionId: string, socket: StreamSocket): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.clients.delete(socket);
  }

  /** The page is laid out for the panel it is shown in. Only the person who holds control resizes it. */
  async fit(sessionId: string, owner: BrowserOwner, size: { readonly width?: unknown; readonly height?: unknown }): Promise<void> {
    const session = this.owned(sessionId, owner), side = (value: unknown) => Math.min(2400, Math.max(320, Math.round(Number(value) || 0)));
    await this.setViewport(sessionId, "human", { width: side(size.width), height: side(size.height) });
  }

  /** Human input over the stream. Refused while the agent holds control. */
  streamInput(sessionId: string, owner: BrowserOwner, message: Record<string, unknown>): void {
    const session = this.require(sessionId);
    if (session.status !== "running") throw new BrowserUnknownError(sessionId);
    if (session.owner.tenant !== owner.tenant || session.owner.actorId !== owner.actorId) {
      throw new BrowserAccessError("browser: not your session");
    }
    this.assertController(session, "human");
    const stream = session.stream;
    if (!stream || stream.ws.readyState !== WebSocket.OPEN) {
      throw new BrowserAccessError("browser: the viewport stream is not connected");
    }
    const kind = String(message.type ?? "");
    if (kind !== "input_mouse" && kind !== "input_keyboard" && kind !== "input_touch") {
      throw new BrowserAccessError(`browser: unsupported input ${kind}`);
    }
    stream.ws.send(JSON.stringify(message));
  }

  private broadcast(session: BrowserSession, message: Record<string, unknown>): void {
    const payload = JSON.stringify(message);
    for (const client of session.clients) {
      try {
        client.sendText(payload);
      } catch {
        session.clients.delete(client);
      }
    }
  }

  private broadcastState(session: BrowserSession): void {
    this.broadcast(session, { type: "state", session: this.view(session) });
  }

  private async ensureStream(session: BrowserSession): Promise<void> {
    if (session.stream && session.stream.ws.readyState === WebSocket.OPEN) return;
    if (session.stream) {
      try {
        session.stream.ws.close();
      } catch {
        /* replacing */
      }
      session.stream = undefined;
    }
    let port: number;
    try {
      port = await this.provider.streamPort(session.name);
    } catch (error) {
      this.broadcast(session, { type: "stream-error", message: (error as Error).message });
      return;
    }
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?maxFps=30`);
    const stream = { port, ws };
    session.stream = stream;
    ws.binaryType = "arraybuffer";
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        try {
          const message = JSON.parse(event.data) as { type?: string; data?: string; url?: string; text?: string; level?: string };
          if (message.type === "status" || message.type === "tabs" || message.type === "command") {
            // Internal daemon plumbing stays internal; the panel gets our own state messages.
            return;
          }
          if (message.type === "frame" && typeof message.data === "string") {
            // Frames travel as base64 JPEG inside JSON; the panel gets raw bytes.
            const bytes = Uint8Array.from(atob(message.data), (character) => character.charCodeAt(0));
            for (const client of session.clients) {
              try {
                client.sendBinary(bytes);
              } catch {
                session.clients.delete(client);
              }
            }
            return;
          }
          // url (navigations) and console (page errors) are the live feed the panel shows.
          if (message.type === "url" || message.type === "console") {
            if (message.type === "url" && typeof message.url === "string" && message.url !== session.page?.url) {
              // The page navigated itself (a link, a redirect): the staleness token moves too.
              session.navigations += 1;
              session.page = { ...(session.page ?? { url: message.url, title: "" }), url: message.url };
              this.endInspect(session);
              this.broadcastState(session);
            }
            this.broadcast(session, message);
          }
        } catch {
          /* malformed daemon message: ignore */
        }
        return;
      }
      const bytes = new Uint8Array(event.data as ArrayBuffer);
      for (const client of session.clients) {
        try {
          client.sendBinary(bytes);
        } catch {
          session.clients.delete(client);
        }
      }
    });
    ws.addEventListener("close", () => {
      if (session.stream === stream) session.stream = undefined;
      // The next attach re-establishes the stream; attached clients see it via state messages.
    });
    ws.addEventListener("error", () => {
      this.broadcast(session, { type: "stream-error", message: "the browser viewport stream dropped" });
    });
  }

  private teardownStream(session: BrowserSession): void {
    if (session.stream) {
      try {
        session.stream.ws.close();
      } catch {
        /* already closed */
      }
      session.stream = undefined;
    }
  }

  /** Server shutdown: every managed browser closes with it. */
  async dispose(): Promise<void> {
    const running = [...this.sessions.values()].filter((session) => session.status === "running");
    await Promise.allSettled(running.map((session) => this.provider.close(session.name)));
    for (const session of this.sessions.values()) {
      this.teardownStream(session);
      for (const client of session.clients) {
        try {
          client.close(1000, "server stopping");
        } catch {
          /* already gone */
        }
      }
      session.clients.clear();
    }
    this.sessions.clear();
  }
}

interface PageParagraph { readonly id: string; readonly text: string; readonly element: string; readonly ageMs: number; readonly url: string; readonly same: boolean }
interface SeenParagraph { readonly words: PageParagraph; readonly moved: boolean; readonly url: string; readonly title: string; readonly selectedAt: number }
export type ObservedParagraph = { readonly observation: ParagraphObservation } | { readonly refusal: CaptureRefusal };

/** The page's answer is data from outside: anything of another shape counts as no paragraph. */
function pageParagraph(value: unknown): PageParagraph | null {
  const row = value as Partial<PageParagraph> | null;
  if (row === null || typeof row !== "object") return null;
  if (typeof row.id !== "string" || typeof row.text !== "string" || typeof row.element !== "string" || typeof row.url !== "string") return null;
  if (typeof row.ageMs !== "number" || !Number.isFinite(row.ageMs) || row.ageMs < 0 || typeof row.same !== "boolean") return null;
  return { id: row.id.slice(0, 100), text: row.text, element: row.element.slice(0, 500), ageMs: row.ageMs, url: row.url, same: row.same };
}

export type { StreamSocket };
