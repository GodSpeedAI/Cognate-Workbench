// Observed captures (Horizon REQ-SRC-001..003): one complete paragraph this server read from the
// page itself, kept as a durable record and opened again by its exact ids. The client names an
// observation; it never supplies the text, the address or the element.
import { createHash } from "node:crypto";
import type { Json } from "@godspeedai/cognate-events";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { AGENT_CONFIG } from "../agents/agentConfig.ts";

export const CAPTURE_EVENT = "workbench.browser.captured";
export const CAPTURE_MAX_CODE_POINTS = 200;
export const CAPTURE_FRESH_MS = 5 * 60_000;

/** Why a selection cannot be kept. The words are for the person looking at the page. */
export const CAPTURE_REFUSALS = {
  not_a_paragraph: "Select a paragraph. Only the whole text of one paragraph can be kept.",
  empty: "This paragraph has no text.",
  too_long: `This paragraph is longer than ${CAPTURE_MAX_CODE_POINTS} characters.`,
  no_page: "The page's address is not known yet. Select the paragraph again.",
  unknown: "This selection is no longer held. Select the paragraph again.",
  navigated: "The page has changed since you selected this. Select the paragraph again.",
  changed: "This paragraph has changed since you selected it. Select it again.",
  expired: "This selection is more than 5 minutes old. Select the paragraph again.",
} as const;
export type CaptureRefusal = keyof typeof CAPTURE_REFUSALS;

export class CaptureRefusedError extends Error {
  override readonly name = "CaptureRefusedError";
  constructor(readonly reason: CaptureRefusal) { super(CAPTURE_REFUSALS[reason]); }
}

export interface CaptureOwner { readonly tenant: string; readonly actorId: string }

/** What the server saw when the person selected the paragraph. Held in memory until it is kept. */
export interface ParagraphObservation {
  readonly captureId: string;
  readonly browserSessionId: string;
  readonly owner: CaptureOwner;
  readonly navigation: number;
  readonly url: string;
  readonly title: string;
  readonly element: string;
  readonly text: string;
  readonly observedAt: number;
  /** Which selection on the page this was. Not kept with the capture. */
  readonly selection: string;
}

export interface CaptureRecord {
  readonly captureId: string;
  readonly browserSessionId: string;
  readonly owner: CaptureOwner;
  readonly navigation: number;
  readonly url: string;
  readonly title: string;
  readonly element: string;
  readonly text: string;
  readonly digest: string;
  readonly observedAt: string;
}

/** The ids and digest another product keeps. No text, address or title. */
export interface CaptureReference {
  readonly runId: string;
  readonly browserSessionId: string;
  readonly captureId: string;
  readonly digest: string;
  readonly observedAt: string;
}

export const captureDigest = (text: string): string => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;

/** Whether a paragraph's text can be kept as it is; it is never shortened to fit. */
export function paragraphRefusal(text: string): CaptureRefusal | undefined {
  if (text.length === 0) return "empty";
  if ([...text].length > CAPTURE_MAX_CODE_POINTS) return "too_long";
  return undefined;
}

export const recordOf = (seen: ParagraphObservation): CaptureRecord => ({
  captureId: seen.captureId,
  browserSessionId: seen.browserSessionId,
  owner: seen.owner,
  navigation: seen.navigation,
  url: seen.url,
  title: seen.title,
  element: seen.element,
  text: seen.text,
  digest: captureDigest(seen.text),
  observedAt: new Date(seen.observedAt).toISOString(),
});

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** A record that can be trusted to be what was kept: every field present, text and digest agree. */
export function captureRecordFrom(payload: unknown): CaptureRecord | undefined {
  const row = payload as Partial<CaptureRecord> | null;
  if (row === null || typeof row !== "object") return undefined;
  if (!isText(row.captureId) || !isText(row.browserSessionId) || !isText(row.url) || !isText(row.element) || !isText(row.text) || !isText(row.observedAt)) return undefined;
  if (typeof row.title !== "string" || typeof row.navigation !== "number") return undefined;
  if (!isText(row.owner?.tenant) || !isText(row.owner?.actorId)) return undefined;
  if (paragraphRefusal(row.text) !== undefined || row.digest !== captureDigest(row.text)) return undefined;
  return row as CaptureRecord;
}

/** Record a capture and return its reference. The same capture always lands on the same run. */
export async function recordCapture(service: RuntimeService, systemCaller: Caller, record: CaptureRecord): Promise<CaptureReference> {
  const { runId } = await service.startRun(systemCaller, {
    agent: AGENT_CONFIG,
    input: { kind: "browser.captured", capture: record } as unknown as Json,
    idempotencyKey: `browser-capture:${record.captureId}`,
    correlationId: `browser/${record.browserSessionId}`,
  });
  for (let attempt = 0; attempt < 400; attempt++) {
    const { status } = await service.getRun(systemCaller, { runId });
    if (status === "completed") {
      return { runId, browserSessionId: record.browserSessionId, captureId: record.captureId, digest: record.digest, observedAt: record.observedAt };
    }
    if (status === "failed" || status === "cancelled") throw new Error(`browser: the capture was not recorded (${status})`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("browser: recording the capture timed out");
}

export interface CaptureKey { readonly runId: string; readonly browserSessionId: string; readonly captureId: string; readonly digest: string }

export function captureKeyFrom(value: unknown): CaptureKey | undefined {
  const key = value as Partial<CaptureKey> | null;
  if (key === null || typeof key !== "object" || Object.keys(key).length !== 4) return undefined;
  if (![key.runId, key.browserSessionId, key.captureId].every((id) => typeof id === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(id))) return undefined;
  if (typeof key.digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(key.digest)) return undefined;
  return key as CaptureKey;
}

/** Open one exact capture for its owner. Every other case looks the same: there is no such capture. */
export async function readCapture(service: RuntimeService, systemCaller: Caller, owner: CaptureOwner, key: CaptureKey): Promise<CaptureRecord | undefined> {
  const found: (CaptureRecord | undefined)[] = [];
  for await (const event of service.events(systemCaller, { runId: key.runId, follow: false })) {
    if (event.eventType === CAPTURE_EVENT) found.push(captureRecordFrom(event.payload));
  }
  const record = found.length === 1 ? found[0] : undefined;
  if (record === undefined) return undefined;
  if (record.captureId !== key.captureId || record.browserSessionId !== key.browserSessionId || record.digest !== key.digest) return undefined;
  if (record.owner.tenant !== owner.tenant || record.owner.actorId !== owner.actorId) return undefined;
  return record;
}
