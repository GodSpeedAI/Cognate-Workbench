// Connect Horizon (Settings action). The operator, from their own signed-in window, mints a
// long-lived session for Horizon. The server writes the token to <setup root>/secrets/workbench.key
// (mode 0600; the setup root is the parent of COGNATE_WORKBENCH_HOME) and a companion
// workbench.key.json {sessionId, expiresAt} that holds no secret. The token is NEVER returned to the
// browser: the reply is {sessionId, expiresAt} only. Same rules as identity.session.issue: a direct
// human operator only (an agent run is refused), the operator identity only, at most 90 days.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { ensureIdentity, issueSession, readIdentityOverview, revokeSession, type IssuedSession } from "../auth/identity.ts";

export const CONNECT_HORIZON_MAX_HOURS = 24 * 90;
export const CONNECT_HORIZON_DEFAULT_HOURS = 24 * 90;
export const KEY_FILE = "workbench.key";
const CAPTURE_KEY_FILE = "workbench-capture.key";

export interface ConnectHorizonOptions {
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  readonly operatorTenant: string;
  readonly operatorActorId: string;
  /** Where the key files go: `<dirname(COGNATE_WORKBENCH_HOME)>/secrets`. */
  readonly secretsDir: string;
  readonly semanticRef?: SemanticRef;
}

/** Writes `path` with mode 0600 from the first byte, replacing any earlier file atomically. */
function writePrivate(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** Companion first, then the key. If the key write fails, the previous companion is put back (or the
 *  new one removed), so the companion always describes the key actually installed. */
function installKey(path: string, issued: IssuedSession): void {
  const companionPath = `${path}.json`;
  const previousCompanion = existsSync(companionPath) ? readFileSync(companionPath, "utf8") : undefined;
  writePrivate(companionPath, `${JSON.stringify({ sessionId: issued.session.sid, expiresAt: issued.session.expiresAt })}\n`);
  try {
    writePrivate(path, `${issued.token}\n`);
  } catch (error) {
    if (previousCompanion === undefined) rmSync(companionPath, { force: true });
    else writePrivate(companionPath, previousCompanion);
    throw error;
  }
}

export function connectHorizonComponent(options: ConnectHorizonOptions): Component {
  const capability = { id: "identity.connectHorizon", version: "1.0.0", semanticRef: options.semanticRef };
  return {
    id: "identity:connect-horizon",
    provides: [capability],
    activate(fiber) {
      let last: Promise<unknown> = Promise.resolve();
      fiber.provide(capability, async (rawInput, ctx) => {
        if (ctx.actor?.kind !== "user" || ctx.runId) throw new Error(`${capability.id}: only a direct human operator may connect Horizon`);
        if (ctx.tenant !== options.operatorTenant || ctx.actor.id !== options.operatorActorId) throw new Error(`${capability.id}: connecting Horizon belongs to the operator identity only`);
        const input = (rawInput ?? {}) as { readonly ttlHours?: unknown };
        if (typeof input !== "object" || Object.keys(input).some((key) => key !== "ttlHours")) throw new Error(`${capability.id}: accepts ttlHours only`);
        const ttlHours = input.ttlHours === undefined ? CONNECT_HORIZON_DEFAULT_HOURS : input.ttlHours;
        if (typeof ttlHours !== "number" || !Number.isFinite(ttlHours) || ttlHours < 1 || ttlHours > CONNECT_HORIZON_MAX_HOURS) {
          throw new Error(`${capability.id}: ttlHours must be between 1 and ${CONNECT_HORIZON_MAX_HOURS} (90 days)`);
        }
        // One connection at a time: two at once would each end the other's capture key.
        const connect = async () => {
          const service = options.getService();
          mkdirSync(options.secretsDir, { recursive: true }); // first: without the folder no key is made
          const identity = await ensureIdentity(service, options.systemCaller, { tenant: options.operatorTenant, actorId: options.operatorActorId, label: "horizon" });
          const ttlMs = Math.round(ttlHours * 3_600_000);
          const issued = await issueSession(service, options.systemCaller, { identityId: identity.id, ttlMs, cause: "horizon" });
          // A second, narrower key: it opens one kept capture per request and nothing else.
          const capture = await issueSession(service, options.systemCaller, { identityId: identity.id, ttlMs, cause: "horizon-capture", captureFor: issued.session.sid });
          // Both keys or neither: when a file cannot be written, the new keys end, so what is left opens nothing new.
          try {
            installKey(join(options.secretsDir, CAPTURE_KEY_FILE), capture);
            installKey(join(options.secretsDir, KEY_FILE), issued);
          } catch (error) {
            for (const { session } of [capture, issued]) await revokeSession(service, options.systemCaller, session.sid, "the key file could not be written");
            throw error;
          }
          // One capture key at a time: the earlier ones can no longer be read from the file, so they end here.
          const { sessions } = await readIdentityOverview(service, options.systemCaller);
          for (const old of sessions) {
            if (old.captureFor !== undefined && old.status === "active" && old.sid !== capture.session.sid) await revokeSession(service, options.systemCaller, old.sid, "replaced by a new Horizon connection");
          }
          return { sessionId: issued.session.sid, expiresAt: issued.session.expiresAt };
        };
        const mine = last.then(connect, connect);
        last = mine;
        return mine;
      });
    },
  };
}
