// `POST /capture/read`: the one door a capture credential opens. One request, one exact capture.
import { captureKeyFrom, type CaptureKey, type CaptureOwner, type CaptureRecord } from "./capture.ts";

export interface CaptureReadPorts {
  readonly authenticate: (token: string) => Promise<CaptureOwner | undefined>;
  readonly read: (owner: CaptureOwner, key: CaptureKey) => Promise<CaptureRecord | undefined>;
}

export interface CaptureAnswer { readonly status: number; readonly body: Record<string, unknown> }

const MAX_BODY = 4_096;
const refused: CaptureAnswer = { status: 401, body: { error: "not_allowed" } };

export async function captureRead(request: Request, ports: CaptureReadPorts): Promise<CaptureAnswer> {
  if (request.method !== "POST") return { status: 405, body: { error: "method" } };
  const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
  const owner = await ports.authenticate(token);
  if (owner === undefined) return refused;
  if (Number(request.headers.get("content-length") ?? "0") > MAX_BODY) return { status: 400, body: { error: "request" } };
  const text = await request.text();
  let key: CaptureKey | undefined;
  try { key = text.length > MAX_BODY ? undefined : captureKeyFrom(JSON.parse(text)); } catch { /* not JSON: refused below */ }
  if (key === undefined) return { status: 400, body: { error: "request" } };
  const record = await ports.read(owner, key);
  // Checked again right before the answer: a key revoked while the record was read opens nothing.
  const still = await ports.authenticate(token);
  if (still === undefined || still.tenant !== owner.tenant || still.actorId !== owner.actorId) return refused;
  // Another owner's capture and one that never existed get the same answer.
  if (record === undefined) return { status: 404, body: { error: "no_such_capture" } };
  const { captureId, browserSessionId, text: words, digest, url, title, observedAt } = record;
  return { status: 200, body: { runId: key.runId, browserSessionId, captureId, digest, text: words, url, title, observedAt } };
}
