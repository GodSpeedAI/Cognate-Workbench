// Governed single-call disclosure (Horizon #83 / REQ-DESK-006):
// One operator-confirmed model call outside any conversation run. Input names exact wordings by
// reference (Workbench captures resolved server-side, or digest-verified note excerpts), a named
// permitted provider and model, and a confirmation digest bound to both. Refuses when the resolved
// recipient differs, records a word-free activity entry, and returns the answer only to the caller
// without ever writing source, question, or answer text into any session history or later prompt.
import { ContextNotReleasedError, released, type Release } from "../capabilities/contextRelease.ts";
import { shownLater, recordFact } from "../workbench/record.ts";
import { createHash } from "node:crypto";
import type { ModelProvider } from "@godspeedai/cognate-capabilities";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { captureDigest, captureKeyFrom, type CaptureKey, type CaptureOwner, type CaptureRecord } from "../browser/capture.ts";
import { isKeylessRoute, type ModelConfig } from "../components/providerRegistry.ts";
import { readProviderKey } from "../components/providerKey.ts";
import type { SecretStore } from "../secrets.ts";

export const DISCLOSURE_EVENT = "workbench.disclosure.recorded";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_QUESTION_CHARS = 2_000;
const MAX_ITEMS = 12;
const MAX_EXCERPT_CHARS = 16_384;
const MAX_LABEL_CHARS = 240;
const MAX_ID_CHARS = 160;

export type DisclosureMode = "ask" | "check_connection";

export interface DisclosureRecipient {
  readonly providerId: string;
  readonly displayName: string;
  readonly model: string;
  readonly protocol: ModelConfig["protocol"];
  readonly baseURLOrigin: string;
  readonly isCurrent: boolean;
}

export interface DisclosureRecipientRef {
  readonly providerId: string;
  readonly model: string;
  readonly baseURLOrigin: string;
}

export type DisclosureItemInput =
  | { readonly kind: "capture"; readonly label: string; readonly key: CaptureKey }
  | { readonly kind: "excerpt"; readonly label: string; readonly ref: string; readonly rev: string | number; readonly digest: string; readonly text: string };

export interface DisclosureAskInput {
  readonly requestId: string;
  readonly mode: DisclosureMode;
  readonly question: string;
  readonly recipient: DisclosureRecipientRef;
  readonly items: readonly DisclosureItemInput[];
  readonly confirmation: {
    readonly confirmedAt: string;
    readonly digest: string;
  };
}

export interface DisclosureAnswer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export interface DisclosurePorts {
  readonly authenticateUser: (headers: Headers) => Promise<Caller | undefined>;
  readonly readRoutes: () => Promise<readonly ModelConfig[]>;
  readonly currentProviderId: () => string | undefined;
  readonly secrets: SecretStore;
  readonly readCapture: (owner: CaptureOwner, key: CaptureKey) => Promise<CaptureRecord | undefined>;
  readonly reserveRequestId: (requestId: string) => Promise<boolean>;
  readonly buildProvider: (config: ModelConfig, secrets: SecretStore) => ModelProvider;
  /** Asked before the selected passages leave. */
  readonly release: Release;
  readonly recordActivity: (record: DisclosureActivityRecord) => Promise<void>;
}

/** Word-free activity record written to the Workbench event log: zero source, question, or answer text. */
export interface DisclosureActivityRecord {
  readonly requestId: string;
  readonly tenant: string;
  readonly actorId: string;
  readonly mode: DisclosureMode;
  readonly providerId: string;
  readonly model: string;
  readonly baseURLOrigin: string;
  readonly itemCount: number;
  readonly captureIds: readonly string[];
  readonly outcome: "answered" | "provider_failed" | "release_refused";
  readonly at: string;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

export function originOf(baseURL: string): string | undefined {
  try {
    return new URL(baseURL).origin;
  } catch {
    return undefined;
  }
}

/** Require HTTPS for non-loopback disclosure routes; permit HTTP only on loopback. */
export function isAllowedDisclosureBaseURL(baseURL: string): boolean {
  try {
    const parsed = new URL(baseURL);
    if (parsed.protocol === "https:") return true;
    return parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** Canonical confirmation digest binding requestId, mode, exact recipient, question digest, and every item's digest/ref. */
export function disclosureConfirmationDigest(input: {
  readonly requestId: string;
  readonly mode: DisclosureMode;
  readonly question: string;
  readonly recipient: DisclosureRecipientRef;
  readonly items: readonly (
    | { readonly kind: "capture"; readonly key: CaptureKey }
    | { readonly kind: "excerpt"; readonly ref: string; readonly rev: string | number; readonly digest: string }
  )[];
}): string {
  const canonical = JSON.stringify({
    requestId: input.requestId,
    mode: input.mode,
    recipient: {
      providerId: input.recipient.providerId,
      model: input.recipient.model,
      baseURLOrigin: input.recipient.baseURLOrigin,
    },
    questionDigest: `sha256:${sha256Hex(input.question)}`,
    items: input.items.map((item) =>
      item.kind === "capture"
        ? { kind: "capture", runId: item.key.runId, browserSessionId: item.key.browserSessionId, captureId: item.key.captureId, digest: item.key.digest }
        : { kind: "excerpt", ref: item.ref, rev: String(item.rev), digest: item.digest },
    ),
  });
  return `sha256:${sha256Hex(canonical)}`;
}

const isNonEmpty = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.trim().length > 0 && v.length <= max && !v.includes("\0");

function parseAskInput(raw: unknown): DisclosureAskInput | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (!isNonEmpty(obj.requestId, MAX_ID_CHARS) || !/^[A-Za-z0-9._:-]+$/.test(obj.requestId)) return undefined;
  if (obj.mode !== "ask" && obj.mode !== "check_connection") return undefined;
  if (!isNonEmpty(obj.question, MAX_QUESTION_CHARS)) return undefined;

  const rec = obj.recipient as Record<string, unknown> | null | undefined;
  if (!rec || typeof rec !== "object") return undefined;
  if (!isNonEmpty(rec.providerId, MAX_ID_CHARS) || !isNonEmpty(rec.model, MAX_ID_CHARS) || !isNonEmpty(rec.baseURLOrigin, 512)) return undefined;
  if (originOf(rec.baseURLOrigin) !== rec.baseURLOrigin) return undefined;

  const conf = obj.confirmation as Record<string, unknown> | null | undefined;
  if (!conf || typeof conf !== "object") return undefined;
  if (!isNonEmpty(conf.confirmedAt, 64) || typeof conf.digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(conf.digest)) return undefined;

  if (!Array.isArray(obj.items) || obj.items.length === 0 || obj.items.length > MAX_ITEMS) return undefined;
  const items: DisclosureItemInput[] = [];
  for (const entry of obj.items) {
    if (!entry || typeof entry !== "object") return undefined;
    const item = entry as Record<string, unknown>;
    if (!isNonEmpty(item.label, MAX_LABEL_CHARS)) return undefined;
    if (item.kind === "capture") {
      const key = captureKeyFrom(item.key);
      if (!key) return undefined;
      items.push({ kind: "capture", label: item.label, key });
    } else if (item.kind === "excerpt") {
      if (!isNonEmpty(item.ref, MAX_ID_CHARS)) return undefined;
      if (typeof item.rev !== "number" && !isNonEmpty(item.rev, 64)) return undefined;
      if (typeof item.digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(item.digest)) return undefined;
      if (typeof item.text !== "string" || item.text.length === 0 || item.text.length > MAX_EXCERPT_CHARS || item.text.includes("\0")) return undefined;
      if (captureDigest(item.text) !== item.digest) return undefined;
      items.push({ kind: "excerpt", label: item.label, ref: item.ref, rev: item.rev, digest: item.digest, text: item.text });
    } else {
      return undefined;
    }
  }

  return {
    requestId: obj.requestId,
    mode: obj.mode,
    question: obj.question,
    recipient: {
      providerId: rec.providerId,
      model: rec.model,
      baseURLOrigin: rec.baseURLOrigin,
    },
    items,
    confirmation: {
      confirmedAt: conf.confirmedAt,
      digest: conf.digest,
    },
  };
}

/** Record a word-free disclosure activity entry through the closed system `agent.config` path. */
export async function recordDisclosureActivity(
  service: RuntimeService,
  systemCaller: Caller,
  record: DisclosureActivityRecord,
): Promise<void> {
  await recordFact(service, systemCaller, { kind: "disclosure.recorded", record }, { key: `disclosure:${record.requestId}:${record.outcome}`, correlationId: `disclosure/${record.requestId}` })
    // On record is what counts here. No page has to show it before the answer goes out, and a request is answered only once.
    .catch(shownLater);
}

/** `GET /disclosure/recipients` — list currently callable permitted model routes for explicit operator preview. */
export async function disclosureRecipients(request: Request, ports: DisclosurePorts): Promise<DisclosureAnswer> {
  if (request.method !== "GET") return { status: 405, body: { error: "method" } };
  const user = await ports.authenticateUser(request.headers);
  if (!user || user.actor.kind !== "user") return { status: 401, body: { error: "not_allowed" } };

  const routes = await ports.readRoutes();
  const currentId = ports.currentProviderId();
  const recipients: DisclosureRecipient[] = [];
  for (const route of routes) {
    const baseURLOrigin = originOf(route.baseURL);
    if (
      !baseURLOrigin ||
      !isAllowedDisclosureBaseURL(route.baseURL) ||
      !route.model.trim() ||
      route.providerId.length > MAX_ID_CHARS ||
      route.model.length > MAX_ID_CHARS ||
      baseURLOrigin.length > 512
    ) {
      continue;
    }
    const allowed = isKeylessRoute(route) || (await readProviderKey(ports.secrets, route)).length > 0;
    if (!allowed) continue;
    recipients.push({
      providerId: route.providerId,
      displayName: route.displayName ?? route.providerId,
      model: route.model,
      protocol: route.protocol,
      baseURLOrigin,
      isCurrent: route.providerId === currentId,
    });
  }
  recipients.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) || a.displayName.localeCompare(b.displayName));
  return { status: 200, body: { recipients } };
}

const SYSTEM_INSTRUCTIONS =
  "You are answering a single scoped operator question about the selected material provided below. " +
  "Be concise, grounded strictly in the provided text, and distinguish what the text explicitly states from any judgment or open question. " +
  "Never claim to edit notes, connections, or cases; this response is read-only and is not kept in conversation history.";

/** `POST /disclosure/ask` — one confirmed, isolated model call outside any conversation run. */
export async function disclosureAsk(request: Request, ports: DisclosurePorts): Promise<DisclosureAnswer> {
  if (request.method !== "POST") return { status: 405, body: { error: "method" } };
  const user = await ports.authenticateUser(request.headers);
  if (!user || user.actor.kind !== "user") return { status: 401, body: { error: "not_allowed" } };

  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return { status: 400, body: { error: "request_too_large" } };
  }
  const rawText = await request.text();
  if (Buffer.byteLength(rawText, "utf8") > MAX_BODY_BYTES) return { status: 400, body: { error: "request_too_large" } };

  let parsed: DisclosureAskInput | undefined;
  try {
    parsed = parseAskInput(JSON.parse(rawText));
  } catch {
    parsed = undefined;
  }
  if (!parsed) return { status: 400, body: { error: "invalid_request" } };

  // 1. Verify confirmation digest binds exact request, mode, recipient, question, and every item.
  const expectedDigest = disclosureConfirmationDigest(parsed);
  if (parsed.confirmation.digest !== expectedDigest) {
    return { status: 409, body: { error: "confirmation_mismatch" } };
  }

  // 2. Re-resolve the exact named recipient live; never fall back to the active/default provider.
  const verifyLiveRecipient = async (): Promise<
    { readonly ok: true; readonly route: ModelConfig; readonly origin: string } | { readonly ok: false; readonly answer: DisclosureAnswer }
  > => {
    const routes = await ports.readRoutes();
    const route = routes.find((r) => r.providerId === parsed.recipient.providerId);
    if (!route) return { ok: false, answer: { status: 409, body: { error: "recipient_not_found" } } };
    const resolvedOrigin = originOf(route.baseURL);
    if (!resolvedOrigin || resolvedOrigin !== parsed.recipient.baseURLOrigin || route.model !== parsed.recipient.model) {
      return { ok: false, answer: { status: 409, body: { error: "recipient_changed" } } };
    }
    if (!isAllowedDisclosureBaseURL(route.baseURL)) {
      return { ok: false, answer: { status: 403, body: { error: "recipient_not_allowed" } } };
    }
    const hasAccess = isKeylessRoute(route) || (await readProviderKey(ports.secrets, route)).length > 0;
    if (!hasAccess) return { ok: false, answer: { status: 403, body: { error: "recipient_not_allowed" } } };
    return { ok: true, route, origin: resolvedOrigin };
  };

  const initialRecipient = await verifyLiveRecipient();
  if (!initialRecipient.ok) return initialRecipient.answer;

  // 3. Resolve every capture reference server-side under the authenticated operator's ownership.
  const owner: CaptureOwner = { tenant: user.tenant, actorId: user.actor.id };
  const resolvedBlocks: string[] = [];
  const captureIds: string[] = [];
  for (const item of parsed.items) {
    if (item.kind === "capture") {
      const record = await ports.readCapture(owner, item.key);
      if (!record) return { status: 404, body: { error: "capture_unavailable", captureId: item.key.captureId } };
      captureIds.push(record.captureId);
      resolvedBlocks.push(`[Source: ${item.label} | capture ${record.captureId} | ${record.url}]\n${record.text}`);
    } else {
      resolvedBlocks.push(`[Note: ${item.label} | ref ${item.ref} rev ${item.rev}]\n${item.text}`);
    }
  }

  // 4. Re-verify operator session AND live recipient eligibility at dispatch admission (after awaited reads).
  const stillBefore = await ports.authenticateUser(request.headers);
  if (!stillBefore || stillBefore.actor.kind !== "user" || stillBefore.tenant !== user.tenant || stillBefore.actor.id !== user.actor.id) {
    return { status: 401, body: { error: "not_allowed" } };
  }
  const liveRecipient = await verifyLiveRecipient();
  if (!liveRecipient.ok) return liveRecipient.answer;
  const { route, origin: resolvedOrigin } = liveRecipient;

  // 4b. Atomically reserve requestId BEFORE calling the provider so retries/replays never trigger a second call.
  const reserved = await ports.reserveRequestId(parsed.requestId);
  if (!reserved) {
    return { status: 409, body: { error: "request_already_used" } };
  }

  const userPrompt = [
    parsed.mode === "check_connection"
      ? "Task: Check the saved connection between the selected items below and note any agreement, tension, or open question."
      : "Task: Answer the operator's question about the selected material below.",
    `Question: ${parsed.question}`,
    "",
    "Selected material (exact wordings):",
    ...resolvedBlocks,
  ].join("\n\n");

  const provider = released(ports.buildProvider(route, ports.secrets), route, ports.release, { material: "selection", actor: user.actor, tenant: user.tenant, runId: parsed.requestId });
  let answerText: string;
  let usage: { readonly inputTokens: number; readonly outputTokens: number } | undefined;
  let actualModel = route.model;
  try {
    const response = await provider.generate({
      instructions: SYSTEM_INSTRUCTIONS,
      messages: [
        { role: "system", content: SYSTEM_INSTRUCTIONS },
        { role: "user", content: userPrompt },
      ],
      maxTokens: 1024,
    });
    answerText = response.message.content;
    usage = response.usage;
    if (response.model) actualModel = response.model;
  } catch (error) {
    const refused = error instanceof ContextNotReleasedError;
    await ports
      .recordActivity({
        requestId: parsed.requestId,
        tenant: user.tenant,
        actorId: user.actor.id,
        mode: parsed.mode,
        providerId: route.providerId,
        model: route.model,
        baseURLOrigin: resolvedOrigin,
        itemCount: parsed.items.length,
        captureIds,
        outcome: refused ? "release_refused" : "provider_failed",
        at: parsed.confirmation.confirmedAt,
      })
      .catch(() => {});
    const stillOnError = await ports.authenticateUser(request.headers);
    if (!stillOnError || stillOnError.actor.kind !== "user" || stillOnError.tenant !== user.tenant || stillOnError.actor.id !== user.actor.id) {
      return { status: 401, body: { error: "not_allowed" } };
    }
    return refused ? { status: 403, body: { error: "release_refused", message: error.message } } : { status: 502, body: { error: "provider_failed", message: "Model provider request failed." } };
  }

  // 5. Record one word-free activity entry (no source text, no question, no answer).
  await ports.recordActivity({
    requestId: parsed.requestId,
    tenant: user.tenant,
    actorId: user.actor.id,
    mode: parsed.mode,
    providerId: route.providerId,
    model: route.model,
    baseURLOrigin: resolvedOrigin,
    itemCount: parsed.items.length,
    captureIds,
    outcome: "answered",
    at: parsed.confirmation.confirmedAt,
  });

  // 6. Re-verify session right before returning the answer.
  const stillAfter = await ports.authenticateUser(request.headers);
  if (!stillAfter || stillAfter.actor.kind !== "user" || stillAfter.tenant !== user.tenant || stillAfter.actor.id !== user.actor.id) {
    return { status: 401, body: { error: "not_allowed" } };
  }

  return {
    status: 200,
    body: {
      requestId: parsed.requestId,
      providerId: route.providerId,
      model: actualModel,
      baseURLOrigin: resolvedOrigin,
      answer: answerText,
      ...(usage ? { usage } : {}),
    },
  };
}
